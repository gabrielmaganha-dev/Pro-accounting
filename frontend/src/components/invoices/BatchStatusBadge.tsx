import { Badge } from '@/components/ui/badge';
import {
  BATCH_ITEM_STATUS_LABELS,
  batchState,
  type BatchCounts,
  type BatchItemStatus,
  type BatchState,
} from '@/types/invoice-batch';

/**
 * Selos do lote e de cada item.
 *
 * Mesma regra do `InvoiceStatusBadge`: o texto acompanha a cor sempre, porque
 * "ignorada" (cinza) e "com erro" (vermelho) pedem ações diferentes — a
 * primeira nenhuma, a segunda repetir.
 */
const ITEM_VARIANTS: Record<BatchItemStatus, 'success' | 'warning' | 'danger' | 'neutral'> = {
  CREATED: 'success',
  PENDING: 'warning',
  SKIPPED: 'neutral',
  FAILED: 'danger',
};

export function BatchItemStatusBadge({ status }: { status: BatchItemStatus }) {
  return <Badge variant={ITEM_VARIANTS[status]}>{BATCH_ITEM_STATUS_LABELS[status]}</Badge>;
}

const BATCH_LABELS: Record<BatchState, string> = {
  RUNNING: 'Em andamento',
  DONE: 'Concluído',
  DONE_WITH_FAILURES: 'Concluído com falhas',
};

const BATCH_VARIANTS: Record<BatchState, 'success' | 'warning' | 'danger'> = {
  RUNNING: 'warning',
  DONE: 'success',
  DONE_WITH_FAILURES: 'danger',
};

export function BatchStatusBadge({ counts }: { counts: BatchCounts }) {
  const state = batchState(counts);
  return <Badge variant={BATCH_VARIANTS[state]}>{BATCH_LABELS[state]}</Badge>;
}
