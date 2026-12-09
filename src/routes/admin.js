/**
 * Staff health board and usage metrics for the site's staff Health and Metrics pages.
 * - GET /admin/devops/health: signed in + view_devops (or super admin)
 * - GET /admin/devops/metrics: signed in + view_devops (or super admin)
 * - GET /admin/recruitment/applicants: super admin, view_admin, or the Recruitment Team role
 * - POST/GET /admin/api-clients, DELETE /admin/api-clients/:id: super admin; keys for the /v1 bot API
 */

import { json, error } from '../utils/response.js';
import { cachedJsonResponse } from '../lib/d1JsonCache.js';
import { METRIC_RANGES, loadSiteMetrics, activityLast24h } from '../lib/siteMetrics.js';
import { buildHealthBoard } from '../lib/healthBoard.js';
import { metricsConfigError } from '../lib/adminOps.js';
import { handleHealthRoutes } from './health.js';
import { requireAuth, requireAdmin, getUserRoles, isSuperAdmin } from '../utils/auth.js';
import { createApiClient, listApiClients, revokeApiClient } from '../lib/apiClients.js';
import { loadApplicants } from '../lib/applicantsSheet.js';

/** Staff metrics dashboard cache (see GET /admin/devops/metrics). */
const SITE_METRICS_TTL_MS = 10 * 60 * 1000;
/** @type {Map<string, { at: number, value: any }>} */
const siteMetricsCache = new Map();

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

/** Health board caches (per isolate): probes 60 s, outbound counts 5 min. */
const HEALTH_BOARD_TTL_MS = 60_000;
const OUTBOUND_TTL_MS = 5 * 60_000;
let healthBoardCache = { at: 0, value: null };
let outboundCache = { at: 0, value: null };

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
          if (err.status === 400) return error(err.message, 400);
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

    // GET /admin/devops/health - Web Admin → Health board. Probes are cached 60 s per isolate and
    // the outbound counts 5 min (one Cloudflare API call), so an open page refreshing every minute
    // costs at most ~290 Cloudflare calls a day and nothing to third parties.
    if (method === 'GET' && url.pathname === '/admin/devops/health') {
      const now = Date.now();
      if (healthBoardCache.value && now - healthBoardCache.at < HEALTH_BOARD_TTL_MS) {
        return json({ ...healthBoardCache.value, cached: true });
      }
      const selfUrl = new URL('/health', url.origin);
      const selfRes = await handleHealthRoutes(new Request(selfUrl), env, selfUrl);
      const selfHealth = selfRes ? await selfRes.json().catch(() => null) : null;
      if (!outboundCache.value || now - outboundCache.at >= OUTBOUND_TTL_MS) {
        const target = env.ENVIRONMENT === 'production' ? 'prod' : 'staging';
        const rows = metricsConfigError(env)
          ? null
          : await activityLast24h(env, target).catch(() => null);
        outboundCache = { at: now, value: rows };
      }
      const activity = outboundCache.value;
      const board = await buildHealthBoard(env, {
        selfHealth,
        outbound: activity?.outbound ?? null,
        crons: activity?.crons ?? null,
        plugins: activity?.plugins ?? null,
        hourly: activity?.hourly ?? null,
        lastRan: activity?.lastRan ?? null,
        sheetWrites: activity?.sheetWrites ?? null,
      });
      healthBoardCache = { at: now, value: board };
      return json({ ...board, cached: false });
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
        const { data, source } = await cachedJsonResponse({
          memory: siteMetricsCache,
          memoryTtlMs: SITE_METRICS_TTL_MS,
          db: env.EVENT_TRACK_DB,
          key: `site_metrics::${target}::${range}`,
          d1TtlMs: SITE_METRICS_TTL_MS,
          staleOkMs: 0,
          produce: () => loadSiteMetrics(env, { range, target }),
        });
        return json({ ...data, cached: source !== 'live' });
      } catch (err) {
        return error(err.message, 502);
      }
    }
  }

  return null;
}
