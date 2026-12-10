/**
 * Worker tests for src/lib/stagingCopy.js: prod copies each cron job's rows into staging's
 * databases, never lets that copy touch the job's result, and leaves staging-run jobs alone.
 * Both sets of bindings exist in the test pool (top-level wrangler config).
 */
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  initAuthTables,
  createClanAppConfigTable,
  createForgeHeatTables,
  createIronforgedMirrorTables,
  createAttendanceNameSyncState,
  initAttendanceTables,
} from '../src/db/init.js';
import { dueJobs, publishLocalJobs, readCopyState, runCronJob } from '../src/lib/stagingCopy.js';

const NOW = '2026-12-10T10:00:00.000Z';

async function seedProdIngots() {
  await createIronforgedMirrorTables(env.EVENT_TRACK_DB);
  await env.EVENT_TRACK_DB.prepare('DELETE FROM ironforged_ingots').run();
  await env.EVENT_TRACK_DB.prepare(
    `INSERT INTO ironforged_ingots (member_id, discord_id, nickname, ingots, synced_at, raw_json)
     VALUES ('m1', 'd1', ?, 5, ?, NULL), ('old', 'd2', 'Old', 9, '2020-01-01T00:00:00.000Z', NULL)`,
  )
    .bind("O'Brien", NOW)
    .run();
}

beforeEach(async () => {
  await initAuthTables(env.AUTH_DB); // the audit row a cron run writes
  await createIronforgedMirrorTables(env.STAGING_EVENT_TRACK_DB);
  await createClanAppConfigTable(env.STAGING_EVENT_TRACK_DB);
  await env.STAGING_EVENT_TRACK_DB.prepare('DELETE FROM ironforged_ingots').run();
  await env.STAGING_EVENT_TRACK_DB.prepare('DELETE FROM clan_app_config').run();
});

describe('copy after a prod job', () => {
  it('upserts the rows the job just wrote and records when it copied', async () => {
    await seedProdIngots();
    const result = await runCronJob(env, 'ironforged_mirror', async () => ({ ok: true }), {
      startedAt: '2026-12-10T09:59:00.000Z',
    });
    expect(result).toEqual({ ok: true });
    const { results } = await env.STAGING_EVENT_TRACK_DB.prepare(
      'SELECT member_id, nickname, ingots FROM ironforged_ingots',
    ).all();
    // Only the row written since the job started; the stale one stays out, and the quote survives.
    expect(results).toEqual([{ member_id: 'm1', nickname: "O'Brien", ingots: 5 }]);
    const state = await readCopyState(env.STAGING_EVENT_TRACK_DB);
    expect(state.ironforged_mirror.copyError).toBeNull();
    expect(state.ironforged_mirror.copiedAt).toBeTruthy();
  });

  it('copies a small whole table (forge_heat)', async () => {
    await createForgeHeatTables(env.EVENT_TRACK_DB);
    await createForgeHeatTables(env.STAGING_EVENT_TRACK_DB);
    await env.EVENT_TRACK_DB.prepare('DELETE FROM forge_heat').run();
    await env.EVENT_TRACK_DB.prepare(
      `INSERT INTO forge_heat (date, heat, stage, updated_at) VALUES ('2026-12-10', 42.5, 'warm', ?)`,
    )
      .bind(NOW)
      .run();
    await runCronJob(env, 'forge_heat', async () => ({ date: '2026-12-10', heat: 42.5 }));
    const row = await env.STAGING_EVENT_TRACK_DB.prepare(
      'SELECT heat, stage FROM forge_heat WHERE date = ?',
    )
      .bind('2026-12-10')
      .first();
    expect(row).toEqual({ heat: 42.5, stage: 'warm' });
  });

  it('copies the attendance state row and replays renames into the attendance database', async () => {
    await initAttendanceTables(env.STAGING_ATTENDANCE_DB);
    await createAttendanceNameSyncState(env.ATTENDANCE_DB);
    await env.STAGING_ATTENDANCE_DB.prepare(
      `INSERT INTO attendance (name, date) VALUES ('Old Name', '2026-12-01')`,
    ).run();
    await env.ATTENDANCE_DB.prepare(
      `UPDATE attendance_name_sync_state SET "offset" = 77, updated_at = ? WHERE id = 1`,
    )
      .bind(NOW)
      .run();
    await runCronJob(env, 'attendance_name_sync', async () => ({
      skipped: false,
      applied: [{ old_name: 'Old Name', new_name: 'New Name' }],
    }));
    const state = await env.STAGING_ATTENDANCE_DB.prepare(
      'SELECT "offset" AS o FROM attendance_name_sync_state WHERE id = 1',
    ).first();
    const renamed = await env.STAGING_ATTENDANCE_DB.prepare(
      `SELECT name FROM attendance WHERE date = '2026-12-01'`,
    ).first();
    expect(state.o).toBe(77);
    expect(renamed.name).toBe('New Name');
  });

  it('copies nothing when the job skipped or failed', async () => {
    await seedProdIngots();
    await runCronJob(env, 'ironforged_mirror', async () => ({ skipped: true }));
    await runCronJob(env, 'ironforged_mirror', async () => ({ error: 'boom' }));
    const n = await env.STAGING_EVENT_TRACK_DB.prepare(
      'SELECT COUNT(*) AS n FROM ironforged_ingots',
    ).first();
    expect(n.n).toBe(0);
  });
});

describe('a failing staging write', () => {
  it('leaves the job result unchanged', async () => {
    const broken = {
      ...env,
      STAGING_EVENT_TRACK_DB: {
        prepare() {
          throw new Error('staging down');
        },
        batch() {
          throw new Error('staging down');
        },
      },
    };
    await seedProdIngots();
    const result = await runCronJob(broken, 'ironforged_mirror', async () => ({ members: 3 }));
    expect(result).toEqual({ members: 3 });
  });

  it('records the error when only the table write fails (schema drift)', async () => {
    await seedProdIngots();
    await env.STAGING_EVENT_TRACK_DB.prepare('DROP TABLE ironforged_ingots').run();
    await env.STAGING_EVENT_TRACK_DB.prepare(
      'CREATE TABLE ironforged_ingots (member_id TEXT PRIMARY KEY, discord_id TEXT, nickname TEXT, ingots INTEGER, synced_at TEXT)',
    ).run();
    const result = await runCronJob(env, 'ironforged_mirror', async () => ({ members: 3 }), {
      startedAt: '2026-12-10T09:59:00.000Z',
    });
    expect(result).toEqual({ members: 3 });
    const state = await readCopyState(env.STAGING_EVENT_TRACK_DB);
    expect(state.ironforged_mirror.copyError).toMatch(/ironforged_ingots/);
    expect(state.ironforged_mirror.copiedAt).toBeNull();
    await env.STAGING_EVENT_TRACK_DB.prepare('DROP TABLE ironforged_ingots').run();
  });
});

describe('staging takeover', () => {
  it('does not copy a job staging runs itself', async () => {
    await seedProdIngots();
    await env.STAGING_EVENT_TRACK_DB.prepare(
      `INSERT INTO clan_app_config (key, value) VALUES ('staging.local_jobs', 'forge_heat,ironforged_mirror')`,
    ).run();
    await runCronJob(env, 'ironforged_mirror', async () => ({ members: 1 }), {
      startedAt: '2026-12-10T09:59:00.000Z',
    });
    const n = await env.STAGING_EVENT_TRACK_DB.prepare(
      'SELECT COUNT(*) AS n FROM ironforged_ingots',
    ).first();
    expect(n.n).toBe(0);
  });

  it('staging publishes its STAGING_JOBS list for prod to read', async () => {
    const stagingEnv = {
      ...env,
      ENVIRONMENT: 'staging',
      STAGING_JOBS: ' forge_heat, nope ,sheet_mirror',
    };
    await publishLocalJobs(stagingEnv);
    const row = await env.EVENT_TRACK_DB.prepare(
      `SELECT value FROM clan_app_config WHERE key = 'staging.local_jobs'`,
    ).first();
    // Unknown names are dropped so a typo cannot silently mean "everything".
    expect(row.value).toBe('forge_heat,sheet_mirror');
    await env.EVENT_TRACK_DB.prepare(
      `DELETE FROM clan_app_config WHERE key = 'staging.local_jobs'`,
    ).run();
  });

  it('staging cron runs only the listed jobs; prod runs all', () => {
    expect(dueJobs({ ENVIRONMENT: 'staging', STAGING_JOBS: '' })).toEqual([]);
    expect(dueJobs({ ENVIRONMENT: 'staging', STAGING_JOBS: 'forge_heat' })).toEqual(['forge_heat']);
    expect(dueJobs({ ENVIRONMENT: 'production', CRONS_ENABLED: 'true' })).toHaveLength(5);
    expect(dueJobs({ ENVIRONMENT: 'production', CRONS_ENABLED: 'false' })).toEqual([]);
  });
});
