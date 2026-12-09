/**
 * Unit tests for lib/activitySnapshot.js over a node:sqlite D1 stand-in and a stubbed fetch:
 * one RuneProfile request per due run, none when not due, no retry on 429, no duplicate rows.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initClanTables } from '../db/init.js';
import { runActivitySnapshotCron } from './activitySnapshot.js';
import { runAuditedCron } from './audit.js';

const logActivity = vi.fn(async () => {});
vi.mock('../utils/auth.js', async (orig) => ({
  ...(await orig()),
  logActivity: (...a) => logActivity(...a),
}));

function fakeD1(sqlite) {
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
}

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const act = (name, type, createdAt, data = {}) => ({
  type,
  createdAt,
  account: { username: name },
  data,
});
const feed = {
  hasMore: false,
  activities: [
    act('Alice', 'level_up', '2026-12-08 11:00:00.000000', { skill: 'Mining', level: 99 }),
    act('Bob', 'quest_completed', '2026-12-08 10:00:00.000000'),
  ],
};

let sqlite;
let env;
let fetchSpy;
beforeEach(async () => {
  logActivity.mockClear();
  sqlite = new DatabaseSync(':memory:');
  env = { EVENT_TRACK_DB: fakeD1(sqlite) };
  await initClanTables(env.EVENT_TRACK_DB);
  fetchSpy = vi.fn(async () => Response.json(feed));
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => vi.unstubAllGlobals());

const rows = () => sqlite.prepare('SELECT * FROM clan_activity ORDER BY occurred_at').all();

describe('runActivitySnapshotCron', () => {
  it('fetches once and stores the feed', async () => {
    expect(await runActivitySnapshotCron(env, NOW)).toMatchObject({ added: 2 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(rows().map((r) => [r.rsn, r.type, r.occurred_at])).toEqual([
      ['Bob', 'quest_completed', '2026-12-08T10:00:00.000Z'],
      ['Alice', 'level_up', '2026-12-08T11:00:00.000Z'],
    ]);
  });

  it('skips with no fetch until 15 minutes have passed', async () => {
    await runActivitySnapshotCron(env, NOW);
    fetchSpy.mockClear();
    expect(await runActivitySnapshotCron(env, NOW + 14 * 60_000)).toEqual({ skipped: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    await runActivitySnapshotCron(env, NOW + 15 * 60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('lets only one of two overlapping runs fetch', async () => {
    await Promise.all([runActivitySnapshotCron(env, NOW), runActivitySnapshotCron(env, NOW)]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('costs one statement and no CREATE on a not-due tick', async () => {
    await runActivitySnapshotCron(env, NOW);
    const prepare = vi.spyOn(env.EVENT_TRACK_DB, 'prepare');
    await runActivitySnapshotCron(env, NOW + 60_000);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0][0]).not.toMatch(/CREATE/);
  });

  it('does not double a repeated activity', async () => {
    await runActivitySnapshotCron(env, NOW);
    await runActivitySnapshotCron(env, NOW + 15 * 60_000);
    expect(rows()).toHaveLength(2);
  });

  it('reports and audits only new rows: a repeat run adds 0 and writes no audit row', async () => {
    await runAuditedCron(env, 'activity_snapshot', () => runActivitySnapshotCron(env, NOW));
    expect(logActivity).toHaveBeenCalledTimes(1);
    const second = await runAuditedCron(env, 'activity_snapshot', () =>
      runActivitySnapshotCron(env, NOW + 15 * 60_000),
    );
    expect(second).toEqual({ added: 0 });
    expect(logActivity).toHaveBeenCalledTimes(1);
  });

  it('on 429 makes one request, stores nothing and waits out the interval', async () => {
    fetchSpy.mockImplementation(async () => new Response('{}', { status: 429 }));
    expect(await runActivitySnapshotCron(env, NOW)).toHaveProperty('error');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(0);
    expect(await runActivitySnapshotCron(env, NOW + 60_000)).toEqual({ skipped: true });
  });

  it('prunes rows older than 30 days', async () => {
    sqlite.exec(
      `INSERT INTO clan_activity VALUES ('old','level_up','Zed','2026-10-01T00:00:00.000Z','{}','2026-10-01T00:00:00.000Z')`,
    );
    await runActivitySnapshotCron(env, NOW);
    expect(rows().map((r) => r.id)).not.toContain('old');
  });
});
