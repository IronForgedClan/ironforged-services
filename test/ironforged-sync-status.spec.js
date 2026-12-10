/**
 * Worker tests for GET /auth/admin/ironforged/sync-status: the cron flag and, on staging, the
 * prod mirror status read from the prod API's /health.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { resetProdMirrorCache } from '../src/lib/prodMirror.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

const ADMIN = '123456789012360001';
const PROD_MIRROR = { status: 'ok', score_count: 12, newest_synced_at: '2026-12-09T10:00:00Z' };

/** Calls sync-status as a super admin with the given ENVIRONMENT. */
async function call(environment) {
  const base = {
    ...env,
    JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret',
    ENVIRONMENT: environment,
  };
  await initTestTables(base);
  const admin = await seedAuthUser(base, { discordId: ADMIN, superAdmin: true });
  const res = await worker.fetch(
    apiRequest('/auth/admin/ironforged/sync-status', { token: admin.token }),
    { ...admin.env, ENVIRONMENT: environment },
    createExecutionContext(),
  );
  return res.json();
}

beforeEach(() => resetProdMirrorCache());
afterEach(() => vi.restoreAllMocks());

describe('sync-status prod mirror', () => {
  it('on staging reports crons off and the prod mirror, cached for repeat calls', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (u) =>
        String(u) === 'https://api.ironforged.gg/health'
          ? Response.json({ upstreams: { ironforged_mirror: PROD_MIRROR } })
          : new Response('no', { status: 404 }),
      );
    const body = await call('staging');
    expect(body.cronsEnabled).toBe(false);
    expect(body.prodMirror).toEqual(PROD_MIRROR);
    expect(body.copy.forge_heat).toEqual({ copiedAt: null, copyError: null, runByStaging: false });
    await call('staging');
    expect(spy.mock.calls.filter(([u]) => String(u).includes('/health')).length).toBe(1);
  });

  it('gives null when prod health fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('boom'));
    expect((await call('staging')).prodMirror).toBeNull();
  });

  it('on production reports crons on and makes no prod call', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const body = await call('production');
    expect(body.cronsEnabled).toBe(true);
    expect(body.prodMirror).toBeUndefined();
    expect(body.copy).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });
});
