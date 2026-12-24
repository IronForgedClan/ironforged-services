/**
 * Drop inbox and plugin settings (passphrase, relay target, webhooks) kept in clan_app_config, so
 * notable drops don't depend on a seasonal event. Used by the plugin API, seasonal teams, clan
 * routes.
 */

import { ensureJsonCacheTable } from './d1JsonCache.js';

const DROP_INBOX_CONFIG_KEYS = {
  passphrase: 'drop_inbox.passphrase',
  target: 'drop_inbox.submission_target',
  discord: 'drop_inbox.discord_webhook_url',
  sheet: 'drop_inbox.sheet_webhook_url',
  api: 'drop_inbox.api_url',
  log: 'drop_inbox.log_webhook_url',
  keyword: 'drop_inbox.plugin_keyword',
  autoApprove: 'drop_inbox.auto_approve',
};

const DEFAULT_EVENT_ID = 'if_event_list_rl_v1';

/**
 * @param {object} patch
 * @returns {string|undefined}
 */
export function pickSeasonalEventId(patch) {
  if (!patch) return undefined;
  if (patch.seasonal_event_id != null) return String(patch.seasonal_event_id || '').trim();
  if (patch.plugin_keyword != null) return String(patch.plugin_keyword || '').trim();
  return undefined;
}

/**
 * @param {object} patch
 * @returns {string|undefined}
 */
export function pickSeasonalEventPassphrase(patch) {
  if (!patch) return undefined;
  if (patch.seasonal_event_passphrase != null) {
    return String(patch.seasonal_event_passphrase || '').trim();
  }
  if (patch.passphrase != null) return String(patch.passphrase || '').trim();
  return undefined;
}

/**
 * @param {unknown} raw
 * @returns {'discord'|'sheet'|'api'}
 */
export function normalizeDropRelayTarget(raw) {
  const value = String(raw || '')
    .trim()
    .toLowerCase();
  return value === 'sheet' || value === 'api' ? value : 'discord';
}

/**
 * @param {D1Database} db
 * @param {string} key
 * @param {string} value
 * @returns {Promise<void>}
 */
async function writeConfig(db, key, value) {
  await db
    .prepare(
      'INSERT OR REPLACE INTO clan_app_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
    )
    .bind(key, String(value ?? ''))
    .run();
}

/**
 * One-time copy of relay URLs from the last seasonal_events row, if inbox
 * config has never been written. Does not read Google Sheets.
 *
 * @param {D1Database} db
 * @returns {Promise<void>}
 */
async function migrateFromSeasonalEvent(db) {
  const existing = await db
    .prepare('SELECT key FROM clan_app_config WHERE key = ?')
    .bind(DROP_INBOX_CONFIG_KEYS.target)
    .first();
  if (existing) return;

  const event = await db
    .prepare(
      `SELECT * FROM seasonal_events
       ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
    )
    .first()
    .catch(() => null);

  await writeConfig(
    db,
    DROP_INBOX_CONFIG_KEYS.target,
    normalizeDropRelayTarget(event?.seasonal_submission_target),
  );
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.discord, event?.drop_discord_webhook_url || '');
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.sheet, event?.drop_sheet_webhook_url || '');
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.api, event?.drop_api_url || '');
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.log, event?.drop_log_webhook_url || '');
  await writeConfig(
    db,
    DROP_INBOX_CONFIG_KEYS.keyword,
    String(event?.plugin_keyword || DEFAULT_EVENT_ID).trim() || DEFAULT_EVENT_ID,
  );
}

/**
 * @param {D1Database} db
 * @returns {Promise<{
 *   passphrase: string,
 *   submission_target: 'discord'|'sheet'|'api',
 *   discord_webhook_url: string,
 *   sheet_webhook_url: string,
 *   api_url: string,
 *   log_webhook_url: string,
 *   plugin_keyword: string,
 *   seasonal_event_id: string,
 *   seasonal_event_passphrase: string,
 *   auto_approve: boolean,
 * }>}
 */
export async function loadDropInboxConfig(db) {
  await ensureJsonCacheTable(db);
  await migrateFromSeasonalEvent(db);
  const rows = await db
    .prepare("SELECT key, value FROM clan_app_config WHERE key LIKE 'drop_inbox.%'")
    .all();
  const map = Object.fromEntries((rows?.results || []).map((row) => [row.key, row.value]));
  return {
    passphrase: String(map[DROP_INBOX_CONFIG_KEYS.passphrase] || '').trim(),
    submission_target: normalizeDropRelayTarget(map[DROP_INBOX_CONFIG_KEYS.target]),
    discord_webhook_url: String(map[DROP_INBOX_CONFIG_KEYS.discord] || '').trim(),
    sheet_webhook_url: String(map[DROP_INBOX_CONFIG_KEYS.sheet] || '').trim(),
    api_url: String(map[DROP_INBOX_CONFIG_KEYS.api] || '').trim(),
    log_webhook_url: String(map[DROP_INBOX_CONFIG_KEYS.log] || '').trim(),
    plugin_keyword:
      String(map[DROP_INBOX_CONFIG_KEYS.keyword] || DEFAULT_EVENT_ID).trim() || DEFAULT_EVENT_ID,
    seasonal_event_id:
      String(map[DROP_INBOX_CONFIG_KEYS.keyword] || DEFAULT_EVENT_ID).trim() || DEFAULT_EVENT_ID,
    seasonal_event_passphrase: String(map[DROP_INBOX_CONFIG_KEYS.passphrase] || '').trim(),
    // Off unless staff turn it on: Claude approving Delve claims by itself (lib/submissionCheck.js).
    auto_approve: map[DROP_INBOX_CONFIG_KEYS.autoApprove] === '1',
  };
}

/**
 * @param {D1Database} db
 * @param {object} patch
 * @returns {Promise<object>}
 */
export async function saveDropInboxConfig(db, patch) {
  await ensureJsonCacheTable(db);
  const current = await loadDropInboxConfig(db);
  const nextEventId = pickSeasonalEventId(patch);
  const nextPassphrase = pickSeasonalEventPassphrase(patch);
  const next = {
    ...current,
    submission_target: normalizeDropRelayTarget(
      patch.submission_target != null ? patch.submission_target : current.submission_target,
    ),
    discord_webhook_url:
      patch.discord_webhook_url != null
        ? String(patch.discord_webhook_url || '').trim()
        : current.discord_webhook_url,
    sheet_webhook_url:
      patch.sheet_webhook_url != null
        ? String(patch.sheet_webhook_url || '').trim()
        : current.sheet_webhook_url,
    api_url: patch.api_url != null ? String(patch.api_url || '').trim() : current.api_url,
    log_webhook_url:
      patch.log_webhook_url != null
        ? String(patch.log_webhook_url || '').trim()
        : current.log_webhook_url,
    plugin_keyword: nextEventId != null ? nextEventId || DEFAULT_EVENT_ID : current.plugin_keyword,
    passphrase: nextPassphrase != null ? nextPassphrase : current.passphrase,
    auto_approve: patch.auto_approve != null ? Boolean(patch.auto_approve) : current.auto_approve,
  };
  next.seasonal_event_id = next.plugin_keyword;
  next.seasonal_event_passphrase = next.passphrase;
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.target, next.submission_target);
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.discord, next.discord_webhook_url);
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.sheet, next.sheet_webhook_url);
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.api, next.api_url);
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.log, next.log_webhook_url);
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.keyword, next.plugin_keyword);
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.passphrase, next.passphrase);
  await writeConfig(db, DROP_INBOX_CONFIG_KEYS.autoApprove, next.auto_approve ? '1' : '0');
  return next;
}
