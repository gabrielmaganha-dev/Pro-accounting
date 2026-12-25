import { act, screen, waitFor, within } from '@testing-library/react';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InvoiceBatchDetailPage } from '@/pages/invoices/InvoiceBatchDetailPage';
import { InvoiceBatchNewPage } from '@/pages/invoices/InvoiceBatchNewPage';
import type { AuthUser } from '@/types/auth';
import type {
  BatchDetail,
  BatchItem,
  BatchPreview,
  BatchPreviewItem,
  BatchSummary,
} from '@/types/invoice-batch';

import { clientDetailFixture, paginated } from '../utils/fixtures';
import { EMPLOYEE, renderWithProviders } from '../utils/render';
import { fail, mockApi, ok, type MockRequest, type RouteHandler } from '../utils/server';

/**
 * Emissão em lote na interface: prévia editável, confirmação com chave de
 * idempotência e a tela que gera as faturas chamando `/process` em laço. As
 * regras (elegibilidade, duplicidade, concorrência) são conferidas nos testes
 * do backend; aqui o que importa é o que a pessoa vê e o que é enviado.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function previewItem(overrides: Partial<BatchPreviewItem> = {}): BatchPreviewItem {
  return {
    contractId: 'ct-1',
    contractNumber: 'CT-2026-0001',
    serviceType: 'Contabilidade mensal',
    clientId: 'c-1',
    clientName: 'Padaria Pão Quente Ltda',
    clientDocument: '11222333000181',
    amount: '1500.00',
    description: 'Contabilidade mensal — competência 12/2026',
    dueDate: '2027-01-10',
    alreadyInvoiced: null,
    possibleDuplicate: null,
    warnings: [],
    ...overrides,
  };
}

const PREVIEW: BatchPreview = {
  competence: '2026-12',
  issueDate: '2026-12-21',
  items: [
    previewItem(),
    previewItem({
      contractId: 'ct-2',
      contractNumber: 'CT-2026-0002',
      clientId: 'c-2',
      clientName: 'Mercado Bom Preço',
      clientDocument: '12345678000195',
      amount: '800.50',
      dueDate: '2027-01-15',
    }),
    previewItem({
      contractId: 'ct-3',
      contractNumber: 'CT-2026-0003',
      clientId: 'c-3',
      clientName: 'Oficina Rápida',
      amount: '999.99',
      alreadyInvoiced: { invoiceId: 'inv-7', number: 'FAT-2026-00007' },
    }),
  ],
  totals: { count: 2, amount: '2300.50' },
  truncated: false,
  remaining: 0,
};

/** Rotas dos seletores de cliente e contrato, que buscam ao abrir a página. */
const PICKER_ROUTES: Record<string, RouteHandler> = {
  'GET /clients': ok(paginated([])),
  'GET /contracts': ok(paginated([])),
};

function renderNewBatch(user?: AuthUser) {
  return renderWithProviders(<InvoiceBatchNewPage />, {
    route: '/faturas/lote/novo',
    path: '/faturas/lote/novo',
    ...(user ? { user } : {}),
  });
}

function row(name: RegExp) {
  return screen.getByRole('row', { name });
}

function footer() {
  return screen.getByTestId('batch-footer');
}

describe('nova emissão em lote — prévia e totais', () => {
  it('carrega a prévia, bloqueia o já faturado e soma só as selecionadas, em centavos', async () => {
    const { requests } = mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok(PREVIEW),
    });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });

    const previewRequest = requests.find((request) => request.path === '/invoice-batches/preview');
    expect(previewRequest?.body).toMatchObject({ dueDateMode: 'CONTRACT_DAY', description: null });
    expect((previewRequest?.body as { competence: string }).competence).toMatch(/^\d{4}-\d{2}$/);

    // Já faturado: sem caixa nem campos (nada ali é editável), com a fatura existente.
    const blocked = row(/Oficina/);
    expect(within(blocked).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(within(blocked).queryByRole('textbox')).not.toBeInTheDocument();
    expect(
      within(blocked).getByRole('link', { name: 'Já faturado (FAT-2026-00007)' }),
    ).toHaveAttribute('href', '/faturas/inv-7');

    // 1.500,00 + 800,50 — o 999,99 do já faturado fica de fora.
    expect(footer()).toHaveTextContent('2 faturas · Total R$ 2.300,50');

    await user.click(within(row(/Mercado/)).getByRole('checkbox'));
    expect(footer()).toHaveTextContent('1 fatura · Total R$ 1.500,00');

    // Editar o valor muda o total na hora.
    const amount = within(row(/Padaria/)).getByLabelText(/Valor —/);
    await user.clear(amount);
    await user.type(amount, '200010');
    expect(amount).toHaveValue('2.000,10');
    expect(footer()).toHaveTextContent('1 fatura · Total R$ 2.000,10');

    // "Selecionar todos" marca de novo o que dá — nunca o já faturado.
    await user.click(screen.getByRole('checkbox', { name: 'Selecionar todos' }));
    expect(footer()).toHaveTextContent('2 faturas · Total R$ 2.800,60');
    // Havendo o que emitir, o aviso de "tudo faturado" não aparece.
    expect(screen.queryByText(/Nenhuma fatura a emitir/)).not.toBeInTheDocument();
  });

  it('linha com aviso começa desmarcada, mostrando o aviso', async () => {
    mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok({
        ...PREVIEW,
        items: [previewItem({ warnings: ['Vencimento anterior à emissão.'] })],
      }),
    });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));

    const warned = await screen.findByRole('row', { name: /Padaria/ });
    expect(within(warned).getByRole('checkbox')).not.toBeChecked();
    expect(within(warned).getByText('Vencimento anterior à emissão.')).toBeInTheDocument();
    expect(footer()).toHaveTextContent('0 faturas · Total R$ 0,00');
  });

  it('acima do limite: diz quantas cobranças ficaram para o próximo lote', async () => {
    mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok({ ...PREVIEW, truncated: true, remaining: 12 }),
    });
    const { user } = renderNewBatch();
    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));

    expect(await screen.findByText(/12 contratos por faturar ficaram fora/)).toHaveTextContent(
      'gere a prévia de novo',
    );
  });

  it('acima do limite, mas sem nada por cobrar de fora: não manda gerar outro lote', async () => {
    mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok({ ...PREVIEW, truncated: true, remaining: 0 }),
    });
    const { user } = renderNewBatch();
    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));

    expect(
      await screen.findByText(/Todos os que ainda faltam faturar estão nesta prévia/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/gere a prévia de novo/)).not.toBeInTheDocument();
  });

  it('possível duplicidade: bloqueada como já faturada, com a fatura, o link e o que fazer', async () => {
    mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok({
        ...PREVIEW,
        items: [
          previewItem(),
          previewItem({
            contractId: 'ct-4',
            contractNumber: 'CT-2026-0004',
            clientId: 'c-4',
            clientName: 'Farmácia Saúde',
            amount: '700.00',
            possibleDuplicate: {
              invoiceId: 'inv-5',
              number: 'FAT-2026-00005',
              issueDate: '2026-12-05',
              dueDate: '2026-12-15',
            },
            warnings: [
              'Possível duplicidade com a fatura FAT-2026-00005, lançada sem competência.',
            ],
          }),
        ],
      }),
    });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));

    const duplicate = await screen.findByRole('row', { name: /Farmácia/ });
    expect(within(duplicate).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(within(duplicate).queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(duplicate).getByText('Fora do lote')).toBeInTheDocument();
    expect(within(duplicate).queryByText(/^Já faturado/)).not.toBeInTheDocument();
    expect(duplicate).toHaveTextContent(
      'Possível duplicidade: a fatura FAT-2026-00005 (sem competência, emitida em 05/12/2026, vencimento 15/12/2026) pode ser deste mês.',
    );
    expect(within(duplicate).getByRole('link', { name: 'FAT-2026-00005' })).toHaveAttribute(
      'href',
      '/faturas/inv-5',
    );
    expect(
      within(duplicate).getByText(
        'Se ela for de outro mês, edite-a e informe a competência; depois atualize a prévia.',
      ),
    ).toBeInTheDocument();
    // O aviso de texto da API sobre a mesma fatura não aparece repetido.
    expect(within(duplicate).queryByText(/lançada sem competência/)).not.toBeInTheDocument();

    // Fora do total — e "Selecionar todos" nunca a marca.
    expect(footer()).toHaveTextContent('1 fatura · Total R$ 1.500,00');
    await user.click(screen.getByRole('checkbox', { name: 'Selecionar todos' }));
    expect(footer()).toHaveTextContent('0 faturas · Total R$ 0,00');
    await user.click(screen.getByRole('checkbox', { name: 'Selecionar todos' }));
    expect(footer()).toHaveTextContent('1 fatura · Total R$ 1.500,00');
  });

  it('descrição: só o campo, sem os códigos entre chaves; o texto digitado vai na prévia', async () => {
    const { requests } = mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok(PREVIEW),
    });
    const { user, container } = renderNewBatch();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Competência — ano' }), '2026');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Competência — mês' }), '12');

    const field = screen.getByRole('textbox', { name: 'Descrição' });
    expect(field).toHaveValue('');
    expect(field).toHaveAttribute('placeholder', 'Serviço do contrato — competência 12/2026');
    expect(container.innerHTML).not.toMatch(/\{(servico|competencia|contrato|cliente)\}/);

    await user.type(field, 'Honorários de dezembro');
    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });
    expect(
      requests.find((request) => request.path === '/invoice-batches/preview')?.body,
    ).toMatchObject({ description: 'Honorários de dezembro' });
  });

  it('todos já faturados: explica, some com "Selecionar todos" e oferece o mês seguinte', async () => {
    const { requests } = mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': (request) => {
        const { competence } = request.body as { competence: string };
        const items =
          competence === '2026-12'
            ? [
                previewItem({ alreadyInvoiced: { invoiceId: 'inv-8', number: 'FAT-2026-00008' } }),
                previewItem({
                  contractId: 'ct-2',
                  contractNumber: 'CT-2026-0002',
                  clientName: 'Mercado Bom Preço',
                  alreadyInvoiced: { invoiceId: 'inv-9', number: 'FAT-2026-00009' },
                }),
              ]
            : [previewItem()];
        return ok({ ...PREVIEW, competence, items });
      },
    });
    const { user } = renderNewBatch();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Competência — ano' }), '2026');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Competência — mês' }), '12');
    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));

    expect(
      await screen.findByText('Nenhuma fatura a emitir: tudo já foi faturado em 12/2026.'),
    ).toBeInTheDocument();
    // Nada na tela parece clicável e bloqueado ao mesmo tempo.
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByText(/Selecionar todos/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revisar e emitir' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Baixar os PDFs já emitidos' })).toHaveAttribute(
      'href',
      '/faturas/lotes',
    );

    // Um clique leva ao mês seguinte: competência, vencimento e prévia nova.
    await user.click(screen.getByRole('button', { name: 'Ver prévia de 01/2027' }));
    expect(await screen.findByRole('button', { name: 'Revisar e emitir' })).toBeEnabled();
    expect(
      requests.filter((request) => request.path === '/invoice-batches/preview')[1]?.body,
    ).toMatchObject({ competence: '2027-01', dueMonth: '2027-02' });
    expect(screen.getByRole('combobox', { name: 'Competência — mês' })).toHaveValue('01');
    expect(screen.getByRole('combobox', { name: 'Competência — ano' })).toHaveValue('2027');
    expect(screen.queryByText(/Os parâmetros mudaram/)).not.toBeInTheDocument();
    expect(footer()).toHaveTextContent('1 fatura · Total R$ 1.500,00');
  });

  it('competência em seletores de mês e ano (não type="month"); o vencimento acompanha', async () => {
    const { requests } = mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok(PREVIEW),
    });
    const { user } = renderNewBatch();
    const nextYear = String(new Date().getFullYear() + 1);

    expect(document.querySelector('input[type="month"]')).toBeNull();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Competência — mês' }), '03');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Competência — ano' }), nextYear);

    // O mês de vencimento, intocado, segue a competência: março vence em abril.
    expect(screen.getByRole('combobox', { name: 'Mês do vencimento — mês' })).toHaveValue('04');
    expect(screen.getByRole('combobox', { name: 'Mês do vencimento — ano' })).toHaveValue(nextYear);

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });

    expect(
      requests.find((request) => request.path === '/invoice-batches/preview')?.body,
    ).toMatchObject({ competence: `${nextYear}-03`, dueMonth: `${nextYear}-04` });
  });

  it('começa em "Todos os clientes": sem escolher ninguém, a prévia vem de todos', async () => {
    const { requests } = mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok(PREVIEW),
    });
    const { user } = renderNewBatch();

    expect(screen.getByRole('radio', { name: 'Todos os clientes' })).toBeChecked();
    expect(screen.queryByLabelText('Buscar clientes')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });

    const sent = requests.find((request) => request.path === '/invoice-batches/preview')?.body;
    expect(sent).not.toHaveProperty('clientIds');
    expect(sent).not.toHaveProperty('contractIds');
    expect(sent).not.toHaveProperty('search');
  });

  it('voltar para "Todos os clientes" ignora a escolha feita antes', async () => {
    const { requests } = mockApi({
      ...PICKER_ROUTES,
      'GET /clients': ok(paginated([clientDetailFixture()])),
      'POST /invoice-batches/preview': ok(PREVIEW),
    });
    const { user } = renderNewBatch();
    const previews = () =>
      requests.filter((request) => request.path === '/invoice-batches/preview');

    await user.click(screen.getByRole('radio', { name: 'Escolher clientes ou contratos' }));
    await user.click(await screen.findByRole('button', { name: /Padaria Pão Quente Ltda/ }));
    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });
    expect(previews()[0]?.body).toMatchObject({ clientIds: ['c-1'] });

    await user.click(screen.getByRole('radio', { name: 'Todos os clientes' }));
    await user.click(screen.getByRole('button', { name: 'Atualizar prévia' }));
    await waitFor(() => expect(previews()).toHaveLength(2));
    expect(previews()[1]?.body).not.toHaveProperty('clientIds');
  });

  it('busca de clientes que falha mostra o erro e "Tentar de novo", não "Nenhum cliente ativo"', async () => {
    let clientCalls = 0;
    mockApi({
      ...PICKER_ROUTES,
      'GET /clients': () => {
        clientCalls += 1;
        if (clientCalls === 1) throw new Error('rede caiu');
        return ok(paginated([clientDetailFixture()]));
      },
    });
    const { user } = renderNewBatch();
    await user.click(screen.getByRole('radio', { name: 'Escolher clientes ou contratos' }));

    expect(await screen.findByText('Não foi possível carregar os clientes.')).toBeInTheDocument();
    expect(screen.queryByText('Nenhum cliente ativo.')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Tentar de novo' }));

    expect(
      await screen.findByRole('button', { name: /Padaria Pão Quente Ltda/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Não foi possível carregar os clientes.')).not.toBeInTheDocument();
  });

  it('responsivo: colunas a partir de md; no celular, cartões com "Selecionar todos" próprio', async () => {
    mockApi({ ...PICKER_ROUTES, 'POST /invoice-batches/preview': ok(PREVIEW) });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });

    // O jsdom não calcula layout: confere-se o contrato das classes.
    const header = screen
      .getByRole('checkbox', { name: 'Selecionar todos' })
      .closest('[role="row"]');
    expect(header).toHaveClass('hidden', 'md:grid');
    expect(screen.getByText('Selecionar todos (2)').closest('label')).toHaveClass('md:hidden');
    expect(row(/Padaria/)).toHaveClass(
      'grid',
      'md:grid-cols-[1.5rem_minmax(0,1.3fr)_minmax(0,2fr)_8.5rem_9.5rem]',
    );
    // Um campo só por linha — sem cópia escondida para o celular.
    expect(within(row(/Padaria/)).getAllByLabelText(/Valor —/)).toHaveLength(1);
  });

  it('funcionário vê acesso restrito, sem chamar a API do lote', async () => {
    const { requests } = mockApi({});
    renderNewBatch(EMPLOYEE);

    expect(screen.getByText('Acesso restrito')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Carregar prévia' })).not.toBeInTheDocument();
    expect(requests.some((request) => request.path.startsWith('/invoice-batches'))).toBe(false);
  });
});

describe('nova emissão em lote — confirmação e envio', () => {
  it.each([
    ['ligada (padrão): a tela do lote baixa o ZIP ao terminar', false, '?processar=1&pdfs=1'],
    ['desligada: só gera as faturas', true, '?processar=1'],
  ])('opção de baixar os PDFs %s', async (_label, uncheck, search) => {
    mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok(PREVIEW),
      'POST /invoice-batches': ok(batchDetail(), 201),
    });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });
    await user.click(screen.getByRole('button', { name: 'Revisar e emitir' }));

    const dialog = await screen.findByRole('alertdialog');
    const option = within(dialog).getByRole('checkbox', { name: /Baixar os PDFs/ });
    expect(option).toBeChecked();
    if (uncheck) await user.click(option);

    await user.click(within(dialog).getByRole('button', { name: 'Emitir faturas' }));
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent('/faturas/lotes/b-1'),
    );
    expect(screen.getByTestId('location-search').textContent).toBe(search);
  });

  it('confirma antes de emitir e reaproveita a MESMA idempotencyKey ao tentar de novo', async () => {
    let attempts = 0;
    const { requests } = mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok(PREVIEW),
      'POST /invoice-batches': () => {
        attempts += 1;
        // Primeira tentativa: a rede cai — ninguém sabe se o lote foi criado.
        if (attempts === 1) throw new Error('conexão perdida');
        return ok(batchDetail(), 201);
      },
    });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });
    await user.click(screen.getByRole('button', { name: 'Revisar e emitir' }));

    // Nada é enviado antes da confirmação; o diálogo resume o lote.
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Emitir 2 faturas?')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('R$ 2.300,50');
    expect(dialog).toHaveTextContent('12/2026');
    expect(dialog).toHaveTextContent('10/01/2027, 15/01/2027');
    expect(requests.some((request) => request.path === '/invoice-batches')).toBe(false);

    await user.click(within(dialog).getByRole('button', { name: 'Emitir faturas' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/conectar ao servidor/);

    await user.click(within(dialog).getByRole('button', { name: 'Tentar de novo' }));
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent('/faturas/lotes/b-1'),
    );

    const posts = requests.filter(
      (request) => request.method === 'POST' && request.path === '/invoice-batches',
    );
    expect(posts).toHaveLength(2);

    const [first, second] = posts.map((request) => request.body as Record<string, unknown>);
    expect(first?.idempotencyKey).toMatch(UUID);
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
    expect(second).toMatchObject({
      competence: '2026-12',
      description: null,
      items: [
        {
          contractId: 'ct-1',
          amount: '1500.00',
          description: 'Contabilidade mensal — competência 12/2026',
          dueDate: '2027-01-10',
        },
        {
          contractId: 'ct-2',
          amount: '800.50',
          description: 'Contabilidade mensal — competência 12/2026',
          dueDate: '2027-01-15',
        },
      ],
    });
  });

  it('pedido mudado depois de um envio sai com chave NOVA; reenvio idêntico, com a MESMA', async () => {
    const { requests } = mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok(PREVIEW),
      // A resposta nunca chega: ninguém sabe se o lote foi criado.
      'POST /invoice-batches': () => {
        throw new Error('conexão perdida');
      },
    });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });

    /** Revisa, emite, vê a falha e volta para a prévia. Devolve o título do diálogo. */
    async function emitAndGoBack(): Promise<string> {
      await user.click(screen.getByRole('button', { name: 'Revisar e emitir' }));
      const dialog = await screen.findByRole('alertdialog');
      const title = within(dialog).getByRole('heading').textContent ?? '';
      await user.click(within(dialog).getByRole('button', { name: 'Emitir faturas' }));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(/conectar ao servidor/);
      await user.click(within(dialog).getByRole('button', { name: 'Voltar' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
      return title;
    }

    const keys = () =>
      requests
        .filter((request) => request.method === 'POST' && request.path === '/invoice-batches')
        .map((request) => (request.body as { idempotencyKey: string }).idempotencyKey);

    // 1ª: Padaria + Mercado.
    expect(await emitAndGoBack()).toBe('Emitir 2 faturas?');

    // 2ª: desmarcou o Mercado — outro pedido. Singular no título.
    await user.click(within(row(/Mercado/)).getByRole('checkbox'));
    expect(await emitAndGoBack()).toBe('Emitir 1 fatura?');

    // 3ª: idêntica à 2ª — nova tentativa do mesmo pedido.
    await emitAndGoBack();

    // 4ª: mudou o valor.
    const amount = within(row(/Padaria/)).getByLabelText(/Valor —/);
    await user.clear(amount);
    await user.type(amount, '120000');
    await emitAndGoBack();

    // 5ª: tudo de volta como na 1ª — é o mesmo pedido da 1ª.
    await user.clear(amount);
    await user.type(amount, '150000');
    await user.click(within(row(/Mercado/)).getByRole('checkbox'));
    await emitAndGoBack();

    const [first, second, third, fourth, fifth] = keys();
    expect(keys()).toHaveLength(5);
    expect(first).toMatch(UUID);
    expect(second).toMatch(UUID);
    expect(second).not.toBe(first);
    expect(third).toBe(second);
    expect(fourth).not.toBe(first);
    expect(fourth).not.toBe(second);
    expect(fifth).toBe(first);

    const bodies = requests
      .filter((request) => request.method === 'POST' && request.path === '/invoice-batches')
      .map((request) => request.body as { items: Array<{ contractId: string; amount: string }> });
    expect(bodies[1]?.items.map((item) => item.contractId)).toEqual(['ct-1']);
    expect(bodies[3]?.items).toMatchObject([{ contractId: 'ct-1', amount: '1200.00' }]);
  });

  it('409 (a chave já criou um lote com outros itens): mensagem, link para os lotes e chave nova', async () => {
    const conflict =
      'Este envio já criou o lote LOTE-2026-0003 com outros itens. Abra o lote existente ou gere uma nova prévia.';
    let attempts = 0;
    const { requests } = mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok(PREVIEW),
      'POST /invoice-batches': () => {
        attempts += 1;
        return attempts === 1 ? fail(409, 'CONFLICT', conflict) : ok(batchDetail(), 201);
      },
    });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });
    await user.click(screen.getByRole('button', { name: 'Revisar e emitir' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Emitir faturas' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(conflict);
    expect(within(dialog).getByRole('link', { name: 'Ver lotes emitidos' })).toHaveAttribute(
      'href',
      '/faturas/lotes',
    );

    // A chave recusada não é reenviada: a nova tentativa cria o próprio lote.
    await user.click(within(dialog).getByRole('button', { name: 'Tentar de novo' }));
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent('/faturas/lotes/b-1'),
    );
    const [first, second] = requests
      .filter((request) => request.method === 'POST' && request.path === '/invoice-batches')
      .map((request) => (request.body as { idempotencyKey: string }).idempotencyKey);
    expect(second).toMatch(UUID);
    expect(second).not.toBe(first);
  });

  it('recusa da API por linha (items.N.campo) aparece na linha certa', async () => {
    mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok(PREVIEW),
      'POST /invoice-batches': fail(422, 'VALIDATION_ERROR', 'Valor acima do limite permitido.', [
        { field: 'items.1.amount', message: 'Valor acima do limite permitido.' },
      ]),
    });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });
    await user.click(screen.getByRole('button', { name: 'Revisar e emitir' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Emitir faturas',
      }),
    );

    // O diálogo fecha e o erro aparece na SEGUNDA linha enviada (Mercado).
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(
      within(row(/Mercado/)).getByText('Valor acima do limite permitido.'),
    ).toBeInTheDocument();
    expect(within(row(/Mercado/)).getByLabelText(/Valor —/)).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(within(row(/Padaria/)).queryByText('Valor acima do limite permitido.')).toBeNull();
  });

  it('recusa do lote inteiro (campo "items", soma acima do teto) aparece na confirmação', async () => {
    const message = 'A soma do lote passa do limite permitido. Divida em lotes menores.';
    mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok(PREVIEW),
      'POST /invoice-batches': fail(422, 'VALIDATION_ERROR', message, [
        { field: 'items', message },
      ]),
    });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    await screen.findByRole('row', { name: /Padaria/ });
    await user.click(screen.getByRole('button', { name: 'Revisar e emitir' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Emitir faturas' }));

    // Não é de uma linha: o diálogo continua aberto, com o motivo.
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
    expect(within(dialog).queryByRole('link', { name: 'Ver lotes emitidos' })).toBeNull();
  });

  it('já faturado E possível duplicidade na mesma linha: bloqueada, com as duas informações', async () => {
    mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok({
        ...PREVIEW,
        items: [
          previewItem({
            alreadyInvoiced: { invoiceId: 'inv-7', number: 'FAT-2026-00007' },
            possibleDuplicate: {
              invoiceId: 'inv-5',
              number: 'FAT-2026-00005',
              issueDate: '2026-12-05',
              dueDate: '2026-12-15',
            },
          }),
        ],
      }),
    });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));

    const both = await screen.findByRole('row', { name: /Padaria/ });
    expect(within(both).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(within(both).getByText('Já faturado (FAT-2026-00007)')).toBeInTheDocument();
    expect(within(both).getByRole('link', { name: 'FAT-2026-00005' })).toHaveAttribute(
      'href',
      '/faturas/inv-5',
    );
    expect(
      screen.getByText('Nenhuma fatura a emitir: tudo já foi faturado em 12/2026.'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('batch-footer')).not.toBeInTheDocument();
  });

  it('só possível duplicidade: não afirma que tudo foi faturado, manda ver o motivo', async () => {
    mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok({
        ...PREVIEW,
        items: [
          previewItem({
            possibleDuplicate: {
              invoiceId: 'inv-5',
              number: 'FAT-2026-00005',
              issueDate: '2026-12-05',
              dueDate: '2026-12-15',
            },
          }),
        ],
      }),
    });
    const { user } = renderNewBatch();
    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));

    expect(
      await screen.findByText('Nenhuma fatura a emitir em 12/2026. Veja o motivo em cada linha.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/tudo já foi faturado/)).not.toBeInTheDocument();
  });

  it('linha selecionada inválida não deixa abrir a confirmação', async () => {
    const { requests } = mockApi({
      ...PICKER_ROUTES,
      'POST /invoice-batches/preview': ok(PREVIEW),
    });
    const { user } = renderNewBatch();

    await user.click(screen.getByRole('button', { name: 'Carregar prévia' }));
    const description = within(await screen.findByRole('row', { name: /Padaria/ })).getByLabelText(
      /Descrição —/,
    );
    await user.clear(description);
    await user.click(screen.getByRole('button', { name: 'Revisar e emitir' }));

    expect(within(row(/Padaria/)).getByText('Informe a descrição.')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(requests.some((request) => request.path === '/invoice-batches')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tela do lote
// ---------------------------------------------------------------------------

function batchItem(id: string, clientName: string, position: number): BatchItem {
  return {
    id,
    position,
    clientId: `c-${position}`,
    clientName,
    contractId: `ct-${position}`,
    contractNumber: `CT-2026-000${position}`,
    description: 'Contabilidade mensal — competência 12/2026',
    amount: '1000.00',
    dueDate: '2027-01-10',
    status: 'PENDING',
    message: null,
    attempts: 0,
    processedAt: null,
    invoice: null,
  };
}

/** Itens já gerados — para as telas de lote concluído (PDFs, celular). */
function createdItems(): BatchItem[] {
  return [1, 2, 3].map((position) => ({
    ...batchItem(`it-${position}`, `Cliente ${position}`, position),
    status: 'CREATED' as const,
    invoice: {
      id: `inv-${position}`,
      number: `FAT-2026-0000${position}`,
      status: 'PENDING' as const,
    },
  }));
}

/**
 * Lote simulado com estado: `/process` gera um item por chamada.
 *
 * `stuck`: os itens estão travados por outra chamada (outra aba, outro
 * usuário) — `/process` responde sem gerar nada, com a fila intacta.
 */
function batchServer(
  options: {
    failItem?: string;
    networkErrorOnCall?: number;
    items?: BatchItem[];
    stuck?: boolean;
  } = {},
) {
  const items: BatchItem[] = options.items ?? [
    batchItem('it-1', 'Padaria Pão Quente Ltda', 1),
    batchItem('it-2', 'Mercado Bom Preço', 2),
    batchItem('it-3', 'Oficina Rápida', 3),
  ];
  let processCalls = 0;
  let invoiceSeq = 0;
  let failItem = options.failItem;
  /** Relógio (`Date.now()`) de cada chamada a `/process`. */
  const callTimes: number[] = [];

  const summary = (): BatchSummary => {
    const count = (status: BatchItem['status']) =>
      items.filter((item) => item.status === status).length;
    const pending = count('PENDING');
    return {
      id: 'b-1',
      number: 'LOTE-2026-0001',
      competence: '2026-12',
      description: null,
      issueDate: '2026-12-21',
      totalItems: items.length,
      totalAmount: `${items.length * 1000}.00`,
      createdByName: 'Ana Administradora',
      createdAt: '2026-12-21T12:00:00.000Z',
      completedAt: pending === 0 ? '2026-12-21T12:01:00.000Z' : null,
      counts: {
        total: items.length,
        pending,
        created: count('CREATED'),
        skipped: count('SKIPPED'),
        failed: count('FAILED'),
      },
      createdAmount: `${count('CREATED') * 1000}.00`,
    };
  };

  const detail = (): BatchDetail => ({ ...summary(), items: items.map((item) => ({ ...item })) });

  const routes: Record<string, RouteHandler> = {
    'GET /invoice-batches/b-1': () => ok(detail()),
    'POST /invoice-batches/b-1/process': () => {
      processCalls += 1;
      callTimes.push(Date.now());
      if (options.networkErrorOnCall === processCalls) throw new Error('rede caiu');

      const next = options.stuck ? undefined : items.find((item) => item.status === 'PENDING');
      if (next) {
        next.attempts += 1;
        next.processedAt = '2026-12-21T12:00:30.000Z';
        if (next.id === failItem) {
          next.status = 'FAILED';
          next.message = 'O contrato foi encerrado depois da criação do lote.';
        } else {
          invoiceSeq += 1;
          next.status = 'CREATED';
          next.message = null;
          next.invoice = {
            id: `inv-${invoiceSeq}`,
            number: `FAT-2026-0000${invoiceSeq}`,
            status: 'PENDING',
          };
        }
      }
      const batch = summary();
      return ok({ batch, processedNow: next ? 1 : 0, done: batch.counts.pending === 0 });
    },
    'POST /invoice-batches/b-1/retry': () => {
      for (const item of items) {
        if (item.status === 'FAILED') {
          item.status = 'PENDING';
          item.message = null;
        }
      }
      // O cadastro foi corrigido: a nova tentativa passa.
      failItem = undefined;
      return ok({ batch: summary(), processedNow: 0, done: false });
    },
  };

  return { routes, items, callTimes, processCount: () => processCalls };
}

function batchDetail(): BatchDetail {
  return {
    id: 'b-1',
    number: 'LOTE-2026-0001',
    competence: '2026-12',
    description: null,
    issueDate: '2026-12-21',
    totalItems: 2,
    totalAmount: '2300.50',
    createdByName: 'Ana Administradora',
    createdAt: '2026-12-21T12:00:00.000Z',
    completedAt: null,
    counts: { total: 2, pending: 2, created: 0, skipped: 0, failed: 0 },
    createdAmount: '0.00',
    items: [],
    replayed: false,
  };
}

/**
 * Tela do lote. Por padrão chega como da confirmação da emissão
 * (`?processar=1`), que é o único caminho em que a geração começa sozinha.
 */
function renderBatch(route = '/faturas/lotes/b-1?processar=1') {
  return renderWithProviders(<InvoiceBatchDetailPage />, {
    route,
    path: '/faturas/lotes/:id',
  });
}

function progress() {
  return screen.getByRole('progressbar', { name: 'Progresso do lote' });
}

describe('tela do lote — processamento', () => {
  it('chama /process um de cada vez até a fila zerar, atualizando a barra', async () => {
    const server = batchServer();
    const { requests } = mockApi(server.routes);
    renderBatch();

    await waitFor(() => expect(progress()).toHaveAttribute('aria-valuenow', '3'), {
      timeout: 5000,
    });
    expect(await screen.findByText('Concluído.')).toBeInTheDocument();
    expect(server.processCount()).toBe(3);

    // Um laço só: nunca duas chamadas de /process sem resposta no meio.
    const processBodies = requests.filter((request) => request.path.endsWith('/process'));
    expect(processBodies.every((request: MockRequest) => request.method === 'POST')).toBe(true);

    // O link aparece na coluna Fatura e, no celular, embaixo do cliente.
    expect(screen.getAllByRole('link', { name: 'FAT-2026-00003' })[0]).toHaveAttribute(
      'href',
      '/faturas/inv-3',
    );
    expect(screen.queryByRole('button', { name: 'Pausar' })).not.toBeInTheDocument();
  });

  it('erro de rede pausa com mensagem; "Tentar de novo" continua de onde parou', async () => {
    const server = batchServer({ networkErrorOnCall: 2 });
    mockApi(server.routes);
    const { user } = renderBatch();

    expect(await screen.findByText('O processamento parou')).toBeInTheDocument();
    expect(progress()).toHaveAttribute('aria-valuenow', '1');
    expect(server.processCount()).toBe(2);

    await user.click(screen.getByRole('button', { name: 'Tentar de novo' }));

    await waitFor(() => expect(progress()).toHaveAttribute('aria-valuenow', '3'), {
      timeout: 5000,
    });
    expect(screen.queryByText('O processamento parou')).not.toBeInTheDocument();
    // 2 antes da queda (a segunda falhou) + 2 depois: nenhum item gerado duas vezes.
    expect(server.processCount()).toBe(4);
    expect(server.items.every((item) => item.attempts === 1)).toBe(true);
  });

  it('filtra por situação e repete só as que falharam, com confirmação', async () => {
    const server = batchServer({ failItem: 'it-2' });
    const { requests } = mockApi(server.routes);
    const { user } = renderBatch();

    expect(await screen.findByText(/Concluído com falhas\./)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Com erro (1)' }));
    const table = screen.getByRole('table');
    expect(within(table).getByText('Mercado Bom Preço')).toBeInTheDocument();
    expect(within(table).queryByText('Padaria Pão Quente Ltda')).not.toBeInTheDocument();
    expect(
      within(table).getAllByText('O contrato foi encerrado depois da criação do lote.').length,
    ).toBeGreaterThan(0);

    await user.click(screen.getByRole('button', { name: 'Geradas (2)' }));
    expect(
      within(screen.getByRole('table')).queryByText('Mercado Bom Preço'),
    ).not.toBeInTheDocument();

    // Uma falha só: tudo no singular ("Repetir as 1 que falharam?" não).
    await user.click(screen.getByRole('button', { name: 'Repetir a que falhou' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Repetir a que falhou?')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('A fatura com erro volta para a fila');
    expect(requests.some((request) => request.path.endsWith('/retry'))).toBe(false);

    await user.click(within(dialog).getByRole('button', { name: 'Repetir falhas' }));

    expect(await screen.findByText('Concluído.')).toBeInTheDocument();
    expect(requests.filter((request) => request.path.endsWith('/retry'))).toHaveLength(1);
    // 3 da primeira passada + 1 da repetição; as geradas não se repetem.
    expect(server.processCount()).toBe(4);
    expect(server.items.map((item) => item.invoice?.number)).toEqual([
      'FAT-2026-00001',
      'FAT-2026-00003',
      'FAT-2026-00002',
    ]);
  });

  it('"Ignoradas" não afirma que tudo já estava faturado: pode ser possível duplicidade', async () => {
    const skipped: BatchItem = {
      ...batchItem('it-1', 'Farmácia Saúde', 1),
      status: 'SKIPPED',
      message: 'Possível duplicidade: a fatura FAT-2026-00005 pode ser deste mês.',
    };
    mockApi(batchServer({ items: [skipped] }).routes);
    renderBatch('/faturas/lotes/b-1');

    expect(await screen.findByText('Veja o motivo em cada linha')).toBeInTheDocument();
    expect(screen.queryByText('Já faturadas na competência')).not.toBeInTheDocument();
  });

  it('funcionário vê acesso restrito', () => {
    mockApi({});
    renderWithProviders(<InvoiceBatchDetailPage />, {
      route: '/faturas/lotes/b-1',
      path: '/faturas/lotes/:id',
      user: EMPLOYEE,
    });

    expect(screen.getByText('Acesso restrito')).toBeInTheDocument();
  });
});

describe('tela do lote — partida do processamento', () => {
  it('aberto sem ?processar=1 não gera nada sozinho: mostra a fila e espera o clique', async () => {
    const server = batchServer();
    mockApi(server.routes);
    const { user } = renderBatch('/faturas/lotes/b-1');

    expect(await screen.findByText(/^Este lote tem 3 cobranças na fila\./)).toBeInTheDocument();
    expect(server.processCount()).toBe(0);
    expect(screen.queryByText(/Gerando faturas/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Continuar processamento' }));

    expect(await screen.findByText('Concluído.')).toBeInTheDocument();
    expect(server.processCount()).toBe(3);
  });

  it('fila de uma cobrança só, no singular', async () => {
    const items = createdItems();
    items[2] = { ...batchItem('it-3', 'Cliente 3', 3) };
    mockApi(batchServer({ items }).routes);
    renderBatch('/faturas/lotes/b-1');

    expect(await screen.findByText(/^Este lote tem 1 cobrança na fila\./)).toBeInTheDocument();
  });

  it('com ?processar=1 começa sozinho e tira o parâmetro da URL (recarregar não repete)', async () => {
    const server = batchServer();
    mockApi(server.routes);
    renderBatch();

    expect(await screen.findByText('Concluído.')).toBeInTheDocument();
    expect(server.processCount()).toBe(3);
    expect(screen.getByTestId('location')).toHaveTextContent('/faturas/lotes/b-1');
    expect(screen.getByTestId('location-search').textContent).toBe('');
  });

  it('progresso arredonda para baixo: 499 de 500 é 99%, nunca 100% antes do fim', async () => {
    mockApi({
      'GET /invoice-batches/b-1': ok({
        ...batchDetail(),
        totalItems: 500,
        counts: { total: 500, pending: 1, created: 499, skipped: 0, failed: 0 },
      }),
    });
    renderBatch('/faturas/lotes/b-1');

    const label = await screen.findByText('499 de 500 processadas');
    expect(label).toHaveTextContent('499 de 500 processadas (99%)');
    expect(progress().firstElementChild).toHaveStyle({ width: '99%' });
  });
});

describe('tela do lote — rodadas vazias e limite de requisições', () => {
  const STALLED =
    'Outra janela ou outro usuário parece estar processando este lote. Aguarde e clique em Continuar.';

  afterEach(() => {
    vi.useRealTimers();
  });

  it('itens presos em outra janela: espera 1, 2, 4 e 8 s entre as tentativas e para na 5ª', async () => {
    // Só `setTimeout` e `Date` são falsos: o agendador do React e o intervalo
    // do `waitFor` continuam reais. `shouldAdvanceTime` deixa os timers curtos
    // (os do React Query) andarem sozinhos; as esperas longas, o teste avança.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });

    const server = batchServer({ stuck: true });
    mockApi(server.routes);
    renderBatch();

    await waitFor(() => expect(server.processCount()).toBe(1));

    for (let step = 0; step < 60 && !screen.queryByText(STALLED); step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
    }

    expect(screen.getByText(STALLED)).toBeInTheDocument();
    expect(server.processCount()).toBe(5);

    // Sem espera, as 5 chamadas sairiam coladas; com ela, o intervalo dobra.
    const gaps = server.callTimes.slice(1).map((time, index) => time - server.callTimes[index]!);
    expect(gaps).toHaveLength(4);
    [1000, 2000, 4000, 8000].forEach((delay, index) => {
      expect(gaps[index]).toBeGreaterThanOrEqual(delay);
    });

    // Parado de verdade: o tempo passa e nenhuma chamada nova sai.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(server.processCount()).toBe(5);
    expect(screen.getByRole('button', { name: 'Continuar processamento' })).toBeInTheDocument();
  });

  it('429 da API pausa com aviso claro, sem insistir', async () => {
    const server = batchServer();
    let calls = 0;
    mockApi({
      ...server.routes,
      'POST /invoice-batches/b-1/process': () => {
        calls += 1;
        return fail(
          429,
          'TOO_MANY_REQUESTS',
          'Muitas tentativas em pouco tempo. Aguarde e tente novamente.',
        );
      },
    });
    renderBatch();

    expect(await screen.findByText(/pediu uma pausa/)).toBeInTheDocument();
    expect(calls).toBe(1);
    expect(screen.queryByText('O processamento parou')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continuar processamento' })).toBeInTheDocument();
  });
});

describe('tela do lote — celular', () => {
  it('abas quebram linha e o botão do PDF fica dentro do bloco do item', async () => {
    mockApi(batchServer({ items: createdItems() }).routes);
    renderBatch('/faturas/lotes/b-1');

    // O jsdom não calcula layout: confere-se o contrato das classes.
    const tabs = await screen.findByRole('group', { name: 'Filtrar por situação' });
    expect(tabs).toHaveClass('flex-wrap');
    expect(tabs).not.toHaveClass('overflow-x-auto');

    expect(screen.getByRole('columnheader', { name: 'Ações' })).toHaveClass(
      'hidden',
      'sm:table-cell',
    );

    const [inBlock, inColumn] = screen.getAllByRole('button', {
      name: 'Baixar PDF da fatura FAT-2026-00001',
    });
    expect(inBlock?.closest('td')).toBe(screen.getByText('Cliente 1').closest('td'));
    expect(inBlock?.parentElement).toHaveClass('sm:hidden');
    expect(inColumn?.closest('td')).toHaveClass('hidden', 'sm:table-cell');
    // O nome quebra linha no celular em vez de esticar a tabela.
    expect(screen.getByText('Cliente 1')).toHaveClass('break-words', 'sm:truncate');
  });
});

// ---------------------------------------------------------------------------
// ZIP com os PDFs
// ---------------------------------------------------------------------------

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

/**
 * O ZIP montado no navegador é um Blob do jsdom (lido por FileReader); o de
 * uma parte só vem da resposta do `fetch`, com `arrayBuffer()` próprio.
 */
async function readBlob(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

function zipPart(files: Record<string, string>, offset: number, next: string, total: number) {
  const zipped = zipSync(
    Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])),
  );
  return {
    raw: zipped,
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="Faturas_LOTE-2026-0001.zip"',
      'X-Pdf-Total': String(total),
      'X-Pdf-Offset': String(offset),
      'X-Pdf-Next-Offset': next,
    },
  };
}

describe('tela do lote — Baixar PDFs (ZIP)', () => {
  let saved: Blob[];
  let names: string[];

  beforeEach(() => {
    saved = [];
    names = [];
    URL.createObjectURL = vi.fn((blob: Blob) => {
      saved.push(blob);
      return 'blob:lote';
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  const ALL_PDFS = zipPart(
    {
      'Fatura_FAT-2026-00001.pdf': '%PDF-1',
      'Fatura_FAT-2026-00002.pdf': '%PDF-2',
      'Fatura_FAT-2026-00003.pdf': '%PDF-3',
    },
    0,
    '',
    3,
  );

  it('com ?pdfs=1 baixa o ZIP de todas sozinho, uma vez, só depois de gerar a última', async () => {
    const server = batchServer();
    const processedAtDownload: number[] = [];
    mockApi({
      ...server.routes,
      'GET /invoice-batches/b-1/pdfs': () => {
        processedAtDownload.push(server.processCount());
        return ALL_PDFS;
      },
    });
    renderBatch('/faturas/lotes/b-1?processar=1&pdfs=1');

    expect(await screen.findByText('ZIP com 3 PDFs baixado.')).toBeInTheDocument();
    expect(processedAtDownload).toEqual([3]);
    expect(names).toEqual(['Faturas_LOTE-2026-0001.zip']);
    // Recarregar a página não baixa de novo.
    expect(screen.getByTestId('location-search').textContent).toBe('');
  });

  it('sem ?pdfs=1 não baixa nada sozinho', async () => {
    const { requests } = mockApi({
      ...batchServer().routes,
      'GET /invoice-batches/b-1/pdfs': ALL_PDFS,
    });
    renderBatch();

    expect(await screen.findByText('Concluído.')).toBeInTheDocument();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(requests.some((request) => request.path.endsWith('/pdfs'))).toBe(false);
    expect(names).toEqual([]);
  });

  it('com ?pdfs=1 e nenhuma fatura gerada, não tenta baixar', async () => {
    const skipped: BatchItem = {
      ...batchItem('it-1', 'Farmácia Saúde', 1),
      status: 'SKIPPED',
      message: 'Já existe a fatura FAT-2026-00005 para este contrato nesta competência.',
    };
    const { requests } = mockApi({
      ...batchServer({ items: [skipped] }).routes,
      'GET /invoice-batches/b-1/pdfs': ALL_PDFS,
    });
    renderBatch('/faturas/lotes/b-1?processar=1&pdfs=1');

    expect(await screen.findByText('Concluído.')).toBeInTheDocument();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(requests.some((request) => request.path.endsWith('/pdfs'))).toBe(false);
  });

  it('busca as partes em sequência e junta tudo num ZIP só', async () => {
    const server = batchServer({ items: createdItems() });
    const { requests } = mockApi({
      ...server.routes,
      'GET /invoice-batches/b-1/pdfs': (request) =>
        request.query.get('offset') === '0'
          ? zipPart(
              { 'Fatura_FAT-2026-00001.pdf': '%PDF-1', 'Fatura_FAT-2026-00002.pdf': '%PDF-2' },
              0,
              '2',
              3,
            )
          : zipPart({ 'Fatura_FAT-2026-00003.pdf': '%PDF-3' }, 2, '', 3),
    });
    const { user } = renderBatch();

    await user.click(await screen.findByRole('button', { name: 'Baixar PDFs (ZIP)' }));

    expect(await screen.findByText('ZIP com 3 PDFs baixado.')).toBeInTheDocument();
    expect(
      requests
        .filter((request) => request.path.endsWith('/pdfs'))
        .map((r) => r.query.get('offset')),
    ).toEqual(['0', '2']);
    expect(server.processCount()).toBe(0);

    expect(names).toEqual(['Faturas_LOTE-2026-0001.zip']);
    expect(saved).toHaveLength(1);
    const merged = unzipSync(await readBlob(saved[0]!));
    expect(Object.keys(merged).sort()).toEqual([
      'Fatura_FAT-2026-00001.pdf',
      'Fatura_FAT-2026-00002.pdf',
      'Fatura_FAT-2026-00003.pdf',
    ]);
    expect(new TextDecoder().decode(merged['Fatura_FAT-2026-00003.pdf'])).toBe('%PDF-3');
  });

  it('uma parte só: salva o arquivo do servidor como veio', async () => {
    const server = batchServer({ items: createdItems().slice(0, 1) });
    const { requests } = mockApi({
      ...server.routes,
      'GET /invoice-batches/b-1/pdfs': zipPart({ 'Fatura_FAT-2026-00001.pdf': '%PDF-1' }, 0, '', 1),
    });
    const { user } = renderBatch();

    await user.click(await screen.findByRole('button', { name: 'Baixar PDFs (ZIP)' }));

    expect(await screen.findByText('ZIP com 1 PDF baixado.')).toBeInTheDocument();
    expect(requests.filter((request) => request.path.endsWith('/pdfs'))).toHaveLength(1);
    expect(names).toEqual(['Faturas_LOTE-2026-0001.zip']);
    expect(Object.keys(unzipSync(await readBlob(saved[0]!)))).toEqual([
      'Fatura_FAT-2026-00001.pdf',
    ]);
  });

  it('ZIP com menos PDFs que o X-Pdf-Total avisa e não salva em silêncio', async () => {
    const server = batchServer({ items: createdItems() });
    mockApi({
      ...server.routes,
      // O servidor anuncia 3, mas a "última" parte só trouxe 2.
      'GET /invoice-batches/b-1/pdfs': zipPart(
        { 'Fatura_FAT-2026-00001.pdf': '%PDF-1', 'Fatura_FAT-2026-00002.pdf': '%PDF-2' },
        0,
        '',
        3,
      ),
    });
    const { user } = renderBatch();

    await user.click(await screen.findByRole('button', { name: 'Baixar PDFs (ZIP)' }));

    expect(
      await screen.findByText('O ZIP ficou incompleto: 2 de 3 PDFs. Tente de novo.'),
    ).toBeInTheDocument();
    expect(saved).toHaveLength(0);
    expect(names).toEqual([]);
  });

  it('sem o X-Pdf-Total não há como conferir: avisa em vez de salvar às cegas', async () => {
    const server = batchServer({ items: createdItems().slice(0, 1) });
    const part = zipPart({ 'Fatura_FAT-2026-00001.pdf': '%PDF-1' }, 0, '', 1);
    const withoutTotal = Object.fromEntries(
      Object.entries(part.headers).filter(([name]) => name !== 'X-Pdf-Total'),
    );
    mockApi({
      ...server.routes,
      'GET /invoice-batches/b-1/pdfs': { raw: part.raw, headers: withoutTotal },
    });
    const { user } = renderBatch();

    await user.click(await screen.findByRole('button', { name: 'Baixar PDFs (ZIP)' }));

    expect(await screen.findByText(/não informou quantos PDFs o lote tem/)).toBeInTheDocument();
    expect(saved).toHaveLength(0);
  });

  it('nome repetido entre as partes ganha " (2)" em vez de sobrescrever o outro', async () => {
    const server = batchServer({ items: createdItems().slice(0, 2) });
    mockApi({
      ...server.routes,
      'GET /invoice-batches/b-1/pdfs': (request) =>
        request.query.get('offset') === '0'
          ? zipPart({ 'Fatura_FAT-2026-00001.pdf': '%PDF-A' }, 0, '1', 2)
          : zipPart({ 'Fatura_FAT-2026-00001.pdf': '%PDF-B' }, 1, '', 2),
    });
    const { user } = renderBatch();

    await user.click(await screen.findByRole('button', { name: 'Baixar PDFs (ZIP)' }));

    expect(await screen.findByText('ZIP com 2 PDFs baixado.')).toBeInTheDocument();
    const merged = unzipSync(await readBlob(saved[0]!));
    expect(Object.keys(merged).sort()).toEqual([
      'Fatura_FAT-2026-00001 (2).pdf',
      'Fatura_FAT-2026-00001.pdf',
    ]);
    expect(new TextDecoder().decode(merged['Fatura_FAT-2026-00001.pdf'])).toBe('%PDF-A');
    expect(new TextDecoder().decode(merged['Fatura_FAT-2026-00001 (2).pdf'])).toBe('%PDF-B');
  });
});
