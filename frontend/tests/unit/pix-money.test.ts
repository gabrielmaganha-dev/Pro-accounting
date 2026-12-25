import { describe, expect, it } from 'vitest';

import { formatCompetence, isValidCompetence, nextCompetence } from '@/utils/competence';
import { fromCents, sumMoney, toCents } from '@/utils/money';
import {
  formatPixKey,
  maskPixKey,
  normalizePixKey,
  normalizePixText,
  validatePixKey,
} from '@/utils/pix';

describe('dinheiro em centavos inteiros', () => {
  it('lê a string da API dígito a dígito, sem ponto flutuante', () => {
    expect(toCents('1500.10')).toBe(150010);
    expect(toCents('0.30')).toBe(30);
    expect(toCents('1234567.89')).toBe(123456789);
    expect(toCents('7')).toBe(700);
    expect(toCents('')).toBe(0);
    expect(fromCents(150010)).toBe('1500.10');
    expect(fromCents(5)).toBe('0.05');
  });

  it('soma sem o erro de 0,1 + 0,2', () => {
    expect(sumMoney(['0.10', '0.20'])).toBe('0.30');
    expect(sumMoney(Array.from({ length: 500 }, () => '0.01'))).toBe('5.00');
  });
});

describe('competência', () => {
  it('valida, avança o mês e formata como o escritório escreve', () => {
    expect(isValidCompetence('2026-12')).toBe(true);
    expect(isValidCompetence('2026-13')).toBe(false);
    expect(nextCompetence('2026-12')).toBe('2027-01');
    expect(nextCompetence('2026-02')).toBe('2026-03');
    expect(formatCompetence('2026-12')).toBe('12/2026');
    expect(formatCompetence(null)).toBe('—');
  });
});

describe('chave Pix no navegador', () => {
  it('telefone em qualquer formato vira +55 com DDD', () => {
    expect(normalizePixKey('PHONE', '(11) 99999-8888')).toBe('+5511999998888');
    expect(normalizePixKey('PHONE', '+55 11 99999-8888')).toBe('+5511999998888');
    expect(maskPixKey('PHONE', '+5511999998888')).toBe('(11) 99999-8888');
    expect(formatPixKey('PHONE', '+5511999998888')).toBe('+55 (11) 99999-8888');
    expect(validatePixKey('PHONE', '9999-8888')).toMatch(/Telefone inválido/);
    expect(validatePixKey('PHONE', '(11) 99999-8888')).toBeNull();
    expect(validatePixKey('PHONE', '+55 11 99999-8888')).toBeNull();
  });

  // Mesma regra do servidor: o Banco Central só registra celular como chave.
  it('telefone fixo é recusado com a mensagem do servidor', () => {
    const message = 'Chave Pix de telefone precisa ser um celular com DDD (11 dígitos).';
    expect(validatePixKey('PHONE', '(11) 3333-4444')).toBe(message);
    expect(validatePixKey('PHONE', '+55 11 3333-4444')).toBe(message);
    // 11 dígitos, mas sem o 9 depois do DDD: não é celular.
    expect(validatePixKey('PHONE', '11833334444')).toBe(message);
    expect(validatePixKey('PHONE', '(01) 99999-8888')).toMatch(/Telefone inválido/);
  });

  it('CPF/CNPJ com dígito errado, e-mail e chave aleatória', () => {
    expect(validatePixKey('CNPJ', '11.222.333/0001-81')).toBeNull();
    expect(validatePixKey('CNPJ', '11.222.333/0001-82')).toMatch(/CNPJ inválido/);
    expect(normalizePixKey('CNPJ', '11.222.333/0001-81')).toBe('11222333000181');
    expect(validatePixKey('EMAIL', 'financeiro@')).toBe('E-mail inválido.');
    expect(normalizePixKey('EMAIL', ' Financeiro@Escritorio.com.br ')).toBe(
      'financeiro@escritorio.com.br',
    );
    expect(validatePixKey('EVP', '123E4567-E89B-12D3-A456-426614174000')).toBeNull();
    expect(validatePixKey('EVP', '123e4567')).toMatch(/Chave aleatória inválida/);
  });

  it('texto do BR Code: sem acento, só os caracteres aceitos, em maiúsculas', () => {
    expect(normalizePixText('  Contábil   São João & Cia. ')).toBe('CONTABIL SAO JOAO & CIA.');
    expect(normalizePixText('Açaí #1!')).toBe('ACAI 1');
  });

  // Mesma regra do servidor (backend/src/utils/pix-key.ts): se divergir, o
  // contador da tela mostra um tamanho e o servidor grava outro texto.
  it('exemplos da regra do servidor (backend/src/utils/pix-key.ts) saem iguais', () => {
    expect(normalizePixText('Straße')).toBe('STRASSE');
    expect(normalizePixText("João's")).toBe('JOAO S');
    expect(normalizePixText('Contabil+Fiscal')).toBe('CONTABIL FISCAL');
    expect(normalizePixText('ﬁscal ²')).toBe('FISCAL 2');
    expect(normalizePixText('Escritório Contábil São João Ltda.')).toBe(
      'ESCRITORIO CONTABIL SAO JOAO LTDA.',
    );
  });

  it('caractere fora do conjunto vira espaço, sem colar as palavras', () => {
    expect(normalizePixText("João's")).toBe('JOAO S');
    expect(normalizePixText('Contabil+Fiscal+Pessoal+SA')).toBe('CONTABIL FISCAL PESSOAL SA');
    expect(normalizePixText('Escritório (Matriz)\tLtda')).toBe('ESCRITORIO MATRIZ LTDA');
  });

  it('letras que não se decompõem viram a grafia ASCII, em maiúscula e minúscula', () => {
    expect(normalizePixText('Straße')).toBe('STRASSE');
    expect(normalizePixText('Ærø Œuvre')).toBe('AERO OEUVRE');
    expect(normalizePixText('Łódź łąka')).toBe('LODZ LAKA');
    expect(normalizePixText('Þór þing')).toBe('THOR THING');
    expect(normalizePixText('Ðaði')).toBe('DADI');
    // NFKD desfaz as formas de compatibilidade.
    expect(normalizePixText('ﬁscal nº 2²')).toBe('FISCAL NO 22');
  });
});
