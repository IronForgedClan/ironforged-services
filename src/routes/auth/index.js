/** Dispatcher for every /auth/* route: login and session first, then staff user admin. */

import { handleSessionRoutes } from './session.js';
import { handleUserAdminRoutes } from './users.js';

/**
 * Handle auth routes
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @returns {Promise<Response|null>}
 */
export async function handleAuthRoutes(request, env, url) {
  return (
    (await handleSessionRoutes(request, env, url)) ??
    (await handleUserAdminRoutes(request, env, url))
  );
}
