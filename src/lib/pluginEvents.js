/**
 * Clan event feed for the RuneLite plugin (GET /plugins/events in routes/publicApi.js), read from
 * sesh-calendar-worker's public /events JSON (hosts already resolved to RSN) and cached.
 */

import { cachedJsonResponse } from './d1JsonCache.js';

const MEMORY_TTL_MS = 2 * 60 * 1000;
const D1_TTL_MS = 10 * 60 * 1000;
const STALE_OK_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;
const CACHE_KEY = 'public_api::plugin_events';

const memoryCache = new Map();

/**
 * @param {unknown} value
 * @returns {string}
 */
function toIso(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return new Date(ms).toISOString();
}

/**
 * Maps one sesh (or already-normalized) event to the public plugin schema.
 * Drops Discord author IDs — plugins only need the display host.
 *
 * @param {unknown} raw
 * @returns {{
 *   name: string,
 *   description: string,
 *   startAt: string,
 *   endAt: string,
 *   host: string,
 *   location: string,
 *   url: string,
 * }|null}
 */
export function normalizePluginEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (raw);
  const name = String(row.name || row.title || '').trim();
  if (!name) return null;
  return {
    name,
    description: String(row.description || '').trim(),
    startAt: toIso(row.startAt || row.startTime),
    endAt: toIso(row.endAt || row.endTime),
    host: String(row.host || row.postedBy || '').trim(),
    location: String(row.location || '').trim(),
    url: String(row.url || row.link || '').trim(),
  };
}

/**
 * @param {unknown} payload
 * @returns {{
 *   ok: true,
 *   source: string,
 *   updatedAt: string,
 *   count: number,
 *   events: ReturnType<typeof normalizePluginEvent>[],
 * }}
 */
export function normalizePluginEventsPayload(payload) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const list = Array.isArray(body.events) ? body.events : Array.isArray(payload) ? payload : [];
  const events = list
    .map(normalizePluginEvent)
    .filter(Boolean)
    .sort((a, b) => String(a.startAt).localeCompare(String(b.startAt)));
  const updatedAt = toIso(body.timestamp || body.updatedAt) || new Date().toISOString();
  return {
    ok: true,
    source: 'ironforged-events',
    updatedAt,
    count: events.length,
    events,
  };
}

/**
 * @param {object} env
 * @param {object} [opts]
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<{ data: ReturnType<typeof normalizePluginEventsPayload>, source: string }>}
 */
export async function getPluginEventsFeed(env, { fetchImpl = fetch } = {}) {
  const workerBase = String(env?.SESH_WORKER_URL || '').replace(/\/+$/, '');
  if (!workerBase) {
    throw new Error('SESH_WORKER_URL is not configured');
  }

  return cachedJsonResponse({
    memory: memoryCache,
    memoryTtlMs: MEMORY_TTL_MS,
    db: env.EVENT_TRACK_DB,
    key: CACHE_KEY,
    d1TtlMs: D1_TTL_MS,
    staleOkMs: STALE_OK_MS,
    produce: async () => {
      const res = await fetchImpl(`${workerBase}/events`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const text = await res.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`sesh events returned non-JSON (${res.status})`);
      }
      if (!res.ok) {
        throw new Error(`sesh events HTTP ${res.status}`);
      }
      return normalizePluginEventsPayload(parsed);
    },
  });
}
