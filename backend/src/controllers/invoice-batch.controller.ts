import type { FastifyReply, FastifyRequest } from 'fastify';

import { recordAudit } from '../services/audit.service.js';
import {
  buildBatchPdfZip,
  createBatch,
  getBatchDetail,
  listBatches,
  previewBatch,
  processBatch,
  retryBatch,
} from '../services/invoice-batch.service.js';
import { ok } from '../utils/api-response.js';
import { AppError } from '../utils/app-error.js';
import { validate } from '../utils/validate.js';
import {
  batchIdParamSchema,
  batchPdfsQuerySchema,
  createBatchSchema,
  listBatchesQuerySchema,
  previewBatchSchema,
  processBatchSchema,
  retryBatchSchema,
} from '../validators/invoice-batch.validator.js';

/** Lê o usuário da requisição. Inalcançável em rota protegida, mas explícito. */
function requireUser(request: FastifyRequest) {
  const user = request.currentUser;
  if (!user) throw AppError.unauthorized();
  return user;
}

/** POST /api/invoice-batches/preview — não grava nada, por isso sem auditoria. */
export async function previewBatchController(request: FastifyRequest, reply: FastifyReply) {
  const input = validate(previewBatchSchema, request.body);
  const preview = await previewBatch(input);

  return reply.status(200).send(ok(preview));
}

/**
 * POST /api/invoice-batches
 *
 * 201 quando o lote nasce; 200 com `replayed: true` quando a mesma chave de
 * idempotência já tinha criado o MESMO pedido; 409 quando ela criou um lote
 * com outros itens.
 *
 * Sem `recordAudit` aqui, ao contrário do resto da API: a linha `CREATE
 * INVOICE_BATCH` é gravada pelo serviço, na transação do lote (ver o cabeçalho
 * de `invoice-batch.service.ts`). O reenvio não gera linha: nada foi criado.
 */
export async function createBatchController(request: FastifyRequest, reply: FastifyReply) {
  const user = requireUser(request);
  const input = validate(createBatchSchema, request.body);

  const { batch, replayed } = await createBatch(input, user);

  return reply.status(replayed ? 200 : 201).send(ok({ ...batch, replayed }));
}

/** GET /api/invoice-batches */
export async function listBatchesController(request: FastifyRequest, reply: FastifyReply) {
  const { page, pageSize } = validate(listBatchesQuerySchema, request.query);
  const result = await listBatches(page, pageSize);

  return reply.status(200).send(ok(result));
}

/** GET /api/invoice-batches/:id */
export async function getBatchController(request: FastifyRequest, reply: FastifyReply) {
  const { id } = validate(batchIdParamSchema, request.params);
  const batch = await getBatchDetail(id);

  return reply.status(200).send(ok(batch));
}

/**
 * POST /api/invoice-batches/:id/process
 *
 * Uma linha de auditoria por fatura gerada — a mesma ação `CREATE INVOICE` da
 * emissão avulsa, com o lote no metadata —, gravada pelo serviço DENTRO da
 * transação que cria cada fatura: se a chamada cair no meio, as faturas já
 * confirmadas não ficam fora da trilha.
 */
export async function processBatchController(request: FastifyRequest, reply: FastifyReply) {
  const user = requireUser(request);
  const { id } = validate(batchIdParamSchema, request.params);
  // Corpo opcional: sem corpo, vale o padrão de itens por chamada.
  const { maxItems } = validate(processBatchSchema, request.body ?? undefined);

  const progress = await processBatch(id, maxItems, user);

  return reply.status(200).send(ok(progress));
}

/** POST /api/invoice-batches/:id/retry — devolve à fila os itens com erro. */
export async function retryBatchController(request: FastifyRequest, reply: FastifyReply) {
  const user = requireUser(request);
  const { id } = validate(batchIdParamSchema, request.params);
  const { itemIds } = validate(retryBatchSchema, request.body ?? undefined);

  const { progress, retried } = await retryBatch(id, itemIds);

  await recordAudit(user, {
    action: 'UPDATE',
    entity: 'INVOICE_BATCH',
    entityId: progress.batch.id,
    entityLabel: progress.batch.number,
    metadata: { acao: 'repetir falhas', itens: retried },
  });

  return reply.status(200).send(ok(progress));
}

/** Cabeçalhos da paginação do ZIP, que o navegador só expõe se listados. */
const PDF_PAGE_HEADERS = ['X-Pdf-Total', 'X-Pdf-Offset', 'X-Pdf-Next-Offset'];

/**
 * GET /api/invoice-batches/:id/pdfs?offset=0
 *
 * Devolve o ARQUIVO cru (como o PDF avulso), não o envelope. A interface pede
 * as partes em sequência até `X-Pdf-Next-Offset` vir vazio e junta tudo num
 * ZIP só.
 */
export async function batchPdfsController(request: FastifyRequest, reply: FastifyReply) {
  const user = requireUser(request);
  const { id } = validate(batchIdParamSchema, request.params);
  const { offset } = validate(batchPdfsQuerySchema, request.query);

  const zip = await buildBatchPdfZip(id, offset);

  // Cada parte baixada é documento saindo do sistema com dados de clientes —
  // registrada como o PDF avulso.
  await recordAudit(user, {
    action: 'EXPORT',
    entity: 'INVOICE_BATCH',
    entityId: id,
    entityLabel: zip.batchNumber,
    metadata: { formato: 'zip', faturas: zip.count, offset },
  });

  return (
    reply
      .status(200)
      .header('Content-Type', 'application/zip')
      .header('Content-Disposition', `attachment; filename="${zip.filename}"`)
      .header('X-Pdf-Total', String(zip.total))
      .header('X-Pdf-Offset', String(zip.offset))
      .header('X-Pdf-Next-Offset', zip.nextOffset === null ? '' : String(zip.nextOffset))
      // Faturas têm CPF/CNPJ e endereço: nenhum cache intermediário guarda cópia.
      .header('Cache-Control', 'private, no-store')
      .header(
        'Access-Control-Expose-Headers',
        ['Content-Disposition', ...PDF_PAGE_HEADERS].join(', '),
      )
      .send(zip.body)
  );
}
