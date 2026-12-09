/**
 * Clan-level Wise Old Man and RuneProfile reads for the site, cached in the isolate and in D1. All public:
 * GET /osrs/wom/group/month-stats, GET /osrs/wom/group/botw-sotw,
 * GET /osrs/runeprofile/clans/:name/activities, GET /osrs/runeprofile/clans/:name/feed.
 * Also public: GET|HEAD /osrs/item-icon?name= (OSRS Wiki item image, edge-cached 30 days).
 */

import { json, error } from '../utils/response.js';
import { cachedJsonResponse } from '../lib/d1JsonCache.js';
import { WOM_GROUP_ID, womGet } from '../lib/wom.js';
import {
  ACTIVITY_TYPES,
  IRON_FORGED_CLAN_NAME,
  RuneProfileError,
  collectClanActivities,
  enrichActivity,
  runeProfileFromEnv,
} from '../lib/runeprofile/index.js';

/** Isolate + D1 TTLs for proxied third-party data (no / short API keys → rate limits). */
const WOM_MONTH_STATS_MEMORY_TTL_MS = 10 * 60 * 1000;
const WOM_MONTH_STATS_D1_TTL_MS = 30 * 60 * 1000;
const BOTW_SOTW_MEMORY_TTL_MS = 5 * 60 * 1000;
const BOTW_SOTW_D1_TTL_MS = 15 * 60 * 1000;
const RUNEPROFILE_MEMORY_TTL_MS = 2 * 60 * 1000;
const RUNEPROFILE_D1_TTL_MS = 10 * 60 * 1000;

/** @type {Map<string, { at: number, value: object }>} */
const womMonthStatsCache = new Map();
/** @type {Map<string, { at: number, value: object }>} */
const botwSotwCache = new Map();
/** @type {Map<string, { at: number, value: object }>} */
const runeProfileRouteCache = new Map();

/**
 * Map RuneProfile client errors onto gateway JSON responses.
 *
 * @param {unknown} err
 */
function runeProfileHttpError(err) {
  if (err instanceof RuneProfileError) {
    return error(err.message, err.status >= 400 && err.status < 600 ? err.status : 502);
  }
  const message = err instanceof Error ? err.message : 'RuneProfile request failed';
  return error(message, 500);
}

/**
 * Parse shared activity-feed query params from the request URL.
 *
 * @param {URL} url
 */
function parseActivityQuery(url) {
  const cursor = url.searchParams.get('cursor') || undefined;
  const direction = url.searchParams.get('direction') || undefined;
  const limitRaw = url.searchParams.get('limit');
  const limit = limitRaw != null ? Number(limitRaw) : undefined;
  const activityTypes = url.searchParams.get('activityTypes') || undefined;
  const from = url.searchParams.get('from') || undefined;
  const to = url.searchParams.get('to') || undefined;
  return {
    ...(cursor ? { cursor } : {}),
    ...(direction ? { direction } : {}),
    ...(Number.isFinite(limit) ? { limit } : {}),
    ...(activityTypes ? { activityTypes } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
}

/**
 * Sums `data.gained` across a WOM group `/gained` leaderboard payload.
 *
 * @param {unknown} payload
 * @returns {number}
 */
function sumGroupGained(payload) {
  if (!Array.isArray(payload)) return 0;
  let total = 0;
  for (const row of payload) {
    const gained = Number(row?.data?.gained);
    if (Number.isFinite(gained) && gained > 0) total += gained;
  }
  return total;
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
 * @param {string} startsAt
 * @param {string} endsAt
 */
function isCurrentlyActiveCompetition(startsAt, endsAt) {
  const startMs = Date.parse(String(startsAt || ''));
  const endMs = Date.parse(String(endsAt || ''));
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return false;
  const nowMs = Date.now();
  return nowMs >= startMs && nowMs <= endMs;
}

/**
 * Loads active Iron Forged BOTW/SOTW competitions with hydrated leaderboards from WOM:
 * one list call plus one per active BOTW/SOTW.
 *
 * @param {Record<string, unknown>} env
 */
async function fetchLiveBotwSotw(env) {
  const opts = { agent: 'BotwSotw', ttlMs: BOTW_SOTW_D1_TTL_MS };
  const listRes = await womGet(env, `/groups/${WOM_GROUP_ID}/competitions?limit=100`, opts);
  if (!listRes.ok) {
    throw new Error(`WOM competitions error: ${listRes.status}`);
  }
  const competitions = listRes.data;
  if (!Array.isArray(competitions)) {
    return { botw: [], sotw: [], groupId: WOM_GROUP_ID };
  }

  const active = competitions
    .filter((c) => getBotwSotwKindFromTitle(c?.title))
    .filter((c) => isCurrentlyActiveCompetition(c?.startsAt, c?.endsAt))
    .sort((a, b) => Date.parse(b?.startsAt || '') - Date.parse(a?.startsAt || ''));

  const hydrated = new Map();
  await Promise.all(
    active.map(async (c) => {
      const id = Number(c?.id);
      if (!Number.isFinite(id)) return;
      const detailRes = await womGet(env, `/competitions/${id}`, opts);
      if (detailRes.ok) hydrated.set(id, detailRes.data);
    }),
  );

  const botw = [];
  const sotw = [];
  for (const c of active) {
    const kind = getBotwSotwKindFromTitle(c?.title);
    if (!kind) continue;
    const full = hydrated.get(Number(c.id)) || c;
    if (kind === 'BOTW') botw.push(full);
    else sotw.push(full);
  }
  return { botw, sotw, groupId: WOM_GROUP_ID };
}

/**
 * Active BOTW/SOTW competitions through the isolate + D1 cache shared by the site route and /v1.
 *
 * @param {Record<string, any>} env
 * @returns {Promise<{ data: { botw: object[], sotw: object[], groupId: number } }>}
 */
export function getBotwSotw(env) {
  return cachedJsonResponse({
    memory: botwSotwCache,
    memoryTtlMs: BOTW_SOTW_MEMORY_TTL_MS,
    db: env.EVENT_TRACK_DB,
    key: `osrs:wom:botw-sotw:${WOM_GROUP_ID}`,
    d1TtlMs: BOTW_SOTW_D1_TTL_MS,
    produce: () => fetchLiveBotwSotw(env),
  });
}

/**
 * OSRS routes. Returns null when no route here matches.
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @param {ExecutionContext} [ctx] - Keeps the edge-cache write alive after the response is sent.
 * @returns {Promise<Response|null>}
 */
export async function handleOsrsRoutes(request, env, url, ctx) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  // =========================================================================
  // ITEM ICONS
  // =========================================================================

  // GET|HEAD /osrs/item-icon?name=Abyssal+whip — the wiki's item image, cached. Public: it is
  // loaded by a plain <img>, so no cookie or auth header is ever sent.
  //
  // The clan feed draws one icon per line from an item *name*, and there are tens of thousands of
  // possible items, so they cannot be vendored the way the skill and boss icons are. Going through
  // here instead of straight to the wiki means Cloudflare holds each image at the edge and the
  // browser keeps it for a month, so the wiki is asked once per item rather than once per page load.
  if ((method === 'GET' || method === 'HEAD') && url.pathname === '/osrs/item-icon') {
    const name = url.searchParams.get('name');
    if (!name) return error('name required');

    // A Worker's own response is not edge-cached automatically, only its subrequest is. Without
    // this every first-time visitor pays a Worker round trip per icon, and the homepage asks for
    // a couple of dozen.
    const cache = caches.default;
    const cacheKey = new Request(`https://item-icon.internal/${encodeURIComponent(name)}`);
    const cached = await cache.match(cacheKey);
    if (cached) return cached;

    const file = /\.(png|gif|webp)$/i.test(name) ? name : `${name}.png`;
    const target = `https://oldschool.runescape.wiki/w/Special:FilePath/${encodeURIComponent(
      file.trim().replace(/\s+/g, '_'),
    )}`;

    try {
      const res = await fetch(target, {
        headers: { 'User-Agent': 'IronForged/site (ironforged.gg)' },
        cf: { cacheEverything: true, cacheTtl: 2592000 },
      });

      // A name the wiki does not know is ordinary: the caller hides the image.
      if (!res.ok) return new Response(null, { status: 404 });

      const out = new Response(res.body, {
        headers: {
          'Content-Type': res.headers.get('Content-Type') || 'image/png',
          'Cache-Control': 'public, max-age=2592000, immutable',
        },
      });

      if (ctx) ctx.waitUntil(cache.put(cacheKey, out.clone()));
      return out;
    } catch (err) {
      return error(err.message, 502);
    }
  }

  // =========================================================================
  // WISE OLD MAN API
  // =========================================================================

  // No open WOM pass-throughs: they would let anyone spend this Worker's WOM quota. WOM reads go
  // through lib/wom.js.

  // GET /osrs/wom/group/month-stats — member count + summed overall XP / EHB gains (period=month).
  // Used by the staff home desk cards. Isolate + D1 cached (cold starts share the snapshot).
  if (method === 'GET' && url.pathname === '/osrs/wom/group/month-stats') {
    const groupId = url.searchParams.get('id') || String(WOM_GROUP_ID);
    if (groupId !== String(WOM_GROUP_ID)) return error('Only the Iron Forged group is served', 400);
    const cacheKey = `osrs:wom:month-stats:${groupId}`;

    try {
      const { data } = await cachedJsonResponse({
        memory: womMonthStatsCache,
        memoryTtlMs: WOM_MONTH_STATS_MEMORY_TTL_MS,
        db,
        key: cacheKey,
        d1TtlMs: WOM_MONTH_STATS_D1_TTL_MS,
        produce: async () => {
          // Same paths and cache as the XP race roster and Forge Heat, so they share one fetch.
          const opts = { agent: 'MonthStats', ttlMs: WOM_MONTH_STATS_D1_TTL_MS };
          const [groupRes, xpRes, ehbRes] = await Promise.all([
            womGet(env, `/groups/${WOM_GROUP_ID}`, opts),
            womGet(env, `/groups/${WOM_GROUP_ID}/gained?metric=overall&period=month`, opts),
            womGet(env, `/groups/${WOM_GROUP_ID}/gained?metric=ehb&period=month`, opts),
          ]);

          if (!groupRes.ok) throw new Error(`WOM API error: ${groupRes.status}`);
          if (!xpRes.ok) throw new Error(`WOM XP gains error: ${xpRes.status}`);
          if (!ehbRes.ok) throw new Error(`WOM EHB gains error: ${ehbRes.status}`);

          const [group, xpRows, ehbRows] = [groupRes.data, xpRes.data, ehbRes.data];

          return {
            id: group?.id ?? Number(groupId),
            name: group?.name ?? null,
            memberCount: group?.memberCount ?? null,
            period: 'month',
            xpGained: Math.floor(sumGroupGained(xpRows)),
            ehbGained: Number(sumGroupGained(ehbRows).toFixed(1)),
            trackedPlayers: {
              xp: Array.isArray(xpRows) ? xpRows.length : 0,
              ehb: Array.isArray(ehbRows) ? ehbRows.length : 0,
            },
          };
        },
      });
      return json(data);
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // GET /osrs/wom/group/botw-sotw — active BOTW/SOTW competitions with hydrated top boards.
  // Cached in isolate + D1 so the public tab does not re-hit WOM on every visit.
  if (method === 'GET' && url.pathname === '/osrs/wom/group/botw-sotw') {
    const groupId = url.searchParams.get('id') || String(WOM_GROUP_ID);
    if (groupId !== String(WOM_GROUP_ID)) return error('Only the Iron Forged group is served', 400);

    try {
      const { data } = await getBotwSotw(env);
      return json(data);
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // =========================================================================
  // RUNEPROFILE API (proxied — applies User-Agent + optional RUNEPROFILE_API_KEY)
  // Docs: https://api.runeprofile.com/v1/docs
  // =========================================================================

  // GET /osrs/runeprofile/clans/:name/activities
  // Query: cursor, direction, limit (1-50), activityTypes (CSV), from, to (ISO)
  // Cached (isolate + D1) — unauthenticated RuneProfile is ~30 req/min.
  if (method === 'GET' && url.pathname.match(/^\/osrs\/runeprofile\/clans\/[^/]+\/activities$/)) {
    const parts = url.pathname.split('/');
    const name = decodeURIComponent(parts[parts.length - 2] || '') || IRON_FORGED_CLAN_NAME;
    const query = parseActivityQuery(url);
    const cacheKey = `osrs:rp:clan-activities:${name}:${JSON.stringify(query)}`;
    try {
      const { data } = await cachedJsonResponse({
        memory: runeProfileRouteCache,
        memoryTtlMs: RUNEPROFILE_MEMORY_TTL_MS,
        db,
        key: cacheKey,
        d1TtlMs: RUNEPROFILE_D1_TTL_MS,
        produce: async () => {
          const rp = runeProfileFromEnv(env);
          const raw = await rp.clans.activities(name, query);
          const activities = Array.isArray(raw?.activities)
            ? raw.activities.map((a) => enrichActivity(a))
            : [];
          return {
            ...raw,
            clan: name,
            activities,
            activityTypes: ACTIVITY_TYPES,
          };
        },
      });
      return json(data);
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

  // GET /osrs/runeprofile/clans/:name/feed
  // Homepage-friendly: pages RuneProfile for you until `limit` activities are gathered.
  // Query: limit (1-200, default 40), maxPages (1-20, default 6), activityTypes, from, to
  if (method === 'GET' && url.pathname.match(/^\/osrs\/runeprofile\/clans\/[^/]+\/feed$/)) {
    const parts = url.pathname.split('/');
    const name = decodeURIComponent(parts[parts.length - 2] || '') || IRON_FORGED_CLAN_NAME;
    const limitRaw = url.searchParams.get('limit');
    const maxPagesRaw = url.searchParams.get('maxPages');
    const activityTypes = url.searchParams.get('activityTypes') || undefined;
    const from = url.searchParams.get('from') || undefined;
    const to = url.searchParams.get('to') || undefined;
    const feedOpts = {
      limit: limitRaw != null ? Number(limitRaw) : 40,
      maxPages: maxPagesRaw != null ? Number(maxPagesRaw) : 6,
      activityTypes,
      from,
      to,
    };
    const cacheKey = `osrs:rp:clan-feed:${name}:${JSON.stringify(feedOpts)}`;
    try {
      const { data } = await cachedJsonResponse({
        memory: runeProfileRouteCache,
        memoryTtlMs: RUNEPROFILE_MEMORY_TTL_MS,
        db,
        key: cacheKey,
        d1TtlMs: RUNEPROFILE_D1_TTL_MS,
        produce: async () => {
          const rp = runeProfileFromEnv(env);
          const collected = await collectClanActivities(rp, name, feedOpts);
          return {
            ...collected,
            activities: collected.activities.map((a) => enrichActivity(a)),
            activityTypes: ACTIVITY_TYPES,
          };
        },
      });
      return json(data);
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

  return null;
}
