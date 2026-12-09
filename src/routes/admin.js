/**
 * Staff health board and usage metrics for the site's staff Health and Metrics pages.
 * - GET /admin/devops/health: signed in + view_devops (or super admin)
 * - GET /admin/devops/metrics: signed in + view_devops (or super admin)
 * - GET /admin/recruitment/applicants: super admin, view_admin, or the Recruitment Team role
 * - GET/POST /admin/api-clients, PATCH/DELETE /admin/api-clients/:id, POST /admin/api-clients/:id/renew,
 *   GET /admin/api-clients/holders: super admin; keys for the /v1 bot API. All but holders take
 *   ?target=prod|staging (default: this Worker's own store; prod also reaches staging).
 */

import { json, error } from '../utils/response.js';
import { METRIC_RANGES } from '../lib/siteMetrics.js';
import { getSiteMetrics, getHealthBoard } from '../lib/devopsData.js';
import { metricsConfigError } from '../lib/adminOps.js';
import { requireAuth, requireAdmin, getUserRoles, isSuperAdmin } from '../utils/auth.js';
import {
  createApiClient,
  listApiClients,
  renewApiClient,
  revokeApiClient,
  updateApiClient,
} from '../lib/apiClients.js';
import { auditUser } from '../lib/audit.js';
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

/** The key stores this Worker can manage: its own, plus staging when prod has STAGING_AUTH_DB. */
export function apiClientTargets(env) {
  const own = env.ENVIRONMENT === 'production' ? 'prod' : 'staging';
  return env.ENVIRONMENT === 'production' && env.STAGING_AUTH_DB ? ['prod', 'staging'] : [own];
}

/** @returns {D1Database|null} the AUTH_DB holding `target`'s keys, or null when not manageable here */
export function keysDb(env, target) {
  if (!apiClientTargets(env).includes(target)) return null;
  return target === 'staging' && env.ENVIRONMENT === 'production'
    ? env.STAGING_AUTH_DB
    : env.AUTH_DB;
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

  // /admin/api-clients: keys for the /v1 bot API. A key is returned only by create and renew.
  if (url.pathname.startsWith('/admin/api-clients')) {
    if (!isSuperAdmin(user.discord_id, env)) return error('Forbidden', 403);
    const ownTarget = env.ENVIRONMENT === 'production' ? 'prod' : 'staging';
    const target = url.searchParams.get('target') || ownTarget;
    const targets = apiClientTargets(env);
    const db = keysDb(env, target);
    const path = url.pathname;

    // Holders are always the managing Worker's own users, whichever store the keys are in.
    if (method === 'GET' && path === '/admin/api-clients/holders') {
      const { results } = await env.AUTH_DB.prepare(
        `SELECT discord_id AS id, COALESCE(NULLIF(global_name, ''), username, discord_id) AS name
         FROM users WHERE COALESCE(is_banned, 0) = 0 ORDER BY name COLLATE NOCASE`,
      ).all();
      return json({ holders: results });
    }
    if (!db) return error(`target must be one of ${targets.join(', ')}`, 400);

    /** Writes an audit row (never a key or hash) to the managing Worker's own AUTH_DB. */
    const audit = (action, client, extra = {}) =>
      auditUser(
        env,
        user,
        `api_client_${action}`,
        {
          target,
          id: client.id,
          name: client.name,
          scopes: client.scopes,
          expires_at: client.expires_at,
          ...extra,
        },
        request,
      );
    /** Runs a lib call, turning its 400/409 errors into responses. */
    const guarded = async (fn) => {
      try {
        return await fn();
      } catch (err) {
        if (err.status === 400 || err.status === 409) return error(err.message, err.status);
        throw err;
      }
    };
    /** Resolves a holder's Discord id from this Worker's users: null clears, 'bad' means unknown. */
    const resolveHolder = async (discordId) => {
      if (discordId === null) return null;
      const row = await env.AUTH_DB.prepare(
        'SELECT discord_id, username, global_name FROM users WHERE discord_id = ? AND COALESCE(is_banned, 0) = 0',
      )
        .bind(String(discordId))
        .first();
      return row ? { id: row.discord_id, name: row.global_name || row.username } : 'bad';
    };

    if (path === '/admin/api-clients') {
      if (method === 'GET') return json({ clients: await listApiClients(db), target, targets });
      if (method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const issuedTo = body.issuedTo ? await resolveHolder(body.issuedTo) : null;
        if (issuedTo === 'bad') return error('Unknown holder', 400);
        return guarded(async () => {
          const created = await createApiClient(db, {
            name: body.name,
            scopes: body.scopes,
            validDays: body.validDays,
            issuedTo,
            createdBy: user.discord_id,
          });
          await audit('create', created.client);
          return json(created);
        });
      }
    }

    const match = /^\/admin\/api-clients\/([^/]+)(\/renew)?$/.exec(path);
    const id = match?.[1];
    if (method === 'DELETE' && id && !match[2]) {
      const revoked = await revokeApiClient(db, id);
      if (revoked) await audit('revoke', { id });
      return revoked ? json({ ok: true }) : error('Not found', 404);
    }
    if (method === 'PATCH' && id && !match[2]) {
      const body = await request.json().catch(() => ({}));
      // Only keys present in the body change; updateApiClient treats absent and null differently.
      const input = {};
      for (const key of ['name', 'scopes']) if (key in body) input[key] = body[key];
      if ('issuedTo' in body) {
        input.issuedTo = await resolveHolder(body.issuedTo);
        if (input.issuedTo === 'bad') return error('Unknown holder', 400);
      }
      return guarded(async () => {
        const client = await updateApiClient(db, id, input);
        if (!client) return error('Not found', 404);
        await audit('update', client);
        return json({ client });
      });
    }
    if (method === 'POST' && id && match[2]) {
      const body = await request.json().catch(() => ({}));
      return guarded(async () => {
        const renewed = await renewApiClient(db, id, {
          validDays: body.validDays,
          createdBy: user.discord_id,
        });
        if (!renewed) return error('Not found', 404);
        await audit('renew', renewed.client, { replaces: renewed.replaces });
        return json(renewed);
      });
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
