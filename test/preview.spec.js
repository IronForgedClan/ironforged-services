/**
 * Worker tests for staging "preview as" (lib/preview.js): header parsing, who may preview, and
 * what /auth/me, logout and CORS do while previewing.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { parsePreviewHeader } from '../src/lib/preview.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

const ADMIN = '200000000000000001';
const TARGET = '200000000000000002';

async function setup() {
  const base = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(base);
  const admin = await seedAuthUser(base, { discordId: ADMIN });
  const target = await seedAuthUser(base, { discordId: TARGET });
  return {
    base,
    adminToken: admin.token,
    targetToken: target.token,
    staging: { ...base, ENVIRONMENT: 'staging', SUPER_ADMIN_IDS: ADMIN },
  };
}

function call(testEnv, path, { token, preview, method } = {}) {
  const req = apiRequest(path, { token, method });
  if (preview) req.headers.set('X-Preview-As', preview);
  return worker.fetch(req, testEnv, createExecutionContext());
}

describe('parsePreviewHeader', () => {
  it.each([
    ['member:123', { kind: 'member', targetDiscordId: '123' }],
    ['logged-out', { kind: 'logged-out' }],
    [
      'rank:admiral;team=2;events',
      { kind: 'rank', rank: 'admiral', roleIds: ['admirals', 'events_team'], teamSlot: 2 },
    ],
    [
      'rank:deputy_owner',
      { kind: 'rank', rank: 'deputy_owner', roleIds: ['owners'], teamSlot: null },
    ],
    ['rank:general', null],
    ['member:', null],
    ['', null],
    [null, null],
  ])('%s', (value, expected) => {
    expect(parsePreviewHeader(value)).toEqual(expected);
  });
});

describe('preview identity', () => {
  it('lets a super admin preview a member', async () => {
    const { staging, adminToken } = await setup();
    const body = await (
      await call(staging, '/auth/me', { token: adminToken, preview: `member:${TARGET}` })
    ).json();
    expect(body.user.id).toBe(TARGET);
    expect(body.is_super_admin).toBe(false);
    expect(body.preview).toEqual({ as: `member:${TARGET}`, real_discord_id: ADMIN });
  });

  it('ignores the header for non super admins', async () => {
    const { staging, targetToken } = await setup();
    const body = await (
      await call(staging, '/auth/me', { token: targetToken, preview: `member:${ADMIN}` })
    ).json();
    expect(body.user.id).toBe(TARGET);
    expect(body).not.toHaveProperty('preview');
  });

  it('ignores the header on production', async () => {
    const { staging, adminToken } = await setup();
    const body = await (
      await call({ ...staging, ENVIRONMENT: 'production' }, '/auth/me', {
        token: adminToken,
        preview: `member:${TARGET}`,
      })
    ).json();
    expect(body.user.id).toBe(ADMIN);
    expect(body).not.toHaveProperty('preview');
  });

  it('previews logged out', async () => {
    const { staging, adminToken } = await setup();
    const body = await (
      await call(staging, '/auth/me', { token: adminToken, preview: 'logged-out' })
    ).json();
    expect(body.authenticated).toBe(false);
    expect(body.preview.as).toBe('logged-out');
  });

  it('treats an unknown member as logged out, with banner data', async () => {
    const { staging, adminToken } = await setup();
    const body = await (
      await call(staging, '/auth/me', { token: adminToken, preview: 'member:999' })
    ).json();
    expect(body.authenticated).toBe(false);
    expect(body.preview).toBeDefined();
  });

  it('logout while previewing revokes the real session only', async () => {
    const { staging, adminToken } = await setup();
    await call(staging, '/auth/logout?return_url=https://ironforged.dev/', {
      token: adminToken,
      preview: `member:${TARGET}`,
    });
    const sessions = (
      await staging.AUTH_DB.prepare('SELECT discord_id FROM sessions').all()
    ).results.map((r) => r.discord_id);
    expect(sessions).not.toContain(ADMIN);
    expect(sessions).toContain(TARGET);
  });

  it('allows the header in CORS', async () => {
    const { staging } = await setup();
    const req = new Request('https://api.example.com/auth/me', {
      method: 'OPTIONS',
      headers: { Origin: 'https://ironforged.dev' },
    });
    const res = await worker.fetch(req, staging, createExecutionContext());
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('X-Preview-As');
  });
});
