/**
 * Clan Routes
 * Clan member management, points, and rankings
 */

import { json, error } from '../utils/response.js';
import { getAuthUser, getUserPermissions, getUserRoles, isSuperAdmin } from '../utils/auth.js';
import { viewerHasAdmiralPlusAccess, viewerHasEventsPhotoAccess } from '../lib/staffRank.js';
import { DELVE_COLS, DELVE_LIMITS, DELVE_ROWS, isDelveEnded } from '../lib/delve.js';
import { auditUser } from '../lib/audit.js';
import { WOM_GROUP_ID, womGet } from '../lib/wom.js';
import { initClanTables } from '../db/init.js';
import {
  getPluginTeamsResponse,
  resolveRosterEventId,
  saveSeasonalTeams,
} from '../lib/seasonalTeams.js';
import {
  ensureXpRaceTables,
  getXpRaceResponse,
  normalizeXpRaceDisplayName,
  normalizeXpRaceVisibilityScope,
  readXpRaceConfig,
  runXpRaceSyncStep,
  writeXpRaceConfig,
} from '../lib/clanXpRace.js';
import {
  deleteXpRaceModel,
  getXpRaceModelObject,
  getXpRaceModelPublicFields,
  putXpRaceModel,
  readXpRaceModelMeta,
  validateXpRaceModelUpload,
  XP_RACE_MODEL_MAX_BYTES,
} from '../lib/clanXpRaceModel.js';
import { rankIconUrl } from '../lib/media.js';
import {
  catalogAllowsDrop,
  submitSeasonalDrop,
  validateScreenshot,
} from '../lib/seasonalDropSubmit.js';
import { handleDropInboxRoutes } from './dropInbox.js';
import { handleDelveRoutes } from './delve.js';
import { handleSeasonalSignupRoutes } from './seasonalSignups.js';
import { handleHomepageSlideRoutes } from './homepageSlides.js';
import { handleDropCatalogRoutes } from './dropCatalog.js';
import { resolveSubmitCatalog } from '../lib/dropCatalog.js';
import { siteHosts } from '../lib/siteDomain.js';
import { loadDropInboxConfig, saveDropInboxConfig } from '../lib/dropInboxConfig.js';

export { runClanXpRaceCron } from '../lib/clanXpRace.js';

/**
 * Schema init runs ~30 CREATE/ALTER DDL statements and MUST NOT run on every request: at scale that
 * DDL write flood saturates D1 and stalls every query (requests were observed hanging 15–54s under
 * load). Memoize it so it runs at most once per isolate; on failure the memo is cleared so the next
 * caller retries. Idempotent CREATE IF NOT EXISTS means the once-per-isolate guarantee is safe.
 * @type {Promise<void>|null}
 */
let clanTablesReady = false;

/**
 * Ensures the clan/seasonal D1 schema exists, at most once per isolate. See {@link clanTablesReady}.
 * @param {D1Database} db EVENT_TRACK_DB binding.
 * @returns {Promise<void>}
 */
/** The one path cached ahead of the schema check; see handleClanRoutes. */
const SEASONAL_VISIBILITY_PATH = '/clan/seasonal-event/visibility';

/** Cache key for {@link SEASONAL_VISIBILITY_PATH}. Same answer for everyone. */
function seasonalVisibilityCacheKey() {
  return new Request('https://seasonal-visibility.internal/v1');
}

async function ensureClanTables(db) {
  // Share a done flag, never the in-flight promise: if the request that started the DDL is cancelled
  // (client gone), its D1 calls are cancelled too and every request awaiting that promise hangs
  // forever. Concurrent cold requests each run the idempotent DDL instead.
  if (clanTablesReady) return;
  await initClanTables(db);
  clanTablesReady = true;
}

/**
 * Whether the caller may read/write seasonal integration settings (sheet, relays, visibility).
 *
 * @param {object} env
 * @param {{ discord_id?: string }} user
 * @param {string[]} permissions
 * @returns {boolean}
 */
function canManageSeasonalIntegration(env, user, permissions) {
  if (isSuperAdmin(user.discord_id, env)) return true;
  return (
    permissions.includes('manage_osrs') ||
    permissions.includes('manage_users') ||
    permissions.includes('view_admin') ||
    permissions.includes('is_seasonal_team_member')
  );
}

/** Profile enrichment from WOM is shared across viewers for this long. */
const PROFILE_WOM_TTL_MS = 15 * 60 * 1000;
/** A finished competition's leaderboard does not change. */
const PROFILE_WOM_FINISHED_TTL_MS = 24 * 60 * 60 * 1000;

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
function setSheetFetchContext(ctx, env) {
  currentExecutionCtx = ctx || null;
  if (env) currentEnv = env;
}

/**
 * Attaches a background promise to the current execution context (best-effort) so the runtime keeps
 * the isolate alive until it settles. Never throws — if no live ctx is available the promise still
 * runs opportunistically while the isolate is warm.
 * @param {Promise<unknown>} promise Work to keep alive.
 */
function scheduleBackground(promise) {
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
async function fetchSheetCsvText(url) {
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
 * Parses the event's repeat-diminishing rules JSON into an array, tolerating malformed input.
 *
 * @param {string} jsonText Raw JSON text (defaults to '[]' when falsy).
 * @returns {any[]} Parsed rules array, or [] on parse failure / non-array.
 */
function parseRepeatDiminishing(jsonText) {
  try {
    const parsed = JSON.parse(jsonText || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Normalizes an arbitrary rank label/icon value into a slug matching the rank icon filenames
 * (lowercase, spaces/underscores collapsed to dashes, non-alphanumerics stripped).
 *
 * @param {unknown} value Raw icon key, rank name, or id.
 * @returns {string} Sanitized icon key, or 'dragon' when nothing usable remains.
 */
function normalizeRankIconKey(value) {
  return (
    String(value || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/_/g, '-')
      .replace(/[^a-z0-9-]/g, '') || 'dragon'
  );
}

/**
 * Loads the current seasonal event, preferring active > ended > draft, and within a status the
 * most recently updated one. Ended events must stay selectable so post-event Results still
 * resolve the real War of the Titans row (not an older draft leftover).
 *
 * @param {D1Database} db The EVENT_TRACK_DB binding.
 * @returns {Promise<Record<string, any>|null>} The event row, or null when none exists.
 */
/** The event staff are working on: active first, then a draft being set up, then the newest ended one. */
export async function getActiveSeasonalEvent(db) {
  return db
    .prepare(
      `
    SELECT * FROM seasonal_events
    WHERE status IN ('active', 'draft', 'ended', 'complete', 'completed')
    ORDER BY CASE status
      WHEN 'active' THEN 0
      WHEN 'draft' THEN 1
      ELSE 2
    END, updated_at DESC
    LIMIT 1
  `,
    )
    .first();
}

/**
 * Normalizes seasonal visibility scope value.
 *
 * @param {unknown} value
 * @returns {'member' | 'admiral'}
 */
function normalizeSeasonalVisibilityScope(value) {
  const scope = String(value || '')
    .trim()
    .toLowerCase();
  return scope === 'admiral' ? 'admiral' : 'member';
}

/** In-isolate cache for HP-based "event ended" resolution (avoids a sheet fetch on every poll). */
const seasonalEndedByHpCache = new Map();

/**
 * Remaining titan HP from D1 and/or scoreboard damage — same polarity as `/state`
 * (own starting health minus opposing team's cumulative damage).
 *
 * @param {Record<string, unknown> | null | undefined} event
 * @param {Record<string, unknown> | null} [sheetScore]
 * @returns {{ teamAHp: number, teamBHp: number }}
 */
function remainingTitanHpFromSources(event, sheetScore = null) {
  const teamADmg = sheetScore ? Number(sheetScore.team_a_damage) : Number(event?.team_a_damage);
  const teamBDmg = sheetScore ? Number(sheetScore.team_b_damage) : Number(event?.team_b_damage);
  const safeDmgA = Number.isFinite(teamADmg) ? Math.max(0, teamADmg) : 0;
  const safeDmgB = Number.isFinite(teamBDmg) ? Math.max(0, teamBDmg) : 0;

  const sheetMaxHp =
    sheetScore && Number(sheetScore.titan_max_hp) > 0 ? Number(sheetScore.titan_max_hp) : 0;
  const dbMaxHp = Number(event?.titan_max_hp) > 0 ? Number(event.titan_max_hp) : 0;
  const fallbackMaxHp = sheetMaxHp || dbMaxHp || 1000000;
  const teamAMaxHp =
    sheetScore && Number(sheetScore.team_a_starting_health) > 0
      ? Number(sheetScore.team_a_starting_health)
      : fallbackMaxHp;
  const teamBMaxHp =
    sheetScore && Number(sheetScore.team_b_starting_health) > 0
      ? Number(sheetScore.team_b_starting_health)
      : fallbackMaxHp;

  return {
    teamAHp: Math.max(0, Math.min(teamAMaxHp, teamAMaxHp - safeDmgB)),
    teamBHp: Math.max(0, Math.min(teamBMaxHp, teamBMaxHp - safeDmgA)),
  };
}

/**
 * Whether the event is concluded because a titan has 0 remaining HP (or a winner from that kill).
 * Calendar / ends_at time is intentionally ignored.
 *
 * @param {Record<string, unknown> | null | undefined} event
 * @param {Record<string, unknown> | null} [sheetScore]
 * @returns {boolean}
 */
function isSeasonalEventEndedByHp(event, sheetScore = null) {
  const status = String(event?.status || '')
    .trim()
    .toLowerCase();
  // Persisted after the sheet kill so cold isolates don't need another Sheets round-trip.
  if (status === 'ended' || status === 'complete' || status === 'completed') return true;

  const { teamAHp, teamBHp } = remainingTitanHpFromSources(event, sheetScore);
  if (teamAHp <= 0 || teamBHp <= 0) return true;
  // Fall back to stored HP columns when damage fields are unavailable.
  if (Number(event?.team_a_hp) <= 0 || Number(event?.team_b_hp) <= 0) return true;
  if (sheetScore && (Number(sheetScore.team_a_hp) <= 0 || Number(sheetScore.team_b_hp) <= 0)) {
    return true;
  }
  const winner = String(sheetScore?.winner || event?.winner || '')
    .trim()
    .toLowerCase();
  return winner === 'team_a' || winner === 'team_b';
}

/**
 * Resolves HP-based event-ended for access gates. Uses D1 first, then the scoreboard sheet.
 * Only caches a positive "ended" result — never caches false (a failed sheet read must not
 * lock members into the admiral-only path for a minute).
 *
 * @param {Record<string, unknown> | null | undefined} event
 * @param {D1Database} [db] When provided, persists status/HP to D1 once the sheet shows a kill.
 * @returns {Promise<boolean>}
 */
export async function resolveSeasonalEventEndedByHp(event, db = null) {
  if (!event) return false;
  if (event.event_type === 'delve') return isDelveEnded(event, Date.now());
  if (isSeasonalEventEndedByHp(event, null)) return true;

  const cacheKey = String(event.id || '');
  const cached = cacheKey ? seasonalEndedByHpCache.get(cacheKey) : null;
  if (cached?.ended) return true;

  const sheetScore = await fetchSheetScoreboard(event).catch(() => null);
  const ended = isSeasonalEventEndedByHp(event, sheetScore);
  if (!ended) return false;

  if (cacheKey) {
    seasonalEndedByHpCache.set(cacheKey, { ended: true, checkedAt: Number.MAX_SAFE_INTEGER });
  }

  // D1 still had draft/near-full HP after the sheet kill — persist so later isolates don't
  // depend on Google Sheets for the access gate.
  if (db && event.id && sheetScore) {
    const { teamAHp, teamBHp } = remainingTitanHpFromSources(event, sheetScore);
    const teamADmg = Number(sheetScore.team_a_damage);
    const teamBDmg = Number(sheetScore.team_b_damage);
    try {
      await db
        .prepare(
          `UPDATE seasonal_events
           SET status = 'ended',
               team_a_hp = ?,
               team_b_hp = ?,
               team_a_damage = COALESCE(?, team_a_damage),
               team_b_damage = COALESCE(?, team_b_damage),
               updated_at = datetime('now')
           WHERE id = ? AND status != 'ended'`,
        )
        .bind(
          teamAHp,
          teamBHp,
          Number.isFinite(teamADmg) ? teamADmg : null,
          Number.isFinite(teamBDmg) ? teamBDmg : null,
          event.id,
        )
        .run();
    } catch (e) {
      console.warn('Failed to persist seasonal ended state to D1:', e);
    }
  }
  return true;
}

/**
 * Enforces server-side read access for seasonal endpoints.
 *
 * Precedence — the order of these two checks is the whole contract, do not swap them:
 *
 * 1. An explicit `admiral` visibility scope wins, ended or not. It is the staff kill switch for
 *    the seasonal page, so callers must be authenticated and hold an admiral+ staff rank (via
 *    RBAC role) or be super admin. The rank path keeps this aligned with the frontend gate so
 *    ranked Marshals/Admirals without an admin permission are not blocked. Checking `eventEnded`
 *    first (as this used to) silently made the lock a no-op the moment a titan died.
 * 2. Otherwise, once the event has ended, any signed-in user may read (Results page). This
 *    branch deliberately drops the clan_members/RBAC requirement: the site shell is already
 *    auth-gated, and an earlier membership check here 403'd general members whenever D1 HP was
 *    stale. Keep it below the admiral gate, not above it.
 *
 * Member-scoped live events stay open to anonymous readers, as before.
 *
 * @param {Request} request
 * @param {Record<string, unknown>} env
 * @param {Record<string, unknown> | null} event
 * @param {D1Database} [db]
 * @returns {Promise<{allowed: true} | {allowed: false, status: number, message: string}>}
 */
export async function requireSeasonalReadAccess(request, env, event, db) {
  const visibilityScope = normalizeSeasonalVisibilityScope(event?.seasonal_visibility_scope);
  const eventEnded = await resolveSeasonalEventEndedByHp(event, db);

  // An explicit admiral lock wins whether or not the event has ended — this is how staff take
  // the seasonal page away from general members. Must stay ABOVE the eventEnded relaxation.
  if (visibilityScope === 'admiral') {
    const user = await getAuthUser(request, env);
    if (!user) {
      return { allowed: false, status: 401, message: 'Not authenticated' };
    }
    if (!(await viewerHasAdmiralPlusAccess(user, env))) {
      // Seasonal team members may see a locked event (e.g. a delve they are staffing).
      const perms = await getUserPermissions(user.discord_id, env);
      if (!perms?.includes?.('is_seasonal_team_member')) {
        return { allowed: false, status: 403, message: 'Forbidden' };
      }
    }
    return { allowed: true };
  }

  // Post-event Results under member scope: signed-in is sufficient. No clan_members/RBAC check
  // here on purpose — it was 403'ing general members whenever D1 HP was stale.
  if (eventEnded) {
    const user = await getAuthUser(request, env);
    if (!user) {
      return { allowed: false, status: 401, message: 'Not authenticated' };
    }
  }

  return { allowed: true };
}

/**
 * Minimal RFC-4180-style CSV parser for Google Sheets gviz output. Handles quoted fields,
 * escaped double-quotes, and CRLF/LF line endings; trims each field and drops fully-blank rows.
 *
 * @param {string} csvText Raw CSV text.
 * @returns {string[][]} Array of rows, each an array of trimmed cell strings.
 */
function parseCsvRows(csvText) {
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
function normalizeBool(v) {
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
function normalizeHeaderName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

/**
 * Parses the single summary row of the scoreboard tab into the event's live HP/damage state.
 * Selects the row matching the event id (or the first row), and leaves team labels null when the
 * sheet cell is blank so callers can fall back to their configured labels.
 *
 * @param {string} csvText Raw CSV of the scoreboard tab (header + summary row).
 * @param {string} eventId Event id used to pick the matching row.
 * @returns {object|null} Parsed scoreboard state, or null when there is no data row.
 */
function parseSingleScoreboardRow(csvText, eventId) {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return null;
  const header = rows[0].map(normalizeHeaderName);
  const toObj = (row) => {
    const obj = {};
    for (let i = 0; i < header.length; i++) obj[header[i]] = row[i];
    return obj;
  };
  const candidates = rows.slice(1).map(toObj);
  const selected =
    candidates.find((r) => String(r.event_id || '').trim() === String(eventId || '').trim()) ||
    candidates[0];
  if (!selected) return null;

  const num = (v, fallback = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const slug = (v) =>
    String(v || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '_') || null;
  return {
    // Sheet-defined team identifiers (e.g. "molten"/"frost"). These drive the dynamic mapping to
    // the site's fixed team_a/team_b slots so a new season can rename teams without code changes.
    team_a_id: slug(selected.team_a_id),
    team_b_id: slug(selected.team_b_id),
    // Leave labels null when the sheet cell is blank so callers can fall back to the
    // D1/staff-configured team label. Returning 'Team A'/'Team B' here would be truthy and
    // permanently mask that fallback (this is why an unfilled team_b_label showed "Team B").
    team_a_label:
      String(selected.team_a_label || selected.team_a_name || selected.team_a || '').trim() || null,
    team_b_label:
      String(selected.team_b_label || selected.team_b_name || selected.team_b || '').trim() || null,
    // null (not a 1M default) when the scoreboard omits the column, so the runtime can fall back to
    // the D1-configured max instead of silently pinning the bar denominator to 1,000,000.
    titan_max_hp: Number(selected.titan_max_hp) > 0 ? Number(selected.titan_max_hp) : null,
    // Optional per-titan starting health. When present these let each titan have a distinct max;
    // when absent (null) the runtime falls back to titan_max_hp / the D1 value.
    team_a_starting_health:
      Number(selected.team_a_starting_health) > 0 ? Number(selected.team_a_starting_health) : null,
    team_b_starting_health:
      Number(selected.team_b_starting_health) > 0 ? Number(selected.team_b_starting_health) : null,
    team_a_hp: num(selected.team_a_hp, 1000000),
    team_b_hp: num(selected.team_b_hp, 1000000),
    team_a_damage: num(selected.team_a_damage, 0),
    team_b_damage: num(selected.team_b_damage, 0),
    winner: String(selected.winner || '').trim() || null,
    status: String(selected.status || '').trim() || null,
  };
}

/**
 * Map a sheet team identifier to the site's fixed team_a/team_b slot.
 *
 * Resolution order: the scoreboard's team_a_id/team_b_id columns first (authoritative, lets a
 * season rename teams freely), then built-in aliases for the common cases.
 *
 * @param {string} value Raw team id from a sheet row (e.g. "molten", "frost", "team_a").
 * @param {object|null} scoreboard Parsed scoreboard row carrying team_a_id/team_b_id, if available.
 * @returns {''|'team_a'|'team_b'} The resolved slot, or '' if it cannot be mapped.
 */
function mapSheetTeamId(value, scoreboard) {
  const raw = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  if (!raw) return '';
  if (scoreboard) {
    if (scoreboard.team_a_id && raw === scoreboard.team_a_id) return 'team_a';
    if (scoreboard.team_b_id && raw === scoreboard.team_b_id) return 'team_b';
  }
  if (['team_a', 'a', 'red', 'team_red', 'molten'].includes(raw)) return 'team_a';
  if (['team_b', 'b', 'blue', 'team_blue', 'frost'].includes(raw)) return 'team_b';
  return '';
}

/**
 * Read a team's drop submissions from the per-team sheet tab (submissions_team_a / submissions_team_b).
 *
 * The Google Sheet is the source of truth; this only reads. Each row is enriched with an item icon
 * resolved from the _resources tab (by item name). Rejected rows are dropped — only pending and
 * approved submissions surface to members.
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @param {'team_a'|'team_b'} teamSlot The site team slot to read.
 * @param {{byItemName: Map<string,string>}} resources Icon lookup built from the _resources tab.
 * @returns {Promise<Array<object>>} Normalized submission rows, newest-first is not guaranteed.
 */
async function readTeamSheetSubmissions(event, teamSlot, resources) {
  const tab = teamSlot === 'team_a' ? 'submissions_team_a' : 'submissions_team_b';
  const rows = await fetchSheetTabObjects(event, tab).catch(() => []);
  return (
    (rows || [])
      .map((row) => {
        const playerRsn =
          String(pickFirstNonEmpty(row, ['player_rsn', 'rsn']) || '').trim() || null;
        const itemName =
          String(pickFirstNonEmpty(row, ['item_name', 'item', 'name']) || '').trim() || null;
        const bossKey = String(row.boss_key || '').trim() || null;
        const reviewedStatus = String(
          pickFirstNonEmpty(row, ['reviewed_status', 'approval_status', 'status']) || 'pending',
        )
          .trim()
          .toLowerCase();
        const itemImageUrl = itemName ? resources.byItemName.get(normalizeRsnKey(itemName)) : null;
        // Submission time from the sheet (Apps Script writes `submitted_at`). Used by Results
        // damage-over-time charts; tolerate common aliases.
        const rawTs = pickFirstNonEmpty(row, [
          'submitted_at',
          'timestamp',
          'created_at',
          'dropped_at',
          'time',
          'datetime',
          'date_time',
        ]);
        const timestamp = parseLooseDateToIso(rawTs) || String(rawTs || '').trim() || null;
        return {
          player_rsn: playerRsn,
          team_id: teamSlot,
          boss_key: bossKey,
          item_name: itemName,
          item_image_url: String(itemImageUrl || '').trim() || null,
          reviewed_status: reviewedStatus,
          reviewed_by: String(row.reviewed_by || '').trim() || null,
          screenshot_url: String(row.screenshot_url || '').trim() || null,
          notes: String(row.notes || '').trim() || null,
          timestamp,
        };
      })
      // Surface pending + approved only; rejected drops stay hidden from members.
      .filter((row) => (row.player_rsn || row.item_name) && row.reviewed_status !== 'rejected')
  );
}

// The scoreboard tab is a single summary row (row 2) under a header. We constrain the gviz
// read to A1:Z2 on purpose: gviz infers ONE data type per column from ALL returned rows and
// blanks out cells that don't match. Numeric junk in the (unused) rows below the summary made
// gviz type text columns like team_b_id/team_b_label as numbers, silently dropping values such
// as "frost" and "Frost Forged Wardens". Reading only the header + summary row keeps every cell
// text-typed so the labels/ids parse correctly.
const SCOREBOARD_GVIZ_RANGE = 'A1:Z2';

/**
 * Fetches and parses the scoreboard tab for an event via the gviz CSV endpoint, constrained to
 * the header + summary row range ({@link SCOREBOARD_GVIZ_RANGE}).
 *
 * @param {object} event Active seasonal event row (provides sheet_id / sheet_tab_scoreboard).
 * @returns {Promise<object|null>} Parsed scoreboard state, or null when unconfigured or unreadable.
 */
async function fetchSheetScoreboard(event) {
  const sheetId = String(event?.sheet_id || '').trim();
  if (!sheetId) return null;
  const sheetTab = String(event?.sheet_tab_scoreboard || 'scoreboard').trim();
  const base = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&range=${SCOREBOARD_GVIZ_RANGE}`;
  const csvUrl = sheetTab ? `${base}&sheet=${encodeURIComponent(sheetTab)}` : base;
  let csv;
  try {
    csv = await fetchSheetCsvText(csvUrl);
  } catch {
    return null;
  }
  return parseSingleScoreboardRow(csv, event.id);
}

/**
 * Parses a loosely-formatted date string to an ISO timestamp. Tries native Date parsing first,
 * then a MM/DD/YY(YY) fallback (2-digit years pivot at 70: <70 -> 2000s, >=70 -> 1900s).
 *
 * @param {unknown} value Raw date string from the sheet.
 * @returns {string|null} ISO timestamp, or null when unparseable.
 */
function parseLooseDateToIso(value) {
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
function toSheetBoolean(value) {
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
function parseSheetJsonArray(value) {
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
 * Overlays the manually-maintained sheet event config on top of the D1 event row so the sheet is
 * the runtime source of truth. Only non-empty sheet values override; ISO date fields win over the
 * loose string variants, and repeat-diminishing rules are re-serialized to the JSON column.
 *
 * @param {object|null} event D1 event row.
 * @param {object|null} sheetConfig Parsed sheet event config (null returns a shallow event copy).
 * @returns {object|null} Merged event object, or null when no event was supplied.
 */
function mergeEventWithSheetRuntime(event, sheetConfig) {
  if (!event) return null;
  if (!sheetConfig) return { ...event };
  const merged = { ...event };
  const applyString = (key, value) => {
    const v = String(value || '').trim();
    if (v) merged[key] = v;
  };
  const applyNumber = (key, value) => {
    // Only override when the sheet actually provides a value. Without the null/'' guard,
    // Number(null) === 0 would clobber the D1 value with 0 for any config key the sheet omits
    // (e.g. titan_max_hp, which no longer lives in the sheet).
    if (value == null || value === '') return;
    const n = Number(value);
    if (Number.isFinite(n)) merged[key] = n;
  };
  const applyBoolAsInt = (key, value) => {
    const b = toSheetBoolean(value);
    if (b == null) return;
    merged[key] = b ? 1 : 0;
  };

  applyString('id', sheetConfig.event_id);
  applyString('name', sheetConfig.event_name);
  applyString('status', sheetConfig.status);
  applyString('plugin_keyword', sheetConfig.plugin_keyword);

  // Sheet event_start is often date-only (`7-17-26` → midnight UTC), which reads as the prior
  // evening in Pacific. Prefer a timed D1 start on the same calendar day when the sheet has no time.
  if (sheetConfig.event_start_iso) {
    const sheetStart = String(sheetConfig.event_start_iso);
    const dbStart = String(event.starts_at || '');
    const sheetMidnightUtc = /T00:00:00(\.0+)?Z$/i.test(sheetStart);
    const dbTimed = Boolean(dbStart) && !/T00:00:00(\.0+)?Z$/i.test(dbStart);
    const sameUtcDay = dbTimed && sheetStart.slice(0, 10) === dbStart.slice(0, 10);
    if (!(sheetMidnightUtc && sameUtcDay)) merged.starts_at = sheetStart;
  } else {
    applyString('starts_at', sheetConfig.event_start);
  }
  // Prefer a recorded D1 finish once the event has actually ended. The sheet's event_end often
  // stays at the planned calendar close (e.g. 7-31) after titans die earlier — don't push the
  // runtime end back into the future and erase the real finish timestamp.
  if (sheetConfig.event_end_iso) {
    const sheetEndMs = Date.parse(sheetConfig.event_end_iso);
    const dbEndMs = Date.parse(String(event.ends_at || ''));
    const keepDbFinish =
      Number.isFinite(dbEndMs) &&
      dbEndMs <= Date.now() &&
      Number.isFinite(sheetEndMs) &&
      sheetEndMs > Date.now();
    if (!keepDbFinish) merged.ends_at = sheetConfig.event_end_iso;
  } else {
    applyString('ends_at', sheetConfig.event_end);
  }

  applyNumber('titan_max_hp', sheetConfig.titan_max_hp);
  applyNumber('captains_per_team', sheetConfig.captains_per_team);
  applyNumber('daily_damage_cap_per_player', sheetConfig.daily_damage_cap_per_player);
  applyNumber('greenlog_default_bonus_damage', sheetConfig.greenlog_default_bonus_damage);
  applyBoolAsInt('enable_greenlog_bonus', sheetConfig.enable_greenlog_bonus);

  if (Array.isArray(sheetConfig.repeat_diminishing)) {
    merged.repeat_diminishing_json = JSON.stringify(sheetConfig.repeat_diminishing);
  }
  return merged;
}

/**
 * Chooses the destination sheet tab when mirroring a submission back to the Google Sheet, based
 * on the payload type (plugin vs manual), an explicit override, and configured tab names.
 *
 * @param {object|null} event D1 event row (fallback tab names).
 * @param {object|null} payload Mirror payload (type, sheet_tab).
 * @param {object|null} sheetConfig Parsed sheet event config (preferred tab names).
 * @returns {string} Resolved tab name.
 */
function resolveMirrorSheetTab(event, payload, sheetConfig) {
  const pluginTab =
    String(
      sheetConfig?.sheet_tab_plugin_submissions ||
        event?.sheet_tab_plugin_submissions ||
        'submissions_plugin',
    ).trim() || 'submissions_plugin';
  const manualTab =
    String(
      sheetConfig?.sheet_tab_manual_submissions ||
        event?.sheet_tab_manual_submissions ||
        'submissions_manual',
    ).trim() || 'submissions_manual';
  const explicitTab = String(payload?.sheet_tab || '').trim();
  const type = String(payload?.type || '')
    .trim()
    .toLowerCase();
  if (type === 'plugin_submission') return pluginTab;
  if (type === 'manual_submission') return manualTab;
  return explicitTab || manualTab;
}

/** Audit log embeds live in ../lib/seasonalDropSubmit.js (shared with the public plugin API). */

/**
 * Appends the sheet write secret as a `secret` query param to the mirror webhook URL when one is
 * configured and not already present. Leaves malformed URLs untouched.
 *
 * @param {unknown} rawWebhookUrl Base Apps Script webhook URL.
 * @param {object|null} sheetConfig Parsed sheet config carrying the write secret.
 * @returns {string} Webhook URL, possibly with the secret query param appended.
 */
function buildWebhookUrlWithSecret(rawWebhookUrl, sheetConfig) {
  const webhook = String(rawWebhookUrl || '').trim();
  if (!webhook) return webhook;
  const secret = String(
    sheetConfig?.sheet_write_secret ||
      sheetConfig?.webhook_secret ||
      sheetConfig?.write_secret ||
      '',
  ).trim();
  if (!secret) return webhook;
  try {
    const u = new URL(webhook);
    if (!u.searchParams.get('secret')) u.searchParams.set('secret', secret);
    return u.toString();
  } catch {
    // Fallback for malformed URLs: do not mutate.
    return webhook;
  }
}

/**
 * Normalizes one event-config sheet row (or key/value object) into the canonical event config
 * shape, resolving each field from several accepted header aliases and coercing dates/numbers/bools.
 *
 * @param {Record<string, any>} row Raw sheet row keyed by normalized header names.
 * @returns {object|null} Canonical config object, or null for a non-object input.
 */
function parseSheetEventConfigRow(row) {
  if (!row || typeof row !== 'object') return null;
  const eventId = String(pickFirstNonEmpty(row, ['event_id', 'eventid', 'id']) || '').trim();
  const eventName = String(pickFirstNonEmpty(row, ['event_name', 'name']) || '').trim();
  const eventPassphrase = String(
    pickFirstNonEmpty(row, [
      'event_passphrase',
      'passphrase',
      'eventpassphrase',
      'plugin_passphrase',
    ]) || '',
  ).trim();
  const eventStartRaw = pickFirstNonEmpty(row, ['event_start', 'starts_at', 'start', 'start_date']);
  const eventEndRaw = pickFirstNonEmpty(row, ['event_end', 'ends_at', 'end', 'end_date']);
  const status = String(pickFirstNonEmpty(row, ['status', 'event_status']) || '').trim();
  const pluginKeyword = String(
    pickFirstNonEmpty(row, ['plugin_keyword', 'pluginkeyword']) || '',
  ).trim();
  const sheetTabPluginSubmissions = String(
    pickFirstNonEmpty(row, [
      'sheet_tab_plugin_submissions',
      'plugin_submissions_tab',
      'submissions_plugin_tab',
    ]) || '',
  ).trim();
  const sheetTabManualSubmissions = String(
    pickFirstNonEmpty(row, [
      'sheet_tab_manual_submissions',
      'manual_submissions_tab',
      'submissions_manual_tab',
    ]) || '',
  ).trim();
  const sheetTabScoreboard = String(
    pickFirstNonEmpty(row, ['sheet_tab_scoreboard', 'scoreboard_tab']) || '',
  ).trim();
  const sheetTabEventConfig = String(
    pickFirstNonEmpty(row, ['sheet_tab_event_config', 'event_config_tab']) || '',
  ).trim();
  const sheetWriteSecret = String(
    pickFirstNonEmpty(row, ['sheet_write_secret', 'webhook_secret', 'write_secret', 'secret']) ||
      '',
  ).trim();
  const repeatDiminishing = parseSheetJsonArray(
    pickFirstNonEmpty(row, [
      'repeat_diminishing_json',
      'repeat_diminishing',
      'repeat_rules_json',
      'repeat_rules',
    ]),
  );
  const enableGreenlogBonusRaw = pickFirstNonEmpty(row, [
    'enable_greenlog_bonus',
    'greenlog_enabled',
    'greenlog_bonus_enabled',
  ]);
  return {
    event_id: eventId || null,
    event_name: eventName || null,
    event_passphrase: eventPassphrase || null,
    event_start: String(eventStartRaw || '').trim() || null,
    event_end: String(eventEndRaw || '').trim() || null,
    event_start_iso: parseLooseDateToIso(eventStartRaw),
    event_end_iso: parseLooseDateToIso(eventEndRaw),
    status: status || null,
    plugin_keyword: pluginKeyword || null,
    sheet_tab_plugin_submissions: sheetTabPluginSubmissions || null,
    sheet_tab_manual_submissions: sheetTabManualSubmissions || null,
    sheet_tab_scoreboard: sheetTabScoreboard || null,
    sheet_tab_event_config: sheetTabEventConfig || null,
    sheet_write_secret: sheetWriteSecret || null,
    titan_max_hp: parseNumberish(pickFirstNonEmpty(row, ['titan_max_hp', 'titan_hp', 'max_hp'])),
    captains_per_team: parseNumberish(
      pickFirstNonEmpty(row, ['captains_per_team', 'team_captains', 'captains']),
    ),
    daily_damage_cap_per_player: parseNumberish(
      pickFirstNonEmpty(row, [
        'daily_damage_cap_per_player',
        'daily_cap_per_player',
        'daily_damage_cap',
      ]),
    ),
    greenlog_default_bonus_damage: parseNumberish(
      pickFirstNonEmpty(row, [
        'greenlog_default_bonus_damage',
        'greenlog_bonus_damage',
        'default_greenlog_bonus',
      ]),
    ),
    enable_greenlog_bonus:
      enableGreenlogBonusRaw == null ? null : toSheetBoolean(enableGreenlogBonusRaw),
    repeat_diminishing: repeatDiminishing,
  };
}

/**
 * Loads the event config from the sheet, probing a list of likely tab names (configured name plus
 * common aliases) in both table and key/value layouts. Prefers a candidate that carries an event
 * passphrase; otherwise returns the first usable candidate found.
 *
 * @param {object} event Active seasonal event row (provides sheet_id / configured tab name / id).
 * @returns {Promise<object|null>} Parsed sheet event config, or null when none is readable.
 */
export async function fetchSheetEventConfig(event) {
  const configuredTab =
    String(event?.sheet_tab_event_config || 'event_config').trim() || 'event_config';
  const tabCandidates = Array.from(
    new Set([
      configuredTab,
      'event_config',
      'event config',
      'eventconfig',
      'config',
      'configuration',
      'settings',
      'event_settings',
      'event settings',
      'seasonal_config',
      'seasonal config',
      'seasonal_event_config',
      'seasonal event config',
      'seasonal-event-config',
    ]),
  );
  const targetEventId = String(event?.id || '').trim();
  let fallbackConfig = null;

  for (const tab of tabCandidates) {
    const rows = await fetchSheetTabObjects(event, tab).catch(() => []);
    if (Array.isArray(rows) && rows.length > 0) {
      const parsed = rows.map(parseSheetEventConfigRow).filter(Boolean);
      const exact = parsed.find(
        (r) => r.event_id && targetEventId && String(r.event_id) === targetEventId,
      );
      const candidate = exact || parsed[0] || null;
      if (candidate?.event_passphrase) return candidate;
      if (!fallbackConfig && candidate) fallbackConfig = candidate;
    }

    const keyValue = await fetchSheetEventConfigFromKeyValueTab(event, tab).catch(() => null);
    if (keyValue?.event_passphrase) return keyValue;
    if (!fallbackConfig && keyValue) fallbackConfig = keyValue;
  }
  return fallbackConfig;
}

/**
 * Reads an event-config tab laid out as key/value pairs (config keys in column A, values in
 * column B) rather than a header table. Requires at least two recognized config keys with values
 * before treating the tab as a valid key/value config, to avoid misreading arbitrary tabs.
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @param {string} tabName Sheet tab to read.
 * @returns {Promise<object|null>} Parsed config, or null when the tab isn't a config key/value tab.
 */
async function fetchSheetEventConfigFromKeyValueTab(event, tabName) {
  const sheetId = String(event?.sheet_id || '').trim();
  if (!sheetId) return null;
  const sheetTab = String(tabName || '').trim();
  if (!sheetTab) return null;

  const csvUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetTab)}`;
  let csv;
  try {
    csv = await fetchSheetCsvText(csvUrl);
  } catch {
    return null;
  }
  const rows = parseCsvRows(csv);
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const knownKeys = new Set([
    'event_id',
    'event_name',
    'event_passphrase',
    'passphrase',
    'event_start',
    'event_end',
    'starts_at',
    'ends_at',
    'status',
    'plugin_keyword',
    'sheet_tab_plugin_submissions',
    'sheet_tab_manual_submissions',
    'sheet_tab_scoreboard',
    'sheet_tab_event_config',
    'sheet_write_secret',
    'webhook_secret',
    'write_secret',
    'secret',
    'titan_max_hp',
    'captains_per_team',
    'daily_damage_cap_per_player',
    'greenlog_default_bonus_damage',
    'enable_greenlog_bonus',
    'repeat_diminishing_json',
    'repeat_diminishing',
  ]);
  let keyValueLikeRows = 0;
  for (const row of rows) {
    const key = normalizeHeaderName(row?.[0]);
    const value = String(row?.[1] || '').trim();
    if (knownKeys.has(key) && value) keyValueLikeRows++;
  }
  if (keyValueLikeRows < 2) return null;

  const obj = {};
  for (const row of rows) {
    const key = normalizeHeaderName(row?.[0]);
    if (!key) continue;
    obj[key] = String(row?.[1] || '').trim();
  }
  return parseSheetEventConfigRow(obj);
}

/**
 * Fetches a sheet tab via gviz CSV and maps each data row to an object keyed by normalized header
 * names. This is the generic reader that most sheet helpers build on.
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @param {string} tabName Sheet tab to read.
 * @returns {Promise<Array<Record<string, string>>>} Row objects (empty on missing config/data).
 */
async function fetchSheetTabObjects(event, tabName) {
  const sheetId = String(event?.sheet_id || '').trim();
  if (!sheetId) return [];
  const sheetTab = String(tabName || '').trim();
  if (!sheetTab) return [];
  // `headers=1` pins the header to exactly one row. Without it, gviz AUTO-DETECTS the header-row
  // count from column data types, and that heuristic can misfire on some tabs (observed on
  // submissions_team_a) — collapsing the entire tab into a single giant cell and returning zero
  // usable rows. Pinning it keeps parsing deterministic regardless of the data's type mix.
  const csvUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(sheetTab)}`;
  let csv;
  try {
    csv = await fetchSheetCsvText(csvUrl);
  } catch {
    return [];
  }
  const rows = parseCsvRows(csv);
  if (rows.length < 2) return [];
  const header = rows[0].map(normalizeHeaderName);
  return rows.slice(1).map((row) => {
    const obj = {};
    for (let i = 0; i < header.length; i++) obj[header[i]] = row[i];
    return obj;
  });
}

/**
 * Resolves an item icon from the _resources lookup, tolerating combined slash names.
 * A drop_values row like "Ice/Fire element staff crown" has no direct _resources entry
 * (which lists "Ice element staff crown" and "Fire element staff crown" separately), so
 * we expand the slash token into alternatives and reuse the first variant's icon.
 *
 * @param {{byItemName: Map<string,string>}} resources Icon lookup from the _resources tab.
 * @param {string} itemName Raw drop item name.
 * @returns {string} Icon URL, or '' when nothing matches.
 */
function resolveResourceIcon(resources, itemName) {
  if (!itemName) return '';
  const direct = resources.byItemName.get(normalizeRsnKey(itemName));
  if (direct) return String(direct).trim();
  if (itemName.includes('/')) {
    const words = itemName.split(/\s+/);
    const slashIdx = words.findIndex((w) => w.includes('/'));
    if (slashIdx !== -1) {
      const options = words[slashIdx]
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const opt of options) {
        const variant = words.slice();
        variant[slashIdx] = opt;
        const hit = resources.byItemName.get(normalizeRsnKey(variant.join(' ')));
        if (hit) return String(hit).trim();
      }
    }
  }
  return '';
}

/**
 * Reads the drop_values tab and enriches each row with an item icon resolved from
 * the _resources tab. This is the reference catalog of how much bonus damage each
 * boss drop is worth — identical for both teams.
 *
 * The optional `available_at` column gates a drop behind a team's titan HP: it is the remaining
 * HP fraction (0–1) at/below which the drop unlocks (e.g. 0.9999 = available once the team's titan
 * has lost 0.01% of its HP). A blank cell means the drop is always available. The gate is applied
 * client-side against the viewer's own team HP; the server just surfaces the threshold.
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @returns {Promise<Array<{boss_key: string, item_name: string, base_damage: number|null,
 *   available_at: number|null, item_image_url: string}>>} Flat catalog rows; grouping/sorting is
 *   left to the client.
 */
export async function fetchSheetDropCatalog(event) {
  const [dropRows, resourceRows] = await Promise.all([
    fetchSheetTabWithFallback(event, ['drop_values', 'drop values']).catch(() => []),
    fetchSheetTabWithFallback(event, ['_resources', 'resources']).catch(() => []),
  ]);
  const resources = buildResourceImageLookup(resourceRows);
  return (dropRows || [])
    .map((row) => {
      const bossKey = String(pickFirstNonEmpty(row, ['boss_key', 'boss', 'source']) || '').trim();
      const itemName = String(pickFirstNonEmpty(row, ['item_name', 'item', 'name']) || '').trim();
      const baseDamage = parseNumberish(
        pickFirstNonEmpty(row, ['base_damage', 'bonus_damage', 'damage', 'points', 'value']),
      );
      const availableAt = parseNumberish(
        pickFirstNonEmpty(row, ['available_at', 'available at', 'unlock_at', 'unlock at']),
      );
      const itemImageUrl = resolveResourceIcon(resources, itemName);
      return {
        boss_key: bossKey,
        item_name: itemName,
        base_damage: baseDamage,
        available_at: availableAt,
        item_image_url: itemImageUrl,
      };
    })
    .filter((r) => r.item_name || r.boss_key);
}

/**
 * Normalizes an RSN into a stable comparison key (lowercased, underscores treated as spaces,
 * whitespace collapsed, non-alphanumeric stripped) so display/spelling variants match. Also reused
 * as an item-name key for the resource icon lookup.
 *
 * @param {unknown} value Raw RSN or item name.
 * @returns {string} Normalized key.
 */
function normalizeRsnKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 ]/g, '')
    .trim();
}

/**
 * Builds the set of normalized identity keys for a viewer, used to match them against a seasonal
 * roster whose entries are keyed by RSN. Includes every name we might know them by — their account
 * RSN, their linked clan_members RSN and display name, and their Discord global/user name — so a
 * member still resolves to their team when the sheet spells their name slightly differently from
 * their stored RSN (or when their account has no RSN at all). This is the common cause of "I'm on a
 * team but can't see the drops": team resolution previously only tried the two RSN fields, so an
 * unlinked/mismatched RSN left the viewer teamless and HP-gated drops (which fail closed) hidden.
 * All keys are normalized with normalizeRsnKey (case/space/punctuation-insensitive).
 *
 * @param {object} user Authenticated user row (AUTH_DB users) — may expose rsn/global_name/username.
 * @param {D1Database} db EVENT_TRACK_DB binding.
 * @returns {Promise<Set<string>>} Non-empty normalized candidate keys (possibly empty when unknown).
 */
async function buildViewerRosterKeys(user, db) {
  const member = await db
    .prepare('SELECT rsn, display_name FROM clan_members WHERE discord_id = ?')
    .bind(user?.discord_id)
    .first()
    .catch(() => null);
  return new Set(
    [
      normalizeRsnKey(user?.rsn),
      normalizeRsnKey(user?.global_name),
      normalizeRsnKey(user?.username),
      normalizeRsnKey(member?.rsn),
      normalizeRsnKey(member?.display_name),
    ].filter(Boolean),
  );
}

/**
 * Returns whether a seasonal roster entry belongs to the viewer, matching the entry's RSN — and its
 * display name when present — against the viewer's candidate keys.
 *
 * @param {object} entry Roster entry (has at least `rsn`, sometimes `display_name`).
 * @param {Set<string>} keys Viewer candidate keys from {@link buildViewerRosterKeys}.
 * @returns {boolean} True when the entry matches the viewer.
 */
function rosterEntryMatchesViewer(entry, keys) {
  if (keys.has(normalizeRsnKey(entry?.rsn))) return true;
  if (entry?.display_name && keys.has(normalizeRsnKey(entry.display_name))) return true;
  return false;
}

/**
 * Normalizes manual-roster sheet rows into roster entries, mapping each row's sheet team id to a
 * fixed slot (via the scoreboard) and dropping rows without an RSN or a resolvable team_a/team_b.
 *
 * @param {Array<Record<string, any>>} rows Raw manual-roster rows.
 * @param {object|null} scoreboard Parsed scoreboard used for team-id mapping.
 * @returns {Array<{rsn: string, team_id: string, is_captain: boolean, rank: string|null,
 *   ehb: number|null}>} Filtered roster entries.
 */
function parseManualRosterRows(rows, scoreboard) {
  return (rows || [])
    .map((row) => ({
      rsn: String(row?.rsn || '').trim(),
      team_id: mapSheetTeamId(row?.team_id, scoreboard),
      is_captain: normalizeBool(row?.is_captain),
      rank: String(row?.rank || '').trim() || null,
      ehb: Number.isFinite(Number(row?.ehb)) ? Number(row.ehb) : null,
    }))
    .filter((row) => row.rsn && ['team_a', 'team_b'].includes(row.team_id));
}

/**
 * Loads the manual roster from the sheet across several accepted tab names, de-duplicating entries
 * by RSN + team. The manual_roster tab is the source of truth for who is on which team.
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @param {object|null} [scoreboard] Optional pre-fetched scoreboard to reuse for team mapping.
 * @returns {Promise<Array<object>>} De-duplicated roster entries.
 */
async function fetchSheetManualRoster(event, scoreboard) {
  // Resolve the team mapping from the scoreboard (molten/frost -> team_a/team_b). Reuse a
  // caller-provided scoreboard when available to avoid a redundant gviz fetch.
  const score = scoreboard || (await fetchSheetScoreboard(event).catch(() => null));
  const tabs = ['manual_roster', 'manual roster', 'roster'];
  const merged = [];
  const seen = new Set();
  for (const tab of tabs) {
    const raw = await fetchSheetTabObjects(event, tab).catch(() => []);
    const parsed = parseManualRosterRows(raw, score);
    for (const row of parsed) {
      const key = `${normalizeRsnKey(row.rsn)}::${row.team_id}`;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(row);
    }
  }
  return merged;
}

/**
 * Returns rows from the first tab (in the given order) that yields any data — used where a tab may
 * appear under multiple names (e.g. '_resources' vs 'resources').
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @param {string[]} tabNames Candidate tab names, tried in order.
 * @returns {Promise<Array<Record<string, string>>>} Rows from the first non-empty tab, else [].
 */
async function fetchSheetTabWithFallback(event, tabNames) {
  for (const tab of tabNames || []) {
    const rows = await fetchSheetTabObjects(event, tab).catch(() => []);
    if (Array.isArray(rows) && rows.length > 0) return rows;
  }
  return [];
}

/**
 * Returns the first property value from `obj` (over the given keys) that is non-null and non-blank.
 *
 * @param {Record<string, any>} obj Source object.
 * @param {string[]} keys Keys to probe in priority order.
 * @returns {any|null} First usable value, or null.
 */
function pickFirstNonEmpty(obj, keys) {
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
function parseNumberish(value) {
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

/**
 * Builds icon lookup maps from the _resources tab so submissions/catalog rows can be enriched with
 * item images, indexing by both item id and normalized item name. Rows without an image are skipped.
 *
 * @param {Array<Record<string, any>>} rows Raw _resources rows.
 * @returns {{byItemId: Map<number, string>, byItemName: Map<string, string>}} Icon lookup maps.
 */
function buildResourceImageLookup(rows) {
  const byItemId = new Map();
  const byItemName = new Map();
  for (const row of rows || []) {
    const rawItemId = pickFirstNonEmpty(row, ['item_id', 'id', 'itemid']);
    const rawItemName = pickFirstNonEmpty(row, ['item_name', 'name', 'item']);
    const imageUrl = pickFirstNonEmpty(row, [
      'image_url',
      'item_image_url',
      'icon_url',
      'image',
      'item_image',
      'img',
      'icon',
      'url',
    ]);
    const image = String(imageUrl || '').trim();
    if (!image) continue;
    const itemId = Number(rawItemId);
    if (Number.isFinite(itemId)) byItemId.set(itemId, image);
    const itemNameKey = normalizeRsnKey(rawItemName);
    if (itemNameKey) byItemName.set(itemNameKey, image);
  }
  return { byItemId, byItemName };
}

/**
 * Detects whether a competition title is clan BOTW/SOTW.
 *
 * @param {string} title
 * @returns {'BOTW'|'SOTW'|null}
 */
function getBotwSotwKindFromTitle(title) {
  const normalized = String(title || '')
    .trim()
    .toUpperCase();
  if (/\bBOTW\b/.test(normalized) || normalized.includes('BOSS OF THE WEEK')) return 'BOTW';
  if (/\bSOTW\b/.test(normalized) || normalized.includes('SKILL OF THE WEEK')) return 'SOTW';
  return null;
}

/**
 * One player's BOTW/SOTW standings, read from the group's competition list and each
 * competition's leaderboard instead of WOM's per-player standings endpoints (which took up to
 * 28 s each on WOM's side). The list and leaderboards are the same cached paths the BOTW/SOTW
 * page uses, so once warm a profile view costs WOM nothing here.
 *
 * @param {Record<string, unknown>} env
 * @param {string} rsn
 * @param {number} finishedWithinDays
 * @returns {Promise<{ ongoing: Array<object>, finished: Array<object> }>}
 */
async function loadProfileCompetitionStandings(env, rsn, finishedWithinDays) {
  const out = { ongoing: [], finished: [] };
  const key = normalizeRsnKey(rsn);
  if (!key) return out;
  const list = await womGet(env, `/groups/${WOM_GROUP_ID}/competitions?limit=100`, {
    agent: 'Profile',
    ttlMs: PROFILE_WOM_TTL_MS,
    timeoutMs: 3500,
  });
  if (!list.ok || !Array.isArray(list.data)) return out;

  const now = Date.now();
  const cutoff = now - finishedWithinDays * 24 * 60 * 60 * 1000;
  const relevant = list.data.filter((c) => {
    if (!getBotwSotwKindFromTitle(c?.title)) return false;
    const starts = Date.parse(c?.startsAt || '');
    const ends = Date.parse(c?.endsAt || '');
    return Number.isFinite(starts) && Number.isFinite(ends) && starts <= now && ends >= cutoff;
  });

  await Promise.all(
    relevant.map(async (c) => {
      const ended = Date.parse(c.endsAt) < now;
      const detail = await womGet(env, `/competitions/${Number(c.id)}`, {
        agent: 'Profile',
        ttlMs: ended ? PROFILE_WOM_FINISHED_TTL_MS : PROFILE_WOM_TTL_MS,
        timeoutMs: 8000,
      });
      const participations = Array.isArray(detail.data?.participations)
        ? detail.data.participations
        : [];
      // WOM returns the leaderboard sorted by gained, highest first.
      const index = participations.findIndex(
        (p) =>
          normalizeRsnKey(p?.player?.displayName || '') === key ||
          normalizeRsnKey(p?.player?.username || '') === key,
      );
      if (index < 0) return;
      const { participations: _all, ...competition } = detail.data;
      out[ended ? 'finished' : 'ongoing'].push({
        competition,
        progress: participations[index].progress,
        rank: index + 1,
      });
    }),
  );
  return out;
}

/**
 * Maps WOM player competition standings into the profile `CompetitionData` shape.
 * Keeps Iron Forged group BOTW/SOTW only; ongoing first, then recently finished.
 *
 * @param {unknown} ongoingStandings
 * @param {unknown} finishedStandings
 * @param {{ groupId?: number|string, finishedWithinDays?: number, limit?: number }} [opts]
 * @returns {Array<object>}
 */
function mapProfileBotwSotwCompetitions(ongoingStandings, finishedStandings, opts = {}) {
  const groupId = Number(opts.groupId || WOM_GROUP_ID);
  const finishedWithinDays =
    Number(opts.finishedWithinDays) > 0 ? Number(opts.finishedWithinDays) : 14;
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 8;
  const finishedCutoffMs = Date.now() - finishedWithinDays * 24 * 60 * 60 * 1000;

  /**
   * @param {unknown} rows
   * @param {'ongoing'|'finished'} status
   */
  const collect = (rows, status) => {
    if (!Array.isArray(rows)) return [];
    const out = [];
    for (const row of rows) {
      const competition = row?.competition || row;
      if (!competition || typeof competition !== 'object') continue;
      const compGroupId = Number(competition.groupId ?? competition.group?.id ?? NaN);
      if (Number.isFinite(groupId) && Number.isFinite(compGroupId) && compGroupId !== groupId) {
        continue;
      }
      const kind = getBotwSotwKindFromTitle(competition.title);
      if (!kind) continue;
      const endsAt = String(competition.endsAt || '');
      const endsMs = Date.parse(endsAt);
      if (status === 'finished') {
        if (!Number.isFinite(endsMs) || endsMs < finishedCutoffMs || endsMs > Date.now()) continue;
      }
      const gainedRaw = row?.progress?.gained ?? row?.score;
      const gained = Number(gainedRaw);
      const rankRaw = row?.rank;
      const rank = Number.isFinite(Number(rankRaw)) && Number(rankRaw) > 0 ? Number(rankRaw) : null;
      out.push({
        id: Number(competition.id) || 0,
        title: String(competition.title || '').trim() || kind,
        metric: String(competition.metric || '').trim() || 'unknown',
        competitionType: kind,
        startsAt: String(competition.startsAt || ''),
        endsAt,
        rank,
        gained: Number.isFinite(gained) ? gained : 0,
        gainedLabel: kind === 'BOTW' ? 'KC' : 'XP',
        totalParticipants: Number(competition.participantCount) || 0,
        _status: status,
        _endsMs: Number.isFinite(endsMs) ? endsMs : 0,
      });
    }
    return out;
  };

  const merged = [
    ...collect(ongoingStandings, 'ongoing'),
    ...collect(finishedStandings, 'finished'),
  ];
  const seen = new Set();
  const unique = [];
  for (const row of merged) {
    if (!row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    unique.push(row);
  }
  unique.sort((a, b) => {
    if (a._status !== b._status) return a._status === 'ongoing' ? -1 : 1;
    return (b._endsMs || 0) - (a._endsMs || 0);
  });
  return unique.slice(0, limit).map(({ _status, _endsMs, ...rest }) => rest);
}

// ---------------------------------------------------------------------------
// Seasonal analytics ("Seasonal Breakdown" staff tool)
//
// Aggregates the whole event into three views: boss/raid kill counts and EHB
// gained (from WOM, per roster member, over the event window) and drops (from
// the per-team submission sheet tabs). The WOM pass is the expensive part
// (one /gained call per roster member), so the full result is cached per
// isolate for a few minutes and served instantly to subsequent viewers.
// ---------------------------------------------------------------------------

/** WOM boss metrics counted as raids in the seasonal raid breakdown. */
const SEASONAL_RAID_METRICS = new Set([
  'chambers_of_xeric',
  'chambers_of_xeric_challenge_mode',
  'theatre_of_blood',
  'theatre_of_blood_hard_mode',
  'tombs_of_amascut',
  'tombs_of_amascut_expert',
]);

const SEASONAL_SLAYER_METRICS = new Set([
  'abyssal_sire',
  'alchemical_hydra',
  'araxxor',
  'cerberus',
  'grotesque_guardians',
  'kraken',
  'thermonuclear_smoke_devil',
]);

const SEASONAL_WILDERNESS_METRICS = new Set([
  'artio',
  'callisto',
  'calvarion',
  'chaos_elemental',
  'chaos_fanatic',
  'crazy_archaeologist',
  'king_black_dragon',
  'scorpia',
  'spindel',
  'venenatis',
  'vetion',
]);

const SEASONAL_SKILLING_METRICS = new Set(['tempoross', 'wintertodt', 'zalcano']);

/**
 * Classifies a WOM boss metric for Results typing.
 * Quest bosses and minigames are treated as generic `boss`.
 *
 * @param {string} metric
 * @returns {'raid'|'slayer'|'wilderness'|'skilling'|'boss'}
 */
function classifySeasonalBossType(metric) {
  const key = String(metric || '')
    .trim()
    .toLowerCase();
  if (SEASONAL_RAID_METRICS.has(key)) return 'raid';
  if (SEASONAL_SLAYER_METRICS.has(key)) return 'slayer';
  if (SEASONAL_WILDERNESS_METRICS.has(key)) return 'wilderness';
  if (SEASONAL_SKILLING_METRICS.has(key)) return 'skilling';
  return 'boss';
}

/** In-isolate cache TTL for the (expensive) seasonal analytics aggregation. */
const SEASONAL_ANALYTICS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/** A staff "refresh" is ignored until the snapshot is at least this old (one roster fan-out each). */
const SEASONAL_ANALYTICS_MIN_REFRESH_MS = 30 * 60 * 1000;
/** How long a persisted (D1) analytics snapshot is considered fresh before a background refresh. */
const SEASONAL_ANALYTICS_D1_TTL_MS = 12 * 60 * 1000;
/** clan_app_config key prefix under which analytics snapshots are persisted (per window). */
const SEASONAL_ANALYTICS_D1_PREFIX = 'seasonal_analytics::';
/** cacheKey -> { data: object|null, ts: number, inflight: Promise<object>|null } */
const seasonalAnalyticsCache = new Map();

/**
 * Reads a persisted analytics snapshot from D1 (`clan_app_config`). Snapshots survive isolate churn,
 * so any warm worker (or a fresh one after the cron warms it) can serve instantly. Freshness is
 * derived from the payload's own `meta.generated_at`.
 *
 * @param {object} db D1 database binding (`env.EVENT_TRACK_DB`).
 * @param {string} cacheKey Window-scoped cache key.
 * @returns {Promise<{data: object, ts: number}|null>} Parsed snapshot + generation epoch, or null.
 */
async function readSeasonalAnalyticsFromD1(db, cacheKey) {
  try {
    const row = await db
      .prepare('SELECT value FROM clan_app_config WHERE key = ?')
      .bind(`${SEASONAL_ANALYTICS_D1_PREFIX}${cacheKey}`)
      .first();
    if (!row?.value) return null;
    const data = JSON.parse(row.value);
    const ts = Date.parse(data?.meta?.generated_at || '') || 0;
    return { data, ts };
  } catch {
    return null;
  }
}

/**
 * Persists an analytics snapshot to D1 so other isolates (and cold starts) can serve it instantly.
 * Best-effort — a write failure is swallowed (the in-isolate cache still holds the result).
 *
 * @param {object} db D1 database binding.
 * @param {string} cacheKey Window-scoped cache key.
 * @param {object} data Computed analytics payload.
 */
async function writeSeasonalAnalyticsToD1(db, cacheKey, data) {
  try {
    await db
      .prepare(
        'INSERT OR REPLACE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
      )
      .bind(`${SEASONAL_ANALYTICS_D1_PREFIX}${cacheKey}`, JSON.stringify(data))
      .run();
  } catch {
    /* best-effort persistence */
  }
}

/**
 * Ensures a background analytics compute is running for the given window, deduped per isolate via
 * the in-flight promise. On completion the result is stored in both the in-isolate cache and D1.
 * The promise is attached to the current execution context so the runtime keeps the isolate alive;
 * because the client polls every few seconds, each poll re-extends that lifetime.
 *
 * @param {object} db D1 database binding.
 * @param {object} event Active seasonal event row.
 * @param {Record<string, unknown>} env Worker env.
 * @param {string} cacheKey Window-scoped cache key.
 * @param {{startIso: string|null, endIso: string|null}} windowOverride Window overrides.
 * @returns {Promise<object>} The in-flight (or freshly started) compute promise.
 */
function ensureSeasonalAnalyticsCompute(db, event, env, cacheKey, windowOverride) {
  const existing = seasonalAnalyticsCache.get(cacheKey);
  if (existing?.inflight) {
    scheduleBackground(existing.inflight);
    return existing.inflight;
  }
  const inflight = computeSeasonalAnalytics(event, env, windowOverride)
    .then((data) => {
      seasonalAnalyticsCache.set(cacheKey, { data, ts: Date.now(), inflight: null });
      scheduleBackground(writeSeasonalAnalyticsToD1(db, cacheKey, data));
      return data;
    })
    .catch((e) => {
      const prior = seasonalAnalyticsCache.get(cacheKey);
      seasonalAnalyticsCache.set(cacheKey, {
        data: prior?.data || null,
        ts: prior?.ts || 0,
        inflight: null,
      });
      throw e;
    });
  seasonalAnalyticsCache.set(cacheKey, {
    data: existing?.data || null,
    ts: existing?.ts || 0,
    inflight,
  });
  scheduleBackground(inflight);
  return inflight;
}

/**
 * Cron entrypoint: warms the DEFAULT-window analytics snapshot into D1 so the staff tool always has
 * a ready result to serve instantly, regardless of isolate lifetime. Safe to run on a schedule —
 * the compute paces WOM calls well under the rate limit and only runs when the snapshot is stale.
 *
 * @param {Record<string, unknown>} env Worker env (DB + secrets).
 * @returns {Promise<void>}
 */
export async function runSeasonalAnalyticsCron(env) {
  const db = env?.EVENT_TRACK_DB;
  if (!db) return { skipped: true, reason: 'no_db' };
  setSheetFetchContext(null, env);
  await ensureClanTables(db).catch(() => {});
  const event = await getActiveSeasonalEvent(db).catch(() => null);
  if (!event) return { skipped: true, reason: 'no_event' };
  const cacheKey = `${event.id}||`; // default window (no start/end overrides)
  const persisted = await readSeasonalAnalyticsFromD1(db, cacheKey);
  if (persisted?.data && Date.now() - persisted.ts < SEASONAL_ANALYTICS_D1_TTL_MS) {
    // Still fresh — nothing to do this tick.
    seasonalAnalyticsCache.set(cacheKey, {
      data: persisted.data,
      ts: persisted.ts,
      inflight: null,
    });
    return { skipped: true, reason: 'fresh' };
  }

  // The cron fires every minute but a full compute takes ~90s, so guard against overlapping passes
  // (which would double our WOM request rate and trip 429s) with a short-lived D1 lock.
  const lockKey = `${SEASONAL_ANALYTICS_D1_PREFIX}lock::${cacheKey}`;
  const lockRow = await db
    .prepare('SELECT value FROM clan_app_config WHERE key = ?')
    .bind(lockKey)
    .first()
    .catch(() => null);
  if (Date.now() - (Number(lockRow?.value) || 0) < 5 * 60 * 1000) {
    return { skipped: true, reason: 'overlap_lock' };
  }
  await db
    .prepare(
      'INSERT OR REPLACE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
    )
    .bind(lockKey, String(Date.now()))
    .run()
    .catch(() => {});

  try {
    const data = await computeSeasonalAnalytics(event, env, { startIso: null, endIso: null });
    seasonalAnalyticsCache.set(cacheKey, { data, ts: Date.now(), inflight: null });
    await writeSeasonalAnalyticsToD1(db, cacheKey, data);
    return { recomputed: true, event_id: event.id };
  } finally {
    // Release the lock so a failed pass can retry on the next tick (a successful pass won't reach
    // here again until the fresh snapshot expires).
    await db
      .prepare(
        'INSERT OR REPLACE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
      )
      .bind(lockKey, '0')
      .run()
      .catch(() => {});
  }
}

/**
 * Formats a WOM metric key into a readable label (e.g. `duke_sucellus` -> `Duke Sucellus`).
 *
 * @param {string} metric WOM metric key.
 * @returns {string} Human-readable name.
 */
function titleizeWomMetric(metric) {
  return String(metric || '')
    .split('_')
    .map((chunk) => (chunk ? chunk.charAt(0).toUpperCase() + chunk.slice(1) : chunk))
    .join(' ')
    .trim();
}

/**
 * Lightweight boss/item join key for matching a submission to the drop-values catalog. Both come
 * from the same sheet, so a case/whitespace-insensitive key (punctuation preserved) matches exactly.
 *
 * @param {unknown} boss Boss key.
 * @param {unknown} item Item name.
 * @returns {string} Join key.
 */
function seasonalDropKey(boss, item) {
  const norm = (v) =>
    String(v || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  return `${norm(boss)}||${norm(item)}`;
}

/**
 * Fetches a single player's WOM gains over the window and reduces them to per-boss kill counts and
 * total EHB gained. Never throws — returns null when the player is untracked or the call fails.
 *
 * @param {string} rsn Player RSN.
 * @param {string} startIso Window start (ISO).
 * @param {string} endIso Window end (ISO).
 * @param {Record<string, unknown>} env Worker env (WOM_API_KEY optional).
 * @returns {Promise<{ehb: number, bosses: Record<string, number>}|null>}
 */
const seasonalSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A shared pacer that spaces out request *starts* by a minimum interval and can be "penalized"
 * (pushing the next allowed start further into the future) when the upstream signals rate limiting.
 * Because every concurrent worker shares one pacer, a single 429 slows the entire batch down rather
 * than just the worker that hit it — the key safeguard against WOM rejecting requests.
 *
 * @param {number} minSpacingMs Minimum spacing between successive request starts.
 * @returns {{acquire: () => Promise<void>, penalize: (ms: number) => void}}
 */
function createWomPacer(minSpacingMs) {
  let nextStartAt = 0;
  return {
    async acquire() {
      const now = Date.now();
      const waitMs = Math.max(0, nextStartAt - now);
      nextStartAt = Math.max(now, nextStartAt) + minSpacingMs;
      if (waitMs > 0) await seasonalSleep(waitMs);
    },
    penalize(ms) {
      nextStartAt = Math.max(nextStartAt, Date.now() + ms);
    },
  };
}

/**
 * Fetches one player's WOM gains over the window and reduces them to per-boss kill counts and total
 * EHB. Uses the shared pacer to space starts; womGet retries a network error or 5xx once. Throws on
 * a 429 (or an open WOM breaker) so the whole compute stops; returns null when the player is
 * untracked or the call fails.
 *
 * @param {string} rsn Player RSN.
 * @param {string} startIso Window start (ISO).
 * @param {string} endIso Window end (ISO).
 * @param {Record<string, unknown>} env Worker env (WOM_API_KEY optional).
 * @param {{acquire: () => Promise<void>, penalize: (ms: number) => void}} [pacer] Shared pacer.
 * @returns {Promise<{ehb: number, bosses: Record<string, number>}|null>}
 */
async function fetchSeasonalWomGained(rsn, startIso, endIso, env, pacer) {
  const path = `/players/${encodeURIComponent(rsn)}/gained?startDate=${encodeURIComponent(startIso)}&endDate=${encodeURIComponent(endIso)}`;
  // A window that has already closed never changes, so its gains are kept for a week. An open
  // window ends at "now", which makes every path unique; caching it would only fill D1.
  const closed = Date.parse(endIso) < Date.now() - 60 * 60 * 1000;
  if (pacer) await pacer.acquire();
  const res = await womGet(env, path, {
    agent: 'Seasonal-Analytics',
    ttlMs: closed ? 7 * 24 * 60 * 60 * 1000 : 0,
    timeoutMs: 8000,
    retries: 1,
  });
  // WOM answered 429 or the shared breaker is open: stop, so a partial result is not cached.
  if (res.status === 429 || res.source === 'blocked')
    throw new Error('Wise Old Man rate limit; try again later');
  if (!res.ok || !res.data) return null;
  // WOM's /gained response nests everything under a top-level `data` key
  // (matching the profile endpoint's `gainedResult.data?.data?.…` reads).
  const gains = res.data?.data || {};
  const ehb = Number(gains?.computed?.ehb?.value?.gained || 0);
  const bosses = {};
  const src = gains?.bosses || {};
  for (const [metric, entry] of Object.entries(src)) {
    const gained = Number(entry?.kills?.gained || 0);
    if (gained > 0) bosses[metric] = gained;
  }
  return { ehb: Number.isFinite(ehb) ? ehb : 0, bosses };
}

/**
 * Runs `fn` over `items` with bounded concurrency, preserving input order in the result. Used to
 * fan out the per-member WOM calls without hammering WOM (or blowing the subrequest budget) all at
 * once.
 *
 * @template T, R
 * @param {T[]} items Inputs.
 * @param {number} concurrency Max in-flight calls.
 * @param {(item: T, index: number) => Promise<R>} fn Worker.
 * @returns {Promise<R[]>} Results aligned by index.
 */
async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length || 1));
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, runWorker));
  return results;
}

/**
 * Computes the full seasonal analytics payload for an event: drops (approved sheet submissions +
 * catalog damage), boss/raid kill counts, and EHB gained (both from WOM over the event window).
 *
 * @param {object} event Active seasonal event row.
 * @param {Record<string, unknown>} env Worker env.
 * @param {{startIso?: string|null, endIso?: string|null}} [window] Optional window overrides. When
 *   omitted, defaults to the event's start -> now (capped at ends_at once the event has ended).
 * @returns {Promise<object>} Aggregated analytics dataset.
 */
async function computeSeasonalAnalytics(event, env, window = {}) {
  // Pull the live event window/name from the Google Sheet's event_config tab (event_start/event_end)
  // and merge it over the D1 row, so the analytics window tracks the sheet rather than a possibly
  // stale DB record. This mirrors how the /state endpoint resolves the runtime event.
  const [sheetConfig, sheetScore] = await Promise.all([
    fetchSheetEventConfig(event).catch(() => null),
    fetchSheetScoreboard(event).catch(() => null),
  ]);
  const runtimeEvent = mergeEventWithSheetRuntime(event, sheetConfig);

  // Window resolution: explicit override (from the tool's date pickers) wins; otherwise the sheet's
  // event window (start -> now, capped at event_end once the event has ended). Falls back to a
  // 14-day window when there's no parseable start.
  const startIso =
    window.startIso ||
    parseLooseDateToIso(runtimeEvent?.starts_at) ||
    new Date(Date.now() - 14 * 86400000).toISOString();
  const endsIso = parseLooseDateToIso(runtimeEvent?.ends_at);
  const nowIso = new Date().toISOString();
  const endIso =
    window.endIso || (endsIso && new Date(endsIso).getTime() < Date.now() ? endsIso : nowIso);

  const teamLabels = {
    team_a: sheetScore?.team_a_label || 'Team A',
    team_b: sheetScore?.team_b_label || 'Team B',
  };
  const resourceRows = await fetchSheetTabWithFallback(event, ['_resources', 'resources']).catch(
    () => [],
  );
  const resources = buildResourceImageLookup(resourceRows);

  const [subsA, subsB, catalog, roster] = await Promise.all([
    readTeamSheetSubmissions(event, 'team_a', resources).catch(() => []),
    readTeamSheetSubmissions(event, 'team_b', resources).catch(() => []),
    fetchSheetDropCatalog(event).catch(() => []),
    fetchSheetManualRoster(event, sheetScore).catch(() => []),
  ]);

  // ----- Drops (approved submissions) -----
  const dropValue = new Map();
  for (const row of catalog) {
    if (!row?.item_name) continue;
    dropValue.set(seasonalDropKey(row.boss_key, row.item_name), Number(row.base_damage) || 0);
  }

  const byItem = new Map();
  const byBoss = new Map();
  // Keyed by normalizeRsnKey so roster seeds and sheet submissions merge despite casing/spacing.
  const byPlayer = new Map();
  // Seed every roster member at 0 so drop leaderboards include non-submitters.
  for (const member of roster) {
    const rsn = String(member?.rsn || '').trim();
    const key = normalizeRsnKey(rsn);
    if (!key) continue;
    if (!byPlayer.has(key)) {
      byPlayer.set(key, {
        rsn,
        team_id: member.team_id === 'team_b' ? 'team_b' : 'team_a',
        count: 0,
        damage: 0,
      });
    }
  }
  const teamAgg = { team_a: { count: 0, damage: 0 }, team_b: { count: 0, damage: 0 } };
  let approved = 0;
  let pending = 0;
  for (const [teamId, subs] of [
    ['team_a', subsA],
    ['team_b', subsB],
  ]) {
    for (const s of subs) {
      const item = String(s.item_name || '').trim();
      const boss = String(s.boss_key || '').trim();
      const rsn = String(s.player_rsn || '').trim();
      if (!item && !rsn) continue;
      if (s.reviewed_status !== 'approved') {
        pending += 1;
        continue;
      }
      approved += 1;
      const dmg = dropValue.get(seasonalDropKey(boss, item)) || 0;
      teamAgg[teamId].count += 1;
      teamAgg[teamId].damage += dmg;

      const itemKey = `${boss}||${item}`;
      if (!byItem.has(itemKey)) {
        byItem.set(itemKey, { item, boss, count: 0, team_a: 0, team_b: 0, base_damage: dmg });
      }
      const itemAgg = byItem.get(itemKey);
      itemAgg.count += 1;
      itemAgg[teamId] += 1;

      if (!byBoss.has(boss)) byBoss.set(boss, { boss, count: 0, team_a: 0, team_b: 0, damage: 0 });
      const bossAgg = byBoss.get(boss);
      bossAgg.count += 1;
      bossAgg[teamId] += 1;
      bossAgg.damage += dmg;

      const playerKey = normalizeRsnKey(rsn);
      if (playerKey) {
        if (!byPlayer.has(playerKey)) {
          byPlayer.set(playerKey, { rsn, team_id: teamId, count: 0, damage: 0 });
        }
        const playerAgg = byPlayer.get(playerKey);
        playerAgg.count += 1;
        playerAgg.damage += dmg;
      }
    }
  }

  // ----- WOM boss KC + EHB over the window -----
  const rosterEntries = roster.map((r) => ({ rsn: r.rsn, team_id: r.team_id }));
  // One WOM call per roster member, so this is the most expensive thing the Worker does. It runs in
  // the background, one at a time, with starts at least 700ms apart; results are cached for hours
  // (see SEASONAL_ANALYTICS_CACHE_TTL_MS) and a closed window's gains for a week.
  const pacer = createWomPacer(700);
  const womResults = await mapWithConcurrency(rosterEntries, 1, (member) =>
    fetchSeasonalWomGained(member.rsn, startIso, endIso, env, pacer),
  );

  const kcByBoss = new Map();
  const kcByPlayer = [];
  const kcByTeam = { team_a: 0, team_b: 0 };
  const ehbByTeam = { team_a: 0, team_b: 0 };
  const ehbPlayers = [];
  let totalKills = 0;
  let totalEhb = 0;
  let participated = 0;
  let womTracked = 0;
  rosterEntries.forEach((member, idx) => {
    const gained = womResults[idx];
    if (!gained) return;
    womTracked += 1;
    let playerKills = 0;
    for (const [metric, kills] of Object.entries(gained.bosses)) {
      totalKills += kills;
      playerKills += kills;
      if (member.team_id === 'team_a' || member.team_id === 'team_b')
        kcByTeam[member.team_id] += kills;
      if (!kcByBoss.has(metric)) {
        const type = classifySeasonalBossType(metric);
        kcByBoss.set(metric, {
          metric,
          name: titleizeWomMetric(metric),
          kills: 0,
          is_raid: type === 'raid',
          type,
        });
      }
      kcByBoss.get(metric).kills += kills;
    }
    // Include 0-kill members so the kill leaderboard covers the full WOM-tracked roster.
    kcByPlayer.push({ rsn: member.rsn, team_id: member.team_id, kills: playerKills });
    totalEhb += gained.ehb;
    if (member.team_id === 'team_a' || member.team_id === 'team_b')
      ehbByTeam[member.team_id] += gained.ehb;
    ehbPlayers.push({
      rsn: member.rsn,
      team_id: member.team_id,
      ehb: Number(gained.ehb.toFixed(3)),
    });
    if (gained.ehb >= 0.05) participated += 1;
  });

  const bossList = [...kcByBoss.values()].sort((a, b) => b.kills - a.kills);
  const round1 = (n) => Number(Number(n || 0).toFixed(1));

  return {
    meta: {
      event_id: event.id,
      event_name: runtimeEvent.name,
      window_start: startIso,
      window_end: endIso,
      generated_at: new Date().toISOString(),
      roster_count: rosterEntries.length,
      wom_tracked: womTracked,
      team_labels: teamLabels,
    },
    teams: [
      {
        team_id: 'team_a',
        label: teamLabels.team_a,
        roster: rosterEntries.filter((r) => r.team_id === 'team_a').length,
        drops: teamAgg.team_a.count,
        damage: teamAgg.team_a.damage,
        kills: kcByTeam.team_a,
        ehb: round1(ehbByTeam.team_a),
      },
      {
        team_id: 'team_b',
        label: teamLabels.team_b,
        roster: rosterEntries.filter((r) => r.team_id === 'team_b').length,
        drops: teamAgg.team_b.count,
        damage: teamAgg.team_b.damage,
        kills: kcByTeam.team_b,
        ehb: round1(ehbByTeam.team_b),
      },
    ],
    drops: {
      approved,
      pending,
      total_damage: teamAgg.team_a.damage + teamAgg.team_b.damage,
      by_item: [...byItem.values()].sort((a, b) => b.count - a.count),
      by_boss: [...byBoss.values()].sort((a, b) => b.count - a.count),
      by_player: [...byPlayer.values()].sort((a, b) => b.count - a.count),
    },
    kc: {
      total_kills: totalKills,
      by_boss: bossList,
      raids: bossList.filter((b) => b.is_raid),
      by_player: kcByPlayer.sort((a, b) => b.kills - a.kills),
      by_team: kcByTeam,
    },
    ehb: {
      total_gained: round1(totalEhb),
      by_team: { team_a: round1(ehbByTeam.team_a), team_b: round1(ehbByTeam.team_b) },
      participated,
      wom_tracked: womTracked,
      by_player: ehbPlayers.sort((a, b) => b.ehb - a.ehb),
    },
  };
}

/**
 * Enriches sheet roster entries with Discord/clan identity: display name, clan rank, avatar, and a
 * prospect flag. Cross-references clan_members (EVENT_TRACK_DB) and the users/rbac tables
 * (AUTH_DB) by RSN and Discord id. All lookups are non-fatal, degrading to the base entry.
 *
 * @param {Array<object>} rosterRows Roster entries (each with at least an rsn).
 * @param {D1Database} db The EVENT_TRACK_DB binding.
 * @param {Record<string, any>} env Worker env (provides AUTH_DB).
 * @returns {Promise<Array<object>>} Roster entries with identity fields merged in.
 */
async function enrichRosterMembers(rosterRows, db, env) {
  const clanRows = await db
    .prepare('SELECT discord_id, rsn, display_name, rank FROM clan_members WHERE is_active = 1')
    .all()
    .catch(() => ({ results: [] }));
  const authRows = await env.AUTH_DB.prepare(
    'SELECT discord_id, username, global_name, avatar, rsn FROM users WHERE is_banned = 0',
  )
    .all()
    .catch(() => ({ results: [] }));
  // Prospects are tracked via the `prospect` RBAC role (not clan_members.rank), so pull the
  // full set once and flag matching roster members below. Non-fatal on failure.
  const prospectRows = await env.AUTH_DB.prepare(
    "SELECT discord_id FROM rbac_user_roles WHERE role_id = 'prospect'",
  )
    .all()
    .catch(() => ({ results: [] }));
  const prospectDiscordIds = new Set(
    (prospectRows.results || []).map((row) => String(row?.discord_id || '').trim()).filter(Boolean),
  );

  const clanByRsn = new Map();
  for (const row of clanRows.results || []) {
    const key = normalizeRsnKey(row?.rsn);
    if (key) clanByRsn.set(key, row);
  }
  const authByDiscord = new Map();
  const authByRsn = new Map();
  for (const row of authRows.results || []) {
    if (row?.discord_id) authByDiscord.set(String(row.discord_id), row);
    const key = normalizeRsnKey(row?.rsn);
    if (key) authByRsn.set(key, row);
  }

  return (rosterRows || []).map((entry) => {
    const rsnKey = normalizeRsnKey(entry.rsn);
    const clan = rsnKey ? clanByRsn.get(rsnKey) : null;
    const auth = clan?.discord_id
      ? authByDiscord.get(String(clan.discord_id)) || (rsnKey ? authByRsn.get(rsnKey) : null)
      : rsnKey
        ? authByRsn.get(rsnKey)
        : null;
    const discordId = String(clan?.discord_id || auth?.discord_id || '').trim() || null;
    return {
      ...entry,
      discord_id: discordId,
      display_name:
        String(
          clan?.display_name || auth?.global_name || auth?.username || entry.rsn || '',
        ).trim() || null,
      clan_rank: String(clan?.rank || '').trim() || null,
      avatar: String(auth?.avatar || '').trim() || null,
      global_name: String(auth?.global_name || '').trim() || null,
      username: String(auth?.username || '').trim() || null,
      is_prospect: discordId ? prospectDiscordIds.has(discordId) : false,
    };
  });
}

/**
 * Best-effort mirror of a submission to the event's write webhook (Apps Script). Resolves the
 * destination tab and secret, posts the payload, and interprets both the HTTP status and an Apps
 * Script { ok, statusCode } body to decide success. Never throws — always returns a result summary.
 *
 * @param {object} event Active seasonal event row (provides sheet_write_webhook).
 * @param {object} payload Submission payload to mirror.
 * @returns {Promise<{attempted: boolean, ok: boolean, [key: string]: any}>} Mirror outcome summary.
 */
async function maybeMirrorToSheet(event, payload) {
  const webhook = String(event?.sheet_write_webhook || '').trim();
  if (!webhook) return { attempted: false, ok: false, reason: 'webhook_not_configured' };
  try {
    const sheetConfig = await fetchSheetEventConfig(event).catch(() => null);
    const webhookUrl = buildWebhookUrlWithSecret(webhook, sheetConfig);
    const resolvedTab = resolveMirrorSheetTab(event, payload, sheetConfig);
    const outboundPayload = {
      ...(payload || {}),
      sheet_tab: resolvedTab,
      tab: resolvedTab,
      tab_name: resolvedTab,
      target_tab: resolvedTab,
      // Common Apps Script conventions; harmless if unused.
      append: true,
      mode: 'append',
    };
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(outboundPayload),
    });
    const bodyText = await res.text().catch(() => '');
    let bodyJson = null;
    try {
      bodyJson = JSON.parse(bodyText);
    } catch {}
    const appOk = bodyJson && typeof bodyJson === 'object' ? bodyJson.ok !== false : true;
    const appStatus =
      bodyJson && typeof bodyJson === 'object' && Number.isFinite(Number(bodyJson.statusCode))
        ? Number(bodyJson.statusCode)
        : res.ok
          ? 200
          : res.status;
    const effectiveOk = Boolean(res.ok && appOk && appStatus < 400);
    if (!effectiveOk) {
      console.warn(
        `Seasonal sheet mirror failed: http=${res.status} appStatus=${appStatus} tab=${resolvedTab} response=${String(bodyText || '').slice(0, 400)}`,
      );
    }
    return {
      attempted: true,
      ok: effectiveOk,
      status: res.status,
      app_status: appStatus,
      tab: resolvedTab,
      webhook_url: webhookUrl,
      response_body_preview: String(bodyText || '').slice(0, 300),
    };
  } catch {
    // Mirror is best-effort; primary flow should continue.
    return { attempted: true, ok: false, reason: 'network_or_runtime_error' };
  }
}

/**
 * Handle clan routes
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @param {{ waitUntil?: (p: Promise<unknown>) => void }} [ctx] Worker execution context, used to keep
 *   background sheet revalidations alive (stale-while-revalidate).
 * @returns {Promise<Response|null>}
 */
export async function handleClanRoutes(request, env, url, ctx) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  // Record the execution context + env so background sheet revalidations can outlive the response
  // and the sheet reader can reach the D1 mirror.
  setSheetFetchContext(ctx, env);

  // The seasonal visibility gate is the hottest public read on this API: the
  // site asks for it on first paint, for every visitor. Answer a cache hit
  // before ensureClanTables, because that DDL pass costs well over a second
  // on a cold isolate and a crowd spreads across many isolates. A miss falls
  // through and takes the normal path below.
  if (method === 'GET' && url.pathname === SEASONAL_VISIBILITY_PATH) {
    const hit = await caches.default.match(seasonalVisibilityCacheKey());
    if (hit) {
      const fromCache = new Response(hit.body, hit);
      fromCache.headers.set('X-Cache', 'hit');
      return fromCache;
    }
  }

  // Ensure tables exist (memoized once per isolate — never run the DDL flood per request).
  await ensureClanTables(db);

  if (
    url.pathname === '/clan/homepage-slides' ||
    url.pathname.startsWith('/clan/homepage-slides/')
  ) {
    return (await handleHomepageSlideRoutes(request, env, url)) ?? error('Not found', 404);
  }
  if (url.pathname.startsWith('/clan/seasonal-event/delve/')) {
    return (await handleDelveRoutes(request, env, url)) ?? error('Not found', 404);
  }
  if (url.pathname.startsWith('/clan/seasonal-event/signups')) {
    return (await handleSeasonalSignupRoutes(request, env, url)) ?? error('Not found', 404);
  }
  if (url.pathname.startsWith('/clan/drop-inbox')) {
    return handleDropInboxRoutes(request, env, url);
  }
  if (url.pathname.startsWith('/clan/drop-catalog')) {
    return handleDropCatalogRoutes(request, env, url);
  }

  // =========================================================================
  // SUGGESTION BOX
  // =========================================================================

  // POST /clan/suggestions - Member-submitted website suggestion.
  // Access: any authenticated member (the form lives behind login). The suggestion is archived to
  // D1 first (so a webhook outage never drops it) and then relayed to a Discord webhook when one is
  // configured via the Web Admin console. When `anonymous` is set, the submitter identity is stored
  // as null and shown as "Anonymous" in Discord.
  if (method === 'POST' && url.pathname === '/clan/suggestions') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    let body;
    try {
      body = await request.json();
    } catch {
      return error('Invalid JSON body', 400);
    }

    // Discord embed field values cap at 1024 chars; keep the stored message aligned so what we
    // archive matches what we post.
    const MAX_MESSAGE_LEN = 1024;
    const MAX_CATEGORY_LEN = 60;
    const message = String(body?.message || '').trim();
    if (!message) return error('Suggestion message is required', 400);
    if (message.length > MAX_MESSAGE_LEN) {
      return error(`Suggestion is too long (max ${MAX_MESSAGE_LEN} characters).`, 400);
    }
    const category =
      String(body?.category || '')
        .trim()
        .slice(0, MAX_CATEGORY_LEN) || 'Other';
    const isAnonymous = body?.anonymous === true;

    const submitterRsn = String(user.rsn || '').trim() || null;
    const submitterName = String(user.global_name || user.username || '').trim() || 'Unknown';

    const suggestionId = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    // Archive first (best-effort) so a webhook outage never loses the suggestion.
    try {
      await db
        .prepare(
          `INSERT INTO clan_suggestions (id, discord_id, rsn, category, message, is_anonymous, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .bind(
          suggestionId,
          isAnonymous ? null : String(user.discord_id),
          isAnonymous ? null : submitterRsn,
          category,
          message,
          isAnonymous ? 1 : 0,
          createdAt,
        )
        .run();
    } catch (archiveError) {
      console.warn(`Suggestion archive failed (non-fatal): ${String(archiveError).slice(0, 300)}`);
    }

    // Relay to Discord when a webhook is configured (Web Admin console). Non-fatal.
    const webhookRow = await db
      .prepare(`SELECT value FROM clan_app_config WHERE key = 'suggestion_discord_webhook_url'`)
      .first()
      .catch(() => null);
    const webhookUrl = String(webhookRow?.value || '').trim();
    if (webhookUrl) {
      const logoUrl = String(
        env.IRONFORGED_LOGO_URL || `https://${siteHosts(env).site}/ironforged-icon.gif`,
      ).trim();
      const submitterLabel = isAnonymous
        ? 'Anonymous'
        : submitterRsn
          ? `${submitterName} (${submitterRsn})`
          : submitterName;
      const embed = {
        title: 'New Website Suggestion',
        color: 0xf59e0b,
        author: { name: 'Iron Forged • Suggestion Box', ...(logoUrl ? { icon_url: logoUrl } : {}) },
        fields: [
          { name: 'Category', value: category.slice(0, 256) || 'Other', inline: true },
          { name: 'From', value: submitterLabel.slice(0, 256), inline: true },
          { name: 'Suggestion', value: message.slice(0, 1024), inline: false },
        ],
        footer: { text: `Suggestion ${suggestionId}`.slice(0, 2048) },
        timestamp: createdAt,
      };
      try {
        await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ embeds: [embed] }),
        });
      } catch (webhookError) {
        console.warn(
          `Suggestion webhook failed (non-fatal): ${String(webhookError).slice(0, 300)}`,
        );
      }
    }

    return json({ success: true, id: suggestionId });
  }

  // GET/PUT /clan/app-config/suggestion-webhook - Read/update the suggestion Discord webhook URL.
  // Access: Web Admin only (super admin, or the developer/super_admin role) to mirror the frontend
  // staff.web-admin gate. Stored in the generic clan_app_config key/value table.
  if (
    (method === 'GET' || method === 'PUT') &&
    url.pathname === '/clan/app-config/suggestion-webhook'
  ) {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const roles = await getUserRoles(user.discord_id, env);
    const roleNames = new Set((roles || []).map((r) => String(r.name || '').toLowerCase()));
    const isWebAdmin =
      isSuperAdmin(user.discord_id, env) ||
      roleNames.has('developer') ||
      roleNames.has('super_admin');
    if (!isWebAdmin) return error('Forbidden', 403);

    const CONFIG_KEY = 'suggestion_discord_webhook_url';

    if (method === 'GET') {
      const row = await db
        .prepare('SELECT value FROM clan_app_config WHERE key = ?')
        .bind(CONFIG_KEY)
        .first()
        .catch(() => null);
      return json({ url: String(row?.value || '') });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return error('Invalid JSON body', 400);
    }
    const nextUrl = String(body?.url || '').trim();
    // Allow clearing (empty disables the relay). Otherwise require a plausible Discord webhook URL.
    if (
      nextUrl &&
      !/^https:\/\/(canary\.|ptb\.)?discord(app)?\.com\/api\/webhooks\//i.test(nextUrl)
    ) {
      return error('Enter a valid Discord webhook URL (or leave blank to disable).', 400);
    }
    await db
      .prepare(
        `INSERT INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      )
      .bind(CONFIG_KEY, nextUrl)
      .run();
    return json({ success: true, url: nextUrl });
  }

  // =========================================================================
  // CLAN MEMBERS
  // =========================================================================

  // GET /clan/members - List clan members
  // is_seasonal_team_member is included so this read gate matches the roster write gate
  // (canManageSeasonalIntegration): seasonal staff who may edit /clan/seasonal-event/teams can
  // pick from real members instead of typing RSNs. This returns the full active clan_members row
  // (discord_id, notes, join_date, rank), not just RSNs.
  if (method === 'GET' && url.pathname === '/clan/members') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (
      !isSuperAdmin(user.discord_id, env) &&
      !permissions.includes('manage_users') &&
      !permissions.includes('view_admin') &&
      !permissions.includes('manage_osrs') &&
      !permissions.includes('is_seasonal_team_member')
    ) {
      return error('Forbidden', 403);
    }

    const { results: members } = await db
      .prepare('SELECT * FROM clan_members WHERE is_active = 1 ORDER BY rsn')
      .all();

    return json({ members: members || [] });
  }

  // POST /clan/resolve-rsns - Resolve a batch of RSNs to their Discord identity.
  // Used by the staff Weekly Recap tool to turn WOM leaderboard RSNs into Discord usernames.
  // Access: events team and brigadier+, the same gate as the Weekly Recap page (it returns Discord ids).
  if (method === 'POST' && url.pathname === '/clan/resolve-rsns') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasEventsPhotoAccess(user, env))) return error('Forbidden', 403);

    let body;
    try {
      body = await request.json();
    } catch {
      return error('Invalid JSON body', 400);
    }

    // Cap the batch so a caller can't request an unbounded cross-DB join.
    const MAX_RSNS = 200;
    const rawList = Array.isArray(body?.rsns) ? body.rsns.slice(0, MAX_RSNS) : [];
    const requestedKeys = new Set();
    for (const raw of rawList) {
      const key = normalizeRsnKey(raw);
      if (key) requestedKeys.add(key);
    }
    if (requestedKeys.size === 0) return json({ map: {} });

    // clan_members (EVENT_TRACK_DB) is the canonical RSN->discord bridge; users (AUTH_DB) carries the
    // Discord username/global name. Mirror enrichRosterMembers' resolution so results stay consistent.
    const [clanRes, authRes] = await Promise.all([
      db
        .prepare('SELECT discord_id, rsn, display_name FROM clan_members WHERE is_active = 1')
        .all()
        .catch(() => ({ results: [] })),
      env.AUTH_DB.prepare(
        'SELECT discord_id, username, global_name, rsn FROM users WHERE is_banned = 0',
      )
        .all()
        .catch(() => ({ results: [] })),
    ]);

    const authByDiscord = new Map();
    const authByRsn = new Map();
    for (const row of authRes.results || []) {
      if (row?.discord_id) authByDiscord.set(String(row.discord_id), row);
      const key = normalizeRsnKey(row?.rsn);
      if (key) authByRsn.set(key, row);
    }
    const clanByRsn = new Map();
    for (const row of clanRes.results || []) {
      const key = normalizeRsnKey(row?.rsn);
      if (key) clanByRsn.set(key, row);
    }

    const map = {};
    for (const key of requestedKeys) {
      const clan = clanByRsn.get(key) || null;
      const auth = clan?.discord_id
        ? authByDiscord.get(String(clan.discord_id)) || authByRsn.get(key)
        : authByRsn.get(key);
      if (!clan && !auth) continue;
      const discordId = String(clan?.discord_id || auth?.discord_id || '').trim() || null;
      const username = String(auth?.username || '').trim() || null;
      const globalName = String(auth?.global_name || '').trim() || null;
      const displayName = String(clan?.display_name || globalName || username || '').trim() || null;
      // Key by normalized RSN so the client can look up by the same normalization it sent.
      map[key] = {
        discord_id: discordId,
        username,
        global_name: globalName,
        display_name: displayName,
      };
    }

    return json({ map });
  }

  // GET /clan/member/:discordId - Get member by Discord ID
  if (method === 'GET' && url.pathname.match(/^\/clan\/member\/\d{17,20}$/)) {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    const discordId = url.pathname.split('/').pop();
    const canReadOtherMembers =
      isSuperAdmin(user.discord_id, env) ||
      permissions.includes('manage_users') ||
      permissions.includes('view_admin') ||
      permissions.includes('manage_osrs');
    if (!canReadOtherMembers && String(user.discord_id) !== String(discordId)) {
      return error('Forbidden', 403);
    }

    const member = await db
      .prepare('SELECT * FROM clan_members WHERE discord_id = ?')
      .bind(discordId)
      .first();

    if (!member) {
      return error('Member not found', 404);
    }

    return json({ member });
  }

  // POST /clan/members - Add/update clan member
  if (method === 'POST' && url.pathname === '/clan/members') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const permissions = await getUserPermissions(user.discord_id, env);
    if (!isSuperAdmin(user.discord_id, env) && !permissions.includes('manage_users')) {
      return error('Forbidden', 403);
    }

    const body = await request.json();
    const { discord_id, rsn, display_name, rank } = body;

    if (!rsn) {
      return error('rsn is required');
    }

    await db
      .prepare(
        `
      INSERT INTO clan_members (discord_id, rsn, display_name, rank, created_at, updated_at)
      VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(discord_id) DO UPDATE SET
        rsn = excluded.rsn,
        display_name = COALESCE(excluded.display_name, display_name),
        rank = COALESCE(excluded.rank, rank),
        updated_at = datetime('now')
    `,
      )
      .bind(discord_id || null, rsn, display_name || rsn, rank || null)
      .run();

    return json({ success: true });
  }

  // =========================================================================
  // SEASONAL EVENT
  // =========================================================================

  // GET /clan/seasonal-event/config - current event config for UI/admin
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/config') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ event: null, teams: [], milestones: [], drop_values: [] });
    const sheetEventConfig = await fetchSheetEventConfig(event).catch(() => null);
    const runtimeEvent = mergeEventWithSheetRuntime(event, sheetEventConfig);

    // Satellite D1 tables (teams/milestones/abilities/etc.) were removed; live config lives on
    // seasonal_events + Google Sheets. Keep empty arrays for older admin clients.
    return json({
      event: runtimeEvent,
      sheet_config: {
        event_id: String(event.id || ''),
        sheet_id: String(event.sheet_id || ''),
        sheet_tab_scoreboard: String(event.sheet_tab_scoreboard || 'scoreboard'),
        sheet_tab_plugin_submissions: String(
          event.sheet_tab_plugin_submissions || 'submissions_plugin',
        ),
        sheet_tab_manual_submissions: String(
          event.sheet_tab_manual_submissions || 'submissions_manual',
        ),
        sheet_tab_event_config: String(event.sheet_tab_event_config || 'event_config'),
        sheet_tab_drop_values: String(event.sheet_tab_drop_values || 'drop_values'),
        sheet_tab_greenlog_requirements: String(
          event.sheet_tab_greenlog_requirements || 'greenlog_requirements',
        ),
        sheet_write_webhook: String(event.sheet_write_webhook || ''),
      },
      sheet_event_config: sheetEventConfig
        ? {
            event_id: sheetEventConfig.event_id,
            event_name: sheetEventConfig.event_name,
            event_start: sheetEventConfig.event_start,
            event_end: sheetEventConfig.event_end,
            event_start_iso: sheetEventConfig.event_start_iso,
            event_end_iso: sheetEventConfig.event_end_iso,
            status: sheetEventConfig.status,
            plugin_keyword: sheetEventConfig.plugin_keyword,
            titan_max_hp: sheetEventConfig.titan_max_hp,
            captains_per_team: sheetEventConfig.captains_per_team,
            daily_damage_cap_per_player: sheetEventConfig.daily_damage_cap_per_player,
            greenlog_default_bonus_damage: sheetEventConfig.greenlog_default_bonus_damage,
            enable_greenlog_bonus: sheetEventConfig.enable_greenlog_bonus,
            repeat_diminishing: Array.isArray(sheetEventConfig.repeat_diminishing)
              ? sheetEventConfig.repeat_diminishing
              : [],
            event_passphrase_configured: !!sheetEventConfig.event_passphrase,
          }
        : null,
      teams: [],
      team_members: [],
      milestones: [],
      drop_values: [],
      repeat_diminishing: parseRepeatDiminishing(runtimeEvent.repeat_diminishing_json),
      captain_abilities: [],
      ingest_keys: [],
      greenlog_requirements: [],
      greenlog_bonus: {
        enabled: Number(runtimeEvent.enable_greenlog_bonus || 0) === 1,
        default_bonus_damage: Number(runtimeEvent.greenlog_default_bonus_damage || 5000),
      },
    });
  }

  // GET /clan/seasonal-event/teams - staff view of the plugin team roster.
  // Same payload the plugin reads from GET /plugins/seasonal/teams, so staff tooling and the
  // plugin can never disagree about what is published.
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/teams') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }
    const result = await getPluginTeamsResponse(env, url.searchParams.get('event_id'));
    return json(result.body, result.status);
  }

  // PUT /clan/seasonal-event/teams - publish the team roster the plugin syncs (admin).
  // Replaces the whole roster for the event; the plugin treats the response as authoritative
  // and clears slots beyond the returned count, so a partial merge here would strand members.
  if (method === 'PUT' && url.pathname === '/clan/seasonal-event/teams') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    const body = await request.json().catch(() => ({}));
    const { eventId } = await resolveRosterEventId(
      env,
      body?.event_id ?? url.searchParams.get('event_id'),
    );
    if (!eventId) return error('No active seasonal event config found', 404);

    const result = await saveSeasonalTeams(db, eventId, body?.teams);
    if (!result.ok) {
      return json({ error: 'Invalid team roster', details: result.errors }, 400);
    }

    await auditUser(
      env,
      user,
      'seasonal_teams_publish',
      { event_id: eventId, team_count: result.teams.length },
      request,
    );
    return json({ success: true, event_id: eventId, teams: result.teams });
  }

  // GET /clan/seasonal-event/visibility - public visibility scope for seasonal page.
  // Also exposes event_ended (HP hit 0) so the frontend can unlock the Results tab for clan
  // members without needing admiral-gated /state first.
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/visibility') {
    // Every visitor gets this same answer and the app asks for it on first
    // paint, so it sat on the critical path at well over a second of D1 for
    // each of them. The value changes when staff publish or end a season, so
    // a short edge cache costs nothing and takes a seasonal-night crowd down
    // to a handful of origin reads. The PUT below purges it.
    const cache = caches.default;
    const cacheKey = seasonalVisibilityCacheKey();

    const event = await getActiveSeasonalEvent(db);
    const normalizedScope = normalizeSeasonalVisibilityScope(event?.seasonal_visibility_scope);
    const ended = await resolveSeasonalEventEndedByHp(event, db);
    const response = json({
      visibility_scope: normalizedScope,
      event_ended: ended,
      ended,
      event_type: event?.event_type || 'titan',
      // Whether the active event takes website sign-ups; the navbar only offers sign-ups when it does.
      signups: Boolean(event?.signups_open_at),
    });
    response.headers.set('Cache-Control', 'public, max-age=60');
    response.headers.set('X-Cache', ctx ? 'miss' : 'no-ctx');
    if (ctx) {
      // put() rejects some responses outright; surface that instead of
      // silently never caching.
      ctx.waitUntil(
        cache
          .put(cacheKey, response.clone())
          .catch((err) => console.error('visibility cache.put failed', err?.message ?? err)),
      );
    }
    return response;
  }

  // PUT /clan/seasonal-event/visibility - update seasonal visibility scope (admin)
  if (method === 'PUT' && url.pathname === '/clan/seasonal-event/visibility') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    // Staff just changed it; drop the cached copy so the site does not serve
    // a stale scope for up to a minute.
    await caches.default.delete(seasonalVisibilityCacheKey());

    const body = await request.json();
    const visibilityScopeRaw = String(body?.visibility_scope || '')
      .trim()
      .toLowerCase();
    const visibilityScope = visibilityScopeRaw === 'admiral' ? 'admiral' : 'member';
    const event = await getActiveSeasonalEvent(db);
    if (!event?.id) return error('No active seasonal event config found', 404);

    await db
      .prepare(
        `
      UPDATE seasonal_events
      SET seasonal_visibility_scope = ?, updated_at = datetime('now')
      WHERE id = ?
    `,
      )
      .bind(visibilityScope, event.id)
      .run();

    await auditUser(
      env,
      user,
      'seasonal_visibility_update',
      { event_id: event.id, visibility_scope: visibilityScope },
      request,
    );
    return json({ success: true, visibility_scope: visibilityScope });
  }

  // GET /clan/seasonal-event/submission-target - where Submit Drop submissions are routed (admin)
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/submission-target') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }
    const config = await loadDropInboxConfig(db);
    return json({
      submission_target: config.submission_target,
      discord_webhook_url: config.discord_webhook_url,
      sheet_webhook_url: config.sheet_webhook_url,
      api_url: config.api_url,
      log_webhook_url: config.log_webhook_url,
      passphrase: config.passphrase,
      plugin_keyword: config.plugin_keyword,
      seasonal_event_id: config.seasonal_event_id,
      seasonal_event_passphrase: config.seasonal_event_passphrase,
    });
  }

  // PUT /clan/seasonal-event/submission-target - update the drop submission destination + URLs (admin)
  if (method === 'PUT' && url.pathname === '/clan/seasonal-event/submission-target') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    const body = await request.json().catch(() => ({}));
    const config = await saveDropInboxConfig(db, {
      submission_target: body?.submission_target,
      discord_webhook_url: body?.discord_webhook_url,
      sheet_webhook_url: body?.sheet_webhook_url,
      api_url: body?.api_url,
      log_webhook_url: body?.log_webhook_url,
      passphrase: body?.passphrase,
      plugin_keyword: body?.plugin_keyword,
      seasonal_event_id: body?.seasonal_event_id,
      seasonal_event_passphrase: body?.seasonal_event_passphrase,
    });

    await auditUser(
      env,
      user,
      'seasonal_submission_target_update',
      { submission_target: config.submission_target },
      request,
    );
    return json({
      success: true,
      submission_target: config.submission_target,
      discord_webhook_url: config.discord_webhook_url,
      sheet_webhook_url: config.sheet_webhook_url,
      api_url: config.api_url,
      log_webhook_url: config.log_webhook_url,
      passphrase: config.passphrase,
      plugin_keyword: config.plugin_keyword,
      seasonal_event_id: config.seasonal_event_id,
      seasonal_event_passphrase: config.seasonal_event_passphrase,
    });
  }

  // PUT /clan/seasonal-event/config - upsert event config (admin)
  if (method === 'PUT' && url.pathname === '/clan/seasonal-event/config') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    const body = await request.json();
    const event = body?.event || {};
    // Nested satellite arrays (teams/milestones/abilities/etc.) are ignored — sheet is SoT.
    const greenlogBonus = body?.greenlog_bonus || {};
    const antiAbuse = body?.anti_abuse || {};
    const sheetConfig = body?.sheet_config || {};
    const resolvedEventId = String(sheetConfig.event_id || event.id || '').trim();
    const existingEvent = resolvedEventId
      ? await db.prepare('SELECT * FROM seasonal_events WHERE id = ?').bind(resolvedEventId).first()
      : null;
    const nowIso = new Date().toISOString();
    const defaultEndsAtIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const resolvedEventName = String(
      event.name || existingEvent?.name || `Seasonal Event ${resolvedEventId || 'draft'}`,
    ).trim();
    const resolvedEventStartsAt = String(
      event.starts_at || existingEvent?.starts_at || nowIso,
    ).trim();
    const resolvedEventEndsAt = String(
      event.ends_at || existingEvent?.ends_at || defaultEndsAtIso,
    ).trim();

    if (!resolvedEventId) {
      return error('event.id (or sheet_config.event_id) is required');
    }

    const titanMaxHp = Number(event.titan_max_hp || 1000000);
    const repeatDiminishingJson = JSON.stringify(
      Array.isArray(antiAbuse.repeat_diminishing) ? antiAbuse.repeat_diminishing : [],
    );
    const dailyCap =
      antiAbuse.daily_damage_cap_per_player != null
        ? Number(antiAbuse.daily_damage_cap_per_player)
        : null;
    const captainsPerTeam = Number(event.captains_per_team || 0);
    const enableGreenlogBonus =
      greenlogBonus.enabled != null
        ? greenlogBonus.enabled
          ? 1
          : 0
        : event.enable_greenlog_bonus
          ? 1
          : 0;
    const greenlogDefaultBonusDamage = Number(
      greenlogBonus.default_bonus_damage ?? event.greenlog_default_bonus_damage ?? 5000,
    );
    const pluginKeyword =
      String(event.plugin_keyword || 'if_event_list_rl_v1').trim() || 'if_event_list_rl_v1';
    const visibilityScopeRaw = String(
      event.seasonal_visibility_scope || existingEvent?.seasonal_visibility_scope || 'member',
    )
      .trim()
      .toLowerCase();
    const seasonalVisibilityScope = visibilityScopeRaw === 'admiral' ? 'admiral' : 'member';
    const eventType = ['titan', 'delve'].includes(event.event_type)
      ? event.event_type
      : existingEvent?.event_type || 'titan';

    // Delve board size: validated up front so a bad value saves nothing. Changing it clears generated
    // boards (every row pool must then match the new column count) and is refused once the event starts.
    let boardSize = null;
    if (event.board_rows != null || event.board_cols != null) {
      const rows = Number(event.board_rows ?? existingEvent?.board_rows ?? DELVE_ROWS);
      const cols = Number(event.board_cols ?? existingEvent?.board_cols ?? DELVE_COLS);
      const [rMin, rMax] = DELVE_LIMITS.rows;
      const [cMin, cMax] = DELVE_LIMITS.cols;
      if (!Number.isInteger(rows) || rows < rMin || rows > rMax)
        return error(`board_rows must be ${rMin}-${rMax}`, 400);
      if (!Number.isInteger(cols) || cols < cMin || cols > cMax)
        return error(`board_cols must be ${cMin}-${cMax}`, 400);
      const curRows = Number(existingEvent?.board_rows) || DELVE_ROWS;
      const curCols = Number(existingEvent?.board_cols) || DELVE_COLS;
      if (rows !== curRows || cols !== curCols) {
        const startMs = Date.parse(String(existingEvent?.starts_at ?? ''));
        const started = existingEvent && (!Number.isFinite(startMs) || startMs <= Date.now());
        if (started && env.ENVIRONMENT !== 'staging')
          return error('Board size is locked once the event starts', 409);
      }
      boardSize = { rows, cols, changed: rows !== curRows || cols !== curCols };
    }
    // Sign-up window and entry cost: validated up front; omitted fields keep their stored values.
    const signupSets = [];
    for (const k of ['signups_open_at', 'signups_close_at']) {
      if (event[k] === undefined) continue;
      if (event[k] !== null && !Number.isFinite(Date.parse(event[k])))
        return error(`${k} must be an ISO date`, 400);
      signupSets.push([k, event[k]]);
    }
    const signupOpen =
      event.signups_open_at !== undefined ? event.signups_open_at : existingEvent?.signups_open_at;
    const signupClose =
      event.signups_close_at !== undefined
        ? event.signups_close_at
        : existingEvent?.signups_close_at;
    if (signupOpen && signupClose && Date.parse(signupClose) <= Date.parse(signupOpen)) {
      return error('signups_close_at must be after signups_open_at', 400);
    }
    if (event.entry_cost_ingots !== undefined) {
      const c = event.entry_cost_ingots;
      if (c !== null && (!Number.isInteger(c) || c < 0))
        return error('entry_cost_ingots must be a non-negative integer', 400);
      signupSets.push(['entry_cost_ingots', c]);
    }
    const sheetId = String(sheetConfig.sheet_id || event.sheet_id || '').trim() || null;
    const sheetTabScoreboard =
      String(
        sheetConfig.sheet_tab_scoreboard || event.sheet_tab_scoreboard || 'scoreboard',
      ).trim() || 'scoreboard';
    const sheetTabPluginSubmissions =
      String(
        sheetConfig.sheet_tab_plugin_submissions ||
          event.sheet_tab_plugin_submissions ||
          'submissions_plugin',
      ).trim() || 'submissions_plugin';
    const sheetTabManualSubmissions =
      String(
        sheetConfig.sheet_tab_manual_submissions ||
          event.sheet_tab_manual_submissions ||
          'submissions_manual',
      ).trim() || 'submissions_manual';
    const sheetTabEventConfig =
      String(
        sheetConfig.sheet_tab_event_config || event.sheet_tab_event_config || 'event_config',
      ).trim() || 'event_config';
    const sheetTabDropValues =
      String(
        sheetConfig.sheet_tab_drop_values || event.sheet_tab_drop_values || 'drop_values',
      ).trim() || 'drop_values';
    const sheetTabGreenlogRequirements =
      String(
        sheetConfig.sheet_tab_greenlog_requirements ||
          event.sheet_tab_greenlog_requirements ||
          'greenlog_requirements',
      ).trim() || 'greenlog_requirements';
    const sheetWriteWebhook =
      String(sheetConfig.sheet_write_webhook || event.sheet_write_webhook || '').trim() || null;

    await db
      .prepare(
        `
      INSERT INTO seasonal_events (
        id, name, starts_at, ends_at, titan_max_hp, team_a_hp, team_b_hp, team_a_damage, team_b_damage,
        status, daily_damage_cap_per_player, repeat_diminishing_json, captains_per_team, enable_greenlog_bonus, greenlog_default_bonus_damage, plugin_keyword, seasonal_visibility_scope, sheet_id, sheet_tab_scoreboard, sheet_tab_plugin_submissions, sheet_tab_manual_submissions, sheet_tab_event_config, sheet_tab_drop_values, sheet_tab_greenlog_requirements, sheet_write_webhook, event_type, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        starts_at = excluded.starts_at,
        ends_at = excluded.ends_at,
        titan_max_hp = excluded.titan_max_hp,
        status = excluded.status,
        daily_damage_cap_per_player = excluded.daily_damage_cap_per_player,
        repeat_diminishing_json = excluded.repeat_diminishing_json,
        captains_per_team = excluded.captains_per_team,
        enable_greenlog_bonus = excluded.enable_greenlog_bonus,
        greenlog_default_bonus_damage = excluded.greenlog_default_bonus_damage,
        plugin_keyword = excluded.plugin_keyword,
        seasonal_visibility_scope = excluded.seasonal_visibility_scope,
        sheet_id = excluded.sheet_id,
        sheet_tab_scoreboard = excluded.sheet_tab_scoreboard,
        sheet_tab_plugin_submissions = excluded.sheet_tab_plugin_submissions,
        sheet_tab_manual_submissions = excluded.sheet_tab_manual_submissions,
        sheet_tab_event_config = excluded.sheet_tab_event_config,
        sheet_tab_drop_values = excluded.sheet_tab_drop_values,
        sheet_tab_greenlog_requirements = excluded.sheet_tab_greenlog_requirements,
        sheet_write_webhook = excluded.sheet_write_webhook,
        event_type = excluded.event_type,
        updated_at = datetime('now')
    `,
      )
      .bind(
        resolvedEventId,
        resolvedEventName,
        resolvedEventStartsAt,
        resolvedEventEndsAt,
        titanMaxHp,
        titanMaxHp,
        titanMaxHp,
        event.status || 'draft',
        dailyCap,
        repeatDiminishingJson,
        captainsPerTeam,
        enableGreenlogBonus,
        greenlogDefaultBonusDamage,
        pluginKeyword,
        seasonalVisibilityScope,
        sheetId,
        sheetTabScoreboard,
        sheetTabPluginSubmissions,
        sheetTabManualSubmissions,
        sheetTabEventConfig,
        sheetTabDropValues,
        sheetTabGreenlogRequirements,
        sheetWriteWebhook,
        eventType,
      )
      .run();

    if (signupSets.length) {
      await db
        .prepare(
          `UPDATE seasonal_events SET ${signupSets.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`,
        )
        .bind(...signupSets.map(([, v]) => v), resolvedEventId)
        .run();
    }

    if (boardSize) {
      await db
        .prepare('UPDATE seasonal_events SET board_rows = ?, board_cols = ? WHERE id = ?')
        .bind(boardSize.rows, boardSize.cols, resolvedEventId)
        .run();
      if (boardSize.changed)
        await db.prepare('DELETE FROM delve_boards WHERE event_id = ?').bind(resolvedEventId).run();
    }

    // The event save carries who can see it too; drop the edge-cached visibility answer so the site
    // doesn't serve the old scope for up to a minute (same as PUT /visibility).
    await caches.default.delete(seasonalVisibilityCacheKey());

    await auditUser(
      env,
      user,
      'seasonal_config_update',
      { event_id: resolvedEventId, event_name: resolvedEventName },
      request,
    );
    return json({ success: true, event_id: resolvedEventId });
  }

  // GET /clan/seasonal-event/state - public event scoreboard state
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/state') {
    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ event: null, teams: [], winner: null });
    const access = await requireSeasonalReadAccess(request, env, event, db);
    if (!access.allowed) return error(access.message, access.status);

    const [sheetScore, sheetEventConfig] = await Promise.all([
      fetchSheetScoreboard(event).catch(() => null),
      fetchSheetEventConfig(event).catch(() => null),
    ]);
    const runtimeEvent = mergeEventWithSheetRuntime(event, sheetEventConfig);
    const teamADmg = sheetScore
      ? Number(sheetScore.team_a_damage)
      : Number(runtimeEvent.team_a_damage);
    const teamBDmg = sheetScore
      ? Number(sheetScore.team_b_damage)
      : Number(runtimeEvent.team_b_damage);
    const safeDmgA = Number.isFinite(teamADmg) ? Math.max(0, teamADmg) : 0;
    const safeDmgB = Number.isFinite(teamBDmg) ? Math.max(0, teamBDmg) : 0;

    // Shared max-HP fallback: scoreboard titan_max_hp column if present, else the D1-configured
    // value, else 1M. Used when a titan has no explicit per-team starting health.
    const sheetMaxHp =
      sheetScore && Number(sheetScore.titan_max_hp) > 0 ? Number(sheetScore.titan_max_hp) : 0;
    const dbMaxHp = Number(runtimeEvent.titan_max_hp) > 0 ? Number(runtimeEvent.titan_max_hp) : 0;
    const fallbackMaxHp = sheetMaxHp || dbMaxHp || 1000000;

    // Per-titan starting health from the scoreboard's team_a/b_starting_health columns, each falling
    // back to the shared max when its column is absent.
    const teamAMaxHp =
      sheetScore && Number(sheetScore.team_a_starting_health) > 0
        ? Number(sheetScore.team_a_starting_health)
        : fallbackMaxHp;
    const teamBMaxHp =
      sheetScore && Number(sheetScore.team_b_starting_health) > 0
        ? Number(sheetScore.team_b_starting_health)
        : fallbackMaxHp;

    // Each titan's remaining HP is its own starting health minus the OPPOSING team's cumulative
    // damage (team A's drops damage team B's titan and vice versa — this matches the scoreboard's
    // team_x_hp convention and the winner check below). We derive it rather than trusting the sheet's
    // team_x_hp columns, which are hand-maintained formulas that silently drift when a max changes.
    const teamAHp = Math.max(0, Math.min(teamAMaxHp, teamAMaxHp - safeDmgB));
    const teamBHp = Math.max(0, Math.min(teamBMaxHp, teamBMaxHp - safeDmgA));
    // Kept for backward compatibility (older clients read a single titan_max_hp).
    const titanMaxHp = Math.max(teamAMaxHp, teamBMaxHp);
    const winner =
      String(sheetScore?.winner || '').trim() ||
      (teamAHp <= 0 ? 'team_b' : teamBHp <= 0 ? 'team_a' : null);

    return json({
      event: {
        id: runtimeEvent.id,
        name: runtimeEvent.name,
        status: String(sheetScore?.status || runtimeEvent.status),
        starts_at: runtimeEvent.starts_at,
        ends_at: runtimeEvent.ends_at,
        titan_max_hp: titanMaxHp,
        team_a_max_hp: teamAMaxHp,
        team_b_max_hp: teamBMaxHp,
        team_a_hp: teamAHp,
        team_b_hp: teamBHp,
        team_a_hp_pct: teamAMaxHp > 0 ? teamAHp / teamAMaxHp : 0,
        team_b_hp_pct: teamBMaxHp > 0 ? teamBHp / teamBMaxHp : 0,
        team_a_damage: teamADmg,
        team_b_damage: teamBDmg,
        greenlog_enabled: Number(runtimeEvent.enable_greenlog_bonus || 0) === 1,
        sheet_source: sheetScore ? 1 : 0,
        event_config_source: sheetEventConfig ? 1 : 0,
      },
      // Team labels come from the scoreboard tab (source of truth).
      teams: [
        { team_id: 'team_a', label: sheetScore?.team_a_label || 'Team A' },
        { team_id: 'team_b', label: sheetScore?.team_b_label || 'Team B' },
      ],
      milestones: [],
      milestone_awards: [],
      greenlog_awards: [],
      active_captain_abilities: [],
      winner,
    });
  }

  // GET /clan/seasonal-event/drop-catalog - boss/drop -> bonus damage reference (shared by both teams)
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/drop-catalog') {
    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ items: [] });
    const access = await requireSeasonalReadAccess(request, env, event, db);
    if (!access.allowed) return error(access.message, access.status);
    const items = await fetchSheetDropCatalog(event).catch(() => []);
    return json({ items });
  }

  // GET /clan/seasonal-event/roster - team roster from sheet (manual_roster is source of truth)
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/roster') {
    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ event_id: null, teams: [], viewer_team_id: null });
    const access = await requireSeasonalReadAccess(request, env, event, db);
    if (!access.allowed) return error(access.message, access.status);

    const sheetScore = await fetchSheetScoreboard(event).catch(() => null);
    const rawRoster = await fetchSheetManualRoster(event, sheetScore).catch(() => []);
    const roster = await enrichRosterMembers(rawRoster, db, env);
    const byTeam = { team_a: [], team_b: [] };
    for (const row of roster) {
      if (row.team_id === 'team_a' || row.team_id === 'team_b') byTeam[row.team_id].push(row);
    }

    const teamALabel = sheetScore?.team_a_label || 'Team A';
    const teamBLabel = sheetScore?.team_b_label || 'Team B';

    let viewerTeamId = null;
    const viewer = await getAuthUser(request, env);
    if (viewer) {
      const candidateRsns = await buildViewerRosterKeys(viewer, db);
      for (const entry of roster) {
        if (!rosterEntryMatchesViewer(entry, candidateRsns)) continue;
        viewerTeamId = entry.team_id;
        break;
      }
    }

    return json({
      event_id: event.id,
      teams: [
        { team_id: 'team_a', label: teamALabel, members: byTeam.team_a },
        { team_id: 'team_b', label: teamBLabel, members: byTeam.team_b },
      ],
      viewer_team_id: viewerTeamId,
    });
  }

  // GET /clan/seasonal-event/submissions/team - show all submissions for a team
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/submissions/team') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ event_id: null, team_id: null, submissions: [] });
    const access = await requireSeasonalReadAccess(request, env, event, db);
    if (!access.allowed) return error(access.message, access.status);

    const sheetScore = await fetchSheetScoreboard(event).catch(() => null);
    const [rawRoster, resourceRows] = await Promise.all([
      fetchSheetManualRoster(event, sheetScore).catch(() => []),
      fetchSheetTabWithFallback(event, ['_resources', 'resources']),
    ]);
    // Cross-team access (?team=team_a|team_b):
    // - admiral+ may request either team during the live event
    // - once the event has concluded, any seasonal reader may request either team (Results page)
    // Everyone else is limited to their own roster team.
    const requestedTeam = String(url.searchParams.get('team') || '').trim();
    const wantsSpecificTeam = requestedTeam === 'team_a' || requestedTeam === 'team_b';
    // Concluded = a titan reached 0 HP (same rule as Results access). Ignore ends_at.
    const eventConcluded = isSeasonalEventEndedByHp(event, sheetScore);
    let teamId;
    if (wantsSpecificTeam && (eventConcluded || (await viewerHasAdmiralPlusAccess(user, env)))) {
      teamId = requestedTeam;
    } else {
      const candidateRsns = await buildViewerRosterKeys(user, db);
      const rosterMatch = rawRoster.find((entry) => rosterEntryMatchesViewer(entry, candidateRsns));
      if (!rosterMatch?.team_id || !['team_a', 'team_b'].includes(rosterMatch.team_id)) {
        return error('You are not on a seasonal team roster', 403);
      }
      teamId = rosterMatch.team_id;
    }
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 2000), 1), 2000);

    // Source of truth is the per-team sheet tab (submissions_team_a / submissions_team_b).
    const resources = buildResourceImageLookup(resourceRows);
    const allSubmissions = await readTeamSheetSubmissions(event, teamId, resources);
    // Rows are appended oldest-first, so take the TAIL to return the most recent `limit`
    // submissions (a head slice would hide the newest ones once a team passes `limit` rows).
    const submissions = allSubmissions.slice(-limit);
    // Counts reflect the full set, not just the returned window.
    const counts = {
      approved: allSubmissions.filter((s) => s.reviewed_status === 'approved').length,
      pending: allSubmissions.filter((s) => s.reviewed_status !== 'approved').length,
    };
    return json({ event_id: event.id, team_id: teamId, submissions, counts });
  }

  // GET /clan/seasonal-event/analytics - aggregated boss/raid KC (WOM), drops, and EHB for the
  // whole event. Used by the member-facing post-event Results overview and the staff
  // "Seasonal Breakdown" tool. Heavy (one WOM /gained call per roster member), so the full
  // payload is cached in-isolate for a few minutes and shared across viewers.
  // Auth: signed-in + same seasonal visibility scope as /state (member or admiral+).
  // Pass ?refresh=1 to force a recompute (staff tools).
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/analytics') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ event: null });
    const access = await requireSeasonalReadAccess(request, env, event, db);
    if (!access.allowed) return error(access.message, access.status);

    // Optional window overrides (?start=&end=) let staff give WOM the exact range to parse. Each
    // distinct window is a roster-wide WOM fan-out, so only staff may set them (or ?refresh=1);
    // everyone else gets the default window. The cache keys on the parsed dates, not raw strings.
    const isStaff =
      (await viewerHasAdmiralPlusAccess(user, env)) ||
      canManageSeasonalIntegration(env, user, await getUserPermissions(user.discord_id, env));
    const startParam = isStaff ? String(url.searchParams.get('start') || '').trim() : '';
    const endParam = isStaff ? String(url.searchParams.get('end') || '').trim() : '';
    const startIso = startParam ? parseLooseDateToIso(startParam) : null;
    const endIso = endParam ? parseLooseDateToIso(endParam) : null;
    if (startParam && !startIso) return error('Invalid start date', 400);
    if (endParam && !endIso) return error('Invalid end date', 400);
    if (startIso && endIso && new Date(startIso).getTime() >= new Date(endIso).getTime()) {
      return error('start must be before end', 400);
    }
    const cacheKey = `${event.id}|${startIso || ''}|${endIso || ''}`;

    const nowMs = Date.now();
    const refresh = isStaff && url.searchParams.get('refresh') === '1';

    // The compute is heavy (one paced WOM call per roster member, ~90s at WOM's 100/min limit), so
    // it NEVER runs on the request path. Layered cache: (1) in-isolate memory, (2) durable D1
    // snapshot (survives isolate churn; warmed by the cron), else (3) launch a background compute
    // and answer `computing` (or serve stale) while the client polls.
    let entry = seasonalAnalyticsCache.get(cacheKey);

    // Backfill the in-isolate cache from D1 on a cold isolate.
    if (!entry?.data) {
      const persisted = await readSeasonalAnalyticsFromD1(db, cacheKey);
      if (persisted?.data) {
        entry = { data: persisted.data, ts: persisted.ts, inflight: entry?.inflight || null };
        seasonalAnalyticsCache.set(cacheKey, entry);
      }
    }

    const ageMs = entry?.ts ? nowMs - entry.ts : Infinity;
    const isFresh = !!entry?.data && ageMs < SEASONAL_ANALYTICS_CACHE_TTL_MS;

    // Fresh (and not a forced refresh) -> serve immediately, no background work.
    const refreshAllowed = refresh && ageMs >= SEASONAL_ANALYTICS_MIN_REFRESH_MS;
    if (entry?.data && isFresh && !refreshAllowed) {
      return json({ status: 'ready', ...entry.data, cached: true, cache_age_ms: ageMs });
    }

    // Otherwise ensure a background refresh is running.
    ensureSeasonalAnalyticsCompute(db, event, env, cacheKey, { startIso, endIso });

    // Serve stale data immediately if we have any (flagged so the UI keeps polling for fresh);
    // otherwise tell the client we're still computing.
    if (entry?.data) {
      return json({
        status: 'ready',
        ...entry.data,
        cached: true,
        stale: true,
        cache_age_ms: ageMs,
      });
    }
    return json({ status: 'computing' });
  }

  // POST /clan/seasonal-event/submit-drop — website notable-drop submit. Catalog and
  // relay URLs come from D1 (`drop_catalog` + `drop_inbox.*` config), not the Titans sheet.
  if (method === 'POST' && url.pathname === '/clan/seasonal-event/submit-drop') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const inboxConfig = await loadDropInboxConfig(db);

    let form;
    try {
      form = await request.formData();
    } catch {
      return error('Expected multipart/form-data with a screenshot', 400);
    }

    const boss = String(form.get('boss') || '').trim();
    const item = String(form.get('item') || '').trim();
    const notes = String(form.get('notes') || '').trim();
    const screenshot = form.get('screenshot');

    if (!boss) return error('boss is required', 400);
    if (!item) return error('item is required', 400);
    const screenshotError = validateScreenshot(screenshot, { requireImageType: true });
    if (screenshotError) return error(screenshotError, screenshotError.includes('8MB') ? 413 : 400);

    const submittedBy = user.username
      ? `${user.username} (${user.discord_id})`
      : String(user.discord_id || 'unknown');
    const member = await db
      .prepare('SELECT rsn FROM clan_members WHERE discord_id = ?')
      .bind(user.discord_id)
      .first()
      .catch(() => null);
    const submitterRsn = String(member?.rsn || user.rsn || user.username || '').trim();

    const liveCatalog = await resolveSubmitCatalog(db);
    if (!liveCatalog.items.length) {
      return error('Drop catalog is unavailable', 503);
    }
    if (!catalogAllowsDrop(liveCatalog.items, boss, item)) {
      return error('boss/item is not in the drop catalog', 400);
    }

    const result = await submitSeasonalDrop(env, db, {
      inboxConfig,
      boss,
      item,
      notes,
      screenshot,
      submitterRsn,
      submittedBy,
      submittedByDiscordId: String(user.discord_id || ''),
      teamLabel: 'Unassigned',
      source: 'web',
    });
    return json(result.body, result.status);
  }

  // GET /clan/seasonal-event/submissions/recent - recent accepted submissions for event feed
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/submissions/recent') {
    const event = await getActiveSeasonalEvent(db);
    if (!event) return json({ event_id: null, team_id: null, submissions: [] });
    const access = await requireSeasonalReadAccess(request, env, event, db);
    if (!access.allowed) return error(access.message, access.status);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 20), 1), 100);

    // Submissions are private to the viewer's own team — never expose the other team's drops.
    // Requires a logged-in member who is on a roster; otherwise the feed is intentionally empty.
    const user = await getAuthUser(request, env);
    if (!user) return json({ event_id: event.id, team_id: null, submissions: [] });

    const sheetScore = await fetchSheetScoreboard(event).catch(() => null);
    const [rawRoster, resourceRows] = await Promise.all([
      fetchSheetManualRoster(event, sheetScore).catch(() => []),
      fetchSheetTabWithFallback(event, ['_resources', 'resources']),
    ]);
    const candidateRsns = await buildViewerRosterKeys(user, db);
    const rosterMatch = rawRoster.find((entry) => rosterEntryMatchesViewer(entry, candidateRsns));
    if (!rosterMatch?.team_id || !['team_a', 'team_b'].includes(rosterMatch.team_id)) {
      return json({ event_id: event.id, team_id: null, submissions: [] });
    }

    const resources = buildResourceImageLookup(resourceRows);
    const submissions = (
      await readTeamSheetSubmissions(event, rosterMatch.team_id, resources)
    ).slice(0, limit);
    return json({ event_id: event.id, team_id: rosterMatch.team_id, submissions });
  }

  // GET /clan/seasonal-event/sheet-health - validate seasonal sheet read configuration
  if (method === 'GET' && url.pathname === '/clan/seasonal-event/sheet-health') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    const eventId = String(url.searchParams.get('event_id') || '').trim();
    const activeEvent = await getActiveSeasonalEvent(db);
    const event = eventId
      ? await db.prepare('SELECT * FROM seasonal_events WHERE id = ?').bind(eventId).first()
      : activeEvent;
    if (!event) return error('Event not found', 404);

    const out = {
      event_id: event.id,
      sheet_id: event.sheet_id || null,
      sheet_tab_scoreboard: event.sheet_tab_scoreboard || 'scoreboard',
      sheet_tab_event_config: event.sheet_tab_event_config || 'event_config',
      sheet_tab_drop_values: event.sheet_tab_drop_values || 'drop_values',
      sheet_tab_greenlog_requirements:
        event.sheet_tab_greenlog_requirements || 'greenlog_requirements',
      sheet_write_webhook_configured: !!String(event.sheet_write_webhook || '').trim(),
      read_ok: false,
      read_error: null,
      scoreboard_preview: null,
      config_read_ok: false,
      config_preview: null,
    };

    if (!String(event.sheet_id || '').trim()) {
      out.read_error = 'sheet_id is not configured';
      return json(out);
    }

    try {
      const score = await fetchSheetScoreboard(event);
      if (!score) {
        out.read_error = 'Could not parse scoreboard row from sheet';
      } else {
        out.read_ok = true;
        out.scoreboard_preview = score;
      }
    } catch (e) {
      out.read_error = e instanceof Error ? e.message : 'Unknown read error';
    }

    try {
      const cfg = await fetchSheetEventConfig(event);
      if (cfg) {
        out.config_read_ok = true;
        out.config_preview = {
          event_id: cfg.event_id,
          event_start: cfg.event_start,
          event_end: cfg.event_end,
          event_start_iso: cfg.event_start_iso,
          event_end_iso: cfg.event_end_iso,
          event_passphrase_configured: !!cfg.event_passphrase,
        };
      }
    } catch {
      // Keep score health response stable even if config tab parse fails.
    }

    return json(out);
  }

  // POST /clan/seasonal-event/sheet-write-test - fire test payload to configured sheet webhook
  if (method === 'POST' && url.pathname === '/clan/seasonal-event/sheet-write-test') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const permissions = await getUserPermissions(user.discord_id, env);
    if (!canManageSeasonalIntegration(env, user, permissions)) {
      return error('Forbidden', 403);
    }

    const body = await request.json();
    const eventId = String(body?.event_id || '').trim();
    const activeEvent = await getActiveSeasonalEvent(db);
    const event = eventId
      ? await db.prepare('SELECT * FROM seasonal_events WHERE id = ?').bind(eventId).first()
      : activeEvent;
    if (!event) return error('Event not found', 404);

    const webhook = String(event.sheet_write_webhook || '').trim();
    if (!webhook) return error('sheet_write_webhook is not configured', 400);
    const sheetConfig = await fetchSheetEventConfig(event).catch(() => null);
    const resolvedTab = resolveMirrorSheetTab(event, { type: 'manual_submission' }, sheetConfig);

    const payload = {
      type: 'sheet_health_test',
      event_id: event.id,
      performed_by_discord_id: user.discord_id,
      sheet_tab: resolvedTab,
      tab: resolvedTab,
      tab_name: resolvedTab,
      target_tab: resolvedTab,
      append: true,
      mode: 'append',
      timestamp: new Date().toISOString(),
      note: 'Connectivity test from admin panel',
    };

    const mirrorResult = await maybeMirrorToSheet(event, payload);
    if (!mirrorResult?.attempted) {
      return error('Webhook write test skipped: webhook not configured', 400);
    }
    return json(
      {
        success: !!mirrorResult.ok,
        status: mirrorResult.status || 0,
        resolved_tab: mirrorResult.tab || resolvedTab,
        response_body_preview: String(mirrorResult.response_body_preview || '').slice(0, 200),
        mirror: mirrorResult,
      },
      mirrorResult.ok ? 200 : 502,
    );
  }
  // DELETE /clan/member/:discordId - Delete clan member
  if (method === 'DELETE' && url.pathname.match(/^\/clan\/member\/\d{17,20}$/)) {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const permissions = await getUserPermissions(user.discord_id, env);
    if (!isSuperAdmin(user.discord_id, env) && !permissions.includes('manage_users')) {
      return error('Forbidden', 403);
    }

    const discordId = url.pathname.split('/').pop();

    await db.prepare('DELETE FROM clan_members WHERE discord_id = ?').bind(discordId).run();

    return json({ success: true });
  }

  // =========================================================================
  // RANK CONFIGURATION
  // =========================================================================

  // GET /clan/ranks/config - Get rank configuration
  if (method === 'GET' && url.pathname === '/clan/ranks/config') {
    const dbRanks = await db
      .prepare('SELECT * FROM clan_rank_config ORDER BY min_points DESC')
      .all();
    const ranks = dbRanks.results || [];
    const normalizedRanks = (ranks || []).map((row) => {
      const iconKey = normalizeRankIconKey(row?.icon || row?.rank_name || row?.id || 'iron');
      return {
        ...row,
        icon_url: rankIconUrl(url.origin, row?.icon_url, iconKey),
      };
    });
    return json({ ranks: normalizedRanks });
  }

  // =========================================================================
  // PROFILE (IF points + WOM enrichment)
  // =========================================================================

  // POST /clan/profile/:rsn/sync-points — pull one member's IF score + breakdown into D1.
  // Access: any authenticated user (same gate as viewing a profile). Short cooldown in the
  // mirror helper keeps the IF score routes under their 30 req/min budgets.
  if (method === 'POST' && url.pathname.match(/^\/clan\/profile\/[^/]+\/sync-points$/)) {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const parts = url.pathname.split('/');
    const rsn = decodeURIComponent(parts[parts.length - 2] || '');
    if (!rsn) return error('RSN is required', 400);

    try {
      const member = await db
        .prepare(
          'SELECT discord_id FROM clan_members WHERE rsn = ? COLLATE NOCASE OR display_name = ? COLLATE NOCASE LIMIT 1',
        )
        .bind(rsn, rsn)
        .first();

      let discordId = member?.discord_id ? String(member.discord_id) : null;
      if (!discordId) {
        try {
          const authUser = await env.AUTH_DB.prepare(
            'SELECT discord_id FROM users WHERE rsn = ? COLLATE NOCASE LIMIT 1',
          )
            .bind(rsn)
            .first();
          discordId = authUser?.discord_id ? String(authUser.discord_id) : null;
        } catch {
          discordId = null;
        }
      }

      const { syncIronforgedPointsForMember } = await import('../lib/ironforgedMirror.js');
      const { mapIronforgedBreakdownToPoints } =
        await import('../lib/ironforgedBreakdownPoints.js');
      const result = await syncIronforgedPointsForMember(env, db, { discordId, rsn });
      if (!result.ok) {
        return error(result.error || 'Failed to sync clan points', result.status || 502);
      }

      let pointDetails = emptyClanPointDetails();
      let pointsSource = 'unavailable';
      const mirroredTotal = result.breakdown?.total_points ?? result.score?.total_points ?? null;
      const mapped = mapIronforgedBreakdownToPoints(result.breakdown?.data);
      if (mapped) {
        if (mirroredTotal != null && Number.isFinite(Number(mirroredTotal))) {
          mapped.total = Math.floor(Number(mirroredTotal));
        }
        pointDetails = mapped;
        pointsSource = 'ironforged';
      } else if (mirroredTotal != null && Number.isFinite(Number(mirroredTotal))) {
        pointDetails = {
          ...emptyClanPointDetails(),
          total: Math.floor(Number(mirroredTotal)),
        };
        pointsSource = 'ironforged';
      }

      await auditUser(
        env,
        user,
        'profile_sync_points',
        { rsn, skipped: Boolean(result.skipped), reason: result.reason || null },
        request,
      );
      return json({
        success: true,
        skipped: Boolean(result.skipped),
        reason: result.reason || null,
        points: pointDetails,
        points_source: pointsSource,
        ironforged_mirror: {
          score: result.score,
          breakdown: result.breakdown,
        },
      });
    } catch (err) {
      return error(err.message || 'Failed to sync clan points', 500);
    }
  }

  // POST /clan/profile/:rsn/sync-ingots — pull one member's clan ingots from Iron Forged into D1.
  // Access: any authenticated user (same gate as viewing a profile). Short cooldown in the
  // mirror helper keeps the IF ingots route under its 30 req/min budget.
  if (method === 'POST' && url.pathname.match(/^\/clan\/profile\/[^/]+\/sync-ingots$/)) {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const parts = url.pathname.split('/');
    const rsn = decodeURIComponent(parts[parts.length - 2] || '');
    if (!rsn) return error('RSN is required', 400);

    try {
      const member = await db
        .prepare(
          'SELECT discord_id FROM clan_members WHERE rsn = ? COLLATE NOCASE OR display_name = ? COLLATE NOCASE LIMIT 1',
        )
        .bind(rsn, rsn)
        .first();

      let discordId = member?.discord_id ? String(member.discord_id) : null;
      if (!discordId) {
        try {
          const authUser = await env.AUTH_DB.prepare(
            'SELECT discord_id FROM users WHERE rsn = ? COLLATE NOCASE LIMIT 1',
          )
            .bind(rsn)
            .first();
          discordId = authUser?.discord_id ? String(authUser.discord_id) : null;
        } catch {
          discordId = null;
        }
      }

      const { syncIronforgedIngotsForMember } = await import('../lib/ironforgedMirror.js');
      const result = await syncIronforgedIngotsForMember(env, db, { discordId, rsn });
      if (!result.ok) {
        return error(result.error || 'Failed to sync clan ingots', result.status || 502);
      }
      await auditUser(
        env,
        user,
        'profile_sync_ingots',
        { rsn, skipped: Boolean(result.skipped), reason: result.reason || null },
        request,
      );
      return json({
        success: true,
        skipped: Boolean(result.skipped),
        reason: result.reason || null,
        ingots: result.ingots,
      });
    } catch (err) {
      return error(err.message || 'Failed to sync clan ingots', 500);
    }
  }

  // GET /clan/profile/:rsn - Get player profile with calculated points
  if (method === 'GET' && url.pathname.match(/^\/clan\/profile\/[^/]+$/)) {
    const rsn = decodeURIComponent(url.pathname.split('/').pop());
    const forceRefresh = url.searchParams.get('refresh') === 'true';

    try {
      // WOM is enrichment only (combat / activity / competitions). Clan points come from the
      // Iron Forged D1 mirror below. Each call is cached per RSN (womGet), so repeat views and
      // refreshes within the ttl cost WOM nothing. Tight timeouts keep a slow WOM off the spinner.
      // Get clan member data
      const member = await db
        .prepare(
          'SELECT * FROM clan_members WHERE rsn = ? COLLATE NOCASE OR display_name = ? COLLATE NOCASE',
        )
        .bind(rsn, rsn)
        .first();
      // Per-player WOM calls only for known clan RSNs, so arbitrary strings cost WOM nothing.
      const knownRsn =
        Boolean(member) ||
        Boolean(
          await db
            .prepare('SELECT 1 FROM ironforged_members WHERE nickname = ? COLLATE NOCASE LIMIT 1')
            .bind(rsn)
            .first()
            .catch(() => null),
        );
      const encodedRsn = encodeURIComponent(rsn);
      const womOpts = { agent: 'Profile', ttlMs: PROFILE_WOM_TTL_MS, timeoutMs: 3500, retries: 0 };
      const notQueried = Promise.resolve({ ok: false, status: 0, data: null });
      const womPlayerPromise = knownRsn
        ? womGet(env, `/players/${encodedRsn}`, womOpts)
        : notQueried;
      // period=month is WOM's rolling month; a fixed path keeps the cache key stable.
      const womGainedPromise = knownRsn
        ? womGet(env, `/players/${encodedRsn}/gained?period=month`, womOpts)
        : notQueried;
      // BOTW/SOTW standings for the profile sidebar (fail soft if WOM is slow/down).
      const PROFILE_FINISHED_WITHIN_DAYS = 14;
      const standingsPromise = loadProfileCompetitionStandings(
        env,
        rsn,
        PROFILE_FINISHED_WITHIN_DAYS,
      ).catch(() => ({ ongoing: [], finished: [] }));

      const dbRanks = await db
        .prepare('SELECT * FROM clan_rank_config ORDER BY min_points ASC')
        .all();
      const rankConfig = dbRanks.results || [];

      // Await the WOM calls fired in parallel at the top of the handler.
      const [playerResult, gainedResult, standings] = await Promise.all([
        womPlayerPromise,
        womGainedPromise,
        standingsPromise,
      ]);
      let womData = null;
      let womError = null;
      if (playerResult.ok) {
        womData = playerResult.data;
      } else if (!knownRsn) {
        womError = 'Wise Old Man stats are shown for clan members only';
      } else if (playerResult.status === 404) {
        womError = 'Player not found on Wise Old Man';
      } else {
        womError = 'WOM API temporarily unavailable';
      }
      const competitions = mapProfileBotwSotwCompetitions(standings.ongoing, standings.finished, {
        groupId: WOM_GROUP_ID,
        finishedWithinDays: PROFILE_FINISHED_WITHIN_DAYS,
        limit: 8,
      });

      // Prospects are members on a trial period (tracked via the `prospect` RBAC role in
      // AUTH_DB, not the clan_members.rank field). The profile surfaces this so it can show
      // "Prospect" plus the points-based rank they'll be granted once the period ends.
      //
      // This is always resolved for the *viewed* member (by the URL's rsn), never the logged-in
      // caller. We resolve their Discord id from clan_members first, then fall back to the auth
      // users table by rsn so prospects not yet synced into clan_members still show correctly.
      // Lookups are non-fatal — a failure just omits the badge rather than breaking the profile.
      let prospectDiscordId = member?.discord_id ? String(member.discord_id) : null;
      if (!prospectDiscordId) {
        try {
          const authUser = await env.AUTH_DB.prepare(
            'SELECT discord_id FROM users WHERE rsn = ? COLLATE NOCASE LIMIT 1',
          )
            .bind(rsn)
            .first();
          prospectDiscordId = authUser?.discord_id ? String(authUser.discord_id) : null;
        } catch (e) {
          prospectDiscordId = null;
        }
      }
      let isProspect = false;
      if (prospectDiscordId) {
        try {
          const prospectRow = await env.AUTH_DB.prepare(
            "SELECT 1 AS ok FROM rbac_user_roles WHERE discord_id = ? AND role_id = 'prospect' LIMIT 1",
          )
            .bind(prospectDiscordId)
            .first();
          isProspect = !!prospectRow;
        } catch (e) {
          isProspect = false;
        }
      }

      // Clan points SoT: Iron Forged D1 mirror when present. Otherwise unavailable
      // (no local WOM / clan_point_config scoring).
      let ironforgedMirror = null;
      let pointDetails = emptyClanPointDetails();
      let pointsSource = 'unavailable';
      try {
        const {
          loadIronforgedMirrorForProfile,
          syncIronforgedPointsForMember,
          syncIronforgedIngotsForMember,
          syncIronforgedMemberRecord,
        } = await import('../lib/ironforgedMirror.js');
        const { mapIronforgedBreakdownToPoints } =
          await import('../lib/ironforgedBreakdownPoints.js');

        const mirrorIdentity = {
          discordId: prospectDiscordId || member?.discord_id || null,
          rsn,
          force: forceRefresh,
        };

        // Profile refresh button: re-query Iron Forged (roster + score + ingots) before read.
        if (forceRefresh) {
          if (mirrorIdentity.discordId) {
            await syncIronforgedMemberRecord(env, db, mirrorIdentity).catch((err) => {
              console.warn('ironforged member refresh failed:', err?.message || err);
            });
          }
          await syncIronforgedPointsForMember(env, db, mirrorIdentity).catch((err) => {
            console.warn('ironforged points refresh failed:', err?.message || err);
          });
          await syncIronforgedIngotsForMember(env, db, mirrorIdentity).catch((err) => {
            console.warn('ironforged ingots refresh failed:', err?.message || err);
          });
        }

        ironforgedMirror = await loadIronforgedMirrorForProfile(db, {
          discordId: mirrorIdentity.discordId,
          rsn,
        });
        const mirroredTotal =
          ironforgedMirror?.breakdown?.total_points ??
          ironforgedMirror?.score?.total_points ??
          null;
        const mapped = mapIronforgedBreakdownToPoints(ironforgedMirror?.breakdown?.data);
        if (mapped) {
          if (mirroredTotal != null && Number.isFinite(Number(mirroredTotal))) {
            mapped.total = Math.floor(Number(mirroredTotal));
          }
          pointDetails = mapped;
          pointsSource = 'ironforged';
        } else if (mirroredTotal != null && Number.isFinite(Number(mirroredTotal))) {
          pointDetails = {
            ...emptyClanPointDetails(),
            total: Math.floor(Number(mirroredTotal)),
          };
          pointsSource = 'ironforged';
        }
      } catch (mirrorErr) {
        console.warn('ironforged mirror lookup failed:', mirrorErr?.message || mirrorErr);
        pointsSource = 'unavailable';
        pointDetails = emptyClanPointDetails();
      }
      // Calculate rank from the IF points total (0 when mirror is unavailable).
      let rankInfo = null;
      if (rankConfig && rankConfig.length > 0) {
        const sortedRanks = rankConfig.sort((a, b) => a.min_points - b.min_points);
        let currentRank = sortedRanks[0];
        let nextRank = null;

        for (let i = 0; i < sortedRanks.length; i++) {
          if (pointDetails.total >= sortedRanks[i].min_points) {
            currentRank = sortedRanks[i];
            nextRank = sortedRanks[i + 1] || null;
          }
        }

        const currentRankKey = normalizeRankIconKey(
          currentRank.icon || currentRank.rank_name || currentRank.id || 'iron',
        );
        const nextRankKey = nextRank
          ? normalizeRankIconKey(nextRank.icon || nextRank.rank_name || nextRank.id || 'iron')
          : null;

        rankInfo = {
          current: {
            name:
              currentRank.display_name ||
              currentRank.rank_name ||
              currentRank.name ||
              String(currentRank.id || 'Iron'),
            minPoints: currentRank.min_points,
            xpRequired: currentRank.xp_required || 0,
            icon: currentRankKey,
            iconUrl: rankIconUrl(url.origin, currentRank.icon_url, currentRankKey),
          },
          next: nextRank
            ? {
                name:
                  nextRank.display_name ||
                  nextRank.rank_name ||
                  nextRank.name ||
                  String(nextRank.id || 'Iron'),
                minPoints: nextRank.min_points,
                xpRequired: nextRank.xp_required || 0,
                icon: nextRankKey || 'iron',
                iconUrl: rankIconUrl(url.origin, nextRank.icon_url, nextRankKey || 'iron'),
              }
            : null,
          pointsToNext: nextRank ? nextRank.min_points - pointDetails.total : 0,
        };
      }

      // Monthly XP gains (rolling 30 days) from WOM — still useful for activity; not used for points.
      let monthlyXp = 0;
      if (womData && gainedResult.ok) {
        monthlyXp = gainedResult.data?.data?.skills?.overall?.experience?.gained || 0;
      }

      // xpRequired comes from current rank config
      const xpRequired = rankInfo?.current?.xpRequired || 500000;
      const activity = {
        // false when WOM's monthly gain didn't come back (timeout, 429, not on WOM): monthlyXp 0 is then unknown, not real.
        known: Boolean(womData && gainedResult.ok),
        monthlyXp: monthlyXp,
        xpRequired: xpRequired,
        xpProgress: Math.min(100, Math.round((monthlyXp / xpRequired) * 100)),
        meetsRequirement: monthlyXp >= xpRequired,
      };

      if (ironforgedMirror || pointsSource === 'unavailable') {
        const ifTotal =
          ironforgedMirror?.breakdown?.total_points ??
          ironforgedMirror?.score?.total_points ??
          null;
        console.log(
          JSON.stringify({
            dual_run: 'ironforged_score',
            rsn,
            discord_id: prospectDiscordId || member?.discord_id || null,
            points_source: pointsSource,
            points_total: Number(pointDetails?.total) || 0,
            if_total: ifTotal,
            if_rank: ironforgedMirror?.breakdown?.rank ?? ironforgedMirror?.score?.rank ?? null,
            if_score_synced_at: ironforgedMirror?.score?.synced_at ?? null,
            if_breakdown_synced_at: ironforgedMirror?.breakdown?.synced_at ?? null,
            if_ingots: ironforgedMirror?.ingots?.ingots ?? null,
          }),
        );
      }

      return json({
        member: member
          ? {
              discord_id: member.discord_id,
              rsn: member.rsn,
              display_name: member.display_name || member.rsn,
              rank: member.rank,
              join_date: member.join_date,
              is_guest: !member.discord_id,
              is_prospect: isProspect,
            }
          : {
              rsn: rsn,
              display_name: rsn,
              is_prospect: isProspect,
              is_guest: true,
            },
        // WOM enrichment only (not clan-points SoT): combat / activity / competitions.
        wom: womData
          ? {
              id: womData.id,
              username: womData.username,
              displayName: womData.displayName,
              type: womData.type,
              build: womData.build,
              combatLevel: womData.combatLevel,
              latestSnapshot: womData.latestSnapshot,
            }
          : null,
        wom_error: womError,
        enrichment_source: womData ? 'wom' : null,
        points: pointDetails,
        points_source: pointsSource,
        rank: rankInfo,
        activity: activity,
        competitions,
        ironforged_mirror: ironforgedMirror,
      });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // GET /clan/xp-race/visibility - Auth visibility scope + public display name/model for clan-skills UI.
  if (method === 'GET' && url.pathname === '/clan/xp-race/visibility') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    await ensureXpRaceTables(db);
    const config = await readXpRaceConfig(db);
    const model = await getXpRaceModelPublicFields(db);
    return json({
      visibility_scope: config.visibilityScope || 'admiral',
      visibilityScope: config.visibilityScope || 'admiral',
      display_name: config.displayName,
      displayName: config.displayName,
      ...model,
    });
  }

  // GET /clan/xp-race/model - Public custom character GLB (CORS via worker wrapper).
  if (method === 'GET' && url.pathname === '/clan/xp-race/model') {
    await ensureXpRaceTables(db);
    const meta = await readXpRaceModelMeta(db);
    if (!meta?.updatedAt) return error('No custom model uploaded', 404);
    const obj = await getXpRaceModelObject(env);
    if (!obj) return error('No custom model uploaded', 404);
    const headers = {
      'Content-Type': 'model/gltf-binary',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=300',
    };
    if (obj.size != null) headers['Content-Length'] = String(obj.size);
    return new Response(obj.body, { status: 200, headers });
  }

  // POST /clan/xp-race/model - Upload custom .glb (admiral+).
  if (method === 'POST' && url.pathname === '/clan/xp-race/model') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasAdmiralPlusAccess(user, env))) return error('Forbidden', 403);

    let form;
    try {
      form = await request.formData();
    } catch {
      return error('Expected multipart form data with a "model" file', 400);
    }
    const file = form.get('model');
    if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') {
      return error('Missing model file (field name: model)', 400);
    }
    const validation = validateXpRaceModelUpload({
      name: file.name,
      type: file.type,
      size: file.size,
    });
    if (!validation.ok) return error(validation.error, 400);

    try {
      await ensureXpRaceTables(db);
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.byteLength > XP_RACE_MODEL_MAX_BYTES) {
        return error(
          `Model must be ${Math.floor(XP_RACE_MODEL_MAX_BYTES / (1024 * 1024))}MB or smaller`,
          400,
        );
      }
      const saved = await putXpRaceModel(env, db, {
        bytes,
        contentType: file.type || 'model/gltf-binary',
        updatedBy: String(user.discord_id || ''),
      });
      await auditUser(
        env,
        user,
        'clan_xp_race_model_upload',
        { bytes: saved.bytes, updatedAt: saved.updatedAt },
        request,
      );
      return json({
        ok: true,
        modelUrl: saved.modelUrl,
        modelUpdatedAt: saved.updatedAt,
        modelBytes: saved.bytes,
        hasCustomModel: true,
      });
    } catch (err) {
      return error(err?.message || 'Model upload failed', 500);
    }
  }

  // DELETE /clan/xp-race/model - Remove custom model; UI falls back to bundled default (admiral+).
  if (method === 'DELETE' && url.pathname === '/clan/xp-race/model') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasAdmiralPlusAccess(user, env))) return error('Forbidden', 403);
    await ensureXpRaceTables(db);
    const previous = await readXpRaceModelMeta(db);
    await deleteXpRaceModel(env, db);
    await auditUser(
      env,
      user,
      'clan_xp_race_model_delete',
      { previousUpdatedAt: previous?.updatedAt || null },
      request,
    );
    return json({
      ok: true,
      hasCustomModel: false,
      modelUrl: null,
      modelUpdatedAt: null,
      modelBytes: null,
    });
  }

  // GET /clan/xp-race/config - Race start + XP scale + visibility + display name (admiral+).
  if (method === 'GET' && url.pathname === '/clan/xp-race/config') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasAdmiralPlusAccess(user, env))) return error('Forbidden', 403);
    await ensureXpRaceTables(db);
    const config = await readXpRaceConfig(db);
    const model = await getXpRaceModelPublicFields(db);
    return json({ ...config, ...model });
  }

  // PUT /clan/xp-race/config - Set race start / scale / visibility / display name (admiral+).
  if (method === 'PUT' && url.pathname === '/clan/xp-race/config') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasAdmiralPlusAccess(user, env))) return error('Forbidden', 403);

    let body;
    try {
      body = await request.json();
    } catch {
      return error('Invalid JSON body', 400);
    }
    const existing = await readXpRaceConfig(db);
    const startAtRaw = String(body?.startAt || body?.start_at || existing.startAt || '').trim();
    if (!startAtRaw) return error('startAt is required', 400);
    const startMs = Date.parse(startAtRaw);
    if (!Number.isFinite(startMs)) return error('Invalid startAt', 400);
    const startAt = new Date(startMs).toISOString();
    const xpScaleRaw = body?.xpScale ?? body?.xp_scale;
    const visibilityRaw = body?.visibilityScope ?? body?.visibility_scope;
    const displayNameRaw = body?.displayName ?? body?.display_name;
    const saved = await writeXpRaceConfig(db, {
      startAt,
      xpScale: xpScaleRaw != null ? xpScaleRaw : existing.xpScale,
      visibilityScope:
        visibilityRaw != null
          ? normalizeXpRaceVisibilityScope(visibilityRaw)
          : existing.visibilityScope,
      displayName:
        displayNameRaw != null ? normalizeXpRaceDisplayName(displayNameRaw) : existing.displayName,
      updatedBy: String(user.discord_id || ''),
    });
    await auditUser(
      env,
      user,
      'clan_xp_race_config_update',
      {
        startAt: saved.startAt,
        xpScale: saved.xpScale,
        visibilityScope: saved.visibilityScope,
        displayName: saved.displayName,
        resetData: Boolean(saved.resetData),
        previous: {
          startAt: existing.startAt,
          xpScale: existing.xpScale,
          visibilityScope: existing.visibilityScope,
          displayName: existing.displayName,
        },
      },
      request,
    );
    return json({
      startAt: saved.startAt,
      xpScale: saved.xpScale,
      visibilityScope: saved.visibilityScope,
      displayName: saved.displayName,
      resetData: saved.resetData,
      updatedBy: user.discord_id || null,
    });
  }

  // GET /clan/xp-race - Published clan-as-player skills snapshot (read-only; filled by cron).
  if (method === 'GET' && url.pathname === '/clan/xp-race') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    await ensureXpRaceTables(db);
    const config = await readXpRaceConfig(db);
    const scope = normalizeXpRaceVisibilityScope(config.visibilityScope);
    if (scope === 'admiral' && !(await viewerHasAdmiralPlusAccess(user, env))) {
      return error('Forbidden', 403);
    }
    const payload = await getXpRaceResponse(db, env);
    return json(payload);
  }

  // POST /clan/xp-race/sync-tick - One interactive sync stage (admiral+).
  // Body: { reset?: boolean }. Client loops until done/error; cron uses the same stepper.
  if (method === 'POST' && url.pathname === '/clan/xp-race/sync-tick') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    if (!(await viewerHasAdmiralPlusAccess(user, env))) return error('Forbidden', 403);
    let body = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    const reset = Boolean(body?.reset);
    const summary = await runXpRaceSyncStep(db, env, { reset });
    // Avoid flooding activity_logs on every intermediate tick — only start + terminal.
    if (reset || summary?.done || summary?.error) {
      await auditUser(
        env,
        user,
        reset ? 'clan_xp_race_sync_start' : 'clan_xp_race_sync',
        {
          reset,
          done: Boolean(summary?.done),
          error: summary?.error || null,
          phase: summary?.phase || null,
          phaseLabel: summary?.phaseLabel || null,
          rosterSize: summary?.rosterSize ?? null,
          memberCount: summary?.memberCount ?? null,
        },
        request,
      );
    }
    return json({ ok: !summary.error, ...summary });
  }
  return null;
}

/**
 * Empty clan-points payload when Iron Forged mirror data is unavailable.
 *
 * @returns {{ total: number, breakdown: { skills: number, bosses: number, clues: number }, details: { skills: object, bosses: object, clues: object } }}
 */
function emptyClanPointDetails() {
  return {
    total: 0,
    breakdown: { skills: 0, bosses: 0, clues: 0 },
    details: { skills: {}, bosses: {}, clues: {} },
  };
}
