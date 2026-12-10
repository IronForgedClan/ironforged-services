/**
 * Plugin notable-drop API for routes/publicApi.js: the catalog snapshot (GET /plugins/seasonal) and
 * drop submit with its auth (POST /plugins/seasonal/drops). Independent of seasonal_events.
 */

import { getAuthUser } from '../utils/auth.js';
import { resolveSubmitCatalog, toPluginCatalogRow } from './dropCatalog.js';
import { loadDropInboxConfig } from './dropInboxConfig.js';
import {
  catalogAllowsDrop,
  MAX_NOTES_CHARS,
  parsePluginData,
  submitSeasonalDrop,
  timingSafeEqualString,
  validateScreenshot,
} from './seasonalDropSubmit.js';

/**
 * @param {object} env
 * @returns {Promise<{
 *   ok: true,
 *   event: object,
 *   catalog: object[],
 *   passphrase_required: boolean,
 *   accepting_submissions: boolean,
 * }>}
 */
export async function getPublicSeasonalSnapshot(env) {
  const db = env.EVENT_TRACK_DB;
  const [config, liveCatalog] = await Promise.all([
    loadDropInboxConfig(db),
    resolveSubmitCatalog(db),
  ]);
  const catalog = liveCatalog.items;

  const catalogRows = (catalog || []).map(toPluginCatalogRow);

  return {
    ok: true,
    // No event id here: it doubles as the key for GET /plugins/seasonal/teams, so it is handed out by staff only.
    event: {
      name: 'Notable Drops',
      status: 'active',
      event_ended: false,
    },
    catalog: catalogRows,
    accepting_submissions: catalogRows.length > 0,
    passphrase_required: Boolean(config.passphrase || config.seasonal_event_passphrase),
  };
}

/**
 * Authenticate a plugin submit: inbox passphrase (primary) or Discord Bearer JWT.
 *
 * @param {Request} request
 * @param {object} env
 * @param {FormData} form
 * @param {{ passphrase?: string }} config
 * @returns {Promise<{ ok: true, rsn: string, submittedBy: string, discordId: string }|{ ok: false, status: number, error: string }>}
 */
async function authenticatePluginSubmit(request, env, form, config) {
  const configured = String(config?.passphrase || '').trim();
  const offered = String(
    form.get('seasonal_event_passphrase') ||
      form.get('passphrase') ||
      request.headers.get('X-Seasonal-Event-Passphrase') ||
      request.headers.get('X-Event-Passphrase') ||
      '',
  ).trim();

  if (configured && offered && timingSafeEqualString(configured, offered)) {
    const rsn = String(form.get('rsn') || '').trim();
    if (!rsn) return { ok: false, status: 400, error: 'rsn is required' };
    const client = String(form.get('client') || '').trim();
    return {
      ok: true,
      rsn,
      submittedBy: `plugin:${client || 'unknown'} (${rsn})`,
      discordId: '',
    };
  }

  const user = await getAuthUser(request, env).catch(() => null);
  if (user) {
    const member = await env.EVENT_TRACK_DB.prepare(
      'SELECT rsn FROM clan_members WHERE discord_id = ?',
    )
      .bind(user.discord_id)
      .first()
      .catch(() => null);
    // A session stands in for the passphrase only with the account's own linked RSN; it can't
    // pick another player's name. Unlinked sessions fall through to the passphrase check.
    const rsn = String(member?.rsn || user.rsn || '').trim();
    if (rsn)
      return {
        ok: true,
        rsn,
        submittedBy: user.username
          ? `${user.username} (${user.discord_id})`
          : String(user.discord_id || 'unknown'),
        discordId: String(user.discord_id || ''),
      };
  }

  if (!configured) {
    return { ok: false, status: 503, error: 'Plugin submissions are not configured' };
  }
  return { ok: false, status: 401, error: 'Invalid or missing Seasonal Event Passphrase' };
}

/**
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<{ status: number, body: object }>}
 */
export async function handlePluginSeasonalSubmit(request, env, ctx) {
  const db = env.EVENT_TRACK_DB;
  const config = await loadDropInboxConfig(db);

  let form;
  try {
    form = await request.formData();
  } catch {
    return { status: 400, body: { error: 'Expected multipart/form-data with a screenshot' } };
  }

  const auth = await authenticatePluginSubmit(request, env, form, config);
  if (!auth.ok) return { status: auth.status, body: { error: auth.error } };

  const liveCatalog = await resolveSubmitCatalog(db);

  const boss = String(form.get('boss') || '').trim();
  const item = String(form.get('item') || form.get('item_name') || '').trim();
  const itemName = String(form.get('item_name') || item).trim();
  const itemIdRaw = String(form.get('item_id') || '').trim();
  const clan = String(form.get('clan') || '').trim();
  const date = String(form.get('date') || '').trim();
  const time = String(form.get('time') || '').trim();
  const notes = String(form.get('notes') || '').trim();
  const client = String(form.get('client') || '').trim();
  const offeredEventId = String(form.get('seasonal_event_id') || form.get('event_id') || '').trim();
  const offeredEventPassphrase = String(
    form.get('EventPassphrase') ||
      form.get('event_passphrase') ||
      form.get('seasonal_event_passphrase') ||
      form.get('passphrase') ||
      '',
  ).trim();
  const screenshot = form.get('screenshot');

  if (!boss) return { status: 400, body: { error: 'boss is required' } };
  if (!item) return { status: 400, body: { error: 'item is required' } };
  if (notes.length > MAX_NOTES_CHARS) {
    return { status: 400, body: { error: `notes exceeds ${MAX_NOTES_CHARS} characters` } };
  }

  const shotError = validateScreenshot(screenshot, { requireImageType: true });
  if (shotError) {
    return { status: shotError.includes('8MB') ? 413 : 400, body: { error: shotError } };
  }

  let pluginData = null;
  try {
    pluginData = parsePluginData(form.get('data'));
  } catch (err) {
    return { status: 400, body: { error: err.message || 'invalid data' } };
  }

  const itemId = itemIdRaw && Number.isFinite(Number(itemIdRaw)) ? Number(itemIdRaw) : null;
  pluginData = {
    ...(pluginData && typeof pluginData === 'object' ? pluginData : {}),
    rsn: auth.rsn,
    clan: clan || null,
    boss,
    item_id: itemId,
    item_name: itemName || item,
    date: date || null,
    time: time || null,
    event_id: offeredEventId || null,
    event_passphrase: offeredEventPassphrase || null,
    seasonal_event_id: offeredEventId || config.seasonal_event_id || config.plugin_keyword || null,
    seasonal_event_passphrase: offeredEventPassphrase || null,
    screenshot: true,
  };

  const catalog = liveCatalog.items;
  if (!catalog.length) {
    return { status: 503, body: { error: 'Drop catalog is unavailable' } };
  }
  if (!catalogAllowsDrop(catalog, boss, item)) {
    return { status: 400, body: { error: 'boss/item is not in the drop catalog' } };
  }

  const result = await submitSeasonalDrop(env, db, {
    inboxConfig: config,
    boss,
    item: itemName || item,
    notes,
    screenshot,
    submitterRsn: auth.rsn,
    submittedBy: auth.submittedBy,
    submittedByDiscordId: auth.discordId,
    teamLabel: clan || 'Unassigned',
    source: 'plugin',
    client,
    pluginData,
    eventId: offeredEventId || config.seasonal_event_id || null,
    ctx,
  });
  return { status: result.status, body: result.body };
}
