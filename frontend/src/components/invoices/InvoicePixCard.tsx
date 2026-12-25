import { Copy, Info, Loader2, QrCode, Settings as SettingsIcon } from 'lucide-react';
import { useRef } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';

import { ErrorState } from '@/components/common/ErrorState';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { useInvoicePix } from '@/hooks/use-invoices';
import { formatCurrency, formatDate } from '@/utils/format';
import { PIX_KEY_TYPE_LABELS, formatPixKey } from '@/utils/pix';

/**
 * "Pagar com Pix" na ficha da fatura.
 *
 * QR Code e código copia e cola gerados pela API com o SALDO em aberto. É Pix
 * estático: o sistema não fica sabendo do pagamento, e a nota fixa no fim do
 * cartão diz isso — quem copia o código para mandar ao cliente precisa saber
 * que a baixa continua sendo manual.
 */
interface InvoicePixCardProps {
  invoiceId: string;
  isAdmin: boolean;
  /** Muda a nota final: quem não pode dar baixa é orientado a pedir a quem pode. */
  canRegisterPayments: boolean;
}

export function InvoicePixCard({ invoiceId, isAdmin, canRegisterPayments }: InvoicePixCardProps) {
  const { data: pix, isPending, isError, error, refetch, isFetching } = useInvoicePix(invoiceId);
  const codeRef = useRef<HTMLTextAreaElement>(null);

  /**
   * O valor do QR é o SALDO, e o saldo muda com cada pagamento registrado ou
   * estornado. O React Query mantém os dados antigos enquanto busca os novos
   * (e também depois de uma busca que falhou) — exibi-los aqui deixaria
   * copiar um código com o valor errado. Então: busca nova em andamento
   * esconde o código; busca que falhou mostra o erro, nunca o QR antigo.
   */
  const isRefreshing = isFetching && !isPending && !isError;

  /**
   * Copia o código. A API de área de transferência só existe em contexto
   * seguro (HTTPS) e pode ser negada pelo navegador; nesse caso o texto é
   * selecionado e copiado do jeito antigo — e, se nem isso der, fica
   * selecionado para a pessoa copiar com Ctrl+C.
   */
  async function handleCopy(code: string): Promise<void> {
    try {
      if (!navigator.clipboard) throw new Error('sem clipboard');
      await navigator.clipboard.writeText(code);
      toast.success('Código Pix copiado.');
      return;
    } catch {
      // Segue para o método antigo.
    }

    const field = codeRef.current;
    field?.focus();
    field?.select();

    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }

    if (copied) toast.success('Código Pix copiado.');
    else toast.error('Não foi possível copiar sozinho. O código está selecionado: use Ctrl+C.');
  }

  return (
    <Card>
      <CardHeader className="pb-4">
        <CardTitle className="flex items-center gap-2 text-base">
          <QrCode className="size-4 text-muted-foreground" aria-hidden="true" />
          Pagar com Pix
        </CardTitle>
      </CardHeader>

      <CardContent>
        {isPending ? (
          <div className="flex flex-col gap-4 sm:flex-row" role="status" aria-label="Gerando o Pix">
            <Skeleton className="size-44 shrink-0 rounded-lg" />
            <div className="flex-1 space-y-3">
              <Skeleton className="h-6 w-40" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          </div>
        ) : isError ? (
          <ErrorState
            title="Não foi possível gerar o Pix"
            description={error instanceof Error ? error.message : undefined}
            onRetry={() => void refetch()}
            isRetrying={isFetching}
            compact
          />
        ) : isRefreshing ? (
          <div className="flex flex-col gap-4 sm:flex-row" role="status">
            <div className="relative size-44 shrink-0 self-center sm:self-start">
              <Skeleton className="size-full rounded-lg" />
              <Loader2
                className="absolute inset-0 m-auto size-6 animate-spin text-muted-foreground"
                aria-hidden="true"
              />
            </div>
            <div className="flex-1 space-y-1.5 text-sm">
              <p className="font-medium text-foreground">Atualizando o Pix…</p>
              <p className="text-muted-foreground">
                O valor acompanha o saldo da fatura. O QR Code e o código aparecem de novo assim
                que o valor atualizado chegar.
              </p>
            </div>
          </div>
        ) : pix && !pix.available ? (
          <div className="flex flex-col items-start gap-3 rounded-lg border border-border bg-muted/40 p-4 text-sm">
            <p className="text-muted-foreground">{pix.message}</p>
            {isAdmin && (pix.reason === 'NOT_CONFIGURED' || pix.reason === 'DISABLED') && (
              <Button asChild variant="outline" size="sm">
                <Link to="/configuracoes?aba=pix">
                  <SettingsIcon />
                  Configurações → Pix
                </Link>
              </Button>
            )}
          </div>
        ) : pix && pix.available ? (
          <div className="space-y-4">
            <div className="flex flex-col gap-5 sm:flex-row">
              <img
                src={pix.qrCodeDataUrl}
                alt={`QR Code Pix da fatura ${pix.invoiceNumber}, ${formatCurrency(pix.amount)}`}
                className="size-44 shrink-0 self-center rounded-lg border border-border bg-white p-2 sm:self-start"
              />

              <div className="min-w-0 flex-1 space-y-3">
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    {pix.partial ? 'Valor (saldo em aberto)' : 'Valor'}
                  </p>
                  <p className="text-2xl font-semibold tabular-nums text-foreground">
                    {formatCurrency(pix.amount)}
                  </p>
                  {pix.partial && (
                    <p className="text-xs text-muted-foreground">
                      Valor da fatura {formatCurrency(pix.invoiceAmount)} — já há pagamento parcial
                      registrado.
                    </p>
                  )}
                </div>

                <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm min-[480px]:grid-cols-2">
                  <PixField label="Beneficiário" value={pix.merchantName} />
                  <PixField label="Cidade" value={pix.merchantCity} />
                  <PixField
                    label="Chave"
                    value={`${PIX_KEY_TYPE_LABELS[pix.keyType]} ${formatPixKey(pix.keyType, pix.key)}`}
                  />
                  <PixField label="Identificação (TXID)" value={pix.txid} mono />
                  <PixField label="Vencimento" value={formatDate(pix.dueDate)} />
                </dl>
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor={`pix-code-${invoiceId}`}
                className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
              >
                Pix Copia e Cola
              </label>
              <Textarea
                id={`pix-code-${invoiceId}`}
                ref={codeRef}
                readOnly
                rows={3}
                value={pix.brCode}
                onFocus={(event) => event.currentTarget.select()}
                className="resize-none break-all font-mono text-xs"
              />
              <Button type="button" onClick={() => void handleCopy(pix.brCode)}>
                <Copy />
                Copiar código
              </Button>
            </div>

            <p className="flex gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <Info className="mt-0.5 size-4 shrink-0 text-amber-700" aria-hidden="true" />
              {canRegisterPayments
                ? "Pix estático: o pagamento não é confirmado automaticamente. Depois de conferir o extrato, registre o pagamento em 'Registrar pagamento'."
                : 'Pix estático: o pagamento não é confirmado automaticamente. Depois de conferir o extrato, peça a um administrador para registrar o pagamento.'}
            </p>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function PixField({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={
          mono ? 'break-all font-mono text-xs text-foreground' : 'break-words text-foreground'
        }
      >
        {value}
      </dd>
    </div>
  );
}
