/**
 * Unit tests for lib/publicApiHost.js: which hosts and paths the public plugin API serves instead
 * of the website gateway.
 */
import { describe, expect, it } from 'vitest';
import { isPublicApiPath, isPublicIronforgedApiHost } from './publicApiHost.js';

const env = { SITE_DOMAIN: 'ironforged.dev' };

describe('isPublicIronforgedApiHost', () => {
  it('matches the public Iron Forged API hosts', () => {
    expect(isPublicIronforgedApiHost(env, 'api.ironforged.dev')).toBe(true);
    expect(isPublicIronforgedApiHost(env, 'API.Ironforged.dev')).toBe(true);
    expect(isPublicIronforgedApiHost(env, 'dev-api.ironforged.dev')).toBe(true);
  });

  it('rejects the website gateway hosts', () => {
    expect(isPublicIronforgedApiHost(env, 'api.example.com')).toBe(false);
    expect(isPublicIronforgedApiHost(env, 'ironforged.dev')).toBe(false);
    expect(isPublicIronforgedApiHost(env, 'api.ironforged.gg')).toBe(false);
  });
});

describe('isPublicApiPath', () => {
  it('is only the plugin surface and the catalog root', () => {
    for (const p of ['/', '/plugins', '/plugins/seasonal']) expect(isPublicApiPath(p)).toBe(true);
  });

  it('leaves everything else to the gateway', () => {
    for (const p of [
      '/pluginsx',
      '/auth/callback',
      '/clan/members',
      '/admin/devops/health',
      '/health',
    ]) {
      expect(isPublicApiPath(p)).toBe(false);
    }
  });
});
