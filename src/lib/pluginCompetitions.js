/**
 * Clan spotlight competitions for the RuneLite plugin (GET /plugins/competitions in
 * routes/publicApi.js): the active Boss/Skill of the Day/Week competitions from the clan's WOM
 * group, with standings.
 *
 * Also the last finished competition of each kind (BOTD, BOTW, SOTW, SOTD), so players can see
 * the final standings.
 *
 * WOM budget: one group list call plus one detail call per active spotlight, at most once per
 * 15 minutes. A finished competition never changes, so its detail is cached for 7 days: about one
 * or two new calls a day as each BOTD and weekly spotlight ends. The list path is the same one the site's BOTW/SOTW route reads, so wom.js serves it
 * from the shared cache. Plugins only ever read this cache; they never call WOM.
 * Set PLUGIN_COMPETITIONS=off to switch the route off (the plugin then hides the section).
 */

import { cachedJsonResponse } from './d1JsonCache.js';
import { WOM_GROUP_ID, womGet } from './wom.js';

const TTL_MS = 15 * 60 * 1000;
const ENDED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Finished competitions older than this are not shown. */
const RECENT_MS = 8 * 24 * 60 * 60 * 1000;
const MEMORY_TTL_MS = 5 * 60 * 1000;

/** @type {Map<string, { at: number, value: object }>} */
const memory = new Map();

/** BOTD, BOTW, SOTW, SOTD and their spelled-out forms ("Boss of the Day", "Skill of the Week"). */
const SPOTLIGHT = /\b[BS]OT[A-Z]\b|\b(?:boss|skill) of the\b/i;

/** @param {unknown} title */
export function isSpotlightTitle(title) {
  return SPOTLIGHT.test(String(title || ''));
}

/**
 * "BOTD", "BOTW", "SOTW" or "SOTD" for a spotlight title (spelled-out forms included), else null.
 *
 * @param {unknown} title
 */
export function spotlightKind(title) {
  const text = String(title || '');
  const short = text.match(/\b([BS]OT[DW])\b/i);
  if (short) return short[1].toUpperCase();
  const long = text.match(/\b(boss|skill) of the (day|week)\b/i);
  return long ? `${long[1][0]}OT${long[2][0]}`.toUpperCase() : null;
}

/**
 * @param {any} c
 * @param {number} nowMs
 */
function isActive(c, nowMs) {
  const start = Date.parse(String(c?.startsAt || ''));
  const end = Date.parse(String(c?.endsAt || ''));
  return Number.isFinite(start) && Number.isFinite(end) && nowMs >= start && nowMs <= end;
}

/**
 * Plugin shape of one WOM competition (detail form carries participations): everyone ranked by
 * gain, so the plugin can show the top 10 and find the player's own place locally.
 *
 * @param {any} c
 */
export function shapeCompetition(c) {
  const standings = (Array.isArray(c?.participations) ? c.participations : [])
    .map((p) => ({
      rsn: String(p?.player?.displayName ?? p?.player?.username ?? ''),
      gained: Number(p?.progress?.gained) || 0,
    }))
    .filter((p) => p.rsn)
    .sort((a, b) => b.gained - a.gained);
  return {
    id: Number(c.id),
    title: String(c.title || ''),
    metric: String(c.metric || ''),
    startsAt: c.startsAt,
    endsAt: c.endsAt,
    ended: Date.parse(String(c.endsAt || '')) < Date.now(),
    standings,
  };
}

/**
 * Active spotlight competitions, newest first, from a WOM group competition list.
 *
 * @param {unknown} list
 * @param {number} nowMs
 */
export function pickActiveSpotlights(list, nowMs) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(
      (c) => isSpotlightTitle(c?.title) && isActive(c, nowMs) && Number.isFinite(Number(c?.id)),
    )
    .sort((a, b) => Date.parse(b.startsAt) - Date.parse(a.startsAt));
}

/**
 * The most recently finished competition of each spotlight kind, ended within the last 8 days.
 *
 * @param {unknown} list
 * @param {number} nowMs
 */
export function pickLastEnded(list, nowMs) {
  if (!Array.isArray(list)) return [];
  /** @type {Map<string, any>} */
  const byKind = new Map();
  for (const c of list) {
    const kind = spotlightKind(c?.title);
    const end = Date.parse(String(c?.endsAt || ''));
    if (!kind || !Number.isFinite(end) || end >= nowMs || nowMs - end > RECENT_MS) continue;
    if (!Number.isFinite(Number(c?.id))) continue;
    const kept = byKind.get(kind);
    if (!kept || Date.parse(kept.endsAt) < end) byKind.set(kind, c);
  }
  return [...byKind.values()].sort((a, b) => Date.parse(b.endsAt) - Date.parse(a.endsAt));
}

/** @param {Record<string, any>} env */
async function fetchLive(env) {
  const opts = { agent: 'PluginCompetitions', ttlMs: TTL_MS };
  const listRes = await womGet(env, `/groups/${WOM_GROUP_ID}/competitions?limit=100`, opts);
  if (!listRes.ok) throw new Error(`WOM competitions error: ${listRes.status}`);
  const now = Date.now();
  const detail = async (c, ttlMs) => {
    const res = await womGet(env, `/competitions/${Number(c.id)}`, { ...opts, ttlMs });
    return shapeCompetition(res.ok ? res.data : c);
  };
  const competitions = await Promise.all([
    ...pickActiveSpotlights(listRes.data, now).map((c) => detail(c, TTL_MS)),
    ...pickLastEnded(listRes.data, now).map((c) => detail(c, ENDED_TTL_MS)),
  ]);
  return { competitions };
}

/**
 * @param {Record<string, any>} env
 * @returns {Promise<{ disabled: true } | { competitions: object[], cache: string }>}
 */
export async function getPluginCompetitions(env) {
  if (String(env.PLUGIN_COMPETITIONS || '').toLowerCase() === 'off') return { disabled: true };
  const { data, source } = await cachedJsonResponse({
    memory,
    memoryTtlMs: MEMORY_TTL_MS,
    db: env.EVENT_TRACK_DB,
    key: `plugins:wom:competitions:${WOM_GROUP_ID}`,
    d1TtlMs: TTL_MS,
    produce: () => fetchLive(env),
  });
  return { ...data, cache: source };
}
