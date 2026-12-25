import type { FastifyInstance } from 'fastify';

import {
  getSettingsController,
  updateAppearanceController,
  updateCompanyController,
  updateGeneralController,
  updatePermissionsController,
  updatePixController,
} from '../controllers/settings.controller.js';

/**
 * Rotas de configuração.
 *
 *   LER ....... qualquer usuário autenticado — a interface precisa da marca,
 *               das cores e do formato de data para se desenhar.
 *   ALTERAR ... somente ADMIN, em todas as rotas de escrita — inclusive Pix
 *               (a chave que recebe o dinheiro) e as permissões do próprio
 *               funcionário, que não pode ampliar o que ele mesmo pode fazer.
 *
 * Diferente do módulo de relatórios, aqui o `authorize('ADMIN')` pode ficar no
 * `preHandler`: cada rota de escrita tem um escopo fixo e conhecido, então a
 * própria rota já sabe o que está sendo alterado.
 */
export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/settings', { preHandler: [app.authenticate] }, getSettingsController);

  app.put(
    '/settings/company',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    updateCompanyController,
  );

  app.put(
    '/settings/appearance',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    updateAppearanceController,
  );

  app.put(
    '/settings/general',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    updateGeneralController,
  );

  app.put(
    '/settings/pix',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    updatePixController,
  );

  app.put(
    '/settings/permissions',
    { preHandler: [app.authenticate, app.authorize('ADMIN')] },
    updatePermissionsController,
  );
}
