/**
 * Tests for everything derived from SITE_DOMAIN: site hosts, the API origin, CORS, login return
 * URLs and the Discord callback.
 */
import { describe, expect, it } from 'vitest';
import { siteDomains, siteHosts, isSiteHost, apiOriginFor } from '../src/lib/siteDomain.js';
import { isAllowedOrigin } from '../src/utils/cors.js';
import {
  sanitizeReturnUrl,
  resolveDiscordRedirectUri,
  resolveAuthDelivery,
} from '../src/routes/auth/session.js';
import { isPublicIronforgedApiHost } from '../src/lib/publicApiHost.js';

const both = { SITE_DOMAIN: 'ironforged.gg', EXTRA_SITE_DOMAINS: 'ironforged.dev' };

describe('siteDomain', () => {
  it('derives hosts from SITE_DOMAIN', () => {
    expect(siteHosts({ SITE_DOMAIN: 'ironforged.dev' })).toEqual({
      site: 'ironforged.dev',
      api: 'api.ironforged.dev',
      devSite: 'dev.ironforged.dev',
      devApi: 'dev-api.ironforged.dev',
    });
  });

  it('lists SITE_DOMAIN then trimmed extras', () => {
    expect(
      siteDomains({ SITE_DOMAIN: 'ironforged.gg', EXTRA_SITE_DOMAINS: ' ironforged.dev, ' }),
    ).toEqual(['ironforged.gg', 'ironforged.dev']);
  });

  it('allows nothing without a domain', () => {
    expect(isSiteHost({ SITE_DOMAIN: '' }, 'ironforged.gg')).toBe(false);
    expect(isSiteHost({}, 'ironforged.gg')).toBe(false);
    expect(isAllowedOrigin('https://ironforged.gg', {})).toBe(false);
    expect(isPublicIronforgedApiHost({}, 'api.ironforged.gg')).toBe(false);
    expect(sanitizeReturnUrl('https://ironforged.gg/', {})).toBeNull();
  });

  it('matches site, www, api, dev hosts only', () => {
    expect(isSiteHost(both, 'www.ironforged.dev')).toBe(true);
    expect(isSiteHost(both, 'dev-api.ironforged.gg')).toBe(true);
    expect(isSiteHost(both, 'evil-ironforged.dev')).toBe(false);
    expect(isSiteHost(both, 'x.ironforged.dev')).toBe(false);
  });

  it('picks the API origin for the hostname domain', () => {
    expect(apiOriginFor(both, 'dev-api.ironforged.dev')).toBe('https://dev-api.ironforged.dev');
    expect(apiOriginFor(both, 'dev.ironforged.dev')).toBe('https://api.ironforged.dev');
    expect(apiOriginFor(both, 'other.example')).toBe('https://api.ironforged.gg');
  });

  it('isAllowedOrigin accepts site origins and localhost only', () => {
    expect(isAllowedOrigin('https://dev.ironforged.dev', both)).toBe(true);
    expect(isAllowedOrigin('https://evil-ironforged.dev', both)).toBe(false);
    expect(isAllowedOrigin('https://other.example', both)).toBe(false);
    expect(isAllowedOrigin('https://abc.pages.dev', both)).toBe(false);
    expect(isAllowedOrigin('http://localhost:5173', {})).toBe(true);
  });

  it('sanitizeReturnUrl keeps https site URLs and localhost', () => {
    expect(sanitizeReturnUrl('https://ironforged.dev/staff', both)).toBe(
      'https://ironforged.dev/staff',
    );
    expect(sanitizeReturnUrl('https://other.example/', both)).toBeNull();
    expect(sanitizeReturnUrl('http://ironforged.dev/', both)).toBeNull();
    expect(sanitizeReturnUrl('http://localhost:5173/', both)).toBe('http://localhost:5173/');
  });

  it('resolves the Discord redirect_uri from the request host', () => {
    const env = { SITE_DOMAIN: 'ironforged.dev' };
    expect(
      resolveDiscordRedirectUri(env, new URL('https://dev-api.ironforged.dev/auth/login')),
    ).toBe('https://dev-api.ironforged.dev/auth/callback');
    expect(resolveDiscordRedirectUri(env, new URL('https://workers.example/auth/login'))).toBe(
      'https://api.ironforged.dev/auth/callback',
    );
  });
});

describe('resolveAuthDelivery', () => {
  it('uses a cookie only when the callback host is under the return URL domain', () => {
    expect(resolveAuthDelivery(both, 'https://ironforged.gg/x', 'api.ironforged.dev')).toEqual({
      mode: 'query',
    });
    expect(resolveAuthDelivery(both, 'https://ironforged.dev/staff', 'api.ironforged.dev')).toEqual(
      {
        mode: 'cookie',
        domain: '.ironforged.dev',
      },
    );
    expect(
      resolveAuthDelivery(both, 'https://dev.ironforged.dev/', 'dev-api.ironforged.dev'),
    ).toEqual({
      mode: 'cookie',
      domain: '.ironforged.dev',
    });
    expect(resolveAuthDelivery(both, 'http://localhost:5173/', 'api.ironforged.dev')).toEqual({
      mode: 'query',
    });
  });
});

describe("CORS for staging's API clients page on prod", () => {
  const prod = {
    SITE_DOMAIN: 'ironforged.gg',
    OTHER_SITE_DOMAIN: 'ironforged.dev',
    ENVIRONMENT: 'production',
  };
  const staging = {
    SITE_DOMAIN: 'ironforged.dev',
    OTHER_SITE_DOMAIN: 'ironforged.gg',
    ENVIRONMENT: 'staging',
  };

  it('allows the other site only on the key routes, and only on prod', () => {
    expect(isAllowedOrigin('https://ironforged.dev', prod, '/admin/api-clients')).toBe(true);
    expect(isAllowedOrigin('https://ironforged.dev', prod, '/admin/api-clients/holders')).toBe(
      true,
    );
    expect(isAllowedOrigin('https://ironforged.dev', prod, '/auth/me')).toBe(false);
    expect(isAllowedOrigin('https://ironforged.dev', prod, '/admin/api-clientsX')).toBe(false);
    expect(isAllowedOrigin('https://ironforged.gg', staging, '/admin/api-clients')).toBe(false);
  });
});
