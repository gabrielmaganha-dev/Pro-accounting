import type { ClientSummary } from '@/types/client';
import type {
  ContractStatus,
  EffectiveInvoiceStatus,
  PaymentMethod,
} from '@/types/dashboard';
import type { PixKeyType } from '@/types/settings';

export type { EffectiveInvoiceStatus, PaymentMethod };

/**
 * Dados do destinatário COPIADOS no dia da emissão (backend:
 * services/invoice-snapshot.ts).
 *
 * Uma fatura é um documento de cobrança: corrigir o endereço de um cliente
 * hoje não pode reescrever a fatura que ele recebeu em março. `client` (abaixo)
 * é o cadastro ATUAL, para navegar; isto é o que consta no documento.
 */
export interface ClientSnapshot {
  name: string;
  companyName: string | null;
  /** Somente dígitos. */
  cpfCnpj: string;
  email: string | null;
  street: string | null;
  number: string | null;
  complement: string | null;
  neighborhood: string | null;
  city: string | null;
  state: string | null;
  /** Somente dígitos. */
  zipCode: string | null;
  /** Instante da cópia, ISO 8601. */
  capturedAt: string;
  /**
   * A fatura já existia quando a cópia passou a ser gravada: os dados vieram do
   * cadastro daquele dia, não do dia da emissão.
   */
  backfilled?: boolean;
}

export interface ContractSnapshot {
  number: string;
  serviceType: string;
  capturedAt: string;
  backfilled?: boolean;
}

/**
 * Situação GRAVADA na coluna, que é diferente da exibida.
 *
 * `OVERDUE` não aparece aqui de propósito: atrasada é derivada da data de
 * vencimento pela API, nunca armazenada. A interface usa `storedStatus` apenas
 * para saber se a fatura está cancelada — e portanto se cabe reabri-la.
 */
export type StoredInvoiceStatus = 'PENDING' | 'PAID' | 'CANCELLED';

/** Contrato resumido que acompanha a fatura quando ela não é avulsa. */
export interface InvoiceContract {
  id: string;
  number: string;
  serviceType: string;
  status: ContractStatus;
}

/** Cliente resumido da fatura, com o e-mail usado no envio da fatura. */
export interface InvoiceClient extends ClientSummary {
  email: string | null;
}

export interface Invoice {
  id: string;
  number: string;
  description: string | null;
  /** Impressa no campo "Observação" da fatura em PDF. */
  notes: string | null;
  /** String, não number: o Decimal do banco perderia centavos em `number`. */
  amount: string;
  paidAmount: string;
  outstanding: string;
  /** `YYYY-MM-DD`, sem hora e sem fuso. */
  issueDate: string;
  dueDate: string;
  /** Data do último pagamento, ou `null` se nenhum foi lançado. */
  lastPaymentDate: string | null;
  paymentCount: number;
  /** Situação EFETIVA, já com a regra de atraso aplicada pela API. */
  status: EffectiveInvoiceStatus;
  storedStatus: StoredInvoiceStatus;
  /** Positivo = dias vencidos; negativo = dias que faltam. */
  daysOverdue: number;
  createdAt: string;
  updatedAt: string;
  clientId: string;
  client: InvoiceClient;
  /** Nulo em fatura avulsa, emitida sem contrato. */
  contractId: string | null;
  contract: InvoiceContract | null;
  /** Mês de referência da cobrança, `YYYY-MM`. Nulo = sem competência. */
  competence: string | null;
  /** Lote que gerou a fatura; nulo quando foi emitida individualmente. */
  batch: { id: string; number: string } | null;
  clientSnapshot: ClientSnapshot;
  contractSnapshot: ContractSnapshot | null;
}

/**
 * Totais do recorte filtrado (`GET /invoices/summary`), calculados pela API
 * sobre TODAS as faturas do filtro — não só a página que está na tela.
 */
export interface InvoiceSummaryTotals {
  counts: { total: number; pending: number; overdue: number; paid: number; cancelled: number };
  amounts: {
    /** Saldo em aberto das pendentes + vencidas. */
    toReceive: string;
    /** Saldo em aberto só das vencidas. */
    overdue: string;
    /** Soma dos pagamentos das faturas filtradas. */
    received: string;
    /** Valor de face das não canceladas. */
    invoiced: string;
  };
  /** O "hoje" que a API usou para decidir o que está vencido. */
  referenceDate: string;
}

export type InvoicePixUnavailableReason =
  | 'NOT_CONFIGURED'
  | 'DISABLED'
  | 'PAID'
  | 'CANCELLED'
  | 'NO_BALANCE';

/**
 * Pix estático da fatura (`GET /invoices/:id/pix`).
 *
 * Não há banco no meio: o sistema não fica sabendo do pagamento. Por isso a
 * resposta traz `confirmation: 'MANUAL'` — a baixa continua sendo feita à mão.
 */
export type InvoicePix =
  | {
      available: true;
      mode: 'STATIC';
      confirmation: 'MANUAL';
      /** "Pix Copia e Cola". */
      brCode: string;
      /** `data:image/png;base64,...` */
      qrCodeDataUrl: string;
      /** Saldo em aberto — exatamente o valor que vai no BR Code. */
      amount: string;
      /** Valor de face da fatura. */
      invoiceAmount: string;
      /** `true` quando há pagamento parcial e o QR cobra só o saldo. */
      partial: boolean;
      merchantName: string;
      merchantCity: string;
      keyType: PixKeyType;
      key: string;
      txid: string;
      invoiceNumber: string;
      dueDate: string;
    }
  | { available: false; mode: 'STATIC'; reason: InvoicePixUnavailableReason; message: string };

export interface Payment {
  id: string;
  amount: string;
  paymentDate: string;
  paymentMethod: PaymentMethod;
  notes: string | null;
  createdAt: string;
  registeredByName: string;
}

export type InvoiceHistoryAction =
  | 'CREATED'
  | 'UPDATED'
  | 'CANCELLED'
  | 'REOPENED'
  | 'PAYMENT_ADDED'
  | 'PAYMENT_REMOVED'
  | 'SETTLED';

export interface InvoiceHistoryEntry {
  id: string;
  action: InvoiceHistoryAction;
  field: string | null;
  fieldLabel: string | null;
  oldValue: string | null;
  newValue: string | null;
  createdAt: string;
  userName: string;
}

export interface InvoiceListFilters {
  search?: string;
  clientId?: string;
  contractId?: string;
  status?: EffectiveInvoiceStatus;
  issueFrom?: string;
  issueTo?: string;
  dueFrom?: string;
  dueTo?: string;
  minAmount?: string;
  maxAmount?: string;
  /** `YYYY-MM`. */
  competence?: string;
  batchId?: string;
  sort?: 'number' | 'issueDate' | 'dueDate' | 'amount' | 'createdAt' | 'client';
  order?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}

export interface InvoicePayload {
  clientId: string;
  /** `null` grava fatura avulsa; ausente deixa o vínculo como está. */
  contractId?: string | null;
  number: string;
  description?: string | null;
  notes?: string | null;
  amount: string;
  issueDate: string;
  dueDate: string;
  /** `YYYY-MM`; `null` grava "sem competência". */
  competence?: string | null;
}

/** Filtros da listagem que também valem para os totais (sem paginação/ordem). */
export type InvoiceSummaryFilters = Omit<InvoiceListFilters, 'page' | 'pageSize' | 'sort' | 'order'>;

export interface PaymentPayload {
  amount: string;
  paymentDate: string;
  paymentMethod: PaymentMethod;
  notes?: string | null;
  /**
   * Libera o lançamento quando a API detectou um pagamento idêntico.
   *
   * Só é enviado depois de o usuário ver a recusa e confirmar que é mesmo um
   * segundo pagamento — nunca por padrão.
   */
  confirmDuplicate?: boolean;
}

export const INVOICE_STATUS_OPTIONS: readonly EffectiveInvoiceStatus[] = [
  'PENDING',
  'OVERDUE',
  'PAID',
  'CANCELLED',
];

export const PAYMENT_METHOD_OPTIONS: readonly PaymentMethod[] = [
  'PIX',
  'BOLETO',
  'TRANSFER',
  'CASH',
  'CARD',
  'OTHER',
];

/**
 * Texto de cada evento do histórico.
 *
 * Frases prontas em vez de rótulos soltos: "Pagamento registrado" comunica o
 * que houve; "PAYMENT_ADDED" obrigaria o usuário a traduzir mentalmente.
 */
export const INVOICE_HISTORY_ACTION_LABELS: Record<InvoiceHistoryAction, string> = {
  CREATED: 'Fatura emitida',
  UPDATED: 'Alteração',
  CANCELLED: 'Fatura cancelada',
  REOPENED: 'Fatura reaberta',
  PAYMENT_ADDED: 'Pagamento registrado',
  PAYMENT_REMOVED: 'Pagamento estornado',
  SETTLED: 'Fatura quitada',
};
