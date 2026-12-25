import { X } from 'lucide-react';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { isValidCompetence } from '@/utils/competence';

/**
 * Campo de competência (mês/ano) — dois seletores nativos, Mês e Ano.
 *
 * Substitui o `<input type="month">`, que só tem seletor de mês no Chrome e no
 * celular. No Firefox e no Safari de computador ele vira uma caixa de texto
 * livre: quem digita "12/2026" recebe erro, e num campo controlado pelo valor
 * JÁ validado (o filtro da listagem) cada tecla apagava o que estava escrito.
 * Dois `<select>` funcionam igual em qualquer navegador, abrem o seletor do
 * sistema no celular e já vêm acessíveis por teclado e leitor de tela.
 *
 * O valor é sempre `YYYY-MM` ou vazio — o formato da API —, então quem usa o
 * campo não converte nada.
 */

const MONTH_NAMES = [
  'janeiro',
  'fevereiro',
  'março',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
] as const;

interface Draft {
  /** `01`…`12`, ou vazio. */
  month: string;
  /** `2026`, ou vazio. */
  year: string;
}

function split(value: string): Draft {
  if (!isValidCompetence(value)) return { month: '', year: '' };
  const [year = '', month = ''] = value.split('-');
  return { month, year };
}

function join(draft: Draft): string {
  return draft.month && draft.year ? `${draft.year}-${draft.month}` : '';
}

export interface CompetenceInputProps {
  /** `YYYY-MM` ou vazio. */
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  /** Nome do campo, para os rótulos dos seletores: "Competência — mês". */
  label?: string;
  /**
   * Vai no seletor do MÊS, para um `<label htmlFor>` de fora (o `FormLabel`)
   * apontar para o campo e o clique no rótulo levar o foco a ele.
   */
  id?: string;
  /** Id de um rótulo visível de fora que dá nome ao grupo. */
  labelledBy?: string;
  /** Campo opcional: mostra "Limpar" e permite voltar ao vazio. */
  clearable?: boolean;
  disabled?: boolean;
  /** Faixa de anos oferecida. Padrão: 5 anos para trás e 2 para a frente. */
  minYear?: number;
  maxYear?: number;
  className?: string;
  'aria-invalid'?: boolean | 'true' | 'false';
  'aria-describedby'?: string;
}

const SELECT_CLASS = cn(
  'h-10 rounded-md border border-input bg-background px-2 text-sm shadow-sm transition-colors',
  // 16px em tela de toque, como o Input: abaixo disso o Safari do iPhone dá
  // zoom na página ao focar o campo.
  'touch:text-base',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
  'disabled:cursor-not-allowed disabled:opacity-50',
  'aria-[invalid=true]:border-destructive aria-[invalid=true]:focus-visible:ring-destructive',
);

export const CompetenceInput = React.forwardRef<HTMLSelectElement, CompetenceInputProps>(
  (
    {
      value,
      onChange,
      onBlur,
      label = 'Competência',
      id,
      labelledBy,
      clearable = false,
      disabled = false,
      minYear,
      maxYear,
      className,
      'aria-invalid': ariaInvalid,
      'aria-describedby': ariaDescribedBy,
    },
    ref,
  ) => {
    /**
     * Rascunho local: entre escolher o ano e escolher o mês, o campo fica "pela
     * metade" — e isso não é um valor que a API entenda. O rascunho guarda a
     * metade escolhida enquanto o valor de fora continua vazio.
     *
     * `lastValue` separa as duas origens de mudança: o valor que ESTE campo
     * acabou de emitir (o rascunho já está certo) e um valor que veio de fora
     * — "Limpar filtros", um formulário reiniciado — que redesenha o campo.
     */
    const [draft, setDraft] = React.useState<Draft>(() => split(value));
    const [lastValue, setLastValue] = React.useState(value);

    if (value !== lastValue) {
      setLastValue(value);
      setDraft(split(value));
    }

    const currentYear = new Date().getFullYear();
    const from = minYear ?? currentYear - 5;
    const to = maxYear ?? currentYear + 2;

    const years = React.useMemo(() => {
      const list: string[] = [];
      for (let year = from; year <= to; year += 1) list.push(String(year));
      // Uma fatura antiga editada hoje pode ter competência fora da faixa: o
      // ano dela continua na lista, senão o campo apareceria vazio.
      if (draft.year && !list.includes(draft.year)) {
        list.push(draft.year);
        list.sort();
      }
      return list;
    }, [from, to, draft.year]);

    function update(next: Draft): void {
      const competence = join(next);
      setDraft(next);
      setLastValue(competence);
      if (competence !== value) onChange(competence);
    }

    function handleMonth(month: string): void {
      // Mês escolhido com o ano vazio: o ano corrente é a escolha de quase
      // todo mundo, e poupa um segundo clique.
      update({ month, year: month && !draft.year ? String(currentYear) : draft.year });
    }

    const hasSomething = Boolean(draft.month || draft.year);

    return (
      <div
        {...(labelledBy ? { role: 'group', 'aria-labelledby': labelledBy } : {})}
        className={cn('flex min-w-0 items-center gap-2', className)}
      >
        <select
          ref={ref}
          id={id}
          value={draft.month}
          onChange={(event) => handleMonth(event.target.value)}
          onBlur={onBlur}
          disabled={disabled}
          aria-label={`${label} — mês`}
          aria-invalid={ariaInvalid}
          aria-describedby={ariaDescribedBy}
          className={cn(SELECT_CLASS, 'min-w-0 flex-1')}
        >
          {/* Num campo obrigatório o "Mês" vazio é só o ponto de partida: não
              dá para voltar a ele depois de escolher. */}
          <option value="" disabled={!clearable}>
            Mês
          </option>
          {MONTH_NAMES.map((name, index) => {
            const month = String(index + 1).padStart(2, '0');
            return (
              <option key={month} value={month}>
                {name}
              </option>
            );
          })}
        </select>

        <select
          value={draft.year}
          onChange={(event) => update({ ...draft, year: event.target.value })}
          onBlur={onBlur}
          disabled={disabled}
          aria-label={`${label} — ano`}
          aria-invalid={ariaInvalid}
          aria-describedby={ariaDescribedBy}
          className={cn(SELECT_CLASS, 'w-[5.75rem] shrink-0')}
        >
          <option value="" disabled={!clearable}>
            Ano
          </option>
          {years.map((year) => (
            <option key={year} value={year}>
              {year}
            </option>
          ))}
        </select>

        {clearable && hasSomething && (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => update({ month: '', year: '' })}
            disabled={disabled}
            aria-label={`Limpar ${label.toLowerCase()}`}
            title={`Limpar ${label.toLowerCase()}`}
          >
            <X />
          </Button>
        )}
      </div>
    );
  },
);
CompetenceInput.displayName = 'CompetenceInput';
