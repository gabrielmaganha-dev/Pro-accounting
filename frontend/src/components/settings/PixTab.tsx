import { Info, Loader2, QrCode, Save } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useUpdatePix } from '@/hooks/use-settings';
import { cn } from '@/lib/utils';
import { ApiError } from '@/services/api';
import type { PixKeyType, Settings } from '@/types/settings';
import {
  PIX_KEY_PLACEHOLDERS,
  PIX_KEY_TYPE_LABELS,
  PIX_KEY_TYPES,
  PIX_MERCHANT_CITY_MAX,
  PIX_MERCHANT_NAME_MAX,
  maskPixKey,
  normalizePixKey,
  normalizePixText,
  validatePixKey,
} from '@/utils/pix';

/**
 * Recebimento por Pix — modalidade ESTÁTICA.
 *
 * O que esta aba configura é o recebedor que vai em todo QR Code: chave,
 * beneficiário e cidade. O valor de cada QR é o saldo da fatura, calculado
 * pela API na hora de gerar.
 *
 * O texto da aba diz com todas as letras o que o Pix estático NÃO faz —
 * confirmar pagamento —, porque é a primeira coisa que alguém supõe ao ver um
 * QR Code num sistema de cobrança, e supor errado deixaria faturas pagas como
 * em aberto (ou o contrário) sem ninguém perceber.
 */
interface PixTabProps {
  settings: Settings;
  canEdit: boolean;
}

type PixField = 'keyType' | 'key' | 'merchantName' | 'merchantCity';
type FieldErrors = Partial<Record<PixField, string>>;

export function PixTab({ settings, canEdit }: PixTabProps) {
  const mutation = useUpdatePix();

  const [enabled, setEnabled] = useState(settings.pixEnabled);
  const [keyType, setKeyType] = useState<PixKeyType | null>(settings.pixKeyType);
  const [key, setKey] = useState(initialKey(settings));
  const [merchantName, setMerchantName] = useState(settings.pixMerchantName ?? '');
  const [merchantCity, setMerchantCity] = useState(settings.pixMerchantCity ?? '');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  // Depois de salvar, a tela passa a mostrar o que a API GRAVOU (normalizado):
  // é esse o texto que vai no QR Code, e não o que foi digitado.
  useEffect(() => {
    setEnabled(settings.pixEnabled);
    setKeyType(settings.pixKeyType);
    setKey(initialKey(settings));
    setMerchantName(settings.pixMerchantName ?? '');
    setMerchantCity(settings.pixMerchantCity ?? '');
    setErrors({});
    setFormError(null);
  }, [settings]);

  const nameInQr = normalizePixText(merchantName);
  const cityInQr = normalizePixText(merchantCity);

  function validate(): FieldErrors {
    const found: FieldErrors = {};
    const keyText = key.trim();

    if (keyText && !keyType) found.keyType = 'Selecione o tipo da chave Pix.';
    if (keyText && keyType) {
      const message = validatePixKey(keyType, keyText);
      if (message) found.key = message;
    }

    if (merchantName.trim() && nameInQr.length === 0) {
      found.merchantName = 'Use letras ou números no nome do beneficiário.';
    } else if (nameInQr.length > PIX_MERCHANT_NAME_MAX) {
      found.merchantName = `Máximo de ${PIX_MERCHANT_NAME_MAX} caracteres (sem acentos), como exige o Pix. Abrevie.`;
    }

    if (merchantCity.trim() && cityInQr.length === 0) {
      found.merchantCity = 'Use letras ou números no nome da cidade.';
    } else if (cityInQr.length > PIX_MERCHANT_CITY_MAX) {
      found.merchantCity = `Máximo de ${PIX_MERCHANT_CITY_MAX} caracteres (sem acentos), como exige o Pix. Abrevie.`;
    }

    // Ligado, tudo é obrigatório: um QR sem chave ou sem beneficiário é
    // recusado pelo aplicativo do pagador. Desligado, vale salvar um rascunho.
    if (enabled) {
      if (!keyType) found.keyType ??= 'Selecione o tipo da chave para ligar o Pix.';
      if (!keyText) found.key ??= 'Informe a chave Pix para ligar o recebimento.';
      if (!merchantName.trim()) {
        found.merchantName ??= 'Informe o nome do beneficiário para ligar o Pix.';
      }
      if (!merchantCity.trim()) {
        found.merchantCity ??= 'Informe a cidade do beneficiário para ligar o Pix.';
      }
    }

    return found;
  }

  function handleSubmit(): void {
    const found = validate();
    setErrors(found);
    setFormError(null);
    if (Object.keys(found).length > 0) return;

    const keyText = key.trim();

    mutation.mutate(
      {
        enabled,
        keyType,
        key: keyText && keyType ? normalizePixKey(keyType, keyText) : null,
        merchantName: merchantName.trim() || null,
        merchantCity: merchantCity.trim() || null,
      },
      {
        onError: (error) => {
          // 422 traz a mensagem de cada campo; o resto (sem permissão, rede
          // fora) não é de campo nenhum e aparece acima do botão.
          const fieldErrors: FieldErrors = {};
          if (error instanceof ApiError) {
            for (const issue of error.issues ?? []) {
              if (isPixField(issue.field)) fieldErrors[issue.field] = issue.message;
            }
          }

          if (Object.keys(fieldErrors).length > 0) setErrors(fieldErrors);
          else {
            setFormError(error instanceof Error ? error.message : 'Não foi possível salvar o Pix.');
          }
        },
      },
    );
  }

  function handleKeyTypeChange(value: string): void {
    const next = value as PixKeyType;
    setKeyType(next);
    // A chave de um tipo quase nunca é válida em outro (um CPF não é e-mail):
    // reaplicar a máscara do tipo novo mostra na hora o que sobrou dela.
    setKey((current) => maskPixKey(next, current));
    setErrors((current) => ({ ...current, keyType: undefined, key: undefined }));
  }

  const disabled = !canEdit || mutation.isPending;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <QrCode className="size-4 text-muted-foreground" aria-hidden="true" />
            Recebimento por Pix
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            Com o Pix ligado, cada fatura em aberto ganha um QR Code e o código “copia e cola”, na
            tela e no PDF.
          </p>
        </CardHeader>

        <CardContent className="space-y-5">
          <label className="flex items-start gap-3 rounded-lg border border-border p-3">
            <Checkbox
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
              disabled={disabled}
              className="mt-0.5"
              aria-describedby="pix-enabled-hint"
            />
            <span>
              <span className="block text-sm font-medium text-foreground">
                Mostrar o Pix nas faturas
              </span>
              <span id="pix-enabled-hint" className="block text-xs text-muted-foreground">
                Desligado, os dados ficam guardados como rascunho e nenhuma fatura mostra QR Code.
              </span>
            </span>
          </label>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="pix-key-type">Tipo de chave</Label>
              <Select value={keyType ?? ''} onValueChange={handleKeyTypeChange} disabled={disabled}>
                <SelectTrigger id="pix-key-type" aria-invalid={Boolean(errors.keyType)}>
                  <SelectValue placeholder="Selecione" />
                </SelectTrigger>
                <SelectContent>
                  {PIX_KEY_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      {PIX_KEY_TYPE_LABELS[type]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldError id="pix-key-type-error" message={errors.keyType} />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="pix-key">Chave Pix</Label>
              <Input
                id="pix-key"
                value={key}
                onChange={(event) => setKey(maskPixKey(keyType, event.target.value))}
                placeholder={keyType ? PIX_KEY_PLACEHOLDERS[keyType] : 'Escolha o tipo primeiro'}
                inputMode={keyType === 'EMAIL' || keyType === 'EVP' ? 'text' : 'numeric'}
                autoComplete="off"
                disabled={disabled || !keyType}
                aria-invalid={Boolean(errors.key)}
                aria-describedby="pix-key-error"
              />
              <FieldError id="pix-key-error" message={errors.key} />
            </div>

            <CountedField
              id="pix-merchant-name"
              label="Beneficiário"
              value={merchantName}
              onChange={setMerchantName}
              normalized={nameInQr}
              max={PIX_MERCHANT_NAME_MAX}
              placeholder="Ex.: Escritório Modelo"
              error={errors.merchantName}
              disabled={disabled}
            />

            <CountedField
              id="pix-merchant-city"
              label="Cidade"
              value={merchantCity}
              onChange={setMerchantCity}
              normalized={cityInQr}
              max={PIX_MERCHANT_CITY_MAX}
              placeholder="Ex.: São Paulo"
              error={errors.merchantCity}
              disabled={disabled}
            />
          </div>

          {formError && (
            <p role="alert" className="text-sm text-destructive">
              {formError}
            </p>
          )}

          {canEdit && (
            <div className="flex justify-end border-t border-border pt-4">
              <Button onClick={handleSubmit} disabled={disabled}>
                {mutation.isPending ? <Loader2 className="animate-spin" /> : <Save />}
                {mutation.isPending ? 'Salvando…' : 'Salvar Pix'}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Info className="size-4 text-muted-foreground" aria-hidden="true" />
            Como funciona
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm text-muted-foreground">
          <p>
            <strong className="text-foreground">
              Pix estático — sem integração com banco. O QR Code leva o valor exato da fatura; a
              confirmação do pagamento é manual.
            </strong>{' '}
            Quando há pagamento parcial, o QR cobra só o saldo em aberto. Gerar ou ler o QR Code não
            muda a situação da fatura: depois de conferir o extrato, registre o pagamento na própria
            fatura.
          </p>
          <p>
            <strong className="text-foreground">Pix dinâmico</strong> (baixa automática quando o
            cliente paga) exigiria um banco ou PSP com API Pix contratado, credenciais e certificado
            digital instalados no servidor e um webhook para o banco avisar cada pagamento.{' '}
            <strong className="text-foreground">Não está disponível nesta versão.</strong>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

/** Telefone e documentos voltam da API só com dígitos: na tela, com máscara. */
function initialKey(settings: Settings): string {
  return settings.pixKey ? maskPixKey(settings.pixKeyType, settings.pixKey) : '';
}

function isPixField(field: string): field is PixField {
  return (
    field === 'keyType' || field === 'key' || field === 'merchantName' || field === 'merchantCity'
  );
}

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} className="text-xs text-destructive">
      {message}
    </p>
  );
}

/**
 * Campo com contador do que realmente vai no QR Code.
 *
 * O limite do Pix conta o texto SEM acentos e sem símbolos — "Contábil & Cia."
 * vira "CONTABIL & CIA.". Contar o que foi digitado enganaria justamente nos
 * nomes no limite; por isso o contador e a prévia usam o texto normalizado.
 */
function CountedField({
  id,
  label,
  value,
  onChange,
  normalized,
  max,
  placeholder,
  error,
  disabled,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  normalized: string;
  max: number;
  placeholder: string;
  error: string | undefined;
  disabled: boolean;
}) {
  const over = normalized.length > max;

  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <Label htmlFor={id}>{label}</Label>
        <span
          className={cn(
            'text-xs tabular-nums',
            over ? 'font-medium text-destructive' : 'text-muted-foreground',
          )}
          aria-live="polite"
        >
          {normalized.length}/{max}
        </span>
      </div>
      <Input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={Boolean(error) || over}
        aria-describedby={`${id}-hint`}
      />
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        {normalized ? (
          <>
            No QR Code: <span className="font-mono text-foreground">{normalized}</span>
          </>
        ) : (
          `Até ${max} caracteres, sem acentos (o Pix não aceita).`
        )}
      </p>
      <FieldError id={`${id}-error`} message={error} />
    </div>
  );
}
