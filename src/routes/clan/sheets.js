/**
 * Google Sheets CSV access for the seasonal event: edge and stale-while-revalidate cache, the D1
 * mirror and its cron (runSheetMirrorCron, from src/index.js), and CSV/cell parsing. No routes here.
 */

import { ensureClanTables } from './shared.js';

// Google Sheets (gviz CSV) reads are the main latency source for the seasonal endpoints, which
// re-fetch several tabs per request and get polled every 15s by the client. The sheet is manually
// maintained, so caching each CSV subrequest at Cloudflare's edge for a short window is safe and
// cuts most of the per-request round-trips (shared across all viewers). Edits surface within ~TTL.
const SHEET_CSV_CACHE_TTL_SECONDS = 25;
/** fetch() init that caches every sheet CSV subrequest at Cloudflare's edge for the TTL above. */
const SHEET_CSV_FETCH_INIT = {
  cf: { cacheEverything: true, cacheTtl: SHEET_CSV_CACHE_TTL_SECONDS },
};

// Stale-while-revalidate layer on top of the edge cache. The edge cache (above) dedupes CSV reads
// across requests within a colo, but once its TTL lapses the next request pays the full Google
// Sheets round-trip before it can respond. This in-isolate cache instead serves the last-known copy
// instantly and refreshes in the background (kept alive via ctx.waitUntil), so viewers effectively
// never block on Sheets once a tab has been read once in this isolate. Load is thereby distributed
// off the hot request path and onto background revalidations shared by everyone hitting the isolate.
/** Window during which a cached CSV is served without any refresh. */
const SHEET_SWR_FRESH_MS = SHEET_CSV_CACHE_TTL_SECONDS * 1000;
/** Upper bound past which a cached CSV is too stale to serve; forces a blocking refetch. */
const SHEET_SWR_MAX_STALE_MS = 5 * 60 * 1000;
/** url -> { text: string, ts: number, inflight: Promise<string>|null } */
const sheetCsvCache = new Map();
/**
 * Throttle for the `last_requested_at` mirror write: url -> epoch ms of the last stamp. Reads only
 * need to keep a tab "recently requested" for the cron's idle-prune window, so stamping once every
 * few minutes is plenty — this avoids a D1 write on every single read (which serializes and would
 * bottleneck the DB under load).
 */
const sheetRequestStampAt = new Map();
/** Minimum spacing between `last_requested_at` writes for a given URL. */
const SHEET_MIRROR_STAMP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * The current request's execution context, stashed so background sheet revalidations can be kept
 * alive with ctx.waitUntil. Any in-flight request's ctx works; it is refreshed at the top of every
 * clan route dispatch. Null for callers that run outside a request (defensive).
 * @type {{ waitUntil?: (p: Promise<unknown>) => void } | null}
 */
let currentExecutionCtx = null;
/**
 * The current request's env, stashed so the sheet reader can reach the D1 mirror without threading
 * env through every fetchSheet* helper. Refreshed at the top of every clan route dispatch and by the
 * scheduled cron. Null for callers that run outside a request (defensive).
 * @type {object | null}
 */
let currentEnv = null;

/** How long a recently-requested sheet URL stays eligible for cron refresh (idle prune window). */
const SHEET_MIRROR_ACTIVE_WINDOW_MS = 6 * 60 * 60 * 1000;
/** Max concurrent Google fetches during a cron refresh pass. */
const SHEET_MIRROR_REFRESH_CONCURRENCY = 6;

/**
 * Records the execution context and env for the in-flight request so {@link scheduleBackground} can
 * extend the isolate lifetime and {@link fetchSheetCsvText} can reach the D1 mirror.
 * @param {{ waitUntil?: (p: Promise<unknown>) => void }} [ctx] Worker execution context.
 * @param {object} [env] Worker environment (DB bindings, secrets).
 */
export function setSheetFetchContext(ctx, env) {
  currentExecutionCtx = ctx || null;
  if (env) currentEnv = env;
}

/**
 * Attaches a background promise to the current execution context (best-effort) so the runtime keeps
 * the isolate alive until it settles. Never throws — if no live ctx is available the promise still
 * runs opportunistically while the isolate is warm.
 * @param {Promise<unknown>} promise Work to keep alive.
 */
export function scheduleBackground(promise) {
  const settled = Promise.resolve(promise).catch(() => {});
  try {
    currentExecutionCtx?.waitUntil?.(settled);
  } catch {
    /* ctx already finished; let the fetch run opportunistically */
  }
}

/**
 * Pulls a single gviz CSV URL from Google and upserts it into the {@link sheet_cache} D1 mirror and
 * the in-isolate memory cache. Shared by the cold-read path and the cron refresher; deduped against
 * concurrent callers via the memory entry's `inflight` promise. On failure the previous cached copy
 * (memory and D1) is left untouched.
 *
 * @param {string} url Fully-formed gviz CSV URL.
 * @param {D1Database|null} db EVENT_TRACK_DB binding, or null to skip the durable mirror write.
 * @param {boolean} [register] When true, (re)stamp last_requested_at so the cron keeps refreshing it.
 * @returns {Promise<string>} The freshly fetched CSV text.
 */
function refreshSheetUrlFromGoogle(url, db, register = false) {
  const existing = sheetCsvCache.get(url);
  if (existing?.inflight) return existing.inflight;

  const inflight = (async () => {
    try {
      const res = await fetch(url, SHEET_CSV_FETCH_INIT);
      if (!res.ok) throw new Error(`sheet CSV fetch failed (${res.status})`);
      const text = await res.text();
      const now = Date.now();
      sheetCsvCache.set(url, { text, ts: now, inflight: null });
      if (db) {
        await db
          .prepare(
            `INSERT INTO sheet_cache (cache_key, csv, fetched_at, last_requested_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(cache_key) DO UPDATE SET csv = excluded.csv, fetched_at = excluded.fetched_at${
               register ? ', last_requested_at = excluded.last_requested_at' : ''
             }`,
          )
          .bind(url, text, now, now)
          .run()
          .catch(() => {});
      }
      return text;
    } catch (err) {
      const cur = sheetCsvCache.get(url);
      if (cur) cur.inflight = null;
      throw err;
    }
  })();

  if (existing) existing.inflight = inflight;
  else sheetCsvCache.set(url, { text: '', ts: 0, inflight });
  return inflight;
}

/**
 * Reads a Google Sheets gviz CSV URL with a layered cache so the request path effectively never
 * blocks on Google:
 *   1. In-isolate memory (fresh within {@link SHEET_SWR_FRESH_MS}).
 *   2. The durable D1 {@link sheet_cache} mirror, kept warm by {@link runSheetMirrorCron}. Serving
 *      from here also stamps last_requested_at (background) so the cron keeps this tab refreshed.
 *   3. Only for a never-before-seen (unmirrored) URL — or when the mirror is older than
 *      {@link SHEET_SWR_MAX_STALE_MS} (cron not running) — a blocking Google fetch that write-throughs
 *      into the mirror. On network failure it falls back to any stale copy it still holds.
 *
 * @param {string} url Fully-formed gviz CSV URL.
 * @returns {Promise<string>} The CSV text.
 * @throws When the URL is unmirrored and the network fetch fails.
 */
export async function fetchSheetCsvText(url) {
  const now = Date.now();
  const mem = sheetCsvCache.get(url);
  if (mem?.text && now - mem.ts < SHEET_SWR_FRESH_MS) return mem.text;

  const db = currentEnv?.EVENT_TRACK_DB || null;

  if (db) {
    const row = await db
      .prepare('SELECT csv, fetched_at FROM sheet_cache WHERE cache_key = ?')
      .bind(url)
      .first()
      .catch(() => null);
    if (row?.csv != null) {
      const fetchedAt = Number(row.fetched_at) || now;
      // Cache the mirror hit in isolate memory for the fresh window (ts = now, not fetchedAt) so
      // subsequent reads are served from RAM and don't re-query D1 every time.
      sheetCsvCache.set(url, { text: row.csv, ts: now, inflight: null });
      // Mark active so the cron keeps this tab warm — but at most once per interval per URL to avoid
      // a D1 write on every read (best-effort, off the hot path).
      const lastStamp = sheetRequestStampAt.get(url) || 0;
      if (now - lastStamp > SHEET_MIRROR_STAMP_INTERVAL_MS) {
        sheetRequestStampAt.set(url, now);
        scheduleBackground(
          db
            .prepare('UPDATE sheet_cache SET last_requested_at = ? WHERE cache_key = ?')
            .bind(now, url)
            .run()
            .catch(() => {}),
        );
      }
      // Safety net: if the mirror is very stale (cron down), kick a background Google refresh.
      if (now - fetchedAt > SHEET_SWR_MAX_STALE_MS) {
        scheduleBackground(refreshSheetUrlFromGoogle(url, db, true));
      }
      return row.csv;
    }
  }

  // Cold / unmirrored: fetch from Google (blocking) and write-through + register for the cron.
  try {
    const text = await refreshSheetUrlFromGoogle(url, db, true);
    if (db) sheetRequestStampAt.set(url, now);
    return text;
  } catch (err) {
    if (mem?.text) return mem.text;
    throw err;
  }
}

/**
 * Scheduled (cron) refresher: pulls every recently-requested sheet URL from Google into the D1
 * mirror so request reads stay warm and off Google's back. Tabs not requested within
 * {@link SHEET_MIRROR_ACTIVE_WINDOW_MS} are pruned. Failures for individual URLs are swallowed so a
 * single bad tab never aborts the pass (the previous mirrored copy is retained).
 *
 * @param {object} env Worker environment (must provide EVENT_TRACK_DB).
 * @returns {Promise<{ refreshed: number, pruned: number }>} Pass summary.
 */
export async function runSheetMirrorCron(env) {
  const db = env?.EVENT_TRACK_DB;
  if (!db) return { refreshed: 0, pruned: 0 };
  currentEnv = env;
  await ensureClanTables(db);

  const now = Date.now();
  const cutoff = now - SHEET_MIRROR_ACTIVE_WINDOW_MS;

  // Prune idle tabs so the mirror doesn't accumulate one-off reads forever.
  const pruned = await db
    .prepare('DELETE FROM sheet_cache WHERE last_requested_at < ?')
    .bind(cutoff)
    .run()
    .then((r) => r?.meta?.changes || 0)
    .catch(() => 0);

  const rows = await db
    .prepare('SELECT cache_key FROM sheet_cache WHERE last_requested_at >= ?')
    .bind(cutoff)
    .all()
    .catch(() => null);
  const urls = (rows?.results || []).map((r) => String(r.cache_key)).filter(Boolean);

  let refreshed = 0;
  for (let i = 0; i < urls.length; i += SHEET_MIRROR_REFRESH_CONCURRENCY) {
    const batch = urls.slice(i, i + SHEET_MIRROR_REFRESH_CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map((url) => refreshSheetUrlFromGoogle(url, db, false)),
    );
    refreshed += results.filter((r) => r.status === 'fulfilled').length;
  }

  return { refreshed, pruned };
}

/**
 * Minimal RFC-4180-style CSV parser for Google Sheets gviz output. Handles quoted fields,
 * escaped double-quotes, and CRLF/LF line endings; trims each field and drops fully-blank rows.
 *
 * @param {string} csvText Raw CSV text.
 * @returns {string[][]} Array of rows, each an array of trimmed cell strings.
 */
export function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < csvText.length; i++) {
    const c = csvText[i];
    if (c === '"') {
      if (inQuotes && csvText[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (!inQuotes && c === ',') {
      row.push(field.trim());
      field = '';
      continue;
    }
    if (!inQuotes && (c === '\n' || c === '\r')) {
      if (c === '\r' && csvText[i + 1] === '\n') i++;
      row.push(field.trim());
      field = '';
      if (row.some((x) => String(x || '').trim() !== '')) rows.push(row);
      row = [];
      continue;
    }
    field += c;
  }
  row.push(field.trim());
  if (row.some((x) => String(x || '').trim() !== '')) rows.push(row);
  return rows;
}

/**
 * Coerces a loose truthy string ('1'/'true'/'yes'/'y') to a boolean.
 *
 * @param {unknown} v Raw value.
 * @returns {boolean} True when the value reads as affirmative.
 */
export function normalizeBool(v) {
  const s = String(v ?? '')
    .trim()
    .toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'y';
}

/**
 * Normalizes a sheet header cell into a snake_case key (lowercased, whitespace to underscores).
 *
 * @param {unknown} value Raw header cell.
 * @returns {string} Normalized header key.
 */
export function normalizeHeaderName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

/**
 * Parses a loosely-formatted date string to an ISO timestamp. Tries native Date parsing first,
 * then a MM/DD/YY(YY) fallback (2-digit years pivot at 70: <70 -> 2000s, >=70 -> 1900s).
 *
 * @param {unknown} value Raw date string from the sheet.
 * @returns {string|null} ISO timestamp, or null when unparseable.
 */
export function parseLooseDateToIso(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const direct = new Date(raw);
  if (!Number.isNaN(direct.getTime())) return direct.toISOString();

  const m = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (!m) return null;
  const mm = Number(m[1]);
  const dd = Number(m[2]);
  let yy = Number(m[3]);
  if (!Number.isFinite(mm) || !Number.isFinite(dd) || !Number.isFinite(yy)) return null;
  if (yy < 100) yy += yy >= 70 ? 1900 : 2000;
  const dt = new Date(Date.UTC(yy, mm - 1, dd, 0, 0, 0));
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

/**
 * Interprets a sheet cell as a tri-state boolean, distinguishing "unset" (null) from explicit
 * true/false so callers can preserve existing values when a cell is blank.
 *
 * @param {unknown} value Raw cell value.
 * @returns {boolean|null} true/false for recognized tokens, or null when blank/unrecognized.
 */
export function toSheetBoolean(value) {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase();
  if (!raw) return null;
  if (['1', 'true', 'yes', 'y', 'on', 'enabled'].includes(raw)) return true;
  if (['0', 'false', 'no', 'n', 'off', 'disabled'].includes(raw)) return false;
  return null;
}

/**
 * Parses a sheet cell holding a JSON array, returning null on empty/invalid/non-array input.
 *
 * @param {unknown} value Raw cell value.
 * @returns {any[]|null} Parsed array, or null.
 */
export function parseSheetJsonArray(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Returns the first property value from `obj` (over the given keys) that is non-null and non-blank.
 *
 * @param {Record<string, any>} obj Source object.
 * @param {string[]} keys Keys to probe in priority order.
 * @returns {any|null} First usable value, or null.
 */
export function pickFirstNonEmpty(obj, keys) {
  for (const key of keys || []) {
    const v = obj?.[key];
    if (v != null && String(v).trim() !== '') return v;
  }
  return null;
}

/**
 * Coerces a loosely-formatted numeric string to a number, stripping thousands separators and, as a
 * last resort, extracting the first numeric substring.
 *
 * @param {unknown} value Raw value.
 * @returns {number|null} Parsed number, or null when nothing numeric is found.
 */
export function parseNumberish(value) {
  if (value == null) return null;
  const normalized = String(value).trim();
  if (!normalized) return null;
  const direct = normalized.replace(/,/g, '');
  let n = Number(direct);
  if (!Number.isFinite(n)) {
    const match = direct.match(/-?\d+(\.\d+)?/);
    if (match) n = Number(match[0]);
  }
  return Number.isFinite(n) ? n : null;
}
