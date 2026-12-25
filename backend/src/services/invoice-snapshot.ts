import type { Prisma } from '@prisma/client';

/**
 * Cópia dos dados do cliente e do contrato no instante da emissão.
 *
 * Uma fatura é um documento de cobrança: o destinatário, o documento e o
 * endereço que constam nela são os do dia em que foi emitida. Se o PDF lesse o
 * cadastro atual, corrigir o endereço de um cliente reescreveria em silêncio
 * todas as faturas antigas dele — inclusive as já entregues e pagas.
 *
 * A cópia é gravada em `invoices.client_snapshot` / `contract_snapshot` (JSON)
 * na criação e quando a própria fatura troca de cliente ou de contrato. Nada
 * mais a altera.
 *
 * `backfilled: true` marca as faturas que já existiam quando a coluna foi
 * criada: a cópia delas foi tirada do cadastro daquele dia, não do dia da
 * emissão — é o melhor dado que havia, e a marca permite dizer isso na tela.
 */

export interface ClientSnapshot {
  name: string;
  companyName: string | null;
  /** Somente dígitos. */
  cpfCnpj: string;
  email: string | null;
  street: string | null;
  number: string | null;
  complement: string | null;
  neighborhood: string | null;
  city: string | null;
  state: string | null;
  /** Somente dígitos. */
  zipCode: string | null;
  /** Instante da cópia, ISO 8601. */
  capturedAt: string;
  backfilled?: boolean;
}

export interface ContractSnapshot {
  number: string;
  serviceType: string;
  capturedAt: string;
  backfilled?: boolean;
}

/** Campos do cliente que a cópia precisa. Usar em `select`. */
export const CLIENT_SNAPSHOT_SELECT = {
  name: true,
  companyName: true,
  cpfCnpj: true,
  email: true,
  street: true,
  number: true,
  complement: true,
  neighborhood: true,
  city: true,
  state: true,
  zipCode: true,
} as const satisfies Prisma.ClientSelect;

/** Campos do contrato que a cópia precisa. Usar em `select`. */
export const CONTRACT_SNAPSHOT_SELECT = {
  number: true,
  serviceType: true,
} as const satisfies Prisma.ContractSelect;

type ClientSource = Omit<ClientSnapshot, 'capturedAt' | 'backfilled'>;
type ContractSource = Omit<ContractSnapshot, 'capturedAt' | 'backfilled'>;

export function buildClientSnapshot(client: ClientSource, now: Date = new Date()): ClientSnapshot {
  return {
    name: client.name,
    companyName: client.companyName ?? null,
    cpfCnpj: client.cpfCnpj,
    email: client.email ?? null,
    street: client.street ?? null,
    number: client.number ?? null,
    complement: client.complement ?? null,
    neighborhood: client.neighborhood ?? null,
    city: client.city ?? null,
    state: client.state ?? null,
    zipCode: client.zipCode ?? null,
    capturedAt: now.toISOString(),
  };
}

export function buildContractSnapshot(
  contract: ContractSource,
  now: Date = new Date(),
): ContractSnapshot {
  return {
    number: contract.number,
    serviceType: contract.serviceType,
    capturedAt: now.toISOString(),
  };
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

/**
 * Lê a cópia gravada, tolerando JSON incompleto.
 *
 * A coluna é JSON, sem esquema no banco: um registro editado à mão ou gravado
 * por uma versão futura com campos a mais não pode derrubar a ficha da fatura.
 * Campo ausente vira `null`; nome e documento ausentes viram texto vazio.
 */
export function readClientSnapshot(value: Prisma.JsonValue): ClientSnapshot {
  const raw = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<
    string,
    unknown
  >;

  return {
    name: text(raw.name) ?? '',
    companyName: text(raw.companyName),
    cpfCnpj: text(raw.cpfCnpj) ?? '',
    email: text(raw.email),
    street: text(raw.street),
    number: text(raw.number),
    complement: text(raw.complement),
    neighborhood: text(raw.neighborhood),
    city: text(raw.city),
    state: text(raw.state),
    zipCode: text(raw.zipCode),
    capturedAt: text(raw.capturedAt) ?? '',
    ...(raw.backfilled === true ? { backfilled: true } : {}),
  };
}

export function readContractSnapshot(value: Prisma.JsonValue | null): ContractSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;

  return {
    number: text(raw.number) ?? '',
    serviceType: text(raw.serviceType) ?? '',
    capturedAt: text(raw.capturedAt) ?? '',
    ...(raw.backfilled === true ? { backfilled: true } : {}),
  };
}

/** Converte para o tipo que o Prisma aceita numa coluna JSON. */
export function toJson(snapshot: ClientSnapshot | ContractSnapshot): Prisma.InputJsonObject {
  return snapshot as unknown as Prisma.InputJsonObject;
}
