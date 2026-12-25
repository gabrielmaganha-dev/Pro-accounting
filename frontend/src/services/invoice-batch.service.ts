import { unzipSync, zipSync, type Zippable } from 'fflate';

import { apiRequest } from '@/services/api';
import { buildQuery, fetchFile, saveBlob } from '@/services/download';
import type { Paginated } from '@/types/client';
import type {
  BatchDetail,
  BatchPreview,
  BatchPreviewPayload,
  BatchProgress,
  BatchSummary,
  CreateBatchPayload,
} from '@/types/invoice-batch';

export async function previewBatch(payload: BatchPreviewPayload): Promise<BatchPreview> {
  return apiRequest<BatchPreview>('/invoice-batches/preview', { method: 'POST', body: payload });
}

/**
 * Grava o lote (itens PENDING). Repetir com a MESMA `idempotencyKey` devolve o
 * lote já criado, com `replayed: true` — nunca um segundo lote.
 */
export async function createBatch(payload: CreateBatchPayload): Promise<BatchDetail> {
  return apiRequest<BatchDetail>('/invoice-batches', { method: 'POST', body: payload });
}

/** Gera a próxima leva de faturas do lote. Seguro de repetir: continua de onde parou. */
export async function processBatch(id: string, signal?: AbortSignal): Promise<BatchProgress> {
  return apiRequest<BatchProgress>(`/invoice-batches/${id}/process`, {
    method: 'POST',
    body: {},
    ...(signal ? { signal } : {}),
  });
}

/** Devolve à fila os itens que falharam (todos, ou só os indicados). */
export async function retryBatch(id: string, itemIds?: string[]): Promise<BatchProgress> {
  return apiRequest<BatchProgress>(`/invoice-batches/${id}/retry`, {
    method: 'POST',
    body: itemIds ? { itemIds } : {},
  });
}

export async function listBatches(
  filters: { page: number; pageSize: number },
  signal?: AbortSignal,
): Promise<Paginated<BatchSummary>> {
  return apiRequest<Paginated<BatchSummary>>(
    `/invoice-batches${buildQuery(filters)}`,
    signal ? { signal } : {},
  );
}

export async function getBatch(id: string, signal?: AbortSignal): Promise<BatchDetail> {
  return apiRequest<BatchDetail>(`/invoice-batches/${id}`, signal ? { signal } : {});
}

export interface ZipProgress {
  /** PDFs já recebidos. */
  done: number;
  /** PDFs do lote (itens gerados). */
  total: number;
  /** Partes já baixadas. */
  parts: number;
}

/**
 * Bytes de um Blob. `Blob.arrayBuffer()` não existe no Safari anterior ao 14
 * (iPads antigos ainda em uso em escritório); o FileReader existe em todos.
 */
async function blobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('Não foi possível ler o arquivo.'));
    reader.readAsArrayBuffer(blob);
  });
}

/** Teto de partes: 500 faturas em partes de no mínimo 1 PDF, com folga. */
const MAX_ZIP_PARTS = 600;

/**
 * Nome livre dentro do ZIP final: `Fatura_X.pdf` repetido vira
 * `Fatura_X (2).pdf`, `Fatura_X (3).pdf`…
 *
 * Duas partes podem trazer o mesmo nome (duas faturas com o mesmo número em
 * anos diferentes, um cliente com nome igual). Como o ZIP é um objeto por nome,
 * o segundo arquivo SOBRESCREVERIA o primeiro em silêncio — e o escritório
 * mandaria uma fatura a menos sem perceber.
 */
function uniqueName(files: Zippable, name: string): string {
  if (!(name in files)) return name;

  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';

  for (let copy = 2; ; copy += 1) {
    const candidate = `${base} (${copy})${extension}`;
    if (!(candidate in files)) return candidate;
  }
}

/**
 * Baixa os PDFs do lote num ZIP só.
 *
 * O servidor não consegue devolver tudo de uma vez: a resposta da Vercel tem
 * teto de 4,5 MB, e 500 faturas passam disso. Ele entrega o ZIP em PARTES
 * (`?offset=`), dizendo no cabeçalho `X-Pdf-Next-Offset` onde começa a próxima
 * — vazio quando acabou.
 *
 * Aqui as partes são buscadas em sequência e juntadas no navegador com o
 * `fflate`: cada parte é aberta e os PDFs vão para um ZIP novo, sem compressão
 * (nível 0 — PDF já é comprimido; recomprimir só gastaria tempo). Com uma única
 * parte, o arquivo do servidor é salvo como veio.
 */
export async function downloadBatchPdfs(
  batch: Pick<BatchSummary, 'id' | 'number'>,
  onProgress: (progress: ZipProgress) => void,
): Promise<{ files: number }> {
  const fallbackName = `Faturas_${batch.number}.zip`;
  const parts: Array<{ blob: Blob; filename: string }> = [];
  const files: Zippable = {};
  let fileCount = 0;
  let expected = 0;
  let offset = 0;

  for (;;) {
    const part = await fetchFile(
      `/invoice-batches/${batch.id}/pdfs?offset=${offset}`,
      fallbackName,
    );
    parts.push(part);

    // Sem o total não há como conferir o ZIP — e o mesmo motivo que esconde
    // este cabeçalho (proxy, CORS sem `Expose-Headers`) esconde o da próxima
    // parte, e o laço pararia na primeira achando que acabou. Salvar assim
    // seria entregar um ZIP pela metade sem ninguém saber.
    const totalHeader = part.headers.get('X-Pdf-Total');
    const total = Number(totalHeader);
    if (totalHeader === null || !Number.isInteger(total) || total <= 0) {
      throw new Error(
        'Não foi possível conferir o ZIP: o servidor não informou quantos PDFs o lote tem. Tente de novo.',
      );
    }
    expected = total;
    const next = part.headers.get('X-Pdf-Next-Offset') ?? '';

    // Cada parte é aberta já aqui, e não só no fim: além de contar os PDFs para
    // o progresso, um ZIP corrompido falha nesta parte, com o número dela.
    const entries = unzipSync(await blobBytes(part.blob));
    for (const [name, content] of Object.entries(entries)) {
      files[uniqueName(files, name)] = content;
    }
    fileCount = Object.keys(files).length;

    onProgress({ done: fileCount, total: Math.max(total, fileCount), parts: parts.length });

    if (next === '') break;

    const nextOffset = Number(next);
    // Um próximo deslocamento que não avança deixaria o laço pedindo a mesma
    // parte para sempre. Melhor parar com uma mensagem do que travar a aba.
    if (!Number.isInteger(nextOffset) || nextOffset <= offset || parts.length >= MAX_ZIP_PARTS) {
      throw new Error('O servidor devolveu as partes do ZIP fora de ordem. Tente baixar de novo.');
    }
    offset = nextOffset;
  }

  const first = parts[0];
  if (!first) throw new Error('Nenhuma parte do ZIP foi recebida.');

  // Conferência final contra o total que o servidor anunciou: uma parte que
  // veio vazia, um cabeçalho de "próxima parte" perdido no caminho (proxy que
  // não repassa cabeçalhos) — qualquer um deles salvaria um ZIP com PDFs a
  // menos, e ninguém conta 500 arquivos para perceber.
  if (fileCount !== expected) {
    throw new Error(
      `O ZIP ficou incompleto: ${fileCount} de ${expected} ${expected === 1 ? 'PDF' : 'PDFs'}. Tente de novo.`,
    );
  }

  if (parts.length === 1) {
    saveBlob(first.blob, first.filename);
  } else {
    const zipped = zipSync(files, { level: 0 });
    saveBlob(new Blob([zipped], { type: 'application/zip' }), first.filename);
  }

  return { files: fileCount };
}
