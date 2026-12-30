/**
 * Unit tests for the /v1/seasonal/delve routes, driven through the real gate with node:sqlite D1
 * stand-ins: the delve:read scope, standings, tile times, hidden locked tasks and the claims feed.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../../lib/apiClients.js';
import { initClanTables } from '../../db/init.js';
import { handleV1Routes } from './index.js';

await import('./seasonal.js');
await import('./delve.js');

function fakeD1(sqlite = new DatabaseSync(':memory:')) {
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
}

let env;
let events;
let clock = Date.UTC(2026, 11, 8, 12, 0, 30);
const keyFor = async (scopes) =>
  (await createApiClient(env.AUTH_DB, { name: `bot-${scopes.join()}`, scopes })).key;

const get = async (path, key) => {
  const request = new Request(`https://api.example.com${path}`, {
    headers: { 'CF-Connecting-IP': '203.0.113.7', Authorization: `Bearer ${key}` },
  });
  const res = await handleV1Routes(request, env, new URL(request.url), { waitUntil: () => {} });
  const body = await res.json();
  expect(JSON.stringify(body)).not.toMatch(/discord|review_note/);
  return { res, body };
};

// 2 x 3 board for two teams. Alpha: (1,0) done at T2, (1,1) needs 2 (one approved, one pending),
// (2,0) unlocked by the column. Beta: nothing done.
const seed = () =>
  events.exec(`
    INSERT INTO seasonal_events (id, name, status, starts_at, ends_at, event_type, seasonal_visibility_scope)
      VALUES ('ev1', 'Delve', 'active', '2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z', 'delve', 'member');
    INSERT INTO seasonal_teams (event_id, slot, key, name, color, members_json)
      VALUES ('ev1', 1, 'a', 'Alpha', '#f00', '["Alice"]'), ('ev1', 2, 'b', 'Beta', '#0f0', '["Bob"]');
    INSERT INTO delve_tasks (id, event_id, row_index, title, required_count, description, proof_hint, discord_note)
      VALUES ('a', 'ev1', 1, 'Task A', 1, 'desc', 'hint', NULL), ('b', 'ev1', 1, 'Task B', 2, NULL, NULL, NULL),
             ('c', 'ev1', 1, 'Task C', 1, NULL, NULL, NULL), ('d', 'ev1', 2, 'Task D', 1, NULL, NULL, NULL),
             ('e', 'ev1', 2, 'Task E', 1, NULL, NULL, NULL), ('f', 'ev1', 2, 'Task F', 1, NULL, NULL, NULL);
    INSERT INTO delve_boards VALUES
      ('ev1', 1, 1, 0, 'a'), ('ev1', 1, 1, 1, 'b'), ('ev1', 1, 1, 2, 'c'),
      ('ev1', 1, 2, 0, 'd'), ('ev1', 1, 2, 1, 'e'), ('ev1', 1, 2, 2, 'f'),
      ('ev1', 2, 1, 0, 'c'), ('ev1', 2, 1, 1, 'b'), ('ev1', 2, 1, 2, 'a'),
      ('ev1', 2, 2, 0, 'f'), ('ev1', 2, 2, 1, 'e'), ('ev1', 2, 2, 2, 'd');
    INSERT INTO drop_inbox (id, rsn, boss, item, reviewed_status, team_slot, created_at, reviewed_at, review_note, event_id, delve_task_id, screenshot_url)
      VALUES ('c1', 'Alice', '-', '-', 'approved', 1, '2026-12-02T00:00:00Z', '2026-12-02T01:00:00Z', NULL, 'ev1', 'a', 'seasonal-drops/c1.png'),
             ('c2', 'Alice', '-', '-', 'approved', 1, '2026-12-03T00:00:00Z', '2026-12-03T01:00:00Z', NULL, 'ev1', 'b', 'seasonal-drops/c2.png'),
             ('c3', 'Alice', '-', '-', 'pending', 1, '2026-12-04T00:00:00Z', NULL, NULL, 'ev1', 'b', 'seasonal-drops/c3.png'),
             ('c4', 'Bob', '-', '-', 'rejected', 2, '2026-12-05T00:00:00Z', '2026-12-05T01:00:00Z', 'staff only', 'ev1', 'c', 'seasonal-drops/c4.png');
  `);

beforeEach(async () => {
  clock += 60_000;
  vi.spyOn(Date, 'now').mockReturnValue(clock);
  events = new DatabaseSync(':memory:');
  const db = fakeD1(events);
  await initClanTables(db);
  try {
    events.exec('ALTER TABLE delve_tasks ADD COLUMN discord_note TEXT');
  } catch {
    // Column only exists to prove unknown task columns never leak.
  }
  env = { AUTH_DB: fakeD1(), EVENT_TRACK_DB: db, SITE_DOMAIN: 'ironforged.example' };
});
afterEach(() => vi.restoreAllMocks());

describe('delve:read', () => {
  it('is its own scope: seasonal:read alone is refused', async () => {
    seed();
    const { res } = await get('/v1/seasonal/delve/teams', await keyFor(['seasonal:read']));
    expect(res.status).toBe(403);
  });

  it('answers empty lists while no event is visible', async () => {
    const key = await keyFor(['delve:read']);
    for (const p of ['tasks', 'teams', 'claims', 'teams/1/tiles', 'events', 'players', 'items'])
      expect((await get(`/v1/seasonal/delve/${p}`, key)).body).toEqual({
        data: [],
        next_cursor: null,
      });
  });
});

describe('with a board', () => {
  let key;
  beforeEach(async () => {
    seed();
    key = await keyFor(['delve:read']);
  });

  it('lists the task pool', async () => {
    const { body } = await get('/v1/seasonal/delve/tasks', key);
    expect(body.data[0]).toEqual({
      id: 'a',
      row: 1,
      title: 'Task A',
      description: 'desc',
      proofHint: 'hint',
      requiredCount: 1,
      itemId: null,
      pieces: null,
    });
    expect(body.data).toHaveLength(6);
  });

  it('ranks teams by tiles completed', async () => {
    const { body } = await get('/v1/seasonal/delve/teams', key);
    expect(body.data.map((t) => [t.slot, t.tilesCompleted])).toEqual([
      [1, 1],
      [2, 0],
    ]);
    expect(body.data[0]).toMatchObject({
      tilesOpen: 3,
      tilesTotal: 6,
      deepestRow: 1,
      pendingClaims: 1,
      lastCompletedAt: '2026-12-02T01:00:00Z',
    });
  });

  it('dates unlocks and completions, and hides locked tasks', async () => {
    const { body } = await get('/v1/seasonal/delve/teams/1/tiles', key);
    const at = (r, c) => body.data.find((t) => t.row === r && t.col === c);
    expect(at(1, 0)).toMatchObject({
      state: 'completed',
      unlockedAt: '2026-12-01T00:00:00Z',
      completedAt: '2026-12-02T01:00:00Z',
    });
    expect(at(1, 1)).toMatchObject({
      state: 'pending',
      progress: { approved: 1, pending: 1, required: 2, pet: null },
      completedAt: null,
    });
    expect(at(2, 0)).toMatchObject({ state: 'open', unlockedAt: '2026-12-02T01:00:00Z' });
    expect(at(2, 1)).toEqual({
      row: 2,
      col: 1,
      state: 'locked',
      task: null,
      progress: null,
      unlockedAt: null,
      completedAt: null,
    });
  });

  it('404s an unknown team slot', async () => {
    const { res } = await get('/v1/seasonal/delve/teams/9/tiles', key);
    expect(res.status).toBe(404);
  });

  it('counts approved claims per exact item: staff fix, then AI, filtered by team and task', async () => {
    events.exec(`UPDATE drop_inbox SET ai_item = 'Lightbearer' WHERE id IN ('c1', 'c2');
                 UPDATE drop_inbox SET exact_item = 'Fang' WHERE id = 'c2';
                 UPDATE drop_inbox SET ai_item = 'Ignored' WHERE id IN ('c3', 'c4');`);
    const { body } = await get('/v1/seasonal/delve/items', key);
    expect(body.data).toEqual([
      { item: 'Fang', count: 1, tasks: [{ id: 'b', title: 'Task B', count: 1 }] },
      { item: 'Lightbearer', count: 1, tasks: [{ id: 'a', title: 'Task A', count: 1 }] },
    ]);
    expect(
      (await get('/v1/seasonal/delve/items?task=a', key)).body.data.map((i) => i.item),
    ).toEqual(['Lightbearer']);
    expect((await get('/v1/seasonal/delve/items?team=2', key)).body.data).toEqual([]);
  });

  it('feeds claims newest first, filters them, and shares only approved screenshots', async () => {
    const { body } = await get('/v1/seasonal/delve/claims', key);
    expect(body.data.map((c) => c.id)).toEqual(['c4', 'c3', 'c2', 'c1']);
    expect(body.data[0]).toMatchObject({ status: 'rejected', screenshotUrl: null, teamSlot: 2 });
    expect(body.data[1]).toMatchObject({
      status: 'pending',
      reviewedAt: null,
      screenshotUrl: null,
    });
    expect(body.data[2].screenshotUrl).toBe(
      'https://api.ironforged.example/media/seasonal-drops/c2.png',
    );
    const team1 = await get('/v1/seasonal/delve/claims?team=1&status=approved', key);
    expect(team1.body.data.map((c) => c.id)).toEqual(['c2', 'c1']);
    expect((await get('/v1/seasonal/delve/claims?status=nope', key)).res.status).toBe(400);
  });

  it('filters every list by team', async () => {
    const one = async (p) => (await get(`/v1/seasonal/delve/${p}`, key)).body.data;
    expect((await one('teams?team=2')).map((t) => t.slot)).toEqual([2]);
    // Beta has completed nothing, so it sees row 1 only.
    expect((await one('tasks?team=2')).map((t) => t.id).sort()).toEqual(['a', 'b', 'c']);
    expect((await one('tasks?team=1')).map((t) => t.id).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(await one('events?team=2')).toEqual([]);
    expect((await one('players?team=2')).map((p) => p.rsn)).toEqual([]);
    expect((await one('claims?team=2')).map((c) => c.id)).toEqual(['c4']);
    expect((await get('/v1/seasonal/delve/teams?team=x', key)).res.status).toBe(400);
  });

  it('lists unlocks and completions newest first, without the start-of-event unlocks', async () => {
    const { body } = await get('/v1/seasonal/delve/events', key);
    expect(body.data).toEqual([
      {
        type: 'completed',
        teamSlot: 1,
        row: 1,
        col: 0,
        taskId: 'a',
        title: 'Task A',
        at: '2026-12-02T01:00:00Z',
      },
      {
        type: 'unlocked',
        teamSlot: 1,
        row: 2,
        col: 0,
        taskId: 'd',
        title: 'Task D',
        at: '2026-12-02T01:00:00Z',
      },
    ]);
    expect((await get('/v1/seasonal/delve/events?since=2026-12-03', key)).body.data).toEqual([]);
  });

  it("counts each player's claims and the completed tiles they helped", async () => {
    const { body } = await get('/v1/seasonal/delve/players', key);
    expect(body.data).toEqual([
      {
        rsn: 'Alice',
        teamSlot: 1,
        approvedClaims: 2,
        pendingClaims: 1,
        tilesHelped: 1,
        lastClaimAt: '2026-12-04T00:00:00Z',
      },
    ]);
  });

  it('shows one task across teams, hiding where it sits for teams that have not unlocked it', async () => {
    const { body } = await get('/v1/seasonal/delve/tasks/a', key);
    expect(body.data).toMatchObject({ id: 'a', firstCompletedBy: 1 });
    expect(body.data.teams).toEqual([
      {
        slot: 1,
        name: 'Alpha',
        state: 'completed',
        row: 1,
        col: 0,
        unlockedAt: '2026-12-01T00:00:00Z',
        completedAt: '2026-12-02T01:00:00Z',
      },
      {
        slot: 2,
        name: 'Beta',
        state: 'open',
        row: 1,
        col: 2,
        unlockedAt: '2026-12-01T00:00:00Z',
        completedAt: null,
      },
    ]);
    const d = (await get('/v1/seasonal/delve/tasks/d?team=2', key)).body.data;
    expect(d.teams).toEqual([
      {
        slot: 2,
        name: 'Beta',
        state: 'locked',
        row: null,
        col: null,
        unlockedAt: null,
        completedAt: null,
      },
    ]);
    expect((await get('/v1/seasonal/delve/tasks/nope', key)).res.status).toBe(404);
  });
});
