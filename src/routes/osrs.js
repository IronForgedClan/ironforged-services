/**
 * OSRS Routes
 * OSRS API integration (WOM, RuneProfile)
 */

import { json, error } from '../utils/response.js';
import { initOsrsTables } from '../db/init.js';
import { cachedJsonResponse } from '../lib/d1JsonCache.js';
import { WOM_GROUP_ID, womGet } from '../lib/wom.js';
import {
  ACTIVITY_TYPES,
  IRON_FORGED_CLAN_NAME,
  RuneProfileError,
  collectClanActivities,
  combatLevel,
  enrichActivity,
  parseTimestamp,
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
 * Handle OSRS routes
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @returns {Promise<Response|null>}
 */
export async function handleOsrsRoutes(request, env, url) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  // Ensure tables exist
  await initOsrsTables(db);

  // =========================================================================
  // WISE OLD MAN API
  // =========================================================================

  // The open /osrs/wom/player, /player/update, /player/gains, /group, /group/members and /search
  // pass-throughs were removed 2026-10-16: nothing called them, and they let anyone spend this
  // Worker's WOM quota. WOM reads go through lib/wom.js.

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
    const cacheKey = `osrs:wom:botw-sotw:${groupId}`;

    try {
      const { data } = await cachedJsonResponse({
        memory: botwSotwCache,
        memoryTtlMs: BOTW_SOTW_MEMORY_TTL_MS,
        db,
        key: cacheKey,
        d1TtlMs: BOTW_SOTW_D1_TTL_MS,
        produce: () => fetchLiveBotwSotw(env),
      });
      return json(data);
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // =========================================================================
  // ITEM ICONS
  // =========================================================================

  // =========================================================================
  // RUNEPROFILE API (proxied — applies User-Agent + optional RUNEPROFILE_API_KEY)
  // Docs: https://api.runeprofile.com/v1/docs
  // =========================================================================

  // GET /osrs/runeprofile/accounts/:username — summary (+ derived combatLevel / timestamps)
  if (method === 'GET' && url.pathname.match(/^\/osrs\/runeprofile\/accounts\/[^/]+$/)) {
    const username = decodeURIComponent(url.pathname.split('/').pop() || '');
    if (!username) return error('username is required', 400);
    try {
      const rp = runeProfileFromEnv(env);
      const summary = await rp.accounts.summary(username);
      return json({
        ...summary,
        createdAtMs: parseTimestamp(summary?.createdAt)?.getTime() ?? null,
        updatedAtMs: parseTimestamp(summary?.updatedAt)?.getTime() ?? null,
      });
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

  // GET /osrs/runeprofile/accounts/:username/skills
  if (method === 'GET' && url.pathname.match(/^\/osrs\/runeprofile\/accounts\/[^/]+\/skills$/)) {
    const username = decodeURIComponent(url.pathname.split('/')[5] || '');
    if (!username) return error('username is required', 400);
    try {
      const rp = runeProfileFromEnv(env);
      const skills = await rp.accounts.skills(username);
      const totalLevel = skills.reduce((sum, s) => sum + (Number(s.level) || 0), 0);
      const totalXp = skills.reduce((sum, s) => sum + (Number(s.xp) || 0), 0);
      return json({
        data: skills,
        totalLevel,
        totalXp,
        combatLevel: combatLevel(skills),
      });
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

  // GET /osrs/runeprofile/accounts/:username/quests
  if (method === 'GET' && url.pathname.match(/^\/osrs\/runeprofile\/accounts\/[^/]+\/quests$/)) {
    const username = decodeURIComponent(url.pathname.split('/')[5] || '');
    if (!username) return error('username is required', 400);
    try {
      const rp = runeProfileFromEnv(env);
      const data = await rp.accounts.quests(username);
      return json({ data });
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

  // GET /osrs/runeprofile/accounts/:username/achievement-diaries
  if (
    method === 'GET' &&
    url.pathname.match(/^\/osrs\/runeprofile\/accounts\/[^/]+\/achievement-diaries$/)
  ) {
    const username = decodeURIComponent(url.pathname.split('/')[5] || '');
    if (!username) return error('username is required', 400);
    try {
      const rp = runeProfileFromEnv(env);
      const data = await rp.accounts.achievementDiaries(username);
      return json({ data });
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

  // GET /osrs/runeprofile/accounts/:username/combat-achievements
  if (
    method === 'GET' &&
    url.pathname.match(/^\/osrs\/runeprofile\/accounts\/[^/]+\/combat-achievements$/)
  ) {
    const username = decodeURIComponent(url.pathname.split('/')[5] || '');
    if (!username) return error('username is required', 400);
    try {
      const rp = runeProfileFromEnv(env);
      const data = await rp.accounts.combatAchievements(username);
      return json({ data });
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

  // GET /osrs/runeprofile/accounts/:username/combat-achievements/tasks
  if (
    method === 'GET' &&
    url.pathname.match(/^\/osrs\/runeprofile\/accounts\/[^/]+\/combat-achievements\/tasks$/)
  ) {
    const username = decodeURIComponent(url.pathname.split('/')[5] || '');
    if (!username) return error('username is required', 400);
    try {
      const rp = runeProfileFromEnv(env);
      const data = await rp.accounts.combatAchievementTasks(username);
      return json(data);
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

  // GET /osrs/runeprofile/accounts/:username/collection-log[/{tab}[/{page}]]
  if (
    method === 'GET' &&
    url.pathname.match(
      /^\/osrs\/runeprofile\/accounts\/[^/]+\/collection-log(?:\/[^/]+(?:\/[^/]+)?)?$/,
    )
  ) {
    const parts = url.pathname.split('/').map((p) => decodeURIComponent(p));
    // ['', 'osrs', 'runeprofile', 'accounts', username, 'collection-log', tab?, page?]
    const username = parts[4] || '';
    const tab = parts[6] || null;
    const page = parts[7] || null;
    if (!username) return error('username is required', 400);
    try {
      const rp = runeProfileFromEnv(env);
      if (tab && page) return json(await rp.accounts.collectionLogPage(username, tab, page));
      if (tab) return json(await rp.accounts.collectionLogTab(username, tab));
      return json(await rp.accounts.collectionLog(username));
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

  // GET /osrs/runeprofile/accounts/:username/activities
  if (
    method === 'GET' &&
    url.pathname.match(/^\/osrs\/runeprofile\/accounts\/[^/]+\/activities$/)
  ) {
    const username = decodeURIComponent(url.pathname.split('/')[5] || '');
    if (!username) return error('username is required', 400);
    try {
      const rp = runeProfileFromEnv(env);
      const data = await rp.accounts.activities(username, parseActivityQuery(url));
      const activities = Array.isArray(data?.activities)
        ? data.activities.map((a) => enrichActivity(a))
        : [];
      return json({ ...data, activities, activityTypes: ACTIVITY_TYPES });
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

  // GET /osrs/runeprofile/accounts/:username/full — heavy; prefer individual endpoints
  if (method === 'GET' && url.pathname.match(/^\/osrs\/runeprofile\/accounts\/[^/]+\/full$/)) {
    const username = decodeURIComponent(url.pathname.split('/')[5] || '');
    if (!username) return error('username is required', 400);
    try {
      const rp = runeProfileFromEnv(env);
      const data = await rp.accounts.full(username);
      return json({
        ...data,
        combatLevel: combatLevel(data?.skills),
        createdAtMs: parseTimestamp(data?.createdAt)?.getTime() ?? null,
        updatedAtMs: parseTimestamp(data?.updatedAt)?.getTime() ?? null,
      });
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

  // GET /osrs/runeprofile/clans/:name — clan info + member page (default Iron Forged)
  if (method === 'GET' && url.pathname.match(/^\/osrs\/runeprofile\/clans\/[^/]+$/)) {
    const name = decodeURIComponent(url.pathname.split('/').pop() || '') || IRON_FORGED_CLAN_NAME;
    try {
      const rp = runeProfileFromEnv(env);
      const cursor = url.searchParams.get('cursor') || undefined;
      const direction = url.searchParams.get('direction') || undefined;
      const limitRaw = url.searchParams.get('limit');
      const limit = limitRaw != null ? Number(limitRaw) : undefined;
      const data = await rp.clans.info(name, {
        ...(cursor ? { cursor } : {}),
        ...(direction ? { direction } : {}),
        ...(Number.isFinite(limit) ? { limit } : {}),
      });
      return json(data);
    } catch (err) {
      return runeProfileHttpError(err);
    }
  }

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

  // GET /osrs/runeprofile/meta — activity type enum + CDN bases for frontend wiring
  if (method === 'GET' && url.pathname === '/osrs/runeprofile/meta') {
    return json({
      activityTypes: ACTIVITY_TYPES,
      defaults: { clan: IRON_FORGED_CLAN_NAME },
      cdn: {
        itemIcon: 'https://cdn.runeprofile.com/item/{itemId}.png',
        profileOg: 'https://runeprofile.com/og/{username}.png',
        profilePage: 'https://www.runeprofile.com/{username}',
      },
    });
  }

  return null;
}
