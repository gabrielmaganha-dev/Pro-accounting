import { z } from 'zod';

import { isValidCompetence } from '../utils/competence.js';
import { isValidIsoDate } from '../utils/date.js';

/**
 * Schemas de entrada da emissão de faturas em lote.
 *
 * O schema confere FORMATO (datas reais, valores positivos, limites de
 * tamanho). O que depende do banco — contrato ativo, cliente ativo, vigência na
 * competência, vencimento não anterior à emissão — é conferido no serviço,
 * porque a prévia que a interface mostrou pode ter envelhecido entre o clique
 * em "Carregar prévia" e o clique em "Emitir".
 */

/** Teto de itens por lote. Ver a nota em `invoice-batch.service.ts`. */
export const MAX_BATCH_ITEMS = 500;

/** Itens processados por chamada de `/process`, quando o corpo não diz. */
export const DEFAULT_PROCESS_ITEMS = 25;

/** Data de calendário `YYYY-MM-DD`, conferida de verdade (30/02 é recusado). */
const isoDateSchema = z
  .string({ required_error: 'Informe a data.', invalid_type_error: 'Data inválida.' })
  .trim()
  .refine(isValidIsoDate, { message: 'Data inválida. Use o formato dia/mês/ano.' });

/** Mês `YYYY-MM`. Mesmo padrão da CHECK `invoice_batches_competence_format`. */
const monthSchema = (label: string) =>
  z
    .string({ required_error: `Informe ${label}.`, invalid_type_error: `${label} inválida.` })
    .trim()
    .refine(isValidCompetence, { message: `${capitalize(label)} inválida. Use mês/ano.` });

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Teto do Decimal(12,2) de cada fatura (e de cada item). */
const MAX_ITEM_AMOUNT = 9_999_999_999.99;

/**
 * Teto da soma de um lote, em centavos: o Decimal(14,2) de
 * `invoice_batches.total_amount`, 999.999.999.999,99. 500 itens no teto de
 * cada um passariam disso.
 */
const MAX_BATCH_TOTAL_CENTS = 99_999_999_999_999;

/**
 * Valor monetário — mesmas regras da fatura avulsa.
 *
 * Aceita número ou string porque a interface envia o texto da máscara já
 * convertido ("1500.00") e uma integração futura mandaria número. O
 * arredondamento para dois decimais acontece aqui: deixar o PostgreSQL truncar
 * em silêncio esconderia que "1500,005" virou "1500,00".
 *
 * Os limites são conferidos DEPOIS de arredondar, sobre o valor que será
 * gravado: conferido antes, "0.004" passava por "maior que zero", virava 0,00
 * e esbarrava na CHECK do banco — um 500 no lugar de uma mensagem no campo.
 * Uma conferência só, com um erro só por campo.
 */
const moneySchema = z
  .union([z.string(), z.number()], {
    required_error: 'Informe o valor.',
    invalid_type_error: 'Valor inválido.',
  })
  .transform((value, ctx) => {
    const parsed = typeof value === 'string' ? Number(value.trim()) : value;

    if (!Number.isFinite(parsed)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Valor inválido.' });
      return z.NEVER;
    }

    const rounded = Math.round(parsed * 100) / 100;

    if (rounded < 0.01) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'O valor precisa ser de pelo menos R$ 0,01.',
      });
      return z.NEVER;
    }

    // Sem esta checagem o Prisma recusaria com um erro de overflow numérico,
    // que não diz nada a quem preencheu o campo.
    if (rounded > MAX_ITEM_AMOUNT) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Valor acima do limite permitido.' });
      return z.NEVER;
    }

    return rounded;
  });

/**
 * Modelo de descrição, com os marcadores ainda por substituir.
 *
 * `null`, ausente ou só espaços = usar o modelo padrão. O limite de 255 é o da
 * coluna `invoice_batches.description`, onde o modelo fica guardado.
 */
const descriptionTemplateSchema = z
  .string({ invalid_type_error: 'Descrição inválida.' })
  .trim()
  .max(255, 'O modelo de descrição tem no máximo 255 caracteres.')
  .nullable()
  .optional()
  .transform((value) => (value ? value : null));

const idListSchema = (label: string) =>
  z
    .array(z.string().trim().min(1, `Identificador de ${label} inválido.`), {
      invalid_type_error: `Lista de ${label}s inválida.`,
    })
    .max(MAX_BATCH_ITEMS, `Selecione no máximo ${MAX_BATCH_ITEMS} ${label}s por vez.`)
    .optional();

export const previewBatchSchema = z
  .object({
    competence: monthSchema('a competência'),

    /**
     * FIXED: todas as faturas vencem em `dueDate`.
     * CONTRACT_DAY: cada fatura vence no dia de vencimento do próprio contrato,
     * dentro do mês `dueMonth` (dia 31 vira 30 ou 28/29 nos meses curtos).
     */
    dueDateMode: z.enum(['FIXED', 'CONTRACT_DAY'], {
      required_error: 'Escolha como definir o vencimento.',
      invalid_type_error: 'Modo de vencimento inválido.',
    }),
    dueDate: isoDateSchema.optional(),
    dueMonth: monthSchema('o mês de vencimento').optional(),

    description: descriptionTemplateSchema,

    clientIds: idListSchema('cliente'),
    contractIds: idListSchema('contrato'),

    /** Busca por número/serviço do contrato ou nome/documento do cliente. */
    search: z.string().trim().max(180, 'Máximo de 180 caracteres.').optional(),
  })
  .superRefine((data, ctx) => {
    if (data.dueDateMode === 'FIXED' && !data.dueDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dueDate'],
        message: 'Informe a data de vencimento.',
      });
    }

    if (data.dueDateMode === 'CONTRACT_DAY' && !data.dueMonth) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dueMonth'],
        message: 'Informe o mês de vencimento.',
      });
    }
  });

export type PreviewBatchInput = z.infer<typeof previewBatchSchema>;

/** Um item revisado na prévia — exatamente o que vira fatura. */
const batchItemSchema = z.object({
  contractId: z
    .string({ required_error: 'Informe o contrato.', invalid_type_error: 'Contrato inválido.' })
    .trim()
    .min(1, 'Informe o contrato.'),
  amount: moneySchema,
  description: z
    .string({ required_error: 'Informe a descrição.', invalid_type_error: 'Descrição inválida.' })
    .trim()
    .min(1, 'Informe a descrição.')
    .max(255, 'A descrição tem no máximo 255 caracteres.'),
  dueDate: isoDateSchema,
});

export type BatchItemInput = z.infer<typeof batchItemSchema>;

export const createBatchSchema = z
  .object({
    /**
     * Gerada pela interface UMA vez por confirmação e reenviada em cada nova
     * tentativa do mesmo pedido. É ela que transforma o duplo clique, o
     * reenvio da rede e o "tentar de novo" depois de um erro numa devolução do
     * lote já criado — em vez de um segundo lote.
     */
    idempotencyKey: z
      .string({
        required_error: 'Chave de idempotência ausente. Recarregue a página e tente de novo.',
        invalid_type_error: 'Chave de idempotência inválida.',
      })
      .trim()
      .uuid('Chave de idempotência inválida. Recarregue a página e tente de novo.'),

    competence: monthSchema('a competência'),
    description: descriptionTemplateSchema,

    items: z
      .array(batchItemSchema, {
        required_error: 'Selecione ao menos um contrato.',
        invalid_type_error: 'Lista de faturas inválida.',
      })
      .min(1, 'Selecione ao menos um contrato.')
      .max(MAX_BATCH_ITEMS, `Máximo de ${MAX_BATCH_ITEMS} faturas por lote.`),
  })
  .superRefine((data, ctx) => {
    // O mesmo contrato duas vezes no mesmo lote seria a duplicidade que o lote
    // existe para impedir. O índice único (batch_id, contract_id) também
    // recusaria, mas com um erro que não diz qual linha corrigir.
    const seen = new Map<string, number>();

    data.items.forEach((item, index) => {
      const first = seen.get(item.contractId);

      if (first !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['items', index, 'contractId'],
          message: `Contrato repetido no lote (já está na linha ${first + 1}).`,
        });
        return;
      }

      seen.set(item.contractId, index);
    });

    // A soma vai para `invoice_batches.total_amount`. Acima do teto, o banco
    // recusaria com um erro de overflow — um 500 depois de o pedido parecer
    // válido. Em centavos inteiros (exatos até 2^53, folgado para 500 itens);
    // um valor inválido (já apontado na linha dele) deixa a soma NaN e de fora.
    const totalCents = data.items.reduce((sum, item) => sum + Math.round(item.amount * 100), 0);

    if (totalCents > MAX_BATCH_TOTAL_CENTS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['items'],
        message:
          'A soma do lote passa de R$ 999.999.999.999,99, o máximo que um lote registra. ' +
          'Divida as faturas em mais de um lote.',
      });
    }
  });

export type CreateBatchInput = z.infer<typeof createBatchSchema>;

export const batchIdParamSchema = z.object({
  id: z.string().min(1, 'Identificador inválido.'),
});

/**
 * Corpo opcional de `/process`. O teto de 50 mantém cada chamada bem abaixo
 * do limite de 30 s da função na Vercel — além do orçamento de tempo que o
 * serviço confere entre um item e outro.
 */
export const processBatchSchema = z
  .object({
    maxItems: z.coerce
      .number({ invalid_type_error: 'Quantidade inválida.' })
      .int('A quantidade precisa ser um número inteiro.')
      .min(1, 'Processe ao menos 1 item por vez.')
      .max(50, 'Máximo de 50 itens por chamada.')
      .default(DEFAULT_PROCESS_ITEMS),
  })
  .default({});

export const retryBatchSchema = z
  .object({
    /** Ausente = todos os itens com erro do lote. */
    itemIds: z
      .array(z.string().trim().min(1, 'Identificador de item inválido.'), {
        invalid_type_error: 'Lista de itens inválida.',
      })
      .min(1, 'Selecione ao menos um item.')
      .max(MAX_BATCH_ITEMS, `Máximo de ${MAX_BATCH_ITEMS} itens.`)
      .optional(),
  })
  .default({});

export const listBatchesQuerySchema = z.object({
  page: z.coerce.number().int().min(1, 'Página inválida.').default(1),
  // Teto de 100: sem ele, `?pageSize=999999` seria uma negação de serviço
  // trivial contra o banco.
  pageSize: z.coerce.number().int().min(1).max(100, 'Máximo de 100 por página.').default(20),
});

export const batchPdfsQuerySchema = z.object({
  /** Posição (0 = primeira fatura gerada) a partir da qual montar o ZIP. */
  offset: z.coerce
    .number({ invalid_type_error: 'Posição inválida.' })
    .int('Posição inválida.')
    .min(0, 'Posição inválida.')
    .default(0),
});
