/**
 * Clan skills XP race (HTTP: `/clan/xp-race*`) — the clan races to “max”
 * one shared OSRS account by summing per-member skill XP gained since an
 * admin-configured start time. Public display name is admin-configurable.
 *
 * Rules:
 * - Goal is 99 in every skill (scaled by xp_scale). XP past 99 in a skill does
 *   not count toward race progress, rates, or contribution totals.
 * - Top combined contributor earns naming rights for the next run (tracked via
 *   topContributors on the published snapshot).
 *
 * Aggregation is cron-driven: one `runXpRaceSyncStep` per minute (roster →
 * WOM fetch → persist chunks → publish), same path as the admin button.
 * The HTTP read path only serves the published D1 snapshot.
 */

import { XP_FOR_99, levelFromXp, progressToNextLevel } from './osrsExperience.js';
import { getXpRaceModelPublicFields } from './clanXpRaceModel.js';

import { WOM_GROUP_ID, womGet } from './wom.js';

/** Roster reads are shared with every other group caller for this long. */
const WOM_ROSTER_TTL_MS = 60 * 60 * 1000;

/** Fallback public brand when no display_name is configured. */
export const DEFAULT_XP_RACE_DISPLAY_NAME = 'John Ironforged';
/** Soft cap for the configurable public brand string. */
const DISPLAY_NAME_MAX_LEN = 64;

/** Skills in in-game skills-tab order (row-major 3 columns), including Sailing. */
export const XP_RACE_SKILLS = [
  'attack',
  'hitpoints',
  'mining',
  'strength',
  'agility',
  'smithing',
  'defence',
  'herblore',
  'fishing',
  'ranged',
  'thieving',
  'cooking',
  'prayer',
  'crafting',
  'firemaking',
  'magic',
  'fletching',
  'woodcutting',
  'runecrafting',
  'slayer',
  'farming',
  'construction',
  'hunter',
  'sailing',
];

/** How many leaders to keep per skill in the published snapshot. */
const LEADERS_PER_SKILL = 25;
/** How many overall contributors to keep on the leaderboard snapshot. */
const LEADERBOARD_SIZE = 200;

/** Members written from staging → member_xp per interactive sync step. */
const PERSIST_CHUNK = 75;

/** Published aggregate snapshot key in clan_app_config. */
const SNAPSHOT_KEY = 'clan_xp_race::snapshot';

/** Sync cursor / roster state key in clan_app_config. */
const SYNC_STATE_KEY = 'clan_xp_race::sync_state';

/** Interactive staged-sync job state. */
const JOB_STATE_KEY = 'clan_xp_race::sync_job';
const BULK_FETCH_KEY = 'clan_xp_race::last_bulk_fetch';

/** Short-lived lock so overlapping cron ticks do not double WOM load. */
const LOCK_KEY = 'clan_xp_race::lock';
const LOCK_TTL_MS = 2 * 60 * 1000;

/** How stale the published snapshot may be before cron starts a new pass. */
export const XP_RACE_CRON_REFRESH_MS = 10 * 60 * 1000;

/** @type {boolean} */
let cronRunning = false;

/**
 * @param {string} rsn
 * @returns {string}
 */
function normalizeRsnKey(rsn) {
  return String(rsn || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * Formats an ETA in hours into a short human label.
 *
 * @param {number|null} etaHours
 * @returns {string|null}
 */
export function formatEtaLabel(etaHours) {
  if (etaHours == null || !Number.isFinite(etaHours) || etaHours < 0) return null;
  if (etaHours < 1) {
    const mins = Math.max(1, Math.round(etaHours * 60));
    return `~${mins}m`;
  }
  if (etaHours < 48) {
    const h = Math.round(etaHours);
    return `~${h}h`;
  }
  const days = etaHours / 24;
  if (days < 14) {
    return `~${days.toFixed(1)} days`;
  }
  if (days < 60) {
    return `~${Math.round(days)} days`;
  }
  const weeks = days / 7;
  if (weeks < 52) {
    return `~${weeks.toFixed(1)} weeks`;
  }
  const years = days / 365.25;
  return `~${years.toFixed(1)} years`;
}

/**
 * Normalizes clan-skills visibility scope.
 * Defaults to admiral (not open to all members).
 *
 * @param {unknown} value
 * @returns {'member' | 'admiral'}
 */
export function normalizeXpRaceVisibilityScope(value) {
  return String(value || '')
    .trim()
    .toLowerCase() === 'member'
    ? 'member'
    : 'admiral';
}

/**
 * Normalizes the public race display name shown in the site UI.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeXpRaceDisplayName(value) {
  // Strip C0 controls + DEL via code points (avoids eslint no-control-regex).
  const withoutControls = Array.from(String(value ?? ''))
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code > 0x1f && code !== 0x7f;
    })
    .join('');
  const cleaned = withoutControls.replace(/\s+/g, ' ').trim();
  if (!cleaned) return DEFAULT_XP_RACE_DISPLAY_NAME;
  return cleaned.slice(0, DISPLAY_NAME_MAX_LEN);
}

/**
 * Ensures XP-race D1 tables exist (idempotent).
 *
 * @param {D1Database} db
 */
export async function ensureXpRaceTables(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_xp_race_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        start_at TEXT NOT NULL,
        xp_scale REAL NOT NULL DEFAULT 1,
        visibility_scope TEXT NOT NULL DEFAULT 'admiral',
        display_name TEXT NOT NULL DEFAULT 'John Ironforged',
        ended_at TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_by TEXT
      )`,
    )
    .run();
  try {
    await db
      .prepare('ALTER TABLE clan_xp_race_config ADD COLUMN xp_scale REAL NOT NULL DEFAULT 1')
      .run();
  } catch {
    /* column already exists */
  }
  try {
    await db
      .prepare(
        `ALTER TABLE clan_xp_race_config ADD COLUMN visibility_scope TEXT NOT NULL DEFAULT 'admiral'`,
      )
      .run();
  } catch {
    /* column already exists */
  }
  try {
    await db
      .prepare(
        `ALTER TABLE clan_xp_race_config ADD COLUMN display_name TEXT NOT NULL DEFAULT 'John Ironforged'`,
      )
      .run();
  } catch {
    /* column already exists */
  }
  try {
    await db.prepare('ALTER TABLE clan_xp_race_config ADD COLUMN ended_at TEXT').run();
  } catch {
    /* column already exists */
  }
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_xp_race_member_xp (
        rsn_key TEXT NOT NULL,
        start_at TEXT NOT NULL,
        rsn TEXT NOT NULL,
        skills_json TEXT NOT NULL,
        counted_skills_json TEXT NOT NULL DEFAULT '{}',
        fetched_at TEXT NOT NULL,
        PRIMARY KEY (rsn_key, start_at)
      )`,
    )
    .run();
  try {
    await db
      .prepare(
        `ALTER TABLE clan_xp_race_member_xp ADD COLUMN counted_skills_json TEXT NOT NULL DEFAULT '{}'`,
      )
      .run();
  } catch {
    /* column already exists */
  }
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_clan_xp_race_member_xp_start
       ON clan_xp_race_member_xp(start_at)`,
    )
    .run();
  // Temporary holding area for WOM bulk-gained rows while an interactive sync job persists.
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS clan_xp_race_bulk_staging (
        rsn_key TEXT PRIMARY KEY,
        start_at TEXT NOT NULL,
        rsn TEXT NOT NULL,
        skills_json TEXT NOT NULL
      )`,
    )
    .run();
}

/**
 * Parses a skills XP map from JSON, clamping to non-negative integers.
 *
 * @param {unknown} raw
 * @returns {Record<string, number>}
 */
function parseSkillsMap(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw || '{}');
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object') return {};
  /** @type {Record<string, number>} */
  const out = {};
  for (const skill of XP_RACE_SKILLS) {
    const xp = Math.max(0, Math.floor(Number(obj[skill]) || 0));
    if (xp > 0) out[skill] = xp;
  }
  return out;
}

/**
 * Allocates `remaining` XP across members proportional to their growth deltas.
 * Remainder units go to members in deterministic rsn_key order.
 *
 * @param {Record<string, number>} nextCounted Mutable per-member counted XP for one skill.
 * @param {Array<{ key: string, growth: number }>} growthEntries Positive growth deltas.
 * @param {number} remaining XP still available before the skill hits 99.
 */
function allocateGrowthProportionally(nextCounted, growthEntries, remaining) {
  const totalGrowth = growthEntries.reduce((sum, row) => sum + row.growth, 0);
  if (totalGrowth <= 0 || remaining <= 0) return;

  let allocated = 0;
  /** @type {Array<{ key: string, frac: number }>} */
  const fracs = [];
  for (const row of growthEntries) {
    const exact = (remaining * row.growth) / totalGrowth;
    const whole = Math.floor(exact);
    nextCounted[row.key] = (nextCounted[row.key] || 0) + whole;
    allocated += whole;
    fracs.push({ key: row.key, frac: exact - whole });
  }

  let leftover = remaining - allocated;
  fracs.sort((a, b) => b.frac - a.frac || a.key.localeCompare(b.key));
  for (const row of fracs) {
    if (leftover <= 0) break;
    nextCounted[row.key] = (nextCounted[row.key] || 0) + 1;
    leftover -= 1;
  }
}

/**
 * Merges new WOM raw gains into durable counted XP with per-skill freeze at 99.
 *
 * Once a skill's clan counted total reaches `xpFor99Scaled`, further gains are ignored
 * for that skill (counted values are frozen). Credited XP never decreases unless the
 * pool is over the cap (e.g. XP scale lowered), in which case it is scaled down
 * proportionally.
 *
 * @param {Array<{ rsnKey: string, rsn: string, raw: Record<string, number>, counted: Record<string, number> }>} previousRows
 * @param {Map<string, { rsn: string, skills: Record<string, number> }>} newRawByKey Latest WOM gains by rsn key.
 * @param {number} xpFor99Scaled XP required for clan 99 in one skill.
 * @returns {{
 *   rows: Array<{ rsnKey: string, rsn: string, raw: Record<string, number>, counted: Record<string, number> }>,
 *   frozenSkills: string[],
 * }}
 */
export function computeCountedMerge(previousRows, newRawByKey, xpFor99Scaled) {
  const cap = Math.max(0, Math.floor(Number(xpFor99Scaled) || 0));
  /** @type {Map<string, { rsnKey: string, rsn: string, raw: Record<string, number>, counted: Record<string, number> }>} */
  const byKey = new Map();

  for (const row of previousRows || []) {
    const key = String(row.rsnKey || '');
    if (!key) continue;
    byKey.set(key, {
      rsnKey: key,
      rsn: String(row.rsn || ''),
      raw: { ...(row.raw || {}) },
      counted: { ...(row.counted || {}) },
    });
  }

  for (const [key, entry] of newRawByKey || []) {
    const rsnKey = String(key || '');
    if (!rsnKey) continue;
    const prev = byKey.get(rsnKey);
    const rsn = String(entry?.rsn || prev?.rsn || '');
    const raw = {};
    for (const skill of XP_RACE_SKILLS) {
      const xp = Math.max(0, Math.floor(Number(entry?.skills?.[skill]) || 0));
      if (xp > 0) raw[skill] = xp;
    }
    byKey.set(rsnKey, {
      rsnKey,
      rsn,
      raw,
      counted: { ...(prev?.counted || {}) },
    });
  }

  const keys = [...byKey.keys()].sort();
  /** @type {string[]} */
  const frozenSkills = [];

  for (const skill of XP_RACE_SKILLS) {
    /** @type {Record<string, number>} */
    const prevCounted = {};
    for (const key of keys) {
      prevCounted[key] = Math.max(0, Math.floor(Number(byKey.get(key)?.counted?.[skill]) || 0));
    }
    let prevSum = keys.reduce((sum, key) => sum + prevCounted[key], 0);

    // Scale-down path: admin lowered xp_scale so the 99 cap shrank under current credits.
    if (cap > 0 && prevSum > cap) {
      const factor = cap / prevSum;
      let assigned = 0;
      /** @type {Array<{ key: string, frac: number }>} */
      const fracs = [];
      for (const key of keys) {
        const exact = prevCounted[key] * factor;
        const whole = Math.floor(exact);
        prevCounted[key] = whole;
        assigned += whole;
        fracs.push({ key, frac: exact - whole });
      }
      let leftover = cap - assigned;
      fracs.sort((a, b) => b.frac - a.frac || a.key.localeCompare(b.key));
      for (const row of fracs) {
        if (leftover <= 0) break;
        prevCounted[row.key] += 1;
        leftover -= 1;
      }
      prevSum = cap;
    }

    /** @type {Record<string, number>} */
    const nextCounted = { ...prevCounted };

    if (cap <= 0 || prevSum >= cap) {
      frozenSkills.push(skill);
    } else {
      /** @type {Array<{ key: string, growth: number }>} */
      const growthEntries = [];
      for (const key of keys) {
        const row = byKey.get(key);
        const inLatest = newRawByKey?.has(key);
        // Only members in the latest WOM pull can grow; others keep prior credit.
        const desired = inLatest
          ? Math.max(0, Math.floor(Number(row?.raw?.[skill]) || 0))
          : prevCounted[key];
        const growth = Math.max(0, desired - prevCounted[key]);
        if (growth > 0) growthEntries.push({ key, growth });
      }

      const remaining = cap - prevSum;
      const totalGrowth = growthEntries.reduce((sum, row) => sum + row.growth, 0);
      if (totalGrowth > 0 && remaining > 0) {
        if (totalGrowth <= remaining) {
          for (const row of growthEntries) {
            nextCounted[row.key] = prevCounted[row.key] + row.growth;
          }
        } else {
          allocateGrowthProportionally(nextCounted, growthEntries, remaining);
        }
      }

      const nextSum = keys.reduce((sum, key) => sum + (nextCounted[key] || 0), 0);
      if (nextSum >= cap) frozenSkills.push(skill);
    }

    for (const key of keys) {
      const row = byKey.get(key);
      const xp = nextCounted[key] || 0;
      if (xp > 0) row.counted[skill] = xp;
      else delete row.counted[skill];
    }
  }

  return {
    rows: keys.map((key) => byKey.get(key)),
    frozenSkills,
  };
}

/**
 * Normalizes the XP-per-level scale multiplier.
 * `4` means each OSRS level requires 4× the usual XP (clan XP is divided by 4 for leveling).
 *
 * @param {unknown} value
 * @returns {number}
 */
export function normalizeXpScale(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(100, Math.max(0.25, Math.round(n * 1000) / 1000));
}

/**
 * Loads the singleton race config.
 *
 * @param {D1Database} db
 * `endedAt` is null until every tracked skill is capped; see `stampXpRaceEndedAt`.
 *
 * @returns {Promise<{ startAt: string|null, xpScale: number, visibilityScope: 'member'|'admiral', displayName: string, endedAt: string|null, updatedAt: string|null, updatedBy: string|null }>}
 */
export async function readXpRaceConfig(db) {
  const row = await db
    .prepare(
      'SELECT start_at, xp_scale, visibility_scope, display_name, ended_at, updated_at, updated_by FROM clan_xp_race_config WHERE id = 1',
    )
    .first()
    .catch(() => null);
  if (!row?.start_at) {
    return {
      startAt: null,
      xpScale: 1,
      visibilityScope: 'admiral',
      displayName: DEFAULT_XP_RACE_DISPLAY_NAME,
      endedAt: null,
      updatedAt: null,
      updatedBy: null,
    };
  }
  return {
    startAt: String(row.start_at),
    xpScale: normalizeXpScale(row.xp_scale ?? 1),
    visibilityScope: normalizeXpRaceVisibilityScope(row.visibility_scope),
    displayName: normalizeXpRaceDisplayName(row.display_name),
    endedAt: row.ended_at ? String(row.ended_at) : null,
    updatedAt: row.updated_at ? String(row.updated_at) : null,
    updatedBy: row.updated_by ? String(row.updated_by) : null,
  };
}

/**
 * @param {D1Database} db
 * @param {string} key
 * @returns {Promise<object|null>}
 */
async function readJsonConfig(db, key) {
  try {
    const row = await db
      .prepare('SELECT value FROM clan_app_config WHERE key = ?')
      .bind(key)
      .first();
    if (!row?.value) return null;
    return JSON.parse(row.value);
  } catch {
    return null;
  }
}

/**
 * @param {D1Database} db
 * @param {string} key
 * @param {object} value
 */
async function writeJsonConfig(db, key, value) {
  await db
    .prepare(
      'INSERT OR REPLACE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
    )
    .bind(key, JSON.stringify(value))
    .run();
}

/**
 * Clears published snapshot + member rows + sync cursor for a (re)start.
 *
 * @param {D1Database} db
 * @param {string|null} [keepStartAt] When set, only delete member rows for other windows.
 */
async function resetXpRaceData(db, keepStartAt = null) {
  try {
    if (keepStartAt) {
      await db
        .prepare('DELETE FROM clan_xp_race_member_xp WHERE start_at != ?')
        .bind(keepStartAt)
        .run();
    } else {
      await db.prepare('DELETE FROM clan_xp_race_member_xp').run();
    }
  } catch {
    /* table may not exist yet */
  }
  try {
    await db.prepare('DELETE FROM clan_app_config WHERE key = ?').bind(SNAPSHOT_KEY).run();
    await db.prepare('DELETE FROM clan_app_config WHERE key = ?').bind(SYNC_STATE_KEY).run();
    await db.prepare('DELETE FROM clan_app_config WHERE key = ?').bind(JOB_STATE_KEY).run();
    await db.prepare('DELETE FROM clan_app_config WHERE key = ?').bind(LOCK_KEY).run();
    await db.prepare('DELETE FROM clan_xp_race_bulk_staging').run();
  } catch {
    /* best-effort */
  }
}

/**
 * Upserts race config. Changing `startAt` resets aggregation; changing only
 * `xpScale`, visibility, or display name keeps member XP (scale change republishes).
 *
 * @param {D1Database} db
 * @param {{ startAt: string, xpScale?: number, visibilityScope?: string, displayName?: string, updatedBy?: string|null }} input
 * @returns {Promise<{ startAt: string, xpScale: number, visibilityScope: 'member'|'admiral', displayName: string, endedAt: string|null, resetData: boolean }>}
 */
export async function writeXpRaceConfig(db, input) {
  await ensureXpRaceTables(db);
  const prev = await readXpRaceConfig(db);
  const startIso = new Date(Date.parse(input.startAt)).toISOString();
  const xpScale = normalizeXpScale(input.xpScale ?? prev.xpScale ?? 1);
  const visibilityScope = normalizeXpRaceVisibilityScope(
    input.visibilityScope ?? prev.visibilityScope ?? 'admiral',
  );
  const displayName = normalizeXpRaceDisplayName(
    input.displayName ?? prev.displayName ?? DEFAULT_XP_RACE_DISPLAY_NAME,
  );
  const startChanged = !prev.startAt || prev.startAt !== startIso;
  const scaleChanged = prev.xpScale !== xpScale;

  // A new start_at is a new race: clear any completion stamp, or the next race renders as
  // already-finished with the previous race's end date. Editing scale/visibility/name only
  // keeps the existing stamp.
  const endedAt = startChanged ? null : prev.endedAt;

  await db
    .prepare(
      `INSERT INTO clan_xp_race_config (id, start_at, xp_scale, visibility_scope, display_name, ended_at, updated_at, updated_by)
       VALUES (1, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
       ON CONFLICT(id) DO UPDATE SET
         start_at = excluded.start_at,
         xp_scale = excluded.xp_scale,
         visibility_scope = excluded.visibility_scope,
         display_name = excluded.display_name,
         ended_at = excluded.ended_at,
         updated_at = CURRENT_TIMESTAMP,
         updated_by = excluded.updated_by`,
    )
    .bind(startIso, xpScale, visibilityScope, displayName, endedAt, input.updatedBy || null)
    .run();

  if (startChanged) {
    await resetXpRaceData(db, startIso);
    await writeJsonConfig(db, SYNC_STATE_KEY, {
      startAt: startIso,
      roster: [],
      rosterFetchedAt: null,
      cursor: 0,
      pass: 0,
      lastTickAt: null,
      lastError: null,
      syncedThisPass: 0,
    });
  } else if (scaleChanged) {
    // Scale change: rebuild the published snapshot from existing member XP.
    await republishXpRaceSnapshot(db, startIso, xpScale);
  }

  return {
    startAt: startIso,
    xpScale,
    visibilityScope,
    displayName,
    endedAt,
    resetData: startChanged,
  };
}

/**
 * Rebuilds and publishes the clan skills snapshot from durable member XP rows.
 *
 * @param {D1Database} db
 * @param {string} startIso
 * @param {number} [xpScale]
 */
export async function republishXpRaceSnapshot(db, startIso, xpScale) {
  const sync = (await readJsonConfig(db, SYNC_STATE_KEY)) || {};
  const scale = normalizeXpScale(xpScale ?? (await readXpRaceConfig(db)).xpScale);
  // Re-apply freeze rules when scale changes so counted XP matches the new 99 cap.
  await recomputeCountedXp(db, startIso, scale);
  const snapshot = await buildSnapshotFromDb(
    db,
    startIso,
    {
      memberCount: Number(sync.cursor) || Number(sync.syncedThisPass) || 0,
      syncedMembers: Number(sync.syncedThisPass) || 0,
      pass: Number(sync.pass) || 0,
      cursor: Number(sync.cursor) || 0,
      syncedThisPass: Number(sync.syncedThisPass) || 0,
      lastTickAt: sync.lastTickAt || null,
    },
    scale,
  );
  // Prefer live tracked count from the built snapshot when sync meta was empty.
  if (!snapshot.memberCount && snapshot.trackedMembers) {
    snapshot.memberCount = snapshot.trackedMembers;
  }
  await writeJsonConfig(db, SNAPSHOT_KEY, snapshot);
}

/**
 * Extracts display RSNs from a WOM group payload (`memberships` on GET /groups/:id).
 *
 * @param {unknown} memberships
 * @returns {string[]}
 */
function rsnsFromMemberships(memberships) {
  if (!Array.isArray(memberships)) return [];
  const names = [];
  const seen = new Set();
  for (const row of memberships) {
    const rsn = String(row?.player?.displayName || row?.player?.username || '').trim();
    if (!rsn) continue;
    const key = normalizeRsnKey(rsn);
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(rsn);
  }
  return names;
}

/**
 * Loads roster RSNs from WOM group details (preferred) with ironforged_members fallback.
 * Note: `/groups/:id/members` is not a WOM endpoint (404) — use GET `/groups/:id` memberships.
 *
 * @param {D1Database} db
 * @param {Record<string, unknown>} env
 * @returns {Promise<string[]>}
 */
async function loadRosterRsns(db, env) {
  const groupResult = await womGet(env, `/groups/${WOM_GROUP_ID}`, {
    agent: 'ClanXpRace',
    ttlMs: WOM_ROSTER_TTL_MS,
    timeoutMs: 20000,
    retries: 1,
  });
  if (groupResult.ok) {
    const fromMemberships = rsnsFromMemberships(groupResult.data?.memberships);
    if (fromMemberships.length > 0) return fromMemberships;
  }

  // Fallback: overall hiscores also returns the full member list.
  const hiscoresResult = await womGet(env, `/groups/${WOM_GROUP_ID}/hiscores?metric=overall`, {
    agent: 'ClanXpRace',
    ttlMs: WOM_ROSTER_TTL_MS,
    timeoutMs: 20000,
    retries: 1,
  });
  if (hiscoresResult.ok && Array.isArray(hiscoresResult.data)) {
    const names = [];
    const seen = new Set();
    for (const row of hiscoresResult.data) {
      const rsn = String(row?.player?.displayName || row?.player?.username || '').trim();
      if (!rsn) continue;
      const key = normalizeRsnKey(rsn);
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(rsn);
    }
    if (names.length > 0) return names;
  }

  try {
    const { results } = await db
      .prepare(
        `SELECT nickname, rsn_key FROM ironforged_members
         WHERE is_banned = 0 AND is_blacklisted = 0
         ORDER BY nickname COLLATE NOCASE`,
      )
      .all();
    const names = [];
    const seen = new Set();
    for (const row of results || []) {
      const rsn = String(row.nickname || row.rsn_key || '')
        .replace(/-/g, ' ')
        .trim();
      if (!rsn) continue;
      const key = normalizeRsnKey(rsn);
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(rsn);
    }
    return names;
  } catch {
    return [];
  }
}

/**
 * Maps a WOM bulk-gained row into per-skill XP gained for our skill set.
 *
 * @param {{ data?: Array<{ metric?: string, gained?: number }> }} entry
 * @returns {Record<string, number>}
 */
function skillsFromBulkEntry(entry) {
  /** @type {Record<string, number>} */
  const skills = Object.fromEntries(XP_RACE_SKILLS.map((s) => [s, 0]));
  for (const row of entry?.data || []) {
    let metric = String(row?.metric || '');
    if (metric === 'runecraft') metric = 'runecrafting';
    if (!(metric in skills)) continue;
    const gained = Math.floor(Number(row?.gained) || 0);
    skills[metric] = gained > 0 ? gained : 0;
  }
  return skills;
}

/**
 * Fetches every member's skill gains for the race window in one WOM call.
 *
 * @param {string} startIso
 * @param {string} endIso
 * @param {Record<string, unknown>} env
 * @param {{ timeoutMs?: number, attempts?: number }} [opts]
 * @returns {Promise<Array<{ rsn: string, skills: Record<string, number> }>|null>}
 */
async function fetchGroupBulkSkillGains(startIso, endIso, env, opts = {}) {
  const path = `/groups/${WOM_GROUP_ID}/bulk-gained?startDate=${encodeURIComponent(startIso)}&endDate=${encodeURIComponent(endIso)}`;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 45000;
  // One retry on network/5xx inside womGet. A 429 is never retried: it opens the shared breaker.
  const retries = Number(opts.attempts) > 1 ? 1 : 0;
  // The window end moves with the clock, so caching by path would only fill D1.
  const res = await womGet(env, path, { agent: 'ClanXpRace', ttlMs: 0, timeoutMs, retries });
  if (!res?.ok || !Array.isArray(res.data)) return null;

  const out = [];
  for (const entry of res.data) {
    const rsn = String(entry?.player?.displayName || entry?.player?.username || '').trim();
    if (!rsn) continue;
    out.push({ rsn, skills: skillsFromBulkEntry(entry) });
  }
  return out;
}

/**
 * Builds the clan-as-player payload from persisted member XP rows.
 *
 * @param {D1Database} db
 * @param {string} startIso
 * @param {{ memberCount?: number, syncedMembers?: number, pass?: number, lastTickAt?: string|null, cursor?: number, syncedThisPass?: number }} [syncMeta]
 * @param {number} [xpScale] XP-per-level multiplier (4 = 4× XP needed per level).
 * @returns {Promise<object>}
 */
/**
 * Loads durable member XP rows (raw WOM + counted-toward-99) for a race window.
 *
 * @param {D1Database} db
 * @param {string} startIso
 * @returns {Promise<Array<{ rsnKey: string, rsn: string, raw: Record<string, number>, counted: Record<string, number>, fetchedAt: string|null }>>}
 */
async function loadMemberXpRows(db, startIso) {
  const { results } = await db
    .prepare(
      `SELECT rsn_key, rsn, skills_json, counted_skills_json, fetched_at
       FROM clan_xp_race_member_xp WHERE start_at = ?`,
    )
    .bind(startIso)
    .all()
    .catch(async () => {
      // Pre-migration DBs may lack counted_skills_json — fall back to raw-only.
      const fallback = await db
        .prepare(
          `SELECT rsn_key, rsn, skills_json, fetched_at FROM clan_xp_race_member_xp WHERE start_at = ?`,
        )
        .bind(startIso)
        .all();
      return fallback;
    });

  return (results || []).map((row) => ({
    rsnKey: String(row.rsn_key || ''),
    rsn: String(row.rsn || ''),
    raw: parseSkillsMap(row.skills_json),
    counted: parseSkillsMap(row.counted_skills_json),
    fetchedAt: row.fetched_at ? String(row.fetched_at) : null,
  }));
}

/**
 * Records the moment race completion was first *observed* — the pass on which every
 * tracked skill's clan counted total has reached `xpFor99Scaled`. Takes the frozen-skill
 * list straight from `computeCountedMerge` so "is it capped" has exactly one definition.
 *
 * This is an observation timestamp, not the instant the last XP was earned. The cron
 * completes a full roster pass roughly every 20 minutes, so for any future race the
 * stamp lands within ~20 minutes of the real event. The first John Ironforged race is
 * the exception: it capped days before this detection shipped, so its `ended_at` is the
 * deploy date — when completion was noticed, not when it happened.
 *
 * Both guards live in SQL so the write is atomic:
 * - `ended_at IS NULL` — first detection wins; later passes never overwrite it.
 * - `start_at = ?` — the stamp belongs to one race window. `writeXpRaceConfig` clears the
 *   column when `start_at` changes, so a finished race's date can never leak into the next.
 *
 * @param {D1Database} db
 * @param {string} startIso Race window this completion belongs to.
 * @param {string[]} frozenSkills Skills at cap, as returned by `computeCountedMerge`.
 * @returns {Promise<string|null>} ISO-8601 UTC stamp when this call was the first
 *   detection, else null (not complete, or already stamped).
 */
export async function stampXpRaceEndedAt(db, startIso, frozenSkills) {
  if (!Array.isArray(frozenSkills) || frozenSkills.length < XP_RACE_SKILLS.length) return null;
  const endedAt = new Date().toISOString();
  const res = await db
    .prepare(
      `UPDATE clan_xp_race_config SET ended_at = ?
       WHERE id = 1 AND start_at = ? AND ended_at IS NULL`,
    )
    .bind(endedAt, startIso)
    .run()
    .catch(() => null);
  return Number(res?.meta?.changes) > 0 ? endedAt : null;
}

/**
 * Recomputes durable counted XP from stored raw WOM gains + prior counted freeze state.
 * Also the single place race completion is detected — see `stampXpRaceEndedAt`.
 *
 * @param {D1Database} db
 * @param {string} startIso
 * @param {number} xpScale
 * @returns {Promise<{ frozenSkills: string[], memberCount: number }>}
 */
async function recomputeCountedXp(db, startIso, xpScale) {
  const scale = normalizeXpScale(xpScale);
  const xpFor99Scaled = Math.ceil(XP_FOR_99 * scale);
  const previous = await loadMemberXpRows(db, startIso);
  /** @type {Map<string, { rsn: string, skills: Record<string, number> }>} */
  const newRawByKey = new Map();
  for (const row of previous) {
    if (!row.rsnKey) continue;
    newRawByKey.set(row.rsnKey, { rsn: row.rsn, skills: row.raw });
  }
  const { rows, frozenSkills } = computeCountedMerge(previous, newRawByKey, xpFor99Scaled);

  const stmt = db.prepare(
    `UPDATE clan_xp_race_member_xp
     SET counted_skills_json = ?, rsn = ?
     WHERE rsn_key = ? AND start_at = ?`,
  );
  const CHUNK = 50;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const slice = rows.slice(i, i + CHUNK);
    await db.batch(
      slice.map((row) =>
        stmt.bind(JSON.stringify(row.counted || {}), row.rsn, row.rsnKey, startIso),
      ),
    );
  }
  // Both publish paths (cron/admin sync and republish) funnel through here, so this is the
  // one place completion has to be detected.
  await stampXpRaceEndedAt(db, startIso, frozenSkills);
  return { frozenSkills, memberCount: rows.length };
}

async function buildSnapshotFromDb(db, startIso, syncMeta = {}, xpScale = 1) {
  const startMs = Date.parse(startIso);
  const endMs = Date.now();
  const elapsedHours = Math.max(0, (endMs - startMs) / (1000 * 60 * 60));
  const scale = normalizeXpScale(xpScale);
  const xpFor99Scaled = Math.ceil(XP_FOR_99 * scale);

  const memberRows = await loadMemberXpRows(db, startIso);

  /** @type {Record<string, number>} Raw WOM sums (may exceed 99). */
  const skillTotalsRaw = Object.fromEntries(XP_RACE_SKILLS.map((s) => [s, 0]));
  /** @type {Record<string, number>} Counted-toward-99 clan totals. */
  const skillTotalsCounted = Object.fromEntries(XP_RACE_SKILLS.map((s) => [s, 0]));
  /** @type {Record<string, Array<{ rsn: string, xp: number }>>} */
  const skillLeaders = Object.fromEntries(XP_RACE_SKILLS.map((s) => [s, []]));
  /** @type {Map<string, number>} Combined counted XP per RSN (naming-rights race). */
  const contributorTotals = new Map();

  let trackedMembers = 0;
  for (const row of memberRows) {
    trackedMembers += 1;
    const rsn = String(row.rsn || '');
    let memberCombined = 0;
    for (const skill of XP_RACE_SKILLS) {
      const rawXp = Math.max(0, Math.floor(Number(row.raw?.[skill]) || 0));
      // Prefer durable counted XP; fall back to raw (capped) before the first freeze pass.
      const countedXp = Math.max(0, Math.floor(Number(row.counted?.[skill]) || 0));
      const xp =
        countedXp > 0 || Object.keys(row.counted || {}).length > 0
          ? countedXp
          : Math.min(rawXp, xpFor99Scaled);
      if (rawXp > 0) skillTotalsRaw[skill] += rawXp;
      if (xp <= 0) continue;
      skillTotalsCounted[skill] += xp;
      skillLeaders[skill].push({ rsn, xp });
      memberCombined += xp;
    }
    if (rsn && memberCombined > 0) {
      contributorTotals.set(rsn, (contributorTotals.get(rsn) || 0) + memberCombined);
    }
  }

  for (const skill of XP_RACE_SKILLS) {
    skillLeaders[skill].sort((a, b) => b.xp - a.xp);
    skillLeaders[skill] = skillLeaders[skill].slice(0, LEADERS_PER_SKILL);
  }

  const topContributors = [...contributorTotals.entries()]
    .map(([rsn, xp]) => ({ rsn, xp }))
    .sort((a, b) => b.xp - a.xp)
    .slice(0, LEADERBOARD_SIZE);

  const frozenSkills = XP_RACE_SKILLS.filter(
    (skill) => (skillTotalsCounted[skill] || 0) >= xpFor99Scaled,
  );

  let totalGainedXp = 0;
  let xpToMax = 0;
  let totalLevel = 0;
  let virtualTotalLevel = 0;

  const skillsOut = XP_RACE_SKILLS.map((skill) => {
    const rawXp = skillTotalsRaw[skill] || 0;
    const xp = Math.min(skillTotalsCounted[skill] || 0, xpFor99Scaled);
    totalGainedXp += xp;
    // Scale stretches the XP table: effective XP for leveling is counted / scale.
    const effectiveXp = Math.floor(xp / scale);
    const progress = progressToNextLevel(effectiveXp);
    const virtualLevel = levelFromXp(effectiveXp);
    const level = Math.min(99, virtualLevel);
    totalLevel += level;
    virtualTotalLevel += virtualLevel;
    const to99 = Math.max(0, xpFor99Scaled - xp);
    xpToMax += to99;
    const skillEtaHours = elapsedHours > 0 && xp > 0 ? to99 / (xp / elapsedHours) : null;
    const frozen = frozenSkills.includes(skill);
    return {
      skill,
      xp,
      xpRaw: rawXp,
      effectiveXp,
      level,
      virtualLevel,
      progress01: progress.progress01,
      xpTo99: to99,
      frozen,
      etaHours: skillEtaHours != null && Number.isFinite(skillEtaHours) ? skillEtaHours : null,
      etaLabel: formatEtaLabel(skillEtaHours),
      leaders: skillLeaders[skill],
    };
  });

  const xpPerHour = elapsedHours > 0 ? totalGainedXp / elapsedHours : 0;
  const etaHours = xpPerHour > 1 && xpToMax > 0 ? xpToMax / xpPerHour : xpToMax === 0 ? 0 : null;

  const memberCount = Number(syncMeta.memberCount) || trackedMembers;

  return {
    startAt: startIso,
    computedAt: new Date(endMs).toISOString(),
    memberCount,
    trackedMembers,
    // Every member with any counted XP > 0. `topContributors` is truncated to
    // LEADERBOARD_SIZE, so it cannot stand in for this count.
    contributorCount: contributorTotals.size,
    elapsedHours,
    skills: skillsOut,
    topContributors,
    frozenSkills,
    frozenSkillCount: frozenSkills.length,
    totalLevel,
    virtualTotalLevel,
    totalGainedXp,
    xpToMax,
    xpPerHour,
    etaHours,
    etaLabel: formatEtaLabel(etaHours),
    xpFor99: XP_FOR_99,
    xpFor99Scaled,
    xpScale: scale,
    sync: {
      pass: Number(syncMeta.pass) || 0,
      cursor: Number(syncMeta.cursor) || 0,
      syncedThisPass: Number(syncMeta.syncedThisPass) || trackedMembers,
      lastTickAt: syncMeta.lastTickAt || null,
      rosterSize: memberCount,
    },
  };
}

/**
 * Empty ready payload used before the race starts (future start_at).
 *
 * @param {string} startIso
 * @param {number} [xpScale]
 */
function emptyFuturePayload(startIso, xpScale = 1) {
  const scale = normalizeXpScale(xpScale);
  const xpFor99Scaled = Math.ceil(XP_FOR_99 * scale);
  return {
    startAt: startIso,
    computedAt: new Date().toISOString(),
    memberCount: 0,
    trackedMembers: 0,
    contributorCount: 0,
    elapsedHours: 0,
    skills: XP_RACE_SKILLS.map((skill) => ({
      skill,
      xp: 0,
      xpRaw: 0,
      effectiveXp: 0,
      level: 1,
      virtualLevel: 1,
      progress01: 0,
      xpTo99: xpFor99Scaled,
      frozen: false,
      etaHours: null,
      etaLabel: null,
      leaders: [],
    })),
    topContributors: [],
    frozenSkills: [],
    frozenSkillCount: 0,
    totalLevel: XP_RACE_SKILLS.length,
    virtualTotalLevel: XP_RACE_SKILLS.length,
    totalGainedXp: 0,
    xpToMax: xpFor99Scaled * XP_RACE_SKILLS.length,
    xpPerHour: 0,
    etaHours: null,
    etaLabel: null,
    xpFor99: XP_FOR_99,
    xpFor99Scaled,
    xpScale: scale,
    future: true,
  };
}

/**
 * Clears staging rows for a race window.
 *
 * @param {D1Database} db
 * @param {string} startIso
 */
async function clearBulkStaging(db, startIso) {
  await db
    .prepare('DELETE FROM clan_xp_race_bulk_staging WHERE start_at = ?')
    .bind(startIso)
    .run()
    .catch(() => {});
}

/**
 * Writes bulk-gained rows into the staging table (chunked D1 batches).
 *
 * @param {D1Database} db
 * @param {string} startIso
 * @param {Array<{ rsn: string, skills: Record<string, number> }>} bulk
 */
async function writeBulkToStaging(db, startIso, bulk) {
  await clearBulkStaging(db, startIso);
  const stmt = db.prepare(
    `INSERT INTO clan_xp_race_bulk_staging (rsn_key, start_at, rsn, skills_json)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(rsn_key) DO UPDATE SET
       start_at = excluded.start_at,
       rsn = excluded.rsn,
       skills_json = excluded.skills_json`,
  );
  const CHUNK = 50;
  for (let i = 0; i < bulk.length; i += CHUNK) {
    const slice = bulk.slice(i, i + CHUNK);
    await db.batch(
      slice.map((row) =>
        stmt.bind(normalizeRsnKey(row.rsn), startIso, row.rsn, JSON.stringify(row.skills)),
      ),
    );
  }
}

/**
 * Moves a chunk of staging rows into the durable member XP table.
 *
 * @param {D1Database} db
 * @param {string} startIso
 * @param {string} fetchedAt
 * @param {number} offset
 * @param {number} limit
 * @returns {Promise<number>} Rows written.
 */
async function persistStagingChunk(db, startIso, fetchedAt, offset, limit) {
  const { results } = await db
    .prepare(
      `SELECT rsn_key, rsn, skills_json FROM clan_xp_race_bulk_staging
       WHERE start_at = ?
       ORDER BY rsn_key
       LIMIT ? OFFSET ?`,
    )
    .bind(startIso, limit, offset)
    .all();
  const rows = results || [];
  if (rows.length === 0) return 0;

  // Upsert raw WOM gains only — counted_skills_json is preserved for freeze continuity.
  const stmt = db.prepare(
    `INSERT INTO clan_xp_race_member_xp (rsn_key, start_at, rsn, skills_json, counted_skills_json, fetched_at)
     VALUES (?, ?, ?, ?, '{}', ?)
     ON CONFLICT(rsn_key, start_at) DO UPDATE SET
       rsn = excluded.rsn,
       skills_json = excluded.skills_json,
       fetched_at = excluded.fetched_at`,
  );
  await db.batch(
    rows.map((row) => stmt.bind(row.rsn_key, startIso, row.rsn, row.skills_json, fetchedAt)),
  );
  return rows.length;
}

/**
 * One interactive sync stage for the admin UI (prepare → fetch → persist chunks → publish).
 * Call repeatedly until `done` or `error`. Pass `{ reset: true }` to start a new job.
 *
 * @param {D1Database} db
 * @param {Record<string, unknown>} env
 * @param {{ reset?: boolean, womTimeoutMs?: number, womAttempts?: number }} [opts]
 * @returns {Promise<object>}
 */
export async function runXpRaceSyncStep(db, env, opts = {}) {
  await ensureXpRaceTables(db);
  const config = await readXpRaceConfig(db);
  if (!config.startAt) {
    return {
      done: true,
      error: 'unconfigured',
      phase: 'error',
      phaseLabel: 'Race start is not configured',
      progress01: 0,
    };
  }

  const startMs = Date.parse(config.startAt);
  if (!Number.isFinite(startMs)) {
    return {
      done: true,
      error: 'invalid_start',
      phase: 'error',
      phaseLabel: 'Invalid race start',
      progress01: 0,
    };
  }
  const startIso = new Date(startMs).toISOString();
  const xpScale = normalizeXpScale(config.xpScale);
  if (startMs > Date.now()) {
    const future = emptyFuturePayload(startIso, xpScale);
    await writeJsonConfig(db, SNAPSHOT_KEY, future);
    return {
      done: true,
      skipped: true,
      reason: 'future_start',
      phase: 'done',
      phaseLabel: 'Race has not started yet',
      progress01: 1,
      rosterSize: 0,
      persisted: 0,
    };
  }

  let job = (await readJsonConfig(db, JOB_STATE_KEY)) || {};
  const reset = Boolean(opts.reset) || !job.active || job.startAt !== startIso;

  if (reset) {
    const roster = await loadRosterRsns(db, env);
    // Do not wipe member_xp — counted freeze state must survive interactive syncs.
    await clearBulkStaging(db, startIso);
    job = {
      active: true,
      startAt: startIso,
      phase: 'fetch',
      rosterSize: roster.length,
      persisted: 0,
      staged: 0,
      fetchedAt: null,
      error: null,
      pass: (Number((await readJsonConfig(db, SYNC_STATE_KEY))?.pass) || 0) + 1,
    };
    await writeJsonConfig(db, JOB_STATE_KEY, job);
    await writeJsonConfig(db, SYNC_STATE_KEY, {
      startAt: startIso,
      roster,
      rosterFetchedAt: new Date().toISOString(),
      cursor: 0,
      pass: job.pass,
      lastTickAt: new Date().toISOString(),
      lastError: null,
      syncedThisPass: 0,
    });
    return {
      done: false,
      phase: 'roster',
      phaseLabel: `Loaded roster (${roster.length} members)`,
      progress01: 0.08,
      rosterSize: roster.length,
      persisted: 0,
      staged: 0,
    };
  }

  if (job.phase === 'fetch') {
    // The bulk-gained call is uncached, so cap it to one per refresh window across resets and callers.
    const lastFetchAt = Date.parse(String((await readJsonConfig(db, BULK_FETCH_KEY))?.at || ''));
    if (Number.isFinite(lastFetchAt) && Date.now() - lastFetchAt < XP_RACE_CRON_REFRESH_MS) {
      return {
        done: true,
        phase: 'cooldown',
        phaseLabel: 'Wise Old Man was asked in the last 10 minutes; try again shortly',
        progress01: 0,
        rosterSize: job.rosterSize || 0,
        persisted: 0,
        staged: 0,
      };
    }
    await writeJsonConfig(db, BULK_FETCH_KEY, { at: new Date().toISOString() });
    const endIso = new Date().toISOString();
    const bulk = await fetchGroupBulkSkillGains(startIso, endIso, env, {
      timeoutMs: opts.womTimeoutMs,
      attempts: opts.womAttempts,
    });
    if (!bulk || bulk.length === 0) {
      job.active = false;
      job.phase = 'error';
      job.error = 'bulk_gained_failed';
      await writeJsonConfig(db, JOB_STATE_KEY, job);
      return {
        done: true,
        error: 'bulk_gained_failed',
        phase: 'error',
        phaseLabel: 'Failed to fetch clan gains from Wise Old Man',
        progress01: 0.2,
        rosterSize: Number(job.rosterSize) || 0,
        persisted: 0,
      };
    }
    await writeBulkToStaging(db, startIso, bulk);
    job.phase = 'persist';
    job.staged = bulk.length;
    job.rosterSize = bulk.length;
    job.persisted = 0;
    job.fetchedAt = endIso;
    job.error = null;
    await writeJsonConfig(db, JOB_STATE_KEY, job);
    return {
      done: false,
      phase: 'fetch',
      phaseLabel: `Fetched gains for ${bulk.length} members`,
      progress01: 0.35,
      rosterSize: bulk.length,
      persisted: 0,
      staged: bulk.length,
    };
  }

  if (job.phase === 'persist') {
    const fetchedAt = job.fetchedAt || new Date().toISOString();
    const staged = Number(job.staged) || 0;
    const offset = Number(job.persisted) || 0;
    const written = await persistStagingChunk(db, startIso, fetchedAt, offset, PERSIST_CHUNK);
    const persisted = offset + written;
    job.persisted = persisted;

    if (written === 0 || persisted >= staged) {
      job.phase = 'publish';
      await writeJsonConfig(db, JOB_STATE_KEY, job);
      return {
        done: false,
        phase: 'persist',
        phaseLabel: `Cached ${persisted}/${staged} members`,
        progress01: 0.9,
        rosterSize: staged,
        persisted,
        staged,
      };
    }

    await writeJsonConfig(db, JOB_STATE_KEY, job);
    const persistProgress = staged > 0 ? persisted / staged : 1;
    return {
      done: false,
      phase: 'persist',
      phaseLabel: `Caching members ${persisted}/${staged}`,
      progress01: 0.35 + persistProgress * 0.55,
      rosterSize: staged,
      persisted,
      staged,
    };
  }

  if (job.phase === 'publish') {
    const endIso = job.fetchedAt || new Date().toISOString();
    const staged = Number(job.staged) || 0;
    await clearBulkStaging(db, startIso);
    await recomputeCountedXp(db, startIso, xpScale);
    await writeJsonConfig(db, SYNC_STATE_KEY, {
      startAt: startIso,
      roster: [],
      rosterFetchedAt: endIso,
      cursor: staged,
      pass: Number(job.pass) || 1,
      lastTickAt: endIso,
      lastError: null,
      syncedThisPass: staged,
    });
    const snapshot = await buildSnapshotFromDb(
      db,
      startIso,
      {
        memberCount: staged,
        syncedMembers: staged,
        pass: Number(job.pass) || 1,
        cursor: staged,
        syncedThisPass: staged,
        lastTickAt: endIso,
      },
      xpScale,
    );
    await writeJsonConfig(db, SNAPSHOT_KEY, snapshot);
    job.active = false;
    job.phase = 'done';
    await writeJsonConfig(db, JOB_STATE_KEY, job);
    return {
      done: true,
      phase: 'done',
      phaseLabel: 'Sync complete',
      progress01: 1,
      rosterSize: staged,
      persisted: staged,
      staged,
      synced: staged,
      cursor: staged,
      pass: Number(job.pass) || 1,
    };
  }

  return {
    done: true,
    phase: 'done',
    phaseLabel: 'Nothing to do',
    progress01: 1,
    rosterSize: Number(job.rosterSize) || 0,
    persisted: Number(job.persisted) || 0,
  };
}

/**
 * Decides whether this cron minute should continue a job, start a new pass, or wait.
 *
 * @param {{ active?: boolean }|null|undefined} job
 * @param {{ computedAt?: string }|null|undefined} snapshot
 * @param {number} [nowMs]
 * @param {number} [refreshMs]
 * @returns {{ action: 'skip'|'step'|'start', reason: string }}
 */
export function planXpRaceCronTick(
  job,
  snapshot,
  nowMs = Date.now(),
  refreshMs = XP_RACE_CRON_REFRESH_MS,
) {
  if (job && job.active) {
    return { action: 'step', reason: 'continue' };
  }
  const computedAt = snapshot?.computedAt ? Date.parse(String(snapshot.computedAt)) : NaN;
  if (Number.isFinite(computedAt) && nowMs - computedAt < refreshMs) {
    return { action: 'skip', reason: 'fresh' };
  }
  return { action: 'start', reason: Number.isFinite(computedAt) ? 'stale' : 'missing' };
}

/**
 * Scheduled entrypoint: one sync stage per minute (same path as the admin button).
 *
 * @param {Record<string, unknown>} env
 * @returns {Promise<object>}
 */
export async function runClanXpRaceCron(env) {
  if (cronRunning) return { skipped: true, reason: 'overlap_memory' };
  const db = env?.EVENT_TRACK_DB;
  if (!db) return { skipped: true, reason: 'no_db' };

  cronRunning = true;
  try {
    await ensureXpRaceTables(db);

    // D1 lock across isolates.
    const lockRow = await db
      .prepare('SELECT value FROM clan_app_config WHERE key = ?')
      .bind(LOCK_KEY)
      .first()
      .catch(() => null);
    const lockTs = Number(lockRow?.value) || 0;
    if (lockTs > 0 && Date.now() - lockTs < LOCK_TTL_MS) {
      return { skipped: true, reason: 'overlap_lock' };
    }
    await db
      .prepare(
        'INSERT OR REPLACE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
      )
      .bind(LOCK_KEY, String(Date.now()))
      .run()
      .catch(() => {});

    try {
      const job = (await readJsonConfig(db, JOB_STATE_KEY)) || {};
      const snapshot = (await readJsonConfig(db, SNAPSHOT_KEY)) || {};
      const plan = planXpRaceCronTick(job, snapshot);
      if (plan.action === 'skip') {
        return { skipped: true, reason: plan.reason };
      }
      const summary = await runXpRaceSyncStep(db, env, {
        reset: plan.action === 'start',
        womTimeoutMs: 20000,
        womAttempts: 2,
      });
      console.log('[clan-xp-race]', JSON.stringify({ ...summary, cronPlan: plan.reason }));
      return summary;
    } finally {
      await db
        .prepare(
          'INSERT OR REPLACE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
        )
        .bind(LOCK_KEY, '0')
        .run()
        .catch(() => {});
    }
  } finally {
    cronRunning = false;
  }
}

/**
 * Serves the published XP race snapshot (read-only — no WOM work).
 *
 * Status is one of `unconfigured` | `ready` | `warming` | `completed`. `completed` means
 * every tracked skill is capped and `endedAt` is set; it carries the same body as `ready`.
 *
 * All timestamps (`startAt`, `endedAt`, `computedAt`) are ISO-8601 UTC — the client is
 * responsible for rendering them in the viewer's local timezone. Note `endedAt` records
 * when completion was *observed* by the sync, not when the final XP was earned; see
 * `stampXpRaceEndedAt`.
 *
 * @param {D1Database} db
 * @param {Record<string, unknown>} _env
 * @returns {Promise<{ status: string, [key: string]: unknown }>}
 */
export async function getXpRaceResponse(db, _env = {}) {
  await ensureXpRaceTables(db);
  const config = await readXpRaceConfig(db);
  const displayName = config.displayName || DEFAULT_XP_RACE_DISPLAY_NAME;
  const model = await getXpRaceModelPublicFields(db);
  if (!config.startAt) {
    return {
      status: 'unconfigured',
      startAt: null,
      endedAt: null,
      xpScale: 1,
      displayName,
      ...model,
    };
  }

  const startMs = Date.parse(config.startAt);
  if (!Number.isFinite(startMs)) {
    return {
      status: 'unconfigured',
      startAt: null,
      endedAt: null,
      xpScale: config.xpScale,
      displayName,
      error: 'Invalid start_at',
      ...model,
    };
  }
  const startIso = new Date(startMs).toISOString();
  const xpScale = normalizeXpScale(config.xpScale);

  if (startMs > Date.now()) {
    return {
      status: 'ready',
      displayName,
      endedAt: null,
      ...model,
      ...emptyFuturePayload(startIso, xpScale),
    };
  }

  let snapshot = await readJsonConfig(db, SNAPSHOT_KEY);
  const sync = (await readJsonConfig(db, SYNC_STATE_KEY)) || {};

  if (!snapshot || snapshot.startAt !== startIso) {
    return {
      status: 'warming',
      startAt: startIso,
      endedAt: config.endedAt,
      xpScale,
      displayName,
      ...model,
      sync: {
        pass: Number(sync.pass) || 0,
        cursor: Number(sync.cursor) || 0,
        rosterSize: Array.isArray(sync.roster) ? sync.roster.length : 0,
        syncedThisPass: Number(sync.syncedThisPass) || 0,
        lastTickAt: sync.lastTickAt || null,
      },
    };
  }

  // Rebuild when scale changes, or when an older snapshot predates the leaderboard /
  // counted-XP freeze fields (skills show XP but topContributors is missing/empty).
  const scaleChanged = normalizeXpScale(snapshot.xpScale) !== xpScale;
  const missingLeaderboard =
    !Array.isArray(snapshot.topContributors) ||
    (snapshot.topContributors.length === 0 && Number(snapshot.totalGainedXp) > 0);
  let endedAt = config.endedAt;
  if (scaleChanged || missingLeaderboard) {
    await republishXpRaceSnapshot(db, startIso, xpScale);
    snapshot = (await readJsonConfig(db, SNAPSHOT_KEY)) || snapshot;
    // Republishing recomputes counted XP and may itself be the first completion detection.
    endedAt = (await readXpRaceConfig(db)).endedAt;
  }

  const ageMs = snapshot.computedAt ? Date.now() - Date.parse(snapshot.computedAt) : null;
  return {
    status: endedAt ? 'completed' : 'ready',
    ...snapshot,
    endedAt,
    xpScale,
    displayName,
    ...model,
    cached: true,
    cache_age_ms: Number.isFinite(ageMs) ? ageMs : null,
  };
}
