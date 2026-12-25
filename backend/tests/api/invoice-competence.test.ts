import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/config/prisma.js';
import { isUniqueViolationOn } from '../../src/services/invoice-numbering.js';
import {
  createInvoiceRecord,
  findInvoiceByContractCompetence,
} from '../../src/services/invoice.service.js';
import {
  apiCreateClient,
  apiCreateContract,
  apiCreateInvoice,
  body,
  createTestApp,
  createUser,
  isoDaysFromToday,
  isoToday,
  pdfText,
  request,
  type TestUser,
} from '../helpers.js';

/**
 * Competência (uma fatura por contrato por mês), cópia do destinatário na
 * emissão, totais da listagem e as permissões configuráveis do funcionário.
 */

let app: FastifyInstance;
let admin: TestUser;
let employee: TestUser;
let clientId: string;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  admin = await createUser(app, { role: 'ADMIN' });
  employee = await createUser(app, { role: 'EMPLOYEE' });
  clientId = (
    await apiCreateClient(app, admin.token, {
      name: 'Comercial Exemplo Ltda',
      street: 'R Exemplo Teste',
      number: '100',
      neighborhood: 'Centro',
      city: 'São Paulo',
      state: 'SP',
      zipCode: '01001000',
    })
  ).id;
});

function setPermissions(issue: boolean, payments: boolean) {
  return request(app, 'PUT', '/api/settings/permissions', admin.token, {
    employeesCanIssueInvoices: issue,
    employeesCanRegisterPayments: payments,
  });
}

let numberSequence = 0;

function newInvoice(token: string, overrides: Record<string, unknown> = {}) {
  numberSequence += 1;
  return request(app, 'POST', '/api/invoices', token, {
    clientId,
    number: `FAT-COMP-${String(numberSequence).padStart(4, '0')}`,
    amount: '1500.00',
    issueDate: isoToday(),
    dueDate: isoDaysFromToday(10),
    ...overrides,
  });
}

function setStatus(invoiceId: string, status: 'CANCELLED' | 'PENDING') {
  return request(app, 'PATCH', `/api/invoices/${invoiceId}/status`, admin.token, { status });
}

function pay(invoiceId: string, amount: string, token = admin.token, path = 'payments') {
  return request(app, 'POST', `/api/invoices/${invoiceId}/${path}`, token, {
    amount,
    paymentDate: isoToday(),
    paymentMethod: 'PIX',
  });
}

// ---------------------------------------------------------------------------
// Permissões do funcionário
// ---------------------------------------------------------------------------

describe('permissão do funcionário para emitir faturas', () => {
  it('desligada: funcionário recebe 403 ao emitir e ao editar; administrador continua', async () => {
    const existing = await apiCreateInvoice(app, admin.token, clientId);
    expect((await setPermissions(false, true)).statusCode).toBe(200);

    const blocked = await newInvoice(employee.token);
    expect(blocked.statusCode).toBe(403);
    expect(body(blocked).error.message).toBe(
      'O administrador restringiu a emissão de faturas a administradores.',
    );

    const edit = await request(app, 'PUT', `/api/invoices/${existing.id}`, employee.token, {
      amount: '1.00',
    });
    expect(edit.statusCode).toBe(403);
    expect(
      (await prisma.invoice.findUniqueOrThrow({ where: { id: existing.id } })).amount.toFixed(2),
    ).toBe('1500.00');

    expect((await newInvoice(admin.token)).statusCode).toBe(201);

    // Ver continua liberado.
    expect((await request(app, 'GET', '/api/invoices', employee.token)).statusCode).toBe(200);
  });

  it('ligada (o padrão): funcionário emite; religar depois de desligar vale na hora', async () => {
    expect((await newInvoice(employee.token)).statusCode).toBe(201);

    await setPermissions(false, true);
    expect((await newInvoice(employee.token)).statusCode).toBe(403);

    await setPermissions(true, true);
    expect((await newInvoice(employee.token)).statusCode).toBe(201);
  });
});

describe('permissão do funcionário para registrar pagamentos', () => {
  it('desligada: 403 nos dois caminhos; administrador registra; a listagem continua aberta', async () => {
    const invoice = await apiCreateInvoice(app, admin.token, clientId, { amount: '500.00' });
    await setPermissions(true, false);

    for (const path of ['payment', 'payments']) {
      const response = await pay(invoice.id, '100.00', employee.token, path);
      expect(response.statusCode).toBe(403);
      expect(body(response).error.message).toBe(
        'O administrador restringiu o registro de pagamentos a administradores.',
      );
    }
    expect(await prisma.payment.count({ where: { invoiceId: invoice.id } })).toBe(0);

    expect((await pay(invoice.id, '100.00')).statusCode).toBe(201);
    expect(
      (await request(app, 'GET', `/api/invoices/${invoice.id}/payments`, employee.token))
        .statusCode,
    ).toBe(200);

    // Desligar o registro de pagamento não afeta a emissão.
    expect((await newInvoice(employee.token)).statusCode).toBe(201);
  });

  it('ligada: funcionário registra', async () => {
    const invoice = await apiCreateInvoice(app, admin.token, clientId, { amount: '500.00' });
    await setPermissions(false, true);

    expect((await pay(invoice.id, '100.00', employee.token, 'payment')).statusCode).toBe(201);
  });

  it('desligada: funcionário não quita nem desquita mudando o valor (403); administrador pode', async () => {
    await setPermissions(true, false);
    const restricted = 'O administrador restringiu o registro de pagamentos a administradores.';

    // Quitar: 500 com 200 pagos — baixar o valor para 200 encerraria a dívida
    // sem pagamento novo, o mesmo efeito de dar baixa.
    const partial = await apiCreateInvoice(app, admin.token, clientId, { amount: '500.00' });
    expect((await pay(partial.id, '200.00')).statusCode).toBe(201);

    const settle = await request(app, 'PUT', `/api/invoices/${partial.id}`, employee.token, {
      amount: '200.00',
    });
    expect(settle.statusCode, settle.body).toBe(403);
    expect(body(settle).error.message).toBe(restricted);

    // Desquitar: paga por inteiro — subir o valor reabriria a cobrança.
    const settled = await apiCreateInvoice(app, admin.token, clientId, { amount: '300.00' });
    expect((await pay(settled.id, '300.00')).statusCode).toBe(201);

    const unsettle = await request(app, 'PUT', `/api/invoices/${settled.id}`, employee.token, {
      amount: '350.00',
    });
    expect(unsettle.statusCode, unsettle.body).toBe(403);
    expect(body(unsettle).error.message).toBe(restricted);

    const storedPartial = await prisma.invoice.findUniqueOrThrow({ where: { id: partial.id } });
    const storedSettled = await prisma.invoice.findUniqueOrThrow({ where: { id: settled.id } });
    expect([storedPartial.status, storedPartial.amount.toFixed(2)]).toEqual(['PENDING', '500.00']);
    expect([storedSettled.status, storedSettled.amount.toFixed(2)]).toEqual(['PAID', '300.00']);
    expect(
      await prisma.invoiceHistory.count({ where: { invoiceId: partial.id, action: 'SETTLED' } }),
    ).toBe(0);

    // Mudar o valor SEM mudar a situação continua sendo emissão: liberado.
    const harmless = await request(app, 'PUT', `/api/invoices/${partial.id}`, employee.token, {
      amount: '450.00',
    });
    expect(harmless.statusCode, harmless.body).toBe(200);
    expect(body(harmless).data).toMatchObject({ amount: '450.00', status: 'PENDING' });

    // O administrador nunca é barrado.
    const adminSettle = await request(app, 'PUT', `/api/invoices/${partial.id}`, admin.token, {
      amount: '200.00',
    });
    expect(adminSettle.statusCode, adminSettle.body).toBe(200);
    expect(body(adminSettle).data.status).toBe('PAID');

    const adminUnsettle = await request(app, 'PUT', `/api/invoices/${settled.id}`, admin.token, {
      amount: '350.00',
    });
    expect(adminUnsettle.statusCode, adminUnsettle.body).toBe(200);
    expect(body(adminUnsettle).data.status).toBe('PENDING');
  });

  it('ligada: funcionário pode quitar baixando o valor ao já pago', async () => {
    await setPermissions(true, true);
    const invoice = await apiCreateInvoice(app, admin.token, clientId, { amount: '500.00' });
    expect((await pay(invoice.id, '200.00')).statusCode).toBe(201);

    const settle = await request(app, 'PUT', `/api/invoices/${invoice.id}`, employee.token, {
      amount: '200.00',
    });

    expect(settle.statusCode, settle.body).toBe(200);
    expect(body(settle).data).toMatchObject({ status: 'PAID', outstanding: '0.00' });
  });
});

// ---------------------------------------------------------------------------
// Competência
// ---------------------------------------------------------------------------

describe('competência e contrato', () => {
  let contract: { id: string; number: string };

  beforeEach(async () => {
    contract = await apiCreateContract(app, admin.token, clientId, {
      serviceType: 'Contabilidade mensal',
    });
  });

  const duplicateMessage = (invoiceNumber: string, competenceBr: string) =>
    `Já existe a fatura "${invoiceNumber}" para o contrato "${contract.number}" na competência ` +
    `${competenceBr}. Cancele-a antes de emitir outra.`;

  it('grava a competência e devolve os campos novos no DTO', async () => {
    const response = await newInvoice(admin.token, {
      contractId: contract.id,
      competence: '2026-12',
    });

    expect(response.statusCode).toBe(201);
    expect(body(response).data).toMatchObject({
      competence: '2026-12',
      batch: null,
      contractSnapshot: { number: contract.number, serviceType: 'Contabilidade mensal' },
      clientSnapshot: { name: 'Comercial Exemplo Ltda', city: 'São Paulo' },
    });

    const stored = await prisma.invoice.findUniqueOrThrow({
      where: { id: body(response).data.id },
    });
    expect(stored.contractCompetenceKey).toBe(`${contract.id}:2026-12`);
  });

  it('segunda fatura do mesmo contrato na mesma competência: 409 dizendo qual ocupa', async () => {
    const first = body(
      await newInvoice(admin.token, { contractId: contract.id, competence: '2026-12' }),
    ).data;

    const second = await newInvoice(admin.token, {
      contractId: contract.id,
      competence: '2026-12',
    });

    expect(second.statusCode).toBe(409);
    expect(body(second).error.message).toBe(duplicateMessage(first.number, '12/2026'));
    expect(await prisma.invoice.count({ where: { contractId: contract.id } })).toBe(1);
  });

  it('duas emissões simultâneas do mesmo contrato e mês: uma passa, a outra recebe 409', async () => {
    // Duplo clique / duas abas: as duas passam pela pré-checagem antes de
    // qualquer uma gravar, e quem decide é o índice único.
    const responses = await Promise.all([
      newInvoice(admin.token, { contractId: contract.id, competence: '2026-11' }),
      newInvoice(admin.token, { contractId: contract.id, competence: '2026-11' }),
    ]);

    expect(responses.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    const created = responses.find((response) => response.statusCode === 201);
    const refused = responses.find((response) => response.statusCode === 409);
    expect(body(refused!).error.message).toBe(
      duplicateMessage(body(created!).data.number, '11/2026'),
    );
    expect(await prisma.invoice.count({ where: { contractId: contract.id } })).toBe(1);
  });

  it('createInvoiceRecord (usada pelo lote): histórico com o lote e P2002 entregue a quem chama', async () => {
    const input = {
      clientId,
      contractId: contract.id,
      number: 'FAT-LOTE-0001',
      description: 'Mensalidade',
      notes: null,
      amount: '1500.1',
      issueDate: isoToday(),
      dueDate: isoDaysFromToday(10),
      competence: '2026-10',
      batchNumber: 'LOTE-2026-0001',
    };

    const created = await prisma.$transaction((tx) => createInvoiceRecord(tx, input, admin.id));
    const stored = await prisma.invoice.findUniqueOrThrow({
      where: { id: created.id },
      include: { history: true },
    });

    expect(created.number).toBe('FAT-LOTE-0001');
    expect(stored.amount.toFixed(2)).toBe('1500.10');
    expect(stored.status).toBe('PENDING');
    expect(stored.contractCompetenceKey).toBe(`${contract.id}:2026-10`);
    expect(stored.history).toEqual([
      expect.objectContaining({ action: 'CREATED', field: 'batch', newValue: 'LOTE-2026-0001' }),
    ]);

    expect(await findInvoiceByContractCompetence(prisma, contract.id, '2026-10')).toEqual({
      id: created.id,
      number: 'FAT-LOTE-0001',
    });
    expect(await findInvoiceByContractCompetence(prisma, contract.id, '2026-09')).toBeNull();

    // Não captura a violação: o lote decide o que fazer com ela.
    const duplicate = prisma.$transaction((tx) =>
      createInvoiceRecord(tx, { ...input, number: 'FAT-LOTE-0002' }, admin.id),
    );
    await expect(duplicate).rejects.toSatisfy((error: unknown) =>
      isUniqueViolationOn(error, 'contractCompetenceKey'),
    );

    // Cliente inexistente: 404 da aplicação, não erro cru do banco.
    await expect(
      prisma.$transaction((tx) =>
        createInvoiceRecord(tx, { ...input, clientId: 'nao-existe', number: 'X-1' }, admin.id),
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('outra competência, outro contrato ou fatura sem contrato: liberados', async () => {
    const other = await apiCreateContract(app, admin.token, clientId);

    expect(
      (await newInvoice(admin.token, { contractId: contract.id, competence: '2026-12' }))
        .statusCode,
    ).toBe(201);
    expect(
      (await newInvoice(admin.token, { contractId: contract.id, competence: '2027-01' }))
        .statusCode,
    ).toBe(201);
    expect(
      (await newInvoice(admin.token, { contractId: other.id, competence: '2026-12' })).statusCode,
    ).toBe(201);
    // Avulsa: competência só informativa, sem trava.
    expect((await newInvoice(admin.token, { competence: '2026-12' })).statusCode).toBe(201);
    expect((await newInvoice(admin.token, { competence: '2026-12' })).statusCode).toBe(201);
    // Com contrato e sem competência: também não trava.
    expect((await newInvoice(admin.token, { contractId: contract.id })).statusCode).toBe(201);
    expect((await newInvoice(admin.token, { contractId: contract.id })).statusCode).toBe(201);
  });

  it('cancelar libera a competência; reabrir com ela ocupada é recusado (409)', async () => {
    const first = body(
      await newInvoice(admin.token, { contractId: contract.id, competence: '2026-12' }),
    ).data;

    expect((await setStatus(first.id, 'CANCELLED')).statusCode).toBe(200);
    expect(
      (await prisma.invoice.findUniqueOrThrow({ where: { id: first.id } })).contractCompetenceKey,
    ).toBeNull();

    const replacement = await newInvoice(admin.token, {
      contractId: contract.id,
      competence: '2026-12',
    });
    expect(replacement.statusCode).toBe(201);
    const replacementNumber = body(replacement).data.number;

    const reopen = await setStatus(first.id, 'PENDING');
    expect(reopen.statusCode).toBe(409);
    expect(body(reopen).error.message).toBe(
      `Não é possível reabrir: o contrato "${contract.number}" já tem a fatura ` +
        `"${replacementNumber}" ativa na competência 12/2026. Cancele-a antes de reabrir esta.`,
    );
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: first.id } })).status).toBe(
      'CANCELLED',
    );

    // Cancelada a substituta, a original volta e ocupa a vaga de novo.
    await setStatus(body(replacement).data.id, 'CANCELLED');
    expect((await setStatus(first.id, 'PENDING')).statusCode).toBe(200);
    expect(
      (await prisma.invoice.findUniqueOrThrow({ where: { id: first.id } })).contractCompetenceKey,
    ).toBe(`${contract.id}:2026-12`);

    const third = await newInvoice(admin.token, { contractId: contract.id, competence: '2026-12' });
    expect(third.statusCode).toBe(409);
    expect(body(third).error.message).toBe(duplicateMessage(first.number, '12/2026'));
  });

  it('editar para uma competência ocupada: 409; para uma livre: grava e fica no histórico', async () => {
    const december = body(
      await newInvoice(admin.token, { contractId: contract.id, competence: '2026-12' }),
    ).data;
    const january = body(
      await newInvoice(admin.token, { contractId: contract.id, competence: '2027-01' }),
    ).data;

    const conflict = await request(app, 'PUT', `/api/invoices/${january.id}`, admin.token, {
      competence: '2026-12',
    });
    expect(conflict.statusCode).toBe(409);
    expect(body(conflict).error.message).toBe(duplicateMessage(december.number, '12/2026'));

    const moved = await request(app, 'PUT', `/api/invoices/${january.id}`, admin.token, {
      competence: '2027-02',
    });
    expect(moved.statusCode).toBe(200);
    expect(body(moved).data.competence).toBe('2027-02');
    expect(
      (await prisma.invoice.findUniqueOrThrow({ where: { id: january.id } })).contractCompetenceKey,
    ).toBe(`${contract.id}:2027-02`);

    const history = body(
      await request(app, 'GET', `/api/invoices/${january.id}/history`, admin.token),
    ).data.items;
    expect(history).toContainEqual(
      expect.objectContaining({
        field: 'competence',
        fieldLabel: 'Competência',
        oldValue: '2027-01',
        newValue: '2027-02',
      }),
    );

    // Janeiro ficou livre: uma nova fatura de janeiro passa.
    expect(
      (await newInvoice(admin.token, { contractId: contract.id, competence: '2027-01' }))
        .statusCode,
    ).toBe(201);
  });

  it('trocar o contrato para um que já tem a competência: 409', async () => {
    const other = await apiCreateContract(app, admin.token, clientId);
    const occupant = body(
      await newInvoice(admin.token, { contractId: other.id, competence: '2026-12' }),
    ).data;
    const invoice = body(
      await newInvoice(admin.token, { contractId: contract.id, competence: '2026-12' }),
    ).data;

    const response = await request(app, 'PUT', `/api/invoices/${invoice.id}`, admin.token, {
      contractId: other.id,
    });

    expect(response.statusCode).toBe(409);
    expect(body(response).error.message).toBe(
      `Já existe a fatura "${occupant.number}" para o contrato "${other.number}" na competência ` +
        '12/2026. Cancele-a antes de emitir outra.',
    );
  });

  it('competência inválida é recusada (422); vazia vira "sem competência"', async () => {
    const invalid = await newInvoice(admin.token, { competence: '2026-13' });
    expect(invalid.statusCode).toBe(422);
    expect(body(invalid).error.issues[0].field).toBe('competence');

    const empty = await newInvoice(admin.token, { competence: '' });
    expect(empty.statusCode).toBe(201);
    expect(body(empty).data.competence).toBeNull();
  });

  it('filtro de competência na listagem', async () => {
    await newInvoice(admin.token, { contractId: contract.id, competence: '2026-12' });
    await newInvoice(admin.token, { competence: '2026-12' });
    await newInvoice(admin.token, { contractId: contract.id, competence: '2027-01' });
    await newInvoice(admin.token);

    const december = body(
      await request(app, 'GET', '/api/invoices?competence=2026-12', employee.token),
    ).data;
    expect(december.total).toBe(2);
    expect(
      december.items.every((item: { competence: string }) => item.competence === '2026-12'),
    ).toBe(true);

    const invalid = await request(app, 'GET', '/api/invoices?competence=12-2026', admin.token);
    expect(invalid.statusCode).toBe(422);
  });
});

// ---------------------------------------------------------------------------
// Cópia do destinatário
// ---------------------------------------------------------------------------

describe('cópia do destinatário na emissão', () => {
  it('editar o cliente depois de emitir não muda a ficha nem o PDF da fatura', async () => {
    const invoice = await apiCreateInvoice(app, admin.token, clientId);

    const edit = await request(app, 'PUT', `/api/clients/${clientId}`, admin.token, {
      name: 'Nova Razão Social Ltda',
      street: 'Avenida Nova',
      number: '999',
      neighborhood: 'Bairro Novo',
    });
    expect(edit.statusCode).toBe(200);

    const detail = body(await request(app, 'GET', `/api/invoices/${invoice.id}`, admin.token)).data;
    // `client` é o cadastro de hoje (navegação); a cópia é o documento.
    expect(detail.client.name).toBe('Nova Razão Social Ltda');
    expect(detail.clientSnapshot).toMatchObject({
      name: 'Comercial Exemplo Ltda',
      street: 'R Exemplo Teste',
      number: '100',
      neighborhood: 'Centro',
      city: 'São Paulo',
      state: 'SP',
      zipCode: '01001000',
    });
    expect(detail.clientSnapshot.backfilled).toBeUndefined();

    const pdf = await request(app, 'GET', `/api/invoices/${invoice.id}/pdf`, admin.token);
    const text = await pdfText(pdf.rawPayload);
    expect(text).toContain('COMERCIAL EXEMPLO LTDA');
    expect(text).toContain('R EXEMPLO TESTE N. 100');
    expect(text).toContain('CENTRO');
    expect(text).not.toContain('NOVA RAZÃO SOCIAL');
    expect(text).not.toContain('AVENIDA NOVA');
  });

  it('trocar o cliente da própria fatura tira uma cópia nova, do novo cliente', async () => {
    const invoice = await apiCreateInvoice(app, admin.token, clientId);
    const other = await apiCreateClient(app, admin.token, {
      name: 'Outro Cliente SA',
      city: 'Campinas',
    });

    const response = await request(app, 'PUT', `/api/invoices/${invoice.id}`, admin.token, {
      clientId: other.id,
    });

    expect(response.statusCode).toBe(200);
    expect(body(response).data.clientSnapshot).toMatchObject({
      name: 'Outro Cliente SA',
      city: 'Campinas',
    });
  });

  it('serviço padrão do PDF vem da cópia do contrato; tirar o contrato zera a cópia', async () => {
    const contract = await apiCreateContract(app, admin.token, clientId, {
      serviceType: 'Assessoria fiscal',
    });
    const invoice = await apiCreateInvoice(app, admin.token, clientId, {
      contractId: contract.id,
      description: null,
    });

    await request(app, 'PUT', `/api/contracts/${contract.id}`, admin.token, {
      serviceType: 'Serviço renomeado depois',
    });

    const pdf = await request(app, 'GET', `/api/invoices/${invoice.id}/pdf`, admin.token);
    const text = await pdfText(pdf.rawPayload);
    expect(text).toContain('Assessoria fiscal');
    expect(text).not.toContain('Serviço renomeado depois');

    const detached = await request(app, 'PUT', `/api/invoices/${invoice.id}`, admin.token, {
      contractId: null,
    });
    expect(detached.statusCode).toBe(200);
    expect(body(detached).data.contractSnapshot).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Totais
// ---------------------------------------------------------------------------

describe('GET /api/invoices/summary', () => {
  /**
   * Quatro faturas com valores escolhidos para que cada total saia diferente
   * e conferível à mão:
   *
   *   A  pendente, em dia ...... 1.000,00, sem pagamento        competência 2026-12
   *   B  vencida ............... 500,00, pago 200,00 (saldo 300) competência 2026-12
   *   C  paga .................. 300,00, pago 300,00            competência 2027-01
   *   D  cancelada ............. 700,00                         competência 2026-12
   */
  async function seedSummary() {
    const a = await apiCreateInvoice(app, admin.token, clientId, {
      amount: '1000.00',
      competence: '2026-12',
    });
    const b = await apiCreateInvoice(app, admin.token, clientId, {
      amount: '500.00',
      issueDate: isoDaysFromToday(-40),
      dueDate: isoDaysFromToday(-10),
      competence: '2026-12',
    });
    await pay(b.id, '200.00');
    const c = await apiCreateInvoice(app, admin.token, clientId, {
      amount: '300.00',
      competence: '2027-01',
    });
    await pay(c.id, '300.00');
    const d = await apiCreateInvoice(app, admin.token, clientId, {
      amount: '700.00',
      competence: '2026-12',
    });
    await setStatus(d.id, 'CANCELLED');

    return { a, b, c, d };
  }

  it('soma o recorte inteiro, com os valores conferidos à mão', async () => {
    await seedSummary();

    const response = await request(app, 'GET', '/api/invoices/summary', employee.token);

    expect(response.statusCode).toBe(200);
    expect(body(response).data).toEqual({
      counts: { total: 4, pending: 1, overdue: 1, paid: 1, cancelled: 1 },
      amounts: {
        // A (1.000) + saldo de B (300)
        toReceive: '1300.00',
        // só o saldo de B
        overdue: '300.00',
        // 200 de B + 300 de C
        received: '500.00',
        // A + B + C, sem a cancelada
        invoiced: '1800.00',
      },
      referenceDate: isoToday(),
    });
  });

  it('respeita os mesmos filtros da listagem (competência e situação)', async () => {
    await seedSummary();

    const december = body(
      await request(app, 'GET', '/api/invoices/summary?competence=2026-12', admin.token),
    ).data;
    expect(december.counts).toEqual({ total: 3, pending: 1, overdue: 1, paid: 0, cancelled: 1 });
    expect(december.amounts).toEqual({
      toReceive: '1300.00',
      overdue: '300.00',
      received: '200.00',
      invoiced: '1500.00',
    });

    const overdue = body(
      await request(app, 'GET', '/api/invoices/summary?status=OVERDUE', admin.token),
    ).data;
    expect(overdue.counts).toEqual({ total: 1, pending: 0, overdue: 1, paid: 0, cancelled: 0 });
    expect(overdue.amounts.toReceive).toBe('300.00');

    // A listagem com o mesmo filtro mostra as mesmas faturas que o total soma.
    const list = body(
      await request(app, 'GET', '/api/invoices?competence=2026-12&pageSize=100', admin.token),
    ).data;
    expect(list.total).toBe(december.counts.total);
  });

  it('pagamentos parciais, cancelada e vencidas: saldo exato por fatura, conferido à mão', async () => {
    /**
     *   A  pendente, em dia ..... 1.000,00, sem pagamento ........... saldo 1.000,00
     *   E  pendente, em dia ..... 800,00, pago 250,10 ............... saldo   549,90
     *   F  vencida .............. 1.200,00, pago 100,00 + 99,99 ..... saldo 1.000,01
     *   G  vencida .............. 333,33, sem pagamento ............. saldo   333,33
     *   C  paga ................. 300,00, pago 300,00
     *   D  cancelada ............ 700,00
     *   L  pendente, 100,00 com 150,00 pagos — dado legado incoerente,
     *      gravado direto no banco. Saldo ZERO: o excesso de L não pode
     *      abater o saldo das outras (por isso a soma é por fatura).
     */
    await apiCreateInvoice(app, admin.token, clientId, { amount: '1000.00' });

    const e = await apiCreateInvoice(app, admin.token, clientId, { amount: '800.00' });
    expect((await pay(e.id, '250.10')).statusCode).toBe(201);

    const f = await apiCreateInvoice(app, admin.token, clientId, {
      amount: '1200.00',
      issueDate: isoDaysFromToday(-40),
      dueDate: isoDaysFromToday(-10),
    });
    expect((await pay(f.id, '100.00')).statusCode).toBe(201);
    expect((await pay(f.id, '99.99')).statusCode).toBe(201);

    await apiCreateInvoice(app, admin.token, clientId, {
      amount: '333.33',
      issueDate: isoDaysFromToday(-20),
      dueDate: isoDaysFromToday(-5),
    });

    const c = await apiCreateInvoice(app, admin.token, clientId, { amount: '300.00' });
    expect((await pay(c.id, '300.00')).statusCode).toBe(201);

    const d = await apiCreateInvoice(app, admin.token, clientId, { amount: '700.00' });
    expect((await setStatus(d.id, 'CANCELLED')).statusCode).toBe(200);

    const l = await apiCreateInvoice(app, admin.token, clientId, { amount: '100.00' });
    await prisma.payment.create({
      data: {
        invoiceId: l.id,
        amount: '150.00',
        paymentDate: new Date(`${isoToday()}T00:00:00.000Z`),
        paymentMethod: 'CASH',
        registeredBy: admin.id,
      },
    });

    const all = body(await request(app, 'GET', '/api/invoices/summary', employee.token)).data;
    expect(all).toEqual({
      counts: { total: 7, pending: 3, overdue: 2, paid: 1, cancelled: 1 },
      amounts: {
        // A 1.000,00 + E 549,90 + L 0,00 + F 1.000,01 + G 333,33
        toReceive: '2883.24',
        // F 1.000,01 + G 333,33
        overdue: '1333.34',
        // E 250,10 + F 199,99 + C 300,00 + L 150,00
        received: '900.09',
        // A + E + L + F + G + C (sem a cancelada)
        invoiced: '3733.33',
      },
      referenceDate: isoToday(),
    });

    const overdue = body(
      await request(app, 'GET', '/api/invoices/summary?status=OVERDUE', admin.token),
    ).data;
    expect(overdue).toEqual({
      counts: { total: 2, pending: 0, overdue: 2, paid: 0, cancelled: 0 },
      amounts: {
        toReceive: '1333.34',
        overdue: '1333.34',
        received: '199.99',
        invoiced: '1533.33',
      },
      referenceDate: isoToday(),
    });

    const pending = body(
      await request(app, 'GET', '/api/invoices/summary?status=PENDING', admin.token),
    ).data;
    expect(pending.counts).toEqual({ total: 3, pending: 3, overdue: 0, paid: 0, cancelled: 0 });
    // A 1.000,00 + E 549,90 + L 0,00 — e o recebido de E e L
    expect(pending.amounts).toEqual({
      toReceive: '1549.90',
      overdue: '0.00',
      received: '400.10',
      invoiced: '1900.00',
    });
  });

  it('sem faturas: tudo zero; filtro inválido: 422; sem login: 401', async () => {
    const empty = body(await request(app, 'GET', '/api/invoices/summary', admin.token)).data;
    expect(empty.counts.total).toBe(0);
    expect(empty.amounts).toEqual({
      toReceive: '0.00',
      overdue: '0.00',
      received: '0.00',
      invoiced: '0.00',
    });

    expect(
      (await request(app, 'GET', '/api/invoices/summary?competence=2026-13', admin.token))
        .statusCode,
    ).toBe(422);
    expect((await request(app, 'GET', '/api/invoices/summary', null)).statusCode).toBe(401);
  });
});
