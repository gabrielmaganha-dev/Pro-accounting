import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/config/prisma.js';
import {
  allocateBatchNumber,
  allocateInvoiceNumber,
  suggestInvoiceNumber,
} from '../../src/services/invoice-numbering.js';
import {
  apiCreateClient,
  apiCreateInvoice,
  body,
  createTestApp,
  createUser,
  isoToday,
  request,
  type TestUser,
} from '../helpers.js';

/**
 * Numeração `FAT-<ano>-<sequência>` e `LOTE-<ano>-<sequência>`.
 *
 * O próximo número sai do MAIOR já usado, comparado como número (não como
 * texto). Um número digitado à mão com sequência longa não pode ficar fora
 * dessa conta: se ficasse, o "próximo" calculado seria um número já ocupado —
 * o lote colidiria em toda tentativa e a tela de nova fatura sugeriria um
 * número em uso.
 */

let app: FastifyInstance;
let admin: TestUser;
let clientId: string;

const year = isoToday().slice(0, 4);

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  admin = await createUser(app, { role: 'ADMIN' });
  clientId = (await apiCreateClient(app, admin.token, { name: 'Cliente da Numeração' })).id;
});

function invoiceWithNumber(number: string) {
  return apiCreateInvoice(app, admin.token, clientId, { number });
}

function createBatch(number: string) {
  return prisma.invoiceBatch.create({
    data: {
      number,
      idempotencyKey: `chave-${number}`,
      competence: `${year}-12`,
      issueDate: new Date(`${isoToday()}T00:00:00.000Z`),
      totalItems: 0,
      totalAmount: '0.00',
      createdById: admin.id,
      createdByName: admin.name,
    },
  });
}

const allocateInvoice = () => prisma.$transaction((tx) => allocateInvoiceNumber(tx, isoToday()));
const allocateBatch = () => prisma.$transaction((tx) => allocateBatchNumber(tx, isoToday()));

describe('sequência com 10 ou mais dígitos', () => {
  it('fatura: sugestão e reserva passam do maior número (FAT-…-1000000000)', async () => {
    await invoiceWithNumber(`FAT-${year}-999999999`);
    await invoiceWithNumber(`FAT-${year}-1000000000`);

    const suggestion = await request(app, 'GET', '/api/invoices/next-number', admin.token);
    expect(body(suggestion).data.number).toBe(`FAT-${year}-1000000001`);
    expect(await allocateInvoice()).toBe(`FAT-${year}-1000000001`);

    // A sugestão está livre de verdade: emitir com ela passa.
    const created = await request(app, 'POST', '/api/invoices', admin.token, {
      clientId,
      number: body(suggestion).data.number,
      amount: '10.00',
      issueDate: isoToday(),
      dueDate: isoToday(),
    });
    expect(created.statusCode, created.body).toBe(201);
  });

  it('lote: a reserva passa do maior número (LOTE-…-1000000000)', async () => {
    await createBatch(`LOTE-${year}-999999999`);
    await createBatch(`LOTE-${year}-1000000000`);

    expect(await allocateBatch()).toBe(`LOTE-${year}-1000000001`);
  });
});

describe('formato e casos-limite', () => {
  it('mantém o preenchimento com zeros: 5 dígitos na fatura, 4 no lote', async () => {
    expect(await suggestInvoiceNumber()).toBe(`FAT-${year}-00001`);
    expect(await allocateBatch()).toBe(`LOTE-${year}-0001`);

    await invoiceWithNumber(`FAT-${year}-00041`);
    expect(await suggestInvoiceNumber()).toBe(`FAT-${year}-00042`);
    expect(await allocateInvoice()).toBe(`FAT-${year}-00042`);
  });

  it('número calculado já ocupado: avança até achar um livre', async () => {
    // Até 15 dígitos a sequência entra no máximo. O "próximo" depois de 15
    // noves tem 16 dígitos — e esse número já foi digitado à mão.
    await invoiceWithNumber(`FAT-${year}-999999999999999`);
    await invoiceWithNumber(`FAT-${year}-1000000000000000`);
    await createBatch(`LOTE-${year}-999999999999999`);
    await createBatch(`LOTE-${year}-1000000000000000`);

    expect(await suggestInvoiceNumber()).toBe(`FAT-${year}-1000000000000001`);
    expect(await allocateInvoice()).toBe(`FAT-${year}-1000000000000001`);
    expect(await allocateBatch()).toBe(`LOTE-${year}-1000000000000001`);
  });

  it('sequência absurda, maior do que um BIGINT, não derruba a numeração', async () => {
    // 21 dígitos: cabe nos 30 caracteres do número, não cabe em BIGINT.
    await invoiceWithNumber(`FAT-${year}-${'9'.repeat(21)}`);
    await invoiceWithNumber(`FAT-${year}-00007`);

    const suggestion = await request(app, 'GET', '/api/invoices/next-number', admin.token);
    expect(suggestion.statusCode, suggestion.body).toBe(200);
    expect(body(suggestion).data.number).toBe(`FAT-${year}-00008`);
    expect(await allocateInvoice()).toBe(`FAT-${year}-00008`);
  });
});
