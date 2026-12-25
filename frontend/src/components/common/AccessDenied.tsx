import { Lock } from 'lucide-react';
import { Link } from 'react-router-dom';

import { EmptyState } from '@/components/common/EmptyState';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

interface AccessDeniedProps {
  title?: string;
  description: string;
  /** Para onde o botão leva de volta. */
  backTo: string;
  backLabel: string;
}

/**
 * Tela de acesso negado dentro do layout.
 *
 * Usada onde redirecionar em silêncio confundiria — quem chegou por um link
 * enviado por um colega precisa saber POR QUE não vê a página, e o que fazer.
 * A API recusa a operação de qualquer forma; isto só evita um formulário que
 * terminaria em erro.
 */
export function AccessDenied({
  title = 'Acesso restrito',
  description,
  backTo,
  backLabel,
}: AccessDeniedProps) {
  return (
    <Card>
      <EmptyState
        title={title}
        description={description}
        icon={Lock}
        action={
          <Button asChild variant="outline" size="sm">
            <Link to={backTo}>{backLabel}</Link>
          </Button>
        }
      />
    </Card>
  );
}
