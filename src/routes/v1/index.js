/**
 * Gate and router for the read-only /v1 bot API. Order: method, public openapi.json, API key,
 * per-key rate limit, route lookup, scope. Area modules (events, attendance, ...) call
 * registerV1Route at import time; /v1/openapi.json is generated from V1_ROUTES.
 */

import { authenticateApiKey } from '../../lib/apiClients.js';
import { V1Error, setRequestClient, v1Error } from '../../lib/v1.js';
import { checkRateLimit } from '../../utils/auth.js';

/** @type {{ path: RegExp, scope: string, handler: (c: object) => Promise<Response> }[]} */
export const V1_ROUTES = [];

/**
 * @param {{ path: RegExp, scope: string, handler: (c: { request: Request, env: object, url: URL, client: object, match: RegExpExecArray, ctx: ExecutionContext }) => Promise<Response> }} route
 */
export function registerV1Route(route) {
  V1_ROUTES.push(route);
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

  // Public, no key. Task 7 serves the generated document here.
  if (url.pathname === '/v1/openapi.json') {
    return v1Error('not_found', 'Not found', 404);
  }

  const auth = await authenticateApiKey(env.AUTH_DB, request.headers.get('Authorization'));
  if (auth.error) return v1Error('unauthorized', 'Missing, invalid or revoked API key', 401);
  const { client } = auth;
  setRequestClient(request, client.name);

  if (!(await checkRateLimit(`v1:${client.id}`, 120, env, ctx))) {
    const retryAfter = String(60 - new Date().getUTCSeconds());
    return v1Error('rate_limited', 'Rate limit of 120 requests per minute exceeded', 429, {
      'Retry-After': retryAfter,
    });
  }

  for (const route of V1_ROUTES) {
    const match = route.path.exec(url.pathname);
    if (!match) continue;
    if (!client.scopes.includes(route.scope)) {
      return v1Error('forbidden_scope', `This key lacks the ${route.scope} scope`, 403);
    }
    try {
      return await route.handler({ request, env, url, client, match, ctx });
    } catch (err) {
      if (err instanceof V1Error) return v1Error(err.code, err.message, err.status);
      throw err;
    }
  }
  return v1Error('not_found', 'Not found', 404);
}
