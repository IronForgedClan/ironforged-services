/** Dispatcher for every /auth/* route, called from src/index.js: session.js first, then users.js. Each lists its guards. */

import { handleSessionRoutes } from './session.js';
import { handleUserAdminRoutes } from './users.js';

/**
 * Auth routes. Returns null when no route here matches.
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
