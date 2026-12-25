import { InvoiceStatus, type PixKeyType, type Settings } from '@prisma/client';
import { createStaticPix, hasError, isStaticPix, parsePix } from 'pix-utils';
import QRCode from 'qrcode';

import { prisma } from '../config/prisma.js';
import { AppError } from '../utils/app-error.js';
import { utcToIsoDate } from '../utils/date.js';
import { fromCents, toCents } from '../utils/invoice-status.js';
import {
  PIX_MERCHANT_CITY_MAX,
  PIX_MERCHANT_NAME_MAX,
  normalizePixText,
  pixKeyLabel,
} from '../utils/pix-key.js';
import { getSettings } from './settings.service.js';

/**
 * Pix nas faturas — modalidade ESTÁTICA.
 *
 * ── O que está implementado ─────────────────────────────────────────────────
 *
 * Cada fatura em aberto ganha um BR Code (o padrão EMV do Banco Central, o
 * texto do "Pix Copia e Cola") com a chave do escritório, o beneficiário, o
 * VALOR EXATO do saldo em aberto e a identificação da cobrança (txid). O texto
 * é montado pela biblioteca `pix-utils` e o QR Code, pela `qrcode`.
 *
 * ── O que NÃO está implementado (e por quê) ─────────────────────────────────
 *
 * Pix estático não passa por nenhum banco: o sistema não fica sabendo quando
 * alguém paga. Não existe webhook, consulta de extrato nem baixa automática —
 * gerar ou ler o QR Code NÃO significa pagamento recebido. A baixa continua
 * manual ("Registrar pagamento"), depois de o escritório conferir o extrato.
 *
 * Pix dinâmico (cobrança individual criada na API Pix de um banco, com baixa
 * por webhook) exige um PSP contratado, credenciais OAuth e certificado mTLS
 * guardados no servidor. Nada disso existe nesta instalação, e simular seria
 * pior do que não ter: o escritório acreditaria em confirmações que nenhum
 * banco enviou.
 *
 * ── Conferência antes de entregar ───────────────────────────────────────────
 *
 * Todo BR Code gerado é lido de volta (`parsePix`) e comparado com o que se
 * pretendia cobrar: CRC, valor em centavos, chave e txid. Qualquer divergência
 * vira erro 500 — um QR Code com o valor errado é pior do que nenhum.
 */

export type InvoicePixUnavailableReason =
  'NOT_CONFIGURED' | 'DISABLED' | 'PAID' | 'CANCELLED' | 'NO_BALANCE';

export type InvoicePix =
  | {
      available: true;
      mode: 'STATIC';
      confirmation: 'MANUAL';
      /** "Pix Copia e Cola". */
      brCode: string;
      /** `data:image/png;base64,...` */
      qrCodeDataUrl: string;
      /** Saldo em aberto, `"1500.00"` — exatamente o valor do BR Code. */
      amount: string;
      /** Valor de face da fatura. */
      invoiceAmount: string;
      /** `true` quando há pagamento parcial e o QR cobra só o saldo. */
      partial: boolean;
      merchantName: string;
      merchantCity: string;
      keyType: PixKeyType;
      key: string;
      /** Identificação da cobrança no BR Code. */
      txid: string;
      invoiceNumber: string;
      dueDate: string;
    }
  | { available: false; mode: 'STATIC'; reason: InvoicePixUnavailableReason; message: string };

/** Mensagens prontas para a tela exibir como vieram. */
export const PIX_UNAVAILABLE_MESSAGES: Record<InvoicePixUnavailableReason, string> = {
  NOT_CONFIGURED:
    'O recebimento por Pix ainda não foi configurado. Um administrador pode cadastrar a ' +
    'chave em Configurações → Pix.',
  DISABLED: 'O Pix está desativado nas configurações.',
  PAID: 'Fatura paga — não há valor a cobrar.',
  CANCELLED: 'Fatura cancelada — sem valor de cobrança.',
  NO_BALANCE: 'Fatura sem saldo em aberto — não há valor a cobrar.',
};

// ---------------------------------------------------------------------------
// Núcleo puro
// ---------------------------------------------------------------------------

/** Tamanho máximo de um campo EMV (dois dígitos de comprimento). */
const EMV_FIELD_MAX = 99;
/** Subcampo 00 do campo 26: "0014br.gov.bcb.pix". */
const PIX_GUI_SUBFIELD_LENGTH = 4 + 'br.gov.bcb.pix'.length;
/** Prefixo "id + tamanho" de cada subcampo. */
const SUBFIELD_HEADER = 4;

/** Texto que o BR Code comporta: ASCII imprimível. */
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;

/** Marcas combinantes (acentos) que a decomposição NFD separa da letra. */
const COMBINING_MARKS = /[\u0300-\u036f]/g;

/**
 * Identificação da cobrança (txid) a partir do número da fatura.
 *
 * O BR Code estático aceita até 25 caracteres alfanuméricos. O acento sai
 * ANTES do filtro — "AÇÃO-1" vira "ACAO1", e não "AO1", que perderia letras do
 * número. Hífens e espaços saem; se ainda assim passar de 25, ficam os ÚLTIMOS
 * 25 — o fim do número (a sequência) é o que distingue uma fatura da outra.
 * Número sem nenhum caractere aproveitável cai no `***` do padrão ("sem
 * txid").
 *
 * Limitação aceita: números que só diferem nos separadores ("FAT-2026-00001"
 * e "FAT 2026/00001") dão o mesmo txid. O sistema gera sempre FAT-AAAA-NNNNN,
 * e o txid de um Pix estático é só uma referência para a conferência manual
 * do extrato — o número completo vai também na informação adicional do QR,
 * quando cabe.
 */
export function invoiceTxid(invoiceNumber: string): string {
  const txid = invoiceNumber
    .normalize('NFD')
    .replace(COMBINING_MARKS, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  return txid.length === 0 ? '***' : txid.slice(-25);
}

/**
 * Informação adicional do BR Code (campo 26, subcampo 02): sem acento e só
 * letras, dígitos, espaço e `. - /`. O padrão aceitaria mais, mas parte dos
 * aplicativos de banco recusa o QR inteiro por causa de um "(", um "%" ou um
 * travessão. Caractere fora do conjunto vira espaço (apagar juntaria as
 * palavras); os espaços são colapsados.
 */
function additionalInfoText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(COMBINING_MARKS, '')
    .replace(/[^A-Za-z0-9 .\-/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Monta o BR Code de um Pix estático com valor e confere o resultado.
 *
 * `amountCents` é inteiro: o valor só vira decimal na hora de entrar no texto,
 * e a conferência compara de volta em centavos.
 */
export function buildStaticPixPayload(input: {
  key: string;
  merchantName: string;
  merchantCity: string;
  amountCents: number;
  txid: string;
  description?: string | null;
}): string {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw AppError.internal('Valor inválido para o QR Code Pix: precisa ser maior que zero.');
  }

  const merchantName = normalizePixText(input.merchantName).slice(0, PIX_MERCHANT_NAME_MAX);
  const merchantCity = normalizePixText(input.merchantCity).slice(0, PIX_MERCHANT_CITY_MAX);

  if (!merchantName || !merchantCity || !input.key || !PRINTABLE_ASCII.test(input.key)) {
    throw AppError.internal('Dados do recebedor Pix incompletos ou inválidos.');
  }

  /**
   * Campo 26 (chave + informação adicional) tem no máximo 99 caracteres. A
   * informação adicional ("Fatura FAT-2026-00001") é só um lembrete para o
   * pagador: encurta para caber e, sem espaço nenhum, fica de fora — a chave
   * nunca é sacrificada.
   */
  const room =
    EMV_FIELD_MAX -
    PIX_GUI_SUBFIELD_LENGTH -
    (SUBFIELD_HEADER + input.key.length) -
    SUBFIELD_HEADER;
  const description = additionalInfoText(input.description ?? '')
    .slice(0, Math.max(room, 0))
    .trim();

  const pix = createStaticPix({
    merchantName,
    merchantCity,
    pixKey: input.key,
    txid: input.txid,
    transactionAmount: input.amountCents / 100,
    ...(description ? { infoAdicional: description } : {}),
  });

  if (hasError(pix)) {
    throw AppError.internal(`Não foi possível montar o código Pix: ${pix.message}`);
  }

  const brCode = pix.toBRCode();

  assertBrCodeMatches(brCode, {
    key: input.key,
    amountCents: input.amountCents,
    txid: input.txid,
  });

  return brCode;
}

/**
 * Lê o BR Code de volta e confere o que importa para o pagador. Lança se
 * qualquer coisa divergir: CRC, valor, chave ou txid.
 */
function assertBrCodeMatches(
  brCode: string,
  expected: { key: string; amountCents: number; txid: string },
): void {
  function fail(detail: string): never {
    throw AppError.internal(
      `O código Pix gerado não confere (${detail}). Por segurança, ele não foi exibido. ` +
        'Revise a chave e o beneficiário em Configurações → Pix.',
    );
  }

  if (!PRINTABLE_ASCII.test(brCode)) fail('caracteres fora do padrão');

  const parsed = parsePix(brCode);

  if (hasError(parsed)) fail(parsed.message);
  if (!isStaticPix(parsed)) fail('não é um Pix estático');

  if (Math.round((parsed.transactionAmount ?? 0) * 100) !== expected.amountCents) fail('valor');
  if (parsed.pixKey !== expected.key) fail('chave');
  if ((parsed.txid ?? '***') !== expected.txid) fail('identificação');
}

/**
 * QR Code em PNG, para o PDF.
 *
 * Nível de correção M (15%): o padrão dos bancos para Pix — aguenta uma
 * impressão manchada sem deixar o código denso demais para câmera de celular.
 * Margem de 2 módulos: a "zona quieta" que o leitor precisa para achar o
 * código; o bloco do PDF já tem espaço em volta.
 */
export async function pixQrPng(brCode: string): Promise<Buffer> {
  return QRCode.toBuffer(brCode, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 480,
  });
}

async function pixQrDataUrl(brCode: string): Promise<string> {
  return QRCode.toDataURL(brCode, {
    type: 'image/png',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 320,
  });
}

// ---------------------------------------------------------------------------
// Fatura -> Pix
// ---------------------------------------------------------------------------

type PixSettings = Pick<
  Settings,
  'pixEnabled' | 'pixKeyType' | 'pixKey' | 'pixMerchantName' | 'pixMerchantCity'
>;

export interface InvoicePixSource {
  number: string;
  /** Situação GRAVADA. */
  status: InvoiceStatus;
  amountCents: number;
  paidCents: number;
  /** `YYYY-MM-DD`. */
  dueDate: string;
}

export type InvoicePixData = Omit<Extract<InvoicePix, { available: true }>, 'qrCodeDataUrl'> & {
  /** `CNPJ 11.222.333/0001-81` — para o PDF. */
  keyLabel: string;
};

type Unavailable = Extract<InvoicePix, { available: false }>;

function unavailable(reason: InvoicePixUnavailableReason): Unavailable {
  return { available: false, mode: 'STATIC', reason, message: PIX_UNAVAILABLE_MESSAGES[reason] };
}

/**
 * Decide se a fatura tem Pix e monta o BR Code. Sem banco e sem imagem: é
 * usada pela ficha (que acrescenta o QR em data URL) e pelo PDF (que embute
 * o PNG).
 *
 * A situação da fatura é conferida ANTES da configuração: para uma fatura
 * paga, "não há valor a cobrar" é a informação útil, configurado ou não.
 */
export function resolveInvoicePix(
  invoice: InvoicePixSource,
  settings: PixSettings,
): InvoicePixData | Unavailable {
  if (invoice.status === InvoiceStatus.CANCELLED) return unavailable('CANCELLED');
  if (invoice.status === InvoiceStatus.PAID) return unavailable('PAID');

  const openCents = invoice.amountCents - invoice.paidCents;
  if (openCents <= 0) return unavailable('NO_BALANCE');

  const { pixKeyType, pixKey, pixMerchantName, pixMerchantCity } = settings;

  if (!pixKeyType || !pixKey || !pixMerchantName || !pixMerchantCity) {
    return unavailable('NOT_CONFIGURED');
  }

  if (!settings.pixEnabled) return unavailable('DISABLED');

  const txid = invoiceTxid(invoice.number);
  const merchantName = normalizePixText(pixMerchantName).slice(0, PIX_MERCHANT_NAME_MAX);
  const merchantCity = normalizePixText(pixMerchantCity).slice(0, PIX_MERCHANT_CITY_MAX);

  const brCode = buildStaticPixPayload({
    key: pixKey,
    merchantName,
    merchantCity,
    amountCents: openCents,
    txid,
    description: `Fatura ${invoice.number}`,
  });

  return {
    available: true,
    mode: 'STATIC',
    confirmation: 'MANUAL',
    brCode,
    amount: fromCents(openCents),
    invoiceAmount: fromCents(invoice.amountCents),
    partial: openCents < invoice.amountCents,
    merchantName,
    merchantCity,
    keyType: pixKeyType,
    key: pixKey,
    keyLabel: pixKeyLabel(pixKeyType, pixKey),
    txid,
    invoiceNumber: invoice.number,
    dueDate: invoice.dueDate,
  };
}

/** Pix da fatura para a ficha: BR Code + QR Code em data URL. */
export async function getInvoicePix(invoiceId: string): Promise<InvoicePix> {
  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      number: true,
      status: true,
      amount: true,
      dueDate: true,
      payments: { select: { amount: true } },
    },
  });

  if (!invoice) {
    throw AppError.notFound('Fatura não encontrada.');
  }

  const settings = await getSettings();

  const pix = resolveInvoicePix(
    {
      number: invoice.number,
      status: invoice.status,
      amountCents: toCents(invoice.amount),
      paidCents: invoice.payments.reduce((sum, payment) => sum + toCents(payment.amount), 0),
      dueDate: utcToIsoDate(invoice.dueDate),
    },
    settings,
  );

  if (!pix.available) return pix;

  // `keyLabel` é do PDF; a tela formata a chave a partir de `keyType`/`key`.
  const { keyLabel: _keyLabel, ...data } = pix;

  return { ...data, qrCodeDataUrl: await pixQrDataUrl(pix.brCode) };
}
