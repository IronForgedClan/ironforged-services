/**
 * Staging data mirror. After a prod cron job finishes, prod copies the rows that job wrote into
 * staging's databases (STAGING_EVENT_TRACK_DB / STAGING_ATTENDANCE_DB, bound at top level only), so
 * staging looks like prod without making any third-party call of its own. Staging runs a job itself
 * only when it is listed in STAGING_JOBS; prod then stops copying that job.
 *
 * Used by index.js (scheduled), routes/auth/users.js (sync-status) and scripts/staging-refresh.mjs
 * (table list). Copy is best effort: a failure is recorded per job and never reaches the prod job.
 */

import {
  createAttendanceNameSyncState,
  createClanActivityTable,
  createClanAppConfigTable,
  createForgeHeatTables,
  createIronforgedMirrorTables,
} from '../db/init.js';
import { runAuditedCron } from './audit.js';
import { applyRenames } from './attendanceNameSync.js';
import { cronsEnabled } from './flags.js';

const LOCAL_JOBS_KEY = 'staging.local_jobs';
const COPY_KEY = (job) => `staging.copy.${job}`;
const BATCH = 50;

/** sheet_cache's own create lives inside initClanTables, so the copy creates just this table. */
const createSheetCache = (db) =>
  db
    .prepare(
      `CREATE TABLE IF NOT EXISTS sheet_cache (cache_key TEXT PRIMARY KEY, csv TEXT NOT NULL, fetched_at INTEGER NOT NULL DEFAULT 0, last_requested_at INTEGER NOT NULL DEFAULT 0)`,
    )
    .run();

const ranOk = (r) => r && !r.skipped && !r.error;

/**
 * Per job: which database it writes, the tables to copy (explicit columns, upsert on `key`, and
 * `since` to copy only rows stamped at or after the run start; no `since` copies the whole small
 * table) and when a result counts as "wrote something". Deletes are not copied (shortcut: staging
 * keeps rows prod pruned; staging:refresh resets it).
 */
export const COPY_PLAN = {
  sheet_mirror: {
    db: 'EVENT_TRACK_DB',
    ensure: createSheetCache,
    when: (r) => !r?.error && Number(r?.refreshed) > 0,
    tables: [
      {
        name: 'sheet_cache',
        key: ['cache_key'],
        columns: ['cache_key', 'csv', 'fetched_at', 'last_requested_at'],
      },
    ],
  },
  ironforged_mirror: {
    db: 'EVENT_TRACK_DB',
    ensure: createIronforgedMirrorTables,
    when: ranOk,
    tables: [
      {
        name: 'ironforged_members',
        key: ['id'],
        since: 'synced_at',
        columns: [
          'id',
          'discord_id',
          'nickname',
          'rsn_key',
          'role',
          'rank',
          'joined_date',
          'is_booster',
          'is_prospect',
          'is_blacklisted',
          'is_banned',
          'synced_at',
          'raw_json',
        ],
      },
      {
        name: 'ironforged_scores',
        key: ['rsn_key'],
        since: 'synced_at',
        columns: [
          'rsn_key',
          'player_name',
          'discord_id',
          'member_id',
          'total_points',
          'rank',
          'synced_at',
          'raw_json',
        ],
      },
      {
        name: 'ironforged_score_breakdowns',
        key: ['rsn_key'],
        since: 'synced_at',
        columns: [
          'rsn_key',
          'player_name',
          'discord_id',
          'member_id',
          'total_points',
          'rank',
          'breakdown_json',
          'synced_at',
        ],
      },
      {
        name: 'ironforged_ingots',
        key: ['member_id'],
        since: 'synced_at',
        columns: ['member_id', 'discord_id', 'nickname', 'ingots', 'synced_at', 'raw_json'],
      },
      {
        name: 'ironforged_sync_state',
        key: ['job'],
        columns: [
          'job',
          'cursor',
          'last_run_at',
          'last_ok_at',
          'last_error',
          'last_request_id',
          'stats_json',
        ],
      },
    ],
  },
  attendance_name_sync: {
    db: 'ATTENDANCE_DB',
    ensure: createAttendanceNameSyncState,
    when: ranOk,
    tables: [
      {
        name: 'attendance_name_sync_state',
        key: ['id'],
        columns: ['id', 'offset', 'updated_at', 'last_applied_json', 'last_error', 'roster_json'],
      },
    ],
    // Staging holds its own attendance rows, so the job's renames are replayed rather than copied.
    after: (stagingDb, result) => applyRenames(stagingDb, result.applied),
  },
  forge_heat: {
    db: 'EVENT_TRACK_DB',
    ensure: createForgeHeatTables,
    when: (r) => ranOk(r) && Boolean(r.date),
    tables: [
      {
        name: 'forge_heat',
        key: ['date'],
        columns: [
          'date',
          'heat',
          'raw',
          'participation',
          'effort',
          'achievements',
          'active_members',
          'runeprofile_members',
          'participants',
          'capped_hours',
          'capped_points',
          'stage',
          'stale',
          'failures',
          'sparks',
          'updated_at',
        ],
      },
      {
        name: 'forge_heat_member_seen',
        key: ['rsn'],
        columns: ['rsn', 'first_seen_at'],
      },
    ],
  },
  activity_snapshot: {
    db: 'EVENT_TRACK_DB',
    ensure: createClanActivityTable,
    when: (r) => !r?.error && Number(r?.added) > 0,
    tables: [
      {
        name: 'clan_activity',
        key: ['id'],
        since: 'stored_at',
        columns: ['id', 'type', 'rsn', 'occurred_at', 'payload_json', 'stored_at'],
      },
    ],
  },
};

/** The cron jobs that have a staging copy, in run order. */
export const CRON_JOBS = Object.keys(COPY_PLAN);

const q = (name) => `"${name}"`;

/** Parses a comma list into known job names (a typo is dropped, not treated as "all"). */
function parseJobs(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => CRON_JOBS.includes(s));
}

/**
 * @param {object} env
 * @returns {string[]} Jobs staging runs itself (STAGING_JOBS), known names only.
 */
export function stagingJobs(env) {
  return parseJobs(env.STAGING_JOBS);
}

/**
 * @param {object} env
 * @returns {string[]} The jobs this Worker's cron tick should run: all on prod when crons are on,
 *   only STAGING_JOBS on staging.
 */
export function dueJobs(env) {
  if (env.ENVIRONMENT === 'staging') return stagingJobs(env);
  return cronsEnabled(env) ? CRON_JOBS : [];
}

/** Writes one clan_app_config row (string value) in `db`. */
async function setConfig(db, key, value) {
  await db
    .prepare(
      'INSERT OR REPLACE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
    )
    .bind(key, value)
    .run();
}

/**
 * Staging only: stores STAGING_JOBS in its own database so prod knows which jobs not to copy.
 * Writes only when the stored value differs, so an idle tick is one read.
 *
 * @param {object} env
 */
export async function publishLocalJobs(env) {
  const db = env.EVENT_TRACK_DB;
  if (!db) return;
  const value = stagingJobs(env).join(',');
  await createClanAppConfigTable(db);
  const row = await db
    .prepare('SELECT value FROM clan_app_config WHERE key = ?')
    .bind(LOCAL_JOBS_KEY)
    .first();
  if (row?.value !== value) await setConfig(db, LOCAL_JOBS_KEY, value);
}

/**
 * @param {D1Database} stagingDb
 * @returns {Promise<Record<string, { copiedAt: string|null, copyError: string|null }>>} Per-job copy
 *   state written by prod's copy; jobs never copied are absent.
 */
export async function readCopyState(stagingDb) {
  await createClanAppConfigTable(stagingDb);
  const { results } = await stagingDb
    .prepare("SELECT key, value FROM clan_app_config WHERE key LIKE 'staging.copy.%'")
    .all();
  const out = {};
  for (const r of results) {
    try {
      out[r.key.slice('staging.copy.'.length)] = JSON.parse(r.value);
    } catch {
      // A corrupt row is shown as absent rather than failing the status page.
    }
  }
  return out;
}

/** Upserts `rows` into `table` of `db` in batches; every column is named explicitly. */
async function upsertRows(db, table, rows) {
  const cols = table.columns;
  const updates = cols.filter((c) => !table.key.includes(c));
  const sql =
    `INSERT INTO ${q(table.name)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ` +
    (updates.length
      ? `ON CONFLICT(${table.key.map(q).join(', ')}) DO UPDATE SET ${updates.map((c) => `${q(c)} = excluded.${q(c)}`).join(', ')}`
      : `ON CONFLICT(${table.key.map(q).join(', ')}) DO NOTHING`);
  const stmt = db.prepare(sql);
  for (let i = 0; i < rows.length; i += BATCH) {
    await db.batch(
      rows.slice(i, i + BATCH).map((r) => stmt.bind(...cols.map((c) => r[c] ?? null))),
    );
  }
}

/** Copies one job's tables from prod's database into staging's. Throws on any failure. */
async function copyTables(env, plan, startedAt) {
  const prod = env[plan.db];
  const staging = env[`STAGING_${plan.db}`];
  await plan.ensure(staging);
  for (const table of plan.tables) {
    const select =
      `SELECT ${table.columns.map(q).join(', ')} FROM ${q(table.name)}` +
      (table.since ? ` WHERE ${q(table.since)} >= ?` : '');
    const stmt = prod.prepare(select);
    const { results } = await (table.since ? stmt.bind(startedAt) : stmt).all();
    try {
      await upsertRows(staging, table, results);
    } catch (err) {
      throw new Error(`${table.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Copies a finished job's rows to staging unless staging runs that job itself. Never throws; the
 * outcome is stored in staging's clan_app_config for the sync-status page.
 *
 * @param {object} env
 * @param {string} job
 * @param {unknown} result - What the prod job returned.
 * @param {string} startedAt - ISO time the job began; row-delta tables copy rows stamped since then.
 */
export async function copyJobToStaging(env, job, result, startedAt) {
  const plan = COPY_PLAN[job];
  const stagingMeta = env.STAGING_EVENT_TRACK_DB;
  if (!plan || !stagingMeta || !env[`STAGING_${plan.db}`] || !plan.when(result)) return;
  try {
    await createClanAppConfigTable(stagingMeta);
    const row = await stagingMeta
      .prepare('SELECT value FROM clan_app_config WHERE key = ?')
      .bind(LOCAL_JOBS_KEY)
      .first();
    if (parseJobs(row?.value).includes(job)) return;
    await copyTables(env, plan, startedAt);
    if (plan.after) await plan.after(env[`STAGING_${plan.db}`], result);
    await setConfig(
      stagingMeta,
      COPY_KEY(job),
      JSON.stringify({ copiedAt: new Date().toISOString(), copyError: null }),
    );
  } catch (err) {
    const copyError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    console.error(`[staging-copy:${job}]`, copyError);
    // The error row keeps the last good copiedAt out on purpose: the page shows the failure.
    await setConfig(
      stagingMeta,
      COPY_KEY(job),
      JSON.stringify({ copiedAt: null, copyError }),
    ).catch(() => {});
  }
}

/**
 * Runs a cron job under audit, then copies its rows to staging. The job's result is returned
 * unchanged whatever the copy does.
 *
 * @param {object} env
 * @param {string} job
 * @param {() => Promise<unknown>} fn
 * @param {{ startedAt?: string }} [opts] - startedAt is a test hook for fixed row stamps.
 * @returns {Promise<unknown>}
 */
export async function runCronJob(env, job, fn, opts = {}) {
  const startedAt = opts.startedAt || new Date().toISOString();
  const result = await runAuditedCron(env, job, fn);
  await copyJobToStaging(env, job, result, startedAt);
  return result;
}
