import type { EffectiveInvoiceStatus } from '@/types/dashboard';

/**
 * Emissão de faturas em lote — espelho dos tipos de
 * backend/src/services/invoice-batch.service.ts.
 *
 * O lote nasce em duas etapas de propósito: `POST /invoice-batches` só GRAVA o
 * pedido (os itens ficam PENDING) e `POST /invoice-batches/:id/process` gera as
 * faturas aos poucos, em chamadas curtas. Assim nenhuma requisição passa do
 * limite de tempo do servidor, e uma queda no meio não perde nada: basta chamar
 * `/process` de novo, que ele continua do item em que parou.
 */

export type BatchItemStatus = 'PENDING' | 'CREATED' | 'SKIPPED' | 'FAILED';

export type DueDateMode = 'FIXED' | 'CONTRACT_DAY';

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
  /** `YYYY-MM`. */
  competence: string;
  /** Modelo de descrição usado (com os marcadores), ou nulo = padrão. */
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
  status: BatchItemStatus;
  /** Motivo de ignorado/falha, já em português. */
  message: string | null;
  attempts: number;
  processedAt: string | null;
  invoice: { id: string; number: string; status: EffectiveInvoiceStatus } | null;
}

export interface BatchDetail extends BatchSummary {
  items: BatchItem[];
  /** A `idempotencyKey` já existia: a API devolveu o lote criado antes. */
  replayed?: boolean;
}

export interface BatchProgress {
  batch: BatchSummary;
  processedNow: number;
  /** Não restam itens PENDING. */
  done: boolean;
}

export interface BatchPreviewPayload {
  competence: string;
  dueDateMode: DueDateMode;
  dueDate?: string;
  dueMonth?: string;
  description?: string | null;
  clientIds?: string[];
  contractIds?: string[];
  search?: string;
}

export interface BatchPreviewItem {
  contractId: string;
  contractNumber: string;
  serviceType: string;
  clientId: string;
  clientName: string;
  clientDocument: string;
  /** Valor mensal do contrato. */
  amount: string;
  description: string;
  dueDate: string;
  alreadyInvoiced: { invoiceId: string; number: string } | null;
  /**
   * Fatura do mesmo contrato SEM competência, emitida ou vencendo no mês da
   * competência — provavelmente a mesma cobrança, lançada à mão antes de a
   * competência existir. A trava de duplicidade não a enxerga (sem
   * competência não há chave), então a prévia avisa e a linha fica de fora.
   */
  possibleDuplicate: {
    invoiceId: string;
    number: string;
    issueDate: string;
    dueDate: string;
  } | null;
  warnings: string[];
}

export interface BatchPreview {
  competence: string;
  /** Data de emissão de todas as faturas do lote (= hoje). */
  issueDate: string;
  items: BatchPreviewItem[];
  totals: { count: number; amount: string };
  /** Havia mais contratos elegíveis do que o teto de um lote. */
  truncated: boolean;
  /** Dos que ficaram de fora, quantos ainda faltam cobrar na competência. */
  remaining: number;
}

export interface CreateBatchPayload {
  /**
   * Gerada pela interface, uma por CONTEÚDO do pedido: reenviada só quando o
   * pedido é idêntico (nova tentativa); pedido mudado, chave nova.
   */
  idempotencyKey: string;
  competence: string;
  description?: string | null;
  items: Array<{ contractId: string; amount: string; description: string; dueDate: string }>;
}

/** Teto de itens por lote, igual ao da API. */
export const MAX_BATCH_ITEMS = 500;

export const BATCH_ITEM_STATUS_LABELS: Record<BatchItemStatus, string> = {
  PENDING: 'Na fila',
  CREATED: 'Gerada',
  SKIPPED: 'Ignorada',
  FAILED: 'Com erro',
};

export type BatchState = 'RUNNING' | 'DONE' | 'DONE_WITH_FAILURES';

/** Situação do lote inteiro, derivada das contagens. */
export function batchState(counts: BatchCounts): BatchState {
  if (counts.pending > 0) return 'RUNNING';
  return counts.failed > 0 ? 'DONE_WITH_FAILURES' : 'DONE';
}
