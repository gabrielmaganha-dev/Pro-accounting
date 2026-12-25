import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { InvoiceFormPage } from '@/pages/invoices/InvoiceFormPage';

import { clientDetailFixture, invoiceFixture, paginated } from '../utils/fixtures';
import { EMPLOYEE, renderWithProviders } from '../utils/render';
import { fail, mockApi, ok, settingsResponse } from '../utils/server';

/**
 * Competência no formulário da fatura avulsa: vai no corpo, e a recusa por
 * competência já faturada (409) aparece no próprio campo, não só num aviso
 * que some em segundos.
 */

const CONFLICT =
  'Já existe a fatura "FAT-2026-00012" para o contrato "CT-2026-0001" na competência 12/2026. Cancele-a antes de emitir outra.';

describe('fatura avulsa — competência', () => {
  it('envia a competência e mostra o 409 de competência duplicada no campo', async () => {
    const { requests } = mockApi({
      'GET /invoices/next-number': ok({ number: 'FAT-2026-00013' }),
      'GET /clients': ok(paginated([clientDetailFixture()])),
      'GET /contracts': ok(paginated([])),
      'POST /invoices': fail(409, 'CONFLICT', CONFLICT),
    });
    const { user } = renderWithProviders(<InvoiceFormPage />, {
      route: '/faturas/nova',
      path: '/faturas/nova',
    });

    await waitFor(() => expect(screen.getByLabelText('Número *')).toHaveValue('FAT-2026-00013'));
    await user.click(await screen.findByRole('button', { name: /Padaria Pão Quente Ltda/ }));
    await user.type(screen.getByLabelText('Valor *'), '150000');
    fireEvent.change(screen.getByLabelText('Vencimento *'), { target: { value: '2027-01-10' } });

    // Mês e ano em seletores — nada de digitar "12/2026" num campo de texto.
    const year = String(new Date().getFullYear());
    const month = screen.getByRole('combobox', { name: 'Competência — mês' });
    await user.selectOptions(month, '12');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Competência — ano' }), year);

    await user.click(screen.getByRole('button', { name: /emitir fatura/i }));

    await waitFor(() => expect(month).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getAllByText(CONFLICT).length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Número *')).not.toHaveAttribute('aria-invalid', 'true');

    expect(requests.find((request) => request.method === 'POST')?.body).toMatchObject({
      competence: `${year}-12`,
      amount: '1500.00',
    });
  });

  it('edição: mostra a competência gravada e "Limpar" envia null', async () => {
    const { requests } = mockApi({
      'GET /invoices/inv-1': ok(
        invoiceFixture({ competence: '2026-12', issueDate: '2026-12-01', dueDate: '2027-01-10' }),
      ),
      'GET /clients': ok(paginated([clientDetailFixture()])),
      'GET /contracts': ok(paginated([])),
      'PUT /invoices/inv-1': (request) => ok(invoiceFixture(request.body as object)),
    });
    const { user } = renderWithProviders(<InvoiceFormPage />, {
      route: '/faturas/inv-1/editar',
      path: '/faturas/:id/editar',
    });

    const month = await screen.findByRole('combobox', { name: 'Competência — mês' });
    expect(month).toHaveValue('12');
    expect(screen.getByRole('combobox', { name: 'Competência — ano' })).toHaveValue('2026');

    await user.click(screen.getByRole('button', { name: 'Limpar competência' }));
    expect(month).toHaveValue('');
    await user.click(screen.getByRole('button', { name: /salvar/i }));

    await waitFor(() => expect(requests.some((request) => request.method === 'PUT')).toBe(true));
    expect(requests.find((request) => request.method === 'PUT')?.body).toMatchObject({
      competence: null,
    });
  });

  it('sem competência, envia null', async () => {
    const { requests } = mockApi({
      'GET /invoices/next-number': ok({ number: 'FAT-2026-00013' }),
      'GET /clients': ok(paginated([clientDetailFixture()])),
      'GET /contracts': ok(paginated([])),
      'POST /invoices': fail(500, 'INTERNAL_ERROR', 'Erro interno do servidor.'),
    });
    const { user } = renderWithProviders(<InvoiceFormPage />, {
      route: '/faturas/nova',
      path: '/faturas/nova',
    });

    await waitFor(() => expect(screen.getByLabelText('Número *')).toHaveValue('FAT-2026-00013'));
    await user.click(await screen.findByRole('button', { name: /Padaria Pão Quente Ltda/ }));
    await user.type(screen.getByLabelText('Valor *'), '50000');
    fireEvent.change(screen.getByLabelText('Vencimento *'), { target: { value: '2027-01-10' } });
    await user.click(screen.getByRole('button', { name: /emitir fatura/i }));

    await waitFor(() => expect(requests.some((request) => request.method === 'POST')).toBe(true));
    expect(requests.find((request) => request.method === 'POST')?.body).toMatchObject({
      competence: null,
    });
  });

  it('funcionário sem permissão de emitir vê o motivo em vez do formulário', async () => {
    const { requests } = mockApi({
      'GET /settings': ok(settingsResponse({ employeesCanIssueInvoices: false })),
      'GET /invoices/next-number': ok({ number: 'FAT-2026-00013' }),
      'GET /contracts': ok(paginated([])),
    });
    renderWithProviders(<InvoiceFormPage />, {
      route: '/faturas/nova',
      path: '/faturas/nova',
      user: EMPLOYEE,
    });

    expect(
      await screen.findByText(/restringiu a emissão e a edição de faturas a administradores/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /emitir fatura/i })).not.toBeInTheDocument();
    expect(requests.some((request) => request.method === 'POST')).toBe(false);
  });

  it('funcionário com as configurações fora do ar vê o erro e "tentar de novo", não um esqueleto eterno', async () => {
    let settingsCalls = 0;
    mockApi({
      'GET /settings': () => {
        settingsCalls += 1;
        return settingsCalls === 1
          ? fail(500, 'INTERNAL_ERROR', 'Erro interno do servidor.')
          : ok(settingsResponse());
      },
      'GET /invoices/next-number': ok({ number: 'FAT-2026-00013' }),
      'GET /clients': ok(paginated([clientDetailFixture()])),
      'GET /contracts': ok(paginated([])),
    });
    const { user } = renderWithProviders(<InvoiceFormPage />, {
      route: '/faturas/nova',
      path: '/faturas/nova',
      user: EMPLOYEE,
    });

    expect(
      await screen.findByText('Não foi possível verificar suas permissões'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /emitir fatura/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Tentar novamente' }));

    expect(await screen.findByRole('button', { name: /emitir fatura/i })).toBeInTheDocument();
  });
});
