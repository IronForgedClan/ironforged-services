/**
 * Worker tests for GET /admin/devops/health and /admin/devops/metrics access and the unconfigured
 * metrics answer.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

let testEnv;
let memberToken;
const call = (token) =>
  worker.fetch(apiRequest('/admin/devops/health', { token }), testEnv, createExecutionContext());

beforeAll(async () => {
  testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(testEnv);
  memberToken = (await seedAuthUser(testEnv, { discordId: 'health-board-member' })).token;
});

describe('GET /admin/devops/health', () => {
  it('rejects anonymous callers', async () => {
    const res = await call(undefined);
    expect([401, 403]).toContain(res.status);
  });

  it('rejects signed-in users without dev ops access', async () => {
    const res = await call(memberToken);
    expect(res.status).toBe(403);
  });
});

describe('GET /admin/devops/metrics', () => {
  it('answers "not configured" (not a 500) without a metrics token or account', async () => {
    const { token } = await seedAuthUser(testEnv, {
      discordId: 'metrics-ops',
      permissions: ['view_devops'],
    });
    const res = await worker.fetch(
      apiRequest('/admin/devops/metrics', { token }),
      { ...testEnv, CLOUDFLARE_METRICS_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: '' },
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ configured: false });
    expect(body.error).toMatch(/CLOUDFLARE_METRICS_TOKEN/);
  });
});
