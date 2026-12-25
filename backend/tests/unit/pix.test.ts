import { hasError, isStaticPix, parsePix } from 'pix-utils';
import { describe, expect, it } from 'vitest';

import {
  buildStaticPixPayload,
  invoiceTxid,
  pixQrPng,
  resolveInvoicePix,
  type InvoicePixSource,
} from '../../src/services/pix.service.js';
import { readQrCode as readQr } from '../helpers.js';

/**
 * Pix estático: o BR Code é conferido LENDO DE VOLTA, por caminhos que não
 * são os que o geraram — o leitor de campos EMV escrito aqui, o `parsePix`
 * da biblioteca e, no fim, a imagem do QR Code decodificada por outra
 * biblioteca (`jsqr`), como a câmera do celular faria.
 */

const BASE = {
  key: '11222333000181',
  merchantName: 'Contábil São João Ltda',
  merchantCity: 'São Paulo',
  txid: 'FAT202600001',
  description: 'Fatura FAT-2026-00001',
};

/** Campos de primeiro nível do BR Code: id (2) + tamanho (2) + valor. */
function emvFields(code: string): Map<string, string> {
  const fields = new Map<string, string>();
  let index = 0;

  while (index < code.length) {
    const id = code.slice(index, index + 2);
    const length = Number(code.slice(index + 2, index + 4));
    fields.set(id, code.slice(index + 4, index + 4 + length));
    index += 4 + length;
  }

  return fields;
}

function parsed(brCode: string) {
  const result = parsePix(brCode);
  if (hasError(result) || !isStaticPix(result)) {
    throw new Error(`BR Code inválido: ${brCode}`);
  }
  return result;
}

describe('BR Code do Pix estático', () => {
  it.each([
    [1, '0.01'],
    [30, '0.30'],
    [123_456_789, '1234567.89'],
    [150_010, '1500.10'],
  ])('valor de %i centavos sai como "%s" e volta igual pelo parsePix', (cents, text) => {
    const brCode = buildStaticPixPayload({ ...BASE, amountCents: cents });

    expect(emvFields(brCode).get('54')).toBe(text);

    // `parsePix` recusa CRC errado: passar por ele já confere o campo 63.
    const pix = parsed(brCode);
    expect(Math.round((pix.transactionAmount ?? 0) * 100)).toBe(cents);
    expect(pix.pixKey).toBe(BASE.key);
    expect(pix.txid).toBe(BASE.txid);
  });

  it('tem a estrutura do padrão: payload 01, GUI do Pix, moeda 986, país BR e CRC', () => {
    const brCode = buildStaticPixPayload({ ...BASE, amountCents: 150_000 });
    const fields = emvFields(brCode);

    expect(fields.get('00')).toBe('01');
    expect(fields.get('26')?.startsWith('0014br.gov.bcb.pix')).toBe(true);
    expect(fields.get('52')).toBe('0000');
    expect(fields.get('53')).toBe('986');
    expect(fields.get('58')).toBe('BR');
    expect(fields.get('63')).toMatch(/^[0-9A-F]{4}$/);
    // O CRC é sempre o último campo.
    expect(brCode.slice(-8, -4)).toBe('6304');
  });

  it('CRC adulterado é detectado na leitura', () => {
    const brCode = buildStaticPixPayload({ ...BASE, amountCents: 150_000 });
    const crc = brCode.slice(-4);
    const tampered = brCode.slice(0, -4) + (crc === '0000' ? '0001' : '0000');

    expect(hasError(parsePix(tampered))).toBe(true);
  });

  it('nome e cidade com acento saem sem acento e em maiúsculas (só ASCII)', () => {
    const brCode = buildStaticPixPayload({ ...BASE, amountCents: 100 });
    const fields = emvFields(brCode);

    expect(fields.get('59')).toBe('CONTABIL SAO JOAO LTDA');
    expect(fields.get('60')).toBe('SAO PAULO');
    expect(brCode).toMatch(/^[\x20-\x7E]+$/);

    const pix = parsed(brCode);
    expect(pix.merchantName).toBe('CONTABIL SAO JOAO LTDA');
    expect(pix.merchantCity).toBe('SAO PAULO');
  });

  it('nome e cidade além do limite do padrão são encurtados (25 e 15)', () => {
    const brCode = buildStaticPixPayload({
      ...BASE,
      merchantName: 'Escritório Contábil São João da Barra',
      merchantCity: 'São José dos Campos',
      amountCents: 100,
    });
    const fields = emvFields(brCode);

    expect(fields.get('59')).toBe('ESCRITORIO CONTABIL SAO J');
    expect(fields.get('60')).toBe('SAO JOSE DOS CA');
  });

  it('a informação adicional ("Fatura ...") vai no campo 26 quando cabe', () => {
    const pix = parsed(buildStaticPixPayload({ ...BASE, amountCents: 100 }));

    expect(pix.infoAdicional).toBe('Fatura FAT-2026-00001');
  });

  it('a informação adicional só leva letras, dígitos, espaço e . - / (o resto vira espaço)', () => {
    const brCode = buildStaticPixPayload({
      ...BASE,
      amountCents: 100,
      description: 'Fatura FAT-2026-00001 (dez/2026) — São João; 50% & "extra"',
    });

    expect(parsed(brCode).infoAdicional).toBe('Fatura FAT-2026-00001 dez/2026 Sao Joao 50 extra');
  });

  it('campo 26 nunca passa de 99 caracteres: com e-mail longo, a informação encurta ou sai', () => {
    // 77 caracteres: o máximo de uma chave. Não sobra espaço para a informação.
    const longest = `${'a'.repeat(63)}@escritorio.br`;
    expect(longest).toHaveLength(77);

    const full = buildStaticPixPayload({ ...BASE, key: longest, amountCents: 100 });
    const fullField = emvFields(full).get('26') ?? '';
    expect(fullField.length).toBeLessThanOrEqual(99);
    expect(parsed(full).pixKey).toBe(longest);
    expect(parsed(full).infoAdicional ?? '').toBe('');

    // 60 caracteres: sobra pouco, e a informação é encurtada até caber.
    const medium = `${'b'.repeat(46)}@escritorio.br`;
    expect(medium).toHaveLength(60);

    const partial = buildStaticPixPayload({ ...BASE, key: medium, amountCents: 100 });
    const partialField = emvFields(partial).get('26') ?? '';
    expect(partialField).toHaveLength(99);
    expect(parsed(partial).pixKey).toBe(medium);
    expect('Fatura FAT-2026-00001'.startsWith(parsed(partial).infoAdicional ?? '-')).toBe(true);
  });

  it('recusa valor zero, negativo ou fracionado em centavos', () => {
    expect(() => buildStaticPixPayload({ ...BASE, amountCents: 0 })).toThrow(/maior que zero/);
    expect(() => buildStaticPixPayload({ ...BASE, amountCents: -100 })).toThrow();
    expect(() => buildStaticPixPayload({ ...BASE, amountCents: 10.5 })).toThrow();
  });

  it('recusa chave com caractere fora do ASCII (o QR Code seria inválido no banco)', () => {
    expect(() =>
      buildStaticPixPayload({ ...BASE, key: 'joão@escritorio.br', amountCents: 100 }),
    ).toThrow(/incompletos ou inválidos/);
  });
});

describe('txid da fatura', () => {
  it('fica só com letras e dígitos, em maiúsculas', () => {
    expect(invoiceTxid('FAT-2026-00001')).toBe('FAT202600001');
    expect(invoiceTxid('fat/2026 7')).toBe('FAT20267');
  });

  it('letras acentuadas viram a letra sem acento, em vez de sumir', () => {
    expect(invoiceTxid('AÇÃO-1')).toBe('ACAO1');
    expect(invoiceTxid('fat-2026-ção')).toBe('FAT2026CAO');
  });

  it('números que só diferem nos separadores dão o mesmo txid (limitação aceita)', () => {
    expect(invoiceTxid('FAT-2026-00001')).toBe(invoiceTxid('FAT 2026/00001'));
  });

  it('número sem nada aproveitável vira "***" (sem identificação, como manda o padrão)', () => {
    expect(invoiceTxid('---')).toBe('***');
  });

  it('mais de 25 caracteres: ficam os ÚLTIMOS 25, onde está a sequência', () => {
    const txid = invoiceTxid('FAT-2026-0000000000000000000001');
    expect(txid).toHaveLength(25);
    expect(txid.endsWith('0001')).toBe(true);
  });

  it('o txid gerado volta igual pelo parsePix', () => {
    const txid = invoiceTxid('FAT-2026-00042');
    const pix = parsed(buildStaticPixPayload({ ...BASE, txid, amountCents: 100 }));
    expect(pix.txid).toBe('FAT202600042');
  });
});

describe('QR Code', () => {
  it('a imagem lida por outro decodificador devolve o BR Code exato, com o saldo', async () => {
    const amountCents = 123_456_789;
    const brCode = buildStaticPixPayload({ ...BASE, amountCents });

    const png = await pixQrPng(brCode);
    expect(png.subarray(1, 4).toString('ascii')).toBe('PNG');

    const read = readQr(png);
    expect(read).toBe(brCode);

    const pix = parsed(read ?? '');
    expect(Math.round((pix.transactionAmount ?? 0) * 100)).toBe(amountCents);
  });

  it('chave de 77 caracteres (o maior código possível) também é lida', async () => {
    const key = `${'c'.repeat(63)}@escritorio.br`;
    const brCode = buildStaticPixPayload({ ...BASE, key, amountCents: 1 });

    expect(readQr(await pixQrPng(brCode))).toBe(brCode);
  });
});

describe('resolveInvoicePix — quando a fatura tem Pix', () => {
  const settings: Parameters<typeof resolveInvoicePix>[1] = {
    pixEnabled: true,
    pixKeyType: 'CNPJ',
    pixKey: '11222333000181',
    pixMerchantName: 'CONTABIL SAO JOAO LTDA',
    pixMerchantCity: 'SAO PAULO',
  };

  const invoice = (overrides: Partial<InvoicePixSource> = {}): InvoicePixSource => ({
    number: 'FAT-2026-00001',
    status: 'PENDING',
    amountCents: 150_000,
    paidCents: 0,
    dueDate: '2026-12-10',
    ...overrides,
  });

  it('em aberto: cobra o valor cheio, com txid e rótulo da chave para o PDF', () => {
    const pix = resolveInvoicePix(invoice(), settings);

    expect(pix).toMatchObject({
      available: true,
      mode: 'STATIC',
      confirmation: 'MANUAL',
      amount: '1500.00',
      invoiceAmount: '1500.00',
      partial: false,
      txid: 'FAT202600001',
      keyType: 'CNPJ',
      key: '11222333000181',
      keyLabel: 'CNPJ 11.222.333/0001-81',
      invoiceNumber: 'FAT-2026-00001',
      dueDate: '2026-12-10',
    });
  });

  it('pagamento parcial: o BR Code leva só o saldo em aberto', () => {
    const pix = resolveInvoicePix(invoice({ paidCents: 60_010 }), settings);

    if (!pix.available) throw new Error('deveria ter Pix');
    expect(pix).toMatchObject({ amount: '899.90', invoiceAmount: '1500.00', partial: true });
    expect(Math.round((parsed(pix.brCode).transactionAmount ?? 0) * 100)).toBe(89_990);
  });

  it('paga, cancelada, sem saldo, não configurado e desligado: indisponível com a mensagem', () => {
    const reason = (source: InvoicePixSource, config = settings) => {
      const pix = resolveInvoicePix(source, config);
      return pix.available ? null : { reason: pix.reason, message: pix.message };
    };

    expect(reason(invoice({ status: 'PAID' }))).toEqual({
      reason: 'PAID',
      message: 'Fatura paga — não há valor a cobrar.',
    });
    expect(reason(invoice({ status: 'CANCELLED' }))).toEqual({
      reason: 'CANCELLED',
      message: 'Fatura cancelada — sem valor de cobrança.',
    });
    expect(reason(invoice({ paidCents: 150_000 }))?.reason).toBe('NO_BALANCE');
    expect(reason(invoice(), { ...settings, pixKey: null })).toEqual({
      reason: 'NOT_CONFIGURED',
      message:
        'O recebimento por Pix ainda não foi configurado. Um administrador pode cadastrar a ' +
        'chave em Configurações → Pix.',
    });
    expect(reason(invoice(), { ...settings, pixEnabled: false })).toEqual({
      reason: 'DISABLED',
      message: 'O Pix está desativado nas configurações.',
    });
  });
});
