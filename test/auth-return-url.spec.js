/**
 * Tests for sanitizeReturnUrl: login return URLs stay on our own site hosts.
 */
import { describe, expect, it } from 'vitest';
import { sanitizeReturnUrl as sanitize } from '../src/routes/auth/session.js';

const env = { SITE_DOMAIN: 'ironforged.dev' };
const sanitizeReturnUrl = (url) => sanitize(url, env);

describe('sanitizeReturnUrl', () => {
  const rejected = (url) => sanitizeReturnUrl(url) === null;

  it('keeps our own site hosts and localhost', () => {
    for (const url of [
      'https://ironforged.dev/profile',
      'https://dev.ironforged.dev/staff',
      'https://dev-api.ironforged.dev/',
      'http://localhost:5173/',
    ]) {
      expect(sanitizeReturnUrl(url)).toBe(new URL(url).toString());
    }
  });

  it('drops other hosts, pages.dev and plain http off localhost', () => {
    expect(rejected('https://evil.pages.dev/')).toBe(true);
    expect(rejected('https://ironforged-pages.pages.dev/')).toBe(true);
    expect(rejected('https://ironforged.dev.evil.com/')).toBe(true);
    expect(rejected('http://ironforged.dev/')).toBe(true);
  });
});

describe("sanitizeReturnUrl: staging's API clients page signing in to prod", () => {
  const prod = {
    SITE_DOMAIN: 'ironforged.gg',
    OTHER_SITE_DOMAIN: 'ironforged.dev',
    ENVIRONMENT: 'production',
  };

  it('lets prod return to the other site only on its API clients page', () => {
    const url = 'https://ironforged.dev/staff/web-admin/api-clients?prod_keys=1';
    expect(sanitize(url, prod)).toBe(url);
    expect(sanitize('https://ironforged.dev/profile', prod)).toBeNull();
    expect(sanitize('https://ironforged.dev/staff/web-admin/api-clients/x', prod)).toBeNull();
  });

  it('never lets staging return to the prod site', () => {
    const staging = {
      SITE_DOMAIN: 'ironforged.dev',
      OTHER_SITE_DOMAIN: 'ironforged.gg',
      ENVIRONMENT: 'staging',
    };
    expect(sanitize('https://ironforged.gg/staff/web-admin/api-clients', staging)).toBeNull();
  });
});
