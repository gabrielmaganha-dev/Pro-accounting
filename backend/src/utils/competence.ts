import { addDays, today } from './date.js';

/**
 * Competência: o mês de referência de uma cobrança, no formato `YYYY-MM`.
 *
 * É a competência — e não a data de emissão nem a de vencimento — que diz "esta
 * é a mensalidade de dezembro". Uma fatura de dezembro pode ser emitida em 28/11
 * e vencer em 10/01; só a competência identifica a cobrança sem ambiguidade, e é
 * por ela que o sistema impede cobrar o mesmo contrato duas vezes no mesmo mês.
 */

/** Mesmo padrão da constraint `invoices_competence_format` no banco. */
export const COMPETENCE_PATTERN = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

export function isValidCompetence(value: string): boolean {
  return COMPETENCE_PATTERN.test(value);
}

/** `2026-12` -> `12/2026`, como o escritório escreve. */
export function formatCompetenceBr(competence: string): string {
  const [year, month] = competence.split('-');
  return `${month}/${year}`;
}

/** Competência do mês corrente, no fuso do escritório. */
export function currentCompetence(): string {
  return today().slice(0, 7);
}

/** Quantidade de dias do mês de uma competência (28 a 31). */
export function daysInCompetence(competence: string): number {
  const [year, month] = competence.split('-').map(Number) as [number, number];
  // Dia 0 do mês seguinte é o último dia deste mês. Em UTC para não depender
  // do fuso da máquina.
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Primeiro e último dia do mês da competência, em `YYYY-MM-DD`. */
export function competenceBounds(competence: string): { first: string; last: string } {
  const days = String(daysInCompetence(competence)).padStart(2, '0');
  return { first: `${competence}-01`, last: `${competence}-${days}` };
}

/**
 * Data `YYYY-MM-DD` no dia `day` do mês dado, limitada ao fim do mês.
 *
 * Contrato com vencimento no dia 31 vence em 30/04 e em 28/02 (29 no bissexto):
 * empurrar para o mês seguinte faria a cobrança de abril vencer em maio.
 */
export function dateInMonth(month: string, day: number): string {
  const clamped = Math.min(Math.max(1, Math.trunc(day)), daysInCompetence(month));
  return `${month}-${String(clamped).padStart(2, '0')}`;
}

/** Competência seguinte: `2026-12` -> `2027-01`. */
export function nextCompetence(competence: string): string {
  return addDays(competenceBounds(competence).last, 1).slice(0, 7);
}

/**
 * Valor da coluna `invoices.contract_competence_key`.
 *
 * Só fatura ATIVA (não cancelada), com contrato E competência, ocupa a chave.
 * Fora disso a coluna fica NULL — e o índice único aceita quantos NULL houver.
 * A constraint `invoices_contract_competence_key_consistent` confere no banco
 * que a chave é exatamente esta; mudar o formato aqui exige mudar lá também.
 */
export function contractCompetenceKey(input: {
  contractId: string | null | undefined;
  competence: string | null | undefined;
  /** Situação GRAVADA (o enum do Prisma também lista OVERDUE, que nunca é gravado). */
  status: 'PENDING' | 'PAID' | 'OVERDUE' | 'CANCELLED';
}): string | null {
  if (input.status === 'CANCELLED') return null;
  if (!input.contractId || !input.competence) return null;
  return `${input.contractId}:${input.competence}`;
}
