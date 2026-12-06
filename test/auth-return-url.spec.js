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
