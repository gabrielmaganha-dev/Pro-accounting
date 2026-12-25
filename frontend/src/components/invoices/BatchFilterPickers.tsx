import { AlertTriangle, Check, Loader2, RefreshCw, Search, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useClients } from '@/hooks/use-clients';
import { useContracts } from '@/hooks/use-contracts';
import { cn } from '@/lib/utils';
import { formatCpfCnpj, formatCurrency } from '@/utils/format';

/**
 * Filtros de clientes e contratos da emissão em lote — seleção MÚLTIPLA.
 *
 * Mesmo raciocínio do `ClientPicker`: a busca vai à API e só alguns
 * resultados aparecem por vez, porque o objetivo é achar os clientes certos,
 * não rolar a base inteira. A diferença é que aqui se escolhe vários: cada
 * escolha vira uma etiqueta removível acima da busca.
 */

const RESULT_LIMIT = 6;

export interface PickedOption {
  id: string;
  label: string;
}

function useDebounced(value: string, delay = 350): string {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);

  return debounced;
}

interface MultiPickerProps<T extends { id: string }> {
  label: string;
  placeholder: string;
  selected: PickedOption[];
  onChange: (selected: PickedOption[]) => void;
  search: string;
  onSearchChange: (search: string) => void;
  results: T[] | undefined;
  total: number | undefined;
  isFetching: boolean;
  /** A busca falhou: mostra o erro e "Tentar de novo" em vez da lista. */
  isError: boolean;
  onRetry: () => void;
  /** "Não foi possível carregar os clientes." */
  errorText: string;
  toOption: (item: T) => PickedOption;
  renderItem: (item: T) => ReactNode;
  emptyText: string;
  disabled?: boolean;
}

function MultiPicker<T extends { id: string }>({
  label,
  placeholder,
  selected,
  onChange,
  search,
  onSearchChange,
  results,
  total,
  isFetching,
  isError,
  onRetry,
  errorText,
  toOption,
  renderItem,
  emptyText,
  disabled = false,
}: MultiPickerProps<T>) {
  const selectedIds = new Set(selected.map((option) => option.id));

  function toggle(item: T): void {
    if (selectedIds.has(item.id)) {
      onChange(selected.filter((option) => option.id !== item.id));
    } else {
      onChange([...selected, toOption(item)]);
    }
  }

  return (
    <div className="space-y-2">
      {selected.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label={`${label} selecionados`}>
          {selected.map((option) => (
            <li
              key={option.id}
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-brand-200 bg-brand-50 py-0.5 pl-2.5 pr-1 text-xs text-brand-700"
            >
              <span className="truncate">{option.label}</span>
              <button
                type="button"
                onClick={() => onChange(selected.filter((item) => item.id !== option.id))}
                disabled={disabled}
                className="rounded-full p-0.5 hover:bg-brand-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={`Remover ${option.label}`}
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </li>
          ))}
          <li>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => onChange([])}
              disabled={disabled}
            >
              Limpar
            </Button>
          </li>
        </ul>
      )}

      <div className="relative">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          value={search}
          onChange={(event) => onSearchChange(event.target.value)}
          placeholder={placeholder}
          className="pl-9"
          disabled={disabled}
          aria-label={`Buscar ${label.toLowerCase()}`}
        />
        {isFetching && (
          <Loader2 className="absolute right-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-muted-foreground" />
        )}
      </div>

      <div className="overflow-hidden rounded-md border border-border">
        {/* Falha não é "vazio": sem isto uma rede fora do ar aparecia como
            "Nenhum cliente ativo." — e a pessoa concluiria que não há o que
            faturar. Também não mostra a lista anterior, que é de outra busca. */}
        {isError ? (
          <div role="alert" className="flex flex-col items-center gap-2 px-3 py-3 text-center text-xs">
            <p className="flex items-center gap-1.5 text-destructive">
              <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
              {errorText}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              onClick={onRetry}
              disabled={isFetching}
            >
              <RefreshCw className={isFetching ? 'animate-spin' : undefined} />
              {isFetching ? 'Tentando…' : 'Tentar de novo'}
            </Button>
          </div>
        ) : !results || results.length === 0 ? (
          <p className="px-3 py-3 text-center text-xs text-muted-foreground">{emptyText}</p>
        ) : (
          <ul className="max-h-56 divide-y divide-border overflow-y-auto">
            {results.map((item) => {
              const isSelected = selectedIds.has(item.id);
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => toggle(item)}
                    disabled={disabled}
                    aria-pressed={isSelected}
                    className={cn(
                      'flex w-full items-center justify-between gap-3 px-3 py-2 text-left transition-colors hover:bg-muted/60 focus:bg-muted/60 focus:outline-none disabled:opacity-50',
                      isSelected && 'bg-brand-50/60',
                    )}
                  >
                    <div className="min-w-0">{renderItem(item)}</div>
                    <Check
                      className={cn(
                        'size-4 shrink-0',
                        isSelected ? 'text-brand-600' : 'text-transparent',
                      )}
                      aria-hidden="true"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {!isError && results && total !== undefined && total > results.length && (
        <p className="text-xs text-muted-foreground">
          Exibindo {results.length} de {total}. Refine a busca para encontrar outros.
        </p>
      )}
    </div>
  );
}

interface PickerProps {
  selected: PickedOption[];
  onChange: (selected: PickedOption[]) => void;
  disabled?: boolean;
}

/** Só clientes ativos: inativos não entram em lote (a prévia os ignora). */
export function ClientMultiPicker({ selected, onChange, disabled = false }: PickerProps) {
  const [search, setSearch] = useState('');
  const debounced = useDebounced(search);

  const { data, isFetching, isError, refetch } = useClients({
    page: 1,
    pageSize: RESULT_LIMIT,
    sort: 'name',
    order: 'asc',
    status: 'ACTIVE',
    ...(debounced.trim() ? { search: debounced.trim() } : {}),
  });

  return (
    <MultiPicker
      label="Clientes"
      placeholder="Buscar cliente por nome, CPF/CNPJ ou e-mail…"
      selected={selected}
      onChange={onChange}
      search={search}
      onSearchChange={setSearch}
      results={data?.items}
      total={data?.total}
      isFetching={isFetching}
      isError={isError}
      onRetry={() => void refetch()}
      errorText="Não foi possível carregar os clientes."
      toOption={(client) => ({ id: client.id, label: client.name })}
      renderItem={(client) => (
        <>
          <p className="truncate text-sm font-medium text-foreground">{client.name}</p>
          <p className="truncate text-xs text-muted-foreground">{formatCpfCnpj(client.cpfCnpj)}</p>
        </>
      )}
      emptyText={debounced.trim() ? 'Nenhum cliente ativo encontrado.' : 'Nenhum cliente ativo.'}
      disabled={disabled}
    />
  );
}

/** Contratos ativos, por número, serviço ou cliente. */
export function ContractMultiPicker({ selected, onChange, disabled = false }: PickerProps) {
  const [search, setSearch] = useState('');
  const debounced = useDebounced(search);

  const { data, isFetching, isError, refetch } = useContracts({
    page: 1,
    pageSize: RESULT_LIMIT,
    sort: 'number',
    order: 'asc',
    status: 'ACTIVE',
    ...(debounced.trim() ? { search: debounced.trim() } : {}),
  });

  return (
    <MultiPicker
      label="Contratos"
      placeholder="Buscar contrato por número, serviço ou cliente…"
      selected={selected}
      onChange={onChange}
      search={search}
      onSearchChange={setSearch}
      results={data?.items}
      total={data?.total}
      isFetching={isFetching}
      isError={isError}
      onRetry={() => void refetch()}
      errorText="Não foi possível carregar os contratos."
      toOption={(contract) => ({ id: contract.id, label: contract.number })}
      renderItem={(contract) => (
        <>
          <p className="truncate text-sm font-medium text-foreground">
            {contract.number} · {contract.serviceType}
          </p>
          <p className="truncate text-xs text-muted-foreground">
            {contract.client.name} · {formatCurrency(contract.monthlyValue)}
          </p>
        </>
      )}
      emptyText={debounced.trim() ? 'Nenhum contrato ativo encontrado.' : 'Nenhum contrato ativo.'}
      disabled={disabled}
    />
  );
}
