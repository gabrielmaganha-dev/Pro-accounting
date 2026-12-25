import { useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowLeft,
  Download,
  FileArchive,
  Layers,
  Loader2,
  Pause,
  Play,
  RotateCcw,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';

import { AccessDenied } from '@/components/common/AccessDenied';
import { EmptyState } from '@/components/common/EmptyState';
import { ErrorState } from '@/components/common/ErrorState';
import { SummaryTile } from '@/components/common/SummaryTile';
import { TableSkeleton } from '@/components/common/TableSkeleton';
import { BatchItemStatusBadge, BatchStatusBadge } from '@/components/invoices/BatchStatusBadge';
import { InvoiceStatusBadge } from '@/components/invoices/InvoiceStatusBadge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useAuth } from '@/hooks/use-auth';
import { batchKeys, useInvoiceBatch } from '@/hooks/use-invoice-batches';
import { invoiceKeys } from '@/hooks/use-invoices';
import { cn } from '@/lib/utils';
import { ApiError, isNotFound } from '@/services/api';
import {
  downloadBatchPdfs,
  processBatch,
  retryBatch,
  type ZipProgress,
} from '@/services/invoice-batch.service';
import { downloadInvoicePdf } from '@/services/invoice-pdf';
import type { BatchDetail, BatchItemStatus, BatchSummary } from '@/types/invoice-batch';
import { formatCompetence } from '@/utils/competence';
import { formatCurrency, formatDate, formatDateTime } from '@/utils/format';

/**
 * Acompanhamento de um lote: gera as faturas e mostra o resultado de cada uma.
 *
 * As faturas são geradas por um laço que chama `POST /process` repetidas
 * vezes, UMA chamada por vez, enquanto houver itens na fila e a página estiver
 * aberta. Cada chamada processa uma leva curta e devolve o progresso. Isso é
 * o que permite parar a qualquer momento — fechar a aba, perder a rede,
 * apertar "Pausar" — sem perder nada: o que foi gerado está gravado, e a fila
 * continua de onde parou na próxima vez que alguém abrir esta tela.
 *
 * O laço só começa sozinho quando a pessoa acabou de confirmar a emissão (a
 * tela de criação chega com `?processar=1`). Aberto por qualquer outro caminho,
 * com itens na fila, o lote espera um clique em "Continuar processamento".
 * Pausa, erro de rede e limite de requisições o interrompem até a pessoa mandar
 * continuar.
 */
export function InvoiceBatchDetailPage() {
  const { user } = useAuth();

  if (user?.role !== 'ADMIN') {
    return (
      <AccessDenied
        description="Os lotes de faturas são exclusivos de administradores. As faturas geradas continuam visíveis na lista de faturas."
        backTo="/faturas"
        backLabel="Voltar para as faturas"
      />
    );
  }

  return <BatchView />;
}

type ItemFilter = 'ALL' | Exclude<BatchItemStatus, 'PENDING'>;

const FILTERS: Array<{ value: ItemFilter; label: string }> = [
  { value: 'ALL', label: 'Todas' },
  { value: 'CREATED', label: 'Geradas' },
  { value: 'SKIPPED', label: 'Ignoradas' },
  { value: 'FAILED', label: 'Com erro' },
];

/**
 * Espera depois da 1ª rodada vazia; dobra a cada nova rodada vazia seguida
 * (1 s, 2 s, 4 s, 8 s).
 */
const EMPTY_ROUND_FIRST_DELAY_MS = 1000;

/**
 * Rodadas vazias seguidas — fila com itens, mas nenhum gerado por esta janela
 * — até concluir que outra janela está com eles e parar de perguntar.
 */
const MAX_EMPTY_ROUNDS = 5;

const STALLED_MESSAGE =
  'Outra janela ou outro usuário parece estar processando este lote. Aguarde e clique em Continuar.';

const RATE_LIMITED_MESSAGE =
  'O servidor recebeu muitas requisições em pouco tempo e pediu uma pausa. Aguarde cerca de um minuto e clique em Continuar — nada se perdeu.';

/**
 * O laço de processamento.
 *
 * Um laço SÓ, garantido pela referência: clicar "Continuar" duas vezes, ou o
 * efeito de partida rodar de novo, não abre uma segunda fila de chamadas em
 * paralelo. Desmontar a página cancela a chamada em andamento — o servidor
 * termina a leva dele normalmente, e nada se perde.
 *
 * Rodada vazia (`processedNow === 0` com fila) quer dizer que os itens estão
 * travados por outra chamada — outra aba, outro administrador. Repetir na hora
 * só martelaria a API até o limite de requisições (300 por minuto por IP, que
 * vale para o escritório inteiro): o laço espera cada vez mais entre as
 * tentativas e, depois de algumas, para e avisa.
 */
function useBatchProcessor(batchId: string) {
  const queryClient = useQueryClient();
  const loopRef = useRef<AbortController | null>(null);
  const pauseRef = useRef(false);
  /** Encerra a espera entre rodadas: "Pausar" não aguarda os 8 s acabarem. */
  const wakeRef = useRef<(() => void) | null>(null);
  const [running, setRunning] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Parada sem falha: outra janela com os itens, ou a API pediu calma (429). */
  const [notice, setNotice] = useState<string | null>(null);

  // Ao desmontar: cancela a chamada em andamento e libera a vaga do laço. O
  // `setRunning(false)` importa no StrictMode do desenvolvimento, que desmonta
  // e remonta os efeitos: sem ele a página remontada se acharia "rodando" e não
  // retomaria o laço.
  useEffect(
    () => () => {
      loopRef.current?.abort();
      loopRef.current = null;
      setRunning(false);
      setPausing(false);
    },
    [],
  );

  const start = useCallback(() => {
    if (loopRef.current) return;

    const controller = new AbortController();
    loopRef.current = controller;
    pauseRef.current = false;
    setRunning(true);
    setPausing(false);
    setError(null);
    setNotice(null);

    const applySummary = (summary: BatchSummary) =>
      queryClient.setQueryData<BatchDetail>(batchKeys.detail(batchId), (current) =>
        current ? { ...current, ...summary } : current,
      );

    /** Espera `ms` — ou menos, se a página fechar ou alguém pausar. */
    const rest = (ms: number) =>
      new Promise<void>((resolve) => {
        // Pausado ou fechado enquanto a rodada terminava: nem começa a esperar.
        if (controller.signal.aborted || pauseRef.current) {
          resolve();
          return;
        }
        const finish = () => {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', finish);
          if (wakeRef.current === finish) wakeRef.current = null;
          resolve();
        };
        const timer = setTimeout(finish, ms);
        controller.signal.addEventListener('abort', finish);
        wakeRef.current = finish;
      });

    void (async () => {
      let generated = 0;
      let emptyRounds = 0;

      try {
        while (!controller.signal.aborted && !pauseRef.current) {
          const progress = await processBatch(batchId, controller.signal);
          generated += progress.processedNow;

          // A barra anda na hora; a tabela vem logo depois, antes da próxima
          // leva — em sequência, para uma resposta antiga nunca sobrescrever
          // uma mais nova.
          applySummary(progress.batch);
          await queryClient.refetchQueries({ queryKey: batchKeys.detail(batchId), exact: true });

          if (progress.done) break;

          if (progress.processedNow > 0) {
            emptyRounds = 0;
            continue;
          }

          emptyRounds += 1;
          if (emptyRounds >= MAX_EMPTY_ROUNDS) {
            setNotice(STALLED_MESSAGE);
            break;
          }
          await rest(EMPTY_ROUND_FIRST_DELAY_MS * 2 ** (emptyRounds - 1));
        }
      } catch (caught) {
        if (!controller.signal.aborted) {
          // 429 não é defeito: é o servidor pedindo para esperar. Tentar de
          // novo na hora só renovaria o bloqueio — o laço para e diz isso.
          if (caught instanceof ApiError && caught.status === 429) {
            setNotice(RATE_LIMITED_MESSAGE);
          } else {
            setError(
              caught instanceof ApiError
                ? caught.message
                : 'O processamento foi interrompido. Nada se perdeu: tente de novo para continuar.',
            );
          }
        }
      } finally {
        if (loopRef.current === controller) {
          loopRef.current = null;
          setRunning(false);
          setPausing(false);
        }

        if (generated > 0) {
          // Faturas novas mudam a lista de faturas, os totais e a lista de lotes.
          void queryClient.invalidateQueries({ queryKey: invoiceKeys.all });
          void queryClient.invalidateQueries({ queryKey: batchKeys.lists() });
          void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
        }
      }
    })();
  }, [batchId, queryClient]);

  /**
   * Para depois da leva em andamento — interrompê-la no meio não ganharia
   * nada. Se o laço só está esperando entre rodadas vazias, para na hora.
   */
  const pause = useCallback(() => {
    if (!loopRef.current) return;
    pauseRef.current = true;
    setPausing(true);
    wakeRef.current?.();
  }, []);

  return { running, pausing, error, notice, start, pause };
}

function BatchView() {
  const { id = '' } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { data: batch, isPending, isError, error, refetch, isFetching } = useInvoiceBatch(id);
  const processor = useBatchProcessor(id);

  const [userPaused, setUserPaused] = useState(false);
  const [filter, setFilter] = useState<ItemFilter>('ALL');
  const [confirmRetry, setConfirmRetry] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [zip, setZip] = useState<ZipProgress | null>(null);
  const [zipBusy, setZipBusy] = useState(false);
  const [pdfBusy, setPdfBusy] = useState<string | null>(null);

  /**
   * Partida automática SÓ logo depois da confirmação da emissão, que chega
   * aqui com `?processar=1`. Gerar faturas é uma escrita: quem abre um lote com
   * fila pela lista, por um link ou recarregando a página pode estar só
   * consultando — ou outro administrador já está cuidando dele.
   *
   * Referência, não estado: o pedido vale UMA vez. Com estado, uma
   * renderização urgente disparada pelo cache do React Query (que chega antes
   * da atualização comum) ainda enxergaria o valor antigo e dispararia de novo
   * — e uma segunda partida depois de um erro apagaria o aviso do erro.
   */
  const autoStartRef = useRef(searchParams.get('processar') === '1');
  /** `?pdfs=1`: baixar o ZIP quando a geração acabar. Também vale uma vez só. */
  const autoZipRef = useRef(searchParams.get('pdfs') === '1');

  // Os parâmetros saem da URL já na chegada, sem entrada nova no histórico:
  // recarregar ou voltar para esta página não gera nem baixa nada de novo.
  useEffect(() => {
    if (!searchParams.has('processar') && !searchParams.has('pdfs')) return;
    const next = new URLSearchParams(searchParams);
    next.delete('processar');
    next.delete('pdfs');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  const pending = batch?.counts.pending ?? 0;
  const { start } = processor;

  // A partida pedida vale uma vez, assim que o lote carrega.
  useEffect(() => {
    if (!autoStartRef.current || !batch) return;
    autoStartRef.current = false;
    if (batch.counts.pending > 0) start();
  }, [batch, start]);

  const downloadZip = useCallback(async (target: BatchDetail): Promise<void> => {
    setZipBusy(true);
    setZip({ done: 0, total: target.counts.created, parts: 0 });
    try {
      const result = await downloadBatchPdfs(target, setZip);
      toast.success(
        result.files === 1 ? 'ZIP com 1 PDF baixado.' : `ZIP com ${result.files} PDFs baixado.`,
      );
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : 'Não foi possível baixar os PDFs.');
    } finally {
      setZipBusy(false);
      setZip(null);
    }
  }, []);

  // Fila zerada e laço parado: a hora de baixar os PDFs pedidos na confirmação.
  // Se a geração parou no meio (pausa, erro), o pedido espera ela terminar.
  useEffect(() => {
    if (!autoZipRef.current || !batch || batch.counts.pending > 0 || processor.running) return;
    autoZipRef.current = false;
    if (batch.counts.created > 0) void downloadZip(batch);
  }, [batch, processor.running, downloadZip]);

  // Sair da página no meio só PAUSA (nada se perde), mas a pessoa pode achar
  // que o lote ficou pronto — o aviso do navegador evita a surpresa.
  useEffect(() => {
    if (!processor.running) return;

    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [processor.running]);

  const items = useMemo(
    () => (batch ? batch.items.filter((item) => filter === 'ALL' || item.status === filter) : []),
    [batch, filter],
  );

  if (isPending) return <DetailSkeleton />;

  if (isError && !batch) {
    if (isNotFound(error)) {
      return (
        <Card>
          <EmptyState
            title="Lote não encontrado"
            description="O endereço pode estar incorreto."
            icon={Layers}
            action={
              <Button asChild variant="outline" size="sm">
                <Link to="/faturas/lotes">Ver lotes emitidos</Link>
              </Button>
            }
          />
        </Card>
      );
    }

    return (
      <Card>
        <ErrorState
          title="Não foi possível carregar o lote"
          description={error instanceof Error ? error.message : undefined}
          onRetry={() => void refetch()}
          isRetrying={isFetching}
        />
      </Card>
    );
  }

  if (!batch) return null;

  const { counts } = batch;
  const processed = counts.created + counts.skipped + counts.failed;
  // Para baixo: arredondar mostraria "100%" com 499 de 500 — e a pessoa
  // fecharia a página achando que acabou.
  const percent = counts.total > 0 ? Math.floor((processed / counts.total) * 100) : 100;
  const processedText = `${processed} de ${counts.total} ${counts.total === 1 ? 'processada' : 'processadas'}`;
  const singleFailure = counts.failed === 1;

  function handleContinue(): void {
    setUserPaused(false);
    processor.start();
  }

  function handlePause(): void {
    setUserPaused(true);
    processor.pause();
  }

  async function handleRetry(): Promise<void> {
    setRetrying(true);
    try {
      const progress = await retryBatch(batch!.id);
      queryClient.setQueryData<BatchDetail>(batchKeys.detail(batch!.id), (current) =>
        current ? { ...current, ...progress.batch } : current,
      );
      await queryClient.refetchQueries({ queryKey: batchKeys.detail(batch!.id), exact: true });
      setConfirmRetry(false);
      toast.success(
        singleFailure
          ? 'A fatura com erro voltou para a fila.'
          : 'As faturas com erro voltaram para a fila.',
      );
      setFilter('ALL');
      handleContinue();
    } catch (caught) {
      setConfirmRetry(false);
      toast.error(caught instanceof Error ? caught.message : 'Não foi possível repetir as falhas.');
    } finally {
      setRetrying(false);
    }
  }

  async function handleItemPdf(invoice: { id: string; number: string }): Promise<void> {
    setPdfBusy(invoice.id);
    try {
      await downloadInvoicePdf(invoice);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : 'Não foi possível baixar o PDF.');
    } finally {
      setPdfBusy(null);
    }
  }

  const filterCount: Record<ItemFilter, number> = {
    ALL: counts.total,
    CREATED: counts.created,
    SKIPPED: counts.skipped,
    FAILED: counts.failed,
  };

  return (
    <div className="space-y-5">
      {/* ---------------- Cabeçalho ---------------- */}
      <div className="flex flex-wrap items-start gap-3">
        <Button variant="ghost" size="icon" asChild aria-label="Voltar">
          <Link to="/faturas/lotes">
            <ArrowLeft />
          </Link>
        </Button>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
              Lote {batch.number}
            </h2>
            <BatchStatusBadge counts={counts} />
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Competência {formatCompetence(batch.competence)} · emitido por {batch.createdByName} em{' '}
            {formatDateTime(batch.createdAt)}
            {batch.completedAt ? ` · concluído em ${formatDateTime(batch.completedAt)}` : ''}
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          {counts.failed > 0 && (
            <Button
              variant="outline"
              onClick={() => setConfirmRetry(true)}
              disabled={processor.running || retrying}
            >
              <RotateCcw />
              {singleFailure ? 'Repetir a que falhou' : 'Repetir as que falharam'}
            </Button>
          )}
          {counts.created > 0 && (
            <Button
              variant="outline"
              onClick={() => void downloadZip(batch)}
              disabled={zipBusy || processor.running}
              title={processor.running ? 'Aguarde o fim do processamento.' : undefined}
            >
              {zipBusy ? <Loader2 className="animate-spin" /> : <FileArchive />}
              {zipBusy && zip ? `Baixando PDFs… ${zip.done} de ${zip.total}` : 'Baixar PDFs (ZIP)'}
            </Button>
          )}
        </div>
      </div>

      {/* ---------------- Progresso ---------------- */}
      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium text-foreground">
            {processedText}{' '}
            <span className="font-normal text-muted-foreground">({percent}%)</span>
          </p>

          {pending > 0 &&
            (processor.running ? (
              <Button
                variant="outline"
                size="sm"
                onClick={handlePause}
                disabled={processor.pausing}
              >
                {processor.pausing ? <Loader2 className="animate-spin" /> : <Pause />}
                {processor.pausing ? 'Pausando…' : 'Pausar'}
              </Button>
            ) : (
              !processor.error && (
                <Button size="sm" onClick={handleContinue}>
                  <Play />
                  Continuar processamento
                </Button>
              )
            ))}
        </div>

        <div
          role="progressbar"
          aria-label="Progresso do lote"
          aria-valuemin={0}
          aria-valuemax={counts.total}
          aria-valuenow={processed}
          aria-valuetext={processedText}
          className="h-2.5 w-full overflow-hidden rounded-full bg-secondary"
        >
          <div
            className={cn(
              'h-full rounded-full transition-[width] duration-500',
              counts.failed > 0 ? 'bg-amber-500' : 'bg-brand-600',
            )}
            style={{ width: `${percent}%` }}
          />
        </div>

        <p className="text-xs text-muted-foreground" aria-live="polite">
          {processor.running
            ? 'Gerando faturas… Mantenha esta página aberta até terminar.'
            : pending > 0
              ? processor.error
                ? 'Processamento interrompido.'
                : processor.notice || userPaused
                  ? 'Processamento pausado. O que já foi gerado está gravado.'
                  : // Aberto sem a partida automática: nada é gerado sem um clique.
                    `Este lote tem ${pending} ${pending === 1 ? 'cobrança' : 'cobranças'} na fila. Clique em “Continuar processamento” para gerar as faturas.`
              : counts.failed > 0
                ? 'Concluído com falhas. Veja o motivo de cada uma em “Com erro”.'
                : 'Concluído.'}
        </p>

        {processor.notice && pending > 0 && !processor.running && (
          <Alert variant="warning">
            <AlertTriangle />
            <AlertTitle>Processamento pausado</AlertTitle>
            <AlertDescription>
              <p>{processor.notice}</p>
            </AlertDescription>
          </Alert>
        )}

        {processor.error && pending > 0 && (
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertTitle>O processamento parou</AlertTitle>
            <AlertDescription className="space-y-2">
              <p>{processor.error}</p>
              <p>Nada se perdeu: o processamento continua do ponto em que parou.</p>
              <Button size="sm" variant="outline" onClick={handleContinue}>
                <RotateCcw />
                Tentar de novo
              </Button>
            </AlertDescription>
          </Alert>
        )}
      </Card>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <SummaryTile
          label="Total do lote"
          value={formatCurrency(batch.totalAmount)}
          hint={`${batch.totalItems} ${batch.totalItems === 1 ? 'fatura' : 'faturas'}`}
        />
        <SummaryTile
          label="Geradas"
          value={String(counts.created)}
          hint={formatCurrency(batch.createdAmount)}
          tone="text-emerald-700"
        />
        <SummaryTile
          label="Ignoradas"
          value={String(counts.skipped)}
          // Já faturada ou possível duplicidade: o motivo certo está na linha.
          hint={counts.skipped > 0 ? 'Veja o motivo em cada linha' : undefined}
          tone="text-muted-foreground"
        />
        <SummaryTile
          label="Com erro"
          value={String(counts.failed)}
          hint={
            counts.failed > 0
              ? singleFailure
                ? 'Pode ser repetida'
                : 'Podem ser repetidas'
              : undefined
          }
          tone={counts.failed > 0 ? 'text-red-700' : 'text-foreground'}
        />
      </div>

      {/* ---------------- Itens ---------------- */}
      <Card className="overflow-hidden">
        {/* As abas quebram linha em vez de rolar: no celular a rolagem sem
            barra escondia "Com erro" — justamente a que mais importa — sem
            nenhum sinal de que havia mais uma aba. */}
        <div
          className="flex flex-wrap gap-1 border-b border-border p-2"
          role="group"
          aria-label="Filtrar por situação"
        >
          {FILTERS.map((option) => (
            <Button
              key={option.value}
              size="sm"
              variant={filter === option.value ? 'default' : 'ghost'}
              aria-pressed={filter === option.value}
              onClick={() => setFilter(option.value)}
              className="shrink-0"
            >
              {option.label} ({filterCount[option.value]})
            </Button>
          ))}
        </div>

        {items.length === 0 ? (
          <EmptyState
            title="Nenhuma fatura nesta situação"
            description="Escolha outra aba para ver as demais."
            icon={Layers}
            compact
          />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Cliente</TableHead>
                <TableHead className="hidden md:table-cell">Contrato</TableHead>
                <TableHead className="text-right md:text-left">Valor</TableHead>
                <TableHead className="hidden lg:table-cell">Vencimento</TableHead>
                <TableHead className="hidden sm:table-cell">Situação</TableHead>
                <TableHead className="hidden md:table-cell">Fatura</TableHead>
                <TableHead className="hidden xl:table-cell">Motivo</TableHead>
                <TableHead className="hidden w-[60px] text-right sm:table-cell">Ações</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <TableRow key={item.id}>
                  {/* No celular esta célula é o bloco do item inteiro: nome
                      quebrando linha (truncado em 220px ele empurrava a tabela
                      para fora da tela), situação, fatura, motivo e o botão do
                      PDF — que numa coluna própria ficava fora da área visível. */}
                  <TableCell>
                    <p className="break-words font-medium text-foreground sm:max-w-[220px] sm:truncate">
                      {item.clientName}
                    </p>
                    <p className="text-xs text-muted-foreground md:hidden">{item.contractNumber}</p>
                    <div className="mt-1 sm:hidden">
                      <BatchItemStatusBadge status={item.status} />
                    </div>
                    {item.invoice && (
                      <Link
                        to={`/faturas/${item.invoice.id}`}
                        className="text-xs font-medium text-brand-700 underline-offset-2 hover:underline md:hidden"
                      >
                        {item.invoice.number}
                      </Link>
                    )}
                    {item.message && (
                      <p className="max-w-[260px] whitespace-normal text-xs text-muted-foreground xl:hidden">
                        {item.message}
                      </p>
                    )}
                    {item.status === 'CREATED' && item.invoice && (
                      <div className="mt-2 sm:hidden">
                        <ItemPdfButton
                          invoice={item.invoice}
                          busy={pdfBusy === item.invoice.id}
                          onDownload={handleItemPdf}
                          withLabel
                        />
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap md:table-cell">
                    {item.contractNumber}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right tabular-nums md:text-left">
                    {formatCurrency(item.amount)}
                    <p className="text-xs text-muted-foreground lg:hidden">
                      vence {formatDate(item.dueDate)}
                    </p>
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap lg:table-cell">
                    {formatDate(item.dueDate)}
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    <BatchItemStatusBadge status={item.status} />
                  </TableCell>
                  <TableCell className="hidden md:table-cell">
                    {item.invoice ? (
                      <div className="space-y-1">
                        <Link
                          to={`/faturas/${item.invoice.id}`}
                          className="whitespace-nowrap font-medium text-brand-700 underline-offset-2 hover:underline"
                        >
                          {item.invoice.number}
                        </Link>
                        <div>
                          <InvoiceStatusBadge status={item.invoice.status} />
                        </div>
                      </div>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="hidden max-w-[280px] whitespace-normal text-sm text-muted-foreground xl:table-cell">
                    {item.message ?? '—'}
                  </TableCell>
                  <TableCell className="hidden text-right sm:table-cell">
                    {item.status === 'CREATED' && item.invoice ? (
                      <ItemPdfButton
                        invoice={item.invoice}
                        busy={pdfBusy === item.invoice.id}
                        onDownload={handleItemPdf}
                      />
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>

      <AlertDialog open={confirmRetry} onOpenChange={(open) => !retrying && setConfirmRetry(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {singleFailure ? 'Repetir a que falhou?' : `Repetir as ${counts.failed} que falharam?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {singleFailure
                ? 'A fatura com erro volta para a fila e é gerada de novo.'
                : 'As faturas com erro voltam para a fila e são geradas de novo.'}{' '}
              As já geradas não mudam nem se repetem. Se o motivo da falha continuar (contrato
              encerrado, cliente inativo), a fatura falha outra vez — corrija o cadastro antes.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={retrying}>Voltar</AlertDialogCancel>
            <Button onClick={() => void handleRetry()} disabled={retrying}>
              {retrying ? <Loader2 className="animate-spin" /> : <RotateCcw />}
              {retrying ? 'Repetindo…' : 'Repetir falhas'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * Baixar o PDF de uma fatura gerada. Aparece em dois lugares — coluna "Ações"
 * a partir de 640px, dentro do bloco do item no celular — e cada um some na
 * faixa do outro, então nunca há dois na tela.
 */
function ItemPdfButton({
  invoice,
  busy,
  onDownload,
  withLabel = false,
}: {
  invoice: { id: string; number: string };
  busy: boolean;
  onDownload: (invoice: { id: string; number: string }) => Promise<void>;
  withLabel?: boolean;
}) {
  return (
    <Button
      variant={withLabel ? 'outline' : 'ghost'}
      size={withLabel ? 'sm' : 'icon'}
      onClick={() => void onDownload(invoice)}
      disabled={busy}
      aria-label={`Baixar PDF da fatura ${invoice.number}`}
      title="Baixar PDF"
    >
      {busy ? <Loader2 className="animate-spin" /> : <Download />}
      {withLabel && 'Baixar PDF'}
    </Button>
  );
}

function DetailSkeleton() {
  return (
    <div className="space-y-5">
      <Skeleton className="h-9 w-72" />
      <Skeleton className="h-24 w-full rounded-lg" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map((index) => (
          <Skeleton key={index} className="h-20 w-full rounded-lg" />
        ))}
      </div>
      <Card className="overflow-hidden">
        <TableSkeleton />
      </Card>
    </div>
  );
}
