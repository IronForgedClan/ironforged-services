/**
 * Unit tests for GET /v1/metrics/summary and /v1/status through the real gate over node:sqlite.
 * The Cloudflare-backed loaders are mocked; shaping itself is covered in lib/v1Metrics.test.js.
 */
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../../lib/apiClients.js';
import { initClanTables } from '../../db/init.js';

const getSiteMetrics = vi.fn();
const getHealthBoard = vi.fn();
vi.mock('../../lib/devopsData.js', () => ({
  getSiteMetrics: (...a) => getSiteMetrics(...a),
  getHealthBoard: (...a) => getHealthBoard(...a),
}));
let feedFails = false;
vi.mock('../../lib/pluginEvents.js', () => ({
  getPluginEventsFeed: async () => {
    if (feedFails) throw new Error('sesh down');
    return {
      data: {
        events: [
          { startAt: new Date(Date.now() - 3600e3).toISOString() },
          { startAt: new Date(Date.now() - 40 * 864e5).toISOString() },
          { startAt: new Date(Date.now() + 864e5).toISOString() },
        ],
      },
    };
  },
}));

const { handleV1Routes } = await import('./index.js');
await import('./metrics.js');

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
let key;
let sqlite;
const get = async (path) => {
  const request = new Request(`https://api.example.com${path}`, {
    headers: { 'CF-Connecting-IP': '203.0.113.7', Authorization: `Bearer ${key}` },
  });
  const res = await handleV1Routes(request, env, new URL(request.url), { waitUntil: () => {} });
  return { res, body: await res.json() };
};

beforeEach(async () => {
  feedFails = false;
  sqlite = new DatabaseSync(':memory:');
  env = {
    AUTH_DB: fakeD1(),
    EVENT_TRACK_DB: fakeD1(sqlite),
    CLOUDFLARE_METRICS_TOKEN: 't',
    CLOUDFLARE_ACCOUNT_ID: 'a',
  };
  await initClanTables(env.EVENT_TRACK_DB);
  ({ key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: ['metrics:read'] }));
  getSiteMetrics.mockReset().mockResolvedValue({
    source: 'memory',
    data: {
      site: [{ uniques: 3, pageViews: 9 }],
      requests: [
        { bucket: '2xx', n: 18 },
        { bucket: '5xx', n: 2 },
      ],
      routeStatus: [{ route: '/plugins/x', bucket: '2xx', n: 5 }],
    },
  });
  getHealthBoard.mockReset().mockResolvedValue({
    cached: true,
    board: {
      checkedAt: '2026-12-08T10:00:00.000Z',
      rows: [
        {
          group: 'site',
          env: 'staging',
          label: 'ironforged.dev',
          status: 'ok',
          version: '2.4.2',
          detail: 'https://ironforged.dev',
          latencyMs: 4,
        },
        {
          group: 'api',
          env: 'prod',
          label: 'Iron Forged API',
          status: 'ok',
          version: '1.18.1',
          detail: 'api.ironforged.gg',
        },
      ],
    },
  });
});

describe('GET /v1/metrics/summary', () => {
  const seedEvent = (scope) =>
    sqlite.exec(
      `INSERT INTO seasonal_events (id, name, status, starts_at, ends_at, event_type, seasonal_visibility_scope, signups_open_at, signups_close_at)
       VALUES ('ev1', 'Delve', 'active', '2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z', 'delve', '${scope}', '2026-11-20T00:00:00Z', '2026-11-30T00:00:00Z')`,
    );
  const seedDrop = (id, eventId) =>
    sqlite
      .prepare(
        `INSERT INTO drop_inbox (id, rsn, boss, item, reviewed_status, created_at, event_id) VALUES (?,?,?,?,?,?,?)`,
      )
      .run(id, 'Alice', 'Zulrah', 'Tanzanite fang', 'approved', new Date().toISOString(), eventId);

  it('counts only drops of the visible seasonal event', async () => {
    seedEvent('member');
    seedDrop('d1', 'ev1');
    seedDrop('d2', 'other');
    expect((await get('/v1/metrics/summary?range=7d')).body.seasonalDrops).toBe(1);
  });

  it('counts no drops while the active event is admiral-only', async () => {
    seedEvent('admiral');
    seedDrop('d1', 'ev1');
    expect((await get('/v1/metrics/summary?range=7d')).body.seasonalDrops).toBe(0);
  });

  it('shapes the cached metrics and local counts', async () => {
    seedEvent('member');
    seedDrop('d1', 'ev1');
    const { res, body } = await get('/v1/metrics/summary?range=7d');
    expect(res.status).toBe(200);
    expect(body).toEqual({
      range: '7d',
      visitors: 3,
      pageViews: 9,
      apiRequests: 20,
      apiErrorRate: 0.1,
      pluginRequests: 5,
      seasonalDrops: 1,
      eventsThisRange: 1,
    });
    expect(getSiteMetrics).toHaveBeenCalledWith(env, { range: '7d', target: 'staging' });
  });

  it('keeps the other numbers and nulls eventsThisRange when the feed fails', async () => {
    feedFails = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { res, body } = await get('/v1/metrics/summary?range=7d');
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ visitors: 3, apiRequests: 20, eventsThisRange: null });
  });

  it('nulls seasonalDrops when the D1 count throws', async () => {
    seedEvent('member');
    sqlite.exec('DROP TABLE drop_inbox');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { res, body } = await get('/v1/metrics/summary?range=7d');
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ visitors: 3, seasonalDrops: null, eventsThisRange: 1 });
  });

  it('defaults to 7d and rejects a bad range', async () => {
    expect((await get('/v1/metrics/summary')).body.range).toBe('7d');
    const { res, body } = await get('/v1/metrics/summary?range=1y');
    expect(res.status).toBe(400);
    expect(body.error.code).toBe('bad_request');
  });
});

describe('GET /v1/status', () => {
  it('returns label, status and version only, with no hosts', async () => {
    const { res, body } = await get('/v1/status');
    expect(res.status).toBe(200);
    expect(body.rows).toEqual([
      { label: 'Site (staging)', status: 'ok', version: '2.4.2' },
      { label: 'Iron Forged API', status: 'ok', version: '1.18.1' },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/\.(dev|gg|cc)\b|https?:/);
  });
});
