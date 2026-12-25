import { afterAll, beforeEach } from 'vitest';

import { prisma } from '../../src/config/prisma.js';

/**
 * Cada teste começa com o banco vazio.
 *
 * Isolamento total custa alguns milissegundos por teste, mas elimina a classe
 * de falha mais cara de depurar numa suíte: o teste que passa sozinho e falha
 * quando roda depois de outro que deixou dados para trás.
 */
beforeEach(async () => {
  await prisma.$executeRawUnsafe(
    // `settings` entra para que um teste que desliga o Pix ou restringe as
    // permissões do funcionário não vaze para o arquivo seguinte. A linha é
    // recriada com os padrões na primeira leitura (`getSettings` faz upsert).
    'TRUNCATE TABLE invoice_batch_items, invoice_batches, payments, invoice_history, invoices, contracts, client_history, clients, users, settings CASCADE',
  );
});

afterAll(async () => {
  await prisma.$disconnect();
});
