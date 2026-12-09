/**
 * Unit tests for the Task 3 /v1 areas (applicants, events, attendance, competitions, Forge Heat),
 * driven through the real gate with node:sqlite D1 stand-ins and mocked upstream readers.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../../lib/apiClients.js';
import { handleV1Routes } from './index.js';

vi.mock('../../lib/applicantsSheet.js', () => ({ loadApplicants: vi.fn() }));
vi.mock('../../lib/pluginEvents.js', () => ({ getPluginEventsFeed: vi.fn() }));
vi.mock('../../lib/forgeHeatSync.js', () => ({ readLatestForgeHeat: vi.fn() }));
vi.mock('../osrs.js', () => ({ getBotwSotw: vi.fn() }));

const { loadApplicants } = await import('../../lib/applicantsSheet.js');
const { getPluginEventsFeed } = await import('../../lib/pluginEvents.js');
const { readLatestForgeHeat } = await import('../../lib/forgeHeatSync.js');
const { getBotwSotw } = await import('../osrs.js');
await import('./applicants.js');
await import('./events.js');
await import('./attendance.js');
await import('./competitions.js');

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
let clock = Date.UTC(2026, 11, 8, 12, 0, 30);
const ALL = ['applicants:read', 'events:read', 'attendance:read', 'competitions:read'];

const get = async (path) => {
  const request = new Request(`https://api.example.com${path}`, {
    headers: { 'CF-Connecting-IP': '203.0.113.7', Authorization: `Bearer ${key}` },
  });
  const res = await handleV1Routes(request, env, new URL(request.url), { waitUntil: () => {} });
  const body = await res.json();
  expect(FORBIDDEN.filter((k) => keysDeep(body).has(k))).toEqual([]);
  return { res, body };
};

beforeEach(async () => {
  clock += 60_000;
  vi.spyOn(Date, 'now').mockReturnValue(clock);
  const att = new DatabaseSync(':memory:');
  att.exec(
    `CREATE TABLE attendance (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, event TEXT, date TEXT NOT NULL, host TEXT, recorded_at TEXT, recorded_by TEXT)`,
  );
  const ins = att.prepare('INSERT INTO attendance (name, event, date, host) VALUES (?, ?, ?, ?)');
  ins.run('Alice', 'Old', '2026-01-01', 'Hosty');
  ins.run('Alice', 'Raids', '2026-12-01', 'Hosty');
  ins.run('Bob', 'Raids', '2026-12-01', 'Hosty');
  ins.run('Alice', 'Skilling', '2026-12-05', 'Other');
  ins.run('alice', 'PvM', '2026-12-07', 'Hosty');
  env = { AUTH_DB: fakeD1(), ATTENDANCE_DB: fakeD1(att), EVENT_TRACK_DB: {} };
  ({ key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: ALL }));
});
afterEach(() => vi.restoreAllMocks());

describe('applicants', () => {
  it('pages the parsed rows', async () => {
    loadApplicants.mockResolvedValue({
      applicants: [1, 2, 3].map((n) => ({ row: n + 1, applicant: `A${n}`, notes: '' })),
    });
    const first = await get('/v1/applicants?limit=2');
    expect(first.body.data.map((a) => a.applicant)).toEqual(['A1', 'A2']);
    const second = await get(`/v1/applicants?limit=2&cursor=${first.body.next_cursor}`);
    expect(second.body.data.map((a) => a.applicant)).toEqual(['A3']);
    expect(second.body.next_cursor).toBeNull();
  });

  it('maps an unavailable sheet to 502 and a foreign cursor to 400', async () => {
    loadApplicants.mockRejectedValue(Object.assign(new Error('x'), { status: 502 }));
    expect((await get('/v1/applicants')).res.status).toBe(502);
    loadApplicants.mockResolvedValue({ applicants: [] });
    expect((await get('/v1/applicants?cursor=garbage')).res.status).toBe(400);
  });
});

describe('events', () => {
  const feed = {
    data: {
      events: [
        { name: 'A', startAt: '2026-12-01T10:00:00.000Z', host: 'h' },
        { name: 'B', startAt: '2026-12-05T10:00:00.000Z', host: 'h' },
        { name: 'C', startAt: '2026-12-09T10:00:00.000Z', host: 'h' },
      ],
    },
  };

  it('filters by start time', async () => {
    getPluginEventsFeed.mockResolvedValue(feed);
    const { body } = await get('/v1/events?from=2026-12-02&to=2026-12-08');
    expect(body.data.map((e) => e.name)).toEqual(['B']);
  });

  it('treats a bare-date to as the whole day', async () => {
    getPluginEventsFeed.mockResolvedValue(feed);
    const { body } = await get('/v1/events?to=2026-12-05');
    expect(body.data.map((e) => e.name)).toEqual(['A', 'B']);
  });

  it('rejects bad dates', async () => {
    const { res } = await get('/v1/events?from=2026-02-31');
    expect(res.status).toBe(400);
  });
});

describe('attendance', () => {
  it('groups rows into events since a date', async () => {
    const { body } = await get('/v1/attendance/events?since=2026-12-01');
    expect(body.data).toEqual([
      { name: 'Raids', date: '2026-12-01', host: 'Hosty', attendees: ['Alice', 'Bob'] },
      { name: 'Skilling', date: '2026-12-05', host: 'Other', attendees: ['Alice'] },
      { name: 'PvM', date: '2026-12-07', host: 'Hosty', attendees: ['alice'] },
    ]);
    const later = await get('/v1/attendance/events?since=2026-12-05');
    expect(later.body.data.map((e) => e.name)).toEqual(['Skilling', 'PvM']);
  });

  it('defaults since to 90 days ago', async () => {
    const { body } = await get('/v1/attendance/events');
    expect(body.data.map((e) => e.name)).not.toContain('Old');
    const all = await get('/v1/attendance/events?since=2026-01-01');
    expect(all.body.data.map((e) => e.name)).toContain('Old');
  });

  it('pages events', async () => {
    const first = await get('/v1/attendance/events?limit=2');
    expect(first.body.data).toHaveLength(2);
    const second = await get(`/v1/attendance/events?limit=2&cursor=${first.body.next_cursor}`);
    expect(second.body.data.map((e) => e.name)).toEqual(['PvM']);
  });

  it('counts a member case-insensitively and 404s an unknown one', async () => {
    const { body } = await get('/v1/attendance/members/ALICE');
    expect(body).toEqual({ rsn: 'Alice', count: 4, lastAttended: '2026-12-07' });
    expect((await get('/v1/attendance/members/Nobody')).res.status).toBe(404);
    expect((await get('/v1/attendance/members/Zed%20Zed')).res.status).toBe(404);
  });
});

describe('competitions and Forge Heat', () => {
  it('shapes current BOTW/SOTW with a top board', async () => {
    getBotwSotw.mockResolvedValue({
      data: {
        botw: [
          {
            id: 7,
            title: 'BOTW: Zulrah',
            metric: 'zulrah',
            type: 'classic',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-08T00:00:00.000Z',
            participantCount: 3,
            participations: [
              { player: { displayName: 'A' }, progress: { gained: 5 } },
              { player: { displayName: 'B' }, progress: { gained: 9 } },
            ],
          },
        ],
        sotw: [],
        groupId: 1,
      },
    });
    const { body } = await get('/v1/competitions/current');
    expect(body.botw[0]).toMatchObject({ id: 7, metric: 'zulrah', participantCount: 3 });
    expect(body.botw[0].top).toEqual([
      { rsn: 'B', gained: 9 },
      { rsn: 'A', gained: 5 },
    ]);
    expect(body.sotw).toEqual([]);
  });

  it('shapes Forge Heat and 404s before the first reading', async () => {
    readLatestForgeHeat.mockResolvedValueOnce({
      heat: 40,
      stage: 'warm',
      updatedAt: 't',
      stale: false,
      components: { participation: 1 },
      inputs: { activeMembers: 9 },
      sparks: [{ rsn: 'X' }],
      someFutureField: { rsn: 'Y' },
      history: [{ date: 'd', heat: 40 }],
    });
    const { body } = await get('/v1/forge-heat');
    expect(body).toMatchObject({ heat: 40, stage: 'warm', history: [{ date: 'd', heat: 40 }] });
    expect(Object.keys(body).sort()).toEqual(
      ['components', 'heat', 'history', 'inputs', 'stage', 'stale', 'updatedAt'].sort(),
    );
    readLatestForgeHeat.mockResolvedValueOnce(null);
    expect((await get('/v1/forge-heat')).res.status).toBe(404);
  });
});
