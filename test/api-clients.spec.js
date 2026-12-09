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

  it('lists with target and targets', async () => {
    const { admin, call } = await setup();
    const body = await (await call(admin, '/admin/api-clients')).json();
    expect(body.target).toBe('prod');
    expect(body.targets).toContain(body.target);
  });

  it('rejects an unknown target with 400', async () => {
    const { admin, call } = await setup();
    expect((await call(admin, '/admin/api-clients?target=nope')).status).toBe(400);
  });

  it('writes to the staging database with target=staging', async () => {
    const { admin, call } = await setup();
    const created = await call(admin, '/admin/api-clients?target=staging', {
      method: 'POST',
      body: { name: 'staging-bot', scopes: ['events:read'] },
    });
    expect(created.status).toBe(200);
    const { client } = await created.json();
    const own = await (await call(admin, '/admin/api-clients')).json();
    expect(own.clients.map((c) => c.id)).not.toContain(client.id);
    const staging = await (await call(admin, '/admin/api-clients?target=staging')).json();
    expect(staging.clients.map((c) => c.id)).toContain(client.id);
  });

  it('patches scopes and 404s on a revoked id', async () => {
    const { admin, call } = await setup();
    const { client } = await (
      await call(admin, '/admin/api-clients', {
        method: 'POST',
        body: { name: 'patchable', scopes: ['events:read'] },
      })
    ).json();
    const patched = await call(admin, `/admin/api-clients/${client.id}`, {
      method: 'PATCH',
      body: { scopes: ['metrics:read'] },
    });
    const body = await patched.json();
    expect(body.client).toMatchObject({ name: 'patchable', scopes: ['metrics:read'] });

    await call(admin, `/admin/api-clients/${client.id}`, { method: 'DELETE' });
    const gone = await call(admin, `/admin/api-clients/${client.id}`, {
      method: 'PATCH',
      body: { name: 'x' },
    });
    expect(gone.status).toBe(404);
  });

  it('renews, returning a new key and keeping the source live', async () => {
    const { admin, call } = await setup();
    const { client, key } = await (
      await call(admin, '/admin/api-clients', {
        method: 'POST',
        body: { name: 'renewable', scopes: ['events:read'] },
      })
    ).json();
    const renewed = await (
      await call(admin, `/admin/api-clients/${client.id}/renew`, {
        method: 'POST',
        body: { validDays: 30 },
      })
    ).json();
    expect(renewed.replaces).toBe(client.id);
    const audit = await env.AUTH_DB.prepare(
      "SELECT details FROM activity_logs WHERE action = 'api_client_renew'",
    ).first();
    expect(JSON.parse(audit.details)).toMatchObject({ id: renewed.client.id, replaces: client.id });
    expect(renewed.key).toMatch(/^ifk_/);
    expect(renewed.key).not.toBe(key);
    const ids = (await (await call(admin, '/admin/api-clients')).json()).clients.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining([client.id, renewed.client.id]));
  });

  it('lists holders without banned users', async () => {
    const { admin, call } = await setup();
    await env.AUTH_DB.prepare(
      'INSERT OR REPLACE INTO users (discord_id, username, global_name, is_banned) VALUES (?, ?, ?, ?)',
    )
      .bind('123456789012350009', 'banned-one', null, 1)
      .run();
    const { holders } = await (await call(admin, '/admin/api-clients/holders')).json();
    expect(holders.map((h) => h.id)).toContain(ADMIN);
    expect(holders.map((h) => h.id)).not.toContain('123456789012350009');
  });

  it('stores a known holder and rejects an unknown one with 400', async () => {
    const { admin, call } = await setup();
    const bad = await call(admin, '/admin/api-clients', {
      method: 'POST',
      body: { name: 'held', scopes: ['events:read'], issuedTo: '999' },
    });
    expect(bad.status).toBe(400);
    const ok = await call(admin, '/admin/api-clients', {
      method: 'POST',
      body: { name: 'held', scopes: ['events:read'], issuedTo: STAFF },
    });
    expect((await ok.json()).client).toMatchObject({ issued_to: STAFF });
  });

  it('writes an audit row without the key', async () => {
    const { admin, call } = await setup();
    const { key } = await (
      await call(admin, '/admin/api-clients', {
        method: 'POST',
        body: { name: 'audited', scopes: ['events:read'] },
      })
    ).json();
    const rows = await env.AUTH_DB.prepare(
      "SELECT details FROM activity_logs WHERE action = 'api_client_create'",
    ).all();
    expect(rows.results.length).toBeGreaterThan(0);
    const details = rows.results.map((r) => r.details).join(' ');
    expect(details).toContain('audited');
    expect(details).not.toContain(key);
  });

  it('forbids non-super-admins on patch, renew and holders', async () => {
    const { staff, call } = await setup();
    expect(
      (await call(staff, '/admin/api-clients/x', { method: 'PATCH', body: { name: 'y' } })).status,
    ).toBe(403);
    expect((await call(staff, '/admin/api-clients/x/renew', { method: 'POST' })).status).toBe(403);
    expect((await call(staff, '/admin/api-clients/holders')).status).toBe(403);
  });
});
