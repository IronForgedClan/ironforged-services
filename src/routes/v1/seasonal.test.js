/**
 * Unit tests for the /v1/seasonal routes, driven through the real gate with node:sqlite D1
 * stand-ins. Every response is checked against the same deny-list as areas.test.js.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../../lib/apiClients.js';
import { initClanTables } from '../../db/init.js';
import { handleV1Routes } from './index.js';

await import('./seasonal.js');

function fakeD1(sqlite = new DatabaseSync(':memory:')) {
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
}

const FORBIDDEN = [
  'ingots',
  'total_points',
  'discord_id',
  'submitted_by_discord_id',
  'submitted_by',
  'is_banned',
  'is_blacklisted',
  'joined_date',
];
const keysDeep = (v, out = new Set()) => {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
  else if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) (out.add(k), keysDeep(x, out));
  return out;
};

let env;
let key;
let events;
let clock = Date.UTC(2026, 11, 8, 12, 0, 30);

const get = async (path) => {
  const request = new Request(`https://api.example.com${path}`, {
    headers: { 'CF-Connecting-IP': '203.0.113.7', Authorization: `Bearer ${key}` },
  });
  const res = await handleV1Routes(request, env, new URL(request.url), { waitUntil: () => {} });
  const body = await res.json();
  expect(FORBIDDEN.filter((k) => keysDeep(body).has(k))).toEqual([]);
  return { res, body };
};

const seedEvent = (status = 'active', scope = 'member') =>
  events.exec(
    `INSERT INTO seasonal_events (id, name, status, starts_at, ends_at, event_type, seasonal_visibility_scope, signups_open_at, signups_close_at)
     VALUES ('ev1', 'Delve', '${status}', '2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z', 'delve', '${scope}', '2026-11-20T00:00:00Z', '2026-11-30T00:00:00Z')`,
  );

beforeEach(async () => {
  clock += 60_000;
  vi.spyOn(Date, 'now').mockReturnValue(clock);
  events = new DatabaseSync(':memory:');
  const db = fakeD1(events);
  await initClanTables(db);
  env = {
    AUTH_DB: fakeD1(),
    EVENT_TRACK_DB: db,
    SITE_DOMAIN: 'ironforged.example',
  };
  ({ key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: ['seasonal:read'] }));
});
afterEach(() => vi.restoreAllMocks());

describe('no event', () => {
  it('answers null and empty lists', async () => {
    expect((await get('/v1/seasonal/current')).body).toEqual({ data: null });
    for (const p of ['teams', 'signups', 'standings'])
      expect((await get(`/v1/seasonal/${p}`)).body).toEqual({ data: [], next_cursor: null });
  });
});

describe('current', () => {
  it('allow-lists the event and hides admiral-only events', async () => {
    seedEvent();
    const { body } = await get('/v1/seasonal/current');
    expect(body.data).toEqual({
      id: 'ev1',
      name: 'Delve',
      status: 'active',
      eventType: 'delve',
      startsAt: '2026-12-01T00:00:00Z',
      endsAt: '2026-12-31T00:00:00Z',
      signupsOpenAt: '2026-11-20T00:00:00Z',
      signupsCloseAt: '2026-11-30T00:00:00Z',
    });
    events.exec(`UPDATE seasonal_events SET seasonal_visibility_scope = 'admiral'`);
    expect((await get('/v1/seasonal/current')).body).toEqual({ data: null });
  });
});

describe('teams', () => {
  it('lists the published roster by slot', async () => {
    seedEvent();
    events.exec(
      `INSERT INTO seasonal_teams (event_id, slot, key, name, color, members_json) VALUES ('ev1', 2, 'b', 'Beta', '#00ff00', '["Bob"]'), ('ev1', 1, 'a', 'Alpha', '#ff0000', '["Alice","Cy"]')`,
    );
    const { body } = await get('/v1/seasonal/teams');
    expect(body.data).toEqual([
      { slot: 1, name: 'Alpha', color: '#ff0000', members: ['Alice', 'Cy'] },
      { slot: 2, name: 'Beta', color: '#00ff00', members: ['Bob'] },
    ]);
  });
});

describe('signups', () => {
  it('exposes rsn and group, never discord ids', async () => {
    seedEvent();
    events.exec(`
      INSERT INTO seasonal_signups VALUES ('ev1', '111', 'Alice', 'alice', '2026-11-21T00:00:00Z'), ('ev1', '222', 'Bob', 'bob', '2026-11-22T00:00:00Z'), ('ev1', '333', 'Cy', 'cy', '2026-11-23T00:00:00Z');
      INSERT INTO seasonal_signup_groups VALUES ('g1', 'ev1', '111', '2026-11-21T00:00:00Z');
      INSERT INTO seasonal_signup_members VALUES ('g1', 'ev1', 'alice', 'Alice', 'leader', '2026-11-21T00:00:00Z', NULL), ('g1', 'ev1', 'bob', 'Bob', 'accepted', '2026-11-21T00:00:00Z', NULL), ('g1', 'ev1', 'cy', 'Cy', 'pending', '2026-11-21T00:00:00Z', NULL);
    `);
    const { body } = await get('/v1/seasonal/signups');
    expect(body.data).toEqual([
      { rsn: 'Alice', signedUpAt: '2026-11-21T00:00:00Z', group: { id: 'g1', leader: 'Alice' } },
      { rsn: 'Bob', signedUpAt: '2026-11-22T00:00:00Z', group: { id: 'g1', leader: 'Alice' } },
      { rsn: 'Cy', signedUpAt: '2026-11-23T00:00:00Z', group: null },
    ]);
  });
});

describe('drops', () => {
  beforeEach(() => seedEvent());
  const ins = (id, status, at, extra = {}) =>
    events
      .prepare(
        `INSERT INTO drop_inbox (id, rsn, boss, item, reviewed_status, screenshot_url, submitted_by_discord_id, team_slot, created_at, event_id) VALUES (?, 'Alice', 'Zulrah', 'Tanzanite fang', ?, ?, '111', ?, ?, 'ev1')`,
      )
      .run(id, status, extra.shot ?? null, extra.slot ?? null, at);

  it('serves approved drops only, newest first, with a media-host screenshot URL', async () => {
    ins('a', 'approved', '2026-12-05T10:00:00.000Z', {
      shot: 'seasonal-drops/ev1/a.png',
      slot: 1,
    });
    ins('b', 'pending', '2026-12-06T10:00:00.000Z');
    ins('c', 'rejected', '2026-12-06T11:00:00.000Z');
    ins('d', 'approved', '2026-12-07T10:00:00.000Z');
    const { body } = await get('/v1/seasonal/drops');
    expect(body.data).toEqual([
      {
        id: 'd',
        rsn: 'Alice',
        boss: 'Zulrah',
        item: 'Tanzanite fang',
        teamSlot: null,
        at: '2026-12-07T10:00:00.000Z',
        screenshotUrl: null,
      },
      {
        id: 'a',
        rsn: 'Alice',
        boss: 'Zulrah',
        item: 'Tanzanite fang',
        teamSlot: 1,
        at: '2026-12-05T10:00:00.000Z',
        screenshotUrl: 'https://api.ironforged.example/media/seasonal-drops/ev1/a.png',
      },
    ]);
  });

  it('hides drops of other events and of an admiral-only event', async () => {
    ins('a', 'approved', '2026-12-05T10:00:00.000Z');
    events.exec(`UPDATE drop_inbox SET event_id = 'ev1' WHERE id = 'a'`);
    ins('o', 'approved', '2026-12-06T10:00:00.000Z');
    events.exec(`UPDATE drop_inbox SET event_id = 'old' WHERE id = 'o'`);
    expect((await get('/v1/seasonal/drops')).body.data.map((d) => d.id)).toEqual(['a']);
    events.exec(`UPDATE seasonal_events SET seasonal_visibility_scope = 'admiral'`);
    expect((await get('/v1/seasonal/drops')).body.data).toEqual([]);
  });

  it('filters by since, pages, and rejects bad dates', async () => {
    ins('a', 'approved', '2026-12-05T10:00:00.000Z');
    ins('d', 'approved', '2026-12-07T10:00:00.000Z');
    expect((await get('/v1/seasonal/drops?since=2026-12-06')).body.data.map((d) => d.id)).toEqual([
      'd',
    ]);
    const first = await get('/v1/seasonal/drops?since=2026-12-01&limit=1');
    expect(first.body.next_cursor).not.toBeNull();
    const next = await get(
      `/v1/seasonal/drops?since=2026-12-01&limit=1&cursor=${first.body.next_cursor}`,
    );
    expect(next.body.data.map((d) => d.id)).toEqual(['a']);
    expect((await get('/v1/seasonal/drops?since=nope')).res.status).toBe(400);
  });
});

describe('standings', () => {
  const task = (id, row, required = 1) =>
    events
      .prepare(
        `INSERT INTO delve_tasks (id, event_id, row_index, title, required_count) VALUES (?, 'ev1', ?, ?, ?)`,
      )
      .run(id, row, `Secret ${id}`, required);
  const tile = (slot, row, col, taskId) =>
    events
      .prepare(`INSERT INTO delve_boards VALUES ('ev1', ?, ?, ?, ?)`)
      .run(slot, row, col, taskId);
  const claim = (id, slot, taskId, status, pet = 0) =>
    events
      .prepare(
        `INSERT INTO drop_inbox (id, rsn, boss, item, reviewed_status, event_id, team_slot, delve_task_id, delve_pet, created_at) VALUES (?, 'A', 'b', 'i', ?, 'ev1', ?, ?, ?, '2026-12-03T00:00:00Z')`,
      )
      .run(id, status, slot, taskId, pet);

  it('reports completed tiles, deepest row and approved drops per team', async () => {
    seedEvent();
    events.exec(`UPDATE seasonal_events SET board_rows = 2, board_cols = 2`);
    events.exec(`
      INSERT INTO seasonal_teams (event_id, slot, name, color, members_json) VALUES ('ev1', 1, 'Alpha', '#ff0000', '[]'), ('ev1', 2, 'Beta', '#00ff00', '[]');
    `);
    [task('t1', 1, 3), task('t2', 1), task('t3', 2), task('t4', 2)];
    for (const slot of [1, 2]) {
      tile(slot, 1, 0, 't1');
      tile(slot, 1, 1, 't2');
      tile(slot, 2, 0, 't3');
      tile(slot, 2, 1, 't4');
    }
    // Team 1: t1 needs 3 approvals (done), t3 done by an approved pet, t2 only pending.
    for (const n of [1, 2, 3]) claim(`c${n}`, 1, 't1', 'approved');
    claim('p1', 1, 't3', 'approved', 1);
    claim('c4', 1, 't2', 'pending');
    // Team 2: one of three approvals, so nothing completes.
    claim('c5', 2, 't1', 'approved');
    const { body } = await get('/v1/seasonal/standings');
    expect(body.data).toEqual([
      {
        slot: 1,
        name: 'Alpha',
        color: '#ff0000',
        completedTiles: 2,
        deepestRow: 2,
        totalTiles: 4,
        approvedDrops: 4,
      },
      {
        slot: 2,
        name: 'Beta',
        color: '#00ff00',
        completedTiles: 0,
        deepestRow: 0,
        totalTiles: 4,
        approvedDrops: 1,
      },
    ]);
  });

  it('keeps approved drops but zero board progress for a non-Delve event', async () => {
    seedEvent();
    events.exec(`
      INSERT INTO seasonal_teams (event_id, slot, name, color, members_json) VALUES ('ev1', 1, 'Alpha', '#ff0000', '[]');
      INSERT INTO drop_inbox (id, rsn, boss, item, reviewed_status, event_id, team_slot, created_at) VALUES ('1', 'A', 'b', 'i', 'approved', 'ev1', 1, '2026-12-03T00:00:00Z');
    `);
    const { body } = await get('/v1/seasonal/standings');
    expect(body.data).toEqual([
      {
        slot: 1,
        name: 'Alpha',
        color: '#ff0000',
        completedTiles: 0,
        deepestRow: 0,
        totalTiles: 0,
        approvedDrops: 1,
      },
    ]);
  });
});

describe('gate', () => {
  it('requires the seasonal:read scope', async () => {
    ({ key } = await createApiClient(env.AUTH_DB, { name: 'x', scopes: ['events:read'] }));
    expect((await get('/v1/seasonal/current')).res.status).toBe(403);
  });
});
