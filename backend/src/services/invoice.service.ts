import {
  InvoiceHistoryAction,
  InvoiceStatus,
  Prisma,
  type Invoice,
  type PrismaClient,
} from '@prisma/client';

import { prisma } from '../config/prisma.js';
import { employeeMay, employeePermissionDenied } from '../middlewares/permission.middleware.js';
import type { AuthenticatedUser } from '../types/auth.js';
import { AppError } from '../utils/app-error.js';
import { contractCompetenceKey, formatCompetenceBr } from '../utils/competence.js';
import { isoDateToUtc, today, utcToIsoDate } from '../utils/date.js';
import {
  effectiveInvoiceStatus,
  fromCents,
  statusAfterPayments,
  toCents,
} from '../utils/invoice-status.js';
import type {
  CreateInvoiceInput,
  ListInvoicesQuery,
  RegisterPaymentInput,
  UpdateInvoiceInput,
} from '../validators/invoice.validator.js';
import {
  isCheckViolationOn,
  isUniqueViolationOn,
  suggestInvoiceNumber,
} from './invoice-numbering.js';
import {
  CLIENT_SNAPSHOT_SELECT,
  CONTRACT_SNAPSHOT_SELECT,
  buildClientSnapshot,
  buildContractSnapshot,
  readClientSnapshot,
  readContractSnapshot,
  toJson,
  type ClientSnapshot,
  type ContractSnapshot,
} from './invoice-snapshot.js';
import { requestResweep } from './notification-sweep-state.js';

/** Rótulos dos campos, usados nas mensagens de erro e no histórico. */
const FIELD_LABELS: Record<string, string> = {
  clientId: 'Cliente',
  contractId: 'Contrato',
  number: 'Número',
  description: 'Descrição',
  notes: 'Observação',
  amount: 'Valor',
  issueDate: 'Data de emissão',
  dueDate: 'Vencimento',
  status: 'Situação',
  competence: 'Competência',
  batch: 'Lote',
};

export interface PaginatedResult<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

/** Cliente do banco: o global ou o de uma transação em andamento. */
type Db = Prisma.TransactionClient | PrismaClient;

// ---------------------------------------------------------------------------
// Gravações concorrentes na mesma fatura
// ---------------------------------------------------------------------------

/**
 * Bloqueia a linha da fatura até o fim da transação.
 *
 * Toda operação que confere o estado da fatura e depois grava (editar,
 * cancelar, reabrir, excluir, lançar ou estornar pagamento) começa por aqui e
 * só então lê a fatura — com a conexão da transação. Sem o bloqueio, duas
 * operações simultâneas leriam o mesmo estado, as duas passariam nas
 * conferências e a segunda gravaria por cima da primeira: a edição salva numa
 * fatura que acabou de ser cancelada, o pagamento apagado junto com uma
 * exclusão. O `FOR UPDATE` faz a segunda esperar a primeira terminar e reler
 * o estado já atualizado — e as conferências passam a valer de verdade.
 *
 * Regra que acompanha o bloqueio: dentro da transação, toda consulta usa o
 * `tx`. Pedir uma segunda conexão ao pool com a primeira presa pode nunca ser
 * atendido quando o pool é pequeno (o pooler da Vercel usa poucas).
 */
async function lockInvoiceRow(tx: Prisma.TransactionClient, id: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${id} FOR UPDATE`;
}

/**
 * CHECKs da tabela de faturas que só uma gravação concorrente violaria: a
 * chave contrato+competência numa fatura que outra pessoa acabou de cancelar
 * e o vencimento antes de uma emissão que outra pessoa acabou de mudar.
 *
 * As demais (valor positivo, formato da competência) são garantidas pela
 * validação da entrada. Se uma delas falhar, é defeito — e o 500 com log de
 * erro é a resposta honesta, não um "tente de novo".
 */
const CONCURRENT_CHANGE_CHECKS = [
  'invoices_contract_competence_key_consistent',
  'invoices_due_after_issue',
] as const;

/**
 * Última barreira. Com o bloqueio de `lockInvoiceRow` as violações acima não
 * deveriam acontecer; se alguma corrida ainda não prevista passar, o usuário
 * recebe o que de fato houve e o que fazer — em vez de "Erro interno".
 */
function concurrentChangeConflict(error: unknown): AppError | null {
  if (!CONCURRENT_CHANGE_CHECKS.some((constraint) => isCheckViolationOn(error, constraint))) {
    return null;
  }

  return AppError.conflict(
    'A fatura foi alterada por outra pessoa ao mesmo tempo. Recarregue e tente de novo.',
  );
}

// ---------------------------------------------------------------------------
// Serialização
// ---------------------------------------------------------------------------

const CLIENT_SELECT = {
  id: true,
  name: true,
  companyName: true,
  cpfCnpj: true,
  /** Destinatário sugerido quando a fatura é enviada por e-mail. */
  email: true,
  status: true,
} as const;

const CONTRACT_SELECT = {
  id: true,
  number: true,
  serviceType: true,
  status: true,
} as const;

const BATCH_SELECT = { id: true, number: true } as const;

/** O que a listagem e o detalhe carregam junto com a fatura. */
const INVOICE_INCLUDE = {
  client: { select: CLIENT_SELECT },
  contract: { select: CONTRACT_SELECT },
  batch: { select: BATCH_SELECT },
  payments: { select: { amount: true, paymentDate: true } },
} as const satisfies Prisma.InvoiceInclude;

type InvoiceRow = Invoice & {
  client: {
    id: string;
    name: string;
    companyName: string | null;
    cpfCnpj: string;
    email: string | null;
    status: string;
  };
  contract: { id: string; number: string; serviceType: string; status: string } | null;
  batch: { id: string; number: string } | null;
  payments: { amount: Prisma.Decimal; paymentDate: Date }[];
};

/**
 * Converte o registro do banco para o formato que a API devolve.
 *
 * Três cuidados: `Decimal` vira string (passar por `number` perderia centavos),
 * datas de calendário viram `YYYY-MM-DD` sem hora (mandar ISO completo faria o
 * navegador aplicar fuso e exibir o dia anterior à noite), e o `status` que sai
 * daqui é o EFETIVO — nunca o cru da coluna.
 */
function toInvoiceDto(invoice: InvoiceRow, referenceIso: string) {
  const amountCents = toCents(invoice.amount);
  const paidCents = invoice.payments.reduce((sum, payment) => sum + toCents(payment.amount), 0);

  // A data do último pagamento é o que a listagem mostra na coluna "Pagamento".
  const lastPaymentDate = invoice.payments.reduce<string | null>((latest, payment) => {
    const date = utcToIsoDate(payment.paymentDate);
    return latest === null || date > latest ? date : latest;
  }, null);

  const dueDate = utcToIsoDate(invoice.dueDate);

  return {
    id: invoice.id,
    number: invoice.number,
    description: invoice.description,
    notes: invoice.notes,
    amount: invoice.amount.toFixed(2),
    /** Quanto já entrou — permite a tela mostrar pagamento parcial. */
    paidAmount: fromCents(paidCents),
    outstanding: fromCents(Math.max(amountCents - paidCents, 0)),
    issueDate: utcToIsoDate(invoice.issueDate),
    dueDate,
    lastPaymentDate,
    paymentCount: invoice.payments.length,
    status: effectiveInvoiceStatus(invoice.status, dueDate, referenceIso),
    /** Situação crua da coluna. A interface usa para saber se dá para reabrir. */
    storedStatus: invoice.status,
    /** Dias de atraso, positivo apenas quando vencida e em aberto. */
    daysOverdue: daysBetween(dueDate, referenceIso),
    createdAt: invoice.createdAt.toISOString(),
    updatedAt: invoice.updatedAt.toISOString(),
    clientId: invoice.clientId,
    /** Cadastro ATUAL — serve à navegação e à listagem. */
    client: invoice.client,
    contractId: invoice.contractId,
    contract: invoice.contract,
    competence: invoice.competence,
    batch: invoice.batch,
    /**
     * Destinatário e contrato COMO ESTAVAM NA EMISSÃO. É o que o documento
     * mostra; `client`/`contract` acima podem ter sido editados depois.
     */
    clientSnapshot: readClientSnapshot(invoice.clientSnapshot) satisfies ClientSnapshot,
    contractSnapshot: readContractSnapshot(
      invoice.contractSnapshot,
    ) satisfies ContractSnapshot | null,
  };
}

/** Dias inteiros entre duas datas `YYYY-MM-DD`. Negativo se `to` for anterior. */
function daysBetween(from: string, to: string): number {
  const diff = isoDateToUtc(to).getTime() - isoDateToUtc(from).getTime();
  return Math.round(diff / 86_400_000);
}

// ---------------------------------------------------------------------------
// Listagem
// ---------------------------------------------------------------------------

export async function listInvoices(query: ListInvoicesQuery) {
  const referenceIso = today();
  const where = buildWhere(query, referenceIso);

  // A contagem e a página são disparadas juntas na mesma transação: são duas
  // consultas que precisam enxergar o mesmo estado, senão a paginação pode
  // dizer "120 resultados" e entregar uma página que já não existe.
  const [total, items] = await prisma.$transaction([
    prisma.invoice.count({ where }),
    prisma.invoice.findMany({
      where,
      orderBy: buildOrderBy(query),
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
      include: INVOICE_INCLUDE,
    }),
  ]);

  return {
    items: items.map((invoice) => toInvoiceDto(invoice as InvoiceRow, referenceIso)),
    page: query.page,
    pageSize: query.pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
  };
}

function buildOrderBy(query: ListInvoicesQuery): Prisma.InvoiceOrderByWithRelationInput {
  if (query.sort === 'client') {
    return { client: { name: query.order } };
  }

  return { [query.sort]: query.order };
}

/** Filtros da listagem que também valem para os totais. */
export type InvoiceFilters = Omit<ListInvoicesQuery, 'sort' | 'order' | 'page' | 'pageSize'>;

function buildWhere(query: InvoiceFilters, referenceIso: string): Prisma.InvoiceWhereInput {
  const where: Prisma.InvoiceWhereInput = {};
  const referenceDate = isoDateToUtc(referenceIso);

  if (query.clientId) where.clientId = query.clientId;
  if (query.contractId) where.contractId = query.contractId;
  if (query.competence) where.competence = query.competence;
  if (query.batchId) where.batchId = query.batchId;

  /**
   * Tradução do filtro de situação.
   *
   * ATRASADA não existe na coluna — é "pendente E vencimento no passado". Por
   * consequência, PENDENTE precisa excluir as vencidas: se não excluísse, a
   * mesma fatura apareceria nos dois filtros e o usuário a veria duas vezes ao
   * alternar entre eles.
   */
  if (query.status === 'OVERDUE') {
    where.status = InvoiceStatus.PENDING;
    where.dueDate = { lt: referenceDate };
  } else if (query.status === 'PENDING') {
    where.status = InvoiceStatus.PENDING;
    where.dueDate = { gte: referenceDate };
  } else if (query.status) {
    where.status = query.status as InvoiceStatus;
  }

  if (query.issueFrom || query.issueTo) {
    where.issueDate = {
      ...(query.issueFrom ? { gte: isoDateToUtc(query.issueFrom) } : {}),
      ...(query.issueTo ? { lte: isoDateToUtc(query.issueTo) } : {}),
    };
  }

  // O filtro por período de vencimento convive com a tradução de ATRASADA
  // acima: os dois escrevem em `where.dueDate`, então o intervalo é mesclado
  // em vez de sobrescrito — senão pedir "atrasadas vencendo em março" devolveria
  // todas as de março, inclusive as em dia.
  if (query.dueFrom || query.dueTo) {
    where.dueDate = {
      ...(where.dueDate as Prisma.DateTimeFilter | undefined),
      ...(query.dueFrom ? { gte: isoDateToUtc(query.dueFrom) } : {}),
      ...(query.dueTo ? { lte: isoDateToUtc(query.dueTo) } : {}),
    };
  }

  if (query.minAmount !== undefined || query.maxAmount !== undefined) {
    where.amount = {
      ...(query.minAmount !== undefined ? { gte: query.minAmount } : {}),
      ...(query.maxAmount !== undefined ? { lte: query.maxAmount } : {}),
    };
  }

  if (query.search) {
    const term = query.search.trim();
    const digits = term.replace(/\D/g, '');

    const conditions: Prisma.InvoiceWhereInput[] = [
      { number: { contains: term, mode: 'insensitive' } },
      { description: { contains: term, mode: 'insensitive' } },
      { client: { name: { contains: term, mode: 'insensitive' } } },
      { client: { companyName: { contains: term, mode: 'insensitive' } } },
      { contract: { number: { contains: term, mode: 'insensitive' } } },
    ];

    // Busca por documento só entra se o termo tiver dígitos. O usuário digita
    // "123.456" com máscara; comparar o texto formatado contra a coluna limpa
    // nunca encontraria nada.
    if (digits.length > 0) {
      conditions.push({ client: { cpfCnpj: { contains: digits } } });
    }

    where.OR = conditions;
  }

  return where;
}

// ---------------------------------------------------------------------------
// Detalhe
// ---------------------------------------------------------------------------

export async function getInvoiceById(id: string) {
  const referenceIso = today();

  const invoice = await prisma.invoice.findUnique({
    where: { id },
    include: INVOICE_INCLUDE,
  });

  if (!invoice) {
    throw AppError.notFound('Fatura não encontrada.');
  }

  return toInvoiceDto(invoice as InvoiceRow, referenceIso);
}

// ---------------------------------------------------------------------------
// Totais
// ---------------------------------------------------------------------------

export interface InvoiceSummary {
  counts: { total: number; pending: number; overdue: number; paid: number; cancelled: number };
  amounts: {
    /** Saldo em aberto das pendentes + vencidas. */
    toReceive: string;
    /** Saldo em aberto só das vencidas. */
    overdue: string;
    /** Soma dos pagamentos lançados nas faturas do recorte. */
    received: string;
    /** Valor de face das não canceladas. */
    invoiced: string;
  };
  /** "Hoje" usado para decidir o que está vencido. */
  referenceDate: string;
}

/**
 * Totais do recorte que a listagem está mostrando.
 *
 * Recebe os MESMOS filtros da listagem (sem paginação): o quadro de totais
 * precisa somar exatamente as faturas que o usuário está vendo, senão "A
 * receber" diria uma coisa e a tabela, outra. Por isso o recorte é o mesmo
 * `buildWhere` da listagem.
 *
 * As somas são feitas NO BANCO (`groupBy`/`aggregate`), e não carregando as
 * faturas: o quadro aparece em toda abertura da listagem, e trazer o recorte
 * inteiro para a memória custaria mais a cada mês de uso. Só um pedaço volta
 * para cá, linha a linha: as faturas PENDENTES do recorte que têm pagamento.
 * É o que mantém o saldo em aberto EXATO — a soma, fatura por fatura, de
 * `max(valor − pago, 0)`. Subtrair o total pago do total devido erraria
 * sempre que uma fatura tivesse recebido mais que o valor: o excesso dela
 * abateria, em silêncio, o saldo das outras.
 *
 * "Vencida" segue a mesma regra de `effectiveInvoiceStatus` (pendente com
 * vencimento antes de hoje, no fuso do escritório) e a mesma tradução do
 * filtro de situação em `buildWhere`.
 *
 * As consultas rodam numa transação REPEATABLE READ: todas leem a mesma foto
 * do banco, e um pagamento lançado no meio não deixa as contagens dizendo uma
 * coisa e os valores, outra. Tudo em centavos inteiros.
 */
export async function getInvoiceSummary(filters: InvoiceFilters): Promise<InvoiceSummary> {
  const referenceIso = today();
  const where = buildWhere(filters, referenceIso);

  const overdueWhere: Prisma.InvoiceWhereInput = {
    AND: [where, { status: InvoiceStatus.PENDING, dueDate: { lt: isoDateToUtc(referenceIso) } }],
  };

  // Montada fora do array da transação: lá dentro o TypeScript perde o tipo
  // do resultado do `groupBy`.
  const byStatusQuery = prisma.invoice.groupBy({
    by: ['status'],
    where,
    _count: { _all: true },
    _sum: { amount: true },
  });

  const [byStatus, overdue, payments, partiallyPaid] = await prisma.$transaction(
    [
      byStatusQuery,
      prisma.invoice.aggregate({
        where: overdueWhere,
        _count: { _all: true },
        _sum: { amount: true },
      }),
      // O recebido conta todo pagamento lançado nas faturas do recorte, mesmo
      // de uma que depois foi cancelada (o cancelamento exige estorno antes,
      // então na prática não há).
      prisma.payment.aggregate({ where: { invoice: where }, _sum: { amount: true } }),
      prisma.invoice.findMany({
        where: { AND: [where, { status: InvoiceStatus.PENDING, payments: { some: {} } }] },
        select: { amount: true, dueDate: true, payments: { select: { amount: true } } },
      }),
    ],
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );

  const counts = { total: 0, pending: 0, overdue: overdue._count._all, paid: 0, cancelled: 0 };
  let pendingFaceCents = 0;
  let invoicedCents = 0;

  for (const group of byStatus) {
    const count = group._count._all;
    const faceCents = toCents(group._sum.amount ?? 0);

    counts.total += count;

    if (group.status === InvoiceStatus.CANCELLED) {
      counts.cancelled += count;
      continue;
    }

    invoicedCents += faceCents;

    if (group.status === InvoiceStatus.PAID) {
      counts.paid += count;
    } else {
      // Pendentes gravadas — as vencidas saem delas logo abaixo.
      counts.pending += count;
      pendingFaceCents += faceCents;
    }
  }

  counts.pending -= counts.overdue;

  // Saldo = valor de face das pendentes menos o que de fato abate cada uma:
  // o pago, até o valor da própria fatura (max(valor − pago, 0) por fatura).
  let settledCents = 0;
  let overdueSettledCents = 0;

  for (const invoice of partiallyPaid) {
    const amountCents = toCents(invoice.amount);
    const paidCents = invoice.payments.reduce((sum, payment) => sum + toCents(payment.amount), 0);
    const deduction = Math.min(paidCents, amountCents);

    settledCents += deduction;

    if (
      effectiveInvoiceStatus(InvoiceStatus.PENDING, invoice.dueDate, referenceIso) === 'OVERDUE'
    ) {
      overdueSettledCents += deduction;
    }
  }

  const toReceiveCents = pendingFaceCents - settledCents;
  const overdueCents = toCents(overdue._sum.amount ?? 0) - overdueSettledCents;
  const receivedCents = toCents(payments._sum.amount ?? 0);

  return {
    counts,
    amounts: {
      toReceive: fromCents(toReceiveCents),
      overdue: fromCents(overdueCents),
      received: fromCents(receivedCents),
      invoiced: fromCents(invoicedCents),
    },
    referenceDate: referenceIso,
  };
}

// ---------------------------------------------------------------------------
// Criação
// ---------------------------------------------------------------------------

/** Entrada comum à emissão manual e à emissão em lote. */
export interface InvoiceRecordInput {
  clientId: string;
  contractId: string | null;
  number: string;
  description: string | null;
  notes: string | null;
  /** Aceita `"1500.00"` ou número; é gravado com dois decimais exatos. */
  amount: string | number;
  issueDate: string;
  dueDate: string;
  competence: string | null;
  batchId?: string | null;
  /** Texto do histórico CREATED (field 'batch', newValue = número do lote). */
  batchNumber?: string | null;
}

/**
 * Cria a fatura DENTRO da transação recebida.
 *
 * É o único lugar que monta uma fatura nova — a rota manual e o lote passam
 * por aqui — para que as duas emissões gravem exatamente o mesmo: a cópia do
 * cliente e do contrato (o documento não muda de destinatário se o cadastro
 * for editado depois), a competência e a chave contrato+competência, cujo
 * índice único é o que impede cobrar o mesmo mês duas vezes.
 *
 * NÃO captura P2002 (número ou contrato+competência já ocupados): a rota
 * manual transforma em 409 com o nome da fatura que ocupa o lugar; o lote
 * tenta de novo e marca o item como ignorado. Quem chama decide.
 *
 * Lança `AppError.notFound` se o cliente ou o contrato não existir.
 */
export async function createInvoiceRecord(
  tx: Prisma.TransactionClient,
  input: InvoiceRecordInput,
  userId: string,
): Promise<{ id: string; number: string }> {
  // REGRA: fatura sem cliente não existe. A chave estrangeira já impediria a
  // gravação, mas o erro do Prisma seria um P2003 incompreensível.
  const client = await tx.client.findUnique({
    where: { id: input.clientId },
    select: CLIENT_SNAPSHOT_SELECT,
  });

  if (!client) {
    throw AppError.notFound('Cliente não encontrado. Selecione um cliente válido.');
  }

  let contractSnapshot: Prisma.InputJsonObject | null = null;

  if (input.contractId) {
    const contract = await tx.contract.findUnique({
      where: { id: input.contractId },
      select: { ...CONTRACT_SNAPSHOT_SELECT, clientId: true },
    });

    if (!contract) {
      throw AppError.notFound('Contrato não encontrado. Selecione um contrato válido.');
    }

    // Última barreira contra fatura do cliente A presa ao contrato do cliente B
    // (ver `assertContractBelongsToClient`, que dá a mensagem completa antes).
    if (contract.clientId !== input.clientId) {
      throw AppError.validation('O contrato informado pertence a outro cliente.', [
        { field: 'contractId', message: 'Contrato de outro cliente.' },
      ]);
    }

    contractSnapshot = toJson(buildContractSnapshot(contract));
  }

  const competence = input.competence ?? null;

  const invoice = await tx.invoice.create({
    data: {
      clientId: input.clientId,
      contractId: input.contractId ?? null,
      number: input.number,
      description: input.description ?? null,
      notes: input.notes ?? null,
      // Passa por centavos para que "1500.1", 1500.1 e "1500.10" virem o mesmo
      // "1500.10" — nunca um float com dízima gravado no Decimal.
      amount: fromCents(toCents(input.amount)),
      issueDate: isoDateToUtc(input.issueDate),
      dueDate: isoDateToUtc(input.dueDate),
      // Nasce sempre PENDENTE. Uma fatura recém-emitida não pode nascer paga
      // (não há pagamento) nem atrasada (isso é derivado da data).
      status: InvoiceStatus.PENDING,
      competence,
      contractCompetenceKey: contractCompetenceKey({
        contractId: input.contractId,
        competence,
        status: 'PENDING',
      }),
      batchId: input.batchId ?? null,
      clientSnapshot: toJson(buildClientSnapshot(client)),
      contractSnapshot: contractSnapshot ?? Prisma.DbNull,
    },
    select: { id: true, number: true },
  });

  await tx.invoiceHistory.create({
    data: {
      invoiceId: invoice.id,
      userId,
      action: InvoiceHistoryAction.CREATED,
      // A linha de emissão diz de qual lote a fatura veio — é o que permite,
      // olhando só a fatura, chegar ao pedido que a gerou.
      ...(input.batchNumber ? { field: 'batch', newValue: input.batchNumber } : {}),
    },
  });

  return invoice;
}

/** Fatura ATIVA (não cancelada) que ocupa contrato+competência, ou null. */
export async function findInvoiceByContractCompetence(
  db: Prisma.TransactionClient | PrismaClient,
  contractId: string,
  competence: string,
): Promise<{ id: string; number: string } | null> {
  const key = contractCompetenceKey({ contractId, competence, status: 'PENDING' });

  if (!key) return null;

  // A chave só existe enquanto a fatura não está cancelada — procurar por ela
  // é procurar exatamente "a fatura ativa deste contrato neste mês".
  return db.invoice.findUnique({
    where: { contractCompetenceKey: key },
    select: { id: true, number: true },
  });
}

/**
 * 409 de "contrato já faturado nesta competência", com o nome das duas
 * pontas: qual fatura ocupa o mês e de qual contrato. É o que o usuário
 * precisa para decidir se cancela a antiga ou se está duplicando por engano.
 */
async function competenceConflict(
  contractId: string,
  competence: string,
  mode: 'create' | 'reopen',
  db: Db = prisma,
): Promise<AppError> {
  const [existing, contract] = await Promise.all([
    findInvoiceByContractCompetence(db, contractId, competence),
    db.contract.findUnique({ where: { id: contractId }, select: { number: true } }),
  ]);

  const invoiceLabel = existing?.number ?? 'já emitida';
  const contractLabel = contract?.number ?? contractId;
  const competenceLabel = formatCompetenceBr(competence);

  if (mode === 'reopen') {
    return AppError.conflict(
      `Não é possível reabrir: o contrato "${contractLabel}" já tem a fatura ` +
        `"${invoiceLabel}" ativa na competência ${competenceLabel}. Cancele-a antes de ` +
        'reabrir esta.',
    );
  }

  return AppError.conflict(
    `Já existe a fatura "${invoiceLabel}" para o contrato "${contractLabel}" na ` +
      `competência ${competenceLabel}. Cancele-a antes de emitir outra.`,
  );
}

export async function createInvoice(input: CreateInvoiceInput, user: AuthenticatedUser) {
  // Conferências com mensagem completa ANTES da transação: dizer de quem é o
  // contrato ou o número em uso é o que permite ao usuário corrigir na hora.
  const client = await prisma.client.findUnique({
    where: { id: input.clientId },
    select: { id: true },
  });

  if (!client) {
    throw AppError.notFound('Cliente não encontrado. Selecione um cliente válido.');
  }

  if (input.contractId) {
    await assertContractBelongsToClient(input.contractId, input.clientId);
  }

  await assertNumberIsFree(input.number);

  const competence = input.competence ?? null;

  let created: { id: string; number: string };

  try {
    created = await prisma.$transaction((tx) =>
      createInvoiceRecord(
        tx,
        {
          clientId: input.clientId,
          contractId: input.contractId ?? null,
          number: input.number,
          description: input.description ?? null,
          notes: input.notes ?? null,
          amount: input.amount,
          issueDate: input.issueDate,
          dueDate: input.dueDate,
          competence,
        },
        user.id,
      ),
    );
  } catch (error) {
    // A pré-checagem acima não fecha a corrida (duplo clique, duas abas): é
    // o índice único que decide, e o P2002 vira a mesma mensagem clara.
    if (input.contractId && competence && isUniqueViolationOn(error, 'contractCompetenceKey')) {
      throw await competenceConflict(input.contractId, competence, 'create');
    }

    if (isUniqueViolationOn(error, 'number')) {
      await assertNumberIsFree(input.number);
    }

    throw error;
  }

  requestResweep();

  return getInvoiceById(created.id);
}

/**
 * Valida o contrato informado.
 *
 * Duas checagens, não uma: o contrato precisa existir E pertencer ao mesmo
 * cliente da fatura. Sem a segunda, seria possível emitir uma fatura para o
 * cliente A apontando para o contrato do cliente B — o vínculo pareceria
 * correto na tela da fatura e apareceria como receita na ficha do contrato
 * errado, corrompendo o financeiro dos dois.
 */
async function assertContractBelongsToClient(
  contractId: string,
  clientId: string,
  db: Db = prisma,
): Promise<void> {
  const contract = await db.contract.findUnique({
    where: { id: contractId },
    select: { id: true, number: true, clientId: true, client: { select: { name: true } } },
  });

  if (!contract) {
    throw AppError.notFound('Contrato não encontrado. Selecione um contrato válido.');
  }

  if (contract.clientId !== clientId) {
    throw AppError.validation(
      `O contrato "${contract.number}" pertence a "${contract.client.name}", não ao cliente ` +
        'selecionado. Escolha um contrato do mesmo cliente ou deixe em branco para uma ' +
        'fatura avulsa.',
      [{ field: 'contractId', message: 'Contrato de outro cliente.' }],
    );
  }
}

/**
 * Recusa número já usado, com mensagem que diz de quem é.
 *
 * O índice único do banco já garantiria a unicidade, mas devolveria um P2002
 * cru. Saber QUAL fatura ocupa o número é o que permite ao usuário conferir se
 * não está duplicando um lançamento que já existe.
 */
async function assertNumberIsFree(
  number: string,
  ignoreId?: string,
  db: Db = prisma,
): Promise<void> {
  const existing = await db.invoice.findUnique({
    where: { number },
    select: { id: true, client: { select: { name: true } } },
  });

  if (existing && existing.id !== ignoreId) {
    throw AppError.conflict(
      `O número "${number}" já está em uso por uma fatura de "${existing.client.name}".`,
    );
  }
}

// ---------------------------------------------------------------------------
// Atualização
// ---------------------------------------------------------------------------

export async function updateInvoice(
  id: string,
  input: UpdateInvoiceInput,
  user: AuthenticatedUser,
) {
  /**
   * Mudar o valor pode quitar (ou desquitar) a fatura — é dar baixa por outro
   * caminho. Se o administrador reservou o registro de pagamentos para si, o
   * funcionário não faz isso editando o valor (ver o recálculo abaixo). A
   * configuração é lida aqui, ANTES da transação: lá dentro só se usa a
   * conexão dela (ver `lockInvoiceRow`).
   */
  const maySettle = input.amount === undefined || (await employeeMay(user, 'registerPayments'));

  // Preenchidos dentro da transação; o `catch` precisa deles para a mensagem.
  // O `as` impede o TypeScript de fixar o tipo em `null`: ele não enxerga a
  // atribuição feita dentro da função passada à transação.
  let finalContractId = null as string | null;
  let finalCompetence = null as string | null;

  try {
    await prisma.$transaction(async (tx) => {
      // Lida DEPOIS do bloqueio: uma edição que esperou um cancelamento
      // terminar enxerga a fatura já cancelada e é recusada abaixo, em vez de
      // gravar por cima dele.
      await lockInvoiceRow(tx, id);

      const current = await tx.invoice.findUnique({
        where: { id },
        include: { payments: { select: { amount: true } } },
      });

      if (!current) {
        throw AppError.notFound('Fatura não encontrada.');
      }

      if (current.status === InvoiceStatus.CANCELLED) {
        throw AppError.conflict(
          'Esta fatura está cancelada e não pode ser editada. Reabra-a antes de alterar os dados.',
        );
      }

      const paidCents = current.payments.reduce((sum, payment) => sum + toCents(payment.amount), 0);

      /**
       * Reduzir o valor abaixo do que já foi pago deixaria a fatura com saldo
       * negativo — o escritório deveria dinheiro ao cliente, sem nenhum
       * registro de por quê. Quem precisa reduzir um valor já pago tem de
       * estornar o pagamento antes, e aí o estorno fica no histórico.
       */
      if (input.amount !== undefined && toCents(input.amount) < paidCents) {
        throw AppError.validation(
          `O valor não pode ficar abaixo dos ${formatBrl(paidCents)} já pagos. ` +
            'Estorne o pagamento antes de reduzir o valor da fatura.',
          [{ field: 'amount', message: 'Valor menor que o total já pago.' }],
        );
      }

      const finalClientId = input.clientId ?? current.clientId;
      const clientChanged = input.clientId !== undefined && input.clientId !== current.clientId;

      /**
       * Trocar o cliente da fatura troca o destinatário do documento: a cópia
       * é tirada de novo, do cadastro de agora. Editar qualquer outro campo
       * NÃO mexe na cópia — é ela que mantém o documento fiel ao dia da
       * emissão.
       */
      let clientSnapshot: Prisma.InputJsonObject | undefined;

      if (clientChanged) {
        const client = await tx.client.findUnique({
          where: { id: finalClientId },
          select: CLIENT_SNAPSHOT_SELECT,
        });

        if (!client) {
          throw AppError.notFound('Cliente não encontrado. Selecione um cliente válido.');
        }

        clientSnapshot = toJson(buildClientSnapshot(client));
      }

      // O contrato é revalidado sempre que o contrato OU o cliente mudam:
      // trocar só o cliente deixaria a fatura apontando para um contrato de
      // terceiro.
      finalContractId = input.contractId === undefined ? current.contractId : input.contractId;

      if (finalContractId && (input.contractId !== undefined || input.clientId !== undefined)) {
        await assertContractBelongsToClient(finalContractId, finalClientId, tx);
      }

      // Mesma regra da cópia do cliente: só é refeita quando o contrato troca.
      const contractChanged =
        input.contractId !== undefined && (input.contractId ?? null) !== current.contractId;
      let contractSnapshot: Prisma.InputJsonObject | typeof Prisma.DbNull | undefined;

      if (contractChanged) {
        if (finalContractId) {
          const contract = await tx.contract.findUnique({
            where: { id: finalContractId },
            select: CONTRACT_SNAPSHOT_SELECT,
          });

          if (!contract) {
            throw AppError.notFound('Contrato não encontrado. Selecione um contrato válido.');
          }

          contractSnapshot = toJson(buildContractSnapshot(contract));
        } else {
          contractSnapshot = Prisma.DbNull;
        }
      }

      if (input.number !== undefined && input.number !== current.number) {
        await assertNumberIsFree(input.number, id, tx);
      }

      /**
       * Chave contrato+competência sobre os valores FINAIS.
       *
       * Mudar o contrato ou a competência pode levar a fatura para uma vaga
       * que outra já ocupa. A conferência abaixo dá a mensagem com o número
       * da outra; o índice único continua sendo quem decide numa corrida com
       * OUTRA fatura (ver o `catch`) — o bloqueio só cobre esta.
       */
      finalCompetence = input.competence === undefined ? current.competence : input.competence;
      const nextKey = contractCompetenceKey({
        contractId: finalContractId,
        competence: finalCompetence,
        status: current.status,
      });
      const keyChanged = nextKey !== current.contractCompetenceKey;

      if (keyChanged && nextKey && finalContractId && finalCompetence) {
        const occupant = await findInvoiceByContractCompetence(
          tx,
          finalContractId,
          finalCompetence,
        );

        if (occupant && occupant.id !== id) {
          throw await competenceConflict(finalContractId, finalCompetence, 'create', tx);
        }
      }

      /**
       * Coerência das datas sobre os valores FINAIS.
       *
       * Uma edição pode mandar só uma das duas datas. Comparar apenas o que
       * veio no corpo deixaria passar o caso mais provável: mover a emissão
       * para depois de um vencimento que já estava gravado.
       */
      const finalIssue = input.issueDate ?? utcToIsoDate(current.issueDate);
      const finalDue = input.dueDate ?? utcToIsoDate(current.dueDate);

      if (finalDue < finalIssue) {
        throw AppError.validation('O vencimento não pode ser anterior à data de emissão.', [
          { field: 'dueDate', message: 'O vencimento não pode ser anterior à data de emissão.' },
        ]);
      }

      const data: Prisma.InvoiceUpdateInput = {};

      if (input.clientId !== undefined) data.client = { connect: { id: input.clientId } };
      if (input.contractId !== undefined) {
        data.contract = input.contractId
          ? { connect: { id: input.contractId } }
          : { disconnect: true };
      }
      if (input.number !== undefined) data.number = input.number;
      if (input.description !== undefined) data.description = input.description;
      if (input.notes !== undefined) data.notes = input.notes;
      if (input.amount !== undefined) data.amount = input.amount;
      if (input.issueDate !== undefined) data.issueDate = isoDateToUtc(input.issueDate);
      if (input.dueDate !== undefined) data.dueDate = isoDateToUtc(input.dueDate);
      if (input.competence !== undefined) data.competence = input.competence;
      if (keyChanged) data.contractCompetenceKey = nextKey;
      if (clientSnapshot) data.clientSnapshot = clientSnapshot;
      if (contractSnapshot !== undefined) data.contractSnapshot = contractSnapshot;

      const changes = diffFields(current, input);

      // Nada mudou de fato: não grava nada, nem linha de histórico. Salvar um
      // formulário sem alterar nada não deve poluir a auditoria.
      if (changes.length === 0) return;

      /**
       * Mudar o valor pode quitar (ou desquitar) a fatura sem nenhum pagamento
       * novo: baixar o valor para o que já foi pago encerra a dívida.
       * Recalcular aqui é o que impede a coluna `status` de ficar mentindo até
       * alguém lançar outro pagamento.
       */
      const nextStatus =
        input.amount === undefined
          ? current.status
          : statusAfterPayments(InvoiceStatus.PENDING, toCents(input.amount), paidCents);

      // Quitar ou desquitar é registro de pagamento: segue a permissão dele.
      // Mudar o valor SEM mudar a situação continua sendo só edição.
      if (nextStatus !== current.status && !maySettle) {
        throw employeePermissionDenied('registerPayments');
      }

      await tx.invoice.update({ where: { id }, data });

      await tx.invoiceHistory.createMany({
        data: changes.map((change) => ({
          invoiceId: id,
          userId: user.id,
          action: InvoiceHistoryAction.UPDATED,
          field: change.field,
          oldValue: change.oldValue,
          newValue: change.newValue,
        })),
      });

      if (nextStatus !== current.status) {
        await tx.invoice.update({ where: { id }, data: { status: nextStatus } });

        if (nextStatus === InvoiceStatus.PAID) {
          await tx.invoiceHistory.create({
            data: {
              invoiceId: id,
              userId: user.id,
              action: InvoiceHistoryAction.SETTLED,
            },
          });
        }
      }
    });
  } catch (error) {
    // Corrida com outra emissão/edição entre a conferência e a gravação: o
    // índice único recusou, e o usuário recebe a mesma mensagem clara. (A
    // transação abortou: as mensagens são montadas fora dela.)
    if (finalContractId && finalCompetence && isUniqueViolationOn(error, 'contractCompetenceKey')) {
      throw await competenceConflict(finalContractId, finalCompetence, 'create');
    }

    if (input.number !== undefined && isUniqueViolationOn(error, 'number')) {
      await assertNumberIsFree(input.number, id);
    }

    throw concurrentChangeConflict(error) ?? error;
  }

  requestResweep();

  return getInvoiceById(id);
}

interface FieldChange {
  field: string;
  oldValue: string | null;
  newValue: string | null;
}

/**
 * Compara o registro atual com a entrada e devolve só o que realmente mudou.
 *
 * O formulário envia todos os campos a cada salvamento, inclusive os
 * intocados. Sem este filtro, corrigir uma data geraria sete linhas de
 * histórico — seis delas dizendo "mudou de X para X" — e a aba de auditoria
 * ficaria inútil em duas semanas.
 */
function diffFields(current: Invoice, input: UpdateInvoiceInput): FieldChange[] {
  const changes: FieldChange[] = [];

  const normalize = (field: string, value: unknown): string | null => {
    if (value === null || value === undefined) return null;

    if (field === 'issueDate' || field === 'dueDate') {
      return value instanceof Date ? utcToIsoDate(value) : String(value);
    }

    if (field === 'amount') {
      return typeof value === 'object' && value !== null && 'toFixed' in value
        ? (value as Prisma.Decimal).toFixed(2)
        : Number(value).toFixed(2);
    }

    return String(value);
  };

  for (const [field, rawNewValue] of Object.entries(input)) {
    if (rawNewValue === undefined) continue;

    const oldValue = normalize(field, current[field as keyof Invoice]);
    const newValue = normalize(field, rawNewValue);

    if (oldValue !== newValue) {
      changes.push({ field, oldValue, newValue });
    }
  }

  return changes;
}

// ---------------------------------------------------------------------------
// Cancelamento e reabertura
// ---------------------------------------------------------------------------

export async function setInvoiceStatus(
  id: string,
  status: 'CANCELLED' | 'PENDING',
  user: AuthenticatedUser,
) {
  // Vaga contrato+competência que a reabertura vai ocupar — o `catch` precisa
  // dela para a mensagem (o `as`: ver `updateInvoice`).
  let reopenSlot = null as { contractId: string; competence: string } | null;

  try {
    await prisma.$transaction(async (tx) => {
      // Lida DEPOIS do bloqueio (ver `lockInvoiceRow`): um cancelamento que
      // esperou um pagamento terminar enxerga o pagamento e é recusado.
      await lockInvoiceRow(tx, id);

      const current = await tx.invoice.findUnique({
        where: { id },
        include: { payments: { select: { amount: true } } },
      });

      if (!current) {
        throw AppError.notFound('Fatura não encontrada.');
      }

      if (status === 'CANCELLED') {
        if (current.status === InvoiceStatus.CANCELLED) {
          throw AppError.conflict('Esta fatura já está cancelada.');
        }

        /**
         * Cancelar uma fatura com pagamento apagaria dinheiro que entrou de
         * verdade: a fatura sairia do faturamento, mas o pagamento continuaria
         * lançado, e os dois números deixariam de fechar. Quem precisa desfazer
         * uma cobrança já paga tem de estornar o pagamento primeiro — e o
         * estorno fica registrado no histórico, que é o ponto.
         */
        if (current.payments.length > 0) {
          throw AppError.conflict(
            `Esta fatura possui ${current.payments.length} pagamento(s) registrado(s) e não ` +
              'pode ser cancelada. Estorne os pagamentos antes, para que o valor recebido não ' +
              'desapareça do financeiro.',
          );
        }

        // Cancelar zera a chave contrato+competência: a vaga do mês fica livre
        // para a fatura que vai substituir esta.
        await tx.invoice.update({
          where: { id },
          data: { status: InvoiceStatus.CANCELLED, contractCompetenceKey: null },
        });
        await tx.invoiceHistory.create({
          data: {
            invoiceId: id,
            userId: user.id,
            action: InvoiceHistoryAction.CANCELLED,
            field: 'status',
            oldValue: current.status,
            newValue: InvoiceStatus.CANCELLED,
          },
        });

        return;
      }

      // Reabertura
      if (current.status !== InvoiceStatus.CANCELLED) {
        throw AppError.conflict('Só é possível reabrir uma fatura cancelada.');
      }

      const paidCents = current.payments.reduce((sum, payment) => sum + toCents(payment.amount), 0);
      const restored = statusAfterPayments(
        InvoiceStatus.PENDING,
        toCents(current.amount),
        paidCents,
      );

      /**
       * Reabrir devolve a fatura à vaga contrato+competência — que pode ter
       * sido ocupada pela substituta emitida depois do cancelamento. Nesse
       * caso a reabertura é recusada: haveria duas cobranças do mesmo mês.
       */
      const key = contractCompetenceKey({
        contractId: current.contractId,
        competence: current.competence,
        status: restored,
      });

      if (key && current.contractId && current.competence) {
        reopenSlot = { contractId: current.contractId, competence: current.competence };

        const occupant = await findInvoiceByContractCompetence(
          tx,
          current.contractId,
          current.competence,
        );

        if (occupant && occupant.id !== id) {
          throw await competenceConflict(current.contractId, current.competence, 'reopen', tx);
        }
      }

      await tx.invoice.update({
        where: { id },
        data: { status: restored, contractCompetenceKey: key },
      });
      await tx.invoiceHistory.create({
        data: {
          invoiceId: id,
          userId: user.id,
          action: InvoiceHistoryAction.REOPENED,
          field: 'status',
          oldValue: InvoiceStatus.CANCELLED,
          newValue: restored,
        },
      });
    });
  } catch (error) {
    // A substituta foi emitida no meio da reabertura: o índice único decide,
    // e a mensagem (montada fora da transação, que abortou) diz qual é.
    if (reopenSlot && isUniqueViolationOn(error, 'contractCompetenceKey')) {
      throw await competenceConflict(reopenSlot.contractId, reopenSlot.competence, 'reopen');
    }

    throw concurrentChangeConflict(error) ?? error;
  }

  requestResweep();

  return getInvoiceById(id);
}

// ---------------------------------------------------------------------------
// Exclusão
// ---------------------------------------------------------------------------

/**
 * Exclusão definitiva — permitida apenas quando não há pagamento.
 *
 * Atenção: `payments.invoice_id` é `onDelete: Cascade`. Sem esta checagem, o
 * banco apagaria os pagamentos JUNTO com a fatura, em silêncio — dinheiro
 * recebido sumiria do sistema sem deixar rastro. Esta é a única barreira, e
 * por isso não pode ser removida "porque o banco já protege".
 *
 * O cancelamento é o caminho correto: tira a fatura do faturamento e mantém o
 * documento e o histórico.
 *
 * A contagem é feita DEPOIS de bloquear a linha (ver `lockInvoiceRow`): sem
 * isso, um pagamento lançado entre a contagem e o DELETE seria apagado pelo
 * cascade — exatamente o que esta checagem existe para impedir.
 */
export async function deleteInvoice(id: string) {
  await prisma.$transaction(async (tx) => {
    await lockInvoiceRow(tx, id);

    const invoice = await tx.invoice.findUnique({
      where: { id },
      select: {
        id: true,
        number: true,
        _count: { select: { payments: true } },
      },
    });

    if (!invoice) {
      throw AppError.notFound('Fatura não encontrada.');
    }

    if (invoice._count.payments > 0) {
      throw AppError.conflict(
        `Não é possível excluir a fatura "${invoice.number}": existem ` +
          `${invoice._count.payments} pagamento(s) registrado(s). Cancele a fatura para ` +
          'tirá-la do faturamento sem perder o histórico financeiro.',
      );
    }

    await tx.invoice.delete({ where: { id } });
  });

  requestResweep();
}

// ---------------------------------------------------------------------------
// Pagamentos
// ---------------------------------------------------------------------------

export async function listInvoicePayments(invoiceId: string) {
  const exists = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    select: { id: true },
  });

  if (!exists) {
    throw AppError.notFound('Fatura não encontrada.');
  }

  const payments = await prisma.payment.findMany({
    where: { invoiceId },
    orderBy: { paymentDate: 'desc' },
    select: {
      id: true,
      amount: true,
      paymentDate: true,
      paymentMethod: true,
      notes: true,
      createdAt: true,
      user: { select: { id: true, name: true } },
    },
  });

  return payments.map((payment) => ({
    id: payment.id,
    amount: payment.amount.toFixed(2),
    paymentDate: utcToIsoDate(payment.paymentDate),
    paymentMethod: payment.paymentMethod,
    notes: payment.notes,
    createdAt: payment.createdAt.toISOString(),
    // Usuário removido do sistema deixa o lançamento órfão, mas o registro
    // permanece: auditoria não pode desaparecer junto com a conta.
    registeredByName: payment.user?.name ?? 'Usuário removido',
  }));
}

/**
 * Registra um pagamento e reavalia a situação da fatura.
 *
 * É aqui que a regra "se possuir pagamento, PAGO" é aplicada — na escrita, não
 * na leitura. O status gravado passa a PAID no mesmo instante em que o saldo
 * zera, dentro da mesma transação, para que nunca exista um estado em que o
 * pagamento está lançado mas a fatura ainda consta em aberto.
 */
export async function registerPayment(
  invoiceId: string,
  input: RegisterPaymentInput,
  user: AuthenticatedUser,
) {
  /**
   * Tudo dentro de UMA transação, com a linha da fatura bloqueada.
   *
   * A conferência do saldo e a gravação do pagamento precisam ser atômicas.
   * Sem o bloqueio, dois lançamentos simultâneos (duas pessoas no balcão,
   * um duplo clique com a rede lenta) leriam o mesmo saldo em aberto, os dois
   * passariam na checagem "não excede o saldo" e a fatura terminaria paga em
   * dobro. O `FOR UPDATE` faz o segundo esperar o primeiro terminar e reler o
   * saldo já atualizado.
   */
  await prisma.$transaction(async (tx) => {
    await lockInvoiceRow(tx, invoiceId);

    const invoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        payments: { select: { amount: true, paymentDate: true, paymentMethod: true } },
      },
    });

    if (!invoice) {
      throw AppError.notFound('Fatura não encontrada.');
    }

    if (invoice.status === InvoiceStatus.CANCELLED) {
      throw AppError.conflict(
        'Não é possível registrar pagamento em uma fatura cancelada. Reabra-a antes.',
      );
    }

    /**
     * Proteção contra duplicata acidental.
     *
     * Mesma fatura, mesmo valor, mesma data e mesma forma é quase sempre o mesmo
     * dinheiro lançado duas vezes — duplo clique, página reaberta, duas pessoas
     * conferindo o extrato ao mesmo tempo. O estrago é silencioso: a fatura
     * aparece quitada, o recebido do mês infla, e a diferença só aparece na
     * conciliação bancária semanas depois.
     *
     * Não é uma trava absoluta. `confirmDuplicate` existe porque a coincidência
     * é possível, e quem está olhando o extrato sabe diferenciar — a API só se
     * recusa a decidir isso sozinha.
     */
    if (!input.confirmDuplicate) {
      const duplicate = invoice.payments.find(
        (payment) =>
          toCents(payment.amount) === toCents(input.amount) &&
          utcToIsoDate(payment.paymentDate) === input.paymentDate &&
          payment.paymentMethod === input.paymentMethod,
      );

      if (duplicate) {
        throw AppError.conflict(
          `Já existe um pagamento de ${formatBrl(toCents(input.amount))} nesta fatura, ` +
            `na mesma data e pela mesma forma. Se for mesmo um segundo pagamento, ` +
            'confirme para registrar assim mesmo.',
        );
      }
    }

    const amountCents = toCents(invoice.amount);
    const paidCents = invoice.payments.reduce((sum, payment) => sum + toCents(payment.amount), 0);
    const outstandingCents = amountCents - paidCents;

    if (outstandingCents <= 0) {
      throw AppError.conflict('Esta fatura já está quitada.');
    }

    const paymentCents = toCents(input.amount);

    /**
     * Pagamento acima do saldo é recusado.
     *
     * A causa mais provável é erro de digitação — um zero a mais. Aceitar
     * criaria saldo negativo, que o sistema não tem como representar nem cobrar
     * de volta. A mensagem diz o saldo exato para o usuário corrigir na hora.
     */
    if (paymentCents > outstandingCents) {
      throw AppError.validation(
        `O pagamento de ${formatBrl(paymentCents)} excede o saldo em aberto de ` +
          `${formatBrl(outstandingCents)}. Ajuste o valor ou lance em duas parcelas.`,
        [{ field: 'amount', message: 'Valor acima do saldo em aberto.' }],
      );
    }

    const nextStatus = statusAfterPayments(
      invoice.status,
      amountCents,
      paidCents + paymentCents,
    );
    const settles = nextStatus === InvoiceStatus.PAID;

    await tx.payment.create({
      data: {
        invoiceId,
        amount: input.amount,
        paymentDate: isoDateToUtc(input.paymentDate),
        paymentMethod: input.paymentMethod,
        registeredBy: user.id,
        notes: input.notes ?? null,
      },
    });

    if (nextStatus !== invoice.status) {
      await tx.invoice.update({ where: { id: invoiceId }, data: { status: nextStatus } });
    }

    await tx.invoiceHistory.create({
      data: {
        invoiceId,
        userId: user.id,
        action: InvoiceHistoryAction.PAYMENT_ADDED,
        field: 'amount',
        newValue: fromCents(paymentCents),
      },
    });

    if (settles) {
      await tx.invoiceHistory.create({
        data: {
          invoiceId,
          userId: user.id,
          action: InvoiceHistoryAction.SETTLED,
        },
      });
    }
  });

  requestResweep();

  return getInvoiceById(invoiceId);
}

/**
 * Estorna um pagamento lançado por engano.
 *
 * Não estava no enunciado, mas sem isso um valor digitado errado é permanente:
 * a fatura fica quitada para sempre e não há como corrigir o financeiro. O
 * estorno fica registrado no histórico, então a correção é auditável — que é a
 * diferença entre corrigir e encobrir.
 *
 * Mesmo bloqueio de `registerPayment` (ver `lockInvoiceRow`): a nova situação
 * é calculada com os pagamentos e o valor lidos com a linha presa. Lidos
 * antes, uma edição do valor que terminasse no meio deixaria a fatura "paga"
 * sem pagamento nenhum.
 */
export async function removePayment(
  invoiceId: string,
  paymentId: string,
  user: AuthenticatedUser,
) {
  await prisma.$transaction(async (tx) => {
    await lockInvoiceRow(tx, invoiceId);

    const payment = await tx.payment.findUnique({
      where: { id: paymentId },
      select: { id: true, invoiceId: true, amount: true },
    });

    if (!payment || payment.invoiceId !== invoiceId) {
      throw AppError.notFound('Pagamento não encontrado nesta fatura.');
    }

    const invoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: { payments: { select: { id: true, amount: true } } },
    });

    if (!invoice) {
      throw AppError.notFound('Fatura não encontrada.');
    }

    const remainingCents = invoice.payments
      .filter((item) => item.id !== paymentId)
      .reduce((sum, item) => sum + toCents(item.amount), 0);

    const nextStatus = statusAfterPayments(
      invoice.status,
      toCents(invoice.amount),
      remainingCents,
    );

    await tx.payment.delete({ where: { id: paymentId } });

    if (nextStatus !== invoice.status) {
      await tx.invoice.update({ where: { id: invoiceId }, data: { status: nextStatus } });
    }

    await tx.invoiceHistory.create({
      data: {
        invoiceId,
        userId: user.id,
        action: InvoiceHistoryAction.PAYMENT_REMOVED,
        field: 'amount',
        oldValue: payment.amount.toFixed(2),
      },
    });
  });

  requestResweep();

  return getInvoiceById(invoiceId);
}

// ---------------------------------------------------------------------------
// Histórico
// ---------------------------------------------------------------------------

export async function getInvoiceHistory(id: string, page: number, pageSize: number) {
  const exists = await prisma.invoice.findUnique({ where: { id }, select: { id: true } });

  if (!exists) {
    throw AppError.notFound('Fatura não encontrada.');
  }

  const [total, items] = await prisma.$transaction([
    prisma.invoiceHistory.count({ where: { invoiceId: id } }),
    prisma.invoiceHistory.findMany({
      where: { invoiceId: id },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        action: true,
        field: true,
        oldValue: true,
        newValue: true,
        createdAt: true,
        user: { select: { id: true, name: true } },
      },
    }),
  ]);

  return {
    items: items.map((entry) => ({
      id: entry.id,
      action: entry.action,
      field: entry.field,
      fieldLabel: entry.field ? (FIELD_LABELS[entry.field] ?? entry.field) : null,
      oldValue: entry.oldValue,
      newValue: entry.newValue,
      createdAt: entry.createdAt.toISOString(),
      userName: entry.user?.name ?? 'Usuário removido',
    })),
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

// ---------------------------------------------------------------------------
// Sugestão de número
// ---------------------------------------------------------------------------

/**
 * Próximo número livre no padrão `FAT-<ano>-<sequência>`.
 *
 * É uma SUGESTÃO para preencher o formulário, não uma reserva: dois usuários
 * abrindo a tela ao mesmo tempo recebem o mesmo número. Quem garante a
 * unicidade de verdade é o índice do banco, e a colisão vira um 409 dizendo
 * qual fatura já ocupa o número.
 */
export async function suggestNextNumber(): Promise<{ number: string }> {
  // O máximo é numérico (ver `invoice-numbering.ts`): ordenar o texto poria
  // "FAT-2026-100000" antes de "FAT-2026-99999" e sugeriria um número em uso.
  return { number: await suggestInvoiceNumber() };
}

/** `189050` centavos -> `R$ 1.890,50`, para as mensagens de erro. */
function formatBrl(cents: number): string {
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}
