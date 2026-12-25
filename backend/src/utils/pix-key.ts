import { z } from 'zod';

import { formatCpfCnpj, isValidCpfCnpj, onlyDigits } from './document.js';

/**
 * Chave Pix e textos do recebedor: validação e normalização.
 *
 * O BR Code (o texto dentro do QR Code) é um formato de campos com TAMANHO
 * declarado: cada campo começa dizendo quantos caracteres tem. Por isso tudo
 * que entra nele precisa estar na forma canônica e só com ASCII — um "ã" conta
 * como um caractere para o JavaScript e como dois bytes para o app do banco, e
 * o QR Code inteiro passa a ser recusado como inválido.
 *
 * A normalização acontece UMA vez, ao salvar a configuração: o banco guarda a
 * chave já canônica (`+5511999998888`, não `(11) 99999-8888`) e o nome já sem
 * acento e em maiúsculas — exatamente o que vai no QR Code e o que a tela de
 * Configurações mostra de volta. Não existe uma versão "bonita" gravada que
 * divirja da que o pagador vê no app do banco.
 */

export const PIX_KEY_TYPES = ['CPF', 'CNPJ', 'EMAIL', 'PHONE', 'EVP'] as const;

export type PixKeyTypeValue = (typeof PIX_KEY_TYPES)[number];

/** Limite do BR Code para a chave (campo 26, subcampo 01). */
export const PIX_KEY_MAX_LENGTH = 77;

/** Limites do BR Code para o beneficiário (campos 59 e 60). */
export const PIX_MERCHANT_NAME_MAX = 25;
export const PIX_MERCHANT_CITY_MAX = 15;

export type PixKeyResult = { ok: true; key: string } | { ok: false; message: string };

const EVP_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Celular: DDD (11 a 99, sem zero) + 9 + oito dígitos. */
const MOBILE_PATTERN = /^[1-9][1-9]9[0-9]{8}$/;

/**
 * Valida e devolve a chave na forma canônica do DICT (o diretório de chaves
 * do Banco Central). Uma chave fora dessa forma não é encontrada pelo banco do
 * pagador, e o Pix falha na hora de pagar — longe de quem configurou.
 */
export function normalizePixKey(type: PixKeyTypeValue, raw: string): PixKeyResult {
  const value = raw.trim();

  switch (type) {
    case 'CPF': {
      const digits = onlyDigits(value);
      if (digits.length !== 11 || !isValidCpfCnpj(digits)) {
        return { ok: false, message: 'CPF inválido. Confira os 11 números da chave.' };
      }
      return { ok: true, key: digits };
    }

    case 'CNPJ': {
      const digits = onlyDigits(value);
      if (digits.length !== 14 || !isValidCpfCnpj(digits)) {
        return { ok: false, message: 'CNPJ inválido. Confira os 14 números da chave.' };
      }
      return { ok: true, key: digits };
    }

    case 'EMAIL': {
      const email = value.toLowerCase();
      // O validador de e-mail do Zod só aceita ASCII — que é o que o BR Code
      // comporta (ver o cabeçalho deste arquivo).
      if (!z.string().email().safeParse(email).success) {
        return { ok: false, message: 'E-mail inválido. Confira a chave cadastrada no banco.' };
      }
      if (email.length > PIX_KEY_MAX_LENGTH) {
        return {
          ok: false,
          message: `A chave de e-mail pode ter no máximo ${PIX_KEY_MAX_LENGTH} caracteres.`,
        };
      }
      return { ok: true, key: email };
    }

    case 'PHONE': {
      const national = nationalPhoneDigits(value);
      if (!national) {
        return {
          ok: false,
          message:
            'Telefone inválido. Informe DDD e número do celular, por exemplo (11) 99999-8888 ' +
            'ou +55 11 99999-8888.',
        };
      }
      // O Banco Central só registra CELULAR como chave Pix. Um fixo seria
      // gravado sem erro e o Pix falharia na hora de pagar, sem chave no DICT.
      if (!MOBILE_PATTERN.test(national)) {
        return {
          ok: false,
          message: 'Chave Pix de telefone precisa ser um celular com DDD (11 dígitos).',
        };
      }
      return { ok: true, key: `+55${national}` };
    }

    case 'EVP': {
      const evp = value.toLowerCase();
      if (!EVP_PATTERN.test(evp)) {
        return {
          ok: false,
          message:
            'Chave aleatória inválida. Copie do app do banco as 36 posições, no formato ' +
            'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.',
        };
      }
      return { ok: true, key: evp };
    }
  }
}

/**
 * DDD + número (10 ou 11 dígitos) a partir do que a pessoa digitou, ou `null`.
 * Ainda aceita os 10 dígitos de um fixo para que `normalizePixKey` diga por
 * que ele não serve, em vez de um "telefone inválido" genérico.
 *
 * Aceita com ou sem o +55 e com qualquer máscara. Um número de 12 ou 13
 * dígitos começando por 55 só pode ser DDI + nacional: nenhum número nacional
 * passa de 11 dígitos.
 */
function nationalPhoneDigits(raw: string): string | null {
  let digits = onlyDigits(raw);

  if (raw.trim().startsWith('+')) {
    if (!digits.startsWith('55')) return null;
    digits = digits.slice(2);
  } else if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) {
    digits = digits.slice(2);
  }

  // DDD de 11 a 99, sem zero (não existe DDD 01, 20, 30...).
  return /^[1-9][1-9][0-9]{8,9}$/.test(digits) ? digits : null;
}

/**
 * Letras que a decomposição Unicode NÃO separa em letra + acento: "ß" e "Ø"
 * são letras próprias, não "s" ou "O" acentuados. Sem este mapa elas virariam
 * espaço em vez da grafia ASCII que qualquer pessoa usaria.
 */
const PIX_LETTER_MAP: Record<string, string> = {
  ß: 'SS',
  Æ: 'AE',
  æ: 'AE',
  Ø: 'O',
  ø: 'O',
  Œ: 'OE',
  œ: 'OE',
  Ð: 'D',
  ð: 'D',
  Þ: 'TH',
  þ: 'TH',
  Ł: 'L',
  ł: 'L',
};

const PIX_LETTER_PATTERN = new RegExp(`[${Object.keys(PIX_LETTER_MAP).join('')}]`, 'g');

/**
 * Texto do beneficiário (nome e cidade) no padrão do BR Code.
 *
 * REGRA EXATA, nesta ordem — o frontend (`frontend/src/utils/pix.ts`) repete
 * passo a passo para a prévia e o contador de caracteres; se divergir, a tela
 * diz "25/25" e o servidor grava outro texto, com outro tamanho:
 *
 *   1. `normalize('NFKD')`: separa letra e acento e desfaz as formas de
 *      compatibilidade ("ﬁ" → "fi", "²" → "2");
 *   2. remove as marcas combinantes U+0300–U+036F (os acentos soltos);
 *   3. troca as letras de `PIX_LETTER_MAP` (ß→SS, Æ/æ→AE, Ø/ø→O, Œ/œ→OE,
 *      Ð/ð→D, Þ/þ→TH, Ł/ł→L);
 *   4. `toUpperCase()` (sem locale);
 *   5. todo caractere fora de `A-Z`, `0-9`, espaço e `. , - / &` vira UM
 *      espaço — não some: apagar juntaria as palavras;
 *   6. colapsa sequências de espaço num espaço só;
 *   7. apara as pontas.
 *
 * "Escritório Contábil São João Ltda." -> "ESCRITORIO CONTABIL SAO JOAO LTDA."
 * "Straße" -> "STRASSE" · "João's" -> "JOAO S" · "Contabil+Fiscal" -> "CONTABIL FISCAL"
 */
export function normalizePixText(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(PIX_LETTER_PATTERN, (letter) => PIX_LETTER_MAP[letter] ?? letter)
    .toUpperCase()
    .replace(/[^A-Z0-9 .,\-/&]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Chave para exibição: CPF/CNPJ com máscara, telefone `+55 (11) 99999-8888`. */
export function formatPixKey(type: PixKeyTypeValue, key: string): string {
  if (type === 'CPF' || type === 'CNPJ') return formatCpfCnpj(key);

  if (type === 'PHONE') {
    const match = /^\+55(\d{2})(\d{4,5})(\d{4})$/.exec(key);
    return match ? `+55 (${match[1]}) ${match[2]}-${match[3]}` : key;
  }

  return key;
}

const KEY_TYPE_LABELS: Record<PixKeyTypeValue, string> = {
  CPF: 'CPF',
  CNPJ: 'CNPJ',
  EMAIL: 'E-mail',
  PHONE: 'Telefone',
  EVP: 'Chave aleatória',
};

/** `CNPJ 11.222.333/0001-81`, como sai no PDF. */
export function pixKeyLabel(type: PixKeyTypeValue, key: string): string {
  return `${KEY_TYPE_LABELS[type]} ${formatPixKey(type, key)}`;
}
