import { todayIso } from '@/utils/date';

/**
 * Competência: o mês de referência de uma cobrança, `YYYY-MM`.
 *
 * Espelha backend/src/utils/competence.ts. É a competência — não a emissão nem
 * o vencimento — que diz "esta é a mensalidade de dezembro", e é por ela que o
 * sistema recusa cobrar o mesmo contrato duas vezes no mesmo mês. O formato
 * `YYYY-MM` é exatamente o que o `CompetenceInput` entrega, então não há
 * conversão entre o campo e a API.
 */

export const COMPETENCE_PATTERN = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

export function isValidCompetence(value: string): boolean {
  return COMPETENCE_PATTERN.test(value);
}

/** Competência do mês corrente, no fuso do navegador. */
export function currentCompetence(now: Date = new Date()): string {
  return todayIso(now).slice(0, 7);
}

/** `2026-12` → `2027-01`. */
export function nextCompetence(competence: string): string {
  const [year, month] = competence.split('-').map(Number) as [number, number];
  return month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`;
}

/** `2026-12` → `12/2026`, como o escritório escreve. Vazio → `—`. */
export function formatCompetence(competence: string | null | undefined): string {
  if (!competence || !isValidCompetence(competence)) return '—';

  const [year, month] = competence.split('-');
  return `${month}/${year}`;
}
