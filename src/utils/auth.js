/**
 * Session auth (JWT cookie or Bearer token → users row), RBAC lookups, the super-admin check, the
 * activity log and the D1 rate limiter. Used by index.js, most route files and lib/staffRank.js.
 */

import { verifyJWT } from './jwt.js';

const JWT_EXPIRY = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * @param {Request} request
 * @returns {object}
 */
function parseCookies(request) {
  const cookieHeader = request.headers.get('Cookie') || '';
  const cookies = {};
  cookieHeader.split(';').forEach((cookie) => {
    const [name, ...rest] = cookie.trim().split('=');
    if (name) cookies[name] = rest.join('=');
  });
  return cookies;
}

/**
 * @param {string} name
 * @param {string} value
 * @param {object} options
 * @returns {string}
 */
export function createCookie(name, value, options = {}) {
  const parts = [`${name}=${value}`];
  if (options.maxAge) parts.push(`Max-Age=${options.maxAge}`);
  if (options.path) parts.push(`Path=${options.path}`);
  if (options.domain) parts.push(`Domain=${options.domain}`);
  if (options.secure) parts.push('Secure');
  if (options.httpOnly) parts.push('HttpOnly');
  if (options.sameSite) parts.push(`SameSite=${options.sameSite}`);
  return parts.join('; ');
}

/**
 * The session token: the auth_token cookie, else an `Authorization: Bearer` header.
 * @param {Request} request
 * @returns {string|null}
 */
function getAuthToken(request) {
  const cookies = parseCookies(request);
  if (cookies.auth_token) return cookies.auth_token;

  // Check Authorization header (for staging/preview environments)
  const authHeader = request.headers.get('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.slice(7);
  }

  return null;
}

/**
 * Get authenticated user from request
 * @param {Request} request
 * @param {object} env - Worker environment
 * @returns {Promise<object|null>}
 */
export async function getAuthUser(request, env) {
  const token = getAuthToken(request);
  if (!token) return null;

  // The JWT alone isn't enough: the session row must still exist, so logout revokes it at once.
  const payload = await verifyJWT(token, env.JWT_SECRET);
  if (!payload) return null;

  const session = await env.AUTH_DB.prepare(
    "SELECT * FROM sessions WHERE id = ? AND expires_at > datetime('now')",
  )
    .bind(payload.sid)
    .first();
  if (!session) return null;

  const user = await env.AUTH_DB.prepare('SELECT * FROM users WHERE discord_id = ?')
    .bind(payload.sub)
    .first();
  // A ban takes effect on live sessions too, not only at the next login.
  if (!user || user.is_banned) return null;

  // Staging preview (lib/preview.js): act as the target. 'rank' keeps the real row; Task 3's
  // role lookups apply the rank.
  const preview = env.PREVIEW;
  if (preview?.kind === 'logged-out') return null;
  if (preview?.kind === 'member') {
    const target = await env.AUTH_DB.prepare('SELECT * FROM users WHERE discord_id = ?')
      .bind(preview.targetDiscordId)
      .first();
    return target && !target.is_banned ? target : null;
  }
  return user;
}

/**
 * Permission names a role grants.
 * @param {object} env
 * @param {string} roleId
 * @returns {Promise<string[]>}
 */
export async function getRolePermissions(env, roleId) {
  const result = await env.AUTH_DB.prepare(
    'SELECT p.name FROM rbac_permissions p JOIN rbac_role_permissions rp ON p.id = rp.permission_id WHERE rp.role_id = ?',
  )
    .bind(roleId)
    .all();
  return (result.results || []).map((r) => r.name);
}

/**
 * Grant ceiling for user and role administration. Env super-admins may do anything; anyone
 * else may only act on users whose permissions are a subset of their own (never an env
 * super-admin), and may only grant or remove a role whose permissions they already hold.
 *
 * @param {object} env
 * @param {string} actorDiscordId
 * @param {string} targetDiscordId
 * @param {string|null} [roleId]
 * @returns {Promise<boolean>}
 */
export async function canActOnUser(env, actorDiscordId, targetDiscordId, roleId = null) {
  if (isSuperAdmin(actorDiscordId, env)) return true;
  if (isSuperAdmin(targetDiscordId, env)) return false;
  const mine = new Set(await getUserPermissions(actorDiscordId, env));
  const theirs = await getUserPermissions(targetDiscordId, env);
  if (!theirs.every((p) => mine.has(p))) return false;
  if (!roleId) return true;
  return (await getRolePermissions(env, roleId)).every((p) => mine.has(p));
}

/**
 * The staging rank preview in force for this id: only the previewing admin's own lookups follow it.
 * @returns {{roleIds:string[]}|null}
 */
function previewRank(discordId, env) {
  const p = env.PREVIEW;
  return p?.kind === 'rank' && p.realDiscordId === discordId ? p : null;
}

/** SQL `?,?,..` list for binding a role id array. */
const marks = (ids) => ids.map(() => '?').join(',');

/**
 * True for Discord ids listed in the SUPER_ADMIN_IDS secret.
 * @param {string} discordId
 * @param {object} env
 * @returns {boolean}
 */
export function isSuperAdmin(discordId, env) {
  if (previewRank(discordId, env)) return false;
  const adminIds = (env.SUPER_ADMIN_IDS || '').split(',').map((id) => id.trim());
  return adminIds.includes(discordId);
}

/**
 * @param {string} discordId
 * @param {object} env
 * @returns {Promise<string[]>}
 */
export async function getUserPermissions(discordId, env) {
  const preview = previewRank(discordId, env);
  if (preview) {
    const built = await env.AUTH_DB.prepare(
      `SELECT DISTINCT p.name FROM rbac_permissions p
       JOIN rbac_role_permissions rp ON p.id = rp.permission_id
       WHERE rp.role_id IN (${marks(preview.roleIds)})`,
    )
      .bind(...preview.roleIds)
      .all();
    return (built.results || []).map((r) => r.name);
  }
  if (isSuperAdmin(discordId, env)) {
    const allPerms = await env.AUTH_DB.prepare('SELECT name FROM rbac_permissions').all();
    return (allPerms.results || []).map((p) => p.name);
  }

  const result = await env.AUTH_DB.prepare(
    `
    SELECT DISTINCT p.name 
    FROM rbac_permissions p
    JOIN rbac_role_permissions rp ON p.id = rp.permission_id
    JOIN rbac_user_roles ur ON rp.role_id = ur.role_id
    JOIN rbac_roles r ON r.id = ur.role_id
    WHERE ur.discord_id = ?
  `,
  )
    .bind(discordId)
    .all();

  return (result.results || []).map((r) => r.name);
}

/**
 * @param {string} discordId
 * @param {object} env
 * @returns {Promise<object[]>}
 */
export async function getUserRoles(discordId, env) {
  const preview = previewRank(discordId, env);
  if (preview) {
    const built = await env.AUTH_DB.prepare(
      `SELECT * FROM rbac_roles WHERE id IN (${marks(preview.roleIds)}) ORDER BY priority DESC`,
    )
      .bind(...preview.roleIds)
      .all();
    return built.results || [];
  }
  const result = await env.AUTH_DB.prepare(
    `
    SELECT r.* 
    FROM rbac_roles r
    JOIN rbac_user_roles ur ON r.id = ur.role_id
    WHERE ur.discord_id = ?
    ORDER BY r.priority DESC
  `,
  )
    .bind(discordId)
    .all();

  return result.results || [];
}

/**
 * Log activity (best-effort; never throws).
 * @param {string} discordId
 * @param {string} username
 * @param {string} action
 * @param {object|null} details
 * @param {Request|null} request - Optional; omit for cron/system actors
 * @param {object} env
 */
export async function logActivity(discordId, username, action, details, request, env) {
  try {
    if (!env?.AUTH_DB) return;
    await env.AUTH_DB.prepare(
      `
      INSERT INTO activity_logs (discord_id, discord_username, action, details, ip_address, user_agent)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
    )
      .bind(
        discordId != null ? String(discordId) : 'system',
        username != null ? String(username) : 'system',
        String(action || 'unknown').slice(0, 120),
        // Previewing: the row is under the target's id, so record who really acted.
        details || env.PREVIEW
          ? JSON.stringify({
              ...details,
              ...(env.PREVIEW && { preview_by: env.PREVIEW.realDiscordId }),
            })
          : null,
        request?.headers?.get?.('CF-Connecting-IP') || null,
        request?.headers?.get?.('User-Agent')?.substring(0, 255) || null,
      )
      .run();
  } catch (e) {
    console.error('Failed to log activity:', e);
  }
}

/**
 * Per-isolate rate-limit counters, keyed `${key}:${minute}`. Counting in the isolate keeps D1
 * writes off the request path; two writes per request measured over a second each on busy nights.
 *
 * @type {Map<string, { count: number }>}
 */
const rateCounters = new Map();

/** How often a key's running count is mirrored to D1, in requests. */
const RATE_PERSIST_EVERY = 10;

/**
 * Reads this minute's in-memory count without counting a request.
 *
 * @param {string} key
 * @param {number} limit
 * @returns {boolean} True when the caller has already used up the limit.
 */
export function isOverRateLimit(key, limit) {
  return (rateCounters.get(`${key}:${Math.floor(Date.now() / 60000)}`)?.count ?? 0) >= limit;
}

/**
 * Checks and records a request against the per-minute rate limit.
 *
 * Counting is per isolate, so a caller spread across N isolates can reach
 * roughly N x limit before being refused. That is a deliberate trade: the
 * limit exists to blunt abuse, and the strict version cost every legitimate
 * visitor two database writes. D1 is still updated in the background so the
 * rows remain useful for inspection.
 *
 * @param {string} key - Caller identity, usually the client IP.
 * @param {number} limit - Requests allowed per minute.
 * @param {object} env - Worker environment.
 * @param {ExecutionContext} [ctx] - When given, the D1 mirror runs in the background.
 * @returns {Promise<boolean>} False when the caller is over the limit.
 */
export async function checkRateLimit(key, limit, env, ctx) {
  const now = Date.now();
  const minute = Math.floor(now / 60000);
  const counterKey = `${key}:${minute}`;

  let entry = rateCounters.get(counterKey);
  if (!entry) {
    // Old minutes are dead weight; drop everything rather than walk the map.
    if (rateCounters.size > 10000) rateCounters.clear();
    entry = { count: 0 };
    rateCounters.set(counterKey, entry);
  }

  entry.count += 1;
  if (entry.count > limit) return false;

  // Mirror to D1 on first sight and every tenth request after it. Never
  // awaited: the answer above does not depend on it.
  if (entry.count === 1 || entry.count % RATE_PERSIST_EVERY === 0) {
    const write = env.AUTH_DB.prepare(
      `INSERT INTO rate_limits (key, count, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET count = excluded.count`,
    )
      .bind(`rate:${key}:${minute}`, entry.count, minute * 60000 + 60000)
      .run()
      .catch(() => undefined);

    if (ctx) ctx.waitUntil(write);
  }

  return true;
}

/**
 * Deletes expired rate-limit rows. Called from the cron, never per request.
 *
 * @param {object} env - Worker environment.
 * @returns {Promise<void>}
 */
export async function sweepRateLimits(env) {
  if (!env?.AUTH_DB) return;
  await env.AUTH_DB.prepare('DELETE FROM rate_limits WHERE expires_at < ?')
    .bind(Date.now())
    .run()
    .catch(() => undefined);
}

/**
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<{user: object, permissions: string[]} | {error: string, status: number}>}
 */
export async function requireAuth(request, env) {
  const user = await getAuthUser(request, env);
  if (!user) {
    return { error: 'Not authenticated', status: 401 };
  }

  const permissions = await getUserPermissions(user.discord_id, env);
  return { user, permissions };
}

/**
 * Super admins, or anyone holding one of `requiredPermissions`.
 * @param {object} user
 * @param {string[]} permissions
 * @param {object} env
 * @param {string[]} requiredPermissions - Any of these permissions grants access
 * @returns {{allowed: boolean}}
 */
export function requireAdmin(user, permissions, env, requiredPermissions = ['view_admin']) {
  if (isSuperAdmin(user.discord_id, env)) {
    return { allowed: true };
  }

  const hasPermission = requiredPermissions.some((p) => permissions.includes(p));
  return { allowed: hasPermission };
}

export { JWT_EXPIRY };
