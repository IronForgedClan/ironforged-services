/**
 * Tests for the staging outbound guard: staging never writes to live Discord, Sheets or sesh.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isBlockedStagingWrite } from '../src/lib/stagingOutbound.js';

const staging = { ENVIRONMENT: 'staging', SESH_WORKER_URL: 'https://sesh.ironforged.gg' };
const blocked = (url, method, env = staging) => isBlockedStagingWrite(env, url, method);

describe('isBlockedStagingWrite', () => {
  it('blocks webhook posts on staging', () => {
    expect(blocked('https://discord.com/api/webhooks/1/x', 'POST')).toBe(true);
    expect(blocked('https://discordapp.com/api/webhooks/1/x', 'POST')).toBe(true);
    expect(blocked('https://discord.com/api/v10/webhooks/1/x', 'POST')).toBe(true);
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

  // Fresh module per test: the installed flag is module-level.
  const load = async () => {
    vi.resetModules();
    return (await import('../src/lib/stagingOutbound.js')).installStagingOutboundGuard;
  };

  it('returns 204 skipped', async () => {
    (await load())({ ENVIRONMENT: 'staging' });
    const res = await fetch('https://discord.com/api/webhooks/1/x', { method: 'POST' });
    expect(res.status).toBe(204);
    expect(res.headers.get('X-Staging-Skipped')).toBe('1');
  });

  it('reads the method from a Request', async () => {
    (await load())({ ENVIRONMENT: 'staging' });
    const res = await fetch(
      new Request('https://script.google.com/macros/s/x/exec', { method: 'POST' }),
    );
    expect(res.status).toBe(204);
  });

  it('is not stacked when another wrapper replaces fetch between installs', async () => {
    const install = await load();
    install({ ENVIRONMENT: 'staging' });
    const guard = globalThis.fetch;
    const guardSpy = vi.fn((...args) => guard(...args));
    globalThis.fetch = (...args) => guardSpy(...args);
    const other = globalThis.fetch;
    install({ ENVIRONMENT: 'staging' });
    expect(globalThis.fetch).toBe(other);
    await fetch('https://discord.com/api/webhooks/1/x', { method: 'POST' });
    expect(guardSpy).toHaveBeenCalledTimes(1);
  });
});
