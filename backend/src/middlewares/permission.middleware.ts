import type { FastifyReply, FastifyRequest } from 'fastify';

import { getSettings } from '../services/settings.service.js';
import type { AuthenticatedUser } from '../types/auth.js';
import { AppError } from '../utils/app-error.js';

/**
 * Permissões do FUNCIONÁRIO no módulo de faturas, configuráveis pelo
 * administrador em Configurações → Permissões.
 *
 * O perfil continua sendo a primeira barreira (`authorize('ADMIN')` nas rotas
 * de gestão). Estas chaves cobrem o meio-termo: ações que o funcionário faz
 * por padrão — emitir e dar baixa — mas que o escritório pode querer reservar
 * aos administradores. O administrador nunca é bloqueado aqui: uma
 * configuração que trancasse o próprio administrador para fora não teria
 * como ser desfeita pela interface.
 *
 * A configuração é lida do banco a cada requisição, e não de um cache: o
 * administrador que desliga a emissão espera que o funcionário seja barrado
 * na próxima tentativa, não depois de um reinício. É uma leitura por chave
 * primária, só nas rotas de escrita protegidas.
 *
 * Deve vir DEPOIS de `app.authenticate`, que preenche `request.currentUser`:
 *   { preHandler: [app.authenticate, requireEmployeePermission('issueInvoices')] }
 */

export type EmployeePermission = 'issueInvoices' | 'registerPayments';

const RULES: Record<
  EmployeePermission,
  { setting: 'employeesCanIssueInvoices' | 'employeesCanRegisterPayments'; message: string }
> = {
  issueInvoices: {
    setting: 'employeesCanIssueInvoices',
    message: 'O administrador restringiu a emissão de faturas a administradores.',
  },
  registerPayments: {
    setting: 'employeesCanRegisterPayments',
    message: 'O administrador restringiu o registro de pagamentos a administradores.',
  },
};

/**
 * O usuário pode fazer a ação? O administrador, sempre; o funcionário,
 * conforme Configurações → Permissões.
 *
 * Exportada para as regras que um guard de rota não enxerga: editar o valor
 * de uma fatura a ponto de quitá-la é dar baixa por outro caminho, e só o
 * serviço sabe, depois de ler os pagamentos, se a edição muda a situação (ver
 * `updateInvoice`).
 */
export async function employeeMay(
  user: AuthenticatedUser,
  permission: EmployeePermission,
): Promise<boolean> {
  if (user.role === 'ADMIN') return true;

  const settings = await getSettings();

  return settings[RULES[permission].setting];
}

/** O 403 de "o administrador restringiu", com a mesma mensagem do guard. */
export function employeePermissionDenied(permission: EmployeePermission): AppError {
  return AppError.forbidden(RULES[permission].message);
}

export function requireEmployeePermission(permission: EmployeePermission) {
  return async function employeePermissionGuard(
    request: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    const user = request.currentUser;

    if (!user) {
      throw AppError.unauthorized('Autenticação necessária.');
    }

    if (!(await employeeMay(user, permission))) {
      throw employeePermissionDenied(permission);
    }
  };
}
