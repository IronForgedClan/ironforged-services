/**
 * CORS for index.js: credentialed CORS for site origins (SITE_DOMAIN hosts, localhost dev) on the
 * gateway, and open CORS without credentials on the public plugin API.
 */

import { isKeyRoute, isSiteHost, keyConsoleOrigin, siteHosts } from '../lib/siteDomain.js';

// Localhost dev origins are the only literals; IF origins come from SITE_DOMAIN.
const DEV_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:4000',
  'http://localhost:8788',
];

/**
 * @param {string} origin - Request origin
 * @param {object} env
 * @param {string} [pathname] - Request path; the other site's key console is allowed on key routes only
 * @returns {boolean}
 */
export function isAllowedOrigin(origin, env, pathname = '') {
  if (!origin) return false;
  if (DEV_ORIGINS.includes(origin)) return true;
  if (origin === keyConsoleOrigin(env) && isKeyRoute(pathname)) return true;
  try {
    const u = new URL(origin);
    return u.protocol === 'https:' && u.origin === origin && isSiteHost(env, u.hostname);
  } catch {
    return false;
  }
}

/**
 * Credentialed CORS. A disallowed origin gets the site's own origin back, so the browser refuses it.
 * @param {Request} request - Incoming request
 * @param {object} env
 * @returns {object} CORS headers
 */
function getCorsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const site = siteHosts(env).site;
  const pathname = new URL(request.url).pathname;
  const allowedOrigin = isAllowedOrigin(origin, env, pathname)
    ? origin
    : site
      ? `https://${site}`
      : null;

  return {
    ...(allowedOrigin ? { 'Access-Control-Allow-Origin': allowedOrigin } : {}),
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Service-Key, X-Preview-As',
    'Access-Control-Allow-Credentials': 'true',
  };
}

/**
 * @param {Request} request - Incoming request
 * @param {object} env
 * @returns {Response}
 */
export function handlePreflight(request, env) {
  return new Response(null, {
    status: 204,
    headers: getCorsHeaders(request, env),
  });
}

/**
 * @param {Response} response
 * @param {Request} request
 * @param {object} env
 * @returns {Response}
 */
export function withCors(response, request, env) {
  const corsHeaders = getCorsHeaders(request, env);
  const newHeaders = new Headers(response.headers);

  Object.entries(corsHeaders).forEach(([key, value]) => {
    newHeaders.set(key, value);
  });

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

const PUBLIC_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Event-Passphrase, X-Preview-As',
};

/**
 * CORS for the public Iron Forged API host (no cookies / credentials).
 * @returns {object}
 */
function getPublicCorsHeaders() {
  return { ...PUBLIC_CORS_HEADERS };
}

/**
 * @returns {Response}
 */
export function handlePublicPreflight() {
  return new Response(null, {
    status: 204,
    headers: getPublicCorsHeaders(),
  });
}

/**
 * @param {Response} response
 * @returns {Response}
 */
export function withPublicCors(response) {
  const newHeaders = new Headers(response.headers);
  Object.entries(getPublicCorsHeaders()).forEach(([key, value]) => {
    newHeaders.set(key, value);
  });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}
