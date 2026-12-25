import { Loader2, Save, UserCog } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { useUpdatePermissions } from '@/hooks/use-settings';
import type { Settings } from '@/types/settings';

/**
 * O que o FUNCIONÁRIO pode fazer no módulo de faturas.
 *
 * O administrador pode tudo, sempre — estas chaves só restringem o outro
 * perfil. Cancelar, reabrir, estornar, excluir e emitir em lote continuam
 * exclusivos do administrador, independentemente daqui; a aba diz isso para
 * ninguém procurar a chave que não existe.
 */
interface PermissionsTabProps {
  settings: Settings;
  canEdit: boolean;
}

export function PermissionsTab({ settings, canEdit }: PermissionsTabProps) {
  const mutation = useUpdatePermissions();

  const [canIssue, setCanIssue] = useState(settings.employeesCanIssueInvoices);
  const [canPay, setCanPay] = useState(settings.employeesCanRegisterPayments);

  useEffect(() => {
    setCanIssue(settings.employeesCanIssueInvoices);
    setCanPay(settings.employeesCanRegisterPayments);
  }, [settings]);

  const disabled = !canEdit || mutation.isPending;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <UserCog className="size-4 text-muted-foreground" aria-hidden="true" />
          Permissões do funcionário
        </CardTitle>
        <p className="text-sm text-muted-foreground">
          Valem para todos os usuários com perfil de funcionário. Administradores não são afetados.
        </p>
      </CardHeader>

      <CardContent className="space-y-3">
        <PermissionOption
          label="Emitir e editar faturas"
          hint="Desligado, o funcionário consulta as faturas, o PDF e o Pix, mas não emite nem edita."
          checked={canIssue}
          onChange={setCanIssue}
          disabled={disabled}
        />

        <PermissionOption
          label="Registrar pagamentos"
          hint="Desligado, só administradores dão baixa manual nas faturas."
          checked={canPay}
          onChange={setCanPay}
          disabled={disabled}
        />

        <p className="text-xs text-muted-foreground">
          Cancelar, reabrir, estornar pagamento, excluir e emitir em lote são sempre exclusivos de
          administradores.
        </p>

        {canEdit && (
          <div className="flex justify-end border-t border-border pt-4">
            <Button
              onClick={() =>
                mutation.mutate({
                  employeesCanIssueInvoices: canIssue,
                  employeesCanRegisterPayments: canPay,
                })
              }
              disabled={disabled}
            >
              {mutation.isPending ? <Loader2 className="animate-spin" /> : <Save />}
              {mutation.isPending ? 'Salvando…' : 'Salvar permissões'}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function PermissionOption({
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
}) {
  return (
    <label className="flex items-start gap-3 rounded-lg border border-border p-3">
      <Checkbox
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        disabled={disabled}
        className="mt-0.5"
      />
      <span>
        <span className="block text-sm font-medium text-foreground">{label}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
    </label>
  );
}
