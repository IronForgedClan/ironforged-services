/**
 * Discord login, the caller's session and page access checks; the site calls these.
 * - GET /auth/providers, /auth/login, /auth/callback, /auth/logout: public (logout ends the session if any)
 * - GET /auth/me: public (reports `authenticated: false` without a session)
 * - POST /auth/audit: signed in
 * - POST /auth/resources/check, GET /auth/resources/:id: public (results depend on the caller's permissions)
 */

import { json, error } from '../../utils/response.js';
import {
  createJWT,
  hashString,
  generateUUID,
  base64urlEncode,
  base64urlDecode,
} from '../../utils/jwt.js';
import { siteHosts, isSiteHost, domainOf, apiOriginFor } from '../../lib/siteDomain.js';
import { initAuthTables, seedIronforgedRbacDefaults } from '../../db/init.js';
import {
  getAuthUser,
  getUserPermissions,
  getUserRoles,
  isSuperAdmin,
  logActivity,
  checkRateLimit,
  createCookie,
  JWT_EXPIRY,
} from '../../utils/auth.js';

/** Base URL for Discord's REST API (v10); used for OAuth2 authorize/token exchange and user lookups. */
const DISCORD_API = 'https://discord.com/api/v10';

/**
 * Validates OAuth return URLs to prevent token leaks via open redirects.
 * Only our own site hosts (https) and localhost dev are accepted.
 *
 * @param {string | null} rawUrl
 * @param {object} env
 * @returns {string | null} The URL, or null when missing/rejected.
 */
export function sanitizeReturnUrl(rawUrl, env) {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const hostname = String(parsed.hostname || '').toLowerCase();
    const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';
    // Plain http only for local dev, so the query-delivered token never crosses the network in clear.
    const isAllowedProtocol =
      parsed.protocol === 'https:' || (isLocal && parsed.protocol === 'http:');
    return isAllowedProtocol && (isLocal || isSiteHost(env, hostname)) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/** Sanitized return URL, else the site root; null only when SITE_DOMAIN is unset. */
function returnUrlOrDefault(rawUrl, env) {
  const site = siteHosts(env).site;
  return sanitizeReturnUrl(rawUrl, env) || (site ? `https://${site}` : null);
}

/**
 * Discord OAuth redirect_uri: the request's own API host when it is ours, else api.<SITE_DOMAIN>.
 * The Discord app must register each callback URL used here.
 *
 * @param {object} env
 * @param {URL} requestUrl
 * @returns {string}
 */
export function resolveDiscordRedirectUri(env, requestUrl) {
  return `${apiOriginFor(env, requestUrl.hostname)}/auth/callback`;
}

/**
 * How to deliver the session JWT after OAuth. Cookie domains must be parent domains of the
 * API host that Set-Cookie runs on, so cookie mode needs the return URL and the callback host
 * on the same site domain; anything else (other domain, localhost) uses ?auth_token=.
 *
 * @param {object} env
 * @param {string} returnUrl
 * @param {string} callbackHost - hostname the callback (and its Set-Cookie) runs on
 * @returns {{ mode: 'cookie', domain: string } | { mode: 'query' }}
 */
export function resolveAuthDelivery(env, returnUrl, callbackHost) {
  try {
    const domain = domainOf(env, new URL(returnUrl).hostname);
    if (domain && domain === domainOf(env, callbackHost))
      return { mode: 'cookie', domain: `.${domain}` };
  } catch {
    // Fall through to query delivery.
  }
  return { mode: 'query' };
}

/** Login, session and resource-access routes. Returns null when no route here matches. */
export async function handleSessionRoutes(request, env, url) {
  const { method } = request;

  // =========================================================================
  // PUBLIC AUTH ENDPOINTS
  // =========================================================================

  // GET /auth/providers — OAuth readiness (no redirect / no login session).
  // Used by the staff health probes; browser fetch cannot safely inspect 302
  // Location headers on cross-origin login kickoffs (opaque-redirect).
  if (method === 'GET' && url.pathname === '/auth/providers') {
    const discord = !!(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET && siteHosts(env).site);
    return json({
      discord: {
        configured: discord,
        authorize_host: 'discord.com',
      },
      ready: discord,
      timestamp: new Date().toISOString(),
    });
  }

  // GET /auth/login - Initiate OAuth flow
  if (method === 'GET' && url.pathname === '/auth/login') {
    const returnUrl = returnUrlOrDefault(url.searchParams.get('return_url'), env);
    if (!returnUrl) return error('SITE_DOMAIN is not configured', 503);
    const discordRedirectUri = resolveDiscordRedirectUri(env, url);
    const state = base64urlEncode(
      JSON.stringify({ returnUrl, ts: Date.now(), redirectUri: discordRedirectUri }),
    );

    const discordAuthUrl = new URL(`${DISCORD_API}/oauth2/authorize`);
    discordAuthUrl.searchParams.set('client_id', env.DISCORD_CLIENT_ID);
    discordAuthUrl.searchParams.set('redirect_uri', discordRedirectUri);
    discordAuthUrl.searchParams.set('response_type', 'code');
    discordAuthUrl.searchParams.set('scope', 'identify');
    discordAuthUrl.searchParams.set('state', state);

    return Response.redirect(discordAuthUrl.toString(), 302);
  }

  // GET /auth/callback - OAuth callback
  if (method === 'GET' && url.pathname === '/auth/callback') {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');

    if (!code) return error('Missing authorization code', 400);

    let returnUrl = returnUrlOrDefault(null, env);
    if (!returnUrl) return error('SITE_DOMAIN is not configured', 503);
    let discordRedirectUri = resolveDiscordRedirectUri(env, url);
    try {
      const stateData = JSON.parse(base64urlDecode(state));
      returnUrl = returnUrlOrDefault(stateData.returnUrl, env) || returnUrl;
      if (stateData.redirectUri) {
        discordRedirectUri = String(stateData.redirectUri);
      }
    } catch {}

    try {
      // Fresh development D1 has no schema yet — CREATE IF NOT EXISTS is cheap/idempotent.
      await initAuthTables(env.AUTH_DB);
      await seedIronforgedRbacDefaults(env.AUTH_DB);

      // Exchange code for token
      const tokenResponse = await fetch(`${DISCORD_API}/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: env.DISCORD_CLIENT_ID,
          client_secret: env.DISCORD_CLIENT_SECRET,
          grant_type: 'authorization_code',
          code,
          redirect_uri: discordRedirectUri,
        }),
      });

      if (!tokenResponse.ok) {
        const errorData = await tokenResponse.text();
        console.error('Discord token error:', tokenResponse.status, errorData);
        throw new Error(
          `Failed to exchange code for token: ${tokenResponse.status} - ${errorData}`,
        );
      }

      const tokenData = await tokenResponse.json();

      // Get user info
      const userResponse = await fetch(`${DISCORD_API}/users/@me`, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });

      if (!userResponse.ok) {
        throw new Error('Failed to get user info');
      }

      const discordUser = await userResponse.json();

      // Upsert user in database
      await env.AUTH_DB.prepare(
        `
        INSERT INTO users (discord_id, username, global_name, avatar, first_login_at, last_login_at, login_count, created_at)
        VALUES (?, ?, ?, ?, datetime('now'), datetime('now'), 1, datetime('now'))
        ON CONFLICT(discord_id) DO UPDATE SET
          username = excluded.username,
          global_name = excluded.global_name,
          avatar = excluded.avatar,
          last_login_at = datetime('now'),
          login_count = login_count + 1,
          updated_at = datetime('now')
      `,
      )
        .bind(discordUser.id, discordUser.username, discordUser.global_name, discordUser.avatar)
        .run();

      // Check if banned
      const user = await env.AUTH_DB.prepare(
        'SELECT is_banned, ban_reason FROM users WHERE discord_id = ?',
      )
        .bind(discordUser.id)
        .first();

      if (user?.is_banned) {
        const banUrl = new URL(returnUrl);
        banUrl.searchParams.set('error', 'banned');
        banUrl.searchParams.set('reason', user.ban_reason || 'No reason provided');
        return Response.redirect(banUrl.toString(), 302);
      }

      // Assign default access role from Iron Forged roster when the user has none yet.
      // Prospects get `prospect` (not `member`); unknown/non-roster users get nothing —
      // IF membership sync is the source of truth for access roles.
      const existingRoles = await env.AUTH_DB.prepare(
        'SELECT 1 FROM rbac_user_roles WHERE discord_id = ? LIMIT 1',
      )
        .bind(discordUser.id)
        .first();

      if (!existingRoles && env.EVENT_TRACK_DB) {
        try {
          const ifMember = await env.EVENT_TRACK_DB.prepare(
            'SELECT is_prospect FROM ironforged_members WHERE discord_id = ? LIMIT 1',
          )
            .bind(String(discordUser.id))
            .first();
          if (ifMember) {
            const defaultRole = ifMember.is_prospect ? 'prospect' : 'member';
            await env.AUTH_DB.prepare(
              'INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by) VALUES (?, ?, ?)',
            )
              .bind(discordUser.id, defaultRole, 'ironforged-login')
              .run();
          }
        } catch {
          /* mirror table may not exist yet on a fresh env */
        }
      }

      // Create session
      const sessionId = generateUUID();
      const expiresAt = new Date(Date.now() + JWT_EXPIRY).toISOString();

      await env.AUTH_DB.prepare(
        `
        INSERT INTO sessions (id, discord_id, token_hash, user_agent, ip_address, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `,
      )
        .bind(
          sessionId,
          discordUser.id,
          await hashString(sessionId),
          request.headers.get('User-Agent')?.substring(0, 255),
          request.headers.get('CF-Connecting-IP'),
          expiresAt,
        )
        .run();

      // Create JWT
      const jwt = await createJWT(
        {
          sub: discordUser.id,
          sid: sessionId,
          exp: Date.now() + JWT_EXPIRY,
        },
        env.JWT_SECRET,
      );

      // Log activity
      await logActivity(
        discordUser.id,
        discordUser.username,
        'login',
        { source: 'oauth' },
        request,
        env,
      );

      const delivery = resolveAuthDelivery(env, returnUrl, url.hostname);
      if (delivery.mode === 'cookie') {
        const cookie = createCookie('auth_token', jwt, {
          maxAge: JWT_EXPIRY / 1000,
          path: '/',
          domain: delivery.domain,
          secure: true,
          httpOnly: true,
          sameSite: 'Lax',
        });

        return new Response(null, {
          status: 302,
          headers: {
            Location: returnUrl,
            'Set-Cookie': cookie,
          },
        });
      }

      const returnUrlObj = new URL(returnUrl);
      returnUrlObj.searchParams.set('auth_token', jwt);
      return Response.redirect(returnUrlObj.toString(), 302);
    } catch (err) {
      console.error('OAuth error:', err.message, err.stack);
      const errorUrl = new URL(returnUrl);
      errorUrl.searchParams.set('error', 'auth_failed');
      errorUrl.searchParams.set('details', encodeURIComponent(err.message));
      return Response.redirect(errorUrl.toString(), 302);
    }
  }

  // GET /auth/me - Get current user
  if (method === 'GET' && url.pathname === '/auth/me') {
    const user = await getAuthUser(request, env);

    if (!user) {
      return json({ authenticated: false });
    }

    const permissions = await getUserPermissions(user.discord_id, env);
    const roles = await getUserRoles(user.discord_id, env);
    return json({
      authenticated: true,
      user: {
        id: user.discord_id,
        username: user.username,
        global_name: user.global_name,
        avatar: user.avatar,
        rsn: user.rsn || null,
        login: user.username,
      },
      roles,
      permissions,
      is_super_admin: isSuperAdmin(user.discord_id, env),
    });
  }

  // POST /auth/audit — client beacon for staff tools that have no server write
  // (mention maker, infographic maker). Allowlisted actions only; rate-limited per user.
  if (method === 'POST' && url.pathname === '/auth/audit') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const { CLIENT_AUDIT_ACTIONS, auditUser } = await import('../../lib/audit.js');
    const allowed = await checkRateLimit(`audit:${user.discord_id}`, 30, env);
    if (!allowed) return error('Rate limit exceeded', 429);

    let body = {};
    try {
      body = await request.json();
    } catch {
      return error('Invalid JSON body', 400);
    }
    const action = typeof body?.action === 'string' ? body.action.trim() : '';
    if (!CLIENT_AUDIT_ACTIONS.has(action)) {
      return error('Unknown or disallowed audit action', 400);
    }
    const details =
      body?.details && typeof body.details === 'object' && !Array.isArray(body.details)
        ? body.details
        : null;
    await auditUser(env, user, action, details, request);
    return json({ success: true });
  }

  // GET /auth/logout - Clear session
  if (method === 'GET' && url.pathname === '/auth/logout') {
    const returnUrl = returnUrlOrDefault(url.searchParams.get('return_url'), env);
    if (!returnUrl) return error('SITE_DOMAIN is not configured', 503);

    const user = await getAuthUser(request, env);
    if (user) {
      // Delete session from DB
      const token =
        request.headers.get('Authorization')?.slice(7) ||
        request.headers.get('Cookie')?.match(/auth_token=([^;]+)/)?.[1];
      if (token) {
        const payload = await import('../../utils/jwt.js').then((m) =>
          m.verifyJWT(token, env.JWT_SECRET),
        );
        if (payload?.sid) {
          await env.AUTH_DB.prepare('DELETE FROM sessions WHERE id = ?').bind(payload.sid).run();
        }
      }
      await logActivity(user.discord_id, user.username, 'logout', {}, request, env);
    }

    const cookieDomain = domainOf(env, url.hostname);

    const clearCookie = createCookie('auth_token', '', {
      maxAge: 0,
      path: '/',
      domain: cookieDomain ? `.${cookieDomain}` : undefined,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    });

    return new Response(null, {
      status: 302,
      headers: {
        Location: returnUrl,
        'Set-Cookie': clearCookie,
      },
    });
  }

  // =========================================================================
  // RESOURCE ACCESS CHECK
  // =========================================================================

  // POST /auth/resources/check - Check access to multiple resources
  if (method === 'POST' && url.pathname === '/auth/resources/check') {
    const user = await getAuthUser(request, env);
    const body = await request.json();
    const { resources: resourceIds } = body;

    if (!Array.isArray(resourceIds)) {
      return error('resources array required');
    }

    const userPerms = user ? await getUserPermissions(user.discord_id, env) : [];
    const userIsSuperAdmin = user ? isSuperAdmin(user.discord_id, env) : false;

    const results = {};
    const uniqueIds = [...new Set(resourceIds.map((id) => String(id)))];

    if (uniqueIds.length === 0) {
      return json({ results });
    }

    // Batch-load every resource and its required permissions in two sets of queries rather
    // than 2 sequential D1 round-trips per resource. This endpoint is called with many
    // resource ids on page load, so the old per-resource N+1 dominated its latency.
    // Chunked because D1 caps bound parameters per query — chunks run in parallel.
    const PARAM_CHUNK = 90;
    const chunks = [];
    for (let i = 0; i < uniqueIds.length; i += PARAM_CHUNK) {
      chunks.push(uniqueIds.slice(i, i + PARAM_CHUNK));
    }

    const [resourceResults, permResults] = await Promise.all([
      Promise.all(
        chunks.map((chunk) =>
          env.AUTH_DB.prepare(
            `SELECT id, is_public, is_active, require_all FROM rbac_resources WHERE id IN (${chunk
              .map(() => '?')
              .join(',')})`,
          )
            .bind(...chunk)
            .all(),
        ),
      ),
      Promise.all(
        chunks.map((chunk) =>
          env.AUTH_DB.prepare(
            `SELECT resource_id, permission_id FROM rbac_resource_permissions WHERE resource_id IN (${chunk
              .map(() => '?')
              .join(',')})`,
          )
            .bind(...chunk)
            .all(),
        ),
      ),
    ]);

    const resourceById = new Map();
    for (const res of resourceResults) {
      for (const row of res.results || []) {
        resourceById.set(String(row.id), row);
      }
    }
    const permsByResource = new Map();
    for (const res of permResults) {
      for (const row of res.results || []) {
        const key = String(row.resource_id);
        if (!permsByResource.has(key)) permsByResource.set(key, []);
        permsByResource.get(key).push(row.permission_id);
      }
    }

    for (const resourceId of resourceIds) {
      const resource = resourceById.get(String(resourceId));

      if (!resource || !resource.is_active) {
        results[resourceId] = { hasAccess: false, reason: 'not_found' };
        continue;
      }

      if (resource.is_public) {
        results[resourceId] = { hasAccess: true, reason: 'public' };
        continue;
      }

      if (!user) {
        results[resourceId] = { hasAccess: false, reason: 'not_authenticated' };
        continue;
      }

      if (userIsSuperAdmin) {
        results[resourceId] = { hasAccess: true, reason: 'super_admin' };
        continue;
      }

      const permIds = permsByResource.get(String(resourceId)) || [];

      if (permIds.length === 0) {
        results[resourceId] = { hasAccess: true, reason: 'no_permissions_required' };
        continue;
      }

      const hasAccess = resource.require_all
        ? permIds.every((p) => userPerms.includes(p))
        : permIds.some((p) => userPerms.includes(p));

      results[resourceId] = {
        hasAccess,
        reason: hasAccess ? 'has_permissions' : 'missing_permissions',
      };
    }

    return json({ results });
  }

  // GET /auth/resources/:id - Get resource info
  if (method === 'GET' && url.pathname.match(/^\/auth\/resources\/[^/]+$/)) {
    const resourceId = decodeURIComponent(url.pathname.split('/').pop());

    const resource = await env.AUTH_DB.prepare(
      'SELECT id, type, name, is_public, is_active, require_all FROM rbac_resources WHERE id = ?',
    )
      .bind(resourceId)
      .first();

    if (!resource) {
      return json({ resource: null, permissions: [] });
    }

    const perms = await env.AUTH_DB.prepare(
      `
      SELECT p.id, p.name FROM rbac_permissions p
      JOIN rbac_resource_permissions rp ON p.id = rp.permission_id
      WHERE rp.resource_id = ?
    `,
    )
      .bind(resourceId)
      .all();

    return json({
      resource,
      permissions: (perms.results || []).map((p) => p.id),
    });
  }

  return null;
}
