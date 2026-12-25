import { Prisma } from '@prisma/client';

import { prisma } from '../config/prisma.js';
import { AppError } from '../utils/app-error.js';
import { today } from '../utils/date.js';

/**
 * Numeração das faturas (`FAT-<ano>-<sequência>`) e dos lotes
 * (`LOTE-<ano>-<sequência>`).
 *
 * ── Sugestão x reserva ──────────────────────────────────────────────────────
 *
 * A tela de nova fatura recebe uma SUGESTÃO (`suggestInvoiceNumber`): o número
 * é editável e quem garante a unicidade é o índice do banco. Já a emissão em
 * lote não tem ninguém para digitar outro número quando dois colidem — ela
 * precisa RESERVAR. `allocateInvoiceNumber` faz isso dentro da transação que
 * cria a fatura, sob um lock consultivo do PostgreSQL: duas transações que
 * tentam numerar ao mesmo tempo passam uma de cada vez, e a segunda já enxerga
 * o número que a primeira gravou.
 *
 * O lock é `pg_advisory_xact_lock`: solto sozinho no COMMIT/ROLLBACK, inclusive
 * se a função cair. Funciona com o pooler do Supabase em modo transação, porque
 * vive dentro da transação.
 *
 * Uma fatura avulsa digitada à mão pode ocupar o número que o lote acabou de
 * calcular (ela não passa pelo lock). Nesse caso o INSERT do lote esbarra no
 * índice único (P2002 em `number`) e quem chamou tenta de novo — ver
 * `isUniqueViolationOn`.
 *
 * ── Por que MAX numérico e não ORDER BY number ──────────────────────────────
 *
 * Ordenar o texto põe "FAT-2026-100000" antes de "FAT-2026-99999". O máximo é
 * calculado sobre a parte numérica, extraída por expressão regular, e ignora
 * números fora do padrão digitados à mão ("FAT-2026-00012-A").
 *
 * A parte numérica entra com QUALQUER quantidade de dígitos. Limitá-la (já foi
 * `{1,9}`) fazia um número digitado à mão como "FAT-2026-1000000000" ficar
 * fora do máximo: o "próximo" calculado era justamente esse número, ocupado —
 * o lote colidia em todas as tentativas e a tela sugeria um número em uso.
 *
 * ── E se o número calculado já existir? ─────────────────────────────────────
 *
 * Por construção não deveria, mas há um caso real: sequências com mais de
 * `MAX_SEQUENCE_DIGITS` dígitos ficam fora do máximo (ver abaixo). Por isso o
 * número calculado é conferido e, se ocupado, avança-se até o primeiro livre
 * (`firstFreeNumber`) — nunca se devolve um número em uso.
 */

type Db = Prisma.TransactionClient | typeof prisma;

type NumberedTable = 'invoices' | 'invoice_batches';

/** Chaves dos locks consultivos. Números fixos, exclusivos deste módulo. */
const INVOICE_NUMBER_LOCK = 7_270_001;
const BATCH_NUMBER_LOCK = 7_270_002;

/**
 * Até quantos dígitos a sequência entra no máximo.
 *
 * O máximo é calculado em BIGINT no banco e convertido para `Number` aqui; 15
 * dígitos (< 10^15) ficam muito abaixo do maior inteiro exato do JavaScript
 * (~9 × 10^15), então a conversão nunca perde precisão — e nenhuma numeração
 * de verdade chega perto disso. Uma sequência maior (um número digitado
 * errado) fica fora da conta em vez de quebrar a numeração inteira: sem o
 * limite, 20 dígitos estourariam o BIGINT e TODA emissão passaria a falhar.
 */
const MAX_SEQUENCE_DIGITS = 15;

/** Quantos números seguidos, a partir do calculado, são conferidos de uma vez. */
const FREE_NUMBER_WINDOW = 100;

/** Nome da tabela no SQL: só estes dois, fixos — nada vindo de fora. */
const TABLE_SQL: Record<NumberedTable, Prisma.Sql> = {
  invoices: Prisma.raw('"invoices"'),
  invoice_batches: Prisma.raw('"invoice_batches"'),
};

async function lastSequence(db: Db, table: NumberedTable, prefix: string): Promise<number> {
  const pattern = `^${prefix}([0-9]+)$`;
  const like = `${prefix}%`;

  // O CASE (e não um WHERE) é o que garante que o CAST só roda nas sequências
  // curtas: a ordem de avaliação do CASE é garantida pelo PostgreSQL.
  const rows = await db.$queryRaw<{ last: bigint }[]>`
    SELECT COALESCE(MAX(
      CASE WHEN length("sequence") <= ${MAX_SEQUENCE_DIGITS}::int
        THEN CAST("sequence" AS BIGINT)
      END
    ), 0)::bigint AS last
    FROM (
      SELECT substring("number" FROM ${pattern}) AS "sequence"
      FROM ${TABLE_SQL[table]}
      WHERE "number" LIKE ${like}
    ) AS numbered
  `;

  return Number(rows[0]?.last ?? 0);
}

/**
 * Primeiro número livre a partir de `start`: o calculado, quase sempre.
 *
 * Confere uma janela de números numa consulta só, em vez de um por vez. Se a
 * janela inteira estiver ocupada — números digitados à mão em sequência —, a
 * operação é recusada com uma mensagem, em vez de devolver um número em uso.
 */
async function firstFreeNumber(
  db: Db,
  table: NumberedTable,
  prefix: string,
  start: number,
  padding: number,
): Promise<string> {
  const candidates = Array.from(
    { length: FREE_NUMBER_WINDOW },
    (_, offset) => `${prefix}${String(start + offset).padStart(padding, '0')}`,
  );

  const where = { number: { in: candidates } };
  const select = { number: true } as const;
  const taken =
    table === 'invoices'
      ? await db.invoice.findMany({ where, select })
      : await db.invoiceBatch.findMany({ where, select });

  const used = new Set(taken.map((row) => row.number));
  const free = candidates.find((candidate) => !used.has(candidate));

  if (!free) {
    const what = table === 'invoices' ? 'fatura' : 'lote';
    throw AppError.conflict(
      `Não foi possível achar um número de ${what} livre depois de "${candidates[0]}": os ` +
        `${FREE_NUMBER_WINDOW} seguintes já estão em uso. Confira os números digitados à mão.`,
    );
  }

  return free;
}

function invoicePrefix(isoDate: string): string {
  return `FAT-${isoDate.slice(0, 4)}-`;
}

function batchPrefix(isoDate: string): string {
  return `LOTE-${isoDate.slice(0, 4)}-`;
}

/**
 * Reserva o próximo número de fatura. CHAMAR DENTRO DE UMA TRANSAÇÃO — fora
 * dela o lock é solto na hora e a reserva não vale nada.
 *
 * @param issueDateIso data de emissão: o ano do número é o da emissão.
 */
export async function allocateInvoiceNumber(
  tx: Prisma.TransactionClient,
  issueDateIso: string,
): Promise<string> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${INVOICE_NUMBER_LOCK}::bigint)`;

  const prefix = invoicePrefix(issueDateIso);
  const next = (await lastSequence(tx, 'invoices', prefix)) + 1;

  return firstFreeNumber(tx, 'invoices', prefix, next, 5);
}

/** Reserva o próximo número de lote. Mesmas regras de `allocateInvoiceNumber`. */
export async function allocateBatchNumber(
  tx: Prisma.TransactionClient,
  isoDate: string,
): Promise<string> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BATCH_NUMBER_LOCK}::bigint)`;

  const prefix = batchPrefix(isoDate);
  const next = (await lastSequence(tx, 'invoice_batches', prefix)) + 1;

  return firstFreeNumber(tx, 'invoice_batches', prefix, next, 4);
}

/**
 * Próximo número livre para PREENCHER o formulário. Não reserva nada: dois
 * usuários abrindo a tela juntos recebem o mesmo, e o segundo a salvar recebe
 * 409 dizendo qual fatura já ocupa o número.
 */
export async function suggestInvoiceNumber(db: Db = prisma): Promise<string> {
  const prefix = invoicePrefix(today());
  const next = (await lastSequence(db, 'invoices', prefix)) + 1;

  return firstFreeNumber(db, 'invoices', prefix, next, 5);
}

/**
 * Violação de índice único (P2002) num campo específico.
 *
 * O Prisma informa os campos em `meta.target` — às vezes como lista de nomes
 * de campo, às vezes como o nome do índice. Os dois formatos são aceitos.
 */
export function isUniqueViolationOn(error: unknown, field: string): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }

  const target = error.meta?.target;
  const column = field.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`);

  if (Array.isArray(target)) {
    return target.some((item) => item === field || item === column);
  }

  return typeof target === 'string' && (target.includes(field) || target.includes(column));
}

/** Código do PostgreSQL para violação de CHECK. */
const CHECK_VIOLATION = '23514';

/**
 * Violação de uma constraint CHECK específica do banco (código 23514).
 *
 * O Prisma não tem um código próprio para isso, e o formato muda conforme o
 * caminho: pelo ORM chega um `PrismaClientUnknownRequestError` com o erro do
 * PostgreSQL no texto; por SQL cru, um P2010 com o código em `meta.code`. Nos
 * dois casos o NOME da constraint vem na mensagem do servidor — e é por ele
 * que se reconhece, porque o resto do texto muda com o idioma do PostgreSQL
 * ("violates check constraint" / "viola a restrição de verificação").
 */
export function isCheckViolationOn(error: unknown, constraint: string): boolean {
  let text: string;

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const meta = (error.meta ?? {}) as { code?: unknown; message?: unknown };
    // P2004 é o "a constraint failed" genérico do Prisma.
    const isCheck =
      (error.code === 'P2010' && meta.code === CHECK_VIOLATION) || error.code === 'P2004';
    if (!isCheck) return false;
    text = `${error.message} ${typeof meta.message === 'string' ? meta.message : ''}`;
  } else if (error instanceof Prisma.PrismaClientUnknownRequestError) {
    if (!new RegExp(`\\b${CHECK_VIOLATION}\\b`).test(error.message)) return false;
    text = error.message;
  } else {
    return false;
  }

  // Nome inteiro, não pedaço: "invoices_amount" não pode casar com
  // "invoices_amount_positive".
  const name = constraint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`).test(text);
}
