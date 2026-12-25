import * as React from 'react';

import { cn } from '@/lib/utils';

interface CheckboxProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  /**
   * Estado "alguns marcados", do "selecionar todos". Só existe como
   * propriedade do DOM — não há atributo HTML para ele —, por isso o efeito.
   */
  indeterminate?: boolean;
}

/**
 * Caixa de seleção nativa, com a cor da marca.
 *
 * Nativa em vez de um componente desenhado: teclado (Espaço), leitor de tela,
 * rótulo clicável e envio de formulário já vêm prontos e corretos no navegador.
 * 20px em tela de toque — 16px é pouco para acertar com o dedo numa lista.
 */
const Checkbox = React.forwardRef<HTMLInputElement, CheckboxProps>(
  ({ className, indeterminate = false, ...props }, forwardedRef) => {
    const innerRef = React.useRef<HTMLInputElement | null>(null);

    React.useEffect(() => {
      if (innerRef.current) innerRef.current.indeterminate = indeterminate;
    }, [indeterminate]);

    return (
      <input
        type="checkbox"
        ref={(node) => {
          innerRef.current = node;
          if (typeof forwardedRef === 'function') forwardedRef(node);
          else if (forwardedRef) forwardedRef.current = node;
        }}
        className={cn(
          'size-4 shrink-0 cursor-pointer rounded border-input accent-brand-600 touch:size-5',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
          'disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
        {...props}
      />
    );
  },
);
Checkbox.displayName = 'Checkbox';

export { Checkbox };
