/**
 * Unit tests for GET /v1/activity through the real gate over node:sqlite. The response is
 * allow-listed and checked against the Iron Forged API deny-list.
 */
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApiClient } from '../../lib/apiClients.js';
import { initClanTables } from '../../db/init.js';
import { handleV1Routes } from './index.js';

await import('./activity.js');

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
let sqlite;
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
  sqlite = new DatabaseSync(':memory:');
  env = { AUTH_DB: fakeD1(), EVENT_TRACK_DB: fakeD1(sqlite) };
  await initClanTables(env.EVENT_TRACK_DB);
  ({ key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: ['activity:read'] }));
  const ins = sqlite.prepare('INSERT INTO clan_activity VALUES (?,?,?,?,?,?)');
  ins.run('a', 'level_up', 'Alice', '2026-12-08T11:00:00.000Z', '{"level":99}', 'x');
  ins.run('b', 'quest_completed', 'Bob', '2026-12-08T10:00:00.000Z', '{}', 'x');
  ins.run('c', 'level_up', 'Cy', '2026-12-07T10:00:00.000Z', '{"level":50}', 'x');
});

describe('GET /v1/activity', () => {
  it('lists newest first with allow-listed fields only', async () => {
    const { body } = await get('/v1/activity');
    expect(body.data[0]).toEqual({
      type: 'level_up',
      rsn: 'Alice',
      occurredAt: '2026-12-08T11:00:00.000Z',
      data: { level: 99 },
    });
    expect(body.data.map((r) => r.rsn)).toEqual(['Alice', 'Bob', 'Cy']);
    expect(body.next_cursor).toBeNull();
  });

  it('filters by since and types', async () => {
    expect((await get('/v1/activity?since=2026-12-08')).body.data).toHaveLength(2);
    const { body } = await get('/v1/activity?types=level_up,maxed');
    expect(body.data.map((r) => r.rsn)).toEqual(['Alice', 'Cy']);
  });

  it('pages with a cursor', async () => {
    const first = await get('/v1/activity?limit=2');
    expect(first.body.data).toHaveLength(2);
    const next = await get(`/v1/activity?limit=2&cursor=${first.body.next_cursor}`);
    expect(next.body.data.map((r) => r.rsn)).toEqual(['Cy']);
  });

  it('rejects an unknown type with 400', async () => {
    const { res, body } = await get('/v1/activity?types=level_up,bogus');
    expect(res.status).toBe(400);
    expect(body.error.code).toBe('bad_request');
  });
});
