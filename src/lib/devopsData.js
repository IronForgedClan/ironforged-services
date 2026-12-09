/**
 * The staff metrics and health board loads, with their caches, shared by the staff routes
 * (routes/admin.js) and the bot API (routes/v1/metrics.js) so both hit the same cache keys and a
 * hit makes no Cloudflare API calls.
 */

import { cachedJsonResponse } from './d1JsonCache.js';
import { loadSiteMetrics, activityLast24h } from './siteMetrics.js';
import { buildHealthBoard } from './healthBoard.js';
import { metricsConfigError } from './adminOps.js';
import { handleHealthRoutes } from '../routes/health.js';

const SITE_METRICS_TTL_MS = 10 * 60 * 1000;
/** @type {Map<string, { at: number, value: any }>} */
const siteMetricsCache = new Map();

/** Health board caches (per isolate): probes 60 s, outbound counts 5 min. */
const HEALTH_BOARD_TTL_MS = 60_000;
const OUTBOUND_TTL_MS = 5 * 60_000;
let healthBoardCache = { at: 0, value: null };
let outboundCache = { at: 0, value: null };

/**
 * Site metrics for a range, cached 10 min per range/target: one uncached load is 12 Cloudflare
 * API calls. Throws when the load fails; callers check metricsConfigError first.
 *
 * @param {Record<string, any>} env
 * @param {{ range: string, target: 'prod' | 'staging' }} opts
 * @returns {Promise<{ data: any, source: string }>}
 */
export function getSiteMetrics(env, { range, target }) {
  return cachedJsonResponse({
    memory: siteMetricsCache,
    memoryTtlMs: SITE_METRICS_TTL_MS,
    db: env.EVENT_TRACK_DB,
    key: `site_metrics::${target}::${range}`,
    d1TtlMs: SITE_METRICS_TTL_MS,
    staleOkMs: 0,
    produce: () => loadSiteMetrics(env, { range, target }),
  });
}

/**
 * The health board: probes cached 60 s per isolate and the outbound counts 5 min (one Cloudflare
 * API call), so an open page refreshing every minute costs at most ~290 Cloudflare calls a day.
 *
 * @param {Record<string, any>} env
 * @param {string} origin this request's origin, for the self health probe
 * @returns {Promise<{ board: any, cached: boolean }>}
 */
export async function getHealthBoard(env, origin) {
  const now = Date.now();
  if (healthBoardCache.value && now - healthBoardCache.at < HEALTH_BOARD_TTL_MS) {
    return { board: healthBoardCache.value, cached: true };
  }
  const selfUrl = new URL('/health', origin);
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
  return { board, cached: false };
}
