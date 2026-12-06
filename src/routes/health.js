/**
 * Health probes for uptime checks and the staff Health board (admin.js calls /health in-process).
 * - GET /, GET /health, GET /health/ironforged-bot: public
 */

import { json } from '../utils/response.js';
import { APP_NAME, APP_VERSION } from '../version.js';
import { siteHosts } from '../lib/siteDomain.js';
import { ironforgedHealth, resolveIronforgedConfig } from '../lib/ironforgedApi.js';

/** Short isolate cache — IF API rate-limits aggressively under health-board refresh. */
const IF_PROBE_TTL_MS = 30_000;
let ifProbeCache = { at: 0, value: null };

/**
 * Probe configured Iron Forged API /health (mithril or runite).
 * @param {object} env
 * @returns {Promise<{
 *   status: string,
 *   version: string|null,
 *   db: string|null,
 *   environment: string|null,
 *   httpStatus: number|null,
 *   label: string,
 *   baseUrl: string,
 *   error?: string,
 * }>}
 */
async function probeIronforgedBot(env) {
  const now = Date.now();
  if (ifProbeCache.value && now - ifProbeCache.at < IF_PROBE_TTL_MS) {
    return ifProbeCache.value;
  }

  const cfg = resolveIronforgedConfig(env);
  const res = await ironforgedHealth(env);
  const nested = res.data && typeof res.data === 'object' ? res.data : null;
  const rawStatus = String(nested?.status ?? '').toLowerCase();
  const version = nested?.version != null ? String(nested.version) : null;
  const dbRaw = nested?.db != null ? String(nested.db) : null;
  const environment = nested?.environment != null ? String(nested.environment) : null;

  let result;
  if (res.status === 429) {
    if (ifProbeCache.value && ifProbeCache.value.status === 'ok') {
      result = { ...ifProbeCache.value, error: 'rate_limited_stale' };
    } else {
      result = {
        status: 'degraded',
        version,
        db: dbRaw,
        environment,
        httpStatus: res.status,
        label: cfg.label,
        baseUrl: cfg.baseUrl,
        error: 'rate_limited',
      };
    }
  } else if (!res.ok) {
    result = {
      status: 'down',
      version: null,
      db: null,
      environment: null,
      httpStatus: res.status || null,
      label: cfg.label,
      baseUrl: cfg.baseUrl,
      error: res.errorMessage || 'unreachable',
    };
  } else {
    const ok = ['ok', 'healthy', 'up', 'pass'].includes(rawStatus) || (!rawStatus && res.ok);
    result = {
      status: ok ? 'ok' : 'degraded',
      version,
      db: dbRaw,
      environment,
      httpStatus: res.status,
      label: cfg.label,
      baseUrl: cfg.baseUrl,
    };
  }

  ifProbeCache = { at: now, value: result };
  return result;
}

/**
 * Health routes. Returns null when no route here matches.
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @returns {Promise<Response|null>}
 */
export async function handleHealthRoutes(request, env, url) {
  const { method } = request;

  // GET /health/ironforged-bot — CORS-friendly proxy of IF /health for the staff console.
  if (method === 'GET' && url.pathname === '/health/ironforged-bot') {
    const bot = await probeIronforgedBot(env);
    const status =
      bot.status === 'ok' ? 'healthy' : bot.status === 'degraded' ? 'degraded' : 'down';
    const checks = {};
    if (bot.db != null) {
      checks.db = ['ok', 'healthy'].includes(String(bot.db).toLowerCase())
        ? 'healthy'
        : 'unhealthy';
    }
    return json({
      status,
      service: 'ironforged-bot',
      version: bot.version,
      checks,
      environment: bot.environment,
      api_label: bot.label,
      api_base: bot.baseUrl,
      upstream_http: bot.httpStatus,
      ...(bot.error ? { error: bot.error } : {}),
      timestamp: new Date().toISOString(),
    });
  }

  // GET /health - this Worker's version and D1 checks
  if (method === 'GET' && url.pathname === '/health') {
    const checks = {};

    if (env.AUTH_DB) {
      try {
        await env.AUTH_DB.prepare('SELECT 1').first();
        checks.auth_db = 'healthy';
      } catch {
        checks.auth_db = 'unhealthy';
      }
    }

    if (env.EVENT_TRACK_DB) {
      try {
        await env.EVENT_TRACK_DB.prepare('SELECT 1').first();
        checks.event_db = 'healthy';
      } catch {
        checks.event_db = 'unhealthy';
      }
    }

    /** D1 Iron Forged mirror freshness (read SoT for clan points). */
    let ironforgedMirror = null;
    if (env.EVENT_TRACK_DB) {
      try {
        const row = await env.EVENT_TRACK_DB.prepare(
          `SELECT
             COUNT(*) AS score_count,
             MIN(synced_at) AS oldest_synced_at,
             MAX(synced_at) AS newest_synced_at
           FROM ironforged_scores`,
        ).first();
        const newest = row?.newest_synced_at ? Date.parse(String(row.newest_synced_at)) : NaN;
        const ageMs = Number.isFinite(newest) ? Date.now() - newest : null;
        ironforgedMirror = {
          status:
            Number(row?.score_count || 0) > 0 && ageMs != null && ageMs < 2 * 60 * 60 * 1000
              ? 'ok'
              : Number(row?.score_count || 0) > 0
                ? 'degraded'
                : 'empty',
          score_count: Number(row?.score_count || 0),
          oldest_synced_at: row?.oldest_synced_at || null,
          newest_synced_at: row?.newest_synced_at || null,
          newest_age_ms: ageMs,
        };
      } catch (err) {
        ironforgedMirror = {
          status: 'down',
          error: err?.message || 'mirror_query_failed',
        };
      }
    }

    const bot = await probeIronforgedBot(env);
    const upstreams = {
      ironforged_bot: {
        status: bot.status,
        version: bot.version,
        label: bot.label,
        ...(bot.error ? { error: bot.error } : {}),
      },
      ...(ironforgedMirror ? { ironforged_mirror: ironforgedMirror } : {}),
    };

    const oauth = {
      discord: !!(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET && siteHosts(env).site),
    };

    const allHealthy = Object.values(checks).every((v) => v === 'healthy');

    return json({
      status: allHealthy ? 'healthy' : 'degraded',
      service: APP_NAME,
      version: APP_VERSION,
      checks,
      upstreams,
      oauth,
      timestamp: new Date().toISOString(),
    });
  }

  // GET / - API info
  if (method === 'GET' && url.pathname === '/') {
    return json({
      name: 'Iron Forged Services',
      version: APP_VERSION,
      description: 'Iron Forged clan API: auth, clan data, events and plugin endpoints',
      endpoints: {
        health: 'GET /health',
        ironforged_bot_health: 'GET /health/ironforged-bot',
        auth: '/auth/*',
        auth_providers: 'GET /auth/providers',
        clan: '/clan/*',
        osrs: '/osrs/*',
        attendance: '/attendance/*',
      },
    });
  }

  return null;
}
