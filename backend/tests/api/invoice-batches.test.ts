import { randomUUID } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';

import { Prisma, PrismaClient, type ContractStatus } from '@prisma/client';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/config/prisma.js';
import {
  buildBatchPdfZip,
  ITEM_TRANSACTION,
  PROCESS_TIME_BUDGET_MS,
  processBatch as processBatchService,
  SHORT_TRANSACTION,
} from '../../src/services/invoice-batch.service.js';
import { createInvoiceRecord } from '../../src/services/invoice.service.js';
import { markSwept, shouldSweep } from '../../src/services/notification-sweep-state.js';
import type { AuthenticatedUser } from '../../src/types/auth.js';
import {
  competenceBounds,
  currentCompetence,
  formatCompetenceBr,
  nextCompetence,
} from '../../src/utils/competence.js';
import { addDays, isoDateToUtc, today } from '../../src/utils/date.js';
import {
  apiCreateInvoice,
  body,
  createTestApp,
  createUser,
  isoDaysFromToday,
  makeCpf,
  request,
  type TestUser,
} from '../helpers.js';

// `createInvoiceRecord` passa por um espião que, por padrão, chama a função
// verdadeira. Só os testes de corrida e de falha trocam o comportamento — uma
// chamada por vez — para provocar o erro no instante exato que examinam.
vi.mock('../../src/services/invoice.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/invoice.service.js')>();
  return { ...actual, createInvoiceRecord: vi.fn(actual.createInvoiceRecord) };
});

const { createInvoiceRecord: realCreateInvoiceRecord } = await vi.importActual<
  typeof import('../../src/services/invoice.service.js')
>('../../src/services/invoice.service.js');

/**
 * Emissão de faturas em lote.
 *
 * Roda num banco SEPARADO (TEST_DATABASE_URL=..._batch_test) — ver a seção 4
 * da especificação. Os clientes e contratos são criados direto no banco: além
 * de mais rápido, mantém o arquivo longe do limite global de 300 requisições
 * por minuto, que vale também para `app.inject`.
 */

let app: FastifyInstance;
let admin: TestUser;
let employee: TestUser;

const competence = currentCompetence();
const { first: competenceFirst, last: competenceLast } = competenceBounds(competence);
const issueYear = today().slice(0, 4);

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  admin = await createUser(app, { role: 'ADMIN' });
  employee = await createUser(app, { role: 'EMPLOYEE' });
});

afterEach(() => {
  // Descarta o que um teste deixou programado e volta à função verdadeira.
  vi.mocked(createInvoiceRecord).mockReset().mockImplementation(realCreateInvoiceRecord);
});

// ---------------------------------------------------------------------------
// Fábricas
// ---------------------------------------------------------------------------

let sequence = 0;

interface SeededContract {
  clientId: string;
  clientName: string;
  contractId: string;
  contractNumber: string;
}

async function seedContract(
  options: {
    clientId?: string;
    clientName?: string;
    clientStatus?: 'ACTIVE' | 'INACTIVE';
    contractStatus?: ContractStatus;
    startDate?: string;
    endDate?: string | null;
    dueDay?: number;
    monthlyValue?: string;
    serviceType?: string;
  } = {},
): Promise<SeededContract> {
  sequence += 1;
  const tag = String(sequence).padStart(4, '0');

  const client = options.clientId
    ? await prisma.client.findUniqueOrThrow({
        where: { id: options.clientId },
        select: { id: true, name: true },
      })
    : await prisma.client.create({
        data: {
          name: options.clientName ?? `Cliente Lote ${tag}`,
          cpfCnpj: makeCpf(500_000 + sequence),
          status: options.clientStatus ?? 'ACTIVE',
        },
        select: { id: true, name: true },
      });

  const contract = await prisma.contract.create({
    data: {
      clientId: client.id,
      number: `CT-LOTE-${tag}`,
      serviceType: options.serviceType ?? 'Contabilidade mensal',
      startDate: isoDateToUtc(options.startDate ?? `${Number(issueYear) - 1}-01-01`),
      endDate: options.endDate ? isoDateToUtc(options.endDate) : null,
      monthlyValue: options.monthlyValue ?? '1500.00',
      dueDay: options.dueDay ?? 10,
      status: options.contractStatus ?? 'ACTIVE',
    },
    select: { id: true, number: true },
  });

  return {
    clientId: client.id,
    clientName: client.name,
    contractId: contract.id,
    contractNumber: contract.number,
  };
}

/**
 * Muitos contratos de um cliente só, numerados em sequência (é a ordem da
 * prévia). Em `createMany`: um a um, 500 contratos levariam o teste a minutos.
 */
async function seedManyContracts(count: number): Promise<{ clientId: string; ids: string[] }> {
  const { clientId } = await seedContract({ contractStatus: 'CLOSED' });
  const ids = Array.from({ length: count }, (_, index) => `massa-${index + 1}`);

  await prisma.contract.createMany({
    data: ids.map((id, index) => ({
      id,
      clientId,
      number: `CT-MASSA-${String(index + 1).padStart(4, '0')}`,
      serviceType: 'Contabilidade mensal',
      startDate: isoDateToUtc(`${Number(issueYear) - 1}-01-01`),
      monthlyValue: '100.00',
      dueDay: 10,
    })),
  });

  return { clientId, ids };
}

async function seedContracts(count: number): Promise<SeededContract[]> {
  const contracts: SeededContract[] = [];
  for (let index = 0; index < count; index += 1) contracts.push(await seedContract());
  return contracts;
}

function batchPayload(contracts: SeededContract[], overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: randomUUID(),
    competence,
    description: null,
    items: contracts.map((contract) => ({
      contractId: contract.contractId,
      amount: '1500.00',
      description: `Honorários ${contract.contractNumber}`,
      dueDate: isoDaysFromToday(10),
    })),
    ...overrides,
  };
}

async function apiCreateBatch(
  contracts: SeededContract[],
  overrides: Record<string, unknown> = {},
) {
  const response = await request(
    app,
    'POST',
    '/api/invoice-batches',
    admin.token,
    batchPayload(contracts, overrides),
  );

  if (response.statusCode !== 201) {
    throw new Error(`Falha ao criar lote: ${response.statusCode} ${response.body}`);
  }

  return body(response).data;
}

function processBatch(batchId: string, payload: unknown = {}) {
  return request(app, 'POST', `/api/invoice-batches/${batchId}/process`, admin.token, payload);
}

/** Chama `/process` até não restar item pendente, como faz a interface. */
async function processUntilDone(batchId: string) {
  for (let call = 0; call < 10; call += 1) {
    const response = await processBatch(batchId, { maxItems: 50 });
    expect(response.statusCode).toBe(200);
    if (body(response).data.done) return body(response).data;
  }

  throw new Error('O lote não terminou de processar em 10 chamadas.');
}

async function batchItems(batchId: string) {
  return prisma.invoiceBatchItem.findMany({
    where: { batchId },
    orderBy: { position: 'asc' },
  });
}

/**
 * Leitor de ZIP próprio (o backend não depende de biblioteca de ZIP): percorre
 * o diretório central, descomprime cada entrada e confere o CRC.
 */
function readZip(buffer: Buffer): Array<{ name: string; data: Buffer }> {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end).toBeGreaterThanOrEqual(0);

  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries: Array<{ name: string; data: Buffer }> = [];

  for (let index = 0; index < count; index += 1) {
    expect(buffer.readUInt32LE(offset)).toBe(0x02014b50);

    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);

    expect(buffer.readUInt32LE(localOffset)).toBe(0x04034b50);
    const start =
      localOffset +
      30 +
      buffer.readUInt16LE(localOffset + 26) +
      buffer.readUInt16LE(localOffset + 28);
    const raw = buffer.subarray(start, start + compressedSize);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);

    expect(data.length).toBe(size);
    expect(crc32(data)).toBe(crc);

    entries.push({ name, data });
    offset += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

function pdfHeaders(response: LightMyRequestResponse) {
  return {
    total: response.headers['x-pdf-total'],
    offset: response.headers['x-pdf-offset'],
    next: response.headers['x-pdf-next-offset'],
  };
}

/** `2026-12-01` -> `01/12/2026`, como as mensagens escrevem. */
function br(isoDate: string): string {
  return isoDate.split('-').reverse().join('/');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** O ator que o serviço recebe — o mesmo que o middleware monta numa requisição. */
function actorOf(user: TestUser): AuthenticatedUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    mustChangePassword: false,
    avatarUrl: null,
    hasPassword: true,
  };
}

/** O P2002 que o Prisma lança quando o INSERT esbarra num índice único. */
function uniqueViolation(field: string) {
  return new Prisma.PrismaClientKnownRequestError(
    `Unique constraint failed on the fields: (\`${field}\`)`,
    { code: 'P2002', clientVersion: Prisma.prismaVersion.client, meta: { target: [field] } },
  );
}

/** Repete a conferência até ela dar certo — ou desiste em 10 s. */
async function waitUntil(what: string, condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;

  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Tempo esgotado esperando: ${what}.`);
    await sleep(20);
  }
}

/** Sessões DESTE banco paradas à espera de um lock (de linha, de transação…). */
async function lockWaiters(): Promise<number> {
  const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
    SELECT count(*)::int AS waiting FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'
  `;
  return row?.waiting ?? 0;
}

/**
 * Sessões deste banco na fila do lock consultivo da numeração de lotes
 * (`BATCH_NUMBER_LOCK` = 7270002 em invoice-numbering.ts — uma chave bigint
 * pequena aparece inteira em `objid`).
 */
async function batchNumberLockWaiters(): Promise<number> {
  const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
    SELECT count(*)::int AS waiting FROM pg_locks
    WHERE locktype = 'advisory'
      AND NOT granted
      AND objid = 7270002
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
  `;
  return row?.waiting ?? 0;
}

/**
 * Abre uma transação numa SEGUNDA conexão (outro PrismaClient), roda `setup`
 * nela e a mantém aberta até `release()` — que confirma (COMMIT) e fecha a
 * conexão, e pode ser chamado mais de uma vez. É "o outro usuário" que segura
 * um lock, ou uma linha ainda sem COMMIT, enquanto a API trabalha.
 */
async function holdTransaction(
  setup: (tx: Prisma.TransactionClient) => Promise<unknown>,
): Promise<{ release: () => Promise<void> }> {
  const client = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });

  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let ready!: () => void;
  const prepared = new Promise<void>((resolve) => {
    ready = resolve;
  });

  const finished = client.$transaction(
    async (tx) => {
      await setup(tx);
      ready();
      await gate;
    },
    { maxWait: 5_000, timeout: 30_000 },
  );

  let released: Promise<void> | undefined;
  const release = () => {
    released ??= (async () => {
      open();
      try {
        await finished;
      } finally {
        await client.$disconnect();
      }
    })();
    return released;
  };

  try {
    // Se `setup` falhar, `prepared` nunca chega: a falha vem por `finished`.
    await Promise.race([prepared, finished]);
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }

  return { release };
}

/**
 * Dispara as criações ao mesmo tempo, com a numeração de lotes travada por
 * outra conexão: todas passam pela consulta da chave (nenhum lote existe ainda)
 * e param no lock consultivo. Só então o lock é solto — e o índice único da
 * `idempotencyKey` escolhe a vencedora, obrigando as outras ao ramo do P2002.
 */
async function raceBatchCreation(payloads: unknown[]): Promise<LightMyRequestResponse[]> {
  const holder = await holdTransaction(
    (tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(7270002::bigint)`,
  );

  try {
    const responses = Promise.all(
      payloads.map((payload) => request(app, 'POST', '/api/invoice-batches', admin.token, payload)),
    );

    await waitUntil(
      `${payloads.length} criações esperarem pela numeração de lotes`,
      async () => (await batchNumberLockWaiters()) === payloads.length,
    );

    await holder.release();
    return await responses;
  } finally {
    await holder.release();
  }
}

// ---------------------------------------------------------------------------
// Prévia
// ---------------------------------------------------------------------------

describe('prévia do lote', () => {
  it('lista só os contratos faturáveis na competência e aplica os marcadores', async () => {
    const eligible = await seedContract({ clientName: 'Alfa Comércio Ltda', serviceType: 'Folha' });
    // Vigência que termina no primeiro dia do mês ainda toca a competência.
    const endsInMonth = await seedContract({
      clientName: 'Beta Serviços',
      endDate: competenceFirst,
    });
    // Começa no último dia do mês: também toca.
    const startsInMonth = await seedContract({
      clientName: 'Gama Indústria',
      startDate: competenceLast,
    });

    await seedContract({ clientName: 'Fora Encerrado', contractStatus: 'CLOSED' });
    await seedContract({ clientName: 'Fora Inativo', clientStatus: 'INACTIVE' });
    await seedContract({ clientName: 'Fora Começa Depois', startDate: addDays(competenceLast, 1) });
    await seedContract({
      clientName: 'Fora Terminou Antes',
      endDate: addDays(competenceFirst, -1),
    });

    const response = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      competence,
      dueDateMode: 'FIXED',
      dueDate: isoDaysFromToday(10),
      description: '{Serviço} {contrato} — {cliente} — {competencia}',
    });

    expect(response.statusCode).toBe(200);
    const { data } = body(response);

    expect(data.competence).toBe(competence);
    expect(data.issueDate).toBe(today());
    expect(data).toMatchObject({ truncated: false, remaining: 0 });
    expect(data.items.map((item: { clientName: string }) => item.clientName)).toEqual([
      'Alfa Comércio Ltda',
      'Beta Serviços',
      'Gama Indústria',
    ]);

    expect(data.items[0]).toMatchObject({
      contractId: eligible.contractId,
      contractNumber: eligible.contractNumber,
      serviceType: 'Folha',
      clientId: eligible.clientId,
      amount: '1500.00',
      dueDate: isoDaysFromToday(10),
      description: `Folha ${eligible.contractNumber} — Alfa Comércio Ltda — ${formatCompetenceBr(competence)}`,
      alreadyInvoiced: null,
      warnings: [],
    });
    expect(data.items[0].clientDocument).toMatch(/^\d{11}$/);
    expect(data.items[1].contractId).toBe(endsInMonth.contractId);
    expect(data.items[2].contractId).toBe(startsInMonth.contractId);
    expect(data.totals).toEqual({ count: 3, amount: '4500.00' });
  });

  it('usa o modelo padrão quando a descrição vem vazia', async () => {
    await seedContract({ serviceType: 'Contabilidade mensal' });

    const response = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      competence,
      dueDateMode: 'FIXED',
      dueDate: isoDaysFromToday(5),
      description: '   ',
    });

    expect(response.statusCode).toBe(200);
    expect(body(response).data.items[0].description).toBe(
      `Contabilidade mensal — competência ${formatCompetenceBr(competence)}`,
    );
  });

  it('marca o contrato já faturado na competência e o tira do total', async () => {
    const invoiced = await seedContract({ clientName: 'Alfa Já Faturado' });
    await seedContract({ clientName: 'Beta Livre', monthlyValue: '980.50' });

    const manual = await apiCreateInvoice(app, admin.token, invoiced.clientId, {
      contractId: invoiced.contractId,
      competence,
    });

    const response = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      competence,
      dueDateMode: 'FIXED',
      dueDate: isoDaysFromToday(10),
    });

    const { data } = body(response);
    expect(data.items[0].alreadyInvoiced).toEqual({ invoiceId: manual.id, number: manual.number });
    expect(data.items[1].alreadyInvoiced).toBeNull();
    expect(data.totals).toEqual({ count: 1, amount: '980.50' });
  });

  it('vencimento pelo dia do contrato: dia 31 cai no último dia de fevereiro', async () => {
    const month = Number(today().slice(5, 7));
    const year = Number(issueYear) + (month <= 2 ? 0 : 1);
    const february = `${year}-02`;
    // Dia 0 de março = último dia de fevereiro (28 ou 29), calculado à parte.
    const lastDay = new Date(Date.UTC(year, 2, 0)).getUTCDate();

    const day31 = await seedContract({ clientName: 'Alfa Dia 31', dueDay: 31 });
    const day10 = await seedContract({ clientName: 'Beta Dia 10', dueDay: 10 });

    const response = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      competence,
      dueDateMode: 'CONTRACT_DAY',
      dueMonth: february,
    });

    expect(response.statusCode).toBe(200);
    const items = body(response).data.items;
    expect(items[0]).toMatchObject({
      contractId: day31.contractId,
      dueDate: `${february}-${lastDay}`,
    });
    expect(items[1]).toMatchObject({ contractId: day10.contractId, dueDate: `${february}-10` });
  });

  it('avisa vencimento anterior à emissão e não soma a linha no total', async () => {
    await seedContract();

    const response = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      competence,
      dueDateMode: 'FIXED',
      dueDate: isoDaysFromToday(-1),
    });

    const { data } = body(response);
    expect(data.items[0].warnings).toEqual(['Vencimento anterior à emissão.']);
    expect(data.totals).toEqual({ count: 0, amount: '0.00' });
  });

  it('filtra por cliente, por contrato e por busca', async () => {
    const alfa = await seedContract({ clientName: 'Alfa Filtro' });
    const alfaSecond = await seedContract({ clientId: alfa.clientId });
    const beta = await seedContract({ clientName: 'Beta Filtro', serviceType: 'Auditoria anual' });

    const base = { competence, dueDateMode: 'FIXED', dueDate: isoDaysFromToday(10) };
    const ids = (response: LightMyRequestResponse) =>
      body(response)
        .data.items.map((item: { contractId: string }) => item.contractId)
        .sort();

    const byClient = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      ...base,
      clientIds: [alfa.clientId],
    });
    expect(ids(byClient)).toEqual([alfa.contractId, alfaSecond.contractId].sort());

    const byContract = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      ...base,
      contractIds: [beta.contractId],
    });
    expect(ids(byContract)).toEqual([beta.contractId]);

    const bySearch = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      ...base,
      search: 'auditoria',
    });
    expect(ids(bySearch)).toEqual([beta.contractId]);
  });

  it('exige a data no vencimento fixo', async () => {
    const response = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      competence,
      dueDateMode: 'FIXED',
    });

    expect(response.statusCode).toBe(422);
    expect(body(response).error.issues).toEqual([
      { field: 'dueDate', message: 'Informe a data de vencimento.' },
    ]);
  });

  it('fatura SEM competência emitida ou vencendo no mês: possível duplicidade, fora do total', async () => {
    const issuedInMonth = await seedContract({ clientName: 'Alfa Antiga Emitida no Mês' });
    const dueInMonth = await seedContract({ clientName: 'Beta Antiga Vencendo no Mês' });
    const clean = await seedContract({ clientName: 'Gama Sem Fatura', monthlyValue: '700.00' });

    // Faturas de antes da competência existir: ela ficou nula. O contrato Alfa
    // tem duas no mês — a prévia mostra a mais recente.
    await apiCreateInvoice(app, admin.token, issuedInMonth.clientId, {
      contractId: issuedInMonth.contractId,
      issueDate: competenceFirst,
      dueDate: competenceFirst,
    });
    const latest = await apiCreateInvoice(app, admin.token, issuedInMonth.clientId, {
      contractId: issuedInMonth.contractId,
      issueDate: addDays(competenceFirst, 2),
      dueDate: addDays(competenceFirst, 9),
    });
    // Emitida no mês anterior, vencendo neste: também pode ser a deste mês.
    const dueOnly = await apiCreateInvoice(app, admin.token, dueInMonth.clientId, {
      contractId: dueInMonth.contractId,
      issueDate: addDays(competenceFirst, -5),
      dueDate: addDays(competenceFirst, 4),
    });

    const response = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      competence,
      dueDateMode: 'FIXED',
      dueDate: isoDaysFromToday(10),
    });

    expect(response.statusCode).toBe(200);
    const { data } = body(response);

    expect(data.items[0]).toMatchObject({
      contractId: issuedInMonth.contractId,
      alreadyInvoiced: null,
      possibleDuplicate: {
        invoiceId: latest.id,
        number: latest.number,
        issueDate: addDays(competenceFirst, 2),
        dueDate: addDays(competenceFirst, 9),
      },
      warnings: [
        `Possível duplicidade: a fatura ${latest.number} (sem competência, emitida em ` +
          `${br(addDays(competenceFirst, 2))}, vencimento ${br(addDays(competenceFirst, 9))}) ` +
          'pode ser deste mês.',
      ],
    });
    expect(data.items[1]).toMatchObject({
      contractId: dueInMonth.contractId,
      possibleDuplicate: {
        invoiceId: dueOnly.id,
        number: dueOnly.number,
        issueDate: addDays(competenceFirst, -5),
        dueDate: addDays(competenceFirst, 4),
      },
    });
    expect(data.items[2]).toMatchObject({
      contractId: clean.contractId,
      possibleDuplicate: null,
      warnings: [],
    });
    expect(data.totals).toEqual({ count: 1, amount: '700.00' });
  });

  it('sem competência fora do mês, cancelada ou sem contrato: nada a sinalizar', async () => {
    const outside = await seedContract({ clientName: 'Alfa Mês Anterior' });
    const cancelled = await seedContract({ clientName: 'Beta Cancelada' });
    const standalone = await seedContract({ clientName: 'Gama Avulsa' });

    // Emitida e vencida no mês anterior.
    await apiCreateInvoice(app, admin.token, outside.clientId, {
      contractId: outside.contractId,
      issueDate: addDays(competenceFirst, -20),
      dueDate: addDays(competenceFirst, -1),
    });
    // No mês, mas cancelada: não cobra nada.
    const toCancel = await apiCreateInvoice(app, admin.token, cancelled.clientId, {
      contractId: cancelled.contractId,
      issueDate: competenceFirst,
      dueDate: addDays(competenceFirst, 9),
    });
    await prisma.invoice.update({ where: { id: toCancel.id }, data: { status: 'CANCELLED' } });
    // No mês, do mesmo cliente, mas avulsa (sem contrato): não é deste contrato.
    await apiCreateInvoice(app, admin.token, standalone.clientId, {
      issueDate: competenceFirst,
      dueDate: addDays(competenceFirst, 9),
    });

    const response = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      competence,
      dueDateMode: 'FIXED',
      dueDate: isoDaysFromToday(10),
    });

    const { data } = body(response);
    expect(data.items).toHaveLength(3);
    for (const item of data.items) {
      expect(item).toMatchObject({ possibleDuplicate: null, warnings: [] });
    }
    expect(data.totals).toEqual({ count: 3, amount: '4500.00' });

    // E o lote gera as três normalmente.
    const batch = await apiCreateBatch([outside, cancelled, standalone]);
    const result = await processUntilDone(batch.id);
    expect(result.batch.counts).toMatchObject({ created: 3, skipped: 0, failed: 0 });
  });

  it('mais de 500 contratos, os 500 primeiros já cobrados: a prévia traz os que faltam', async () => {
    const { clientId, ids } = await seedManyContracts(505);

    // 490 faturados na competência e 10 com fatura antiga, sem competência.
    await prisma.invoice.createMany({
      data: ids.slice(0, 500).map((contractId, index) => {
        const legacy = index >= 490;
        return {
          clientId,
          contractId,
          number: `MASSA-${index + 1}`,
          amount: '100.00',
          issueDate: isoDateToUtc(competenceFirst),
          dueDate: isoDateToUtc(competenceLast),
          competence: legacy ? null : competence,
          contractCompetenceKey: legacy ? null : `${contractId}:${competence}`,
          clientSnapshot: { name: 'Cliente Massa' },
        };
      }),
    });

    const response = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      competence,
      dueDateMode: 'FIXED',
      dueDate: isoDaysFromToday(10),
    });
    expect(response.statusCode).toBe(200);

    const { data } = body(response);
    const billable = data.items.filter(
      (item: { alreadyInvoiced: unknown; possibleDuplicate: unknown }) =>
        !item.alreadyInvoiced && !item.possibleDuplicate,
    );

    expect(billable.map((item: { contractId: string }) => item.contractId)).toEqual(ids.slice(500));
    expect(data.totals).toEqual({ count: 5, amount: '500.00' });

    // Há linhas de fora, mas nenhuma delas ainda por cobrar.
    expect(data.items).toHaveLength(500);
    expect(data).toMatchObject({ truncated: true, remaining: 0 });

    // A ordem da tela continua sendo a de sempre (cliente e número).
    const numbers = data.items.map((item: { contractNumber: string }) => item.contractNumber);
    expect(numbers).toEqual([...numbers].sort());
  });

  it('mais de 500 contratos por cobrar: 500 na prévia e a conta dos que ficaram de fora', async () => {
    const { ids } = await seedManyContracts(503);

    const response = await request(app, 'POST', '/api/invoice-batches/preview', admin.token, {
      competence,
      dueDateMode: 'FIXED',
      dueDate: isoDaysFromToday(10),
    });
    expect(response.statusCode).toBe(200);

    const { data } = body(response);
    expect(data.items.map((item: { contractId: string }) => item.contractId)).toEqual(
      ids.slice(0, 500),
    );
    expect(data.totals).toEqual({ count: 500, amount: '50000.00' });
    expect(data).toMatchObject({ truncated: true, remaining: 3 });
  });
});

// ---------------------------------------------------------------------------
// Criação
// ---------------------------------------------------------------------------

describe('criação do lote', () => {
  it('grava o lote com os itens PENDING, sem gerar fatura, e registra na auditoria', async () => {
    const contracts = await seedContracts(2);
    const payload = batchPayload(contracts, { description: '{servico} — {competencia}' });
    payload.items[1]!.amount = '980.55';

    const response = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);

    expect(response.statusCode).toBe(201);
    const { data } = body(response);

    expect(data).toMatchObject({
      number: `LOTE-${issueYear}-0001`,
      competence,
      description: '{servico} — {competencia}',
      issueDate: today(),
      totalItems: 2,
      totalAmount: '2480.55',
      createdByName: admin.name,
      completedAt: null,
      counts: { total: 2, pending: 2, created: 0, skipped: 0, failed: 0 },
      createdAmount: '0.00',
      replayed: false,
    });
    expect(data.items).toHaveLength(2);
    expect(data.items[1]).toMatchObject({
      position: 2,
      contractId: contracts[1]!.contractId,
      contractNumber: contracts[1]!.contractNumber,
      clientId: contracts[1]!.clientId,
      clientName: contracts[1]!.clientName,
      amount: '980.55',
      dueDate: isoDaysFromToday(10),
      status: 'PENDING',
      attempts: 0,
      invoice: null,
    });

    expect(await prisma.invoice.count()).toBe(0);

    const audit = await prisma.auditLog.findMany({
      where: { userId: admin.id, entity: 'INVOICE_BATCH' },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'CREATE',
      entityId: data.id,
      entityLabel: data.number,
    });
  });

  it('confere o formato de cada item e aponta a linha em `issues`', async () => {
    const contracts = await seedContracts(3);
    const payload = batchPayload(contracts);
    payload.items[1]!.amount = '0';
    payload.items[2]!.description = '   ';

    const response = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);

    expect(response.statusCode).toBe(422);
    const fields = body(response).error.issues.map((issue: { field: string }) => issue.field);
    expect(fields).toEqual(['items.1.amount', 'items.2.description']);
    expect(await prisma.invoiceBatch.count()).toBe(0);
  });

  it('revalida contra o banco: contrato encerrado, inexistente e vencimento passado', async () => {
    const valid = await seedContract();
    const closed = await seedContract({ contractStatus: 'CLOSED' });
    const inactiveClient = await seedContract({ clientStatus: 'INACTIVE' });

    const payload = batchPayload([valid, closed, inactiveClient, valid]);
    payload.items[3] = { ...payload.items[0]!, contractId: 'contrato-que-nao-existe' };
    payload.items[0]!.dueDate = isoDaysFromToday(-1);

    const response = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);

    expect(response.statusCode).toBe(422);
    const { error } = body(response);
    expect(error.message).toMatch(/^Há 4 problemas no lote\. Linha 1:/);
    expect(error.issues).toEqual([
      { field: 'items.0.dueDate', message: expect.stringContaining('vencimento') },
      { field: 'items.1.contractId', message: expect.stringContaining('Encerrado') },
      { field: 'items.2.contractId', message: expect.stringContaining('inativo') },
      { field: 'items.3.contractId', message: expect.stringContaining('não encontrado') },
    ]);
    expect(await prisma.invoiceBatch.count()).toBe(0);
  });

  it('recusa mais de 500 itens e contrato repetido no mesmo lote', async () => {
    const [contract] = await seedContracts(1);

    const tooMany = batchPayload([], {
      items: Array.from({ length: 501 }, (_, index) => ({
        contractId: `contrato-${index}`,
        amount: '10.00',
        description: 'Honorários',
        dueDate: isoDaysFromToday(10),
      })),
    });
    const limit = await request(app, 'POST', '/api/invoice-batches', admin.token, tooMany);
    expect(limit.statusCode).toBe(422);
    expect(body(limit).error.issues).toEqual([
      { field: 'items', message: 'Máximo de 500 faturas por lote.' },
    ]);

    const repeated = await request(
      app,
      'POST',
      '/api/invoice-batches',
      admin.token,
      batchPayload([contract!, contract!]),
    );
    expect(repeated.statusCode).toBe(422);
    expect(body(repeated).error.issues).toEqual([
      { field: 'items.1.contractId', message: 'Contrato repetido no lote (já está na linha 1).' },
    ]);
    expect(await prisma.invoiceBatch.count()).toBe(0);
  });

  it('arredonda o valor ANTES de conferir o mínimo: 0,004 vira 0,00 e é recusado com 422', async () => {
    const contracts = await seedContracts(2);
    const payload = batchPayload(contracts);
    payload.items[1]!.amount = '0.004';

    const response = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);

    expect(response.statusCode).toBe(422);
    expect(body(response).error.issues).toEqual([
      { field: 'items.1.amount', message: 'O valor precisa ser de pelo menos R$ 0,01.' },
    ]);
    expect(await prisma.invoiceBatch.count()).toBe(0);
  });

  it('soma do lote acima do que o total do lote comporta: 422 em `items`', async () => {
    // 101 × 9.999.999.999,99 passa de 999.999.999.999,99 — o teto do
    // DECIMAL(14,2) de `invoice_batches.total_amount`.
    const payload = batchPayload([], {
      items: Array.from({ length: 101 }, (_, index) => ({
        contractId: `contrato-${index}`,
        amount: '9999999999.99',
        description: 'Honorários',
        dueDate: isoDaysFromToday(10),
      })),
    });

    const response = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);

    expect(response.statusCode).toBe(422);
    expect(body(response).error.issues).toEqual([
      {
        field: 'items',
        message:
          'A soma do lote passa de R$ 999.999.999.999,99, o máximo que um lote registra. ' +
          'Divida as faturas em mais de um lote.',
      },
    ]);
    expect(await prisma.invoiceBatch.count()).toBe(0);
  });

  it('auditoria na mesma transação: sem a linha na trilha, nem o lote nem a fatura nascem', async () => {
    const [contract] = await seedContracts(1);
    const payload = batchPayload([contract!]);

    // Uma trigger só deste teste faz falhar a gravação da trilha do lote e das
    // faturas — como falharia o banco recusando a linha.
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION batch_test_audit_failure() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'falha simulada pelo teste';
      END;
      $$ LANGUAGE plpgsql
    `);
    const dropTrigger = async () => {
      await prisma.$executeRawUnsafe(
        'DROP TRIGGER IF EXISTS batch_test_audit_failure ON audit_logs',
      );
    };
    const createTrigger = async () => {
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER batch_test_audit_failure BEFORE INSERT ON audit_logs
        FOR EACH ROW WHEN (NEW.entity IN ('INVOICE_BATCH', 'INVOICE'))
        EXECUTE FUNCTION batch_test_audit_failure()
      `);
    };

    try {
      await createTrigger();
      const refused = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);
      expect(refused.statusCode).toBe(500);
      expect(await prisma.invoiceBatch.count()).toBe(0);
      expect(await prisma.invoiceBatchItem.count()).toBe(0);
      await dropTrigger();

      // A tentativa desfeita não consumiu a chave: o mesmo envio agora cria.
      const created = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);
      expect(created.statusCode).toBe(201);
      const batch = body(created).data;

      await createTrigger();
      const processed = await processBatch(batch.id, { maxItems: 50 });
      expect(processed.statusCode).toBe(200);

      const [item] = await batchItems(batch.id);
      expect(item).toMatchObject({ status: 'FAILED', invoiceId: null });
      expect(item!.message).toMatch(/^Erro inesperado ao gerar a fatura\./);
      expect(await prisma.invoice.count()).toBe(0);
    } finally {
      await dropTrigger();
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS batch_test_audit_failure()');
    }
  });
});

// ---------------------------------------------------------------------------
// Idempotência
// ---------------------------------------------------------------------------

describe('idempotência', () => {
  it('a mesma chave duas vezes devolve o mesmo lote, sem duplicar itens', async () => {
    const contracts = await seedContracts(3);
    const payload = batchPayload(contracts);

    const first = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);
    const second = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(body(second).data.replayed).toBe(true);
    expect(body(second).data.id).toBe(body(first).data.id);
    expect(body(second).data.items).toHaveLength(3);

    expect(await prisma.invoiceBatch.count()).toBe(1);
    expect(await prisma.invoiceBatchItem.count()).toBe(3);

    // O reenvio não criou nada, então não gera outra linha na trilha.
    expect(
      await prisma.auditLog.count({ where: { userId: admin.id, entity: 'INVOICE_BATCH' } }),
    ).toBe(1);
  });

  it('a mesma chave com outros itens: 409 apontando o lote existente, e nenhum lote novo', async () => {
    const contracts = await seedContracts(3);
    const payload = batchPayload(contracts);

    const first = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);
    expect(first.statusCode).toBe(201);

    const expected =
      `Este envio já criou o lote ${body(first).data.number} com outros itens. Abra o lote ` +
      'existente ou gere uma nova prévia.';

    // A resposta da 1ª tentativa se perdeu e a pessoa mudou a seleção antes de
    // reenviar — com a mesma chave. Devolver o lote antigo processaria itens
    // que ela desmarcou.
    const change = (index: number, patch: Record<string, unknown>) => ({
      ...payload,
      items: payload.items.map((item, position) =>
        position === index ? { ...item, ...patch } : item,
      ),
    });
    const variants = [
      { ...payload, items: payload.items.slice(0, 2) },
      change(0, { amount: '1499.99' }),
      change(1, { dueDate: isoDaysFromToday(11) }),
      change(2, { description: 'Outra descrição' }),
      { ...payload, competence: nextCompetence(competence) },
    ];

    for (const variant of variants) {
      const response = await request(app, 'POST', '/api/invoice-batches', admin.token, variant);
      expect(response.statusCode).toBe(409);
      expect(body(response).error.message).toBe(expected);
    }

    expect(await prisma.invoiceBatch.count()).toBe(1);
    expect(await prisma.invoiceBatchItem.count()).toBe(3);
  });

  it('a mesma chave com os mesmos itens em outra ordem: devolve o mesmo lote', async () => {
    const contracts = await seedContracts(3);
    const payload = batchPayload(contracts);

    const first = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);
    expect(first.statusCode).toBe(201);

    // Mesma seleção, outra ordem — e o valor como número em vez de texto.
    const reordered = {
      ...payload,
      items: [...payload.items].reverse().map((item) => ({ ...item, amount: 1500 })),
    };
    const second = await request(app, 'POST', '/api/invoice-batches', admin.token, reordered);

    expect(second.statusCode).toBe(200);
    expect(body(second).data).toMatchObject({ id: body(first).data.id, replayed: true });
    expect(await prisma.invoiceBatch.count()).toBe(1);
  });

  it('corrida real na mesma chave (ramo do P2002): 201 e 200, um lote só', async () => {
    const contracts = await seedContracts(3);
    const payload = batchPayload(contracts);

    const responses = await raceBatchCreation([payload, payload]);

    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 201]);
    const [winner, loser] = [...responses].sort((a, b) => b.statusCode - a.statusCode);
    expect(body(loser!).data).toMatchObject({ id: body(winner!).data.id, replayed: true });
    expect(body(winner!).data.number).toBe(`LOTE-${issueYear}-0001`);

    expect(await prisma.invoiceBatch.count()).toBe(1);
    expect(await prisma.invoiceBatchItem.count()).toBe(3);

    // A perdedora gravou a linha da trilha na transação que foi desfeita: sobra uma.
    expect(
      await prisma.auditLog.count({ where: { entity: 'INVOICE_BATCH', action: 'CREATE' } }),
    ).toBe(1);
  });

  it('corrida na mesma chave com itens diferentes (ramo do P2002): um cria, o outro recebe 409', async () => {
    const contracts = await seedContracts(3);
    const payload = batchPayload(contracts);
    const changed = { ...payload, items: payload.items.slice(0, 2) };

    const responses = await raceBatchCreation([payload, changed]);

    expect(responses.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    expect(await prisma.invoiceBatch.count()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Processamento
// ---------------------------------------------------------------------------

describe('processamento', () => {
  it('três chamadas simultâneas: uma fatura por item, números únicos e sequenciais', async () => {
    const contracts = await seedContracts(12);
    const batch = await apiCreateBatch(contracts);

    const responses = await Promise.all(
      [1, 2, 3].map(() => processBatch(batch.id, { maxItems: 50 })),
    );

    for (const response of responses) expect(response.statusCode).toBe(200);
    const processed = responses.reduce(
      (sum, response) => sum + body(response).data.processedNow,
      0,
    );
    expect(processed).toBe(12);

    const invoices = await prisma.invoice.findMany({ orderBy: { number: 'asc' } });
    expect(invoices).toHaveLength(12);

    // Cada contrato com exatamente uma fatura.
    expect(new Set(invoices.map((invoice) => invoice.contractId)).size).toBe(12);

    // Números únicos e sem buraco: FAT-AAAA-00001 … 00012.
    expect(invoices.map((invoice) => invoice.number)).toEqual(
      Array.from(
        { length: 12 },
        (_, index) => `FAT-${issueYear}-${String(index + 1).padStart(5, '0')}`,
      ),
    );

    for (const invoice of invoices) {
      expect(invoice).toMatchObject({
        batchId: batch.id,
        competence,
        contractCompetenceKey: `${invoice.contractId}:${competence}`,
        status: 'PENDING',
      });
      expect(invoice.issueDate).toEqual(isoDateToUtc(today()));
    }

    const items = await batchItems(batch.id);
    expect(items.every((item) => item.status === 'CREATED' && item.attempts === 1)).toBe(true);
    expect(new Set(items.map((item) => item.invoiceId)).size).toBe(12);

    const history = await prisma.invoiceHistory.findFirst({
      where: { invoiceId: invoices[0]!.id, action: 'CREATED' },
    });
    expect(history).toMatchObject({ field: 'batch', newValue: batch.number });

    const detail = body(
      await request(app, 'GET', `/api/invoice-batches/${batch.id}`, admin.token),
    ).data;
    expect(detail.counts).toEqual({ total: 12, pending: 0, created: 12, skipped: 0, failed: 0 });
    expect(detail.createdAmount).toBe('18000.00');
    expect(detail.completedAt).not.toBeNull();
    expect(detail.items[0].invoice).toMatchObject({ status: 'PENDING' });

    // Uma linha CREATE INVOICE por fatura, com o lote no metadata.
    const audit = await prisma.auditLog.findMany({
      where: { userId: admin.id, entity: 'INVOICE', action: 'CREATE' },
    });
    expect(audit).toHaveLength(12);
    expect(audit[0]!.metadata).toMatchObject({
      lote: batch.number,
      competencia: competence,
      valor: '1500.00',
    });
  });

  it('maxItems: 1 deixa itens pendentes e a próxima chamada continua de onde parou', async () => {
    const contracts = await seedContracts(3);
    const batch = await apiCreateBatch(contracts);

    const first = body(await processBatch(batch.id, { maxItems: 1 })).data;
    expect(first.processedNow).toBe(1);
    expect(first.done).toBe(false);
    expect(first.batch.counts).toMatchObject({ pending: 2, created: 1 });
    expect(first.batch.completedAt).toBeNull();

    let items = await batchItems(batch.id);
    expect(items.map((item) => item.status)).toEqual(['CREATED', 'PENDING', 'PENDING']);

    const second = body(await processBatch(batch.id, { maxItems: 1 })).data;
    expect(second.processedNow).toBe(1);
    items = await batchItems(batch.id);
    expect(items.map((item) => item.status)).toEqual(['CREATED', 'CREATED', 'PENDING']);

    // Sem corpo: vale o padrão, que termina o lote.
    const last = await request(
      app,
      'POST',
      `/api/invoice-batches/${batch.id}/process`,
      admin.token,
    );
    expect(last.statusCode).toBe(200);
    expect(body(last).data).toMatchObject({ processedNow: 1, done: true });
    expect(body(last).data.batch.completedAt).not.toBeNull();
    expect(await prisma.invoice.count()).toBe(3);
  });

  it('valida maxItems e devolve 404 para lote inexistente', async () => {
    const [contract] = await seedContracts(1);
    const batch = await apiCreateBatch([contract!]);

    const tooMany = await processBatch(batch.id, { maxItems: 51 });
    expect(tooMany.statusCode).toBe(422);

    const missing = await processBatch('lote-inexistente');
    expect(missing.statusCode).toBe(404);
  });

  it('chamada que cai depois de gerar uma fatura: a trilha dela já está gravada e a varredura é pedida', async () => {
    const contracts = await seedContracts(2);
    const batch = await apiCreateBatch(contracts);

    // O 1º item é gerado de verdade; o 2º cai com um erro inesperado...
    vi.mocked(createInvoiceRecord)
      .mockImplementationOnce(realCreateInvoiceRecord)
      .mockImplementationOnce(async () => {
        throw new Error('falha simulada pelo teste');
      });

    // ...e marcar esse item como FAILED também falha: a exceção sobe e derruba
    // a chamada inteira, com a 1ª fatura já confirmada no banco.
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION batch_test_item_failure() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'falha simulada pelo teste';
      END;
      $$ LANGUAGE plpgsql
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER batch_test_item_failure BEFORE UPDATE ON invoice_batch_items
      FOR EACH ROW WHEN (NEW.status = 'FAILED')
      EXECUTE FUNCTION batch_test_item_failure()
    `);

    markSwept();

    try {
      const response = await processBatch(batch.id, { maxItems: 50 });
      expect(response.statusCode).toBe(500);
    } finally {
      await prisma.$executeRawUnsafe(
        'DROP TRIGGER IF EXISTS batch_test_item_failure ON invoice_batch_items',
      );
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS batch_test_item_failure()');
    }

    const [first, second] = await batchItems(batch.id);
    expect(first).toMatchObject({ status: 'CREATED' });
    expect(second).toMatchObject({ status: 'PENDING' });
    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: first!.invoiceId! } });

    const audit = await prisma.auditLog.findMany({
      where: { entity: 'INVOICE', action: 'CREATE' },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      userId: admin.id,
      userName: admin.name,
      userEmail: admin.email,
      entityId: invoice.id,
      entityLabel: invoice.number,
      metadata: { lote: batch.number, competencia: competence, valor: '1500.00' },
    });
    // A origem da requisição vai junto, como em `recordAudit`.
    expect(audit[0]!.ip).toBeTruthy();
    expect(audit[0]!.userAgent).toBeTruthy();

    // A fatura confirmada precisa chegar aos alertas mesmo com a chamada caída.
    expect(shouldSweep()).toBe(true);

    // Resolvida a causa, a próxima chamada termina o lote.
    const result = await processUntilDone(batch.id);
    expect(result.batch.counts).toMatchObject({ created: 2, failed: 0, pending: 0 });
  });

  it('número ocupado por uma emissão concorrente ainda sem COMMIT: P2002 real, o item é refeito com o número seguinte', async () => {
    const [contract] = await seedContracts(1);
    const outsider = await seedContract({ clientName: 'Cliente da Emissão Concorrente' });
    const batch = await apiCreateBatch([contract!]);
    const taken = `FAT-${issueYear}-00001`;

    // A emissão manual concorrente já fez o INSERT do próximo número, mas não
    // confirmou: o INSERT do lote, com o mesmo número, fica esperando por ela.
    const concurrent = await holdTransaction((tx) =>
      tx.invoice.create({
        data: {
          clientId: outsider.clientId,
          number: taken,
          amount: '10.00',
          issueDate: isoDateToUtc(today()),
          dueDate: isoDateToUtc(today()),
          clientSnapshot: { name: 'Cliente da Emissão Concorrente' },
        },
      }),
    );

    try {
      const processing = processBatch(batch.id, { maxItems: 50 });
      await waitUntil(
        'o INSERT do lote esperar pela emissão concorrente',
        async () => (await lockWaiters()) === 1,
      );

      // COMMIT da concorrente: o INSERT do lote recebe o P2002 em `number`.
      await concurrent.release();

      const response = await processing;
      expect(response.statusCode).toBe(200);
      expect(body(response).data).toMatchObject({ processedNow: 1, done: true });
    } finally {
      await concurrent.release();
    }

    const [item] = await batchItems(batch.id);
    expect(item).toMatchObject({ status: 'CREATED', attempts: 1, message: null });
    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: item!.invoiceId! } });
    expect(invoice.number).toBe(`FAT-${issueYear}-00002`);
    expect(await prisma.invoice.count()).toBe(2);
  });

  it('P2002 refaz o MESMO item: as três tentativas são dele, e o vizinho não paga pela corrida', async () => {
    const contracts = await seedContracts(2);
    const batch = await apiCreateBatch(contracts);
    const [first] = await batchItems(batch.id);

    // Outra chamada está com o item 1: esta começa pelo item 2.
    const other = await holdTransaction(
      (tx) =>
        tx.$queryRaw`SELECT "id" FROM "invoice_batch_items" WHERE "id" = ${first!.id} FOR UPDATE`,
    );

    const mocked = vi.mocked(createInvoiceRecord);
    mocked
      .mockImplementationOnce(async () => {
        // No meio do item 2 a outra chamada solta o item 1 — e o INSERT do
        // item 2 perde a corrida do número. "O próximo PENDING" agora seria o 1.
        await other.release();
        throw uniqueViolation('number');
      })
      .mockImplementationOnce(async () => {
        throw uniqueViolation('number');
      })
      .mockImplementationOnce(async () => {
        throw uniqueViolation('number');
      });

    try {
      const response = await processBatch(batch.id, { maxItems: 50 });
      expect(response.statusCode).toBe(200);
      expect(body(response).data).toMatchObject({ processedNow: 2, done: true });
    } finally {
      await other.release();
    }

    expect(mocked.mock.calls.map(([, input]) => input.contractId)).toEqual([
      contracts[1]!.contractId,
      contracts[1]!.contractId,
      contracts[1]!.contractId,
      contracts[0]!.contractId,
    ]);

    const items = await batchItems(batch.id);
    expect(items[0]).toMatchObject({ status: 'CREATED' });
    expect(items[1]).toMatchObject({ status: 'FAILED', attempts: 1, invoiceId: null });
    expect(items[1]!.message).toContain('depois de 3 tentativas');
  });

  it('erro inesperado num item que outra chamada concluiu: processedNow só conta o que esta chamada gravou', async () => {
    const [contract] = await seedContracts(1);
    const batch = await apiCreateBatch([contract!]);
    const [item] = await batchItems(batch.id);

    const other = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
    let concluded: Promise<number> | undefined;

    vi.mocked(createInvoiceRecord).mockImplementationOnce(async () => {
      // A outra chamada vai concluir o item assim que esta soltar a linha...
      // (a função assíncrona dispara a consulta agora: a do Prisma só roda
      // quando alguém a aguarda).
      concluded = (async () =>
        other.$executeRaw`
          UPDATE "invoice_batch_items"
          SET "status" = 'SKIPPED', "message" = 'Concluído por outra chamada.',
              "attempts" = "attempts" + 1, "updated_at" = now()
          WHERE "id" = ${item!.id} AND "status" = 'PENDING'
        `)();
      await waitUntil('a outra chamada esperar pelo item', async () => (await lockWaiters()) === 1);

      // ...e esta cai com um erro que não é de regra nem de corrida.
      throw new Error('falha simulada pelo teste');
    });

    try {
      const response = await processBatch(batch.id, { maxItems: 50 });
      expect(response.statusCode).toBe(200);

      // Normalmente a outra chamada conclui o item antes de esta tentar marcar
      // FAILED, e a guarda impede a gravação: nada a contar. Se, por acaso de
      // escalonamento, esta chegar primeiro, foi ela que gravou — e conta.
      const [after] = await batchItems(batch.id);
      const wroteIt = after!.status === 'FAILED';
      expect(['SKIPPED', 'FAILED']).toContain(after!.status);
      expect(body(response).data.processedNow).toBe(wroteIt ? 1 : 0);
      expect(await concluded).toBe(wroteIt ? 0 : 1);
    } finally {
      await concluded?.catch(() => undefined);
      await other.$disconnect();
    }
  });

  it('orçamento de tempo (encurtado só no teste): a chamada para entre um item e outro', async () => {
    const contracts = await seedContracts(3);
    const batch = await apiCreateBatch(contracts);

    // O 1º item demora mais que o orçamento inteiro. (Folga de 1 s para o 1º
    // item começar dentro do orçamento mesmo numa máquina carregada.)
    vi.mocked(createInvoiceRecord).mockImplementationOnce(async (...args) => {
      await sleep(1_500);
      return realCreateInvoiceRecord(...args);
    });

    const progress = await processBatchService(batch.id, 50, actorOf(admin), {
      timeBudgetMs: 1_000,
    });

    expect(progress).toMatchObject({ processedNow: 1, done: false });
    expect((await batchItems(batch.id)).map((item) => item.status)).toEqual([
      'CREATED',
      'PENDING',
      'PENDING',
    ]);
  });

  it('P2002 depois de estourado o orçamento: sem nova tentativa — o item fica para a próxima chamada', async () => {
    const [contract] = await seedContracts(1);
    const batch = await apiCreateBatch([contract!]);

    // O INSERT perde a corrida do número só depois de o orçamento acabar.
    vi.mocked(createInvoiceRecord).mockImplementationOnce(async () => {
      await sleep(1_500);
      throw uniqueViolation('number');
    });

    const progress = await processBatchService(batch.id, 50, actorOf(admin), {
      timeBudgetMs: 1_000,
    });

    expect(progress).toMatchObject({ processedNow: 0, done: false });
    expect(vi.mocked(createInvoiceRecord)).toHaveBeenCalledTimes(1);
    const [item] = await batchItems(batch.id);
    // A transação foi desfeita: o item continua exatamente como estava.
    expect(item).toMatchObject({ status: 'PENDING', attempts: 0, invoiceId: null, message: null });

    const next = await processBatchService(batch.id, 50, actorOf(admin));
    expect(next).toMatchObject({ processedNow: 1, done: true });
  });

  it('pior caso de uma chamada cabe em ~20 s (a conta está no serviço)', () => {
    expect(ITEM_TRANSACTION.timeout).toBeLessThanOrEqual(8_000);
    expect(ITEM_TRANSACTION.maxWait).toBeLessThanOrEqual(3_000);

    // Orçamento + o item que começou no limite + marcar esse item FAILED +
    // fechar o lote.
    const worst =
      PROCESS_TIME_BUDGET_MS +
      ITEM_TRANSACTION.maxWait +
      ITEM_TRANSACTION.timeout +
      2 * (SHORT_TRANSACTION.maxWait + SHORT_TRANSACTION.timeout);
    expect(worst).toBeLessThanOrEqual(20_000);
  });
});

// ---------------------------------------------------------------------------
// Duplicidade
// ---------------------------------------------------------------------------

describe('duplicidade', () => {
  it('dois lotes do mesmo contrato na mesma competência: o segundo fica SKIPPED', async () => {
    const contracts = await seedContracts(2);

    const firstBatch = await apiCreateBatch(contracts);
    await processUntilDone(firstBatch.id);

    // O contrato já faturado é ACEITO na criação — vira SKIPPED ao processar.
    const secondBatch = await apiCreateBatch(contracts);
    const result = await processUntilDone(secondBatch.id);
    expect(result.batch.counts).toMatchObject({ skipped: 2, created: 0, failed: 0 });

    const firstItems = await batchItems(firstBatch.id);
    const secondItems = await batchItems(secondBatch.id);
    const firstInvoice = await prisma.invoice.findUniqueOrThrow({
      where: { id: firstItems[0]!.invoiceId! },
    });

    expect(secondItems[0]).toMatchObject({
      status: 'SKIPPED',
      invoiceId: firstInvoice.id,
      message: `Já existe a fatura ${firstInvoice.number} para este contrato nesta competência.`,
    });
    expect(await prisma.invoice.count()).toBe(2);
  });

  it('dois lotes do mesmo contrato processados AO MESMO TEMPO: ainda uma fatura por contrato', async () => {
    const contracts = await seedContracts(6);
    const batchA = await apiCreateBatch(contracts);
    const batchB = await apiCreateBatch(contracts);

    const responses = await Promise.all([
      processBatch(batchA.id, { maxItems: 50 }),
      processBatch(batchB.id, { maxItems: 50 }),
      processBatch(batchA.id, { maxItems: 50 }),
      processBatch(batchB.id, { maxItems: 50 }),
    ]);
    for (const response of responses) expect(response.statusCode).toBe(200);

    const invoices = await prisma.invoice.findMany();
    expect(invoices).toHaveLength(6);
    expect(new Set(invoices.map((invoice) => invoice.contractId)).size).toBe(6);
    expect(new Set(invoices.map((invoice) => invoice.number)).size).toBe(6);

    // Por contrato: um item CREATED num lote e SKIPPED no outro, nenhum FAILED.
    const items = await prisma.invoiceBatchItem.findMany();
    expect(items.filter((item) => item.status === 'FAILED')).toEqual([]);
    expect(items.filter((item) => item.status === 'CREATED')).toHaveLength(6);
    expect(items.filter((item) => item.status === 'SKIPPED')).toHaveLength(6);
  });

  it('fatura manual prévia na mesma competência: o item fica SKIPPED', async () => {
    const [contract] = await seedContracts(1);
    const manual = await apiCreateInvoice(app, admin.token, contract!.clientId, {
      contractId: contract!.contractId,
      competence,
    });

    const batch = await apiCreateBatch([contract!]);
    await processUntilDone(batch.id);

    const [item] = await batchItems(batch.id);
    expect(item).toMatchObject({ status: 'SKIPPED', invoiceId: manual.id });
    expect(await prisma.invoice.count()).toBe(1);
  });

  it('fatura manual SEM competência no mês: o item é aceito e fica SKIPPED como possível duplicidade', async () => {
    const [contract, other] = await seedContracts(2);
    // Anterior à competência existir (ou emitida sem ela): o índice único não a enxerga.
    const legacy = await apiCreateInvoice(app, admin.token, contract!.clientId, {
      contractId: contract!.contractId,
      issueDate: competenceFirst,
      dueDate: addDays(competenceFirst, 9),
    });

    // Aceito na criação, como o contrato já faturado.
    const batch = await apiCreateBatch([contract!, other!]);
    const result = await processUntilDone(batch.id);
    expect(result.batch.counts).toMatchObject({ created: 1, skipped: 1, failed: 0 });

    const [item] = await batchItems(batch.id);
    expect(item).toMatchObject({
      status: 'SKIPPED',
      invoiceId: legacy.id,
      attempts: 1,
      message:
        `Possível duplicidade com a fatura ${legacy.number} (sem competência, emitida em ` +
        `${br(competenceFirst)}, vencimento ${br(addDays(competenceFirst, 9))}). Se ela for ` +
        'deste mês, nada a fazer. Se for de outro mês, edite-a e informe a competência ' +
        'correta; depois gere o lote de novo.',
    });
    expect(await prisma.invoice.count({ where: { contractId: contract!.contractId } })).toBe(1);
  });

  it('informada a competência da fatura antiga: o lote do mês dela pula (já faturado) e o de outro mês gera', async () => {
    const [contract] = await seedContracts(1);
    const legacy = await apiCreateInvoice(app, admin.token, contract!.clientId, {
      contractId: contract!.contractId,
      issueDate: competenceFirst,
      dueDate: addDays(competenceFirst, 9),
    });

    // Era, na verdade, a mensalidade do mês anterior: a pessoa edita a fatura e
    // informa a competência (chave coerente com a CHECK do banco).
    const previous = addDays(competenceFirst, -1).slice(0, 7);
    await prisma.invoice.update({
      where: { id: legacy.id },
      data: { competence: previous, contractCompetenceKey: `${contract!.contractId}:${previous}` },
    });

    const previousBatch = await apiCreateBatch([contract!], { competence: previous });
    await processUntilDone(previousBatch.id);
    const [skipped] = await batchItems(previousBatch.id);
    expect(skipped).toMatchObject({
      status: 'SKIPPED',
      invoiceId: legacy.id,
      message: `Já existe a fatura ${legacy.number} para este contrato nesta competência.`,
    });

    const currentBatch = await apiCreateBatch([contract!]);
    await processUntilDone(currentBatch.id);
    const [created] = await batchItems(currentBatch.id);
    expect(created).toMatchObject({ status: 'CREATED', message: null });
    expect(created!.invoiceId).not.toBe(legacy.id);
    expect(await prisma.invoice.count({ where: { contractId: contract!.contractId } })).toBe(2);
  });

  it('lote reprocessado depois de concluído não gera nada novo', async () => {
    const contracts = await seedContracts(2);
    const batch = await apiCreateBatch(contracts);
    const done = await processUntilDone(batch.id);

    const again = await processBatch(batch.id);
    expect(again.statusCode).toBe(200);
    expect(body(again).data).toMatchObject({ processedNow: 0, done: true });
    expect(body(again).data.batch.completedAt).toBe(done.batch.completedAt);
    expect(await prisma.invoice.count()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Falha parcial e "repetir as que falharam"
// ---------------------------------------------------------------------------

describe('falha parcial', () => {
  /** Lote de três contratos em que o do meio foi encerrado depois de criado. */
  async function batchWithClosedContract() {
    const contracts = await seedContracts(3);
    const batch = await apiCreateBatch(contracts);

    const close = await request(
      app,
      'PATCH',
      `/api/contracts/${contracts[1]!.contractId}/status`,
      admin.token,
      { status: 'CLOSED' },
    );
    expect(close.statusCode).toBe(200);

    const result = await processUntilDone(batch.id);
    return { contracts, batch, result };
  }

  it('contrato encerrado depois da criação: só esse item falha, os demais são gerados', async () => {
    const { batch, result } = await batchWithClosedContract();

    expect(result.batch.counts).toEqual({
      total: 3,
      pending: 0,
      created: 2,
      skipped: 0,
      failed: 1,
    });
    // Concluído com falhas ainda é concluído: não há o que processar.
    expect(result.batch.completedAt).not.toBeNull();

    const items = await batchItems(batch.id);
    expect(items.map((item) => item.status)).toEqual(['CREATED', 'FAILED', 'CREATED']);
    expect(items[1]!.message).toContain('Encerrado');
    expect(items[1]!.attempts).toBe(1);
    expect(items[1]!.invoiceId).toBeNull();
    expect(await prisma.invoice.count()).toBe(2);
  });

  it('repetir só as falhas: depois de reativar o contrato, o item é gerado e os outros não mudam', async () => {
    const { contracts, batch } = await batchWithClosedContract();
    const before = await batchItems(batch.id);

    const reopen = await request(
      app,
      'PATCH',
      `/api/contracts/${contracts[1]!.contractId}/status`,
      admin.token,
      { status: 'ACTIVE' },
    );
    expect(reopen.statusCode).toBe(200);

    const retry = await request(
      app,
      'POST',
      `/api/invoice-batches/${batch.id}/retry`,
      admin.token,
      {},
    );
    expect(retry.statusCode).toBe(200);
    expect(body(retry).data).toMatchObject({ processedNow: 0, done: false });
    expect(body(retry).data.batch.counts).toMatchObject({ pending: 1, failed: 0, created: 2 });
    expect(body(retry).data.batch.completedAt).toBeNull();

    const result = await processUntilDone(batch.id);
    expect(result.batch.counts).toEqual({
      total: 3,
      pending: 0,
      created: 3,
      skipped: 0,
      failed: 0,
    });

    const after = await batchItems(batch.id);
    expect(after[1]).toMatchObject({ status: 'CREATED', attempts: 2, message: null });

    // Os já gerados continuam idênticos: mesma fatura, mesma tentativa.
    for (const index of [0, 2]) {
      expect(after[index]).toMatchObject({
        status: 'CREATED',
        invoiceId: before[index]!.invoiceId,
        attempts: 1,
        processedAt: before[index]!.processedAt,
      });
    }

    expect(await prisma.invoice.count()).toBe(3);

    const audit = await prisma.auditLog.findFirst({
      where: { userId: admin.id, entity: 'INVOICE_BATCH', action: 'UPDATE' },
    });
    expect(audit?.metadata).toEqual({ acao: 'repetir falhas', itens: 1 });

    // Nada mais com erro: repetir de novo é conflito, não um no-op silencioso.
    const nothing = await request(
      app,
      'POST',
      `/api/invoice-batches/${batch.id}/retry`,
      admin.token,
      {},
    );
    expect(nothing.statusCode).toBe(409);
  });

  it('repetir itens específicos só devolve à fila os informados', async () => {
    const { batch } = await batchWithClosedContract();
    const items = await batchItems(batch.id);

    // Um item gerado não volta para a fila, mesmo se pedido.
    const created = await request(
      app,
      'POST',
      `/api/invoice-batches/${batch.id}/retry`,
      admin.token,
      {
        itemIds: [items[0]!.id],
      },
    );
    expect(created.statusCode).toBe(409);

    const failed = await request(
      app,
      'POST',
      `/api/invoice-batches/${batch.id}/retry`,
      admin.token,
      {
        itemIds: [items[1]!.id],
      },
    );
    expect(failed.statusCode).toBe(200);
    expect(body(failed).data.batch.counts).toMatchObject({ pending: 1, failed: 0 });
  });

  it('erro inesperado numa fatura: o item fica FAILED com mensagem segura e o lote segue', async () => {
    const contracts = await seedContracts(3);
    const payload = batchPayload(contracts);
    payload.items[1]!.description = 'FALHA FORÇADA NO BANCO';

    const created = await request(app, 'POST', '/api/invoice-batches', admin.token, payload);
    const batch = body(created).data;

    // Uma trigger só deste teste faz o INSERT da fatura do item 2 falhar como
    // falharia um erro de banco qualquer — fora das regras que o serviço conhece.
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION batch_test_force_failure() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'falha simulada pelo teste';
      END;
      $$ LANGUAGE plpgsql
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER batch_test_force_failure BEFORE INSERT ON invoices
      FOR EACH ROW WHEN (NEW.description = 'FALHA FORÇADA NO BANCO')
      EXECUTE FUNCTION batch_test_force_failure()
    `);

    try {
      const result = await processUntilDone(batch.id);
      expect(result.batch.counts).toMatchObject({ created: 2, failed: 1, pending: 0 });

      const items = await batchItems(batch.id);
      expect(items.map((item) => item.status)).toEqual(['CREATED', 'FAILED', 'CREATED']);
      expect(items[1]!.attempts).toBe(1);
      // O texto técnico do banco não chega à tela.
      expect(items[1]!.message).toMatch(/^Erro inesperado ao gerar a fatura\./);
      expect(items[1]!.message).not.toContain('simulada');
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS batch_test_force_failure ON invoices');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS batch_test_force_failure()');
    }

    // Resolvida a causa, "repetir as que falharam" gera a fatura que faltava.
    const retry = await request(app, 'POST', `/api/invoice-batches/${batch.id}/retry`, admin.token);
    expect(retry.statusCode).toBe(200);

    const result = await processUntilDone(batch.id);
    expect(result.batch.counts).toMatchObject({ created: 3, failed: 0, pending: 0 });
    expect(await prisma.invoice.count()).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Listagem e detalhe
// ---------------------------------------------------------------------------

describe('listagem e detalhe', () => {
  it('lista os lotes mais recentes primeiro, com as contagens', async () => {
    const [first, second] = await seedContracts(2);
    const older = await apiCreateBatch([first!]);
    const newer = await apiCreateBatch([second!]);
    await processUntilDone(newer.id);

    const response = await request(
      app,
      'GET',
      '/api/invoice-batches?page=1&pageSize=10',
      admin.token,
    );
    expect(response.statusCode).toBe(200);

    const { data } = body(response);
    expect(data).toMatchObject({ page: 1, pageSize: 10, total: 2, totalPages: 1 });
    expect(data.items.map((batch: { id: string }) => batch.id)).toEqual([newer.id, older.id]);
    expect(data.items[0]).toMatchObject({
      number: `LOTE-${issueYear}-0002`,
      counts: { total: 1, pending: 0, created: 1, skipped: 0, failed: 0 },
      createdAmount: '1500.00',
    });
    expect(data.items[0].completedAt).not.toBeNull();
    expect(data.items[1]).toMatchObject({
      counts: { total: 1, pending: 1, created: 0, skipped: 0, failed: 0 },
      createdAmount: '0.00',
      completedAt: null,
    });
    expect(data.items[0]).not.toHaveProperty('items');

    const missing = await request(app, 'GET', '/api/invoice-batches/lote-inexistente', admin.token);
    expect(missing.statusCode).toBe(404);
  });

  it('nada pendente e completedAt nulo (a chamada que fechou o lote caiu depois do COMMIT): a leitura acerta', async () => {
    const contracts = await seedContracts(2);
    const batch = await apiCreateBatch(contracts);
    await processUntilDone(batch.id);

    const reopen = () =>
      prisma.invoiceBatch.update({ where: { id: batch.id }, data: { completedAt: null } });

    await reopen();
    const detail = body(
      await request(app, 'GET', `/api/invoice-batches/${batch.id}`, admin.token),
    ).data;
    expect(detail.completedAt).not.toBeNull();
    const stored = await prisma.invoiceBatch.findUniqueOrThrow({ where: { id: batch.id } });
    expect(stored.completedAt?.toISOString()).toBe(detail.completedAt);

    // Idempotente: ler de novo não regrava o instante.
    const again = body(
      await request(app, 'GET', `/api/invoice-batches/${batch.id}`, admin.token),
    ).data;
    expect(again.completedAt).toBe(detail.completedAt);

    // A listagem também acerta.
    await reopen();
    const list = body(await request(app, 'GET', '/api/invoice-batches', admin.token)).data;
    expect(list.items[0].completedAt).not.toBeNull();
    expect(
      (await prisma.invoiceBatch.findUniqueOrThrow({ where: { id: batch.id } })).completedAt,
    ).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// PDFs em ZIP
// ---------------------------------------------------------------------------

describe('PDFs do lote em ZIP', () => {
  it('devolve um ZIP válido com um PDF por fatura gerada, nomes e cabeçalhos certos', async () => {
    const contracts = await seedContracts(3);
    const batch = await apiCreateBatch(contracts);
    await processUntilDone(batch.id);

    const response = await request(
      app,
      'GET',
      `/api/invoice-batches/${batch.id}/pdfs`,
      admin.token,
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/zip');
    expect(response.headers['content-disposition']).toBe(
      `attachment; filename="Faturas_${batch.number}.zip"`,
    );
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(String(response.headers['access-control-expose-headers'])).toContain(
      'X-Pdf-Next-Offset',
    );
    expect(pdfHeaders(response)).toEqual({ total: '3', offset: '0', next: '' });

    const entries = readZip(response.rawPayload);
    expect(entries.map((entry) => entry.name)).toEqual([
      `Fatura_FAT-${issueYear}-00001.pdf`,
      `Fatura_FAT-${issueYear}-00002.pdf`,
      `Fatura_FAT-${issueYear}-00003.pdf`,
    ]);
    for (const entry of entries) expect(entry.data.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    const tail = await request(
      app,
      'GET',
      `/api/invoice-batches/${batch.id}/pdfs?offset=2`,
      admin.token,
    );
    expect(pdfHeaders(tail)).toEqual({ total: '3', offset: '2', next: '' });
    expect(readZip(tail.rawPayload).map((entry) => entry.name)).toEqual([
      `Fatura_FAT-${issueYear}-00003.pdf`,
    ]);

    const beyond = await request(
      app,
      'GET',
      `/api/invoice-batches/${batch.id}/pdfs?offset=3`,
      admin.token,
    );
    expect(beyond.statusCode).toBe(422);

    const audit = await prisma.auditLog.findMany({
      where: { userId: admin.id, entity: 'INVOICE_BATCH', action: 'EXPORT' },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((row) => row.metadata)).toEqual([
      { formato: 'zip', faturas: 3, offset: 0 },
      { formato: 'zip', faturas: 1, offset: 2 },
    ]);
  });

  it('divide em partes de no máximo 25 PDFs, continuando pelo offset', async () => {
    const contracts = await seedContracts(27);
    const batch = await apiCreateBatch(contracts);
    await processUntilDone(batch.id);

    const firstPart = await request(
      app,
      'GET',
      `/api/invoice-batches/${batch.id}/pdfs?offset=0`,
      admin.token,
    );
    expect(firstPart.statusCode).toBe(200);
    expect(pdfHeaders(firstPart)).toEqual({ total: '27', offset: '0', next: '25' });
    const firstEntries = readZip(firstPart.rawPayload);
    expect(firstEntries).toHaveLength(25);

    const secondPart = await request(
      app,
      'GET',
      `/api/invoice-batches/${batch.id}/pdfs?offset=25`,
      admin.token,
    );
    expect(pdfHeaders(secondPart)).toEqual({ total: '27', offset: '25', next: '' });
    const secondEntries = readZip(secondPart.rawPayload);
    expect(secondEntries).toHaveLength(2);

    const names = [...firstEntries, ...secondEntries].map((entry) => entry.name);
    expect(new Set(names).size).toBe(27);
    expect(names[26]).toBe(`Fatura_FAT-${issueYear}-00027.pdf`);
  });

  it('teto de bytes (encurtado só no teste): cada parte fecha antes de passar dele, sempre com ao menos um PDF', async () => {
    const contracts = await seedContracts(3);
    const batch = await apiCreateBatch(contracts);
    await processUntilDone(batch.id);

    // Tamanho real de cada PDF, lido do ZIP inteiro (o teto de produção comporta os três).
    const whole = await buildBatchPdfZip(batch.id, 0);
    const sizes = readZip(whole.body).map((entry) => entry.data.length);
    expect(sizes).toHaveLength(3);

    // Cabem os dois primeiros com folga de meio PDF; o terceiro, não.
    const maxBytes = sizes[0]! + sizes[1]! + Math.floor(sizes[2]! / 2);

    const first = await buildBatchPdfZip(batch.id, 0, { maxBytes });
    expect(first).toMatchObject({ total: 3, offset: 0, count: 2, nextOffset: 2 });
    expect(readZip(first.body)).toHaveLength(2);

    const second = await buildBatchPdfZip(batch.id, 2, { maxBytes });
    expect(second).toMatchObject({ total: 3, offset: 2, count: 1, nextOffset: null });

    // Teto menor que qualquer PDF: ainda assim um por parte — o download nunca trava.
    const tiny = await buildBatchPdfZip(batch.id, 0, { maxBytes: 1 });
    expect(tiny).toMatchObject({ count: 1, nextOffset: 1 });
    expect(readZip(tiny.body)).toHaveLength(1);
  });

  it('lote sem fatura gerada: 409', async () => {
    const [contract] = await seedContracts(1);
    const batch = await apiCreateBatch([contract!]);

    const response = await request(
      app,
      'GET',
      `/api/invoice-batches/${batch.id}/pdfs`,
      admin.token,
    );
    expect(response.statusCode).toBe(409);
  });
});

// ---------------------------------------------------------------------------
// Permissões
// ---------------------------------------------------------------------------

describe('permissões', () => {
  const routes: Array<['GET' | 'POST', string]> = [
    ['POST', '/api/invoice-batches/preview'],
    ['POST', '/api/invoice-batches'],
    ['GET', '/api/invoice-batches'],
    ['GET', '/api/invoice-batches/qualquer'],
    ['POST', '/api/invoice-batches/qualquer/process'],
    ['POST', '/api/invoice-batches/qualquer/retry'],
    ['GET', '/api/invoice-batches/qualquer/pdfs'],
  ];

  it('funcionário recebe 403 em todas as rotas de lote', async () => {
    for (const [method, url] of routes) {
      const response = await request(
        app,
        method,
        url,
        employee.token,
        method === 'POST' ? {} : undefined,
      );
      expect(response.statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it('sem token, 401 em todas as rotas de lote', async () => {
    for (const [method, url] of routes) {
      const response = await request(app, method, url, null, method === 'POST' ? {} : undefined);
      expect(response.statusCode, `${method} ${url}`).toBe(401);
    }
  });
});
