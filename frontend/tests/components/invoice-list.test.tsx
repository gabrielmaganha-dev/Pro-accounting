import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { InvoicesListPage } from '@/pages/invoices/InvoicesListPage';
import type { AuthUser } from '@/types/auth';
import type { InvoiceSummaryTotals } from '@/types/invoice';

import { invoiceFixture, paginated } from '../utils/fixtures';
import { EMPLOYEE, renderWithProviders } from '../utils/render';
import { mockApi, ok, settingsResponse, type RouteHandler } from '../utils/server';

/**
 * Listagem de faturas: totais do filtro (GET /invoices/summary, com os MESMOS
 * filtros da lista), filtro de competência e botões conforme o perfil.
 */

const SUMMARY: InvoiceSummaryTotals = {
  counts: { total: 9, pending: 3, overdue: 2, paid: 3, cancelled: 1 },
  amounts: { toReceive: '4500.00', overdue: '1800.50', received: '3200.00', invoiced: '9500.00' },
  referenceDate: '2026-12-21',
};

function renderList(
  route = '/faturas',
  options: { user?: AuthUser; routes?: Record<string, RouteHandler> } = {},
) {
  const api = mockApi({
    'GET /invoices': ok(paginated([invoiceFixture({ competence: '2026-12' })])),
    'GET /invoices/summary': ok(SUMMARY),
    ...options.routes,
  });

  const utils = renderWithProviders(<InvoicesListPage />, {
    route,
    path: '/faturas',
    ...(options.user ? { user: options.user } : {}),
  });

  return { ...utils, ...api };
}

/** O cartão do total: rótulo e valor ficam no mesmo bloco. */
function tile(label: string) {
  return screen.getByText(label).parentElement!.parentElement!;
}

describe('listagem de faturas — totais e competência', () => {
  it('totais vêm do resumo com os mesmos filtros da lista, sem paginação', async () => {
    const { requests } = renderList('/faturas?status=OVERDUE&competence=2026-12&page=2');

    await waitFor(() => expect(tile('A receber')).toHaveTextContent('R$ 4.500,00'));
    expect(tile('A receber')).toHaveTextContent('5 faturas em aberto');
    expect(tile('Vencido')).toHaveTextContent('R$ 1.800,50');
    expect(tile('Vencido')).toHaveTextContent('2 vencidas');
    expect(tile('Recebido')).toHaveTextContent('R$ 3.200,00');
    expect(tile('Recebido')).toHaveTextContent('3 pagas');

    const summary = requests.find((request) => request.path === '/invoices/summary');
    expect(Object.fromEntries(summary!.query)).toEqual({
      status: 'OVERDUE',
      competence: '2026-12',
    });

    const list = requests.find((request) => request.path === '/invoices');
    expect(list?.query.get('competence')).toBe('2026-12');
    expect(list?.query.get('page')).toBe('2');

    // Campo com nome visível ("Competência"), em dois seletores: mês e ano.
    const field = screen.getByRole('group', { name: 'Competência' });
    expect(within(field).getByRole('combobox', { name: 'Competência — mês' })).toHaveValue('12');
    expect(within(field).getByRole('combobox', { name: 'Competência — ano' })).toHaveValue('2026');
    expect(screen.getByText('Competência', { selector: 'span' })).toBeVisible();
    // A competência da fatura aparece junto do contrato.
    expect(screen.getByText(/Avulsa · 12\/2026/)).toBeInTheDocument();
  });

  it('trocar a competência refaz lista e totais com o novo filtro, voltando à página 1', async () => {
    const { requests, user } = renderList('/faturas?page=3');
    const year = new Date().getFullYear();

    // Só o mês: o ano corrente entra sozinho, e o filtro já vale.
    await user.selectOptions(
      await screen.findByRole('combobox', { name: 'Competência — mês' }),
      '11',
    );

    await waitFor(() =>
      expect(
        requests.some(
          (request) =>
            request.path === '/invoices/summary' &&
            request.query.get('competence') === `${year}-11`,
        ),
      ).toBe(true),
    );
    const list = requests.filter((request) => request.path === '/invoices').at(-1);
    expect(list?.query.get('competence')).toBe(`${year}-11`);
    expect(list?.query.get('page')).toBe('1');
    expect(screen.getByRole('combobox', { name: 'Competência — ano' })).toHaveValue(String(year));
  });

  it('o campo não se apaga no meio da escolha (ano sem mês) e "Limpar" tira o filtro', async () => {
    const { requests, user } = renderList('/faturas?competence=2026-12');

    const month = await screen.findByRole('combobox', { name: 'Competência — mês' });
    await waitFor(() => expect(month).toHaveValue('12'));

    await user.click(screen.getByRole('button', { name: 'Limpar competência' }));

    await waitFor(() =>
      expect(requests.filter((request) => request.path === '/invoices').at(-1)?.query.has(
        'competence',
      )).toBe(false),
    );
    expect(month).toHaveValue('');

    // Escolher o ano primeiro deixa o campo pela metade — sem filtro ainda,
    // mas com o ano escolhido na tela, à espera do mês.
    const year = screen.getByRole('combobox', { name: 'Competência — ano' });
    const before = requests.length;
    await user.selectOptions(year, String(new Date().getFullYear()));
    expect(year).toHaveValue(String(new Date().getFullYear()));
    expect(requests.slice(before).some((request) => request.query.has('competence'))).toBe(false);
  });
});

describe('listagem de faturas — botões por perfil', () => {
  it('administrador vê Nova fatura, Gerar em lote e Lotes emitidos', async () => {
    renderList();

    expect(await screen.findByRole('link', { name: /Gerar faturas em lote/ })).toHaveAttribute(
      'href',
      '/faturas/lote/novo',
    );
    expect(screen.getByRole('link', { name: /Lotes emitidos/ })).toHaveAttribute(
      'href',
      '/faturas/lotes',
    );
    expect(screen.getByRole('link', { name: /Nova fatura/ })).toHaveAttribute(
      'href',
      '/faturas/nova',
    );
  });

  it('funcionário com permissão emite, mas não vê nada de lote', async () => {
    renderList('/faturas', { user: EMPLOYEE });

    expect(await screen.findByRole('link', { name: /Nova fatura/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Gerar faturas em lote/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Lotes emitidos/ })).not.toBeInTheDocument();
  });

  it('funcionário sem permissão de emitir não vê Nova fatura nem Editar', async () => {
    renderList('/faturas', {
      user: EMPLOYEE,
      routes: { 'GET /settings': ok(settingsResponse({ employeesCanIssueInvoices: false })) },
    });

    // A linha carregou (o PDF continua disponível para consulta)…
    expect(
      await screen.findByRole('button', { name: 'Fatura FAT-2026-00001 em PDF' }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: /Nova fatura/ })).not.toBeInTheDocument(),
    );
    // …mas sem os caminhos de emissão e edição.
    expect(screen.queryByRole('link', { name: 'Editar fatura' })).not.toBeInTheDocument();
  });
});
