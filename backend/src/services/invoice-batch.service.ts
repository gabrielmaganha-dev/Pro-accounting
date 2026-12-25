import {
  ClientStatus,
  ContractStatus,
  InvoiceBatchItemStatus,
  InvoiceStatus,
  Prisma,
} from '@prisma/client';

import { prisma } from '../config/prisma.js';
import { formatIsoDateBr } from '../reports/format.js';
import { buildZip, type ZipEntry } from '../reports/formatters/zip.js';
import type { AuthenticatedUser } from '../types/auth.js';
import { AppError, isAppError, type FieldIssue } from '../utils/app-error.js';
import {
  competenceBounds,
  contractCompetenceKey,
  dateInMonth,
  formatCompetenceBr,
} from '../utils/competence.js';
import { isoDateToUtc, today, utcToIsoDate } from '../utils/date.js';
import {
  effectiveInvoiceStatus,
  fromCents,
  toCents,
  type EffectiveInvoiceStatus,
} from '../utils/invoice-status.js';
import {
  MAX_BATCH_ITEMS,
  type CreateBatchInput,
  type PreviewBatchInput,
} from '../validators/invoice-batch.validator.js';
import { sanitizeMetadata, type AuditInput } from './audit.service.js';
import {
  allocateBatchNumber,
  allocateInvoiceNumber,
  isUniqueViolationOn,
} from './invoice-numbering.js';
import { buildInvoicePdf } from './invoice-pdf.service.js';
import {
  createInvoiceRecord,
  findInvoiceByContractCompetence,
  type PaginatedResult,
} from './invoice.service.js';
import { requestResweep } from './notification-sweep-state.js';

/**
 * Emissão de faturas em lote.
 *
 * ── Duas etapas, porque a função da Vercel tem 30 s ─────────────────────────
 *
 * Gerar centenas de faturas numa requisição só estouraria o limite, e uma
 * função cortada no meio deixaria o escritório sem saber o que foi emitido.
 * Por isso: (1) `createBatch` grava o PEDIDO — o lote e um item PENDING por
 * contrato — numa transação curta; (2) `processBatch` transforma itens em
 * faturas aos poucos, cada chamada dentro de um orçamento de tempo. O progresso
 * é o próprio banco: fechar a aba ou perder a rede só interrompe, e a próxima
 * chamada continua de onde a anterior parou.
 *
 * ── Um item por transação, reservado com FOR UPDATE SKIP LOCKED ─────────────
 *
 * Cada item vira fatura numa transação própria, que começa reservando a linha
 * do item. Duas abas (ou duas pessoas) processando o mesmo lote não pegam o
 * mesmo item: a segunda pula o que está reservado e pega o seguinte. Se a
 * função cair no meio, o PostgreSQL desfaz a transação e o item continua
 * PENDING — não existe estado "processando" para ficar preso.
 *
 * ── Quem impede a fatura em dobro ───────────────────────────────────────────
 *
 * O índice único de `invoices.contract_competence_key`, não esta camada. A
 * consulta prévia (`findInvoiceByContractCompetence`) só serve para dar a
 * mensagem certa; numa corrida, o INSERT perdedor recebe P2002, a transação é
 * desfeita e o MESMO item é refeito do zero — e a nova tentativa enxerga a
 * fatura que venceu a corrida e marca o item como ignorado.
 *
 * ── Fatura sem competência: possível duplicidade ────────────────────────────
 *
 * O índice só enxerga fatura COM competência. As emitidas antes de ela existir
 * (todas ficaram nulas: a migração não inventa o mês de ninguém) e as avulsas
 * emitidas sem ela são invisíveis para ele — e o lote de dezembro geraria a
 * segunda cobrança de um contrato que já tem uma fatura manual de dezembro
 * sem competência. Por isso, fatura ATIVA do mesmo contrato, sem competência,
 * emitida OU vencendo no mês, é tratada como possível duplicidade: aviso na
 * prévia e item ignorado no processamento, apontando a fatura. Preferimos um
 * falso alarme — que se resolve informando a competência da fatura antiga — a
 * cobrar duas vezes.
 *
 * ── Auditoria na mesma transação ────────────────────────────────────────────
 *
 * No resto da API a auditoria é gravada pelo controller, depois da operação.
 * Aqui não: as linhas `CREATE INVOICE_BATCH` e `CREATE INVOICE` são gravadas
 * DENTRO da transação que cria o lote ou a fatura. Uma chamada de `/process`
 * gera dezenas de faturas; se ela caísse depois de confirmar algumas, a trilha
 * perderia justamente as que existem. Na mesma transação, a fatura e a sua
 * linha nascem — ou somem — juntas.
 */

// ---------------------------------------------------------------------------
// Limites
// ---------------------------------------------------------------------------

/**
 * Orçamento de tempo de uma chamada de `/process`, conferido ENTRE um item e
 * outro: depois dele, nenhum item começa — nem nova tentativa de um item que
 * bateu num índice único. Ver o pior caso abaixo.
 */
export const PROCESS_TIME_BUDGET_MS = 8_000;

/**
 * Tentativas por ITEM quando o INSERT esbarra num índice único (número ou
 * contrato+competência). Três bastam: cada nova tentativa já enxerga o que a
 * concorrente gravou.
 */
const MAX_ITEM_ATTEMPTS = 3;

/**
 * Prazos da transação de cada item (e das transações da criação e do
 * "repetir"). `maxWait` é a espera por uma conexão livre; `timeout`, a duração
 * máxima da transação. 5 s sobram: mesmo disputando o lock consultivo da
 * numeração com outras abas, cada transação o segura por milissegundos.
 */
export const ITEM_TRANSACTION = { maxWait: 2_000, timeout: 5_000 } as const;

/**
 * Transações de uma ou duas instruções — fechar o lote, marcar um item como
 * FAILED. Prazo curto para que entrem na conta do pior caso sem folga própria.
 *
 * Pior caso de uma chamada de `/process` (a função da Vercel morre aos 30 s;
 * o teto buscado é ~20 s):
 *
 *   orçamento — nenhum item, nem nova tentativa, começa depois dele ... 8,0 s
 *   + o item que começou no limite (maxWait 2 s + timeout 5 s) ........ 7,0 s
 *   + marcar esse item como FAILED, se ele caiu (transação curta) ..... 2,5 s
 *   + fechar o lote, em `settleCompletion` (transação curta) .......... 2,5 s
 *   = 20 s, mais as duas leituras do resumo (milissegundos).
 */
export const SHORT_TRANSACTION = { maxWait: 1_000, timeout: 1_500 } as const;

/**
 * Teto de cada ZIP de PDFs. A Vercel recusa resposta acima de 4,5 MB; o PDF
 * já é comprimido, então o tamanho somado dos arquivos é uma boa estimativa
 * do ZIP — e o 1 MB de folga cobre cabeçalhos e o pouco que o deflate não
 * consegue encolher.
 */
export const ZIP_MAX_BYTES = 3_500_000;
export const ZIP_MAX_FILES = 25;

/**
 * Tempo máximo montando um ZIP. Não está na especificação: é a mesma proteção
 * do `/process`. Gerar 25 PDFs costuma levar poucos segundos, mas um banco
 * lento não pode levar a requisição aos 30 s — e parar antes não custa nada,
 * porque a interface já pede a próxima parte pelo `X-Pdf-Next-Offset`.
 */
const ZIP_TIME_BUDGET_MS = 15_000;

/** Modelo usado quando o usuário não escreve um. */
export const DEFAULT_DESCRIPTION_TEMPLATE = '{servico} — competência {competencia}';

const DESCRIPTION_MAX_LENGTH = 255;

const CONTRACT_STATUS_LABELS: Record<ContractStatus, string> = {
  ACTIVE: 'Ativo',
  PENDING: 'Pendente',
  RENEWAL: 'Em renovação',
  CLOSED: 'Encerrado',
  CANCELLED: 'Cancelado',
};

// ---------------------------------------------------------------------------
// Tipos de resposta (contrato da seção 4.2 da especificação)
// ---------------------------------------------------------------------------

export interface BatchCounts {
  total: number;
  pending: number;
  created: number;
  skipped: number;
  failed: number;
}

export interface BatchSummary {
  id: string;
  number: string;
  competence: string;
  description: string | null;
  issueDate: string;
  totalItems: number;
  totalAmount: string;
  createdByName: string;
  createdAt: string;
  completedAt: string | null;
  counts: BatchCounts;
  /** Soma dos itens que viraram fatura. */
  createdAmount: string;
}

export interface BatchItem {
  id: string;
  position: number;
  clientId: string | null;
  clientName: string;
  contractId: string | null;
  contractNumber: string;
  description: string;
  amount: string;
  dueDate: string;
  status: InvoiceBatchItemStatus;
  message: string | null;
  attempts: number;
  processedAt: string | null;
  invoice: { id: string; number: string; status: EffectiveInvoiceStatus } | null;
}

export interface BatchDetail extends BatchSummary {
  items: BatchItem[];
  replayed?: boolean;
}

export interface BatchProgress {
  batch: BatchSummary;
  processedNow: number;
  /** Nenhum item PENDING restante. */
  done: boolean;
}

/** Fatura sem competência que pode ser a cobrança do mês. Datas `YYYY-MM-DD`. */
export interface PossibleDuplicate {
  invoiceId: string;
  number: string;
  issueDate: string;
  dueDate: string;
}

export interface BatchPreviewItem {
  contractId: string;
  contractNumber: string;
  serviceType: string;
  clientId: string;
  clientName: string;
  clientDocument: string;
  amount: string;
  description: string;
  dueDate: string;
  alreadyInvoiced: { invoiceId: string; number: string } | null;
  /**
   * Fatura ATIVA do mesmo contrato, SEM competência, emitida ou vencendo no
   * mês da competência (a mais recente, se houver mais de uma). Vem também como
   * aviso em `warnings`. Independe de `alreadyInvoiced`: os dois podem vir.
   */
  possibleDuplicate: PossibleDuplicate | null;
  warnings: string[];
}

export interface BatchPreview {
  competence: string;
  issueDate: string;
  items: BatchPreviewItem[];
  totals: { count: number; amount: string };
  /** Há mais contratos faturáveis do que linhas nesta prévia. */
  truncated: boolean;
  /** Dos que ficaram de fora, quantos ainda faltam cobrar na competência. */
  remaining: number;
}

// ---------------------------------------------------------------------------
// Regras compartilhadas por prévia, criação e processamento
// ---------------------------------------------------------------------------

/**
 * Contrato faturável na competência: ativo, de cliente ativo, e com vigência
 * que toca o mês (começou até o último dia e não terminou antes do primeiro).
 */
function eligibleContractWhere(competence: string): Prisma.ContractWhereInput {
  const { first, last } = competenceBounds(competence);

  return {
    status: ContractStatus.ACTIVE,
    client: { status: ClientStatus.ACTIVE },
    startDate: { lte: isoDateToUtc(last) },
    OR: [{ endDate: null }, { endDate: { gte: isoDateToUtc(first) } }],
  };
}

interface EligibilitySource {
  number: string;
  status: ContractStatus;
  startDate: Date;
  endDate: Date | null;
  client: { name: string; status: ClientStatus };
}

/**
 * A mesma regra de `eligibleContractWhere`, aplicada a um contrato já lido e
 * devolvendo o MOTIVO em português — é o texto que aparece na linha do lote.
 * `null` = faturável.
 *
 * Existe em dobro (filtro SQL e função) porque a prévia precisa filtrar no
 * banco, e a criação e o processamento precisam explicar a recusa de UM
 * contrato que pode ter mudado depois da prévia.
 */
function ineligibilityReason(contract: EligibilitySource, competence: string): string | null {
  const competenceLabel = formatCompetenceBr(competence);

  if (contract.status !== ContractStatus.ACTIVE) {
    return (
      `O contrato ${contract.number} está com a situação ` +
      `"${CONTRACT_STATUS_LABELS[contract.status]}" — só contratos ativos são faturados.`
    );
  }

  if (contract.client.status !== ClientStatus.ACTIVE) {
    return `O cliente "${contract.client.name}" está inativo. Reative o cadastro para faturar.`;
  }

  const { first, last } = competenceBounds(competence);
  const start = utcToIsoDate(contract.startDate);
  const end = contract.endDate ? utcToIsoDate(contract.endDate) : null;

  if (start > last) {
    return (
      `O contrato ${contract.number} começa em ${formatIsoDateBr(start)}, depois da ` +
      `competência ${competenceLabel}.`
    );
  }

  if (end !== null && end < first) {
    return (
      `O contrato ${contract.number} terminou em ${formatIsoDateBr(end)}, antes da ` +
      `competência ${competenceLabel}.`
    );
  }

  return null;
}

const PLACEHOLDER = /\{\s*(servi[cç]o|compet[eê]ncia|contrato|cliente)\s*\}/gi;

/**
 * Descrição final de uma fatura a partir do modelo.
 *
 * Os marcadores aceitam acento e maiúscula (`{Serviço}`, `{competência}`):
 * quem digita em português escreve assim, e um marcador que sai literal na
 * fatura de 300 clientes é o tipo de erro que só se descobre depois de enviar.
 */
export function renderDescription(
  template: string | null,
  values: { servico: string; competencia: string; contrato: string; cliente: string },
): string {
  const source = template && template.trim() ? template : DEFAULT_DESCRIPTION_TEMPLATE;

  return source
    .replace(PLACEHOLDER, (_match, name: string) => {
      const key = name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '') as keyof typeof values;
      return values[key];
    })
    .trim();
}

/**
 * Fatura ativa sem competência, emitida ou vencendo no mês: pode ser a cobrança
 * dele. Regra única para a prévia, para o processamento e para a escolha das
 * linhas quando os contratos passam do limite.
 */
function possibleDuplicateWhere(competence: string): Prisma.InvoiceWhereInput {
  const { first, last } = competenceBounds(competence);
  const month = { gte: isoDateToUtc(first), lte: isoDateToUtc(last) };

  return {
    competence: null,
    status: { not: InvoiceStatus.CANCELLED },
    OR: [{ issueDate: month }, { dueDate: month }],
  };
}

/**
 * Faturas sem competência que podem ser a cobrança do mês, por contrato — ver
 * "Fatura sem competência" no cabeçalho. Uma por contrato: a mais recente.
 *
 * "Ativa" é a situação GRAVADA diferente de CANCELLED: paga também conta, porque
 * já cobrou. Fatura avulsa (sem contrato) não entra — não há como saber de qual
 * contrato ela seria.
 */
async function findPossibleDuplicates(
  db: Prisma.TransactionClient | typeof prisma,
  contractIds: string[],
  competence: string,
): Promise<Map<string, PossibleDuplicate>> {
  const result = new Map<string, PossibleDuplicate>();
  if (contractIds.length === 0) return result;

  const invoices = await db.invoice.findMany({
    where: { ...possibleDuplicateWhere(competence), contractId: { in: contractIds } },
    select: { id: true, number: true, contractId: true, issueDate: true, dueDate: true },
    orderBy: [{ issueDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
  });

  for (const invoice of invoices) {
    // A primeira de cada contrato é a mais recente (ordenação acima).
    if (!invoice.contractId || result.has(invoice.contractId)) continue;

    result.set(invoice.contractId, {
      invoiceId: invoice.id,
      number: invoice.number,
      issueDate: utcToIsoDate(invoice.issueDate),
      dueDate: utcToIsoDate(invoice.dueDate),
    });
  }

  return result;
}

/** `FAT-… (sem competência, emitida em 01/12/2026, vencimento 10/12/2026)`. */
function describeDuplicate(duplicate: PossibleDuplicate): string {
  return (
    `${duplicate.number} (sem competência, emitida em ${formatIsoDateBr(duplicate.issueDate)}, ` +
    `vencimento ${formatIsoDateBr(duplicate.dueDate)})`
  );
}

/**
 * Linha de auditoria gravada DENTRO da transação da operação — ver "Auditoria
 * na mesma transação" no cabeçalho.
 *
 * Mesmos campos e regras de `recordAudit` (inclusive `sanitizeMetadata`), com
 * uma diferença deliberada: lá, uma falha é engolida; aqui, ela desfaz a
 * operação — fatura sem linha na trilha é justamente o buraco que a transação
 * fecha. Por isso o IP e o navegador, que vêm da requisição, são cortados no
 * tamanho das colunas: um cabeçalho comprido não pode impedir uma emissão.
 */
async function recordAuditInTransaction(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  input: AuditInput,
): Promise<void> {
  await tx.auditLog.create({
    data: {
      userId: actor.id,
      userName: actor.name,
      userEmail: actor.email,
      action: input.action,
      entity: input.entity,
      entityId: input.entityId ?? null,
      entityLabel: input.entityLabel ?? null,
      ip: actor.ip?.slice(0, 45) ?? null,
      userAgent: actor.userAgent?.slice(0, 255) ?? null,
      metadata: (sanitizeMetadata(input.metadata ?? null) ??
        Prisma.DbNull) as Prisma.InputJsonValue,
    },
  });
}

// ---------------------------------------------------------------------------
// Prévia
// ---------------------------------------------------------------------------

function resolveDueDate(input: PreviewBatchInput, contractDueDay: number): string {
  if (input.dueDateMode === 'FIXED' && input.dueDate) return input.dueDate;
  if (input.dueDateMode === 'CONTRACT_DAY' && input.dueMonth) {
    return dateInMonth(input.dueMonth, contractDueDay);
  }

  // Inalcançável: o schema exige a data (FIXED) ou o mês (CONTRACT_DAY).
  throw AppError.validation('Informe o vencimento.', [
    {
      field: input.dueDateMode === 'FIXED' ? 'dueDate' : 'dueMonth',
      message: 'Informe o vencimento.',
    },
  ]);
}

const PREVIEW_CONTRACT_SELECT = {
  id: true,
  number: true,
  serviceType: true,
  monthlyValue: true,
  dueDay: true,
  client: { select: { id: true, name: true, cpfCnpj: true } },
} satisfies Prisma.ContractSelect;

const PREVIEW_ORDER: Prisma.ContractOrderByWithRelationInput[] = [
  { client: { name: 'asc' } },
  { number: 'asc' },
];

/**
 * Escolhe as linhas da prévia quando há mais contratos do que cabem num lote:
 * primeiro os que ainda faltam cobrar, e os já cobrados só no espaço que sobrar.
 *
 * Cortar simplesmente os primeiros da ordem alfabética travava a emissão: com
 * os 500 primeiros já faturados, toda prévia seguinte trazia os mesmos 500
 * bloqueados e nunca chegava aos que faltavam.
 */
async function pickPreviewContracts(where: Prisma.ContractWhereInput, competence: string) {
  const charged: Prisma.ContractWhereInput = {
    invoices: {
      some: {
        OR: [
          { competence, contractCompetenceKey: { not: null } },
          possibleDuplicateWhere(competence),
        ],
      },
    },
  };
  const unchargedWhere: Prisma.ContractWhereInput = { AND: [where, { NOT: charged }] };

  const [uncharged, unchargedTotal] = await Promise.all([
    prisma.contract.findMany({
      where: unchargedWhere,
      select: { id: true },
      orderBy: PREVIEW_ORDER,
      take: MAX_BATCH_ITEMS,
    }),
    prisma.contract.count({ where: unchargedWhere }),
  ]);

  const room = MAX_BATCH_ITEMS - uncharged.length;
  const filler =
    room > 0
      ? await prisma.contract.findMany({
          where: { AND: [where, charged] },
          select: { id: true },
          orderBy: PREVIEW_ORDER,
          take: room,
        })
      : [];

  // Relidos juntos para a tela manter a ordem de sempre: cliente e número.
  const contracts = await prisma.contract.findMany({
    where: { id: { in: [...uncharged, ...filler].map((contract) => contract.id) } },
    select: PREVIEW_CONTRACT_SELECT,
    orderBy: PREVIEW_ORDER,
  });

  return { contracts, remaining: Math.max(0, unchargedTotal - uncharged.length) };
}

/**
 * Monta a prévia: os contratos faturáveis na competência, com a fatura que
 * cada um geraria. Não grava nada.
 *
 * O total soma só as linhas que vão virar fatura. Ficam de fora as que a
 * criação recusaria (avisos de vencimento e de descrição) e as que o
 * processamento ignoraria: `alreadyInvoiced` e `possibleDuplicate` — esta
 * também com aviso, porque é a pessoa quem decide se a fatura antiga é do mês.
 */
export async function previewBatch(input: PreviewBatchInput): Promise<BatchPreview> {
  const issueDate = today();
  const conditions: Prisma.ContractWhereInput[] = [eligibleContractWhere(input.competence)];

  if (input.clientIds?.length) conditions.push({ clientId: { in: input.clientIds } });
  if (input.contractIds?.length) conditions.push({ id: { in: input.contractIds } });

  if (input.search) {
    const term = input.search.trim();
    const digits = term.replace(/\D/g, '');

    // Mesma busca da listagem de contratos: número, serviço, nome do cliente
    // e — só se o termo tiver dígitos — documento sem máscara.
    const search: Prisma.ContractWhereInput[] = [
      { number: { contains: term, mode: 'insensitive' } },
      { serviceType: { contains: term, mode: 'insensitive' } },
      { client: { name: { contains: term, mode: 'insensitive' } } },
      { client: { companyName: { contains: term, mode: 'insensitive' } } },
    ];

    if (digits.length > 0) search.push({ client: { cpfCnpj: { contains: digits } } });

    conditions.push({ OR: search });
  }

  // Um a mais que o teto: é como se sabe que há mais contratos do que cabem.
  const contracts = await prisma.contract.findMany({
    where: { AND: conditions },
    select: PREVIEW_CONTRACT_SELECT,
    orderBy: PREVIEW_ORDER,
    take: MAX_BATCH_ITEMS + 1,
  });

  const truncated = contracts.length > MAX_BATCH_ITEMS;
  const { contracts: selected, remaining } = truncated
    ? await pickPreviewContracts({ AND: conditions }, input.competence)
    : { contracts, remaining: 0 };

  const keys = selected
    .map((contract) =>
      contractCompetenceKey({
        contractId: contract.id,
        competence: input.competence,
        status: 'PENDING',
      }),
    )
    .filter((key): key is string => key !== null);

  const invoiced = await prisma.invoice.findMany({
    where: { contractCompetenceKey: { in: keys } },
    select: { id: true, number: true, contractId: true },
  });

  const invoicedByContract = new Map(invoiced.map((invoice) => [invoice.contractId, invoice]));
  const duplicates = await findPossibleDuplicates(
    prisma,
    selected.map((contract) => contract.id),
    input.competence,
  );
  const competenceLabel = formatCompetenceBr(input.competence);

  let count = 0;
  let amountCents = 0;

  const items = selected.map((contract): BatchPreviewItem => {
    const description = renderDescription(input.description ?? null, {
      servico: contract.serviceType,
      competencia: competenceLabel,
      contrato: contract.number,
      cliente: contract.client.name,
    });
    const dueDate = resolveDueDate(input, contract.dueDay);
    const existing = invoicedByContract.get(contract.id);
    const duplicate = duplicates.get(contract.id) ?? null;

    const warnings: string[] = [];

    if (dueDate < issueDate) warnings.push('Vencimento anterior à emissão.');
    if (description.length === 0) {
      warnings.push('Descrição vazia — preencha a linha ou ajuste o modelo.');
    }
    if (description.length > DESCRIPTION_MAX_LENGTH) {
      warnings.push(
        `Descrição com ${description.length} caracteres — o máximo é ` +
          `${DESCRIPTION_MAX_LENGTH}. Encurte o modelo ou edite a linha.`,
      );
    }

    if (duplicate) {
      warnings.push(
        `Possível duplicidade: a fatura ${describeDuplicate(duplicate)} pode ser deste mês.`,
      );
    }

    if (!existing && !duplicate && warnings.length === 0) {
      count += 1;
      amountCents += toCents(contract.monthlyValue);
    }

    return {
      contractId: contract.id,
      contractNumber: contract.number,
      serviceType: contract.serviceType,
      clientId: contract.client.id,
      clientName: contract.client.name,
      clientDocument: contract.client.cpfCnpj,
      amount: contract.monthlyValue.toFixed(2),
      description,
      dueDate,
      alreadyInvoiced: existing ? { invoiceId: existing.id, number: existing.number } : null,
      possibleDuplicate: duplicate,
      warnings,
    };
  });

  return {
    competence: input.competence,
    issueDate,
    items,
    totals: { count, amount: fromCents(amountCents) },
    truncated,
    remaining,
  };
}

// ---------------------------------------------------------------------------
// Criação (grava o pedido; nenhuma fatura ainda)
// ---------------------------------------------------------------------------

/**
 * Grava o lote e seus itens PENDING.
 *
 * Revalida cada linha contra o banco porque a prévia pode ter envelhecido: o
 * contrato pode ter sido encerrado entre "Carregar prévia" e "Emitir".
 * Contrato que JÁ tem fatura na competência é aceito de propósito — o item
 * vira SKIPPED no processamento, com o número da fatura existente, o que
 * registra no lote por que aquela cobrança não saiu.
 *
 * Idempotência: a mesma `idempotencyKey` devolve o lote já criado
 * (`replayed: true`), seja num reenvio posterior, seja em duas requisições
 * simultâneas (a perdedora esbarra no índice único e devolve o da vencedora)
 * — desde que o pedido seja o MESMO; ver `replayBatch`. O reenvio igual NÃO é
 * revalidado: o pedido já foi aceito uma vez, e recusá-lo agora porque um
 * contrato mudou faria a interface achar que nada foi criado.
 *
 * A linha `CREATE INVOICE_BATCH` da auditoria é gravada na transação do lote.
 */
export async function createBatch(
  input: CreateBatchInput,
  user: AuthenticatedUser,
): Promise<{ batch: BatchDetail; replayed: boolean }> {
  const replay = await findBatchByKey(input.idempotencyKey);
  if (replay) return replayBatch(replay, input);

  const issueDate = today();

  const contracts = await prisma.contract.findMany({
    where: { id: { in: input.items.map((item) => item.contractId) } },
    select: {
      id: true,
      number: true,
      status: true,
      startDate: true,
      endDate: true,
      client: { select: { id: true, name: true, status: true } },
    },
  });

  const contractById = new Map(contracts.map((contract) => [contract.id, contract]));
  const issues: FieldIssue[] = [];

  input.items.forEach((item, index) => {
    const contract = contractById.get(item.contractId);

    if (!contract) {
      issues.push({
        field: `items.${index}.contractId`,
        message: 'Contrato não encontrado — pode ter sido excluído. Carregue a prévia de novo.',
      });
      return;
    }

    const reason = ineligibilityReason(contract, input.competence);
    if (reason) issues.push({ field: `items.${index}.contractId`, message: reason });

    // Todas as faturas do lote são emitidas hoje, e a regra da fatura avulsa
    // vale aqui: não se emite fatura já vencida.
    if (item.dueDate < issueDate) {
      issues.push({
        field: `items.${index}.dueDate`,
        message: 'O vencimento não pode ser anterior à data de emissão (hoje).',
      });
    }
  });

  const firstIssue = issues[0];

  if (firstIssue) {
    const line = Number(firstIssue.field.split('.')[1]) + 1;
    const lead = issues.length === 1 ? '' : `Há ${issues.length} problemas no lote. `;
    throw AppError.validation(`${lead}Linha ${line}: ${firstIssue.message}`, issues);
  }

  const totalCents = input.items.reduce((sum, item) => sum + toCents(item.amount), 0);
  const totalAmount = fromCents(totalCents);

  let batchId: string;

  try {
    batchId = await prisma.$transaction(async (tx) => {
      const number = await allocateBatchNumber(tx, issueDate);

      const batch = await tx.invoiceBatch.create({
        data: {
          number,
          idempotencyKey: input.idempotencyKey,
          competence: input.competence,
          description: input.description ?? null,
          issueDate: isoDateToUtc(issueDate),
          totalItems: input.items.length,
          totalAmount,
          createdById: user.id,
          createdByName: user.name.slice(0, 120),
        },
        select: { id: true },
      });

      // Um INSERT só para os até 500 itens: um por linha seria meio milhar de
      // idas ao banco dentro da transação.
      await tx.invoiceBatchItem.createMany({
        data: input.items.map((item, index) => {
          // Presente: conferido no laço de validação acima.
          const contract = contractById.get(item.contractId)!;

          return {
            batchId: batch.id,
            position: index + 1,
            clientId: contract.client.id,
            contractId: contract.id,
            // Cópias dos nomes: o item continua legível mesmo que o cliente
            // ou o contrato seja excluído depois.
            clientName: contract.client.name.slice(0, 180),
            contractNumber: contract.number,
            description: item.description,
            amount: fromCents(toCents(item.amount)),
            dueDate: isoDateToUtc(item.dueDate),
          };
        }),
      });

      // Na transação do lote: a perdedora de uma corrida na mesma chave desfaz
      // a sua linha junto com o lote que não chegou a existir.
      await recordAuditInTransaction(tx, user, {
        action: 'CREATE',
        entity: 'INVOICE_BATCH',
        entityId: batch.id,
        entityLabel: number,
        metadata: {
          competencia: input.competence,
          faturas: input.items.length,
          valor: totalAmount,
        },
      });

      return batch.id;
    }, ITEM_TRANSACTION);
  } catch (error) {
    // Duas requisições com a mesma chave ao mesmo tempo: as duas passaram pela
    // consulta inicial, e o índice único escolheu a vencedora.
    if (isUniqueViolationOn(error, 'idempotencyKey')) {
      const existing = await findBatchByKey(input.idempotencyKey);
      if (existing) return replayBatch(existing, input);
    }

    throw error;
  }

  return { batch: await getBatchDetail(batchId), replayed: false };
}

/** O pedido gravado sob uma chave de idempotência — o que o reenvio precisa repetir. */
interface StoredBatchRequest {
  id: string;
  number: string;
  competence: string;
  items: Array<{
    contractId: string | null;
    amount: Prisma.Decimal;
    dueDate: Date;
    description: string;
  }>;
}

async function findBatchByKey(idempotencyKey: string): Promise<StoredBatchRequest | null> {
  return prisma.invoiceBatch.findUnique({
    where: { idempotencyKey },
    select: {
      id: true,
      number: true,
      competence: true,
      items: { select: { contractId: true, amount: true, dueDate: true, description: true } },
    },
  });
}

/** Um item reduzido ao que o define: contrato, valor em centavos, vencimento e descrição. */
function itemSignature(
  contractId: string | null,
  cents: number,
  dueDate: string,
  description: string,
): string {
  return JSON.stringify([contractId, cents, dueDate, description]);
}

/**
 * Reenvio da mesma chave: devolve o lote se o pedido for o MESMO — mesma
 * competência e o mesmo conjunto de itens, em qualquer ordem —, ou 409.
 *
 * Sem a comparação, o caso perigoso passava: a resposta da 1ª tentativa se
 * perde, a pessoa muda a seleção ou um valor e reenvia, e a interface (que
 * guardou a chave) recebe de volta o lote ANTIGO — com itens que ela
 * desmarcou — e o processa. Diferente, a resposta é dizer que o lote existe.
 */
async function replayBatch(
  stored: StoredBatchRequest,
  input: CreateBatchInput,
): Promise<{ batch: BatchDetail; replayed: true }> {
  const storedItems = stored.items
    .map((item) =>
      itemSignature(
        item.contractId,
        toCents(item.amount),
        utcToIsoDate(item.dueDate),
        item.description,
      ),
    )
    .sort();
  const sentItems = input.items
    .map((item) =>
      itemSignature(item.contractId, toCents(item.amount), item.dueDate, item.description),
    )
    .sort();

  const same =
    stored.competence === input.competence &&
    storedItems.length === sentItems.length &&
    storedItems.every((signature, index) => signature === sentItems[index]);

  if (!same) {
    throw AppError.conflict(
      `Este envio já criou o lote ${stored.number} com outros itens. Abra o lote existente ` +
        'ou gere uma nova prévia.',
    );
  }

  return { batch: await getBatchDetail(stored.id), replayed: true };
}

// ---------------------------------------------------------------------------
// Processamento
// ---------------------------------------------------------------------------

interface BatchContext {
  id: string;
  number: string;
  competence: string;
  issueDate: string;
}

/**
 * Desfecho de uma reserva de item. `UNTOUCHED` = esta chamada não gravou nada
 * no item: outra chamada ficou com ele, ou o orçamento acabou antes de
 * refazê-lo (e ele continua PENDING para a próxima chamada).
 */
type ItemOutcome = 'CREATED' | 'SKIPPED' | 'FAILED' | 'UNTOUCHED';

export interface ProcessBatchOptions {
  /**
   * SÓ PARA TESTES: encurta o orçamento de tempo, para provar o corte entre
   * um item e outro sem esperar 8 s. Produção nunca passa este campo — de
   * propósito não é variável de ambiente, que alguém poderia mudar no servidor.
   */
  timeBudgetMs?: number;
}

/**
 * Erro ocorrido DEPOIS de reservar um item. Carrega o id para que o item seja
 * marcado como FAILED fora da transação — que, a essa altura, já foi desfeita.
 */
class LockedItemError extends Error {
  constructor(
    readonly itemId: string,
    readonly original: unknown,
  ) {
    super(original instanceof Error ? original.message : String(original));
    this.name = 'LockedItemError';
  }
}

function isUniqueRace(error: unknown): boolean {
  return (
    isUniqueViolationOn(error, 'number') || isUniqueViolationOn(error, 'contractCompetenceKey')
  );
}

/**
 * Processa itens PENDING até `maxItems` ou até o orçamento de tempo acabar.
 *
 * Cada fatura grava a própria linha de auditoria na transação que a cria; a
 * varredura de alertas é pedida mesmo quando a chamada cai no meio (`finally`),
 * porque as faturas já confirmadas existem de qualquer jeito.
 */
export async function processBatch(
  batchId: string,
  maxItems: number,
  user: AuthenticatedUser,
  options: ProcessBatchOptions = {},
): Promise<BatchProgress> {
  const deadline = Date.now() + (options.timeBudgetMs ?? PROCESS_TIME_BUDGET_MS);

  const batch = await prisma.invoiceBatch.findUnique({
    where: { id: batchId },
    select: { id: true, number: true, competence: true, issueDate: true },
  });

  if (!batch) throw AppError.notFound('Lote não encontrado.');

  const context: BatchContext = {
    id: batch.id,
    number: batch.number,
    competence: batch.competence,
    issueDate: utcToIsoDate(batch.issueDate),
  };

  // `handled` limita quantos itens esta chamada TENTA; `processedNow` conta
  // só os que ela efetivamente gravou.
  let handled = 0;
  let processedNow = 0;
  let created = 0;

  try {
    while (handled < maxItems && Date.now() < deadline) {
      const outcome = await processNextItem(context, user, deadline);
      if (outcome === null) break;

      handled += 1;
      if (outcome === 'UNTOUCHED') continue;

      processedNow += 1;
      if (outcome === 'CREATED') created += 1;
    }

    const { pending } = await settleCompletion(batch.id);

    return { batch: await getBatchSummary(batch.id), processedNow, done: pending === 0 };
  } finally {
    if (created > 0) requestResweep();
  }
}

/**
 * Reserva e processa o próximo item PENDING. `null` = nenhum disponível
 * (acabaram, ou os que restam estão reservados por outra chamada).
 */
async function processNextItem(
  batch: BatchContext,
  actor: AuthenticatedUser,
  deadline: number,
): Promise<ItemOutcome | null> {
  // Depois de um P2002 refaz-se o MESMO item, e não "o próximo PENDING": é o
  // que faz as tentativas valerem por item. Sem isso, se outra chamada pegasse
  // o item no meio-tempo, a nova tentativa caía no vizinho — que herdava a
  // contagem e podia ser dado como falho sem ter tido as três chances.
  let retryItemId: string | null = null;

  for (let attempt = 1; ; attempt += 1) {
    const itemId = retryItemId;

    try {
      return await prisma.$transaction(async (tx) => {
        // SKIP LOCKED: o item que outra chamada está processando agora fica de
        // fora, em vez de fazer esta esperar por ele.
        const rows =
          itemId === null
            ? await tx.$queryRaw<{ id: string }[]>`
                SELECT "id" FROM "invoice_batch_items"
                WHERE "batch_id" = ${batch.id} AND "status" = 'PENDING'
                ORDER BY "position"
                LIMIT 1
                FOR UPDATE SKIP LOCKED
              `
            : await tx.$queryRaw<{ id: string }[]>`
                SELECT "id" FROM "invoice_batch_items"
                WHERE "id" = ${itemId} AND "status" = 'PENDING'
                FOR UPDATE SKIP LOCKED
              `;

        const picked = rows[0];

        // Na nova tentativa, sumir da fila quer dizer que outra chamada
        // reservou ou concluiu o item: o desfecho é dela.
        if (!picked) return itemId === null ? null : 'UNTOUCHED';

        try {
          return await processLockedItem(tx, batch, picked.id, actor);
        } catch (error) {
          throw new LockedItemError(picked.id, error);
        }
      }, ITEM_TRANSACTION);
    } catch (error) {
      // Falha antes de reservar qualquer item (banco fora do ar, pool
      // esgotado): não há item a marcar. A requisição falha e a interface
      // oferece "Tentar de novo" — o lote continua de onde estava.
      if (!(error instanceof LockedItemError)) throw error;

      // Corrida no índice único: a transação inteira foi desfeita, então
      // refazer do zero é seguro. A nova tentativa enxerga a fatura
      // concorrente (→ SKIPPED) ou calcula outro número.
      if (isUniqueRace(error.original) && attempt < MAX_ITEM_ATTEMPTS) {
        // Orçamento estourado: nada de nova tentativa (é o que segura o pior
        // caso em ~20 s). O item continua PENDING e a próxima chamada o refaz.
        if (Date.now() >= deadline) return 'UNTOUCHED';

        retryItemId = error.itemId;
        continue;
      }

      const marked = await markItemFailed(error.itemId, batch.id, error.original);
      return marked ? 'FAILED' : 'UNTOUCHED';
    }
  }
}

/** Dentro da transação, com a linha do item já reservada. */
async function processLockedItem(
  tx: Prisma.TransactionClient,
  batch: BatchContext,
  itemId: string,
  actor: AuthenticatedUser,
): Promise<'CREATED' | 'SKIPPED' | 'FAILED'> {
  const item = await tx.invoiceBatchItem.findUniqueOrThrow({
    where: { id: itemId },
    select: {
      id: true,
      clientId: true,
      description: true,
      amount: true,
      dueDate: true,
      contract: {
        select: {
          id: true,
          number: true,
          status: true,
          startDate: true,
          endDate: true,
          clientId: true,
          client: { select: { name: true, status: true } },
        },
      },
    },
  });

  const processedAt = new Date();

  // Problema de REGRA não é exceção: o item é encerrado como FAILED na mesma
  // transação, com o motivo, e o laço segue para o próximo.
  const fail = async (message: string): Promise<'FAILED'> => {
    await tx.invoiceBatchItem.update({
      where: { id: item.id },
      data: {
        status: InvoiceBatchItemStatus.FAILED,
        message,
        attempts: { increment: 1 },
        processedAt,
      },
    });
    return 'FAILED';
  };

  const skip = async (invoiceId: string, message: string): Promise<'SKIPPED'> => {
    await tx.invoiceBatchItem.update({
      where: { id: item.id },
      data: {
        status: InvoiceBatchItemStatus.SKIPPED,
        invoiceId,
        message,
        attempts: { increment: 1 },
        processedAt,
      },
    });
    return 'SKIPPED';
  };

  const contract = item.contract;

  if (!contract) {
    return fail('O contrato foi excluído depois da criação do lote.');
  }

  if (contract.clientId !== item.clientId) {
    return fail(
      'O contrato passou para outro cliente depois da criação do lote. Emita esta fatura ' +
        'pela tela de faturas.',
    );
  }

  const reason = ineligibilityReason(contract, batch.competence);
  if (reason) return fail(reason);

  const dueDate = utcToIsoDate(item.dueDate);

  if (dueDate < batch.issueDate) {
    return fail('Vencimento anterior à data de emissão do lote.');
  }

  const existing = await findInvoiceByContractCompetence(tx, contract.id, batch.competence);

  if (existing) {
    return skip(
      existing.id,
      `Já existe a fatura ${existing.number} para este contrato nesta competência.`,
    );
  }

  // Fatura sem competência no mês (ver o cabeçalho do módulo): na dúvida, não
  // se cobra de novo — a mensagem diz como desfazer o falso alarme.
  const duplicate = (await findPossibleDuplicates(tx, [contract.id], batch.competence)).get(
    contract.id,
  );

  if (duplicate) {
    return skip(
      duplicate.invoiceId,
      `Possível duplicidade com a fatura ${describeDuplicate(duplicate)}. Se ela for deste ` +
        'mês, nada a fazer. Se for de outro mês, edite-a e informe a competência correta; ' +
        'depois gere o lote de novo.',
    );
  }

  const number = await allocateInvoiceNumber(tx, batch.issueDate);
  const amount = item.amount.toFixed(2);

  const invoice = await createInvoiceRecord(
    tx,
    {
      clientId: contract.clientId,
      contractId: contract.id,
      number,
      description: item.description,
      notes: null,
      amount,
      issueDate: batch.issueDate,
      dueDate,
      competence: batch.competence,
      batchId: batch.id,
      batchNumber: batch.number,
    },
    actor.id,
  );

  // A mesma ação `CREATE INVOICE` da emissão avulsa — a trilha de uma fatura
  // não depende de por onde ela foi emitida —, com o lote no metadata.
  await recordAuditInTransaction(tx, actor, {
    action: 'CREATE',
    entity: 'INVOICE',
    entityId: invoice.id,
    entityLabel: invoice.number,
    metadata: { lote: batch.number, competencia: batch.competence, valor: amount },
  });

  await tx.invoiceBatchItem.update({
    where: { id: item.id },
    data: {
      status: InvoiceBatchItemStatus.CREATED,
      invoiceId: invoice.id,
      message: null,
      attempts: { increment: 1 },
      processedAt,
    },
  });

  return 'CREATED';
}

/**
 * Marca como FAILED um item cuja transação caiu. Devolve se gravou — é por
 * isso que `processedNow` conta, e não por ter tentado.
 *
 * Só grava item ainda PENDING e livre (`FOR UPDATE SKIP LOCKED`): não
 * sobrescreve um item que outra chamada concluiu nesse meio-tempo — ou que
 * esta mesma concluiu, se o erro veio depois do COMMIT (rede caindo na
 * resposta do banco) — nem espera por um que outra chamada está processando
 * agora: o desfecho é dela, e esperar só esticaria esta chamada.
 */
async function markItemFailed(itemId: string, batchId: string, error: unknown): Promise<boolean> {
  let message: string;

  if (isAppError(error)) {
    // Erros da aplicação já são escritos para o usuário.
    message = error.message;
  } else if (isUniqueRace(error)) {
    message =
      `Não foi possível reservar um número para a fatura depois de ${MAX_ITEM_ATTEMPTS} ` +
      'tentativas (muitas emissões ao mesmo tempo). Use "Repetir as que falharam".';
  } else {
    // Detalhe técnico vai para o log do servidor, nunca para a tela.
    console.error('[lote de faturas] falha inesperada ao gerar fatura', {
      batchId,
      itemId,
      error: error instanceof Error ? error.message : String(error),
    });
    message =
      'Erro inesperado ao gerar a fatura. Use "Repetir as que falharam" para tentar de ' +
      'novo; se o erro continuar, avise o suporte.';
  }

  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "invoice_batch_items"
      WHERE "id" = ${itemId} AND "status" = 'PENDING'
      FOR UPDATE SKIP LOCKED
    `;

    if (rows.length === 0) return false;

    await tx.invoiceBatchItem.update({
      where: { id: itemId },
      data: {
        status: InvoiceBatchItemStatus.FAILED,
        message: message.slice(0, 500),
        attempts: { increment: 1 },
        processedAt: new Date(),
      },
    });

    return true;
  }, SHORT_TRANSACTION);
}

/**
 * Grava `completedAt` quando não resta item PENDING (só se ainda nulo — é
 * idempotente). Devolve quantos restam e o `completedAt` resultante.
 *
 * A linha do lote é travada (`FOR NO KEY UPDATE`, que não bloqueia as faturas
 * novas apontando para ele) porque "repetir as que falharam" trava a mesma
 * linha antes de devolver itens à fila: sem isso, uma contagem feita um
 * instante antes do retry poderia marcar como concluído um lote que acabou de
 * ganhar itens pendentes.
 */
async function settleCompletion(
  batchId: string,
): Promise<{ pending: number; completedAt: Date | null }> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT "id" FROM "invoice_batches" WHERE "id" = ${batchId} FOR NO KEY UPDATE
    `;

    const pending = await tx.invoiceBatchItem.count({
      where: { batchId, status: InvoiceBatchItemStatus.PENDING },
    });

    // Lido pelo modelo, com a linha já travada: o valor não muda até o COMMIT.
    const batch = await tx.invoiceBatch.findUnique({
      where: { id: batchId },
      select: { completedAt: true },
    });

    let completedAt = batch?.completedAt ?? null;

    if (batch && pending === 0 && completedAt === null) {
      completedAt = new Date();
      await tx.invoiceBatch.updateMany({
        where: { id: batchId, completedAt: null },
        data: { completedAt },
      });
    }

    return { pending, completedAt };
  }, SHORT_TRANSACTION);
}

/**
 * `completedAt` de um lote já lido, acertado se ficou para trás.
 *
 * Quem grava `completedAt` é a chamada de `/process` que fecha o último item —
 * mas, se ela cair depois do COMMIT desse item, o lote fica sem pendências e
 * sem `completedAt` para sempre (ninguém mais processa um lote sem
 * pendências). A leitura confere e grava: barato, porque só faz algo no caso
 * raro, e idempotente.
 */
async function settleOnRead(
  batch: { id: string; completedAt: Date | null },
  pending: number,
): Promise<Date | null> {
  if (pending > 0 || batch.completedAt !== null) return batch.completedAt;
  return (await settleCompletion(batch.id)).completedAt;
}

// ---------------------------------------------------------------------------
// Repetir as que falharam
// ---------------------------------------------------------------------------

/**
 * Devolve à fila (FAILED → PENDING) os itens com erro — todos, ou os
 * informados. Os já gerados e os ignorados não são tocados: repetir nunca
 * duplica uma fatura, e o índice contrato+competência garante isso mesmo que
 * alguém tente.
 */
export async function retryBatch(
  batchId: string,
  itemIds: string[] | undefined,
): Promise<{ progress: BatchProgress; retried: number }> {
  const retried = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "invoice_batches" WHERE "id" = ${batchId} FOR NO KEY UPDATE
    `;

    if (locked.length === 0) throw AppError.notFound('Lote não encontrado.');

    const { count } = await tx.invoiceBatchItem.updateMany({
      where: {
        batchId,
        status: InvoiceBatchItemStatus.FAILED,
        ...(itemIds ? { id: { in: itemIds } } : {}),
      },
      data: {
        status: InvoiceBatchItemStatus.PENDING,
        message: null,
        invoiceId: null,
        processedAt: null,
      },
    });

    if (count === 0) {
      throw AppError.conflict(
        itemIds
          ? 'Nenhum dos itens selecionados está com erro — talvez já tenham sido repetidos. ' +
              'Atualize a página.'
          : 'Este lote não tem itens com erro para repetir.',
      );
    }

    await tx.invoiceBatch.update({ where: { id: batchId }, data: { completedAt: null } });

    return count;
  }, ITEM_TRANSACTION);

  return {
    progress: { batch: await getBatchSummary(batchId), processedNow: 0, done: false },
    retried,
  };
}

// ---------------------------------------------------------------------------
// Leitura
// ---------------------------------------------------------------------------

const BATCH_SELECT = {
  id: true,
  number: true,
  competence: true,
  description: true,
  issueDate: true,
  totalItems: true,
  totalAmount: true,
  createdByName: true,
  createdAt: true,
  completedAt: true,
} as const satisfies Prisma.InvoiceBatchSelect;

type BatchRow = Prisma.InvoiceBatchGetPayload<{ select: typeof BATCH_SELECT }>;

interface BatchStats {
  counts: BatchCounts;
  createdCents: number;
}

function emptyStats(): BatchStats {
  return {
    counts: { total: 0, pending: 0, created: 0, skipped: 0, failed: 0 },
    createdCents: 0,
  };
}

function addToStats(
  stats: BatchStats,
  status: InvoiceBatchItemStatus,
  count: number,
  amountCents: number,
): void {
  stats.counts.total += count;

  switch (status) {
    case InvoiceBatchItemStatus.PENDING:
      stats.counts.pending += count;
      break;
    case InvoiceBatchItemStatus.CREATED:
      stats.counts.created += count;
      stats.createdCents += amountCents;
      break;
    case InvoiceBatchItemStatus.SKIPPED:
      stats.counts.skipped += count;
      break;
    case InvoiceBatchItemStatus.FAILED:
      stats.counts.failed += count;
      break;
  }
}

/** Contagens por situação de vários lotes, numa consulta agrupada. */
async function loadStats(batchIds: string[]): Promise<Map<string, BatchStats>> {
  const result = new Map<string, BatchStats>(batchIds.map((id) => [id, emptyStats()]));
  if (batchIds.length === 0) return result;

  const groups = await prisma.invoiceBatchItem.groupBy({
    by: ['batchId', 'status'],
    where: { batchId: { in: batchIds } },
    _count: { _all: true },
    _sum: { amount: true },
  });

  for (const group of groups) {
    const stats = result.get(group.batchId);
    if (!stats) continue;
    addToStats(stats, group.status, group._count._all, toCents(group._sum.amount ?? 0));
  }

  return result;
}

function toBatchSummary(batch: BatchRow, stats: BatchStats): BatchSummary {
  return {
    id: batch.id,
    number: batch.number,
    competence: batch.competence,
    description: batch.description,
    issueDate: utcToIsoDate(batch.issueDate),
    totalItems: batch.totalItems,
    totalAmount: batch.totalAmount.toFixed(2),
    createdByName: batch.createdByName,
    createdAt: batch.createdAt.toISOString(),
    completedAt: batch.completedAt?.toISOString() ?? null,
    counts: stats.counts,
    createdAmount: fromCents(stats.createdCents),
  };
}

async function getBatchSummary(batchId: string): Promise<BatchSummary> {
  const batch = await prisma.invoiceBatch.findUnique({
    where: { id: batchId },
    select: BATCH_SELECT,
  });

  if (!batch) throw AppError.notFound('Lote não encontrado.');

  const stats = (await loadStats([batch.id])).get(batch.id) ?? emptyStats();
  const completedAt = await settleOnRead(batch, stats.counts.pending);

  return toBatchSummary({ ...batch, completedAt }, stats);
}

/** Lotes, os mais recentes primeiro. */
export async function listBatches(
  page: number,
  pageSize: number,
): Promise<PaginatedResult<BatchSummary>> {
  const [total, batches] = await prisma.$transaction([
    prisma.invoiceBatch.count(),
    prisma.invoiceBatch.findMany({
      select: BATCH_SELECT,
      // Desempate pelo número: dois lotes no mesmo milissegundo não trocam de
      // lugar entre uma página e outra.
      orderBy: [{ createdAt: 'desc' }, { number: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  const stats = await loadStats(batches.map((batch) => batch.id));
  const items: BatchSummary[] = [];

  // Um por vez: `settleOnRead` só toca o banco no caso raro, e em série não
  // disputa o pool de conexões se houver mais de um.
  for (const batch of batches) {
    const batchStats = stats.get(batch.id) ?? emptyStats();
    const completedAt = await settleOnRead(batch, batchStats.counts.pending);
    items.push(toBatchSummary({ ...batch, completedAt }, batchStats));
  }

  return {
    items,
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

/** Lote com todos os itens (no máximo 500), na ordem de processamento. */
export async function getBatchDetail(batchId: string): Promise<BatchDetail> {
  const batch = await prisma.invoiceBatch.findUnique({
    where: { id: batchId },
    select: {
      ...BATCH_SELECT,
      items: {
        orderBy: { position: 'asc' },
        select: {
          id: true,
          position: true,
          clientId: true,
          clientName: true,
          contractId: true,
          contractNumber: true,
          description: true,
          amount: true,
          dueDate: true,
          status: true,
          message: true,
          attempts: true,
          processedAt: true,
          invoice: { select: { id: true, number: true, status: true, dueDate: true } },
        },
      },
    },
  });

  if (!batch) throw AppError.notFound('Lote não encontrado.');

  const referenceIso = today();
  const stats = emptyStats();

  const items = batch.items.map((item): BatchItem => {
    addToStats(stats, item.status, 1, toCents(item.amount));

    return {
      id: item.id,
      position: item.position,
      clientId: item.clientId,
      clientName: item.clientName,
      contractId: item.contractId,
      contractNumber: item.contractNumber,
      description: item.description,
      amount: item.amount.toFixed(2),
      dueDate: utcToIsoDate(item.dueDate),
      status: item.status,
      message: item.message,
      attempts: item.attempts,
      processedAt: item.processedAt?.toISOString() ?? null,
      // Situação EFETIVA da fatura (vencida é derivada da data), como no resto
      // da API.
      invoice: item.invoice
        ? {
            id: item.invoice.id,
            number: item.invoice.number,
            status: effectiveInvoiceStatus(item.invoice.status, item.invoice.dueDate, referenceIso),
          }
        : null,
    };
  });

  const completedAt = await settleOnRead(batch, stats.counts.pending);

  return { ...toBatchSummary({ ...batch, completedAt }, stats), items };
}

// ---------------------------------------------------------------------------
// PDFs em ZIP, em partes
// ---------------------------------------------------------------------------

export interface BatchPdfZip {
  batchNumber: string;
  filename: string;
  body: Buffer;
  /** PDFs disponíveis no lote (itens gerados com a fatura ainda existente). */
  total: number;
  offset: number;
  /** Onde começa a próxima parte; `null` quando esta foi a última. */
  nextOffset: number | null;
  /** PDFs nesta parte. */
  count: number;
}

export interface BatchPdfZipOptions {
  /**
   * SÓ PARA TESTES: teto de bytes menor que o de produção, para exercitar a
   * divisão em partes sem gerar megabytes de PDF. Produção nunca passa este
   * campo — de propósito não é variável de ambiente.
   */
  maxBytes?: number;
}

/**
 * Uma PARTE do ZIP com os PDFs das faturas geradas pelo lote.
 *
 * Em partes porque a Vercel limita a resposta a 4,5 MB: cada chamada junta
 * PDFs a partir de `offset` até o teto de bytes, de arquivos ou de tempo, e
 * diz onde continuar. Sempre entra ao menos um PDF, para que um arquivo maior
 * que o teto não trave o download inteiro.
 *
 * O item gerado cuja fatura foi excluída depois (o vínculo vira NULL) não tem
 * o que imprimir e fica de fora da conta.
 */
export async function buildBatchPdfZip(
  batchId: string,
  offset: number,
  options: BatchPdfZipOptions = {},
): Promise<BatchPdfZip> {
  const maxBytes = options.maxBytes ?? ZIP_MAX_BYTES;

  const batch = await prisma.invoiceBatch.findUnique({
    where: { id: batchId },
    select: { id: true, number: true },
  });

  if (!batch) throw AppError.notFound('Lote não encontrado.');

  const items = await prisma.invoiceBatchItem.findMany({
    where: { batchId, status: InvoiceBatchItemStatus.CREATED, invoiceId: { not: null } },
    orderBy: { position: 'asc' },
    select: { invoiceId: true },
  });

  const total = items.length;

  if (total === 0) {
    throw AppError.conflict('Este lote ainda não gerou nenhuma fatura — não há PDF para baixar.');
  }

  if (offset >= total) {
    const message = `Posição inválida: o lote tem ${total} PDF(s), a partir da posição 0.`;
    throw AppError.validation(message, [{ field: 'offset', message }]);
  }

  const started = Date.now();
  const entries: ZipEntry[] = [];
  let bytes = 0;
  let next = offset;

  while (next < total && entries.length < ZIP_MAX_FILES) {
    if (entries.length > 0 && Date.now() - started >= ZIP_TIME_BUDGET_MS) break;

    const invoiceId = items[next]?.invoiceId;
    if (!invoiceId) break;

    const file = await buildInvoicePdf(invoiceId);

    // O PDF que estouraria o teto fica para a próxima parte (que o gera de
    // novo — mais barato que estimar o tamanho antes de gerar).
    if (entries.length > 0 && bytes + file.body.length > maxBytes) break;

    entries.push({ path: file.filename, content: file.body });
    bytes += file.body.length;
    next += 1;
  }

  const safeNumber = batch.number.trim().replace(/[^A-Za-z0-9._-]+/g, '-');

  return {
    batchNumber: batch.number,
    filename: `Faturas_${safeNumber || 'lote'}.zip`,
    body: buildZip(entries),
    total,
    offset,
    nextOffset: next < total ? next : null,
    count: entries.length,
  };
}
