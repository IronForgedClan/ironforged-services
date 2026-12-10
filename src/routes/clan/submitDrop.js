/**
 * The site's notable-drop submit form.
 * - POST /clan/seasonal-event/submit-drop: signed in
 */

import { json, error } from '../../utils/response.js';
import { getAuthUser } from '../../utils/auth.js';
import {
  catalogAllowsDrop,
  submitSeasonalDrop,
  validateScreenshot,
} from '../../lib/seasonalDropSubmit.js';
import { resolveSubmitCatalog } from '../../lib/dropCatalog.js';
import { loadDropInboxConfig } from '../../lib/dropInboxConfig.js';

/** Drop submit route. Returns null when no route here matches. */
export async function handleSubmitDropRoutes(request, env, url, ctx) {
  const { method } = request;
  const db = env.EVENT_TRACK_DB;

  // POST /clan/seasonal-event/submit-drop — website notable-drop submit. Catalog and
  // relay URLs come from D1 (`drop_catalog` and the `drop_inbox.*` config keys).
  if (method === 'POST' && url.pathname === '/clan/seasonal-event/submit-drop') {
    const user = await getAuthUser(request, env);
    if (!user) return error('Not authenticated', 401);

    const inboxConfig = await loadDropInboxConfig(db);

    let form;
    try {
      form = await request.formData();
    } catch {
      return error('Expected multipart/form-data with a screenshot', 400);
    }

    const boss = String(form.get('boss') || '').trim();
    const item = String(form.get('item') || '').trim();
    const notes = String(form.get('notes') || '').trim();
    const screenshot = form.get('screenshot');

    if (!boss) return error('boss is required', 400);
    if (!item) return error('item is required', 400);
    const screenshotError = validateScreenshot(screenshot, { requireImageType: true });
    if (screenshotError) return error(screenshotError, screenshotError.includes('8MB') ? 413 : 400);

    const submittedBy = user.username
      ? `${user.username} (${user.discord_id})`
      : String(user.discord_id || 'unknown');
    const member = await db
      .prepare('SELECT rsn FROM clan_members WHERE discord_id = ?')
      .bind(user.discord_id)
      .first()
      .catch(() => null);
    const submitterRsn = String(member?.rsn || user.rsn || user.username || '').trim();

    const liveCatalog = await resolveSubmitCatalog(db);
    if (!liveCatalog.items.length) {
      return error('Drop catalog is unavailable', 503);
    }
    if (!catalogAllowsDrop(liveCatalog.items, boss, item)) {
      return error('boss/item is not in the drop catalog', 400);
    }

    const result = await submitSeasonalDrop(env, db, {
      inboxConfig,
      boss,
      item,
      notes,
      screenshot,
      submitterRsn,
      submittedBy,
      submittedByDiscordId: String(user.discord_id || ''),
      teamLabel: 'Unassigned',
      source: 'web',
      ctx,
    });
    return json(result.body, result.status);
  }

  return null;
}
