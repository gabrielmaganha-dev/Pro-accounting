import type { FastifyInstance } from 'fastify';
import { hasError, isStaticPix, parsePix } from 'pix-utils';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/config/prisma.js';
import { invoiceTxid } from '../../src/services/pix.service.js';
import {
  apiCreateClient,
  apiCreateInvoice,
  body,
  createTestApp,
  createUser,
  isoDaysFromToday,
  isoToday,
  pdfText,
  readQrCode,
  request,
  type TestUser,
} from '../helpers.js';

/**
 * Pix estático: configuração (só administrador), o código de cada fatura e o
 * bloco no PDF. O valor do QR Code é conferido lendo o código de volta — o
 * texto pelo `parsePix` e a imagem pelo `jsqr` —, nunca comparando com o que
 * o próprio serviço diz ter gerado.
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
  clientId = (await apiCreateClient(app, admin.token, { name: 'Comercial Exemplo Ltda' })).id;
});

const VALID_PIX = {
  enabled: true,
  keyType: 'CNPJ',
  key: '11.222.333/0001-81',
  merchantName: 'Contábil São João Ltda',
  merchantCity: 'São Paulo',
};

function savePix(token: string | null, payload: Record<string, unknown> = VALID_PIX) {
  return request(app, 'PUT', '/api/settings/pix', token, payload);
}

async function configurePix(overrides: Record<string, unknown> = {}) {
  const response = await savePix(admin.token, { ...VALID_PIX, ...overrides });
  if (response.statusCode !== 200) {
    throw new Error(`Falha ao configurar o Pix: ${response.statusCode} ${response.body}`);
  }
}

function getPix(invoiceId: string, token = employee.token) {
  return request(app, 'GET', `/api/invoices/${invoiceId}/pix`, token);
}

function amountCentsOf(brCode: string): number {
  const pix = parsePix(brCode);
  if (hasError(pix) || !isStaticPix(pix)) throw new Error(`BR Code inválido: ${brCode}`);
  return Math.round((pix.transactionAmount ?? 0) * 100);
}

function readQrDataUrl(dataUrl: string): string | null {
  return readQrCode(Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64'));
}

function pay(invoiceId: string, amount: string) {
  return request(app, 'POST', `/api/invoices/${invoiceId}/payments`, admin.token, {
    amount,
    paymentDate: isoToday(),
    paymentMethod: 'PIX',
  });
}

describe('PUT /api/settings/pix', () => {
  it('administrador configura: o banco guarda a forma normalizada, que é o que vai no QR', async () => {
    const response = await savePix(admin.token);

    expect(response.statusCode).toBe(200);
    expect(body(response).data).toMatchObject({
      pixEnabled: true,
      pixKeyType: 'CNPJ',
      pixKey: '11222333000181',
      pixMerchantName: 'CONTABIL SAO JOAO LTDA',
      pixMerchantCity: 'SAO PAULO',
    });

    // GET /settings é lido por qualquer usuário: a tela do funcionário precisa
    // saber se há Pix e o que ele pode fazer.
    const settings = body(await request(app, 'GET', '/api/settings', employee.token)).data.settings;
    expect(settings).toMatchObject({
      pixEnabled: true,
      pixKeyType: 'CNPJ',
      pixKey: '11222333000181',
      pixMerchantName: 'CONTABIL SAO JOAO LTDA',
      pixMerchantCity: 'SAO PAULO',
      employeesCanIssueInvoices: true,
      employeesCanRegisterPayments: true,
    });
  });

  it('registra na auditoria o tipo da chave, sem a chave inteira', async () => {
    await savePix(admin.token);

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'SETTINGS_UPDATED', entity: 'SETTINGS', entityLabel: 'Pix' },
    });
    expect(audit.userId).toBe(admin.id);
    expect(audit.metadata).toEqual({ secao: 'pix', habilitado: true, tipoChave: 'CNPJ' });
    expect(JSON.stringify(audit.metadata)).not.toContain('11222333000181');
  });

  it('telefone digitado com máscara é gravado como +55DDDNÚMERO', async () => {
    const response = await savePix(admin.token, {
      ...VALID_PIX,
      keyType: 'PHONE',
      key: '(11) 99999-8888',
    });

    expect(response.statusCode).toBe(200);
    expect(body(response).data.pixKey).toBe('+5511999998888');
  });

  it('telefone fixo é recusado (422 no campo da chave): o Pix só aceita celular', async () => {
    const response = await savePix(admin.token, {
      ...VALID_PIX,
      keyType: 'PHONE',
      key: '(21) 3333-4444',
    });

    expect(response.statusCode).toBe(422);
    expect(body(response).error.issues).toContainEqual({
      field: 'key',
      message: 'Chave Pix de telefone precisa ser um celular com DDD (11 dígitos).',
    });
    const settings = body(await request(app, 'GET', '/api/settings', admin.token)).data.settings;
    expect(settings.pixKey).toBeNull();
  });

  it('funcionário: 403; sem login: 401 — e nada muda', async () => {
    expect((await savePix(employee.token)).statusCode).toBe(403);
    expect((await savePix(null)).statusCode).toBe(401);

    const settings = body(await request(app, 'GET', '/api/settings', admin.token)).data.settings;
    expect(settings.pixEnabled).toBe(false);
    expect(settings.pixKey).toBeNull();
  });

  it('ligar sem os dados: 422 com a mensagem em cada campo que falta', async () => {
    const response = await savePix(admin.token, {
      enabled: true,
      keyType: null,
      key: '',
      merchantName: null,
      merchantCity: '',
    });

    expect(response.statusCode).toBe(422);
    const fields = body(response).error.issues.map((issue: { field: string }) => issue.field);
    expect(fields).toEqual(
      expect.arrayContaining(['keyType', 'key', 'merchantName', 'merchantCity']),
    );
  });

  it('chave inválida para o tipo e nome longo demais: 422 no campo certo', async () => {
    const cpf = await savePix(admin.token, { ...VALID_PIX, keyType: 'CPF', key: '123.456.789-00' });
    expect(cpf.statusCode).toBe(422);
    expect(body(cpf).error.issues).toContainEqual({
      field: 'key',
      message: 'CPF inválido. Confira os 11 números da chave.',
    });

    const evp = await savePix(admin.token, { ...VALID_PIX, keyType: 'EVP', key: 'nao-e-uuid' });
    expect(evp.statusCode).toBe(422);

    const name = await savePix(admin.token, {
      ...VALID_PIX,
      merchantName: 'Escritório Contábil São João da Barra',
    });
    expect(name.statusCode).toBe(422);
    expect(body(name).error.issues[0].field).toBe('merchantName');
  });

  it('desligado aceita rascunho pela metade', async () => {
    const response = await savePix(admin.token, {
      enabled: false,
      keyType: 'EMAIL',
      key: 'Financeiro@Escritorio.com.br',
      merchantName: null,
      merchantCity: null,
    });

    expect(response.statusCode).toBe(200);
    expect(body(response).data).toMatchObject({
      pixEnabled: false,
      pixKeyType: 'EMAIL',
      pixKey: 'financeiro@escritorio.com.br',
      pixMerchantName: null,
    });
  });
});

describe('PUT /api/settings/permissions', () => {
  it('administrador altera; a auditoria registra a seção e os valores', async () => {
    const response = await request(app, 'PUT', '/api/settings/permissions', admin.token, {
      employeesCanIssueInvoices: false,
      employeesCanRegisterPayments: true,
    });

    expect(response.statusCode).toBe(200);
    expect(body(response).data).toMatchObject({
      employeesCanIssueInvoices: false,
      employeesCanRegisterPayments: true,
    });

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'SETTINGS_UPDATED', entityLabel: 'Permissões' },
    });
    expect(audit.metadata).toMatchObject({
      secao: 'permissoes',
      funcionarioEmiteFaturas: false,
      funcionarioRegistraPagamentos: true,
    });
  });

  it('funcionário não pode ampliar as próprias permissões (403)', async () => {
    const response = await request(app, 'PUT', '/api/settings/permissions', employee.token, {
      employeesCanIssueInvoices: true,
      employeesCanRegisterPayments: true,
    });

    expect(response.statusCode).toBe(403);
  });

  it('valor que não é booleano é recusado (422), inclusive o texto "false"', async () => {
    const response = await request(app, 'PUT', '/api/settings/permissions', admin.token, {
      employeesCanIssueInvoices: 'false',
    });

    expect(response.statusCode).toBe(422);
    const fields = body(response).error.issues.map((issue: { field: string }) => issue.field);
    expect(fields).toEqual(['employeesCanIssueInvoices', 'employeesCanRegisterPayments']);
  });
});

describe('GET /api/invoices/:id/pix', () => {
  it('Pix não configurado: indisponível, com a mensagem pronta para a tela', async () => {
    const invoice = await apiCreateInvoice(app, admin.token, clientId);

    const response = await getPix(invoice.id);

    expect(response.statusCode).toBe(200);
    expect(body(response).data).toEqual({
      available: false,
      mode: 'STATIC',
      reason: 'NOT_CONFIGURED',
      message:
        'O recebimento por Pix ainda não foi configurado. Um administrador pode cadastrar a ' +
        'chave em Configurações → Pix.',
    });
  });

  it('Pix desligado nas configurações: DISABLED', async () => {
    await configurePix();
    await configurePix({ enabled: false });
    const invoice = await apiCreateInvoice(app, admin.token, clientId);

    expect(body(await getPix(invoice.id)).data).toMatchObject({
      available: false,
      reason: 'DISABLED',
      message: 'O Pix está desativado nas configurações.',
    });
  });

  it('em aberto: o funcionário recebe BR Code e QR Code com o valor exato da fatura', async () => {
    await configurePix();
    const dueDate = isoDaysFromToday(15);
    const invoice = await apiCreateInvoice(app, admin.token, clientId, {
      number: 'FAT-2026-00042',
      amount: '1500.00',
      dueDate,
    });

    const response = await getPix(invoice.id);

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');

    const pix = body(response).data;
    expect(pix).toMatchObject({
      available: true,
      mode: 'STATIC',
      confirmation: 'MANUAL',
      amount: '1500.00',
      invoiceAmount: '1500.00',
      partial: false,
      merchantName: 'CONTABIL SAO JOAO LTDA',
      merchantCity: 'SAO PAULO',
      keyType: 'CNPJ',
      key: '11222333000181',
      txid: invoiceTxid('FAT-2026-00042'),
      invoiceNumber: 'FAT-2026-00042',
      dueDate,
    });

    // Lido de volta: o texto pelo parsePix e a imagem por outro decodificador.
    expect(amountCentsOf(pix.brCode)).toBe(150_000);
    expect(pix.qrCodeDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(readQrDataUrl(pix.qrCodeDataUrl)).toBe(pix.brCode);
  });

  it('pagamento parcial: o QR Code cobra só o saldo em aberto', async () => {
    await configurePix();
    const invoice = await apiCreateInvoice(app, admin.token, clientId, { amount: '1500.00' });
    expect((await pay(invoice.id, '600.10')).statusCode).toBe(201);

    const pix = body(await getPix(invoice.id)).data;

    expect(pix).toMatchObject({
      available: true,
      amount: '899.90',
      invoiceAmount: '1500.00',
      partial: true,
    });
    expect(amountCentsOf(pix.brCode)).toBe(89_990);
  });

  it('paga e cancelada: indisponível, mesmo com o Pix ligado', async () => {
    await configurePix();

    const paid = await apiCreateInvoice(app, admin.token, clientId, { amount: '300.00' });
    await pay(paid.id, '300.00');

    const cancelled = await apiCreateInvoice(app, admin.token, clientId);
    await request(app, 'PATCH', `/api/invoices/${cancelled.id}/status`, admin.token, {
      status: 'CANCELLED',
    });

    expect(body(await getPix(paid.id)).data).toMatchObject({
      available: false,
      reason: 'PAID',
      message: 'Fatura paga — não há valor a cobrar.',
    });
    expect(body(await getPix(cancelled.id)).data).toMatchObject({
      available: false,
      reason: 'CANCELLED',
      message: 'Fatura cancelada — sem valor de cobrança.',
    });
  });

  it('gerar o Pix não registra pagamento nem altera a fatura', async () => {
    await configurePix();
    const invoice = await apiCreateInvoice(app, admin.token, clientId);
    const before = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });

    await getPix(invoice.id);
    await getPix(invoice.id, admin.token);

    const after = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(after.status).toBe('PENDING');
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect(await prisma.payment.count({ where: { invoiceId: invoice.id } })).toBe(0);
  });

  it('fatura inexistente: 404; sem login: 401', async () => {
    expect((await getPix('nao-existe')).statusCode).toBe(404);

    const invoice = await apiCreateInvoice(app, admin.token, clientId);
    expect((await request(app, 'GET', `/api/invoices/${invoice.id}/pix`, null)).statusCode).toBe(
      401,
    );
  });
});

describe('bloco Pix no PDF', () => {
  async function pdfOf(invoiceId: string) {
    const response = await request(app, 'GET', `/api/invoices/${invoiceId}/pdf`, employee.token);
    expect(response.statusCode).toBe(200);
    return response.rawPayload;
  }

  const hasImage = (bytes: Buffer) => bytes.toString('latin1').includes('/Subtype /Image');

  it('fatura em aberto: o PDF traz o mesmo BR Code da ficha e a imagem do QR', async () => {
    await configurePix();
    // Logo em SVG não é embutido: a única imagem do PDF passa a ser o QR.
    await prisma.settings.update({
      where: { id: 'singleton' },
      data: { logo: 'data:image/svg+xml;base64,PHN2Zy8+' },
    });
    const invoice = await apiCreateInvoice(app, admin.token, clientId, { amount: '405.25' });
    await pay(invoice.id, '100.00');

    const pix = body(await getPix(invoice.id)).data;
    const bytes = await pdfOf(invoice.id);
    const text = await pdfText(bytes);

    expect(text).toContain('PAGAMENTO VIA PIX');
    expect(text).toContain('Valor do saldo em aberto (R$):');
    expect(text).toContain('305,25');
    expect(text).toContain('CNPJ 11.222.333/0001-81');
    expect(text.split('\n').join('')).toContain(pix.brCode);
    expect(hasImage(bytes)).toBe(true);
  });

  it('sem Pix configurado, paga ou cancelada: o bloco não sai', async () => {
    const pending = await apiCreateInvoice(app, admin.token, clientId);
    expect(await pdfText(await pdfOf(pending.id))).not.toContain('PAGAMENTO VIA PIX');

    await configurePix();

    const paid = await apiCreateInvoice(app, admin.token, clientId, { amount: '200.00' });
    await pay(paid.id, '200.00');

    const cancelled = await apiCreateInvoice(app, admin.token, clientId);
    await request(app, 'PATCH', `/api/invoices/${cancelled.id}/status`, admin.token, {
      status: 'CANCELLED',
    });

    for (const invoice of [paid, cancelled]) {
      const text = await pdfText(await pdfOf(invoice.id));
      expect(text).not.toContain('PAGAMENTO VIA PIX');
      expect(text).not.toContain('Pix Copia e Cola');
    }

    // E a fatura em aberto, com o Pix agora ligado, ganha o bloco.
    expect(await pdfText(await pdfOf(pending.id))).toContain('PAGAMENTO VIA PIX');
  });
});
