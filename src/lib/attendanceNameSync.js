/**
 * Sync Wise Old Man approved name changes onto attendance rows.
 *
 * Reads the Iron Forged group's name-change feed (one WOM request per 50 changes)
 * instead of each member's name history, and applies renames to attendance
 * `name` and `host`. The cron works at most once a day and stops paging at the
 * newest change it has already handled, so a normal day costs one WOM request.
 */

import { normalizeRsnKey } from './ironforgedApi.js';
import { WOM_GROUP_ID, womGet } from './wom.js';

/** WOM's page size cap for group name changes. */
const FEED_PAGE_SIZE = 50;

/** Pages the cron reads at most per run (it stops earlier at the last handled change). */
const CRON_MAX_PAGES = 4;

/** Pages a staff scan reads: the newest 500 changes. */
const SCAN_MAX_PAGES = 10;

/** Minimum gap between cron runs. */
const CRON_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** @type {boolean} */
let cronRunning = false;

/**
 * Ensures name-sync cursor table exists on ATTENDANCE_DB.
 *
 * @param {D1Database} db
 * @returns {Promise<void>}
 */
export async function ensureAttendanceNameSyncState(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS attendance_name_sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        "offset" INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT,
        last_applied_json TEXT,
        last_error TEXT,
        roster_json TEXT
      )`,
    )
    .run();
  try {
    await db.prepare(`ALTER TABLE attendance_name_sync_state ADD COLUMN roster_json TEXT`).run();
  } catch {
    // Column already exists.
  }
  await db
    .prepare(
      `INSERT OR IGNORE INTO attendance_name_sync_state (id, "offset", updated_at)
       VALUES (1, 0, NULL)`,
    )
    .run();
}

/**
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
function sanitizeName(value, maxLength = 50) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
}

/**
 * Distinct attendance name/host values keyed by normalized RSN, with row counts.
 *
 * @param {D1Database} db
 * @returns {Promise<{
 *   nameCounts: Map<string, { display: string, count: number }>,
 *   hostCounts: Map<string, { display: string, count: number }>,
 *   presentKeys: Set<string>
 * }>}
 */
export async function listAttendanceNameKeys(db) {
  const nameCounts = new Map();
  const hostCounts = new Map();
  const presentKeys = new Set();

  const { results: nameRows } = await db
    .prepare(
      `SELECT name AS value, COUNT(*) AS count
       FROM attendance
       WHERE name IS NOT NULL AND TRIM(name) != ''
       GROUP BY name`,
    )
    .all();
  for (const row of nameRows || []) {
    const display = String(row.value || '').trim();
    const key = normalizeRsnKey(display);
    if (!key) continue;
    presentKeys.add(key);
    const count = Number(row.count) || 0;
    const prev = nameCounts.get(key);
    if (!prev) {
      nameCounts.set(key, { display, count });
    } else {
      nameCounts.set(key, {
        display: display.length > prev.display.length ? display : prev.display,
        count: prev.count + count,
      });
    }
  }

  const { results: hostRows } = await db
    .prepare(
      `SELECT host AS value, COUNT(*) AS count
       FROM attendance
       WHERE host IS NOT NULL AND TRIM(host) != ''
       GROUP BY host`,
    )
    .all();
  for (const row of hostRows || []) {
    const display = String(row.value || '').trim();
    const key = normalizeRsnKey(display);
    if (!key) continue;
    presentKeys.add(key);
    const prev = hostCounts.get(key);
    const count = Number(row.count) || 0;
    if (!prev) {
      hostCounts.set(key, { display, count });
    } else {
      hostCounts.set(key, {
        display: display.length > prev.display.length ? display : prev.display,
        count: prev.count + count,
      });
    }
  }

  return { nameCounts, hostCounts, presentKeys };
}

/**
 * Fetch one page of the Iron Forged group's name changes, newest first.
 *
 * @param {Record<string, unknown>} env
 * @param {number} offset
 * @returns {Promise<{ ok: boolean, status: number, rows: Array<Record<string, any>> }>}
 */
async function fetchGroupNameChangePage(env, offset) {
  // A staff scan right after the cron reads the same first page from cache.
  const res = await womGet(
    env,
    `/groups/${WOM_GROUP_ID}/name-changes?limit=${FEED_PAGE_SIZE}&offset=${offset}`,
    {
      agent: 'AttendanceNameSync',
      ttlMs: 10 * 60 * 1000,
      timeoutMs: 10000,
    },
  );
  return { ok: res.ok, status: res.status, rows: Array.isArray(res.data) ? res.data : [] };
}

/**
 * Read the group name-change feed until a change at or below `sinceId`, a short
 * page, or `maxPages`. No retries: a failed page ends the read and the next run
 * picks it up.
 *
 * @param {Record<string, unknown>} env
 * @param {{ sinceId?: number, maxPages: number }} opts
 * @returns {Promise<{
 *   changes: Array<{ id: number, playerId: number, oldName: string, newName: string, current: string }>,
 *   requests: number,
 *   error: { status: number } | null
 * }>}
 */
export async function fetchGroupNameChanges(env, opts) {
  const sinceId = Number(opts.sinceId) || 0;
  const changes = [];
  let requests = 0;
  for (let page = 0; page < opts.maxPages; page += 1) {
    const res = await fetchGroupNameChangePage(env, page * FEED_PAGE_SIZE);
    requests += 1;
    if (!res.ok) return { changes, requests, error: { status: res.status } };
    let reachedSeen = false;
    for (const row of res.rows) {
      const id = Number(row?.id) || 0;
      if (sinceId && id <= sinceId) {
        reachedSeen = true;
        break;
      }
      const status = String(row?.status || 'approved').toLowerCase();
      const oldName = String(row?.oldName || '').trim();
      const newName = String(row?.newName || '').trim();
      if (status !== 'approved' || !oldName || !newName) continue;
      changes.push({
        id,
        playerId: Number(row?.playerId) || 0,
        oldName,
        newName,
        current: String(row?.player?.displayName || newName).trim(),
      });
    }
    if (reachedSeen || res.rows.length < FEED_PAGE_SIZE) break;
  }
  return { changes, requests, error: null };
}

/**
 * Build rename proposals: prior names found in attendance → current IF RSN.
 *
 * @param {string} currentRsn
 * @param {Array<{ oldName: string, newName: string }>} changes
 * @param {{
 *   nameCounts: Map<string, { display: string, count: number }>,
 *   hostCounts: Map<string, { display: string, count: number }>,
 *   presentKeys: Set<string>
 * }} attendance
 * @returns {Array<{
 *   old_name: string,
 *   new_name: string,
 *   name_rows: number,
 *   host_rows: number,
 *   history: Array<{ oldName: string, newName: string }>
 * }>}
 */
export function buildProposalsForPlayer(currentRsn, changes, attendance) {
  const current = sanitizeName(currentRsn);
  const currentKey = normalizeRsnKey(current);
  if (!currentKey || !Array.isArray(changes) || changes.length === 0) return [];

  /** @type {Map<string, { display: string, history: Array<{ oldName: string, newName: string }> }>} */
  const olds = new Map();
  for (const change of changes) {
    const oldName = sanitizeName(change.oldName);
    const oldKey = normalizeRsnKey(oldName);
    if (!oldKey || oldKey === currentKey) continue;
    if (!attendance.presentKeys.has(oldKey)) continue;
    const existing = olds.get(oldKey);
    if (existing) {
      existing.history.push({ oldName: change.oldName, newName: change.newName });
      if (oldName.length > existing.display.length) existing.display = oldName;
    } else {
      olds.set(oldKey, {
        display:
          attendance.nameCounts.get(oldKey)?.display ||
          attendance.hostCounts.get(oldKey)?.display ||
          oldName,
        history: [{ oldName: change.oldName, newName: change.newName }],
      });
    }
  }

  const proposals = [];
  for (const [oldKey, entry] of olds) {
    proposals.push({
      old_name: entry.display,
      new_name: current,
      name_rows: attendance.nameCounts.get(oldKey)?.count || 0,
      host_rows: attendance.hostCounts.get(oldKey)?.count || 0,
      history: entry.history,
    });
  }
  return proposals;
}

/**
 * Apply renames to attendance `name` and `host` (case-insensitive match).
 *
 * @param {D1Database} db
 * @param {Array<{ old_name: string, new_name: string }>} renames
 * @returns {Promise<Array<{
 *   old_name: string,
 *   new_name: string,
 *   name_updated: number,
 *   host_updated: number
 * }>>}
 */
export async function applyRenames(db, renames) {
  const results = [];
  if (!Array.isArray(renames) || renames.length === 0) return results;

  for (const rename of renames) {
    const oldName = sanitizeName(rename?.old_name);
    const newName = sanitizeName(rename?.new_name);
    if (!oldName || !newName) continue;
    if (normalizeRsnKey(oldName) === normalizeRsnKey(newName)) {
      results.push({
        old_name: oldName,
        new_name: newName,
        name_updated: 0,
        host_updated: 0,
      });
      continue;
    }

    const nameResult = await db
      .prepare(`UPDATE attendance SET name = ? WHERE lower(name) = lower(?)`)
      .bind(newName, oldName)
      .run();
    const hostResult = await db
      .prepare(`UPDATE attendance SET host = ? WHERE lower(host) = lower(?)`)
      .bind(newName, oldName)
      .run();

    results.push({
      old_name: oldName,
      new_name: newName,
      name_updated: Number(nameResult.meta?.changes) || 0,
      host_updated: Number(hostResult.meta?.changes) || 0,
    });
  }

  return results;
}

/**
 * Turn group name changes into rename proposals for names present in attendance.
 * Every old name of a player maps to that player's current WOM display name, so a
 * chain (a -> b -> c) lands on c in one pass.
 *
 * @param {Array<{ playerId: number, oldName: string, newName: string, current: string }>} changes
 * @param {Awaited<ReturnType<typeof listAttendanceNameKeys>>} attendance
 * @returns {Array<object>}
 */
export function buildProposalsFromFeed(changes, attendance) {
  /** @type {Map<string, { current: string, changes: Array<{ oldName: string, newName: string }> }>} */
  const byPlayer = new Map();
  for (const change of changes) {
    const key = String(change.playerId || normalizeRsnKey(change.current));
    const entry = byPlayer.get(key) || { current: change.current, changes: [] };
    entry.changes.push({ oldName: change.oldName, newName: change.newName });
    byPlayer.set(key, entry);
  }

  /** @type {Map<string, any>} */
  const byOldKey = new Map();
  for (const { current, changes: playerChanges } of byPlayer.values()) {
    for (const proposal of buildProposalsForPlayer(current, playerChanges, attendance)) {
      const key = normalizeRsnKey(proposal.old_name);
      // The feed is newest first, so the first player to claim an old name is its latest owner.
      if (!byOldKey.has(key)) byOldKey.set(key, proposal);
    }
  }

  return [...byOldKey.values()]
    .filter((p) => p.name_rows > 0 || p.host_rows > 0)
    .sort((a, b) => String(a.old_name).localeCompare(String(b.old_name)));
}

/**
 * Staff scan: the newest group name changes against attendance. No writes.
 * Returns the batch shape the staff page already loops on (always `done`).
 *
 * @param {Record<string, unknown>} env
 * @returns {Promise<{
 *   proposals: Array<object>,
 *   next_offset: number,
 *   done: boolean,
 *   scanned: number,
 *   total_rsns: number,
 *   errors: Array<{ rsn: string, status: number }>
 * }>}
 */
export async function runAttendanceNameSyncScan(env) {
  const attendanceDb = /** @type {D1Database|undefined} */ (env.ATTENDANCE_DB);
  if (!attendanceDb) throw new Error('ATTENDANCE_DB is not configured');

  const feed = await fetchGroupNameChanges(env, { maxPages: SCAN_MAX_PAGES });
  if (feed.error && feed.changes.length === 0) {
    throw new Error(`Wise Old Man name changes failed (HTTP ${feed.error.status || 'network'})`);
  }
  const attendance = await listAttendanceNameKeys(attendanceDb);
  return {
    proposals: buildProposalsFromFeed(feed.changes, attendance),
    next_offset: 0,
    done: true,
    scanned: feed.changes.length,
    total_rsns: feed.changes.length,
    errors: feed.error ? [{ rsn: 'group name changes', status: feed.error.status }] : [],
  };
}

/**
 * Cron tick. Called every minute but works once a day: reads group name changes
 * newer than the stored cursor and auto-applies them. `offset` holds the newest
 * WOM name-change id already handled; `updated_at` is the last run.
 *
 * @param {Record<string, unknown>} env
 * @returns {Promise<object>}
 */
export async function runAttendanceNameSyncCron(env) {
  if (cronRunning) return { skipped: true, reason: 'overlap_memory' };
  const attendanceDb = /** @type {D1Database|undefined} */ (env.ATTENDANCE_DB);
  if (!attendanceDb) return { skipped: true, reason: 'no_attendance_db' };

  cronRunning = true;
  try {
    await ensureAttendanceNameSyncState(attendanceDb);
    const state = await attendanceDb
      .prepare(`SELECT "offset", updated_at FROM attendance_name_sync_state WHERE id = 1`)
      .first();
    const lastRun = Date.parse(String(state?.updated_at || ''));
    if (Number.isFinite(lastRun) && Date.now() - lastRun < CRON_INTERVAL_MS) {
      return { skipped: true, reason: 'ran_recently' };
    }
    const sinceId = Number(state?.offset) || 0;

    // Stamp the run before calling WOM so a failure waits a day instead of retrying every minute.
    await attendanceDb
      .prepare(`UPDATE attendance_name_sync_state SET updated_at = ? WHERE id = 1`)
      .bind(new Date().toISOString())
      .run();

    const feed = await fetchGroupNameChanges(env, { sinceId, maxPages: CRON_MAX_PAGES });
    if (feed.error) throw new Error(`WOM name changes HTTP ${feed.error.status || 'network'}`);

    const attendance = await listAttendanceNameKeys(attendanceDb);
    const proposals = buildProposalsFromFeed(feed.changes, attendance);
    const applied = proposals.length
      ? await applyRenames(
          attendanceDb,
          proposals.map((p) => ({ old_name: p.old_name, new_name: p.new_name })),
        )
      : [];
    const newestId = feed.changes.reduce((max, c) => Math.max(max, c.id), sinceId);

    await attendanceDb
      .prepare(
        `UPDATE attendance_name_sync_state
         SET "offset" = ?, last_applied_json = ?, last_error = NULL, roster_json = NULL
         WHERE id = 1`,
      )
      .bind(
        newestId,
        JSON.stringify({
          requests: feed.requests,
          changes: feed.changes.length,
          proposals: proposals.length,
          applied,
        }),
      )
      .run();

    return {
      skipped: false,
      requests: feed.requests,
      changes: feed.changes.length,
      applied,
      errors: [],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await attendanceDb
        .prepare(`UPDATE attendance_name_sync_state SET last_error = ? WHERE id = 1`)
        .bind(message.slice(0, 500))
        .run();
    } catch {
      // ignore state write failures
    }
    return { skipped: false, error: message };
  } finally {
    cronRunning = false;
  }
}
