/**
 * Worker tests for the super-admin /admin/api-clients routes.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

const ADMIN = '123456789012350001';
const STAFF = '123456789012350002';

/** Seeds a super admin and a plain staff user; returns a caller that sends as either. */
async function setup() {
  const base = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(base);
  const admin = await seedAuthUser(base, { discordId: ADMIN, superAdmin: true });
  const staff = await seedAuthUser(base, { discordId: STAFF, permissions: ['view_admin'] });
  const call = (who, path, init = {}) =>
    worker.fetch(
      apiRequest(path, { token: who.token, ...init }),
      who.env,
      createExecutionContext(),
    );
  return { admin, staff, call };
}

describe('/admin/api-clients', () => {
  it('forbids non-super-admins', async () => {
    const { staff, call } = await setup();
    expect((await call(staff, '/admin/api-clients')).status).toBe(403);
    const post = await call(staff, '/admin/api-clients', {
      method: 'POST',
      body: { name: 'x', scopes: ['events:read'] },
    });
    expect(post.status).toBe(403);
  });

  it('creates, lists without secrets, and revokes', async () => {
    const { admin, call } = await setup();
    const created = await call(admin, '/admin/api-clients', {
      method: 'POST',
      body: { name: 'bot', scopes: ['events:read'] },
    });
    expect(created.status).toBe(200);
    const { client, key } = await created.json();
    expect(key).toMatch(/^ifk_/);

    const listText = await (await call(admin, '/admin/api-clients')).text();
    expect(listText).toContain(client.id);
    expect(listText).not.toContain(key);
    expect(listText).not.toContain('key_hash');

    const del = await call(admin, `/admin/api-clients/${client.id}`, { method: 'DELETE' });
    expect(await del.json()).toEqual({ ok: true });
    expect(
      (await call(admin, `/admin/api-clients/${client.id}`, { method: 'DELETE' })).status,
    ).toBe(404);
  });

  it('rejects bad scopes with 400', async () => {
    const { admin, call } = await setup();
    const res = await call(admin, '/admin/api-clients', {
      method: 'POST',
      body: { name: 'bot', scopes: ['everything'] },
    });
    expect(res.status).toBe(400);
  });
});
