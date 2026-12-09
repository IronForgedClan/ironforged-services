/**
 * Unit tests for lib/v1.js and the /v1 gate (routes/v1/index.js) against a node:sqlite D1 stand-in.
 */
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from './apiClients.js';
import { decodeCursor, encodeCursor, parseIsoDate, parseLimit, V1Error } from './v1.js';
import { handleV1Routes, registerV1Route } from '../routes/v1/index.js';

function fakeD1() {
  const sqlite = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
}

registerV1Route({
  path: /^\/v1\/ping$/,
  scope: 'events:read',
  handler: async () => Response.json({ ok: true }),
});
registerV1Route({
  path: /^\/v1\/boom$/,
  scope: 'events:read',
  handler: async () => {
    throw new Error('secret internals');
  },
});
registerV1Route({
  path: /^\/v1\/bad$/,
  scope: 'events:read',
  handler: async () => parseLimit('abc'),
});

let env;
const call = (path, { key, method = 'GET', ip = '203.0.113.1' } = {}) => {
  const request = new Request(`https://api.example.com${path}`, {
    method,
    headers: { 'CF-Connecting-IP': ip, ...(key ? { Authorization: `Bearer ${key}` } : {}) },
  });
  return handleV1Routes(request, env, new URL(request.url), {
    waitUntil: () => {},
  });
};
const err = async (res) => (await res.json()).error;

// A fixed clock mid-minute so the rate-limit tests cannot straddle a minute boundary; each test
// gets its own minute because the counters are module-level.
let clock = Date.UTC(2026, 11, 8, 12, 0, 30);
beforeEach(() => {
  env = { AUTH_DB: fakeD1() };
  clock += 60_000;
  vi.spyOn(Date, 'now').mockReturnValue(clock);
});
afterEach(() => vi.restoreAllMocks());

describe('gate', () => {
  it('ignores non-/v1 paths', async () => {
    expect(await call('/health')).toBeNull();
  });

  it('401s a missing, malformed, unknown or revoked key', async () => {
    const { client, key } = await createApiClient(env.AUTH_DB, {
      name: 'bot',
      scopes: ['events:read'],
    });
    for (const k of [undefined, 'nope', 'ifk_unknown']) {
      const res = await call('/v1/ping', { key: k });
      expect(res.status).toBe(401);
      expect((await err(res)).code).toBe('unauthorized');
    }
    await env.AUTH_DB.prepare('UPDATE api_clients SET revoked_at = ? WHERE id = ?')
      .bind('2026-01-01T00:00:00Z', client.id)
      .run();
    expect((await call('/v1/ping', { key })).status).toBe(401);
  });

  it('403s a key without the route scope', async () => {
    const { key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: ['metrics:read'] });
    const res = await call('/v1/ping', { key });
    expect(res.status).toBe(403);
    expect((await err(res)).code).toBe('forbidden_scope');
  });

  it('serves a scoped key and maps V1Error to the envelope', async () => {
    const { key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: ['events:read'] });
    expect(await (await call('/v1/ping', { key })).json()).toEqual({ ok: true });
    const bad = await call('/v1/bad', { key });
    expect(bad.status).toBe(400);
    expect((await err(bad)).code).toBe('bad_request');
  });

  it('404s an unknown path with the envelope', async () => {
    const { key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: ['events:read'] });
    const res = await call('/v1/nope', { key });
    expect(res.status).toBe(404);
    expect((await err(res)).code).toBe('not_found');
  });

  it('405s anything but GET, before auth', async () => {
    const res = await call('/v1/events', { method: 'POST' });
    expect(res.status).toBe(405);
    expect((await err(res)).code).toBe('method_not_allowed');
  });

  it('429s the 121st request in a minute with Retry-After', async () => {
    const { key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: ['events:read'] });
    for (let i = 0; i < 120; i++) expect((await call('/v1/ping', { key })).status).toBe(200);
    const res = await call('/v1/ping', { key });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await err(res)).code).toBe('rate_limited');
  });
});

describe('gate hardening', () => {
  it('maps an unexpected handler error to a generic 502 envelope', async () => {
    const { key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: ['events:read'] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call('/v1/boom', { key });
    expect(res.status).toBe(502);
    const e = await err(res);
    expect(e.code).toBe('upstream_unavailable');
    expect(JSON.stringify(e)).not.toContain('secret');
  });

  it('maps a D1 failure during auth to the 502 envelope', async () => {
    env.AUTH_DB = {
      prepare: () => {
        throw new Error('D1 down: secret detail');
      },
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call('/v1/ping', { key: 'ifk_anything' });
    expect(res.status).toBe(502);
    const body = JSON.stringify(await res.json());
    expect(body).toContain('upstream_unavailable');
    expect(body).not.toContain('secret');
  });

  it('throttles repeated failed auth per IP with the envelope, not valid keys', async () => {
    const { key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: ['events:read'] });
    for (let i = 0; i < 120; i++)
      expect((await call('/v1/ping', { key: 'ifk_bad' })).status).toBe(401);
    const res = await call('/v1/ping', { key: 'ifk_bad' });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('30');
    expect((await err(res)).code).toBe('rate_limited');
    // A throttled IP is refused before the key is looked at; other IPs are unaffected.
    expect((await call('/v1/ping', { key })).status).toBe(429);
    expect((await call('/v1/ping', { key, ip: '203.0.113.2' })).status).toBe(200);
  });
});

describe('paging helpers', () => {
  it('round-trips a cursor and rejects garbage or another route', () => {
    const c = encodeCursor({ route: 'events', after: 'x' });
    expect(decodeCursor(c, 'events')).toEqual({ route: 'events', after: 'x' });
    expect(() => decodeCursor(c, 'attendance')).toThrow(V1Error);
    expect(() => decodeCursor('!!!', 'events')).toThrow(V1Error);
  });

  it('clamps and validates limit', () => {
    expect(parseLimit(null)).toBe(50);
    expect(parseLimit('500')).toBe(200);
    expect(parseLimit('7')).toBe(7);
    for (const bad of ['abc', '0', '-1', '1.5']) expect(() => parseLimit(bad)).toThrow(V1Error);
  });

  it('parses ISO dates to UTC', () => {
    expect(parseIsoDate(null, 'from')).toBeNull();
    expect(parseIsoDate('2026-12-01', 'from')).toBe('2026-12-01T00:00:00.000Z');
    expect(() => parseIsoDate('yesterday', 'from')).toThrow(V1Error);
    expect(() => parseIsoDate('2026-02-31', 'from')).toThrow(V1Error);
    expect(() => parseIsoDate('2026-02-31T10:00:00Z', 'from')).toThrow(V1Error);
  });
});
