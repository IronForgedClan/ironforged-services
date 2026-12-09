/**
 * Gate and router for the read-only /v1 bot API. Order: method, public openapi.json, API key,
 * per-key rate limit, route lookup, scope. Area modules (events, attendance, ...) call
 * registerV1Route at import time; /v1/openapi.json is served from src/generated/openapi.json,
 * which contract.test.js keeps in step with V1_ROUTES.
 */

import { authenticateApiKey } from '../../lib/apiClients.js';
import { V1Error, setRequestClient, v1Error } from '../../lib/v1.js';
import { checkRateLimit, isOverRateLimit } from '../../utils/auth.js';
import spec from '../../generated/openapi.json';

const OPENAPI_BODY = JSON.stringify(spec);

/** @type {{ path: RegExp, scope: string, handler: (c: object) => Promise<Response> }[]} */
export const V1_ROUTES = [];

/**
 * Patterns must be disjoint: the first match decides the required scope.
 *
 * @param {{ path: RegExp, scope: string, handler: (c: { request: Request, env: object, url: URL, client: object, match: RegExpExecArray, ctx: ExecutionContext }) => Promise<Response> }} route
 */
export function registerV1Route(route) {
  V1_ROUTES.push(route);
}

/** @param {string} message @returns {Response} 429 envelope with seconds until the next minute. */
function rateLimited(message) {
  const retryAfter = 60 - (Math.floor(Date.now() / 1000) % 60);
  return v1Error('rate_limited', message, 429, { 'Retry-After': String(retryAfter) });
}

/**
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @param {ExecutionContext} ctx
 * @returns {Promise<Response|null>} Null when the path is not under /v1.
 */
export async function handleV1Routes(request, env, url, ctx) {
  if (url.pathname !== '/v1' && !url.pathname.startsWith('/v1/')) return null;

  if (request.method !== 'GET') {
    return v1Error('method_not_allowed', 'The API is read-only: use GET', 405, { Allow: 'GET' });
  }

  // Public, no key, unthrottled: static, so a CDN or browser can cache it.
  if (url.pathname === '/v1/openapi.json') {
    return new Response(OPENAPI_BODY, {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
    });
  }

  try {
    // index.js skips its per-IP limiter for /v1, so failed auth is throttled here instead. The
    // check comes first so a bogus-key flood costs no hash or D1 lookup once the IP is over.
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (isOverRateLimit(`v1-ip:${ip}`, 120)) {
      return rateLimited('Too many failed authentication attempts');
    }
    const auth = await authenticateApiKey(env.AUTH_DB, request.headers.get('Authorization'));
    if (auth.error) {
      if (!(await checkRateLimit(`v1-ip:${ip}`, 120, env, ctx))) {
        return rateLimited('Too many failed authentication attempts');
      }
      return v1Error('unauthorized', 'Missing, invalid or revoked API key', 401);
    }
    const { client } = auth;
    setRequestClient(request, client.name);

    if (!(await checkRateLimit(`v1:${client.id}`, 120, env, ctx))) {
      return rateLimited('Rate limit of 120 requests per minute exceeded');
    }

    for (const route of V1_ROUTES) {
      const match = route.path.exec(url.pathname);
      if (!match) continue;
      if (!client.scopes.includes(route.scope)) {
        return v1Error('forbidden_scope', `This key lacks the ${route.scope} scope`, 403);
      }
      return await route.handler({ request, env, url, client, match, ctx });
    }
    return v1Error('not_found', 'Not found', 404);
  } catch (err) {
    // Auth, rate-limit and handler failures all stay inside the envelope; no error text leaks.
    if (err instanceof V1Error) return v1Error(err.code, err.message, err.status);
    console.error('v1 error:', err);
    return v1Error('upstream_unavailable', 'The request could not be completed', 502);
  }
}
