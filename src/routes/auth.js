/**
 * Auth Routes
 * Discord OAuth2 authentication and session management
 */

import { json, error } from '../utils/response.js';
import {
  createJWT,
  hashString,
  generateUUID,
  base64urlEncode,
  base64urlDecode,
} from '../utils/jwt.js';
import { siteHosts, isSiteHost, domainOf, apiOriginFor } from '../lib/siteDomain.js';
import { initAuthTables, initClanTables, seedIronforgedRbacDefaults } from '../db/init.js';
import {
  canActOnUser,
  getAuthUser,
  getRolePermissions,
  getUserPermissions,
  getUserRoles,
  isSuperAdmin,
  logActivity,
  checkRateLimit,
  createCookie,
  JWT_EXPIRY,
} from '../utils/auth.js';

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

/**
 * Handle auth routes
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @returns {Promise<Response|null>}
 */
export async function handleAuthRoutes(request, env, url) {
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

  // GET /auth/permissions - Get current user's permissions
  if (method === 'GET' && url.pathname === '/auth/permissions') {
    const user = await getAuthUser(request, env);

    if (!user) {
      return error('Not authenticated', 401);
    }

    const permissions = await getUserPermissions(user.discord_id, env);
    const roles = await getUserRoles(user.discord_id, env);

    return json({
      permissions,
      roles,
      is_super_admin: isSuperAdmin(user.discord_id, env),
    });
  }

  // POST /auth/audit — client beacon for staff tools that have no server write
  // (mention maker, infographic maker). Allowlisted actions only; rate-limited per user.
  if (method === 'POST' && url.pathname === '/auth/audit') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const { CLIENT_AUDIT_ACTIONS, auditUser } = await import('../lib/audit.js');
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
        const payload = await import('../utils/jwt.js').then((m) =>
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

  // =========================================================================
  // ADMIN ENDPOINTS
  // =========================================================================

  // GET /auth/admin/users - List all users with their roles
  if (method === 'GET' && url.pathname === '/auth/admin/users') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    if (!isSuperAdmin(user.discord_id, env)) {
      const permissions = await getUserPermissions(user.discord_id, env);
      if (!permissions.includes('manage_users')) {
        return error('Forbidden', 403);
      }
    }

    const limit = Math.min(parseInt(url.searchParams.get('limit')) || 100, 500);
    const offset = parseInt(url.searchParams.get('offset')) || 0;

    const { results: users } = await env.AUTH_DB.prepare(
      `
      SELECT id, discord_id, username, global_name, avatar, rsn, is_banned, created_at
      FROM users ORDER BY created_at DESC LIMIT ? OFFSET ?
    `,
    )
      .bind(limit, offset)
      .all();

    const usersList = users || [];
    const rolesByDiscordId = new Map();
    const userDiscordIds = usersList.map((entry) => String(entry.discord_id)).filter(Boolean);

    // Query role assignments in chunks to avoid a per-user N+1 query pattern.
    const CHUNK_SIZE = 100;
    for (let i = 0; i < userDiscordIds.length; i += CHUNK_SIZE) {
      const chunk = userDiscordIds.slice(i, i + CHUNK_SIZE);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(', ');
      const { results: roleRows } = await env.AUTH_DB.prepare(
        `
        SELECT ur.discord_id, r.id, r.name, r.color, r.priority, r.is_default
        FROM rbac_user_roles ur
        JOIN rbac_roles r ON r.id = ur.role_id
        WHERE ur.discord_id IN (${placeholders})
        ORDER BY r.priority DESC
      `,
      )
        .bind(...chunk)
        .all();

      for (const row of roleRows || []) {
        const discordId = String(row.discord_id);
        if (!rolesByDiscordId.has(discordId)) {
          rolesByDiscordId.set(discordId, []);
        }
        rolesByDiscordId.get(discordId).push({
          id: row.id,
          name: row.name,
          color: row.color,
          priority: row.priority,
          is_default: row.is_default,
        });
      }
    }

    const usersWithRoles = usersList.map((entry) => ({
      ...entry,
      roles: rolesByDiscordId.get(String(entry.discord_id)) || [],
    }));

    // Dashboards read `total` to render user-count stats, so include it here.
    const totalRow = await env.AUTH_DB.prepare('SELECT COUNT(*) as total FROM users').first();

    return json({
      users: usersWithRoles,
      total: totalRow?.total || 0,
      limit,
      offset,
    });
  }

  // GET /auth/admin/roles - List all roles
  if (method === 'GET' && url.pathname === '/auth/admin/roles') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    if (!isSuperAdmin(user.discord_id, env)) {
      const permissions = await getUserPermissions(user.discord_id, env);
      if (!permissions.includes('manage_users')) {
        return error('Forbidden', 403);
      }
    }

    const { results: roles } = await env.AUTH_DB.prepare(
      `
      SELECT id, name, description, color, priority, is_default FROM rbac_roles ORDER BY priority DESC
    `,
    ).all();

    // Attach each role's permission set so admin UIs can render/edit grants.
    const rolesWithPerms = await Promise.all(
      (roles || []).map(async (role) => {
        const perms = await env.AUTH_DB.prepare(
          `
        SELECT p.* FROM rbac_permissions p
        JOIN rbac_role_permissions rp ON p.id = rp.permission_id
        WHERE rp.role_id = ?
      `,
        )
          .bind(role.id)
          .all();
        return { ...role, permissions: perms.results || [] };
      }),
    );

    return json({ roles: rolesWithPerms });
  }

  // POST /auth/admin/users/import-discord-bulk - Bulk import Discord user export
  if (method === 'POST' && url.pathname === '/auth/admin/users/import-discord-bulk') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    if (!isSuperAdmin(user.discord_id, env)) {
      const permissions = await getUserPermissions(user.discord_id, env);
      if (!permissions.includes('manage_users')) {
        return error('Forbidden', 403);
      }
    }

    const body = await request.json();
    const users = Array.isArray(body?.users) ? body.users : [];
    const options = body?.options || {};
    const autoUnbanOnSlagRemoval = !!options.autoUnbanOnSlagRemoval;
    // Roles (matched case-insensitively) that mark a user as NOT a full clan member, so the
    // base `member` access role is withheld. `slag` additionally auto-bans (handled below).
    const NON_MEMBER_ROLE_NAMES = new Set(['slag', 'guest', 'applicant', 'prospect']);
    // Pre-membership roles that should be PURGED from the database on import rather than kept.
    // Per admin policy, importing a user tagged `guest` or `applicant` deletes them entirely
    // (users, rbac_user_roles, and clan_members) instead of upserting a dormant record.
    const REMOVE_ON_IMPORT_ROLE_NAMES = new Set(['guest', 'applicant']);
    // Iron Forged API mirror owns membership + primary org roles (member/prospect/staff/…).
    // Discord import must not grant/revoke those, or the two syncs fight. Opt back in with
    // enforceMemberRole / syncClanMembers only for emergency overrides.
    const { IF_MANAGED_ROLE_IDS } = await import('../lib/ironforgedMembershipSync.js');
    const enforceMemberRole =
      options.enforceMemberRole === true || options.enforceIronforgedMember === true;
    const syncClanMembers = options.syncClanMembers === true;

    if (users.length === 0) {
      return error('users array is required');
    }
    if (users.length > 5000) {
      return error('Too many users in one import (max 5000)', 400);
    }

    const start = Date.now();
    await initClanTables(env.EVENT_TRACK_DB);

    const { results: roles } = await env.AUTH_DB.prepare(
      `
      SELECT id, name FROM rbac_roles
    `,
    ).all();
    const roleById = new Map((roles || []).map((r) => [String(r.id).toLowerCase(), String(r.id)]));
    const roleByName = new Map(
      (roles || []).map((r) => [String(r.name).toLowerCase(), String(r.id)]),
    );
    // The canonical membership role is the built-in `member` role (id 'member'), which is
    // also what the login flow auto-assigns and what site access is gated on.
    const memberRoleId = enforceMemberRole
      ? roleById.get('member') || roleByName.get('member')
      : null;

    // Roles the import must NEVER add or remove — custom/app-managed roles that don't come
    // from the Discord roster (elevated access, event participation). These are preserved
    // exactly as-is so a manual grant like Super Admin survives every import.
    // App-only roles Discord import must never strip. Team workspace roles are Discord-managed
    // and may be added/removed from export reconciliation.
    const PROTECTED_ROLE_IDS = new Set(['super_admin', 'developer', 'seasonal_team']);
    // Discord role display names → canonical RBAC ids (covers legacy/export naming drift).
    const DISCORD_ROLE_ALIASES = new Map([
      ['events team', 'events_team'],
      ['events team member', 'events_team'],
      ['events-team-member', 'events_team'],
      ['discord team', 'discord_team'],
      ['recruitment team', 'recruitment_team'],
      ['pvm mentor team', 'pvm_mentor_team'],
      ['pvm mentor', 'pvm_mentor_team'], // Discord often uses this singular form
      ['seasonal team', 'seasonal_team'],
      ['admirals', 'admirals'],
      ['admiral', 'admirals'],
    ]);
    // Deprecated in favor of `member`; never re-assigned, and actively removed during sync.
    const ironforgedRoleId =
      roleById.get('ironforged_member') || roleByName.get('iron forged member');

    // Load existing ban states for targeted users in chunks.
    const existingBanMap = new Map();
    const allDiscordIds = users
      .map((u) => String(u?.discord_id || '').trim())
      .filter((id) => /^\d{17,20}$/.test(id));
    // Keep this conservative for D1 variable limits.
    const CHUNK_SIZE = 50;
    for (let i = 0; i < allDiscordIds.length; i += CHUNK_SIZE) {
      const chunk = allDiscordIds.slice(i, i + CHUNK_SIZE);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await env.AUTH_DB.prepare(
        `SELECT discord_id, is_banned FROM users WHERE discord_id IN (${placeholders})`,
      )
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        existingBanMap.set(String(row.discord_id), !!row.is_banned);
      }
    }

    let imported = 0;
    let failed = 0;
    let removed = 0;
    let autoBanned = 0;
    let autoUnbanned = 0;
    let memberAssigned = 0;
    let rolesAdded = 0;
    let rolesRemoved = 0;
    let clanUpserts = 0;
    const skippedRoleCounts = {};
    const failures = [];

    // ---- Pass 1: resolve each user's TARGET role set (no DB writes) --------------------
    // We also accumulate the "managed universe": the set of roles the import is authoritative
    // for. A role is only ever removed from a user if it belongs to this universe, so any role
    // that never appears in the export (e.g. a hand-granted app role) is left untouched.
    const targets = [];
    const managedUniverse = new Set();
    // Only manage member/legacy IF roles when explicitly opted in — otherwise IF cron owns them.
    if (enforceMemberRole && memberRoleId) managedUniverse.add(memberRoleId);
    if (ironforgedRoleId) managedUniverse.add(ironforgedRoleId);

    for (const raw of users) {
      const discordId = String(raw?.discord_id || '').trim();
      if (!/^\d{17,20}$/.test(discordId)) {
        failed += 1;
        failures.push({ discord_id: discordId || 'unknown', error: 'Invalid discord_id' });
        continue;
      }

      const rsn = String(raw?.rsn || '').trim() || null;
      const username = String(raw?.username || '').trim() || null;
      const globalName = String(raw?.global_name || raw?.globalName || '').trim() || null;
      const displayName =
        String(raw?.display_name || raw?.displayName || raw?.nick || raw?.rsn || '').trim() || null;
      const rank = String(raw?.rank || '').trim() || 'member';
      const roleInputs = Array.isArray(raw?.roles) ? raw.roles : [];
      const normalizedRoles = Array.from(
        new Set(roleInputs.map((r) => String(r || '').trim()).filter(Boolean)),
      );
      const hasSlagRole = normalizedRoles.some((r) => r.toLowerCase() === 'slag');
      // Non-member statuses never receive the base `member` access role. `slag` is handled
      // separately below (it also triggers an auto-ban); guest/applicant/prospect are simply
      // pre-membership tags that should not grant site access.
      const hasNonMemberRole = normalizedRoles.some((r) =>
        NON_MEMBER_ROLE_NAMES.has(r.toLowerCase()),
      );
      // Guest/applicant are purged rather than upserted (see REMOVE_ON_IMPORT_ROLE_NAMES).
      const hasRemovableRole = normalizedRoles.some((r) =>
        REMOVE_ON_IMPORT_ROLE_NAMES.has(r.toLowerCase()),
      );

      // Map export role names/ids to RBAC role ids. Skip IF-managed access/org roles so Discord
      // import cannot fight the Iron Forged membership sync. Unknown names are tallied as skipped.
      const desiredRoleIds = new Set();
      for (const roleInput of normalizedRoles) {
        const roleLower = roleInput.toLowerCase();
        const aliasedId = DISCORD_ROLE_ALIASES.get(roleLower);
        const roleId =
          (aliasedId && roleById.get(aliasedId)) ||
          roleById.get(roleLower) ||
          roleByName.get(roleLower);
        if (!roleId) {
          skippedRoleCounts[roleInput] = (skippedRoleCounts[roleInput] || 0) + 1;
          continue;
        }
        if (roleId === ironforgedRoleId) continue;
        if (IF_MANAGED_ROLE_IDS.has(roleId) && !enforceMemberRole) continue;
        desiredRoleIds.add(roleId);
        // Roles that arrive via the export are import-managed (unless explicitly protected).
        if (!PROTECTED_ROLE_IDS.has(roleId) && !IF_MANAGED_ROLE_IDS.has(roleId)) {
          managedUniverse.add(roleId);
        } else if (!PROTECTED_ROLE_IDS.has(roleId) && enforceMemberRole) {
          managedUniverse.add(roleId);
        }
      }
      if (enforceMemberRole && !hasNonMemberRole && memberRoleId) desiredRoleIds.add(memberRoleId);

      targets.push({
        discordId,
        rsn,
        username,
        globalName,
        displayName,
        rank,
        hasSlagRole,
        hasRemovableRole,
        desiredRoleIds,
      });
    }

    // ---- Batch-load each targeted user's CURRENT roles (chunked, avoids N+1) ----------
    const currentRolesByUser = new Map();
    const targetIds = targets.map((t) => t.discordId);
    for (let i = 0; i < targetIds.length; i += CHUNK_SIZE) {
      const chunk = targetIds.slice(i, i + CHUNK_SIZE);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await env.AUTH_DB.prepare(
        `SELECT discord_id, role_id FROM rbac_user_roles WHERE discord_id IN (${placeholders})`,
      )
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        const id = String(row.discord_id);
        if (!currentRolesByUser.has(id)) currentRolesByUser.set(id, new Set());
        currentRolesByUser.get(id).add(String(row.role_id));
      }
    }

    // Grant ceiling (see canActOnUser): only roles within the caller's own permissions are
    // added or removed, and env super-admins are never purged, banned or re-roled from here.
    const actorIsSuper = isSuperAdmin(user.discord_id, env);
    const actorPerms = new Set(actorIsSuper ? [] : await getUserPermissions(user.discord_id, env));
    const grantable = new Map();
    const canGrant = async (roleId) => {
      if (actorIsSuper) return true;
      if (!grantable.has(roleId)) {
        grantable.set(
          roleId,
          (await getRolePermissions(env, roleId)).every((p) => actorPerms.has(p)),
        );
      }
      return grantable.get(roleId);
    };

    // ---- Pass 2: upsert user/clan/ban state, then reconcile managed roles --------------
    for (const target of targets) {
      const {
        discordId,
        rsn,
        username,
        globalName,
        displayName,
        rank,
        hasSlagRole,
        hasRemovableRole,
        desiredRoleIds,
      } = target;
      if (!actorIsSuper && isSuperAdmin(discordId, env)) continue;
      try {
        // Guest/applicant users are purged from every store instead of being imported. Safety:
        // never delete an account that holds a protected/elevated role (e.g. a manual Super
        // Admin grant) — fall through to normal handling in that unlikely case.
        if (hasRemovableRole) {
          const currentRoles = currentRolesByUser.get(discordId) || new Set();
          const hasProtectedRole = [...currentRoles].some((roleId) =>
            PROTECTED_ROLE_IDS.has(roleId),
          );
          if (!hasProtectedRole) {
            await env.AUTH_DB.prepare('DELETE FROM rbac_user_roles WHERE discord_id = ?')
              .bind(discordId)
              .run();
            await env.AUTH_DB.prepare('DELETE FROM users WHERE discord_id = ?')
              .bind(discordId)
              .run();
            await env.EVENT_TRACK_DB.prepare('DELETE FROM clan_members WHERE discord_id = ?')
              .bind(discordId)
              .run();
            removed += 1;
            continue;
          }
        }

        await env.AUTH_DB.prepare(
          `
          INSERT OR IGNORE INTO users (discord_id, username, global_name, created_at, updated_at)
          VALUES (?, ?, ?, datetime('now'), datetime('now'))
        `,
        )
          .bind(discordId, username, globalName)
          .run();

        await env.AUTH_DB.prepare(
          `
          UPDATE users
          SET
            username = COALESCE(?, username),
            global_name = COALESCE(?, global_name),
            rsn = COALESCE(?, rsn),
            updated_at = datetime('now')
          WHERE discord_id = ?
        `,
        )
          .bind(username, globalName, rsn, discordId)
          .run();

        // clan_members RSN/rank is owned by the Iron Forged membership sync unless opted in.
        if (syncClanMembers && rsn) {
          await env.EVENT_TRACK_DB.prepare(
            `
            INSERT INTO clan_members (discord_id, rsn, display_name, rank, created_at, updated_at)
            VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
            ON CONFLICT(discord_id) DO UPDATE SET
              rsn = excluded.rsn,
              display_name = COALESCE(excluded.display_name, display_name),
              rank = COALESCE(excluded.rank, rank),
              updated_at = datetime('now')
          `,
          )
            .bind(discordId, rsn, displayName || rsn, rank || null)
            .run();
          clanUpserts += 1;
        }

        if (hasSlagRole) {
          await env.AUTH_DB.prepare(
            `
            UPDATE users
            SET is_banned = 1, ban_reason = ?, updated_at = datetime('now')
            WHERE discord_id = ?
          `,
          )
            .bind('Auto-banned from Discord role import (slag)', discordId)
            .run();
          autoBanned += 1;
        } else if (autoUnbanOnSlagRemoval && existingBanMap.get(discordId)) {
          await env.AUTH_DB.prepare(
            `
            UPDATE users
            SET is_banned = 0, ban_reason = NULL, updated_at = datetime('now')
            WHERE discord_id = ?
          `,
          )
            .bind(discordId)
            .run();
          autoUnbanned += 1;
        }

        // Reconcile: add any missing target roles, then remove managed roles the user should
        // no longer have (demotions, retired ironforged role, member for non-members). Roles
        // outside the managed universe — including protected app roles — are never removed.
        const currentRoles = currentRolesByUser.get(discordId) || new Set();

        for (const roleId of desiredRoleIds) {
          if (currentRoles.has(roleId)) continue;
          if (!(await canGrant(roleId))) continue;
          await env.AUTH_DB.prepare(
            `
            INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
            VALUES (?, ?, ?, datetime('now'))
          `,
          )
            .bind(discordId, roleId, user.discord_id)
            .run();
          rolesAdded += 1;
        }

        for (const roleId of currentRoles) {
          if (PROTECTED_ROLE_IDS.has(roleId)) continue;
          if (!managedUniverse.has(roleId)) continue;
          if (desiredRoleIds.has(roleId)) continue;
          if (!(await canGrant(roleId))) continue;
          await env.AUTH_DB.prepare(
            'DELETE FROM rbac_user_roles WHERE discord_id = ? AND role_id = ?',
          )
            .bind(discordId, roleId)
            .run();
          rolesRemoved += 1;
        }

        if (memberRoleId && desiredRoleIds.has(memberRoleId)) memberAssigned += 1;

        imported += 1;
      } catch (e) {
        failed += 1;
        failures.push({
          discord_id: discordId,
          error: e?.message || 'Unknown import error',
        });
      }
    }

    const importSummary = {
      imported,
      failed,
      removed,
      autoBanned,
      autoUnbanned,
      memberAssigned,
      rolesAdded,
      rolesRemoved,
      ironforgedAssigned: memberAssigned,
      clanUpserts,
      skippedRoles: skippedRoleCounts,
      failurePreview: failures.slice(0, 25),
      durationMs: Date.now() - start,
      usedBulkEndpoint: true,
    };
    await logActivity(
      user.discord_id,
      user.username,
      'import_discord_bulk',
      {
        imported,
        failed,
        removed,
        autoBanned,
        autoUnbanned,
        rolesAdded,
        rolesRemoved,
        clanUpserts,
        durationMs: importSummary.durationMs,
      },
      request,
      env,
    );
    return json({ success: true, ...importSummary });
  }

  // GET /auth/admin/ironforged/sync-status — mirror job freshness for Discord team UI
  if (method === 'GET' && url.pathname === '/auth/admin/ironforged/sync-status') {
    const adminUser = await getAuthUser(request, env);
    if (!adminUser) return error('Not authenticated', 401);
    const adminPerms = await getUserPermissions(adminUser.discord_id, env);
    const adminIsSuper = isSuperAdmin(adminUser.discord_id, env);
    if (
      !adminIsSuper &&
      !adminPerms.includes('manage_users') &&
      !adminPerms.includes('view_admin')
    ) {
      return error('Forbidden', 403);
    }
    if (!env.EVENT_TRACK_DB) return error('EVENT_TRACK_DB unavailable', 503);
    const { getIronforgedSyncStatus } = await import('../lib/ironforgedMirror.js');
    const { resolveIronforgedConfig } = await import('../lib/ironforgedApi.js');
    const status = await getIronforgedSyncStatus(env.EVENT_TRACK_DB);
    const cfg = resolveIronforgedConfig(env);
    return json({
      success: true,
      configured: Boolean(cfg.apiKey),
      label: cfg.label,
      baseUrl: cfg.baseUrl,
      ...status,
    });
  }

  // POST /auth/admin/ironforged/sync — force a full IF API mirror pass + membership apply
  if (method === 'POST' && url.pathname === '/auth/admin/ironforged/sync') {
    const adminUser = await getAuthUser(request, env);
    if (!adminUser) return error('Not authenticated', 401);
    const adminPerms = await getUserPermissions(adminUser.discord_id, env);
    const adminIsSuper = isSuperAdmin(adminUser.discord_id, env);
    if (!adminIsSuper && !adminPerms.includes('manage_users')) {
      return error('Forbidden', 403);
    }
    const { runIronforgedMirrorCron } = await import('../lib/ironforgedMirror.js');
    const result = await runIronforgedMirrorCron(env, { force: true });
    await logActivity(
      adminUser.discord_id,
      adminUser.username,
      'if_mirror_sync',
      {
        skipped: result?.skipped || false,
        reason: result?.reason || null,
        membersUpserted: result?.members?.upserted,
        membershipUpserts: result?.membership?.upsertedUsers,
        ms: result?.ms,
      },
      request,
      env,
    );
    return json({ success: !result?.skipped || result?.reason === 'fresh', ...result });
  }

  // POST /auth/admin/ironforged/sync-user — refresh one member from IF API
  if (method === 'POST' && url.pathname === '/auth/admin/ironforged/sync-user') {
    const adminUser = await getAuthUser(request, env);
    if (!adminUser) return error('Not authenticated', 401);
    const adminPerms = await getUserPermissions(adminUser.discord_id, env);
    const adminIsSuper = isSuperAdmin(adminUser.discord_id, env);
    if (!adminIsSuper && !adminPerms.includes('manage_users')) {
      return error('Forbidden', 403);
    }
    if (!env.EVENT_TRACK_DB) return error('EVENT_TRACK_DB unavailable', 503);

    const body = await request.json().catch(() => ({}));
    const discordId =
      body?.discord_id != null && String(body.discord_id).trim()
        ? String(body.discord_id).trim()
        : null;
    const rsn = body?.rsn != null && String(body.rsn).trim() ? String(body.rsn).trim() : null;
    if (!discordId && !rsn) return error('discord_id or rsn is required', 400);

    const { syncIronforgedUserBundle } = await import('../lib/ironforgedMirror.js');
    const result = await syncIronforgedUserBundle(env, env.EVENT_TRACK_DB, {
      discordId,
      rsn,
      force: true,
    });
    await logActivity(
      adminUser.discord_id,
      adminUser.username,
      'if_user_sync',
      {
        discordId,
        rsn,
        ok: result?.ok,
        nickname: result?.member?.member?.nickname || result?.membership?.nickname || null,
      },
      request,
      env,
    );
    if (!result.ok) {
      return error(
        result.member?.error || result.points?.error || result.ingots?.error || 'Sync failed',
        result.status || 502,
      );
    }
    return json({ success: true, ...result });
  }

  // POST /auth/admin/ironforged/sync-membership — force IF mirror → users/RBAC/clan_members
  if (method === 'POST' && url.pathname === '/auth/admin/ironforged/sync-membership') {
    const adminUser = await getAuthUser(request, env);
    if (!adminUser) return error('Not authenticated', 401);
    const adminPerms = await getUserPermissions(adminUser.discord_id, env);
    const adminIsSuper = isSuperAdmin(adminUser.discord_id, env);
    if (!adminIsSuper && !adminPerms.includes('manage_users')) {
      return error('Forbidden', 403);
    }
    const { applyIronforgedMembershipSync } = await import('../lib/ironforgedMembershipSync.js');
    const result = await applyIronforgedMembershipSync(env, { deactivateMissing: true });
    await logActivity(
      adminUser.discord_id,
      adminUser.username,
      'if_membership_sync',
      {
        upsertedUsers: result?.upsertedUsers,
        clanUpserts: result?.clanUpserts,
        rolesAdded: result?.rolesAdded,
        rolesRemoved: result?.rolesRemoved,
        deactivated: result?.deactivated,
      },
      request,
      env,
    );
    return json({ success: true, ...result });
  }

  // =========================================================================
  // ADMIN MANAGEMENT ENDPOINTS (ported from legacy auth-api for parity)
  // -------------------------------------------------------------------------
  // Endpoints already handled above (GET users, GET roles, users/:id/roles,
  // import-discord-bulk) short-circuit before reaching this guarded block.
  // =========================================================================
  if (url.pathname.startsWith('/auth/admin')) {
    const adminUser = await getAuthUser(request, env);
    if (!adminUser) return error('Not authenticated', 401);

    const adminPerms = await getUserPermissions(adminUser.discord_id, env);
    const adminIsSuper = isSuperAdmin(adminUser.discord_id, env);
    const hasAdminAccess =
      adminIsSuper ||
      adminPerms.includes('view_admin') ||
      adminPerms.includes('manage_users') ||
      adminPerms.includes('manage_roles');

    if (!hasAdminAccess) return error('Forbidden', 403);

    const canManageUsers = adminIsSuper || adminPerms.includes('manage_users');
    const canManageRoles = adminIsSuper || adminPerms.includes('manage_roles');

    // POST /auth/admin/users - Add user by Discord ID
    if (method === 'POST' && url.pathname === '/auth/admin/users') {
      if (!canManageUsers) return error('Forbidden', 403);

      const body = await request.json();
      const { discord_id } = body;
      if (!discord_id) return error('discord_id required');

      await env.AUTH_DB.prepare(
        `
        INSERT OR IGNORE INTO users (discord_id, created_at)
        VALUES (?, datetime('now'))
      `,
      )
        .bind(discord_id)
        .run();

      await logActivity(
        adminUser.discord_id,
        adminUser.username,
        'add_user',
        { target: discord_id },
        request,
        env,
      );
      return json({ success: true });
    }

    // PATCH /auth/admin/users/:discordId - Update user props (rsn, ban status)
    if (method === 'PATCH' && url.pathname.match(/^\/auth\/admin\/users\/\d{17,20}$/)) {
      if (!canManageUsers) return error('Forbidden', 403);

      const discordId = url.pathname.split('/').pop();
      if (!(await canActOnUser(env, adminUser.discord_id, discordId)))
        return error('Forbidden', 403);
      const body = await request.json();
      const { rsn, is_banned, ban_reason } = body;

      const updates = [];
      const params = [];
      if (rsn !== undefined) {
        updates.push('rsn = ?');
        params.push(rsn || null);
      }
      if (is_banned !== undefined) {
        updates.push('is_banned = ?');
        params.push(is_banned ? 1 : 0);
      }
      if (ban_reason !== undefined) {
        updates.push('ban_reason = ?');
        params.push(ban_reason || null);
      }
      if (updates.length === 0) return error('No fields to update');

      updates.push("updated_at = datetime('now')");
      params.push(discordId);

      await env.AUTH_DB.prepare(`UPDATE users SET ${updates.join(', ')} WHERE discord_id = ?`)
        .bind(...params)
        .run();
      await logActivity(
        adminUser.discord_id,
        adminUser.username,
        'update_user',
        { target: discordId, fields: Object.keys(body) },
        request,
        env,
      );
      return json({ success: true });
    }

    // POST /auth/admin/users/:discordId/ban - Toggle ban status
    if (method === 'POST' && url.pathname.match(/^\/auth\/admin\/users\/\d{17,20}\/ban$/)) {
      if (!canManageUsers) return error('Forbidden', 403);

      const discordId = url.pathname.split('/')[4];
      if (!(await canActOnUser(env, adminUser.discord_id, discordId)))
        return error('Forbidden', 403);
      const body = await request.json();
      const { is_banned, ban_reason } = body;

      await env.AUTH_DB.prepare(
        `
        UPDATE users SET is_banned = ?, ban_reason = ?, updated_at = datetime('now') WHERE discord_id = ?
      `,
      )
        .bind(is_banned ? 1 : 0, ban_reason || null, discordId)
        .run();

      await logActivity(
        adminUser.discord_id,
        adminUser.username,
        is_banned ? 'ban_user' : 'unban_user',
        { target: discordId, ban_reason },
        request,
        env,
      );
      return json({ success: true });
    }

    // GET /auth/admin/user-roles/:discordId - Get a user's roles
    if (method === 'GET' && url.pathname.match(/^\/auth\/admin\/user-roles\/\d{17,20}$/)) {
      const discordId = url.pathname.split('/').pop();
      const roles = await getUserRoles(discordId, env);
      return json({ roles });
    }

    // GET /auth/admin/permissions - List all permissions
    if (method === 'GET' && url.pathname === '/auth/admin/permissions') {
      const perms = await env.AUTH_DB.prepare(
        'SELECT * FROM rbac_permissions ORDER BY category, name',
      ).all();
      return json({ permissions: perms.results || [] });
    }

    // GET /auth/admin/activity - Activity logs
    if (method === 'GET' && url.pathname === '/auth/admin/activity') {
      const page = parseInt(url.searchParams.get('page')) || 1;
      const limit = Math.min(parseInt(url.searchParams.get('limit')) || 50, 100);
      const discordId = url.searchParams.get('discord_id');
      const action = url.searchParams.get('action');
      const offset = (page - 1) * limit;

      let query = 'SELECT * FROM activity_logs WHERE 1=1';
      let countQuery = 'SELECT COUNT(*) as total FROM activity_logs WHERE 1=1';
      const params = [];
      if (discordId) {
        query += ' AND discord_id = ?';
        countQuery += ' AND discord_id = ?';
        params.push(discordId);
      }
      if (action) {
        query += ' AND action LIKE ?';
        countQuery += ' AND action LIKE ?';
        params.push(`%${action}%`);
      }
      query += ' ORDER BY timestamp DESC LIMIT ? OFFSET ?';

      const logs = await env.AUTH_DB.prepare(query)
        .bind(...params, limit, offset)
        .all();
      const total = await env.AUTH_DB.prepare(countQuery)
        .bind(...params)
        .first();

      return json({ logs: logs.results || [], total: total?.total || 0, page, limit });
    }

    // GET /auth/admin/resources - List all resources
    if (method === 'GET' && url.pathname === '/auth/admin/resources') {
      const type = url.searchParams.get('type');
      const search = url.searchParams.get('search');

      let query = 'SELECT * FROM rbac_resources WHERE 1=1';
      const params = [];
      if (type) {
        query += ' AND type = ?';
        params.push(type);
      }
      if (search) {
        query += ' AND (name LIKE ? OR identifier LIKE ? OR id LIKE ?)';
        params.push(`%${search}%`, `%${search}%`, `%${search}%`);
      }
      query += ' ORDER BY type, name';

      const resources = await env.AUTH_DB.prepare(query)
        .bind(...params)
        .all();
      const resourcesWithPerms = await Promise.all(
        (resources.results || []).map(async (resource) => {
          const perms = await env.AUTH_DB.prepare(
            `
          SELECT p.* FROM rbac_permissions p
          JOIN rbac_resource_permissions rp ON p.id = rp.permission_id
          WHERE rp.resource_id = ?
        `,
          )
            .bind(resource.id)
            .all();
          return { ...resource, permissions: perms.results || [] };
        }),
      );

      return json({ resources: resourcesWithPerms });
    }

    // POST /auth/admin/resources/register - Auto-register a resource (discovery)
    if (method === 'POST' && url.pathname === '/auth/admin/resources/register') {
      const body = await request.json();
      const { id, type, name, identifier, description, parent_id } = body;
      if (!id || !type || !name) return error('id, type, and name are required');

      await env.AUTH_DB.prepare(
        `
        INSERT OR IGNORE INTO rbac_resources (id, type, name, identifier, description, parent_id, auto_registered)
        VALUES (?, ?, ?, ?, ?, ?, 1)
      `,
      )
        .bind(id, type, name, identifier || id, description || null, parent_id || null)
        .run();

      return json({ success: true, registered: true });
    }

    // POST /auth/admin/resources - Create resource
    if (method === 'POST' && url.pathname === '/auth/admin/resources') {
      if (!canManageRoles) return error('Forbidden', 403);

      const body = await request.json();
      const {
        id,
        type,
        name,
        identifier,
        description,
        parent_id,
        is_public,
        require_all,
        permissions: resourcePerms,
      } = body;
      if (!id || !type || !name || !identifier)
        return error('id, type, name, and identifier are required');

      await env.AUTH_DB.prepare(
        `
        INSERT INTO rbac_resources (id, type, name, identifier, description, parent_id, is_public, require_all)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
        .bind(
          id,
          type,
          name,
          identifier,
          description || null,
          parent_id || null,
          is_public ? 1 : 0,
          require_all !== false ? 1 : 0,
        )
        .run();

      if (Array.isArray(resourcePerms)) {
        for (const permId of resourcePerms) {
          await env.AUTH_DB.prepare(
            'INSERT OR IGNORE INTO rbac_resource_permissions (resource_id, permission_id) VALUES (?, ?)',
          )
            .bind(id, permId)
            .run();
        }
      }

      await logActivity(
        adminUser.discord_id,
        adminUser.username,
        'create_resource',
        { resource_id: id, name },
        request,
        env,
      );
      return json({ success: true, id });
    }

    // GET /auth/admin/resources/:id - Get a single resource
    if (method === 'GET' && url.pathname.match(/^\/auth\/admin\/resources\/[^/]+$/)) {
      const resourceId = decodeURIComponent(url.pathname.split('/').pop());
      const resource = await env.AUTH_DB.prepare('SELECT * FROM rbac_resources WHERE id = ?')
        .bind(resourceId)
        .first();
      if (!resource) return error('Resource not found', 404);

      const perms = await env.AUTH_DB.prepare(
        `
        SELECT p.* FROM rbac_permissions p
        JOIN rbac_resource_permissions rp ON p.id = rp.permission_id
        WHERE rp.resource_id = ?
      `,
      )
        .bind(resourceId)
        .all();

      return json({ resource: { ...resource, permissions: perms.results || [] } });
    }

    // PUT /auth/admin/resources/:id - Update resource
    if (method === 'PUT' && url.pathname.match(/^\/auth\/admin\/resources\/[^/]+$/)) {
      if (!canManageRoles) return error('Forbidden', 403);

      const resourceId = decodeURIComponent(url.pathname.split('/').pop());
      const body = await request.json();
      const {
        name,
        description,
        is_public,
        is_active,
        require_all,
        permissions: resourcePerms,
      } = body;

      await env.AUTH_DB.prepare(
        `
        UPDATE rbac_resources
        SET name = COALESCE(?, name),
            description = COALESCE(?, description),
            is_public = COALESCE(?, is_public),
            is_active = COALESCE(?, is_active),
            require_all = COALESCE(?, require_all),
            updated_at = datetime('now')
        WHERE id = ?
      `,
      )
        .bind(
          name || null,
          description,
          is_public !== undefined ? (is_public ? 1 : 0) : null,
          is_active !== undefined ? (is_active ? 1 : 0) : null,
          require_all !== undefined ? (require_all ? 1 : 0) : null,
          resourceId,
        )
        .run();

      if (Array.isArray(resourcePerms)) {
        await env.AUTH_DB.prepare('DELETE FROM rbac_resource_permissions WHERE resource_id = ?')
          .bind(resourceId)
          .run();
        for (const permId of resourcePerms) {
          await env.AUTH_DB.prepare(
            'INSERT OR IGNORE INTO rbac_resource_permissions (resource_id, permission_id) VALUES (?, ?)',
          )
            .bind(resourceId, permId)
            .run();
        }
      }

      await logActivity(
        adminUser.discord_id,
        adminUser.username,
        'update_resource',
        { resource_id: resourceId },
        request,
        env,
      );
      return json({ success: true });
    }

    // DELETE /auth/admin/resources/:id - Delete resource
    if (method === 'DELETE' && url.pathname.match(/^\/auth\/admin\/resources\/[^/]+$/)) {
      if (!canManageRoles) return error('Forbidden', 403);

      const resourceId = decodeURIComponent(url.pathname.split('/').pop());
      await env.AUTH_DB.prepare('DELETE FROM rbac_resources WHERE id = ?').bind(resourceId).run();
      await logActivity(
        adminUser.discord_id,
        adminUser.username,
        'delete_resource',
        { resource_id: resourceId },
        request,
        env,
      );
      return json({ success: true });
    }
  }

  return null;
}
