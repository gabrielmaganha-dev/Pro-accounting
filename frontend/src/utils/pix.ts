import type { PixKeyType } from '@/types/settings';
import { isValidCnpj, isValidCpf, onlyDigits } from '@/utils/document';
import { formatCpfCnpj } from '@/utils/format';
import { maskCpfCnpj } from '@/utils/mask';

/**
 * Chave Pix e textos do BR Code no navegador.
 *
 * Duplica de propósito a validação do backend (`PUT /settings/pix`), pelo mesmo
 * motivo de `utils/document.ts`: avisar no campo ANTES do envio. Quem decide é
 * a API — ela normaliza e grava, e é o texto gravado que vai para o QR Code.
 */

export const PIX_KEY_TYPES: readonly PixKeyType[] = ['CNPJ', 'CPF', 'EMAIL', 'PHONE', 'EVP'];

export const PIX_KEY_TYPE_LABELS: Record<PixKeyType, string> = {
  CPF: 'CPF',
  CNPJ: 'CNPJ',
  EMAIL: 'E-mail',
  PHONE: 'Telefone celular',
  EVP: 'Chave aleatória',
};

export const PIX_KEY_PLACEHOLDERS: Record<PixKeyType, string> = {
  CPF: '000.000.000-00',
  CNPJ: '00.000.000/0000-00',
  EMAIL: 'financeiro@escritorio.com.br',
  PHONE: '(11) 99999-8888',
  EVP: '123e4567-e89b-12d3-a456-426614174000',
};

/** Limites do BR Code (EMV): nome do recebedor até 25, cidade até 15. */
export const PIX_MERCHANT_NAME_MAX = 25;
export const PIX_MERCHANT_CITY_MAX = 15;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EVP_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** DDD (11 a 99, sem zero) + 8 ou 9 dígitos: um telefone brasileiro. */
const PHONE_PATTERN = /^[1-9][1-9][0-9]{8,9}$/;
/** DDD + 9 + 8 dígitos: só celular vira chave Pix. */
const MOBILE_PATTERN = /^[1-9][1-9]9[0-9]{8}$/;

/**
 * Dígitos nacionais (DDD + número) de um telefone digitado de qualquer jeito:
 * `(11) 99999-8888`, `11999998888` ou `+55 11 99999-8888`.
 *
 * O `55` só é tratado como código do país quando sobra número demais — DDD 55
 * existe (interior do RS), e `55 99999-8888` é um celular nacional válido.
 */
function nationalPhoneDigits(value: string): string {
  const digits = onlyDigits(value);
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) {
    return digits.slice(2);
  }
  return digits;
}

/** Máscara de digitação conforme o tipo da chave. */
export function maskPixKey(type: PixKeyType | null, value: string): string {
  switch (type) {
    case 'CPF':
      return maskCpfCnpj(onlyDigits(value).slice(0, 11));
    case 'CNPJ':
      return maskCpfCnpj(onlyDigits(value).slice(0, 14));
    case 'PHONE': {
      // Só a parte nacional (DDD + número): o "+55" é acrescentado no envio.
      // Colar "+55 11 99999-8888" funciona porque o 55 sobrando é descartado.
      const digits = nationalPhoneDigits(value).slice(0, 11);
      return digits.length <= 10
        ? digits.replace(/^(\d{2})(\d)/, '($1) $2').replace(/(\d{4})(\d{1,4})$/, '$1-$2')
        : digits.replace(/^(\d{2})(\d)/, '($1) $2').replace(/(\d{5})(\d{1,4})$/, '$1-$2');
    }
    case 'EVP':
      return value
        .replace(/[^0-9a-fA-F-]/g, '')
        .slice(0, 36)
        .toLowerCase();
    case 'EMAIL':
      return value.replace(/\s/g, '');
    default:
      return value;
  }
}

/** Forma que vai para a API (e que ela devolve gravada). */
export function normalizePixKey(type: PixKeyType, value: string): string {
  switch (type) {
    case 'CPF':
    case 'CNPJ':
      return onlyDigits(value);
    case 'PHONE':
      return `+55${nationalPhoneDigits(value)}`;
    case 'EMAIL':
    case 'EVP':
      return value.trim().toLowerCase();
  }
}

/** Mensagem de erro da chave, ou `null` se válida. */
export function validatePixKey(type: PixKeyType, value: string): string | null {
  const text = value.trim();
  if (!text) return 'Informe a chave Pix.';

  switch (type) {
    case 'CPF':
      return isValidCpf(text) ? null : 'CPF inválido. Confira os 11 dígitos.';
    case 'CNPJ':
      return isValidCnpj(text) ? null : 'CNPJ inválido. Confira os 14 dígitos.';
    case 'EMAIL':
      if (text.length > 77) return 'O e-mail pode ter no máximo 77 caracteres.';
      return EMAIL_PATTERN.test(text) ? null : 'E-mail inválido.';
    case 'PHONE': {
      const national = nationalPhoneDigits(text);
      if (!PHONE_PATTERN.test(national)) {
        return 'Telefone inválido. Informe DDD e número do celular, ex.: (11) 99999-8888.';
      }
      // O Banco Central só registra CELULAR como chave Pix: um fixo seria
      // aceito aqui e o Pix falharia na hora de pagar. Mesma regra e mesma
      // mensagem do servidor (backend/src/utils/pix-key.ts).
      return MOBILE_PATTERN.test(national)
        ? null
        : 'Chave Pix de telefone precisa ser um celular com DDD (11 dígitos).';
    }
    case 'EVP':
      return EVP_PATTERN.test(text.toLowerCase())
        ? null
        : 'Chave aleatória inválida. Copie os 36 caracteres exatamente como o banco mostra.';
  }
}

/**
 * Letras que a decomposição Unicode NÃO separa em letra + acento: "ß" e "Ø"
 * são letras próprias, não "s" ou "O" acentuados. Sem este mapa elas sumiriam
 * (virariam espaço) em vez de virar a grafia ASCII que qualquer pessoa usaria.
 *
 * Maiúscula E minúscula de cada uma: o mapa roda ANTES das maiúsculas (a mesma
 * ordem do servidor), então "ð" fora do mapa viraria "Ð" depois — e espaço.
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
 * Como o texto sai no BR Code: sem acento, só `A-Z 0-9 . , - / &` e espaços
 * simples, em maiúsculas.
 *
 * O padrão EMV aceita poucos caracteres, e muitos aplicativos de banco
 * recusam o QR com "ç" ou "ã". O servidor aplica a mesma regra ao gravar
 * (backend/src/utils/pix-key.ts); aqui ela serve para mostrar a prévia e
 * contar os caracteres que realmente contam. Por isso precisa ser IDÊNTICA à
 * de lá, passo a passo: se divergir, o contador diz "25/25" e o servidor grava
 * outro texto, com outro tamanho.
 *
 * Caractere fora do conjunto vira ESPAÇO, não some: "João's" fica "JOAO S" e
 * "Contabil+Fiscal" fica "CONTABIL FISCAL" — apagar juntaria as palavras.
 */
export function normalizePixText(value: string): string {
  return (
    value
      // NFKD também desfaz as formas de compatibilidade ("ﬁ" → "fi", "²" → "2").
      .normalize('NFKD')
      // Marcas combinantes soltas pela decomposição ("ã" vira "a" + "~").
      .replace(/[\u0300-\u036f]/g, '')
      .replace(PIX_LETTER_PATTERN, (letter) => PIX_LETTER_MAP[letter] ?? letter)
      .toUpperCase()
      .replace(/[^A-Z0-9 .,\-/&]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/** Chave para exibição: documento e telefone com máscara, o resto como está. */
export function formatPixKey(type: PixKeyType, key: string): string {
  switch (type) {
    case 'CPF':
    case 'CNPJ':
      return formatCpfCnpj(key);
    case 'PHONE': {
      const national = nationalPhoneDigits(key);
      const masked =
        national.length === 11
          ? national.replace(/(\d{2})(\d{5})(\d{4})/, '($1) $2-$3')
          : national.replace(/(\d{2})(\d{4})(\d{4})/, '($1) $2-$3');
      return `+55 ${masked}`;
    }
    default:
      return key;
  }
}
