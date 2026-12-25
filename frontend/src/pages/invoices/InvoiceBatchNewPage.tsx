import {
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  CheckCircle2,
  ClipboardCheck,
  FileStack,
  Info,
  Loader2,
  Send,
} from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';

import { AccessDenied } from '@/components/common/AccessDenied';
import { CompetenceInput } from '@/components/common/CompetenceInput';
import { EmptyState } from '@/components/common/EmptyState';
import {
  ClientMultiPicker,
  ContractMultiPicker,
  type PickedOption,
} from '@/components/invoices/BatchFilterPickers';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/hooks/use-auth';
import { useCreateBatch, usePreviewBatch } from '@/hooks/use-invoice-batches';
import { cn } from '@/lib/utils';
import { ApiError } from '@/services/api';
import {
  type BatchPreview,
  type BatchPreviewItem,
  type BatchPreviewPayload,
  type DueDateMode,
} from '@/types/invoice-batch';
import {
  currentCompetence,
  formatCompetence,
  isValidCompetence,
  nextCompetence,
} from '@/utils/competence';
import { todayIso } from '@/utils/date';
import { formatCpfCnpj, formatCurrency, formatDate } from '@/utils/format';
import { maskCurrency, toCurrencyInput, unmask } from '@/utils/mask';
import { fromCents } from '@/utils/money';

/**
 * Emissão de faturas em lote: parâmetros → prévia editável → confirmação.
 *
 * A prévia é um RASCUNHO: o valor, a descrição e o vencimento de cada linha
 * podem ser ajustados antes de emitir (um cliente com desconto neste mês, um
 * vencimento combinado à parte). O que for enviado é exatamente o que está na
 * tela — a API revalida tudo, mas não recalcula nada por conta própria.
 *
 * Emitir não gera as faturas aqui: grava o lote e leva à tela de
 * acompanhamento, que as gera aos poucos. Assim um lote de 500 contratos não
 * depende de uma única requisição longa.
 */

type RowField = 'amount' | 'description' | 'dueDate';
/** `contract`: o contrato em si foi recusado (encerrado, cliente inativo…). */
type RowErrors = Partial<Record<RowField | 'contract', string>>;

interface DraftRow {
  item: BatchPreviewItem;
  selected: boolean;
  /** Valor com máscara (`1.500,00`); os centavos saem dos dígitos. */
  amount: string;
  description: string;
  dueDate: string;
}

type ParamField = 'competence' | 'dueDate' | 'dueMonth';

/**
 * Linha que não pode entrar no lote: o contrato já tem fatura nesta
 * competência, ou tem uma fatura SEM competência no mês que provavelmente é a
 * mesma cobrança (lançada à mão antes de a competência existir). A trava do
 * servidor só enxerga a primeira — a segunda depende da prévia barrar.
 */
function isBlocked(item: BatchPreviewItem): boolean {
  return item.alreadyInvoiced !== null || item.possibleDuplicate !== null;
}

/** Centavos inteiros dos dígitos da máscara — sem passar por ponto flutuante. */
function rowCents(row: DraftRow): number {
  const digits = unmask(row.amount);
  return digits ? Number(digits) : 0;
}

function validateRow(row: DraftRow, issueDate: string): RowErrors {
  const errors: RowErrors = {};

  if (rowCents(row) <= 0) errors.amount = 'Informe um valor maior que zero.';

  const description = row.description.trim();
  if (!description) errors.description = 'Informe a descrição.';
  else if (description.length > 255) {
    errors.description = `Máximo de 255 caracteres (hoje tem ${description.length}).`;
  }

  if (!row.dueDate) errors.dueDate = 'Informe o vencimento.';
  else if (row.dueDate < issueDate) {
    errors.dueDate = `O vencimento não pode ser anterior à emissão (${formatDate(issueDate)}).`;
  }

  return errors;
}

/**
 * Chave de idempotência do envio.
 *
 * `crypto.randomUUID` só existe em contexto seguro (HTTPS ou localhost). Um
 * escritório que acesse o sistema pelo IP da rede, em HTTP, ficaria sem botão
 * de emitir; `getRandomValues` existe em qualquer contexto e dá o mesmo UUID v4.
 */
function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();

  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Vencimentos distintos, em texto curto para a confirmação. */
function describeDueDates(dates: string[]): string {
  const unique = Array.from(new Set(dates)).sort();
  if (unique.length === 0) return '—';
  if (unique.length === 1) return formatDate(unique[0]);
  if (unique.length <= 3) return unique.map((date) => formatDate(date)).join(', ');
  return `de ${formatDate(unique[0])} a ${formatDate(unique[unique.length - 1])} (${unique.length} datas)`;
}

export function InvoiceBatchNewPage() {
  const { user } = useAuth();

  if (user?.role !== 'ADMIN') {
    return (
      <AccessDenied
        description="A emissão de faturas em lote é exclusiva de administradores. Para emitir uma fatura avulsa, use “Nova fatura”."
        backTo="/faturas"
        backLabel="Voltar para as faturas"
      />
    );
  }

  return <BatchComposer />;
}

function BatchComposer() {
  const navigate = useNavigate();
  const previewMutation = usePreviewBatch();
  const createMutation = useCreateBatch();

  // ---------------- Parâmetros ----------------
  const [competence, setCompetence] = useState(() => currentCompetence());
  const [dueDateMode, setDueDateMode] = useState<DueDateMode>('CONTRACT_DAY');
  const [dueDate, setDueDate] = useState('');
  const [dueMonth, setDueMonth] = useState(() => nextCompetence(currentCompetence()));
  // Enquanto a pessoa não mexe no mês de vencimento, ele acompanha a
  // competência (dezembro vence em janeiro). Depois de mexer, vale o dela.
  const [dueMonthTouched, setDueMonthTouched] = useState(false);
  const [template, setTemplate] = useState('');
  // Todos por padrão: com a busca de clientes à vista, parecia obrigatório
  // escolher um por um. Os filtros só aparecem — e só valem — quando pedidos.
  const [scope, setScope] = useState<'ALL' | 'FILTERED'>('ALL');
  const [clients, setClients] = useState<PickedOption[]>([]);
  const [contracts, setContracts] = useState<PickedOption[]>([]);
  const [search, setSearch] = useState('');
  const [paramErrors, setParamErrors] = useState<Partial<Record<ParamField, string>>>({});

  // ---------------- Prévia (rascunho editável) ----------------
  const [preview, setPreview] = useState<BatchPreview | null>(null);
  const [previewTemplate, setPreviewTemplate] = useState<string | null>(null);
  const [previewKey, setPreviewKey] = useState('');
  const [rows, setRows] = useState<DraftRow[]>([]);
  const [showRowErrors, setShowRowErrors] = useState(false);
  const [serverRowErrors, setServerRowErrors] = useState<Record<string, RowErrors>>({});

  // ---------------- Envio ----------------
  const [confirmOpen, setConfirmOpen] = useState(false);
  /** A tela do lote baixa o ZIP com todos os PDFs assim que a geração acaba. */
  const [downloadPdfs, setDownloadPdfs] = useState(true);
  const [submitError, setSubmitError] = useState<string | null>(null);
  /** A API disse que esta chave já criou um lote com OUTROS itens (409). */
  const [submitConflict, setSubmitConflict] = useState(false);
  /**
   * Chaves de idempotência por CONTEÚDO do pedido (competência, modelo e cada
   * item: contrato, valor, descrição, vencimento).
   *
   * Reenviar o MESMO pedido — clique duplo, rede que caiu no meio, "tentar de
   * novo" — reaproveita a chave: se a primeira tentativa chegou ao servidor, a
   * segunda recebe o mesmo lote de volta em vez de criar outro. Mas um pedido
   * MUDADO depois de um envio (desmarcou uma linha, corrigiu um valor) é outro
   * pedido: com a chave antiga, o servidor devolveria o lote da primeira
   * tentativa, com os itens velhos, como se fosse este. Por isso a chave é
   * atrelada ao conteúdo, e conteúdo novo ganha chave nova.
   *
   * Vale também entre prévias: o mesmo conteúdo depois de "Atualizar prévia"
   * continua sendo o mesmo pedido.
   */
  const idempotencyKeysRef = useRef(new Map<string, string>());
  /** Ordem dos contratos enviados: a API aponta erros por índice (`items.3.amount`). */
  const submittedOrderRef = useRef<string[]>([]);

  const today = todayIso();

  const payload: BatchPreviewPayload = useMemo(
    () => ({
      competence,
      dueDateMode,
      ...(dueDateMode === 'FIXED' ? { dueDate } : { dueMonth }),
      description: template.trim() || null,
      ...(scope === 'FILTERED' && clients.length
        ? { clientIds: clients.map((option) => option.id) }
        : {}),
      ...(scope === 'FILTERED' && contracts.length
        ? { contractIds: contracts.map((option) => option.id) }
        : {}),
      ...(scope === 'FILTERED' && search.trim() ? { search: search.trim() } : {}),
    }),
    [competence, dueDateMode, dueDate, dueMonth, template, scope, clients, contracts, search],
  );
  const payloadKey = JSON.stringify(payload);
  const isStale = preview !== null && payloadKey !== previewKey;

  function handleCompetenceChange(value: string): void {
    setCompetence(value);
    if (!dueMonthTouched && isValidCompetence(value)) setDueMonth(nextCompetence(value));
  }

  function validateParams(request: BatchPreviewPayload): boolean {
    const errors: Partial<Record<ParamField, string>> = {};
    const fixedDate = request.dueDate ?? '';
    const month = request.dueMonth ?? '';

    if (!isValidCompetence(request.competence)) {
      errors.competence = 'Informe a competência (mês/ano).';
    }

    if (request.dueDateMode === 'FIXED') {
      if (!fixedDate) errors.dueDate = 'Informe a data de vencimento.';
      else if (fixedDate < today) errors.dueDate = 'O vencimento não pode estar no passado.';
    } else if (!isValidCompetence(month)) {
      errors.dueMonth = 'Informe o mês de vencimento.';
    } else if (month < today.slice(0, 7)) {
      errors.dueMonth = 'O mês de vencimento não pode estar no passado.';
    }

    setParamErrors(errors);
    return Object.keys(errors).length === 0;
  }

  /** Atalho de "tudo já faturado": a mesma prévia, na competência seguinte. */
  function handleNextCompetence(): void {
    if (!preview) return;
    const next = nextCompetence(preview.competence);
    handleCompetenceChange(next);
    handleLoadPreview({
      ...payload,
      competence: next,
      // O mês de vencimento acompanha, como em `handleCompetenceChange`.
      ...(dueDateMode === 'CONTRACT_DAY' && !dueMonthTouched
        ? { dueMonth: nextCompetence(next) }
        : {}),
    });
  }

  function handleLoadPreview(request: BatchPreviewPayload = payload): void {
    if (!validateParams(request)) return;

    const sentKey = JSON.stringify(request);
    const sentTemplate = request.description ?? null;

    previewMutation.mutate(request, {
      onSuccess: (result) => {
        setPreview(result);
        setPreviewKey(sentKey);
        setPreviewTemplate(sentTemplate);
        setRows(
          result.items.map((item) => ({
            item,
            // Já faturado (ou possível duplicidade) nunca vai; linha com aviso
            // começa desmarcada para a pessoa olhar antes — pode corrigir o
            // vencimento e marcá-la.
            selected: !isBlocked(item) && item.warnings.length === 0,
            amount: toCurrencyInput(item.amount),
            description: item.description,
            dueDate: item.dueDate,
          })),
        );
        setShowRowErrors(false);
        setServerRowErrors({});
        setSubmitError(null);
        setSubmitConflict(false);
      },
      onError: (error) => {
        const fieldErrors: Partial<Record<ParamField, string>> = {};
        if (error instanceof ApiError) {
          for (const issue of error.issues ?? []) {
            if (
              issue.field === 'competence' ||
              issue.field === 'dueDate' ||
              issue.field === 'dueMonth'
            ) {
              fieldErrors[issue.field] = issue.message;
            }
          }
        }
        setParamErrors(fieldErrors);
        if (Object.keys(fieldErrors).length === 0) {
          toast.error(
            error instanceof Error ? error.message : 'Não foi possível carregar a prévia.',
          );
        }
      },
    });
  }

  // ---------------- Seleção e edição ----------------
  const selectable = rows.filter((row) => !isBlocked(row.item));
  const selectedRows = rows.filter((row) => row.selected);
  const nothingToIssue = rows.length > 0 && selectable.length === 0;
  const allSelected = selectable.length > 0 && selectable.every((row) => row.selected);
  const someSelected = selectable.some((row) => row.selected);
  const totalCents = selectedRows.reduce((sum, row) => sum + rowCents(row), 0);

  function updateRow(contractId: string, changes: Partial<DraftRow>, field?: RowField): void {
    setRows((current) =>
      current.map((row) => (row.item.contractId === contractId ? { ...row, ...changes } : row)),
    );
    if (field) {
      setServerRowErrors((current) => {
        const own = current[contractId];
        if (!own?.[field]) return current;
        const rest = { ...own };
        delete rest[field];
        return { ...current, [contractId]: rest };
      });
    }
  }

  function toggleAll(): void {
    const next = !allSelected;
    setRows((current) =>
      current.map((row) => (isBlocked(row.item) ? row : { ...row, selected: next })),
    );
  }

  function rowErrors(row: DraftRow): RowErrors {
    const server = serverRowErrors[row.item.contractId] ?? {};
    if (!row.selected || !preview) return server;
    return showRowErrors ? { ...validateRow(row, preview.issueDate), ...server } : server;
  }

  function handleReview(): void {
    if (!preview) return;

    if (selectedRows.length === 0) {
      toast.error('Selecione ao menos uma fatura para emitir.');
      return;
    }

    const invalid = selectedRows.filter(
      (row) => Object.keys(validateRow(row, preview.issueDate)).length > 0,
    );

    if (invalid.length > 0) {
      setShowRowErrors(true);
      toast.error(
        invalid.length === 1
          ? 'Uma linha selecionada tem erro. Corrija o campo destacado ou desmarque a linha.'
          : `${invalid.length} linhas selecionadas têm erro. Corrija os campos destacados ou desmarque as linhas.`,
      );
      return;
    }

    setSubmitError(null);
    setSubmitConflict(false);
    setConfirmOpen(true);
  }

  function handleConfirm(): void {
    if (!preview || createMutation.isPending) return;

    const request = {
      competence: preview.competence,
      description: previewTemplate,
      items: selectedRows.map((row) => ({
        contractId: row.item.contractId,
        amount: fromCents(rowCents(row)),
        description: row.description.trim(),
        dueDate: row.dueDate,
      })),
    };

    // Mesmo conteúdo, mesma chave; qualquer mudança no pedido, chave nova.
    const content = JSON.stringify(request);
    let idempotencyKey = idempotencyKeysRef.current.get(content);
    if (!idempotencyKey) {
      idempotencyKey = newIdempotencyKey();
      idempotencyKeysRef.current.set(content, idempotencyKey);
    }

    submittedOrderRef.current = request.items.map((item) => item.contractId);
    setSubmitError(null);
    setSubmitConflict(false);

    createMutation.mutate(
      { idempotencyKey, ...request },
      {
        onSuccess: (batch) => {
          if (batch.replayed) {
            toast.info(
              `O lote ${batch.number} já tinha sido criado por este envio. Abrindo o existente.`,
            );
          } else {
            toast.success(`Lote ${batch.number} criado. Gerando as faturas…`);
          }
          navigate(`/faturas/lotes/${batch.id}?processar=1${downloadPdfs ? '&pdfs=1' : ''}`);
        },
        onError: (error) => {
          // 409: a chave já criou um lote com OUTROS itens. Esta chave não
          // serve mais para este conteúdo — a próxima tentativa ganha outra —, e
          // a pessoa vê o aviso com o caminho para o lote existente.
          if (error instanceof ApiError && error.status === 409) {
            idempotencyKeysRef.current.delete(content);
            setSubmitConflict(true);
            setSubmitError(error.message);
            return;
          }

          const mapped: Record<string, RowErrors> = {};
          const general: string[] = [];

          if (error instanceof ApiError) {
            for (const issue of error.issues ?? []) {
              const match = /^items\.(\d+)\.(amount|description|dueDate|contractId)$/.exec(
                issue.field,
              );
              const contractId = match ? submittedOrderRef.current[Number(match[1])] : undefined;

              if (match && contractId) {
                const field = match[2] === 'contractId' ? 'contract' : (match[2] as RowField);
                mapped[contractId] = { ...mapped[contractId], [field]: issue.message };
              } else {
                general.push(issue.message);
              }
            }
          }

          const refused = Object.keys(mapped).length;
          if (refused > 0) {
            // Erros de linha: o diálogo fecha para a pessoa ver e corrigir as
            // linhas destacadas. Nada foi criado; corrigir muda o conteúdo, e o
            // novo envio sai com chave nova.
            setServerRowErrors(mapped);
            setConfirmOpen(false);
            toast.error(
              general[0] ??
                (refused === 1
                  ? 'A API recusou 1 linha. Corrija o campo destacado e emita de novo.'
                  : `A API recusou ${refused} linhas. Corrija os campos destacados e emita de novo.`),
            );
            return;
          }

          setSubmitError(
            general[0] ??
              (error instanceof Error ? error.message : 'Não foi possível criar o lote.'),
          );
        },
      },
    );
  }

  const isSending = createMutation.isPending;
  const issueDate = preview?.issueDate ?? today;

  return (
    <div className="space-y-5 pb-4">
      <div className="flex items-start gap-3">
        <Button variant="ghost" size="icon" className="shrink-0" asChild aria-label="Voltar">
          <Link to="/faturas">
            <ArrowLeft />
          </Link>
        </Button>
        <div className="min-w-0">
          <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            Gerar faturas em lote
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Uma fatura por contrato ativo na competência. Revise a prévia, ajuste o que precisar e
            emita — contratos já faturados no mês ficam de fora.
          </p>
        </div>
      </div>

      {/* ---------------- Parâmetros ---------------- */}
      <Card>
        <CardHeader className="pb-4">
          <CardTitle className="flex items-center gap-2 text-base">
            <CalendarClock className="size-4 text-muted-foreground" aria-hidden="true" />
            Parâmetros
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="batch-competence">Competência *</Label>
              {/* Mês e ano em seletores, não `type="month"`: este vira texto
                  livre no Firefox e no Safari de computador. */}
              <CompetenceInput
                id="batch-competence"
                value={competence}
                onChange={handleCompetenceChange}
                disabled={isSending}
                aria-invalid={Boolean(paramErrors.competence)}
              />
              <ParamHint error={paramErrors.competence}>
                Mês a que as cobranças se referem.
              </ParamHint>
            </div>

            <fieldset className="space-y-1.5 xl:col-span-2">
              <legend className="text-sm font-medium leading-none">Vencimento *</legend>
              <div className="mt-1.5 flex flex-col gap-3 sm:flex-row sm:items-start">
                <div className="flex flex-col gap-2 text-sm">
                  <label className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="due-mode"
                      className="accent-brand-600"
                      checked={dueDateMode === 'CONTRACT_DAY'}
                      onChange={() => setDueDateMode('CONTRACT_DAY')}
                    />
                    Dia de vencimento de cada contrato
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="due-mode"
                      className="accent-brand-600"
                      checked={dueDateMode === 'FIXED'}
                      onChange={() => setDueDateMode('FIXED')}
                    />
                    Mesma data para todas
                  </label>
                </div>

                <div className="min-w-0 flex-1 space-y-1.5">
                  {dueDateMode === 'CONTRACT_DAY' ? (
                    <>
                      <Label htmlFor="batch-due-month" className="text-xs">
                        Mês do vencimento
                      </Label>
                      <CompetenceInput
                        id="batch-due-month"
                        label="Mês do vencimento"
                        value={dueMonth}
                        onChange={(value) => {
                          setDueMonth(value);
                          setDueMonthTouched(true);
                        }}
                        // Vencimento no passado é recusado: anos anteriores
                        // ao corrente só alongariam a lista.
                        minYear={Number(today.slice(0, 4))}
                        disabled={isSending}
                        aria-invalid={Boolean(paramErrors.dueMonth)}
                      />
                      <ParamHint error={paramErrors.dueMonth}>
                        Cada fatura vence no dia do próprio contrato neste mês (dia 31 vira o último
                        dia nos meses curtos).
                      </ParamHint>
                    </>
                  ) : (
                    <>
                      <Label htmlFor="batch-due-date" className="text-xs">
                        Data de vencimento
                      </Label>
                      <Input
                        id="batch-due-date"
                        type="date"
                        min={today}
                        value={dueDate}
                        onChange={(event) => setDueDate(event.target.value)}
                        aria-invalid={Boolean(paramErrors.dueDate)}
                      />
                      <ParamHint error={paramErrors.dueDate}>
                        Todas as faturas do lote vencem nesta data.
                      </ParamHint>
                    </>
                  )}
                </div>
              </div>
            </fieldset>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="batch-template">Descrição</Label>
            <Input
              id="batch-template"
              value={template}
              maxLength={255}
              onChange={(event) => setTemplate(event.target.value)}
              // Em branco, a descrição sai assim: o serviço de cada contrato e o mês.
              placeholder={
                isValidCompetence(competence)
                  ? `Serviço do contrato — competência ${formatCompetence(competence)}`
                  : 'Serviço do contrato — competência'
              }
            />
          </div>

          <fieldset className="space-y-1.5 border-t border-border pt-4">
            <legend className="sr-only">Quem entra no lote</legend>
            <p className="text-sm font-medium leading-none" aria-hidden="true">
              Quem entra no lote
            </p>
            <div className="flex flex-col gap-2 pt-1.5 text-sm sm:flex-row sm:gap-6">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="scope"
                  className="accent-brand-600"
                  checked={scope === 'ALL'}
                  onChange={() => setScope('ALL')}
                />
                Todos os clientes
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="scope"
                  className="accent-brand-600"
                  checked={scope === 'FILTERED'}
                  onChange={() => setScope('FILTERED')}
                />
                Escolher clientes ou contratos
              </label>
            </div>
          </fieldset>

          {scope === 'FILTERED' && (
            <div className="grid gap-4 lg:grid-cols-3">
              <div className="space-y-1.5">
                <p className="text-sm font-medium">Clientes</p>
                <ClientMultiPicker selected={clients} onChange={setClients} />
                <p className="text-xs text-muted-foreground">
                  Nenhum escolhido = todos os clientes ativos.
                </p>
              </div>
              <div className="space-y-1.5">
                <p className="text-sm font-medium">Contratos</p>
                <ContractMultiPicker selected={contracts} onChange={setContracts} />
                <p className="text-xs text-muted-foreground">
                  Nenhum escolhido = todos os contratos ativos.
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="batch-search">Texto</Label>
                <Input
                  id="batch-search"
                  value={search}
                  maxLength={180}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Ex.: honorários, CT-2026, Padaria…"
                />
                <p className="text-xs text-muted-foreground">
                  Filtra por número ou serviço do contrato e por nome ou documento do cliente.
                </p>
              </div>
            </div>
          )}

          <div className="flex flex-col-reverse gap-3 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs text-muted-foreground">
              Entram contratos ativos, de clientes ativos, vigentes em{' '}
              {isValidCompetence(competence) ? formatCompetence(competence) : 'na competência'}.
            </p>
            <Button
              onClick={() => handleLoadPreview()}
              disabled={previewMutation.isPending || isSending}
            >
              {previewMutation.isPending ? (
                <Loader2 className="animate-spin" />
              ) : (
                <ClipboardCheck />
              )}
              {previewMutation.isPending
                ? 'Carregando…'
                : preview
                  ? 'Atualizar prévia'
                  : 'Carregar prévia'}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* ---------------- Prévia ---------------- */}
      {preview && (
        <Card className="overflow-hidden">
          <CardHeader className="pb-3">
            <CardTitle className="flex flex-wrap items-center gap-2 text-base">
              <FileStack className="size-4 text-muted-foreground" aria-hidden="true" />
              Prévia — competência {formatCompetence(preview.competence)}
              <span className="text-sm font-normal text-muted-foreground">
                · emissão {formatDate(preview.issueDate)}
              </span>
            </CardTitle>
          </CardHeader>

          <CardContent className="space-y-3 p-0">
            <div className="space-y-2 px-4">
              {isStale && (
                <Alert variant="info">
                  <Info />
                  <AlertDescription>
                    Os parâmetros mudaram depois desta prévia. Clique em “Atualizar prévia” para
                    aplicá-los — as edições feitas nas linhas serão substituídas.
                  </AlertDescription>
                </Alert>
              )}
              {preview.truncated && (
                <Alert variant="warning">
                  <AlertTriangle />
                  <AlertDescription>
                    {preview.remaining > 0
                      ? `O limite é de 500 por lote: ${
                          preview.remaining === 1
                            ? '1 contrato por faturar ficou fora'
                            : `${preview.remaining} contratos por faturar ficaram fora`
                        } desta prévia. Emita este lote e gere a prévia de novo para os que faltam.`
                      : 'Há mais de 500 contratos com estes filtros. Todos os que ainda faltam faturar estão nesta prévia; parte dos já faturados não aparece na lista.'}
                  </AlertDescription>
                </Alert>
              )}
              {nothingToIssue && (
                <Alert variant="info">
                  <Info />
                  <AlertDescription className="space-y-3">
                    <p>
                      {rows.every((row) => row.item.alreadyInvoiced)
                        ? `Nenhuma fatura a emitir: tudo já foi faturado em ${formatCompetence(preview.competence)}.`
                        : `Nenhuma fatura a emitir em ${formatCompetence(preview.competence)}. Veja o motivo em cada linha.`}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        onClick={handleNextCompetence}
                        disabled={previewMutation.isPending}
                      >
                        Ver prévia de {formatCompetence(nextCompetence(preview.competence))}
                      </Button>
                      <Button size="sm" variant="outline" asChild>
                        <Link to="/faturas/lotes">Baixar os PDFs já emitidos</Link>
                      </Button>
                    </div>
                  </AlertDescription>
                </Alert>
              )}
            </div>

            {rows.length === 0 ? (
              <EmptyState
                title="Nenhum contrato elegível"
                description={`Nenhum contrato ativo, de cliente ativo, vigente em ${formatCompetence(preview.competence)} com estes filtros.`}
                icon={FileStack}
              />
            ) : (
              <div role="table" aria-label="Prévia do lote" className="border-t border-border">
                {/* Sem nada a emitir não há o que marcar nem colunas a rotular. */}
                {!nothingToIssue && (
                  <>
                    {/* Cabeçalho só onde há colunas (md+). No celular cada linha é
                    um cartão, com o rótulo de cada campo dentro dele. */}
                    <div
                      role="row"
                      className="hidden items-center gap-3 border-b border-border bg-muted/30 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground md:grid md:grid-cols-[1.5rem_minmax(0,1.3fr)_minmax(0,2fr)_8.5rem_9.5rem] lg:grid-cols-[1.5rem_minmax(0,1.2fr)_minmax(0,0.8fr)_minmax(0,2fr)_8.5rem_9.5rem]"
                    >
                      <span role="columnheader">
                        <Checkbox
                          checked={allSelected}
                          indeterminate={someSelected && !allSelected}
                          onChange={toggleAll}
                          disabled={selectable.length === 0 || isSending}
                          aria-label="Selecionar todos"
                        />
                      </span>
                      <span role="columnheader">Cliente</span>
                      <span role="columnheader" className="hidden lg:block">
                        Contrato
                      </span>
                      <span role="columnheader">Descrição</span>
                      <span role="columnheader">Valor</span>
                      <span role="columnheader">Vencimento</span>
                    </div>

                    {/* "Selecionar todos" também no celular, onde não há cabeçalho. */}
                    <label className="flex items-center gap-2 border-b border-border px-4 py-2 text-sm md:hidden">
                      <Checkbox
                        checked={allSelected}
                        indeterminate={someSelected && !allSelected}
                        onChange={toggleAll}
                        disabled={selectable.length === 0 || isSending}
                      />
                      Selecionar todos ({selectable.length})
                    </label>
                  </>
                )}

                <ul role="rowgroup" className="divide-y divide-border">
                  {rows.map((row) =>
                    isBlocked(row.item) ? (
                      <BlockedRow key={row.item.contractId} item={row.item} />
                    ) : (
                      <PreviewRow
                        key={row.item.contractId}
                        row={row}
                        errors={rowErrors(row)}
                        minDueDate={issueDate}
                        disabled={isSending}
                        onChange={(changes, field) =>
                          updateRow(row.item.contractId, changes, field)
                        }
                      />
                    ),
                  )}
                </ul>
              </div>
            )}
          </CardContent>

          {/* Rodapé fixo: o total acompanha a rolagem de uma lista de centenas
              de linhas, e o botão de emitir está sempre à mão. */}
          {selectable.length > 0 && (
            <div className="sticky bottom-0 z-10 flex flex-col gap-3 border-t border-border bg-card px-4 py-3 shadow-[0_-4px_12px_-8px_rgba(0,0,0,0.25)] sm:flex-row sm:items-center sm:justify-between">
              <p className="text-sm" aria-live="polite" data-testid="batch-footer">
                <span className="font-semibold tabular-nums text-foreground">
                  {selectedRows.length} {selectedRows.length === 1 ? 'fatura' : 'faturas'}
                </span>
                <span className="text-muted-foreground"> · Total </span>
                <span className="font-semibold tabular-nums text-foreground">
                  {formatCurrency(fromCents(totalCents))}
                </span>
              </p>
              <Button onClick={handleReview} disabled={selectedRows.length === 0 || isSending}>
                <Send />
                Revisar e emitir
              </Button>
            </div>
          )}
        </Card>
      )}

      {/* ---------------- Confirmação ---------------- */}
      {preview && (
        <AlertDialog
          open={confirmOpen}
          onOpenChange={(open) => {
            // Fechar no meio do envio esconderia o resultado; espere a resposta.
            if (!isSending) setConfirmOpen(open);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Emitir {selectedRows.length} {selectedRows.length === 1 ? 'fatura' : 'faturas'}?
              </AlertDialogTitle>
              <AlertDialogDescription>
                Confira antes de emitir. As faturas são geradas em seguida, na tela de
                acompanhamento do lote.
              </AlertDialogDescription>
            </AlertDialogHeader>

            <dl className="divide-y divide-border rounded-md border border-border text-sm">
              <SummaryRow label="Quantidade">{selectedRows.length}</SummaryRow>
              <SummaryRow label="Total">
                <span className="font-semibold tabular-nums">
                  {formatCurrency(fromCents(totalCents))}
                </span>
              </SummaryRow>
              <SummaryRow label="Competência">{formatCompetence(preview.competence)}</SummaryRow>
              <SummaryRow label="Emissão">{formatDate(preview.issueDate)}</SummaryRow>
              <SummaryRow
                label={
                  new Set(selectedRows.map((row) => row.dueDate)).size > 1
                    ? 'Vencimentos'
                    : 'Vencimento'
                }
              >
                {describeDueDates(selectedRows.map((row) => row.dueDate))}
              </SummaryRow>
            </dl>

            <p className="text-xs text-muted-foreground">
              Se algum contrato for faturado nesta competência enquanto isso, ele é ignorado — nunca
              sai uma segunda fatura do mesmo contrato no mesmo mês.
            </p>

            <label className="flex items-start gap-2 text-sm">
              <Checkbox
                className="mt-0.5"
                checked={downloadPdfs}
                onChange={(event) => setDownloadPdfs(event.target.checked)}
                disabled={isSending}
              />
              <span>Baixar os PDFs de todas num arquivo ZIP ao terminar</span>
            </label>

            {submitError && (
              <div role="alert" className="space-y-1 text-sm text-destructive">
                <p>{submitError}</p>
                {submitConflict && (
                  <Link
                    to="/faturas/lotes"
                    className="inline-block font-medium text-brand-700 underline underline-offset-2"
                  >
                    Ver lotes emitidos
                  </Link>
                )}
              </div>
            )}

            <AlertDialogFooter>
              <AlertDialogCancel disabled={isSending}>Voltar</AlertDialogCancel>
              {/* Botão comum, não AlertDialogAction: o Action fecharia o diálogo
                  no clique, e uma falha aqui precisa continuar visível. */}
              <Button onClick={handleConfirm} disabled={isSending}>
                {isSending ? <Loader2 className="animate-spin" /> : <Send />}
                {isSending ? 'Emitindo…' : submitError ? 'Tentar de novo' : 'Emitir faturas'}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function ParamHint({ error, children }: { error: string | undefined; children: ReactNode }) {
  return error ? (
    <p role="alert" className="text-xs text-destructive">
      {error}
    </p>
  ) : (
    <p className="text-xs text-muted-foreground">{children}</p>
  );
}

function SummaryRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 px-3 py-2">
      <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right text-foreground">{children}</dd>
    </div>
  );
}

/**
 * Uma linha da prévia: cartão no celular, linha de colunas a partir de 768px.
 *
 * Markup único para as duas formas (grid que muda de colunas), em vez de uma
 * tabela e uma lista de cartões lado a lado: com duas cópias, cada campo
 * existiria duas vezes na página — e o leitor de tela e o preenchimento
 * automático do navegador não saberiam qual é o de verdade.
 */
function PreviewRow({
  row,
  errors,
  minDueDate,
  disabled,
  onChange,
}: {
  row: DraftRow;
  errors: RowErrors;
  minDueDate: string;
  disabled: boolean;
  onChange: (changes: Partial<DraftRow>, field?: RowField) => void;
}) {
  const { item } = row;
  const { warnings } = item;
  const who = `${item.clientName} (${item.contractNumber})`;

  return (
    <li
      role="row"
      aria-label={who}
      className={cn(
        'grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 px-4 py-3 md:grid-cols-[1.5rem_minmax(0,1.3fr)_minmax(0,2fr)_8.5rem_9.5rem] md:items-start lg:grid-cols-[1.5rem_minmax(0,1.2fr)_minmax(0,0.8fr)_minmax(0,2fr)_8.5rem_9.5rem]',
        !row.selected && 'opacity-80',
      )}
    >
      <span role="cell" className="pt-2.5">
        <Checkbox
          checked={row.selected}
          onChange={(event) => onChange({ selected: event.target.checked })}
          disabled={disabled}
          aria-label={`Incluir ${who}`}
        />
      </span>

      <div role="cell" className="min-w-0 pt-1.5">
        <p className="truncate text-sm font-medium text-foreground" title={item.clientName}>
          {item.clientName}
        </p>
        <p className="truncate text-xs text-muted-foreground">
          {formatCpfCnpj(item.clientDocument)}
        </p>
        <p className="truncate text-xs text-muted-foreground lg:hidden">
          {item.contractNumber} · {item.serviceType}
        </p>
        <CellError message={errors.contract} />
      </div>

      <div role="cell" className="hidden min-w-0 pt-1.5 lg:block">
        <p className="truncate text-sm text-foreground">{item.contractNumber}</p>
        <p className="truncate text-xs text-muted-foreground" title={item.serviceType}>
          {item.serviceType}
        </p>
      </div>

      {/* No celular os campos ocupam a largura toda, abaixo do nome. */}
      <div role="cell" className="col-span-2 space-y-1 md:col-span-1">
        <span className="text-xs text-muted-foreground md:hidden" aria-hidden="true">
          Descrição
        </span>
        <Input
          value={row.description}
          onChange={(event) => onChange({ description: event.target.value }, 'description')}
          disabled={disabled}
          aria-label={`Descrição — ${who}`}
          aria-invalid={Boolean(errors.description)}
          className="h-9"
        />
        <CellError message={errors.description} />
      </div>

      <div className="col-span-2 grid grid-cols-2 gap-3 md:contents">
        <div role="cell" className="min-w-0 space-y-1">
          <span className="text-xs text-muted-foreground md:hidden" aria-hidden="true">
            Valor
          </span>
          <div className="relative">
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-muted-foreground"
            >
              R$
            </span>
            <Input
              value={row.amount}
              inputMode="numeric"
              onChange={(event) => onChange({ amount: maskCurrency(event.target.value) }, 'amount')}
              disabled={disabled}
              aria-label={`Valor — ${who}`}
              aria-invalid={Boolean(errors.amount)}
              className="h-9 pl-8 text-right tabular-nums"
            />
          </div>
          <CellError message={errors.amount} />
        </div>

        <div role="cell" className="min-w-0 space-y-1">
          <span className="text-xs text-muted-foreground md:hidden" aria-hidden="true">
            Vencimento
          </span>
          {/* `min-w-0`: o campo de data do Safari do iPhone tem largura mínima
              própria, que pode passar da meia coluna do celular (390px). */}
          <Input
            type="date"
            value={row.dueDate}
            min={minDueDate}
            onChange={(event) => onChange({ dueDate: event.target.value }, 'dueDate')}
            disabled={disabled}
            aria-label={`Vencimento — ${who}`}
            aria-invalid={Boolean(errors.dueDate)}
            className="h-9 min-w-0"
          />
          <CellError message={errors.dueDate} />
        </div>
      </div>

      {warnings.length > 0 && (
        <div className="col-span-2 flex flex-wrap gap-1.5 md:col-span-full md:pl-9">
          {warnings.map((warning) => (
            <span
              key={warning}
              className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs text-amber-900"
            >
              <AlertTriangle className="size-3" aria-hidden="true" />
              {warning}
            </span>
          ))}
        </div>
      )}
    </li>
  );
}

/**
 * Contrato que não entra no lote. Só informação, sem caixa nem campos: com eles
 * desativados, a linha parecia um defeito — o cursor virava "proibido" e nada
 * dizia que o cliente já estava cobrado. O valor e o vencimento da prévia também
 * não aparecem: seriam os de uma fatura que não vai existir.
 */
function BlockedRow({ item }: { item: BatchPreviewItem }) {
  const duplicate = item.possibleDuplicate;
  const Icon = item.alreadyInvoiced ? CheckCircle2 : AlertTriangle;

  return (
    <li
      role="row"
      aria-label={`${item.clientName} (${item.contractNumber})`}
      className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 bg-muted/40 px-4 py-3"
    >
      <span role="cell" className="pt-0.5">
        <Icon
          className={cn('size-4', item.alreadyInvoiced ? 'text-emerald-600' : 'text-amber-600')}
          aria-hidden="true"
        />
      </span>

      <div role="cell" className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground" title={item.clientName}>
            {item.clientName}
          </p>
          <p className="text-xs text-muted-foreground">
            {item.contractNumber} · {item.serviceType}
          </p>
        </div>
        {item.alreadyInvoiced ? (
          <Link
            to={`/faturas/${item.alreadyInvoiced.invoiceId}`}
            className="rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-800 hover:underline"
          >
            Já faturado ({item.alreadyInvoiced.number})
          </Link>
        ) : (
          <span className="rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
            Fora do lote
          </span>
        )}
      </div>

      {duplicate && (
        <div role="cell" className="col-start-2">
          <PossibleDuplicateNote duplicate={duplicate} />
        </div>
      )}
    </li>
  );
}

/**
 * Fatura do mesmo contrato, SEM competência, emitida ou vencendo no mês: é
 * quase sempre a mensalidade deste mês, lançada à mão antes de a competência
 * existir. A linha fica de fora para não cobrar o cliente duas vezes; se a
 * fatura antiga for de outro mês, basta informar a competência nela.
 */
function PossibleDuplicateNote({
  duplicate,
}: {
  duplicate: NonNullable<BatchPreviewItem['possibleDuplicate']>;
}) {
  return (
    <div className="w-full space-y-0.5 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
      <p className="flex gap-1.5">
        <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
        <span>
          Possível duplicidade: a fatura{' '}
          <Link
            to={`/faturas/${duplicate.invoiceId}`}
            className="font-medium underline underline-offset-2"
          >
            {duplicate.number}
          </Link>{' '}
          (sem competência, emitida em {formatDate(duplicate.issueDate)}, vencimento{' '}
          {formatDate(duplicate.dueDate)}) pode ser deste mês.
        </span>
      </p>
      <p className="pl-[1.125rem]">
        Se ela for de outro mês, edite-a e informe a competência; depois atualize a prévia.
      </p>
    </div>
  );
}

function CellError({ message }: { message: string | undefined }) {
  if (!message) return null;
  return <p className="text-xs text-destructive">{message}</p>;
}
