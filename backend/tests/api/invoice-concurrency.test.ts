import { PrismaClient } from '@prisma/client';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/config/prisma.js';
import { isCheckViolationOn } from '../../src/services/invoice-numbering.js';
import {
  apiCreateClient,
  apiCreateContract,
  apiCreateInvoice,
  body,
  createTestApp,
  createUser,
  isoDaysFromToday,
  isoToday,
  request,
  type TestUser,
} from '../helpers.js';

/**
 * Corridas entre operações na MESMA fatura.
 *
 * Para reproduzir a corrida de forma determinística, uma segunda conexão (um
 * PrismaClient separado, como outro servidor faria) segura a linha da fatura
 * com `FOR UPDATE`. As duas requisições são disparadas em ordem — a segunda só
 * depois de a primeira estar comprovadamente ESPERANDO o bloqueio, conferido
 * em `pg_stat_activity` —, e a linha é solta. O PostgreSQL atende a fila na
 * ordem de chegada: a primeira termina antes de a segunda continuar.
 */

let app: FastifyInstance;
let admin: TestUser;
let clientId: string;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  admin = await createUser(app, { role: 'ADMIN' });
  clientId = (await apiCreateClient(app, admin.token, { name: 'Cliente da Corrida' })).id;
});

/** Quantas conexões deste banco estão paradas esperando um bloqueio. */
async function lockWaiters(): Promise<number> {
  const rows = await prisma.$queryRaw<{ waiting: number }[]>`
    SELECT count(*)::int AS waiting
    FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'
  `;
  return rows[0]?.waiting ?? 0;
}

async function waitForLockWaiters(expected: number): Promise<void> {
  const deadline = Date.now() + 10_000;

  while (Date.now() < deadline) {
    if ((await lockWaiters()) >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  throw new Error(`Esperava ${expected} conexão(ões) aguardando o bloqueio da fatura.`);
}

/**
 * Segura a linha da fatura numa transação de OUTRA conexão enquanto `during`
 * dispara as requisições; solta ao fim e devolve as respostas.
 */
async function withInvoiceLocked(
  invoiceId: string,
  during: () => Promise<Promise<LightMyRequestResponse>[]>,
): Promise<LightMyRequestResponse[]> {
  const locker = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });

  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markLocked!: () => void;
  const locked = new Promise<void>((resolve) => {
    markLocked = resolve;
  });

  const holder = locker.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${invoiceId} FOR UPDATE`;
      markLocked();
      await released;
    },
    { timeout: 30_000, maxWait: 10_000 },
  );

  try {
    await locked;
    const pending = await during();
    release();
    await holder;
    return await Promise.all(pending);
  } finally {
    release();
    await holder.catch(() => undefined);
    await locker.$disconnect();
  }
}

describe('corrida: edição × cancelamento', () => {
  it('trocar a competência enquanto outra pessoa cancela: 200 + 409, nunca 500, e nada gravado na cancelada', async () => {
    const contract = await apiCreateContract(app, admin.token, clientId);
    const invoice = await apiCreateInvoice(app, admin.token, clientId, {
      contractId: contract.id,
      competence: '2026-12',
    });

    const [cancel, edit] = await withInvoiceLocked(invoice.id, async () => {
      const cancelRequest = request(
        app,
        'PATCH',
        `/api/invoices/${invoice.id}/status`,
        admin.token,
        {
          status: 'CANCELLED',
        },
      );
      await waitForLockWaiters(1);

      const editRequest = request(app, 'PUT', `/api/invoices/${invoice.id}`, admin.token, {
        competence: '2027-01',
        amount: '1600.00',
      });
      await waitForLockWaiters(2);

      return [cancelRequest, editRequest];
    });

    expect(cancel!.statusCode, cancel!.body).toBe(200);
    expect(edit!.statusCode, edit!.body).toBe(409);
    expect(body(edit!).error.message).toBe(
      'Esta fatura está cancelada e não pode ser editada. Reabra-a antes de alterar os dados.',
    );

    const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(stored.status).toBe('CANCELLED');
    expect(stored.contractCompetenceKey).toBeNull();
    expect(stored.competence).toBe('2026-12');
    expect(stored.amount.toFixed(2)).toBe('1500.00');
  });

  it('editar só o valor enquanto outra pessoa cancela: a edição não passa por cima do cancelamento', async () => {
    const invoice = await apiCreateInvoice(app, admin.token, clientId, { amount: '1500.00' });

    const [cancel, edit] = await withInvoiceLocked(invoice.id, async () => {
      const cancelRequest = request(
        app,
        'PATCH',
        `/api/invoices/${invoice.id}/status`,
        admin.token,
        {
          status: 'CANCELLED',
        },
      );
      await waitForLockWaiters(1);

      const editRequest = request(app, 'PUT', `/api/invoices/${invoice.id}`, admin.token, {
        amount: '9.99',
      });
      await waitForLockWaiters(2);

      return [cancelRequest, editRequest];
    });

    expect(cancel!.statusCode, cancel!.body).toBe(200);
    expect(edit!.statusCode, edit!.body).toBe(409);

    const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(stored.status).toBe('CANCELLED');
    expect(stored.amount.toFixed(2)).toBe('1500.00');
    expect(
      await prisma.invoiceHistory.count({ where: { invoiceId: invoice.id, action: 'UPDATED' } }),
    ).toBe(0);
  });
});

describe('corrida: exclusão × pagamento', () => {
  it('excluir enquanto um pagamento é lançado: 201 + 409, e o pagamento continua lá', async () => {
    const invoice = await apiCreateInvoice(app, admin.token, clientId, { amount: '500.00' });

    const [payment, removal] = await withInvoiceLocked(invoice.id, async () => {
      const paymentRequest = request(
        app,
        'POST',
        `/api/invoices/${invoice.id}/payments`,
        admin.token,
        {
          amount: '100.00',
          paymentDate: isoToday(),
          paymentMethod: 'PIX',
        },
      );
      await waitForLockWaiters(1);

      const removalRequest = request(app, 'DELETE', `/api/invoices/${invoice.id}`, admin.token);
      await waitForLockWaiters(2);

      return [paymentRequest, removalRequest];
    });

    expect(payment!.statusCode, payment!.body).toBe(201);
    expect(removal!.statusCode, removal!.body).toBe(409);
    expect(await prisma.invoice.count({ where: { id: invoice.id } })).toBe(1);
    expect(await prisma.payment.count({ where: { invoiceId: invoice.id } })).toBe(1);
  });
});

describe('corrida: cancelamento × pagamento', () => {
  it('cancelar enquanto um pagamento é lançado: o pagamento entra e o cancelamento é recusado', async () => {
    const invoice = await apiCreateInvoice(app, admin.token, clientId, { amount: '500.00' });

    const [payment, cancel] = await withInvoiceLocked(invoice.id, async () => {
      const paymentRequest = request(
        app,
        'POST',
        `/api/invoices/${invoice.id}/payments`,
        admin.token,
        {
          amount: '100.00',
          paymentDate: isoToday(),
          paymentMethod: 'PIX',
        },
      );
      await waitForLockWaiters(1);

      const cancelRequest = request(
        app,
        'PATCH',
        `/api/invoices/${invoice.id}/status`,
        admin.token,
        {
          status: 'CANCELLED',
        },
      );
      await waitForLockWaiters(2);

      return [paymentRequest, cancelRequest];
    });

    expect(payment!.statusCode, payment!.body).toBe(201);
    // A regra "fatura com pagamento não se cancela" vale também na corrida:
    // cancelada com dinheiro lançado, o recebido sumiria do faturamento.
    expect(cancel!.statusCode, cancel!.body).toBe(409);

    const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(stored.status).toBe('PENDING');
    expect(await prisma.payment.count({ where: { invoiceId: invoice.id } })).toBe(1);
  });
});

describe('corrida: duas edições de datas', () => {
  it('uma pessoa adia a emissão enquanto outra antecipa o vencimento: 200 + 422, nunca 500', async () => {
    const invoice = await apiCreateInvoice(app, admin.token, clientId, {
      issueDate: isoToday(),
      dueDate: isoDaysFromToday(10),
    });

    // Cada edição, sozinha, é válida contra o que estava gravado. Juntas,
    // deixariam o vencimento antes da emissão (CHECK do banco -> 500).
    const [moveIssue, moveDue] = await withInvoiceLocked(invoice.id, async () => {
      const issueRequest = request(app, 'PUT', `/api/invoices/${invoice.id}`, admin.token, {
        issueDate: isoDaysFromToday(5),
      });
      await waitForLockWaiters(1);

      const dueRequest = request(app, 'PUT', `/api/invoices/${invoice.id}`, admin.token, {
        dueDate: isoDaysFromToday(2),
      });
      await waitForLockWaiters(2);

      return [issueRequest, dueRequest];
    });

    expect(moveIssue!.statusCode, moveIssue!.body).toBe(200);
    expect(moveDue!.statusCode, moveDue!.body).toBe(422);
    expect(body(moveDue!).error.message).toBe(
      'O vencimento não pode ser anterior à data de emissão.',
    );

    const stored = body(await request(app, 'GET', `/api/invoices/${invoice.id}`, admin.token)).data;
    expect(stored.issueDate).toBe(isoDaysFromToday(5));
    expect(stored.dueDate).toBe(isoDaysFromToday(10));
  });
});

describe('corrida: estorno × edição do valor', () => {
  it('estornar enquanto o valor é baixado ao já pago: a situação gravada continua coerente', async () => {
    const invoice = await apiCreateInvoice(app, admin.token, clientId, { amount: '500.00' });
    const paid = await request(app, 'POST', `/api/invoices/${invoice.id}/payments`, admin.token, {
      amount: '200.00',
      paymentDate: isoToday(),
      paymentMethod: 'PIX',
    });
    expect(paid.statusCode, paid.body).toBe(201);
    const payment = await prisma.payment.findFirstOrThrow({ where: { invoiceId: invoice.id } });

    // A edição baixa o valor para os 200 já pagos (quita); o estorno tira
    // justamente esses 200. Qualquer que seja a ordem, o fim precisa fechar:
    // sem pagamento, a fatura não pode constar como paga.
    const [edit, reversal] = await withInvoiceLocked(invoice.id, async () => {
      const editRequest = request(app, 'PUT', `/api/invoices/${invoice.id}`, admin.token, {
        amount: '200.00',
      });
      await waitForLockWaiters(1);

      const reversalRequest = request(
        app,
        'DELETE',
        `/api/invoices/${invoice.id}/payments/${payment.id}`,
        admin.token,
      );
      await waitForLockWaiters(2);

      return [editRequest, reversalRequest];
    });

    expect(edit!.statusCode, edit!.body).toBe(200);
    expect(reversal!.statusCode, reversal!.body).toBe(200);

    const stored = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
      include: { payments: true },
    });
    expect(stored.payments).toHaveLength(0);
    expect(stored.amount.toFixed(2)).toBe('200.00');
    expect(stored.status).toBe('PENDING');
  });
});

describe('isCheckViolationOn', () => {
  it('reconhece a violação do CHECK vinda do ORM e do SQL cru, e só da constraint pedida', async () => {
    const contract = await apiCreateContract(app, admin.token, clientId);
    const invoice = await apiCreateInvoice(app, admin.token, clientId, {
      contractId: contract.id,
      competence: '2026-12',
    });

    // Chave contrato+competência numa fatura cancelada: exatamente o que a
    // corrida gravava antes do bloqueio.
    const viaOrm = await prisma.invoice
      .update({
        where: { id: invoice.id },
        data: { status: 'CANCELLED' },
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(viaOrm, String(viaOrm)).not.toBeNull();
    expect(isCheckViolationOn(viaOrm, 'invoices_contract_competence_key_consistent')).toBe(true);
    expect(isCheckViolationOn(viaOrm, 'invoices_amount_positive')).toBe(false);

    const viaRaw = await prisma.$executeRaw`
      UPDATE invoices SET amount = 0 WHERE id = ${invoice.id}
    `.then(
      () => null,
      (error: unknown) => error,
    );
    expect(viaRaw, String(viaRaw)).not.toBeNull();
    expect(isCheckViolationOn(viaRaw, 'invoices_amount_positive')).toBe(true);
    expect(isCheckViolationOn(viaRaw, 'invoices_contract_competence_key_consistent')).toBe(false);

    expect(isCheckViolationOn(new Error('qualquer'), 'invoices_amount_positive')).toBe(false);
  });
});

describe('violação de CHECK que escape das conferências', () => {
  it('vira 409 com a mensagem de alteração simultânea, nunca 500', async () => {
    const contract = await apiCreateContract(app, admin.token, clientId);
    const invoice = await apiCreateInvoice(app, admin.token, clientId, {
      contractId: contract.id,
      competence: '2026-12',
    });

    // Um erro de CHECK de verdade, produzido pelo banco — o mesmo que a
    // corrida gravava antes do bloqueio.
    const checkError = await prisma.invoice
      .update({ where: { id: invoice.id }, data: { status: 'CANCELLED' } })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(isCheckViolationOn(checkError, 'invoices_contract_competence_key_consistent')).toBe(
      true,
    );

    // Injeta o erro na gravação: é o que aconteceria se alguma corrida ainda
    // não prevista passasse pelas conferências.
    const transaction = vi.spyOn(prisma, '$transaction');
    try {
      const message =
        'A fatura foi alterada por outra pessoa ao mesmo tempo. Recarregue e tente de novo.';

      transaction.mockRejectedValueOnce(checkError);
      const edit = await request(app, 'PUT', `/api/invoices/${invoice.id}`, admin.token, {
        amount: '1600.00',
      });
      expect(edit.statusCode, edit.body).toBe(409);
      expect(body(edit).error.message).toBe(message);

      transaction.mockRejectedValueOnce(checkError);
      const cancel = await request(
        app,
        'PATCH',
        `/api/invoices/${invoice.id}/status`,
        admin.token,
        {
          status: 'CANCELLED',
        },
      );
      expect(cancel.statusCode, cancel.body).toBe(409);
      expect(body(cancel).error.message).toBe(message);
    } finally {
      transaction.mockRestore();
    }

    const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(stored.status).toBe('PENDING');
    expect(stored.amount.toFixed(2)).toBe('1500.00');
  });
});
