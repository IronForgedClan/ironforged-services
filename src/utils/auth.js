/**
 * Session auth (JWT cookie or Bearer token → users row), RBAC lookups, the super-admin check, the
 * activity log and the D1 rate limiter. Used by index.js, most route files and lib/staffRank.js.
 */

import { verifyJWT } from './jwt.js';

const JWT_EXPIRY = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * Parse cookies from request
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
 * Create a cookie string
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
 * Get auth token from request (cookie or header)
 * @param {Request} request
 * @returns {string|null}
 */
function getAuthToken(request) {
  // Try cookie first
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

  // Validate the JWT locally, then confirm the session and user still exist. ironforged-services issues
  // and stores these sessions itself (see /auth/callback), so this is the sole auth path;
  // the legacy fallback to the retired auth-api worker has been removed.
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
  return user && !user.is_banned ? user : null;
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
 * Check if user is super admin
 * @param {string} discordId
 * @param {object} env
 * @returns {boolean}
 */
export function isSuperAdmin(discordId, env) {
  const adminIds = (env.SUPER_ADMIN_IDS || '').split(',').map((id) => id.trim());
  return adminIds.includes(discordId);
}

/**
 * Get user's permissions
 * @param {string} discordId
 * @param {object} env
 * @returns {Promise<string[]>}
 */
export async function getUserPermissions(discordId, env) {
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
 * Get user's roles
 * @param {string} discordId
 * @param {object} env
 * @returns {Promise<object[]>}
 */
export async function getUserRoles(discordId, env) {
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
        details ? JSON.stringify(details) : null,
        request?.headers?.get?.('CF-Connecting-IP') || null,
        request?.headers?.get?.('User-Agent')?.substring(0, 255) || null,
      )
      .run();
  } catch (e) {
    console.error('Failed to log activity:', e);
  }
}

/**
 * Check rate limit
 * @param {string} key
 * @param {number} limit - Requests per minute
 * @param {object} env
 * @returns {Promise<boolean>} - true if allowed
 */
/**
 * Per-isolate rate-limit counters, keyed `${key}:${minute}`.
 *
 * The previous implementation did two sequential D1 *writes* on every single
 * request — a `DELETE ... WHERE expires_at < ?` scan plus an upsert — which
 * measured at over a second per call and meant a busy seasonal night turned
 * into write contention on one table. Counting in the isolate keeps D1 off
 * the request path entirely.
 *
 * @type {Map<string, { count: number }>}
 */
const rateCounters = new Map();

/** How often a key's running count is mirrored to D1, in requests. */
const RATE_PERSIST_EVERY = 10;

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
 * Deletes expired rate-limit rows. Called from the cron; this used to run on
 * every request, which is what made the limiter the slowest thing in the API.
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
 * Require authentication middleware
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<{user: object, permissions: string[]} | Response>}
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
 * Require admin access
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
