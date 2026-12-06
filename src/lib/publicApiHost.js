/**
 * Decides which requests index.js hands to the public plugin API: api./dev-api.<SITE_DOMAIN> hosts
 * and the / and /plugins paths. Auth, admin and clan routes stay on the gateway routing.
 */

import { domainOf } from './siteDomain.js';

/**
 * @param {object} env
 * @param {unknown} hostname
 * @returns {boolean}
 */
export function isPublicIronforgedApiHost(env, hostname) {
  const host = String(hostname || '')
    .toLowerCase()
    .split(':')[0]
    .trim();
  const d = domainOf(env, host);
  return !!d && (host === `api.${d}` || host === `dev-api.${d}`);
}

/**
 * Paths served by the public plugin/catalog handler on an API host. Everything else on the
 * same host (auth, clan, admin, /health) goes through the normal gateway routing.
 * @param {string} pathname
 * @returns {boolean}
 */
export function isPublicApiPath(pathname) {
  return pathname === '/' || pathname === '/plugins' || pathname.startsWith('/plugins/');
}
