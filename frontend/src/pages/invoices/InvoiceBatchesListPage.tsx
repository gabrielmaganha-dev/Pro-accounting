import { ArrowLeft, Layers, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { AccessDenied } from '@/components/common/AccessDenied';
import { EmptyState } from '@/components/common/EmptyState';
import { ErrorState } from '@/components/common/ErrorState';
import { Pagination } from '@/components/common/Pagination';
import { TableSkeleton } from '@/components/common/TableSkeleton';
import { BatchStatusBadge } from '@/components/invoices/BatchStatusBadge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useAuth } from '@/hooks/use-auth';
import { useInvoiceBatches } from '@/hooks/use-invoice-batches';
import type { BatchCounts } from '@/types/invoice-batch';
import { formatCompetence } from '@/utils/competence';
import { formatCurrency, formatDateTime } from '@/utils/format';

const PAGE_SIZE = 20;

/** Lotes emitidos, do mais recente para o mais antigo. Só administradores. */
export function InvoiceBatchesListPage() {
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

  return <BatchList />;
}

/** "12 geradas · 1 ignorada · 2 com erro", omitindo os zeros. */
function countsText(counts: BatchCounts): string {
  const parts = [`${counts.created} ${counts.created === 1 ? 'gerada' : 'geradas'}`];
  if (counts.skipped)
    parts.push(`${counts.skipped} ${counts.skipped === 1 ? 'ignorada' : 'ignoradas'}`);
  if (counts.failed) parts.push(`${counts.failed} com erro`);
  if (counts.pending) parts.push(`${counts.pending} na fila`);
  return parts.join(' · ');
}

function BatchList() {
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const { data, isPending, isFetching, isError, error, refetch } = useInvoiceBatches(
    page,
    PAGE_SIZE,
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <Button variant="ghost" size="icon" className="shrink-0" asChild aria-label="Voltar">
            <Link to="/faturas">
              <ArrowLeft />
            </Link>
          </Button>
          <div>
            <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
              Lotes emitidos
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {data
                ? `${data.total} ${data.total === 1 ? 'lote' : 'lotes'}`
                : isError
                  ? 'Lista indisponível no momento'
                  : 'Carregando…'}
            </p>
          </div>
        </div>

        <Button asChild>
          <Link to="/faturas/lote/novo">
            <Plus />
            Gerar faturas em lote
          </Link>
        </Button>
      </div>

      <Card className="overflow-hidden">
        {isError && !data ? (
          <ErrorState
            title="Não foi possível carregar os lotes"
            description={error instanceof Error ? error.message : undefined}
            onRetry={() => void refetch()}
            isRetrying={isFetching}
          />
        ) : isPending ? (
          <TableSkeleton />
        ) : data && data.items.length === 0 ? (
          <EmptyState
            title="Nenhum lote emitido"
            description="Gere as mensalidades de todos os contratos ativos de uma vez, revisando antes de emitir."
            icon={Layers}
            action={
              <Button asChild size="sm">
                <Link to="/faturas/lote/novo">
                  <Plus />
                  Gerar faturas em lote
                </Link>
              </Button>
            }
          />
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Lote</TableHead>
                  <TableHead className="hidden md:table-cell">Competência</TableHead>
                  <TableHead className="hidden lg:table-cell">Emitido</TableHead>
                  <TableHead className="text-right md:text-left">Total</TableHead>
                  <TableHead className="hidden xl:table-cell">Faturas</TableHead>
                  <TableHead className="hidden sm:table-cell">Situação</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data?.items.map((batch) => (
                  <TableRow
                    key={batch.id}
                    className="cursor-pointer"
                    onClick={() => navigate(`/faturas/lotes/${batch.id}`)}
                  >
                    <TableCell>
                      <Link
                        to={`/faturas/lotes/${batch.id}`}
                        onClick={(event) => event.stopPropagation()}
                        className="whitespace-nowrap font-medium text-foreground underline-offset-2 hover:underline"
                      >
                        {batch.number}
                      </Link>
                      <p className="text-xs text-muted-foreground md:hidden">
                        Competência {formatCompetence(batch.competence)}
                      </p>
                      <p className="text-xs text-muted-foreground lg:hidden">
                        {formatDateTime(batch.createdAt)} · {batch.createdByName}
                      </p>
                      <div className="mt-1 sm:hidden">
                        <BatchStatusBadge counts={batch.counts} />
                      </div>
                    </TableCell>
                    <TableCell className="hidden whitespace-nowrap md:table-cell">
                      {formatCompetence(batch.competence)}
                    </TableCell>
                    <TableCell className="hidden lg:table-cell">
                      <p className="whitespace-nowrap">{formatDateTime(batch.createdAt)}</p>
                      <p className="text-xs text-muted-foreground">por {batch.createdByName}</p>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-right tabular-nums md:text-left">
                      {formatCurrency(batch.totalAmount)}
                      <p className="text-xs text-muted-foreground">
                        {batch.totalItems} {batch.totalItems === 1 ? 'fatura' : 'faturas'}
                      </p>
                      <p className="text-xs text-muted-foreground xl:hidden">
                        {countsText(batch.counts)}
                      </p>
                    </TableCell>
                    <TableCell className="hidden text-sm xl:table-cell">
                      {countsText(batch.counts)}
                    </TableCell>
                    <TableCell className="hidden sm:table-cell">
                      <BatchStatusBadge counts={batch.counts} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>

            {data && (
              <Pagination
                page={data.page}
                pageSize={data.pageSize}
                total={data.total}
                totalPages={data.totalPages}
                onPageChange={setPage}
                disabled={isFetching}
              />
            )}
          </>
        )}
      </Card>
    </div>
  );
}
