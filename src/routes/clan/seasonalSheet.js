/**
 * Reads the seasonal event's event_config Google Sheet tab and overlays it on the D1 event row.
 * Used by GET /clan/seasonal-event/config (seasonalAdmin.js); no routes here.
 */

import {
  fetchSheetCsvText,
  parseCsvRows,
  normalizeHeaderName,
  parseLooseDateToIso,
  toSheetBoolean,
  parseSheetJsonArray,
  pickFirstNonEmpty,
  parseNumberish,
} from './sheets.js';

/**
 * Overlays the manually-maintained sheet event config on top of the D1 event row so the sheet is
 * the runtime source of truth. Only non-empty sheet values override; ISO date fields win over the
 * loose string variants, and repeat-diminishing rules are re-serialized to the JSON column.
 *
 * @param {object|null} event D1 event row.
 * @param {object|null} sheetConfig Parsed sheet event config (null returns a shallow event copy).
 * @returns {object|null} Merged event object, or null when no event was supplied.
 */
export function mergeEventWithSheetRuntime(event, sheetConfig) {
  if (!event) return null;
  if (!sheetConfig) return { ...event };
  const merged = { ...event };
  const applyString = (key, value) => {
    const v = String(value || '').trim();
    if (v) merged[key] = v;
  };
  const applyNumber = (key, value) => {
    // Only override when the sheet actually provides a value. Without the null/'' guard,
    // Number(null) === 0 would clobber the D1 value with 0 for any config key the sheet omits
    // (e.g. a sheet with no captains_per_team row).
    if (value == null || value === '') return;
    const n = Number(value);
    if (Number.isFinite(n)) merged[key] = n;
  };
  const applyBoolAsInt = (key, value) => {
    const b = toSheetBoolean(value);
    if (b == null) return;
    merged[key] = b ? 1 : 0;
  };

  applyString('id', sheetConfig.event_id);
  applyString('name', sheetConfig.event_name);
  applyString('status', sheetConfig.status);
  applyString('plugin_keyword', sheetConfig.plugin_keyword);

  // Sheet event_start is often date-only (`7-17-26` → midnight UTC), which reads as the prior
  // evening in Pacific. Prefer a timed D1 start on the same calendar day when the sheet has no time.
  if (sheetConfig.event_start_iso) {
    const sheetStart = String(sheetConfig.event_start_iso);
    const dbStart = String(event.starts_at || '');
    const sheetMidnightUtc = /T00:00:00(\.0+)?Z$/i.test(sheetStart);
    const dbTimed = Boolean(dbStart) && !/T00:00:00(\.0+)?Z$/i.test(dbStart);
    const sameUtcDay = dbTimed && sheetStart.slice(0, 10) === dbStart.slice(0, 10);
    if (!(sheetMidnightUtc && sameUtcDay)) merged.starts_at = sheetStart;
  } else {
    applyString('starts_at', sheetConfig.event_start);
  }
  // Prefer a recorded D1 finish once the event has actually ended. The sheet's event_end often
  // stays at the planned calendar close (e.g. 7-31) after the event finishes early — don't push the
  // runtime end back into the future and erase the real finish timestamp.
  if (sheetConfig.event_end_iso) {
    const sheetEndMs = Date.parse(sheetConfig.event_end_iso);
    const dbEndMs = Date.parse(String(event.ends_at || ''));
    const keepDbFinish =
      Number.isFinite(dbEndMs) &&
      dbEndMs <= Date.now() &&
      Number.isFinite(sheetEndMs) &&
      sheetEndMs > Date.now();
    if (!keepDbFinish) merged.ends_at = sheetConfig.event_end_iso;
  } else {
    applyString('ends_at', sheetConfig.event_end);
  }

  applyNumber('captains_per_team', sheetConfig.captains_per_team);
  applyNumber('daily_damage_cap_per_player', sheetConfig.daily_damage_cap_per_player);
  applyNumber('greenlog_default_bonus_damage', sheetConfig.greenlog_default_bonus_damage);
  applyBoolAsInt('enable_greenlog_bonus', sheetConfig.enable_greenlog_bonus);

  if (Array.isArray(sheetConfig.repeat_diminishing)) {
    merged.repeat_diminishing_json = JSON.stringify(sheetConfig.repeat_diminishing);
  }
  return merged;
}

/**
 * Normalizes one event-config sheet row (or key/value object) into the canonical event config
 * shape, resolving each field from several accepted header aliases and coercing dates/numbers/bools.
 *
 * @param {Record<string, any>} row Raw sheet row keyed by normalized header names.
 * @returns {object|null} Canonical config object, or null for a non-object input.
 */
function parseSheetEventConfigRow(row) {
  if (!row || typeof row !== 'object') return null;
  const eventId = String(pickFirstNonEmpty(row, ['event_id', 'eventid', 'id']) || '').trim();
  const eventName = String(pickFirstNonEmpty(row, ['event_name', 'name']) || '').trim();
  const eventPassphrase = String(
    pickFirstNonEmpty(row, [
      'event_passphrase',
      'passphrase',
      'eventpassphrase',
      'plugin_passphrase',
    ]) || '',
  ).trim();
  const eventStartRaw = pickFirstNonEmpty(row, ['event_start', 'starts_at', 'start', 'start_date']);
  const eventEndRaw = pickFirstNonEmpty(row, ['event_end', 'ends_at', 'end', 'end_date']);
  const status = String(pickFirstNonEmpty(row, ['status', 'event_status']) || '').trim();
  const pluginKeyword = String(
    pickFirstNonEmpty(row, ['plugin_keyword', 'pluginkeyword']) || '',
  ).trim();
  const sheetTabPluginSubmissions = String(
    pickFirstNonEmpty(row, [
      'sheet_tab_plugin_submissions',
      'plugin_submissions_tab',
      'submissions_plugin_tab',
    ]) || '',
  ).trim();
  const sheetTabManualSubmissions = String(
    pickFirstNonEmpty(row, [
      'sheet_tab_manual_submissions',
      'manual_submissions_tab',
      'submissions_manual_tab',
    ]) || '',
  ).trim();
  const sheetTabScoreboard = String(
    pickFirstNonEmpty(row, ['sheet_tab_scoreboard', 'scoreboard_tab']) || '',
  ).trim();
  const sheetTabEventConfig = String(
    pickFirstNonEmpty(row, ['sheet_tab_event_config', 'event_config_tab']) || '',
  ).trim();
  const sheetWriteSecret = String(
    pickFirstNonEmpty(row, ['sheet_write_secret', 'webhook_secret', 'write_secret', 'secret']) ||
      '',
  ).trim();
  const repeatDiminishing = parseSheetJsonArray(
    pickFirstNonEmpty(row, [
      'repeat_diminishing_json',
      'repeat_diminishing',
      'repeat_rules_json',
      'repeat_rules',
    ]),
  );
  const enableGreenlogBonusRaw = pickFirstNonEmpty(row, [
    'enable_greenlog_bonus',
    'greenlog_enabled',
    'greenlog_bonus_enabled',
  ]);
  return {
    event_id: eventId || null,
    event_name: eventName || null,
    event_passphrase: eventPassphrase || null,
    event_start: String(eventStartRaw || '').trim() || null,
    event_end: String(eventEndRaw || '').trim() || null,
    event_start_iso: parseLooseDateToIso(eventStartRaw),
    event_end_iso: parseLooseDateToIso(eventEndRaw),
    status: status || null,
    plugin_keyword: pluginKeyword || null,
    sheet_tab_plugin_submissions: sheetTabPluginSubmissions || null,
    sheet_tab_manual_submissions: sheetTabManualSubmissions || null,
    sheet_tab_scoreboard: sheetTabScoreboard || null,
    sheet_tab_event_config: sheetTabEventConfig || null,
    sheet_write_secret: sheetWriteSecret || null,
    captains_per_team: parseNumberish(
      pickFirstNonEmpty(row, ['captains_per_team', 'team_captains', 'captains']),
    ),
    daily_damage_cap_per_player: parseNumberish(
      pickFirstNonEmpty(row, [
        'daily_damage_cap_per_player',
        'daily_cap_per_player',
        'daily_damage_cap',
      ]),
    ),
    greenlog_default_bonus_damage: parseNumberish(
      pickFirstNonEmpty(row, [
        'greenlog_default_bonus_damage',
        'greenlog_bonus_damage',
        'default_greenlog_bonus',
      ]),
    ),
    enable_greenlog_bonus:
      enableGreenlogBonusRaw == null ? null : toSheetBoolean(enableGreenlogBonusRaw),
    repeat_diminishing: repeatDiminishing,
  };
}

/**
 * Loads the event config from the sheet, probing a list of likely tab names (configured name plus
 * common aliases) in both table and key/value layouts. Prefers a candidate that carries an event
 * passphrase; otherwise returns the first usable candidate found.
 *
 * @param {object} event Active seasonal event row (provides sheet_id / configured tab name / id).
 * @returns {Promise<object|null>} Parsed sheet event config, or null when none is readable.
 */
export async function fetchSheetEventConfig(event) {
  const configuredTab =
    String(event?.sheet_tab_event_config || 'event_config').trim() || 'event_config';
  const tabCandidates = Array.from(
    new Set([
      configuredTab,
      'event_config',
      'event config',
      'eventconfig',
      'config',
      'configuration',
      'settings',
      'event_settings',
      'event settings',
      'seasonal_config',
      'seasonal config',
      'seasonal_event_config',
      'seasonal event config',
      'seasonal-event-config',
    ]),
  );
  const targetEventId = String(event?.id || '').trim();
  let fallbackConfig = null;

  for (const tab of tabCandidates) {
    const rows = await fetchSheetTabObjects(event, tab).catch(() => []);
    if (Array.isArray(rows) && rows.length > 0) {
      const parsed = rows.map(parseSheetEventConfigRow).filter(Boolean);
      const exact = parsed.find(
        (r) => r.event_id && targetEventId && String(r.event_id) === targetEventId,
      );
      const candidate = exact || parsed[0] || null;
      if (candidate?.event_passphrase) return candidate;
      if (!fallbackConfig && candidate) fallbackConfig = candidate;
    }

    const keyValue = await fetchSheetEventConfigFromKeyValueTab(event, tab).catch(() => null);
    if (keyValue?.event_passphrase) return keyValue;
    if (!fallbackConfig && keyValue) fallbackConfig = keyValue;
  }
  return fallbackConfig;
}

/**
 * Reads an event-config tab laid out as key/value pairs (config keys in column A, values in
 * column B) rather than a header table. Requires at least two recognized config keys with values
 * before treating the tab as a valid key/value config, to avoid misreading arbitrary tabs.
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @param {string} tabName Sheet tab to read.
 * @returns {Promise<object|null>} Parsed config, or null when the tab isn't a config key/value tab.
 */
async function fetchSheetEventConfigFromKeyValueTab(event, tabName) {
  const sheetId = String(event?.sheet_id || '').trim();
  if (!sheetId) return null;
  const sheetTab = String(tabName || '').trim();
  if (!sheetTab) return null;

  const csvUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetTab)}`;
  let csv;
  try {
    csv = await fetchSheetCsvText(csvUrl);
  } catch {
    return null;
  }
  const rows = parseCsvRows(csv);
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const knownKeys = new Set([
    'event_id',
    'event_name',
    'event_passphrase',
    'passphrase',
    'event_start',
    'event_end',
    'starts_at',
    'ends_at',
    'status',
    'plugin_keyword',
    'sheet_tab_plugin_submissions',
    'sheet_tab_manual_submissions',
    'sheet_tab_scoreboard',
    'sheet_tab_event_config',
    'sheet_write_secret',
    'webhook_secret',
    'write_secret',
    'secret',
    'captains_per_team',
    'daily_damage_cap_per_player',
    'greenlog_default_bonus_damage',
    'enable_greenlog_bonus',
    'repeat_diminishing_json',
    'repeat_diminishing',
  ]);
  let keyValueLikeRows = 0;
  for (const row of rows) {
    const key = normalizeHeaderName(row?.[0]);
    const value = String(row?.[1] || '').trim();
    if (knownKeys.has(key) && value) keyValueLikeRows++;
  }
  if (keyValueLikeRows < 2) return null;

  const obj = {};
  for (const row of rows) {
    const key = normalizeHeaderName(row?.[0]);
    if (!key) continue;
    obj[key] = String(row?.[1] || '').trim();
  }
  return parseSheetEventConfigRow(obj);
}

/**
 * Fetches a sheet tab via gviz CSV and maps each data row to an object keyed by normalized header
 * names. This is the generic reader that most sheet helpers build on.
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @param {string} tabName Sheet tab to read.
 * @returns {Promise<Array<Record<string, string>>>} Row objects (empty on missing config/data).
 */
async function fetchSheetTabObjects(event, tabName) {
  const sheetId = String(event?.sheet_id || '').trim();
  if (!sheetId) return [];
  const sheetTab = String(tabName || '').trim();
  if (!sheetTab) return [];
  // `headers=1` pins the header to exactly one row. Without it, gviz AUTO-DETECTS the header-row
  // count from column data types, and that heuristic can misfire on some tabs, collapsing the
  // entire tab into a single giant cell and returning zero
  // usable rows. Pinning it keeps parsing deterministic regardless of the data's type mix.
  const csvUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(sheetTab)}`;
  let csv;
  try {
    csv = await fetchSheetCsvText(csvUrl);
  } catch {
    return [];
  }
  const rows = parseCsvRows(csv);
  if (rows.length < 2) return [];
  const header = rows[0].map(normalizeHeaderName);
  return rows.slice(1).map((row) => {
    const obj = {};
    for (let i = 0; i < header.length; i++) obj[header[i]] = row[i];
    return obj;
  });
}
