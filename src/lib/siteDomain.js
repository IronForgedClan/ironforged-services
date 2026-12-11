/**
 * Every Iron Forged hostname derives from env.SITE_DOMAIN (plus comma-separated EXTRA_SITE_DOMAINS
 * during a cutover). Used by CORS, login return URLs, health probes and the public API host check;
 * with no domain set, no origin or return URL is trusted.
 */

const clean = (s) =>
  String(s || '')
    .trim()
    .toLowerCase();

/** @param {Record<string, any>} env @returns {string[]} */
export function siteDomains(env) {
  return [env?.SITE_DOMAIN, ...String(env?.EXTRA_SITE_DOMAINS || '').split(',')]
    .map(clean)
    .filter(Boolean);
}

const hostsOf = (d) => ({ site: d, api: `api.${d}`, devSite: `dev.${d}`, devApi: `dev-api.${d}` });

/** Hosts for the primary SITE_DOMAIN (empty strings when unset). */
export function siteHosts(env) {
  const d = clean(env?.SITE_DOMAIN);
  return d ? hostsOf(d) : { site: '', api: '', devSite: '', devApi: '' };
}

/** The configured domain that owns `hostname` (site, www., api, dev, dev-api), or null. */
export function domainOf(env, hostname) {
  const h = clean(hostname).split(':')[0];
  return (
    siteDomains(env).find(
      (d) => h === d || h === `www.${d}` || Object.values(hostsOf(d)).includes(h),
    ) || null
  );
}

export const isSiteHost = (env, hostname) => domainOf(env, hostname) !== null;

/** API origin for the domain of `hostname`; an API host answers as itself, unknown hosts get api.<SITE_DOMAIN>. */
export function apiOriginFor(env, hostname) {
  const h = clean(hostname).split(':')[0];
  const d = domainOf(env, h);
  if (d && (h === `api.${d}` || h === `dev-api.${d}`)) return `https://${h}`;
  const api = d ? `api.${d}` : siteHosts(env).api;
  return api ? `https://${api}` : '';
}

/** Staging's API clients page; prod lets it sign in and manage prod keys (the site's prod toggle). */
export const KEY_CONSOLE_PATH = '/staff/web-admin/api-clients';

/** Origin of the other site's key console, which only prod trusts; '' anywhere else. */
export function keyConsoleOrigin(env) {
  const d = clean(env?.OTHER_SITE_DOMAIN);
  return env?.ENVIRONMENT === 'production' && d ? `https://${d}` : '';
}

/** True for /admin/api-clients and its subpaths, the only routes the other site's console may call. */
export const isKeyRoute = (pathname) =>
  pathname === '/admin/api-clients' || String(pathname).startsWith('/admin/api-clients/');
