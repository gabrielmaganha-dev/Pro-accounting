import { ArrowLeft, ReceiptText } from 'lucide-react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { AccessDenied } from '@/components/common/AccessDenied';
import { EmptyState } from '@/components/common/EmptyState';
import { ErrorState } from '@/components/common/ErrorState';
import { InvoiceForm } from '@/components/invoices/InvoiceForm';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useClient } from '@/hooks/use-clients';
import { useContract } from '@/hooks/use-contracts';
import { useCreateInvoice, useInvoice, useUpdateInvoice } from '@/hooks/use-invoices';
import { useInvoicePermissions } from '@/hooks/use-settings';
import { ApiError } from '@/services/api';
import type { InvoicePayload } from '@/types/invoice';

/**
 * Emissão e edição de fatura.
 *
 * Uma página para os dois casos: o formulário é idêntico, muda apenas a origem
 * dos valores iniciais e o destino da submissão. Duas páginas quase iguais
 * divergiriam na primeira vez que um campo fosse acrescentado.
 */
export function InvoiceFormPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const isEditing = Boolean(id);

  /**
   * Cliente e contrato pré-selecionados pela URL.
   *
   * É o caminho vindo dos botões "Nova fatura" das fichas de cliente e de
   * contrato: quem já está olhando um contrato não deveria precisar buscá-lo
   * de novo na tela seguinte. Ao vir de um contrato, o cliente é deduzido dele
   * — não há como escolher um par incoerente.
   */
  const presetClientId = searchParams.get('clienteId') ?? undefined;
  const presetContractId = searchParams.get('contratoId') ?? undefined;

  const { data: presetContract } = useContract(isEditing ? undefined : presetContractId);
  const { data: presetClient } = useClient(
    isEditing ? undefined : (presetContract?.clientId ?? presetClientId),
  );

  const { data: invoice, isPending, isError, error, refetch, isFetching } = useInvoice(id);
  const createMutation = useCreateInvoice();
  const updateMutation = useUpdateInvoice(id ?? '');

  const isSubmitting = createMutation.isPending || updateMutation.isPending;

  // O administrador pode ter restringido emissão e edição aos administradores.
  // Quem chega por link direto vê o motivo em vez de um formulário que a API
  // recusaria só no fim, depois de tudo preenchido.
  const permissions = useInvoicePermissions();

  function handleSubmit(payload: InvoicePayload): void {
    if (isEditing && id) {
      updateMutation.mutate(payload, {
        onSuccess: () => navigate(`/faturas/${id}`),
      });
      return;
    }

    createMutation.mutate(payload, {
      onSuccess: (created) => navigate(`/faturas/${created.id}`),
    });
  }

  function handleCancel(): void {
    navigate(isEditing && id ? `/faturas/${id}` : '/faturas');
  }

  // Funcionário com as configurações fora do ar: sem elas não dá para saber se
  // ele pode emitir, e o esqueleto ficaria na tela para sempre.
  if (permissions.isError) {
    return (
      <Card>
        <ErrorState
          title="Não foi possível verificar suas permissões"
          description="As configurações do sistema não carregaram, e são elas que dizem se você pode emitir e editar faturas."
          onRetry={permissions.refetch}
          isRetrying={permissions.isFetching}
        />
      </Card>
    );
  }

  if (!permissions.isReady) {
    return <FormSkeleton />;
  }

  if (!permissions.canIssueInvoices) {
    return (
      <AccessDenied
        description="O administrador restringiu a emissão e a edição de faturas a administradores. Você continua podendo consultar as faturas, o PDF e o Pix."
        backTo={isEditing && id ? `/faturas/${id}` : '/faturas'}
        backLabel={isEditing ? 'Voltar para a fatura' : 'Voltar para as faturas'}
      />
    );
  }

  // Só o 404 significa que o registro não existe. Rede fora, 500 e limite de
  // requisições são falhas passageiras: dizer "não existe ou foi removido"
  // nesses casos faria o usuário achar que o cadastro foi apagado.
  // `!invoice`: com o registro já carregado, uma falha do refetch em segundo
  // plano NÃO pode desmontar o formulário — levaria embora o que o usuário já
  // digitou. A tela de erro só entra quando não há nada para editar.
  if (
    isEditing &&
    isError &&
    !invoice &&
    !(error instanceof ApiError && error.status === 404)
  ) {
    return (
      <Card>
        <ErrorState
          title="Não foi possível carregar a fatura"
          description={error instanceof Error ? error.message : undefined}
          onRetry={() => void refetch()}
          isRetrying={isFetching}
        />
      </Card>
    );
  }

  if (isEditing && isError && !invoice) {
    return (
      <Card>
        <EmptyState
          title="Fatura não encontrada"
          description="A fatura que você tentou editar não existe ou foi removida."
          icon={ReceiptText}
          action={
            <Button asChild variant="outline" size="sm">
              <Link to="/faturas">Voltar para a lista</Link>
            </Button>
          }
        />
      </Card>
    );
  }

  if (isEditing && isPending) {
    return <FormSkeleton />;
  }

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3">
        <Button variant="ghost" size="icon" className="shrink-0" asChild aria-label="Voltar">
          <Link to={isEditing && id ? `/faturas/${id}` : '/faturas'}>
            <ArrowLeft />
          </Link>
        </Button>

        <div>
          <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            {isEditing ? 'Editar fatura' : 'Nova fatura'}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {isEditing
              ? 'As alterações ficam registradas no histórico da fatura.'
              : 'Os campos marcados com * são obrigatórios. A situação é definida pelo sistema.'}
          </p>
        </div>
      </div>

      <InvoiceForm
        {...(invoice ? { invoice } : {})}
        {...(presetClient
          ? {
              initialClient: {
                id: presetClient.id,
                name: presetClient.name,
                companyName: presetClient.companyName,
                cpfCnpj: presetClient.cpfCnpj,
                status: presetClient.status,
              },
            }
          : {})}
        {...(presetContract ? { initialContractId: presetContract.id } : {})}
        onSubmit={handleSubmit}
        onCancel={handleCancel}
        isSubmitting={isSubmitting}
        serverError={isEditing ? updateMutation.error : createMutation.error}
      />
    </div>
  );
}

function FormSkeleton() {
  return (
    <div className="space-y-5">
      <Skeleton className="h-9 w-56" />
      {[0, 1].map((index) => (
        <Card key={index}>
          <CardHeader className="pb-4">
            <Skeleton className="h-4 w-32" />
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
