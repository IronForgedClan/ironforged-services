/**
 * Tests for the staging outbound guard: staging never writes to live Discord, Sheets or sesh.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { installStagingOutboundGuard, isBlockedStagingWrite } from '../src/lib/stagingOutbound.js';

const staging = { ENVIRONMENT: 'staging', SESH_WORKER_URL: 'https://sesh.ironforged.gg' };
const blocked = (url, method, env = staging) => isBlockedStagingWrite(env, url, method);

describe('isBlockedStagingWrite', () => {
  it('blocks webhook posts on staging', () => {
    expect(blocked('https://discord.com/api/webhooks/1/x', 'POST')).toBe(true);
    expect(blocked('https://discordapp.com/api/webhooks/1/x', 'POST')).toBe(true);
  });

  it('blocks Sheets and Apps Script writes on staging', () => {
    expect(blocked('https://sheets.googleapis.com/v4/spreadsheets/a/values/S!A1', 'PUT')).toBe(
      true,
    );
    expect(blocked('https://script.google.com/macros/s/x/exec', 'POST')).toBe(true);
  });

  it('blocks sesh worker writes on staging', () => {
    expect(blocked('https://sesh.ironforged.gg/sync', 'POST')).toBe(true);
  });

  it('allows reads', () => {
    for (const url of [
      'https://discord.com/api/webhooks/1/x',
      'https://sheets.googleapis.com/v4/spreadsheets/a/values/S!A1',
      'https://script.google.com/macros/s/x/exec',
      'https://sesh.ironforged.gg/sync',
    ]) {
      expect(blocked(url, 'GET')).toBe(false);
    }
  });

  it('lets Discord OAuth through', () => {
    expect(blocked('https://discord.com/api/oauth2/token', 'POST')).toBe(false);
    expect(blocked('https://discord.com/api/users/@me', 'GET')).toBe(false);
  });

  it('does nothing outside staging', () => {
    expect(
      blocked('https://discord.com/api/webhooks/1/x', 'POST', { ENVIRONMENT: 'production' }),
    ).toBe(false);
  });
});

describe('installStagingOutboundGuard', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('returns 204 skipped', async () => {
    installStagingOutboundGuard({ ENVIRONMENT: 'staging' });
    const res = await fetch('https://discord.com/api/webhooks/1/x', { method: 'POST' });
    expect(res.status).toBe(204);
    expect(res.headers.get('X-Staging-Skipped')).toBe('1');
  });

  it('reads the method from a Request and installs only once', async () => {
    installStagingOutboundGuard({ ENVIRONMENT: 'staging' });
    const wrapped = globalThis.fetch;
    installStagingOutboundGuard({ ENVIRONMENT: 'staging' });
    expect(globalThis.fetch).toBe(wrapped);
    const res = await fetch(
      new Request('https://script.google.com/macros/s/x/exec', { method: 'POST' }),
    );
    expect(res.status).toBe(204);
  });
});
