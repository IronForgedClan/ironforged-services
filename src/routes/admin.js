/**
 * Staff health board and usage metrics for the site's staff Health and Metrics pages.
 * - GET /admin/devops/health: signed in + view_devops (or super admin)
 * - GET /admin/devops/metrics: signed in + view_devops (or super admin)
 * - GET /admin/recruitment/applicants: super admin, view_admin, or the Recruitment Team role
 * - POST/GET /admin/api-clients, DELETE /admin/api-clients/:id: super admin; keys for the /v1 bot API
 */

import { json, error } from '../utils/response.js';
import { METRIC_RANGES } from '../lib/siteMetrics.js';
import { getSiteMetrics, getHealthBoard } from '../lib/devopsData.js';
import { metricsConfigError } from '../lib/adminOps.js';
import { requireAuth, requireAdmin, getUserRoles, isSuperAdmin } from '../utils/auth.js';
import { createApiClient, listApiClients, revokeApiClient } from '../lib/apiClients.js';
import { loadApplicants } from '../lib/applicantsSheet.js';

/**
 * Checks whether the authenticated user can access DevOps endpoints.
 *
 * @param {object} user - Authenticated user
 * @param {string[]} permissions - User permission list
 * @param {object} env - Worker environment
 * @returns {boolean}
 */
function hasDevOpsAccess(user, permissions, env) {
  return requireAdmin(user, permissions, env, ['view_devops']).allowed;
}

/**
 * Admin routes. Returns null when no route here matches.
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @returns {Promise<Response|null>}
 */
export async function handleAdminRoutes(request, env, url) {
  const { method } = request;

  const auth = await requireAuth(request, env);
  if (auth.error) {
    return error(auth.error, auth.status);
  }

  const { user, permissions } = auth;

  // GET /admin/recruitment/applicants - read-only applicants from the Google Sheet (APPLICANTS_SHEET_ID).
  if (method === 'GET' && url.pathname === '/admin/recruitment/applicants') {
    const allowed =
      requireAdmin(user, permissions, env).allowed ||
      (await getUserRoles(user.discord_id, env)).some((r) => r?.id === 'recruitment_team');
    if (!allowed) return error('Forbidden', 403);
    try {
      return json(await loadApplicants(env));
    } catch (err) {
      return error(err.message, err.status || 502);
    }
  }

  // /admin/api-clients: keys for the /v1 bot API. The key is returned only by POST.
  if (url.pathname.startsWith('/admin/api-clients')) {
    if (!isSuperAdmin(user.discord_id, env)) return error('Forbidden', 403);
    const db = env.AUTH_DB;
    if (url.pathname === '/admin/api-clients') {
      if (method === 'GET') return json({ clients: await listApiClients(db) });
      if (method === 'POST') {
        const body = await request.json().catch(() => ({}));
        try {
          return json(
            await createApiClient(db, {
              name: body.name,
              scopes: body.scopes,
              createdBy: user.discord_id,
            }),
          );
        } catch (err) {
          if (err.status === 400 || err.status === 409) return error(err.message, err.status);
          throw err;
        }
      }
    }
    const id = /^\/admin\/api-clients\/([^/]+)$/.exec(url.pathname)?.[1];
    if (method === 'DELETE' && id) {
      return (await revokeApiClient(db, id)) ? json({ ok: true }) : error('Not found', 404);
    }
  }

  // ========================================================================
  // DEVOPS: the staff Health and Metrics pages
  // ========================================================================
  if (url.pathname.startsWith('/admin/devops')) {
    if (!hasDevOpsAccess(user, permissions, env)) {
      return error('Forbidden', 403);
    }

    // GET /admin/devops/health - Web Admin → Health board (caching in lib/devopsData.js).
    if (method === 'GET' && url.pathname === '/admin/devops/health') {
      const { board, cached } = await getHealthBoard(env, url.origin);
      return json({ ...board, cached });
    }

    // GET /admin/devops/metrics?range=24h|7d|30d&target=prod|staging - staff metrics dashboard.
    // Cached 10 min per range/target: one uncached load is 12 calls to Cloudflare's API.
    if (method === 'GET' && url.pathname === '/admin/devops/metrics') {
      const range = url.searchParams.get('range') || '7d';
      const target = url.searchParams.get('target') || 'prod';
      if (!(range in METRIC_RANGES)) return error('range must be 24h, 7d or 30d', 400);
      if (target !== 'prod' && target !== 'staging')
        return error('target must be prod or staging', 400);
      const notConfigured = metricsConfigError(env);
      if (notConfigured) return json({ configured: false, error: notConfigured });
      try {
        const { data, source } = await getSiteMetrics(env, { range, target });
        return json({ ...data, cached: source !== 'live' });
      } catch (err) {
        return error(err.message, 502);
      }
    }
  }

  return null;
}
