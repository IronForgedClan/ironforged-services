/**
 * Unified audit helpers on top of AUTH_DB.activity_logs / logActivity.
 * Best-effort only — never fail the caller because audit insert failed.
 */

import { logActivity } from '../utils/auth.js';
import { recordCron } from './metrics.js';

/** Client beacon actions accepted by POST /auth/audit (staff tools with no server write). */
export const CLIENT_AUDIT_ACTIONS = new Set([
  'mention_maker_open',
  'mention_maker_copy',
  'infographic_maker_open',
  'infographic_maker_export',
  'event_parser_open',
  'event_parser_extract',
  'event_parser_copy',
  'drop_inbox_open',
]);

/**
 * Audit a signed-in user's action.
 *
 * @param {object} env
 * @param {{ discord_id?: string, username?: string, global_name?: string }|null} user
 * @param {string} action
 * @param {object|null} [details]
 * @param {Request|null} [request]
 */
export async function auditUser(env, user, action, details = null, request = null) {
  if (!user?.discord_id || !action) return;
  const username = user.global_name || user.username || user.discord_id;
  await logActivity(user.discord_id, username, action, details, request, env);
}

/**
 * Audit a system/cron/service actor.
 *
 * @param {object} env
 * @param {string} action
 * @param {object|null} [details]
 * @param {{ discordId?: string, username?: string }} [actor]
 */
export async function auditSystem(env, action, details = null, actor = {}) {
  await logActivity(
    actor.discordId || 'system',
    actor.username || 'system',
    action,
    details,
    null,
    env,
  );
}

/**
 * Shrink cron payloads before persisting (counts / flags only).
 *
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
function sanitizeCronDetails(value, depth = 0) {
  if (value == null) return value;
  if (depth > 3) return '[truncated]';
  if (typeof value === 'string') return value.slice(0, 300);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    if (value.length > 20) {
      return {
        length: value.length,
        sample: value.slice(0, 5).map((v) => sanitizeCronDetails(v, depth + 1)),
      };
    }
    return value.map((v) => sanitizeCronDetails(v, depth + 1));
  }
  if (typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, nested] of Object.entries(value)) {
      if (/secret|token|key|password|authorization/i.test(key)) continue;
      out[key] = sanitizeCronDetails(nested, depth + 1);
    }
    return out;
  }
  return String(value).slice(0, 120);
}

/**
 * Whether a cron result is worth writing (changes or failures only — not idle ticks).
 *
 * @param {string} job
 * @param {unknown} result
 * @returns {boolean}
 */
export function shouldAuditCronResult(job, result) {
  if (result == null) return false;
  if (typeof result !== 'object') return true;
  const r = /** @type {Record<string, any>} */ (result);
  if (r.error) return true;
  if (r.skipped === true) return false;

  if (job === 'sheet_mirror') {
    return Number(r.refreshed || 0) > 0 || Number(r.pruned || 0) > 0;
  }
  if (job === 'seasonal_analytics') {
    return Boolean(r.recomputed);
  }
  if (job === 'attendance_name_sync') {
    return (
      Number(r.applied?.length || 0) > 0 ||
      Number(r.errors?.length || 0) > 0 ||
      Boolean(r.error)
    );
  }
  if (job === 'ironforged_mirror') {
    const members = r.members || {};
    const scores = r.scores || {};
    const breakdowns = r.breakdowns || {};
    const ingots = r.ingots || {};
    const membership = r.membership || {};
    return (
      Number(members.upserted || 0) > 0 ||
      Number(members.pruned || 0) > 0 ||
      Number(scores.synced || 0) > 0 ||
      Number(scores.failed || 0) > 0 ||
      Number(breakdowns.synced || 0) > 0 ||
      Number(breakdowns.failed || 0) > 0 ||
      Number(ingots.synced || 0) > 0 ||
      Number(ingots.failed || 0) > 0 ||
      Number(membership.upsertedUsers || 0) > 0 ||
      Number(membership.rolesAdded || 0) > 0 ||
      Number(membership.rolesRemoved || 0) > 0 ||
      Number(membership.deactivated || 0) > 0 ||
      Boolean(members.error || scores.error || membership.error)
    );
  }
  if (job === 'clan_xp_race') {
    return (
      Number(r.synced || r.fetched || r.updated || r.published || r.errors || 0) > 0 ||
      Boolean(r.error) ||
      r.done === true
    );
  }
  // Unknown job: log non-skip results.
  return true;
}

/**
 * Run a cron fn and audit only on change/failure.
 *
 * @param {object} env
 * @param {string} job
 * @param {() => Promise<unknown>} fn
 */
export async function runAuditedCron(env, job, fn) {
  const started = Date.now();
  try {
    const result = await fn();
    recordCron(job, result, Date.now() - started);
    if (shouldAuditCronResult(job, result)) {
      await auditSystem(env, `cron_${job}`, sanitizeCronDetails(result));
    }
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordCron(job, { error: message }, Date.now() - started);
    await auditSystem(env, `cron_${job}`, { error: message.slice(0, 500) });
    console.error(`[cron:${job}]`, err);
    return { error: message };
  }
}
