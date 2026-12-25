import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { settingsKeys } from '@/hooks/use-settings';
import { InvoiceDetailPage } from '@/pages/invoices/InvoiceDetailPage';
import { SettingsPage } from '@/pages/settings/SettingsPage';
import type { AuthUser } from '@/types/auth';
import type { Invoice, InvoicePix } from '@/types/invoice';

import { invoiceFixture } from '../utils/fixtures';
import { EMPLOYEE, renderWithProviders } from '../utils/render';
import { fail, mockApi, ok, settingsResponse, type RouteHandler } from '../utils/server';

/**
 * Pix estático na interface: o cartão da ficha da fatura (QR, copia e cola,
 * valor do saldo) e a aba de configuração. O BR Code em si — CRC, valor,
 * leitura do QR — é conferido nos testes do backend.
 */

const BR_CODE =
  '00020126580014br.gov.bcb.pix0114112223330001810218Fatura FAT-2026-0000152040000530398654071500.005802BR5917ESCRITORIO MODELO6009SAO PAULO62290525FAT202600001630445B2';

const PIX: InvoicePix = {
  available: true,
  mode: 'STATIC',
  confirmation: 'MANUAL',
  brCode: BR_CODE,
  qrCodeDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  amount: '1500.00',
  invoiceAmount: '1500.00',
  partial: false,
  merchantName: 'ESCRITORIO MODELO',
  merchantCity: 'SAO PAULO',
  keyType: 'CNPJ',
  key: '11222333000181',
  txid: 'FAT202600001',
  invoiceNumber: 'FAT-2026-00001',
  dueDate: '2026-09-30',
};

function renderDetail(
  options: {
    invoice?: Invoice;
    pix?: RouteHandler;
    user?: AuthUser;
    settings?: RouteHandler;
    routes?: Record<string, RouteHandler>;
  } = {},
) {
  const api = mockApi({
    'GET /invoices/inv-1': ok(options.invoice ?? invoiceFixture()),
    'GET /invoices/inv-1/pix': options.pix ?? ok(PIX),
    ...(options.settings ? { 'GET /settings': options.settings } : {}),
    ...options.routes,
  });

  const utils = renderWithProviders(<InvoiceDetailPage />, {
    route: '/faturas/inv-1',
    path: '/faturas/:id',
    ...(options.user ? { user: options.user } : {}),
  });

  return { ...utils, ...api };
}

describe('cartão "Pagar com Pix" na ficha da fatura', () => {
  it('mostra QR, valor, recebedor e copia o código para a área de transferência', async () => {
    const { user } = renderDetail();

    const code = await screen.findByLabelText('Pix Copia e Cola');
    expect(code).toHaveValue(BR_CODE);
    expect(code).toHaveAttribute('readonly');
    expect(
      screen.getByRole('img', { name: /QR Code Pix da fatura FAT-2026-00001/ }),
    ).toHaveAttribute('src', PIX.qrCodeDataUrl);
    expect(screen.getByText('ESCRITORIO MODELO')).toBeInTheDocument();
    expect(screen.getByText('CNPJ 11.222.333/0001-81')).toBeInTheDocument();
    expect(screen.getByText('FAT202600001')).toBeInTheDocument();
    expect(screen.getByText(/o pagamento não é confirmado automaticamente/)).toBeInTheDocument();

    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    await user.click(screen.getByRole('button', { name: 'Copiar código' }));

    expect(writeText).toHaveBeenCalledWith(BR_CODE);
    expect(await screen.findByText('Código Pix copiado.')).toBeInTheDocument();
  });

  it('pagamento parcial: o QR cobra o saldo e o valor de face aparece junto', async () => {
    renderDetail({ pix: ok({ ...PIX, amount: '600.00', partial: true }) });

    expect(await screen.findByText('Valor (saldo em aberto)')).toBeInTheDocument();
    expect(screen.getByText(/Valor da fatura R\$\s1\.500,00/)).toBeInTheDocument();
  });

  it('Pix não configurado: mostra a mensagem e leva o administrador às configurações', async () => {
    const message =
      'O recebimento por Pix ainda não foi configurado. Um administrador pode cadastrar a chave em Configurações → Pix.';
    renderDetail({
      pix: ok({ available: false, mode: 'STATIC', reason: 'NOT_CONFIGURED', message }),
    });

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Configurações → Pix' })).toHaveAttribute(
      'href',
      '/configuracoes?aba=pix',
    );
    expect(screen.queryByRole('button', { name: 'Copiar código' })).not.toBeInTheDocument();
  });

  it('funcionário vê a mensagem, mas sem o atalho para configurar', async () => {
    renderDetail({
      user: EMPLOYEE,
      pix: ok({
        available: false,
        mode: 'STATIC',
        reason: 'DISABLED',
        message: 'O Pix está desativado nas configurações.',
      }),
    });

    expect(await screen.findByText('O Pix está desativado nas configurações.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Configurações → Pix' })).not.toBeInTheDocument();
  });

  it('fatura paga: mostra o motivo de não haver Pix', async () => {
    renderDetail({
      invoice: invoiceFixture({ status: 'PAID', paidAmount: '1500.00', outstanding: '0.00' }),
      pix: ok({
        available: false,
        mode: 'STATIC',
        reason: 'PAID',
        message: 'Fatura paga — não há valor a cobrar.',
      }),
    });

    expect(await screen.findByText('Fatura paga — não há valor a cobrar.')).toBeInTheDocument();
  });

  it('nova busca que falha (ex.: depois de um pagamento) mostra o erro, nunca o QR antigo', async () => {
    let pixCalls = 0;
    const { queryClient } = renderDetail({
      pix: () => {
        pixCalls += 1;
        return pixCalls === 1 ? ok(PIX) : fail(500, 'INTERNAL_ERROR', 'Erro interno do servidor.');
      },
    });

    expect(await screen.findByLabelText('Pix Copia e Cola')).toHaveValue(BR_CODE);

    // O mesmo que acontece ao registrar ou estornar um pagamento.
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['invoices', 'pix'] });
    });

    expect(await screen.findByText('Não foi possível gerar o Pix')).toBeInTheDocument();
    expect(screen.queryByLabelText('Pix Copia e Cola')).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /QR Code Pix/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copiar código' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tentar novamente' })).toBeInTheDocument();
  });

  it('enquanto o valor novo não chega, o código antigo some: "Atualizando o Pix…"', async () => {
    let pixCalls = 0;
    const { queryClient } = renderDetail({
      pix: () => {
        pixCalls += 1;
        return pixCalls === 1
          ? ok(PIX)
          : { ...ok({ ...PIX, amount: '600.00', partial: true }), delayMs: 150 };
      },
    });

    expect(await screen.findByLabelText('Pix Copia e Cola')).toHaveValue(BR_CODE);

    act(() => {
      void queryClient.invalidateQueries({ queryKey: ['invoices', 'pix'] });
    });

    expect(await screen.findByText('Atualizando o Pix…')).toBeInTheDocument();
    expect(screen.queryByLabelText('Pix Copia e Cola')).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /QR Code Pix/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copiar código' })).not.toBeInTheDocument();

    // Chegou: o cartão volta, já com o saldo novo.
    expect(await screen.findByText('Valor (saldo em aberto)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copiar código' })).toBeInTheDocument();
  });
});

describe('ficha da fatura — competência, lote, destinatário e permissões', () => {
  it('mostra competência e o link do lote', async () => {
    renderDetail({
      invoice: invoiceFixture({
        competence: '2026-12',
        batch: { id: 'b-1', number: 'LOTE-2026-0001' },
      }),
    });

    expect(await screen.findByText('12/2026')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'LOTE-2026-0001' })).toHaveAttribute(
      'href',
      '/faturas/lotes/b-1',
    );
  });

  it('funcionário vê o número do lote como texto: a tela do lote é só do administrador', async () => {
    renderDetail({
      user: EMPLOYEE,
      invoice: invoiceFixture({ batch: { id: 'b-1', number: 'LOTE-2026-0001' } }),
    });

    expect(await screen.findByText('LOTE-2026-0001')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'LOTE-2026-0001' })).not.toBeInTheDocument();
  });

  it('funcionário sem permissão de baixa é orientado a pedir a um administrador', async () => {
    const { user } = renderDetail({
      user: EMPLOYEE,
      settings: ok(settingsResponse({ employeesCanRegisterPayments: false })),
      routes: { 'GET /invoices/inv-1/payments': ok([]) },
    });

    // "Editar" só aparece com as configurações carregadas, e a nota só com o
    // Pix carregado: espera os dois para olhar o estado final.
    expect(await screen.findByRole('link', { name: 'Editar' })).toBeInTheDocument();
    expect(await screen.findByLabelText('Pix Copia e Cola')).toBeInTheDocument();
    expect(
      screen.getByText(/peça a um administrador para registrar o pagamento/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/registre o pagamento em 'Registrar pagamento'/)).toBeNull();

    await user.click(screen.getByRole('tab', { name: /Pagamentos/ }));

    expect(
      await screen.findByText(
        'Quando o valor entrar, peça a um administrador para registrar o pagamento.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Use o botão "Registrar pagamento"/)).toBeNull();
  });

  it('quem pode dar baixa continua orientado a usar "Registrar pagamento"', async () => {
    const { user } = renderDetail({ routes: { 'GET /invoices/inv-1/payments': ok([]) } });

    expect(
      await screen.findByText(/registre o pagamento em 'Registrar pagamento'/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: /Pagamentos/ }));
    expect(
      await screen.findByText('Use o botão "Registrar pagamento" quando o valor entrar.'),
    ).toBeInTheDocument();
  });

  it('destinatário na emissão vem do snapshot, com aviso quando o cadastro mudou', async () => {
    const base = invoiceFixture();
    const { user } = renderDetail({
      invoice: {
        ...base,
        client: { ...base.client, name: 'Padaria Pão Quente Comércio de Pães Ltda' },
      },
    });

    await user.click(await screen.findByRole('tab', { name: /Cliente e contrato/ }));

    const card = (await screen.findByText('Destinatário na emissão')).closest(
      '.rounded-lg',
    ) as HTMLElement;
    expect(within(card).getByText('Padaria Pão Quente Ltda')).toBeInTheDocument();
    expect(within(card).getByText(/Avenida Paulista, 1000/)).toBeInTheDocument();
    expect(
      within(card).getByText(/cadastro atual do cliente mudou depois da emissão/),
    ).toBeInTheDocument();
  });

  it('sem divergência, o aviso não aparece', async () => {
    const { user } = renderDetail();

    await user.click(await screen.findByRole('tab', { name: /Cliente e contrato/ }));

    expect(await screen.findByText('Destinatário na emissão')).toBeInTheDocument();
    expect(screen.queryByText(/cadastro atual do cliente mudou/)).not.toBeInTheDocument();
  });

  it('funcionário sem permissão não vê "Registrar pagamento" nem "Editar"', async () => {
    renderDetail({
      user: EMPLOYEE,
      settings: ok(
        settingsResponse({ employeesCanIssueInvoices: false, employeesCanRegisterPayments: false }),
      ),
    });

    expect(await screen.findByLabelText('Pix Copia e Cola')).toBeInTheDocument();
    // As configurações chegam depois da fatura: espera o estado final.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Registrar pagamento/ })).not.toBeInTheDocument(),
    );
    expect(screen.queryByRole('link', { name: 'Editar' })).not.toBeInTheDocument();
  });

  it('funcionário com permissão vê os dois botões', async () => {
    renderDetail({ user: EMPLOYEE });

    expect(await screen.findByRole('button', { name: /Registrar pagamento/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Editar' })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Configurações → Pix e Permissões
// ---------------------------------------------------------------------------

function renderSettings(tab: 'pix' | 'permissions', user?: AuthUser) {
  return renderWithProviders(<SettingsPage />, {
    route: `/configuracoes?aba=${tab}`,
    ...(user ? { user } : {}),
  });
}

describe('Configurações → Pix', () => {
  it('configurações que não carregam: erro com "Tentar novamente", e a aba abre depois', async () => {
    let attempts = 0;
    mockApi({
      'GET /settings': () => {
        attempts += 1;
        return attempts === 1
          ? fail(400, 'BAD_REQUEST', 'Falha simulada.')
          : ok(settingsResponse());
      },
    });
    const { user } = renderSettings('pix');

    await user.click(await screen.findByRole('button', { name: 'Tentar novamente' }));

    expect(
      await screen.findByRole('checkbox', { name: /Mostrar o Pix nas faturas/ }),
    ).toBeInTheDocument();
  });

  it('atualização em segundo plano que falha não apaga o que está sendo digitado', async () => {
    let attempts = 0;
    mockApi({
      'GET /settings': () => {
        attempts += 1;
        return attempts === 1
          ? ok(settingsResponse())
          : fail(400, 'BAD_REQUEST', 'Falha simulada.');
      },
    });
    const { user, queryClient } = renderSettings('pix');

    await user.type(await screen.findByLabelText('Beneficiário'), 'Escritorio Modelo');
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: settingsKeys.all });
      // O React Query avisa a tela num timer: sem esta volta, a conferência
      // abaixo olharia a tela de antes da falha e passaria sempre.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(attempts).toBe(2);
    expect(screen.getByLabelText('Beneficiário')).toHaveValue('Escritorio Modelo');
    expect(screen.queryByText('Não foi possível carregar as configurações')).not.toBeInTheDocument();
  });

  it('valida antes de enviar (obrigatórios ao ligar, limite do beneficiário) e envia o que vale', async () => {
    const { requests } = mockApi({
      'PUT /settings/pix': (request) =>
        ok({ ...settingsResponse().settings, pixEnabled: true, ...(request.body as object) }),
    });
    const { user } = renderSettings('pix');

    await user.click(await screen.findByRole('checkbox', { name: /Mostrar o Pix nas faturas/ }));
    await user.click(screen.getByRole('button', { name: 'Salvar Pix' }));

    expect(screen.getByText('Selecione o tipo da chave para ligar o Pix.')).toBeInTheDocument();
    expect(
      screen.getByText('Informe o nome do beneficiário para ligar o Pix.'),
    ).toBeInTheDocument();

    await user.click(screen.getByLabelText('Tipo de chave'));
    await user.click(await screen.findByRole('option', { name: 'CNPJ' }));

    const key = screen.getByLabelText('Chave Pix');
    await user.type(key, '11222333000181');
    expect(key).toHaveValue('11.222.333/0001-81');

    // O limite conta o texto SEM acento, que é o que vai no QR Code.
    const name = screen.getByLabelText('Beneficiário');
    await user.type(name, 'Escritório Contábil Modelo Assessoria');
    expect(screen.getByText('37/25')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Cidade'), 'São Paulo');
    await user.click(screen.getByRole('button', { name: 'Salvar Pix' }));

    expect(
      screen.getByText('Máximo de 25 caracteres (sem acentos), como exige o Pix. Abrevie.'),
    ).toBeInTheDocument();
    expect(requests.some((request) => request.method === 'PUT')).toBe(false);

    await user.clear(name);
    await user.type(name, 'Escritório Modelo');
    expect(screen.getByText('ESCRITORIO MODELO')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Salvar Pix' }));

    expect(await screen.findByText('Pix salvo e ligado.')).toBeInTheDocument();
    expect(requests.find((request) => request.method === 'PUT')?.body).toEqual({
      enabled: true,
      keyType: 'CNPJ',
      key: '11222333000181',
      merchantName: 'Escritório Modelo',
      merchantCity: 'São Paulo',
    });
  });

  it('recusa da API (422) aparece no campo', async () => {
    mockApi({
      'GET /settings': ok(
        settingsResponse({
          pixKeyType: 'EMAIL',
          pixKey: 'financeiro@escritorio.com.br',
          pixMerchantName: 'ESCRITORIO MODELO',
          pixMerchantCity: 'SAO PAULO',
        }),
      ),
      'PUT /settings/pix': fail(
        422,
        'VALIDATION_ERROR',
        'Use letras ou números no nome da cidade.',
        [{ field: 'merchantCity', message: 'Use letras ou números no nome da cidade.' }],
      ),
    });
    const { user } = renderSettings('pix');

    expect(await screen.findByLabelText('Chave Pix')).toHaveValue('financeiro@escritorio.com.br');
    await user.click(screen.getByRole('button', { name: 'Salvar Pix' }));

    expect(await screen.findByText('Use letras ou números no nome da cidade.')).toBeInTheDocument();
  });

  it('funcionário consulta em modo leitura, sem botão de salvar', async () => {
    mockApi({});
    renderSettings('pix', EMPLOYEE);

    expect(await screen.findByText(/só administradores podem alterá-las/)).toBeInTheDocument();
    expect(screen.getByLabelText('Beneficiário')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Salvar Pix' })).not.toBeInTheDocument();
    expect(screen.getByText(/Pix estático — sem integração com banco/)).toBeInTheDocument();
  });
});

describe('Configurações → Permissões', () => {
  it('administrador desliga o registro de pagamentos do funcionário', async () => {
    const { requests } = mockApi({
      'PUT /settings/permissions': (request) =>
        ok({ ...settingsResponse().settings, ...(request.body as object) }),
    });
    const { user } = renderSettings('permissions');

    await user.click(await screen.findByRole('checkbox', { name: /Registrar pagamentos/ }));
    await user.click(screen.getByRole('button', { name: 'Salvar permissões' }));

    expect(await screen.findByText('Permissões salvas.')).toBeInTheDocument();
    expect(requests.find((request) => request.method === 'PUT')?.body).toEqual({
      employeesCanIssueInvoices: true,
      employeesCanRegisterPayments: false,
    });
  });
});
