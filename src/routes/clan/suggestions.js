/**
 * The site's Suggestion Box and its Discord webhook setting.
 * - POST /clan/suggestions: signed in
 * - GET|PUT /clan/app-config/suggestion-webhook: signed in + developer or super_admin role (or super admin)
 */

import { json, error } from '../../utils/response.js';
import { getAuthUser, getUserRoles, isSuperAdmin } from '../../utils/auth.js';
import { siteHosts } from '../../lib/siteDomain.js';

/** Suggestion box routes. Returns null when no route here matches. */
export async function handleSuggestionRoutes(request, env, url) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  // =========================================================================
  // SUGGESTION BOX
  // =========================================================================

  // POST /clan/suggestions - Member-submitted website suggestion.
  // Access: any authenticated member (the form lives behind login). The suggestion is archived to
  // D1 first (so a webhook outage never drops it) and then relayed to a Discord webhook when one is
  // configured via the Web Admin console. When `anonymous` is set, the submitter identity is stored
  // as null and shown as "Anonymous" in Discord.
  if (method === 'POST' && url.pathname === '/clan/suggestions') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    let body;
    try {
      body = await request.json();
    } catch {
      return error('Invalid JSON body', 400);
    }

    // Discord embed field values cap at 1024 chars; keep the stored message aligned so what we
    // archive matches what we post.
    const MAX_MESSAGE_LEN = 1024;
    const MAX_CATEGORY_LEN = 60;
    const message = String(body?.message || '').trim();
    if (!message) return error('Suggestion message is required', 400);
    if (message.length > MAX_MESSAGE_LEN) {
      return error(`Suggestion is too long (max ${MAX_MESSAGE_LEN} characters).`, 400);
    }
    const category =
      String(body?.category || '')
        .trim()
        .slice(0, MAX_CATEGORY_LEN) || 'Other';
    const isAnonymous = body?.anonymous === true;

    const submitterRsn = String(user.rsn || '').trim() || null;
    const submitterName = String(user.global_name || user.username || '').trim() || 'Unknown';

    const suggestionId = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    // Archive first (best-effort) so a webhook outage never loses the suggestion.
    try {
      await db
        .prepare(
          `INSERT INTO clan_suggestions (id, discord_id, rsn, category, message, is_anonymous, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .bind(
          suggestionId,
          isAnonymous ? null : String(user.discord_id),
          isAnonymous ? null : submitterRsn,
          category,
          message,
          isAnonymous ? 1 : 0,
          createdAt,
        )
        .run();
    } catch (archiveError) {
      console.warn(`Suggestion archive failed (non-fatal): ${String(archiveError).slice(0, 300)}`);
    }

    // Relay to Discord when a webhook is configured (Web Admin console). Non-fatal.
    const webhookRow = await db
      .prepare(`SELECT value FROM clan_app_config WHERE key = 'suggestion_discord_webhook_url'`)
      .first()
      .catch(() => null);
    const webhookUrl = String(webhookRow?.value || '').trim();
    if (webhookUrl) {
      const logoUrl = String(
        env.IRONFORGED_LOGO_URL || `https://${siteHosts(env).site}/ironforged-icon.gif`,
      ).trim();
      const submitterLabel = isAnonymous
        ? 'Anonymous'
        : submitterRsn
          ? `${submitterName} (${submitterRsn})`
          : submitterName;
      const embed = {
        title: 'New Website Suggestion',
        color: 0xf59e0b,
        author: { name: 'Iron Forged • Suggestion Box', ...(logoUrl ? { icon_url: logoUrl } : {}) },
        fields: [
          { name: 'Category', value: category.slice(0, 256) || 'Other', inline: true },
          { name: 'From', value: submitterLabel.slice(0, 256), inline: true },
          { name: 'Suggestion', value: message.slice(0, 1024), inline: false },
        ],
        footer: { text: `Suggestion ${suggestionId}`.slice(0, 2048) },
        timestamp: createdAt,
      };
      try {
        await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ embeds: [embed] }),
        });
      } catch (webhookError) {
        console.warn(
          `Suggestion webhook failed (non-fatal): ${String(webhookError).slice(0, 300)}`,
        );
      }
    }

    return json({ success: true, id: suggestionId });
  }

  // GET/PUT /clan/app-config/suggestion-webhook - Read/update the suggestion Discord webhook URL.
  // Access: Web Admin only (super admin, or the developer/super_admin role) to mirror the frontend
  // staff.web-admin gate. Stored in the generic clan_app_config key/value table.
  if (
    (method === 'GET' || method === 'PUT') &&
    url.pathname === '/clan/app-config/suggestion-webhook'
  ) {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);
    const roles = await getUserRoles(user.discord_id, env);
    const roleNames = new Set((roles || []).map((r) => String(r.name || '').toLowerCase()));
    const isWebAdmin =
      isSuperAdmin(user.discord_id, env) ||
      roleNames.has('developer') ||
      roleNames.has('super_admin');
    if (!isWebAdmin) return error('Forbidden', 403);

    const CONFIG_KEY = 'suggestion_discord_webhook_url';

    if (method === 'GET') {
      const row = await db
        .prepare('SELECT value FROM clan_app_config WHERE key = ?')
        .bind(CONFIG_KEY)
        .first()
        .catch(() => null);
      return json({ url: String(row?.value || '') });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return error('Invalid JSON body', 400);
    }
    const nextUrl = String(body?.url || '').trim();
    // Allow clearing (empty disables the relay). Otherwise require a plausible Discord webhook URL.
    if (
      nextUrl &&
      !/^https:\/\/(canary\.|ptb\.)?discord(app)?\.com\/api\/webhooks\//i.test(nextUrl)
    ) {
      return error('Enter a valid Discord webhook URL (or leave blank to disable).', 400);
    }
    await db
      .prepare(
        `INSERT INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      )
      .bind(CONFIG_KEY, nextUrl)
      .run();
    return json({ success: true, url: nextUrl });
  }

  return null;
}
