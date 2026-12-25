/**
 * Dinheiro em centavos inteiros.
 *
 * A API devolve valores como string (`"1500.10"`) justamente para não passar
 * pelo `number` de ponto flutuante — onde `0.1 + 0.2` dá `0.30000000000000004`.
 * Somar quinhentas faturas em `number` acumularia esse erro e o rodapé do lote
 * poderia mostrar um centavo a mais ou a menos do que a soma das linhas.
 *
 * Por isso toda soma e comparação de valor na interface passa por aqui: a
 * string vira centavos INTEIROS (lidos dígito a dígito, sem `parseFloat`), a
 * conta é feita em inteiros e só volta a texto no fim.
 */

const MONEY_PATTERN = /^(-)?(\d+)(?:\.(\d+))?$/;

/** `"1500.10"` → `150010`. Aceita também `number` (arredonda ao centavo). */
export function toCents(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === '') return 0;

  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.round(value * 100) : 0;
  }

  const match = MONEY_PATTERN.exec(value.trim());
  if (!match) return 0;

  const [, sign, whole = '0', fraction = ''] = match;
  // Mais de duas casas não vem da API; se vier, arredonda pela terceira casa
  // em vez de truncar — R$ 0,005 vira R$ 0,01, como no extrato.
  const twoDigits = Number(fraction.padEnd(2, '0').slice(0, 2));
  const roundUp = fraction.length > 2 && Number(fraction[2]) >= 5 ? 1 : 0;
  const cents = Number(whole) * 100 + twoDigits + roundUp;

  return sign ? -cents : cents;
}

/** `150010` → `"1500.10"`, o formato que a API espera. */
export function fromCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const absolute = Math.abs(Math.trunc(cents));
  const whole = Math.floor(absolute / 100);
  const fraction = String(absolute % 100).padStart(2, '0');

  return `${sign}${whole}.${fraction}`;
}

/** Soma uma lista de valores da API sem passar por ponto flutuante. */
export function sumMoney(values: Array<string | number>): string {
  return fromCents(values.reduce<number>((total, value) => total + toCents(value), 0));
}
