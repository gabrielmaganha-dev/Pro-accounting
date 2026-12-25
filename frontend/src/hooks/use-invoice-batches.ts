import { useMutation, useQuery } from '@tanstack/react-query';

import { createBatch, getBatch, listBatches, previewBatch } from '@/services/invoice-batch.service';
import type { BatchPreviewPayload, CreateBatchPayload } from '@/types/invoice-batch';

/** Chaves de cache dos lotes — mesmo padrão de `invoiceKeys`. */
export const batchKeys = {
  all: ['invoice-batches'] as const,
  lists: () => [...batchKeys.all, 'list'] as const,
  list: (page: number, pageSize: number) => [...batchKeys.lists(), page, pageSize] as const,
  detail: (id: string) => [...batchKeys.all, 'detail', id] as const,
};

export function useInvoiceBatches(page: number, pageSize: number) {
  return useQuery({
    queryKey: batchKeys.list(page, pageSize),
    queryFn: ({ signal }) => listBatches({ page, pageSize }, signal),
    placeholderData: (previous) => previous,
  });
}

export function useInvoiceBatch(id: string | undefined) {
  return useQuery({
    queryKey: batchKeys.detail(id ?? ''),
    queryFn: ({ signal }) => getBatch(id as string, signal),
    enabled: Boolean(id),
  });
}

/**
 * Prévia do lote. É mutação, não consulta: depende de parâmetros que a pessoa
 * monta e confirma com um clique, e o resultado vira um rascunho EDITÁVEL na
 * tela — refazê-la sozinha (foco na janela, por exemplo) apagaria as edições.
 */
export function usePreviewBatch() {
  return useMutation({
    mutationFn: (payload: BatchPreviewPayload) => previewBatch(payload),
  });
}

export function useCreateBatch() {
  return useMutation({
    mutationFn: (payload: CreateBatchPayload) => createBatch(payload),
  });
}
