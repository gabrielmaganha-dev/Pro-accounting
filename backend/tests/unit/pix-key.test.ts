import { describe, expect, it } from 'vitest';

import {
  formatPixKey,
  normalizePixKey,
  normalizePixText,
  pixKeyLabel,
} from '../../src/utils/pix-key.js';
import { updatePixSchema } from '../../src/validators/settings.validator.js';

/**
 * Chave Pix e textos do recebedor. O que é gravado é o que vai no BR Code:
 * uma chave fora da forma canônica não é encontrada pelo banco do pagador, e
 * o erro só aparece na hora de pagar — longe de quem configurou.
 */

const ok = (key: string) => ({ ok: true, key });

describe('normalizePixKey', () => {
  it('CPF: aceita com ou sem máscara e grava só os dígitos', () => {
    expect(normalizePixKey('CPF', '529.982.247-25')).toEqual(ok('52998224725'));
    expect(normalizePixKey('CPF', '52998224725')).toEqual(ok('52998224725'));
  });

  it('CPF inválido (dígito verificador, tamanho, repetido) é recusado', () => {
    expect(normalizePixKey('CPF', '529.982.247-26').ok).toBe(false);
    expect(normalizePixKey('CPF', '5299822472').ok).toBe(false);
    expect(normalizePixKey('CPF', '111.111.111-11').ok).toBe(false);
    // Um CNPJ válido no campo de CPF também não serve.
    expect(normalizePixKey('CPF', '11222333000181').ok).toBe(false);
  });

  it('CNPJ: aceita com máscara e grava os 14 dígitos', () => {
    expect(normalizePixKey('CNPJ', '11.222.333/0001-81')).toEqual(ok('11222333000181'));
    expect(normalizePixKey('CNPJ', '12345678000195')).toEqual(ok('12345678000195'));
  });

  it('CNPJ inválido é recusado com mensagem clara', () => {
    expect(normalizePixKey('CNPJ', '11.222.333/0001-82')).toEqual({
      ok: false,
      message: 'CNPJ inválido. Confira os 14 números da chave.',
    });
    expect(normalizePixKey('CNPJ', '529.982.247-25').ok).toBe(false);
  });

  it('telefone: (11) 99999-8888, 11999998888 e +55 11 99999-8888 viram +5511999998888', () => {
    for (const typed of ['(11) 99999-8888', '11999998888', '+55 11 99999-8888', '5511999998888']) {
      expect(normalizePixKey('PHONE', typed)).toEqual(ok('+5511999998888'));
    }
    // DDD 55 (interior do RS) não se confunde com o código do país.
    expect(normalizePixKey('PHONE', '(55) 99999-8888')).toEqual(ok('+5555999998888'));
  });

  it('telefone fixo é recusado: o Banco Central só aceita celular como chave Pix', () => {
    const notMobile = {
      ok: false,
      message: 'Chave Pix de telefone precisa ser um celular com DDD (11 dígitos).',
    };

    expect(normalizePixKey('PHONE', '(21) 3333-4444')).toEqual(notMobile);
    expect(normalizePixKey('PHONE', '+55 21 3333-4444')).toEqual(notMobile);
    expect(normalizePixKey('PHONE', '552133334444')).toEqual(notMobile);
    // 11 dígitos, mas sem o 9 que abre todo número de celular.
    expect(normalizePixKey('PHONE', '(11) 89999-8888')).toEqual(notMobile);
  });

  it('telefone sem DDD, com DDD inexistente ou de outro país é recusado', () => {
    expect(normalizePixKey('PHONE', '99999-8888').ok).toBe(false);
    expect(normalizePixKey('PHONE', '(01) 99999-8888').ok).toBe(false);
    expect(normalizePixKey('PHONE', '+1 415 555 0100').ok).toBe(false);
    expect(normalizePixKey('PHONE', '1199999888877').ok).toBe(false);
  });

  it('chave aleatória (EVP): UUID, gravada em minúsculas', () => {
    expect(normalizePixKey('EVP', ' 123E4567-E89B-12D3-A456-426614174000 ')).toEqual(
      ok('123e4567-e89b-12d3-a456-426614174000'),
    );
  });

  it('chave aleatória fora do formato é recusada', () => {
    expect(normalizePixKey('EVP', '123e4567e89b12d3a456426614174000').ok).toBe(false);
    expect(normalizePixKey('EVP', '123e4567-e89b-12d3-a456-42661417400g').ok).toBe(false);
  });

  it('e-mail: minúsculas; inválido, com acento ou acima de 77 caracteres é recusado', () => {
    expect(normalizePixKey('EMAIL', ' Financeiro@Escritorio.COM.br ')).toEqual(
      ok('financeiro@escritorio.com.br'),
    );
    expect(normalizePixKey('EMAIL', 'financeiro@').ok).toBe(false);
    expect(normalizePixKey('EMAIL', 'joão@escritorio.br').ok).toBe(false);

    const at77 = `${'a'.repeat(63)}@escritorio.br`;
    expect(normalizePixKey('EMAIL', at77)).toEqual(ok(at77));
    expect(normalizePixKey('EMAIL', `a${at77}`).ok).toBe(false);
  });
});

describe('textos do recebedor e exibição da chave', () => {
  it('normalizePixText tira acentos e símbolos, colapsa espaços e põe em maiúsculas', () => {
    expect(normalizePixText('  Escritório   Contábil São João Ltda. ')).toBe(
      'ESCRITORIO CONTABIL SAO JOAO LTDA.',
    );
    expect(normalizePixText('Gonçalves & Filhos — Assessoria')).toBe(
      'GONCALVES & FILHOS ASSESSORIA',
    );
  });

  it('normalizePixText translitera as letras que a decomposição não separa do acento', () => {
    expect(normalizePixText('Straße')).toBe('STRASSE');
    expect(normalizePixText('Ærøskøbing')).toBe('AEROSKOBING');
    expect(normalizePixText('æble þing łaska')).toBe('AEBLE THING LASKA');
    expect(normalizePixText('Œuvre Ðorð')).toBe('OEUVRE DORD');
    expect(normalizePixText('Þór Łódź')).toBe('THOR LODZ');
    // Formas de compatibilidade (NFKD): ligadura e expoente viram letra e dígito.
    expect(normalizePixText('ﬁscal ²')).toBe('FISCAL 2');
  });

  it('normalizePixText troca o caractere fora do conjunto por espaço, nunca o apaga', () => {
    expect(normalizePixText("João's")).toBe('JOAO S');
    expect(normalizePixText('Contabil+Fiscal')).toBe('CONTABIL FISCAL');
    // O que o padrão aceita passa como está.
    expect(normalizePixText('Silva & Cia. - S/A, Matriz')).toBe('SILVA & CIA. - S/A, MATRIZ');
  });

  it('chave formatada para a tela e para o PDF', () => {
    expect(formatPixKey('PHONE', '+5511999998888')).toBe('+55 (11) 99999-8888');
    expect(pixKeyLabel('CNPJ', '11222333000181')).toBe('CNPJ 11.222.333/0001-81');
    expect(pixKeyLabel('CPF', '52998224725')).toBe('CPF 529.982.247-25');
    expect(pixKeyLabel('EVP', '123e4567-e89b-12d3-a456-426614174000')).toBe(
      'Chave aleatória 123e4567-e89b-12d3-a456-426614174000',
    );
  });
});

describe('updatePixSchema', () => {
  const complete = {
    enabled: true,
    keyType: 'CNPJ',
    key: '11.222.333/0001-81',
    merchantName: 'Contábil São João Ltda',
    merchantCity: 'São Paulo',
  };

  it('ligado e completo: grava a forma normalizada', () => {
    const result = updatePixSchema.safeParse(complete);

    expect(result.success && result.data).toEqual({
      enabled: true,
      keyType: 'CNPJ',
      key: '11222333000181',
      merchantName: 'CONTABIL SAO JOAO LTDA',
      merchantCity: 'SAO PAULO',
    });
  });

  it('ligado exige todos os campos, com mensagem em cada um', () => {
    const result = updatePixSchema.safeParse({
      enabled: true,
      keyType: null,
      key: '',
      merchantName: null,
      merchantCity: '   ',
    });

    expect(result.success).toBe(false);
    const fields = result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
    expect(fields).toEqual(
      expect.arrayContaining(['keyType', 'key', 'merchantName', 'merchantCity']),
    );
  });

  it('desligado aceita rascunho pela metade', () => {
    const result = updatePixSchema.safeParse({
      enabled: false,
      keyType: 'EMAIL',
      key: 'Financeiro@Escritorio.com.br',
      merchantName: null,
      merchantCity: null,
    });

    expect(result.success && result.data).toEqual({
      enabled: false,
      keyType: 'EMAIL',
      key: 'financeiro@escritorio.com.br',
      merchantName: null,
      merchantCity: null,
    });
  });

  it('beneficiário acima de 25 e cidade acima de 15 (já sem acento) são recusados', () => {
    const result = updatePixSchema.safeParse({
      ...complete,
      merchantName: 'Escritório Contábil São João da Barra',
      merchantCity: 'São José dos Campos',
    });

    expect(result.success).toBe(false);
    const issues = result.success ? [] : result.error.issues;
    expect(issues.find((issue) => issue.path[0] === 'merchantName')?.message).toMatch(
      /no máximo 25 caracteres/,
    );
    expect(issues.find((issue) => issue.path[0] === 'merchantCity')?.message).toMatch(
      /no máximo 15 caracteres/,
    );
  });

  it('chave inválida para o tipo e chave sem tipo são recusadas no campo certo', () => {
    const invalid = updatePixSchema.safeParse({ ...complete, keyType: 'CPF', key: '123' });
    expect(invalid.success).toBe(false);
    expect(invalid.success ? null : invalid.error.issues[0]?.path).toEqual(['key']);

    const withoutType = updatePixSchema.safeParse({ ...complete, enabled: false, keyType: null });
    expect(withoutType.success).toBe(false);
    expect(withoutType.success ? [] : withoutType.error.issues.map((i) => i.path[0])).toContain(
      'keyType',
    );
  });

  it('tipo de chave desconhecido é recusado', () => {
    expect(updatePixSchema.safeParse({ ...complete, keyType: 'BOLETO' }).success).toBe(false);
  });
});
