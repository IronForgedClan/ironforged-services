/**
 * The only way this Worker talks to Wise Old Man. Called by the XP race, Forge Heat, attendance
 * name sync, profiles, seasonal analytics and routes/osrs.js.
 *
 * WOM admins have contacted the clan about our request volume, so every call goes
 * through here and gets the same protection:
 *   - responses are cached by path in the isolate and in D1 (`ttlMs`), so repeat
 *     reads across visitors, routes and cold starts never reach WOM;
 *   - identical requests already in flight share one fetch;
 *   - a 429 opens a breaker for every caller until Retry-After (at least 60 s),
 *     serving the last cached copy meanwhile instead of retrying;
 *   - 429 is never retried; only network errors and 5xx get the optional retry.
 *
 * `scripts/check-wom-calls.mjs` fails CI if a WOM URL appears anywhere else, and
 * `.claude/rules/external-apis.md` in the workspace says why. Adding a caller means
 * estimating its requests per day first.
 */

import { siteHosts } from './siteDomain.js';
import { getCachedJson, setCachedJson } from './d1JsonCache.js';

const WOM_API = 'https://api.wiseoldman.net/v2';
/** Iron Forged group on WOM. */
export const WOM_GROUP_ID = 4446;

/** How long a served-stale copy may be when WOM is failing or the breaker is open. */
const STALE_OK_MS = 6 * 60 * 60 * 1000;
/** Minimum breaker window after a 429. */
const MIN_BACKOFF_MS = 60 * 1000;

/** @type {Map<string, { at: number, value: { ok: boolean, status: number, data: any } }>} */
const memory = new Map();
/** @type {Map<string, Promise<{ ok: boolean, status: number, data: any, source: string }>>} */
const inflight = new Map();
let breakerUntil = 0;

/** Counters for this isolate; exposed for tests and logs. */
export const womStats = { network: 0, cached: 0, blocked: 0 };

/**
 * @param {Record<string, unknown>} env
 * @param {string} agent
 * @returns {Record<string, string>}
 */
function womHeaders(env, agent) {
  /** @type {Record<string, string>} */
  const headers = { 'User-Agent': `IronForged-${agent}/1.0 (${siteHosts(env).site})` };
  if (env?.WOM_API_KEY) headers['x-api-key'] = String(env.WOM_API_KEY);
  return headers;
}

/** @param {string} path */
const cacheKey = (path) => `wom::${path}`;

/**
 * @param {Response} res
 * @returns {number}
 */
function retryAfterMs(res) {
  const seconds = Number(res.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

/**
 * GET a WOM path (for example `/groups/4446/hiscores?metric=overall`).
 * Never throws.
 *
 * @param {Record<string, unknown>} env Worker env (WOM_API_KEY, EVENT_TRACK_DB for the D1 cache).
 * @param {string} path Path under /v2, starting with `/`.
 * @param {{
 *   agent: string,
 *   ttlMs?: number,
 *   timeoutMs?: number,
 *   retries?: number,
 * }} opts `agent` names the feature in the User-Agent. `ttlMs` 0 disables caching.
 *   404s are cached too, so an untracked player is not asked for again within the ttl.
 * @returns {Promise<{ ok: boolean, status: number, data: any, source: 'memory'|'d1'|'network'|'stale'|'blocked'|'error' }>}
 */
export async function womGet(env, path, opts) {
  const ttlMs = Math.max(0, Number(opts.ttlMs) || 0);
  const key = cacheKey(path);
  const db = /** @type {D1Database|undefined} */ (env?.EVENT_TRACK_DB);

  if (ttlMs > 0) {
    const hit = memory.get(key);
    if (hit && Date.now() - hit.at < ttlMs) {
      womStats.cached += 1;
      return { ...hit.value, source: 'memory' };
    }
  }

  const pending = inflight.get(key);
  if (pending) return pending;

  const run = (async () => {
    if (ttlMs > 0) {
      const d1Hit = await getCachedJson(db, key, ttlMs);
      if (d1Hit?.data) {
        memory.set(key, { at: Date.now() - d1Hit.ageMs, value: d1Hit.data });
        womStats.cached += 1;
        return { ...d1Hit.data, source: /** @type {const} */ ('d1') };
      }
    }

    if (Date.now() < breakerUntil) {
      womStats.blocked += 1;
      return (await stale(db, key)) ?? { ok: false, status: 429, data: null, source: 'blocked' };
    }

    const result = await fetchFromWom(env, path, opts);
    if (result.source === 'network' && ttlMs > 0 && (result.ok || result.status === 404)) {
      const value = { ok: result.ok, status: result.status, data: result.data };
      memory.set(key, { at: Date.now(), value });
      await setCachedJson(db, key, value);
    }
    if (!result.ok && result.status !== 404) {
      return (await stale(db, key)) ?? result;
    }
    return result;
  })();

  inflight.set(key, run);
  try {
    return await run;
  } finally {
    inflight.delete(key);
  }
}

/**
 * @param {D1Database|undefined} db
 * @param {string} key
 */
async function stale(db, key) {
  const old = memory.get(key);
  if (old && Date.now() - old.at < STALE_OK_MS && old.value.ok)
    return { ...old.value, source: /** @type {const} */ ('stale') };
  const d1Old = await getCachedJson(db, key, STALE_OK_MS);
  if (d1Old?.data?.ok) return { ...d1Old.data, source: /** @type {const} */ ('stale') };
  return null;
}

/**
 * @param {Record<string, unknown>} env
 * @param {string} path
 * @param {{ agent: string, timeoutMs?: number, retries?: number }} opts
 * @returns {Promise<{ ok: boolean, status: number, data: any, source: 'network'|'blocked'|'error' }>}
 */
async function fetchFromWom(env, path, opts) {
  const headers = womHeaders(env, opts.agent);
  const timeoutMs = opts.timeoutMs ?? 8000;
  const retries = Math.max(0, opts.retries ?? 0);
  let status = 0;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      womStats.network += 1;
      const res = await fetch(`${WOM_API}${path}`, { headers, signal: controller.signal });
      status = res.status;
      if (res.ok) {
        const data = await res.json().catch(() => null);
        return { ok: true, status, data, source: 'network' };
      }
      if (res.status === 429) {
        breakerUntil = Date.now() + Math.max(MIN_BACKOFF_MS, retryAfterMs(res));
        console.warn(
          `wom: 429 on ${path}; pausing WOM calls until ${new Date(breakerUntil).toISOString()}`,
        );
        return { ok: false, status, data: null, source: 'network' };
      }
      if (res.status < 500) return { ok: false, status, data: null, source: 'network' };
    } catch {
      // Network error or timeout; retry if allowed.
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, status, data: null, source: 'error' };
}

/** Test hook: forget caches, in-flight calls, the breaker and counters. */
export function resetWomForTests() {
  memory.clear();
  inflight.clear();
  breakerUntil = 0;
  womStats.network = 0;
  womStats.cached = 0;
  womStats.blocked = 0;
}
