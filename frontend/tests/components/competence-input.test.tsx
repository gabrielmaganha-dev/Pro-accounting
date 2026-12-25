import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { CompetenceInput } from '@/components/common/CompetenceInput';

/**
 * Campo de competência em dois seletores (mês e ano). Substitui o
 * `<input type="month">`, que vira texto livre no Firefox e no Safari de
 * computador — e, controlado pelo valor já validado, se apagava a cada tecla.
 */

const YEAR = new Date().getFullYear();

/** O campo dentro de um "formulário" que guarda o valor, como nas telas. */
function Harness({
  initial = '',
  clearable = false,
  onChange,
}: {
  initial?: string;
  clearable?: boolean;
  onChange?: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <CompetenceInput
        value={value}
        onChange={(next) => {
          setValue(next);
          onChange?.(next);
        }}
        clearable={clearable}
      />
      <output data-testid="value">{value}</output>
      <button type="button" onClick={() => setValue('2025-02')}>
        Valor de fora
      </button>
    </>
  );
}

function month() {
  return screen.getByRole('combobox', { name: 'Competência — mês' });
}

function year() {
  return screen.getByRole('combobox', { name: 'Competência — ano' });
}

describe('CompetenceInput', () => {
  it('entrega AAAA-MM; escolher só o mês completa com o ano corrente', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Harness onChange={onChange} clearable />);

    await user.selectOptions(month(), '07');

    expect(onChange).toHaveBeenLastCalledWith(`${YEAR}-07`);
    expect(year()).toHaveValue(String(YEAR));
    expect(screen.getByRole('option', { name: 'julho' })).toBeInTheDocument();
  });

  it('pela metade (ano sem mês) não emite nada nem perde o que foi escolhido', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Harness onChange={onChange} clearable />);

    await user.selectOptions(year(), String(YEAR + 1));

    expect(onChange).not.toHaveBeenCalled();
    expect(year()).toHaveValue(String(YEAR + 1));
    expect(screen.getByTestId('value').textContent).toBe('');

    await user.selectOptions(month(), '01');
    expect(onChange).toHaveBeenLastCalledWith(`${YEAR + 1}-01`);
  });

  it('anos: 5 para trás e 2 para a frente — e o ano de um valor antigo continua na lista', () => {
    render(<Harness initial="2001-03" />);

    const options = Array.from(year().querySelectorAll('option'))
      .map((option) => option.value)
      .filter(Boolean);
    expect(options).toContain(String(YEAR - 5));
    expect(options).toContain(String(YEAR + 2));
    expect(options).not.toContain(String(YEAR + 3));
    expect(options).toContain('2001');
    expect(month()).toHaveValue('03');
    expect(year()).toHaveValue('2001');
  });

  it('valor trocado de fora (filtro limpo, formulário reiniciado) redesenha o campo', async () => {
    const user = userEvent.setup();
    render(<Harness initial="2026-12" />);

    await user.click(screen.getByRole('button', { name: 'Valor de fora' }));

    expect(month()).toHaveValue('02');
    expect(year()).toHaveValue('2025');
  });

  it('opcional: "Limpar" volta ao vazio; obrigatório: sem botão e sem voltar ao "Mês"', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Harness initial="2026-12" clearable />);

    await user.click(screen.getByRole('button', { name: 'Limpar competência' }));
    expect(screen.getByTestId('value').textContent).toBe('');
    expect(month()).toHaveValue('');
    expect(year()).toHaveValue('');
    unmount();

    render(<Harness initial="2026-12" />);
    expect(screen.queryByRole('button', { name: 'Limpar competência' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Mês' })).toBeDisabled();
  });
});
