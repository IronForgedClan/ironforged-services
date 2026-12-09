/** GET /v1/events range validation, through the real gate over node:sqlite. */
import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../../lib/apiClients.js';

vi.mock('../../lib/pluginEvents.js', () => ({
  getPluginEventsFeed: async () => ({
    data: {
      events: [{ startAt: '2026-12-08T10:00:00.000Z' }, { startAt: '2026-12-09T10:00:00.000Z' }],
    },
  }),
}));
const { handleV1Routes } = await import('./index.js');
await import('./events.js');

function fakeD1(sqlite = new DatabaseSync(':memory:')) {
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return { prepare: (sql) => stmt(sql) };
}

let env;
let key;
beforeAll(async () => {
  env = { AUTH_DB: fakeD1() };
  ({ key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: ['events:read'] }));
});
const get = async (qs) => {
  const request = new Request(`https://api.example.com/v1/events${qs}`, {
    headers: { 'CF-Connecting-IP': '203.0.113.7', Authorization: `Bearer ${key}` },
  });
  const res = await handleV1Routes(request, env, new URL(request.url), { waitUntil: () => {} });
  return { res, body: await res.json() };
};

describe('GET /v1/events from/to', () => {
  it('400s when from is after to', async () => {
    const { res, body } = await get('?from=2026-12-09&to=2026-12-08');
    expect(res.status).toBe(400);
    expect(body.error.code).toBe('bad_request');
  });

  it('accepts from == to on one bare date and includes that whole day', async () => {
    const { res, body } = await get('?from=2026-12-08&to=2026-12-08');
    expect(res.status).toBe(200);
    expect(body.data).toHaveLength(1);
  });
});
