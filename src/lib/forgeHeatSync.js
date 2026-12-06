/**
 * Forge Heat: gather the inputs, compute, store one row a day.
 *
 * The maths lives in forgeHeat.js and stays pure. This file is the I/O around
 * it — Wise Old Man for hours, RuneProfile for achievements, D1 for the row.
 *
 * Both clients already exist in this Worker, so nothing new is introduced:
 * WOM group gains are the same call /osrs/wom/group/month-stats makes, and the
 * clan activity feed comes from collectClanActivities, which pages the clan as
 * a whole rather than fetching per member. That sidesteps the subrequest and
 * rate-limit problem the spec flags for a per-member fan-out.
 */

import { FORGE_HEAT_CONFIG, computeHeat } from './forgeHeat.js';
import {
  IRON_FORGED_CLAN_NAME,
  collectClanActivities,
  runeProfileFromEnv,
} from './runeprofile/index.js';
import { WOM_GROUP_ID, womGet } from './wom.js';

/** Group gains are shared with the staff month stats through womGet's cache. */
const WOM_GAINS_TTL_MS = 30 * 60 * 1000;

/** RSNs differ by case and separator between sources; compare on this. */
export function normaliseRsn(rsn) {
  return String(rsn ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');
}

const todayUtc = () => new Date().toISOString().slice(0, 10);

/** How often the reading is recomputed (4 WOM group calls each). Storage is still one row per day. */
export const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

async function womGained(env, metric, period) {
  const res = await womGet(
    env,
    `/groups/${WOM_GROUP_ID}/gained?metric=${metric}&period=${period}`,
    {
      agent: 'Forge-Heat',
      ttlMs: WOM_GAINS_TTL_MS,
    },
  );
  if (!res.ok) throw new Error(`WOM ${metric}/${period} ${res.status}`);
  return Array.isArray(res.data) ? res.data : [];
}

/** `[{ player, data: { gained } }]` keyed by normalised RSN. */
function gainsByRsn(rows) {
  const out = new Map();
  for (const row of rows) {
    const rsn = row?.player?.displayName ?? row?.player?.username;
    const gained = Number(row?.data?.gained);
    if (!rsn || !Number.isFinite(gained)) continue;
    out.set(normaliseRsn(rsn), { rsn, gained: Math.max(0, gained) });
  }
  return out;
}

/** Tier or level for an activity, wherever RuneProfile put it. */
function activityDetail(activity) {
  const data = activity?.data ?? {};
  const text = String(activity?.description ?? '');
  const tier =
    data.tier ??
    data.tierName ??
    /\b(easy|medium|hard|elite|master|grandmaster)\b/i.exec(text)?.[1];
  const level = data.level ?? Number(/\blevel\s+(\d+)/i.exec(text)?.[1]);
  return { tier, level };
}

export async function gatherForgeHeatInputs(env, now = Date.now()) {
  const windowEnd = now;
  const windowStart = now - FORGE_HEAT_CONFIG.windowDays * 864e5;

  // WOM is required. Without it there is no reading, so the caller keeps
  // yesterday's row and marks the response stale rather than guessing.
  const [ehpWeek, ehbWeek, ehpMonth, ehbMonth] = await Promise.all([
    womGained(env, 'ehp', 'week'),
    womGained(env, 'ehb', 'week'),
    womGained(env, 'ehp', 'month'),
    womGained(env, 'ehb', 'month'),
  ]);

  const ehp = gainsByRsn(ehpWeek);
  const ehb = gainsByRsn(ehbWeek);
  const ehpM = gainsByRsn(ehpMonth);
  const ehbM = gainsByRsn(ehbMonth);

  // Activities are fetched clan-wide for the window, not per member.
  let activities = [];
  let runeProfileFailed = false;
  try {
    const rp = runeProfileFromEnv(env);
    const feed = await collectClanActivities(rp, IRON_FORGED_CLAN_NAME, {
      from: new Date(windowStart).toISOString(),
      to: new Date(windowEnd).toISOString(),
      limit: 200,
      maxPages: 20,
    });
    activities = feed?.activities ?? [];
  } catch (error) {
    runeProfileFailed = true;
    console.warn('forge-heat: RuneProfile failed', error?.message ?? error);
  }

  const byRsn = new Map();
  const touch = (rsn) => {
    const key = normaliseRsn(rsn);
    if (!byRsn.has(key)) byRsn.set(key, { rsn, ehp: 0, ehb: 0, activities: [], firstSeenAt: null });
    return byRsn.get(key);
  };

  for (const v of ehp.values()) touch(v.rsn).ehp = v.gained;
  for (const v of ehb.values()) touch(v.rsn).ehb = v.gained;

  const unmatched = [];
  for (const activity of activities) {
    const rsn = activity?.accountUsername ?? activity?.account?.username;
    if (!rsn) continue;
    const key = normaliseRsn(rsn);
    if (!byRsn.has(key) && !ehpM.has(key) && !ehbM.has(key)) unmatched.push(rsn);
    const { tier, level } = activityDetail(activity);
    touch(rsn).activities.push({
      id: activity.id,
      type: activity.type,
      at: activity.createdAt,
      // RuneProfile often sends no description; the raw type name reads as a
      // database column on the homepage, so soften it.
      label: activity.description || String(activity.type ?? '').replace(/_/g, ' '),
      tier,
      level,
    });
  }
  if (unmatched.length) {
    console.warn('forge-heat: RSNs with no WOM match', [...new Set(unmatched)].slice(0, 20));
  }

  // Active roster over 30 days: any EHP+EHB, or at least one counted activity.
  const roster = new Set();
  for (const [key, v] of ehpM) if (v.gained > 0) roster.add(key);
  for (const [key, v] of ehbM) if (v.gained > 0) roster.add(key);
  for (const [key, member] of byRsn) if (member.activities.length) roster.add(key);

  const runeProfileMembers = new Set(
    [...byRsn.entries()].filter(([, m]) => m.activities.length).map(([key]) => key),
  );

  return {
    windowStart,
    windowEnd,
    activeMembers: roster.size,
    runeProfileMembers: runeProfileMembers.size,
    members: [...byRsn.values()],
    runeProfileFailed,
  };
}

/**
 * Remember when each member's RuneProfile first showed up, so a first upload
 * of somebody's whole history cannot flood one day's score.
 *
 * On the very first run every member looks new, which would discard the whole
 * clan's activities and hold the achievement component at zero until the
 * window moved past today — a week of a dead bar. The guard is meant for a
 * member who newly appears, so the founding roster is recorded as already
 * present before the window opened.
 *
 * @param {boolean} backdate - True on the first run, when there is no history.
 */
async function applyFirstSeen(db, inputs, backdate = false) {
  const now = backdate
    ? new Date(inputs.windowStart - 864e5).toISOString()
    : new Date().toISOString();
  for (const member of inputs.members) {
    const key = normaliseRsn(member.rsn);
    const row = await db
      .prepare('SELECT first_seen_at FROM forge_heat_member_seen WHERE rsn = ?')
      .bind(key)
      .first();
    if (row?.first_seen_at) {
      member.firstSeenAt = row.first_seen_at;
      continue;
    }
    await db
      .prepare('INSERT OR IGNORE INTO forge_heat_member_seen (rsn, first_seen_at) VALUES (?, ?)')
      .bind(key, now)
      .run();
    member.firstSeenAt = now;
  }
}

/**
 * Both tables, created on demand. init.js also declares them, but that runs
 * on its own schedule and the cron should not depend on having been there
 * first.
 */
export async function ensureForgeHeatTables(db) {
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS forge_heat (date TEXT PRIMARY KEY, heat REAL NOT NULL, raw REAL, participation REAL, effort REAL, achievements REAL, active_members INTEGER, runeprofile_members INTEGER, participants INTEGER, capped_hours REAL, capped_points REAL, stage TEXT, stale INTEGER DEFAULT 0, failures INTEGER DEFAULT 0, sparks TEXT, updated_at TEXT)',
    )
    .run();
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS forge_heat_member_seen (rsn TEXT PRIMARY KEY, first_seen_at TEXT NOT NULL)',
    )
    .run();
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS forge_heat_state (id INTEGER PRIMARY KEY CHECK (id = 1), attempted_at TEXT)',
    )
    .run();
}

export async function readLatestForgeHeat(db) {
  // Before the first cron run the table may not exist. That is "no reading
  // yet", not a server error.
  let row;
  try {
    row = await db.prepare('SELECT * FROM forge_heat ORDER BY date DESC LIMIT 1').first();
  } catch {
    return null;
  }
  if (!row) return null;

  const history = await db
    .prepare('SELECT date, heat FROM forge_heat ORDER BY date DESC LIMIT 14')
    .all();

  return {
    heat: row.heat,
    stage: row.stage,
    updatedAt: row.updated_at,
    stale: Boolean(row.stale),
    components: {
      participation: row.participation,
      effort: row.effort,
      achievements: row.achievements,
    },
    inputs: {
      activeMembers: row.active_members,
      runeProfileMembers: row.runeprofile_members,
      participants: row.participants,
      cappedHours: row.capped_hours,
      cappedPoints: row.capped_points,
    },
    sparks: JSON.parse(row.sparks || '[]').slice(0, 3),
    history: (history?.results ?? []).reverse(),
  };
}

/**
 * Recompute at most every six hours. The Worker's cron fires every minute, so
 * this returns early while today's row is still fresh.
 *
 * Storage stays one row per day — the history chart and the 90-day retention
 * are daily — so each pass rewrites today's row in place rather than
 * appending.
 */
export async function runForgeHeatCron(env, { force = false } = {}) {
  const db = env.EVENT_TRACK_DB;
  if (!db) return { skipped: 'no EVENT_TRACK_DB' };

  await ensureForgeHeatTables(db);

  const date = todayUtc();
  const existing = await db
    .prepare('SELECT date, updated_at FROM forge_heat WHERE date = ?')
    .bind(date)
    .first();

  if (existing && !force) {
    const writtenAt = Date.parse(existing.updated_at ?? '');
    const ageMs = Number.isFinite(writtenAt) ? Date.now() - writtenAt : Infinity;
    if (ageMs < REFRESH_INTERVAL_MS) {
      return { skipped: 'computed within six hours', ageMs };
    }
  }

  if (!force) {
    const state = await db
      .prepare('SELECT attempted_at FROM forge_heat_state WHERE id = 1')
      .first();
    const attemptedAt = Date.parse(state?.attempted_at ?? '');
    if (Number.isFinite(attemptedAt) && Date.now() - attemptedAt < REFRESH_INTERVAL_MS) {
      return { skipped: 'attempted within six hours' };
    }
  }
  // Stamp the attempt before calling WOM so a failure waits for the next interval instead of retrying every minute.
  await db
    .prepare(
      'INSERT INTO forge_heat_state (id, attempted_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET attempted_at = excluded.attempted_at',
    )
    .bind(new Date().toISOString())
    .run();

  // Smoothing must read *yesterday*, not the row this run is about to
  // replace. Smoothing against today's own last value would compound the
  // same 0.6 factor twenty-four times a day: the number would race to raw
  // and the forge would stop cooling gradually, which is the whole point.
  const previous = await db
    .prepare('SELECT heat FROM forge_heat WHERE date < ? ORDER BY date DESC LIMIT 1')
    .bind(date)
    .first();
  const previousHeat = previous ? Number(previous.heat) : null;

  let inputs;
  try {
    inputs = await gatherForgeHeatInputs(env);
  } catch (error) {
    // WOM is the one source we cannot do without. Keep yesterday's number.
    console.error('forge-heat: skipping run', error?.message ?? error);
    if (previousHeat != null) {
      await db
        .prepare('UPDATE forge_heat SET stale = 1 WHERE date = (SELECT MAX(date) FROM forge_heat)')
        .run();
    }
    return { skipped: 'wom failed', stale: true };
  }

  await applyFirstSeen(db, inputs, previousHeat == null);
  const result = computeHeat(inputs, FORGE_HEAT_CONFIG, previousHeat);

  await db
    .prepare(
      `INSERT INTO forge_heat (date, heat, raw, participation, effort, achievements,
			 active_members, runeprofile_members, participants, capped_hours, capped_points,
			 stage, stale, failures, sparks, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(date) DO UPDATE SET
			   heat = excluded.heat,
			   raw = excluded.raw,
			   participation = excluded.participation,
			   effort = excluded.effort,
			   achievements = excluded.achievements,
			   active_members = excluded.active_members,
			   runeprofile_members = excluded.runeprofile_members,
			   participants = excluded.participants,
			   capped_hours = excluded.capped_hours,
			   capped_points = excluded.capped_points,
			   stage = excluded.stage,
			   stale = excluded.stale,
			   failures = excluded.failures,
			   sparks = excluded.sparks,
			   updated_at = excluded.updated_at`,
    )
    .bind(
      date,
      result.heat,
      result.raw,
      result.components.participation,
      result.components.effort,
      result.components.achievements,
      result.inputs.activeMembers,
      result.inputs.runeProfileMembers,
      result.inputs.participants,
      result.inputs.cappedHours,
      result.inputs.cappedPoints,
      result.stage,
      inputs.runeProfileFailed ? 1 : 0,
      inputs.runeProfileFailed ? 1 : 0,
      JSON.stringify(result.sparks.slice(0, 20)),
      new Date().toISOString(),
    )
    .run();

  if (result.unknownTypes.length) {
    console.warn('forge-heat: unscored activity types', result.unknownTypes);
  }

  // Keep 90 days.
  await db.prepare("DELETE FROM forge_heat WHERE date < date('now', '-90 day')").run();

  return { date, heat: result.heat, stage: result.stage, unknownTypes: result.unknownTypes };
}
