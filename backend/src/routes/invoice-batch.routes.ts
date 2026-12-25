import type { FastifyInstance } from 'fastify';

import {
  batchPdfsController,
  createBatchController,
  getBatchController,
  listBatchesController,
  previewBatchController,
  processBatchController,
  retryBatchController,
} from '../controllers/invoice-batch.controller.js';

/**
 * Emissão de faturas em lote — SOMENTE ADMIN, em todas as rotas.
 *
 * Um lote emite dezenas ou centenas de cobranças de uma vez: é decisão de
 * gestão, não de atendimento. O funcionário continua emitindo a fatura avulsa
 * (quando o administrador permite) e enxerga as faturas que o lote gerou na
 * listagem comum.
 */
export async function invoiceBatchRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/invoice-batches/preview',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    previewBatchController,
  );

  app.post(
    '/invoice-batches',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    createBatchController,
  );

  app.get(
    '/invoice-batches',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    listBatchesController,
  );

  app.get(
    '/invoice-batches/:id',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    getBatchController,
  );

  app.post(
    '/invoice-batches/:id/process',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    processBatchController,
  );

  app.post(
    '/invoice-batches/:id/retry',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    retryBatchController,
  );

  app.get(
    '/invoice-batches/:id/pdfs',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    batchPdfsController,
  );
}
