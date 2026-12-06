/**
 * Readers for the seasonal event's Google Sheet tabs: scoreboard, event config, drop catalog, manual
 * roster, team submissions. Used by the seasonal route files in this folder; no routes here.
 */

import { normalizeRsnKey } from './shared.js';
import {
  fetchSheetCsvText,
  parseCsvRows,
  normalizeBool,
  normalizeHeaderName,
  parseLooseDateToIso,
  toSheetBoolean,
  parseSheetJsonArray,
  pickFirstNonEmpty,
  parseNumberish,
} from './sheets.js';

/**
 * Parses the single summary row of the scoreboard tab into the event's live HP/damage state.
 * Selects the row matching the event id (or the first row), and leaves team labels null when the
 * sheet cell is blank so callers can fall back to their configured labels.
 *
 * @param {string} csvText Raw CSV of the scoreboard tab (header + summary row).
 * @param {string} eventId Event id used to pick the matching row.
 * @returns {object|null} Parsed scoreboard state, or null when there is no data row.
 */
function parseSingleScoreboardRow(csvText, eventId) {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return null;
  const header = rows[0].map(normalizeHeaderName);
  const toObj = (row) => {
    const obj = {};
    for (let i = 0; i < header.length; i++) obj[header[i]] = row[i];
    return obj;
  };
  const candidates = rows.slice(1).map(toObj);
  const selected =
    candidates.find((r) => String(r.event_id || '').trim() === String(eventId || '').trim()) ||
    candidates[0];
  if (!selected) return null;

  const num = (v, fallback = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const slug = (v) =>
    String(v || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '_') || null;
  return {
    // Sheet-defined team identifiers (e.g. "molten"/"frost"). These drive the dynamic mapping to
    // the site's fixed team_a/team_b slots so a new season can rename teams without code changes.
    team_a_id: slug(selected.team_a_id),
    team_b_id: slug(selected.team_b_id),
    // Leave labels null when the sheet cell is blank so callers can fall back to the
    // D1/staff-configured team label. Returning 'Team A'/'Team B' here would be truthy and
    // permanently mask that fallback (this is why an unfilled team_b_label showed "Team B").
    team_a_label:
      String(selected.team_a_label || selected.team_a_name || selected.team_a || '').trim() || null,
    team_b_label:
      String(selected.team_b_label || selected.team_b_name || selected.team_b || '').trim() || null,
    // null (not a 1M default) when the scoreboard omits the column, so the runtime can fall back to
    // the D1-configured max instead of silently pinning the bar denominator to 1,000,000.
    titan_max_hp: Number(selected.titan_max_hp) > 0 ? Number(selected.titan_max_hp) : null,
    // Optional per-titan starting health. When present these let each titan have a distinct max;
    // when absent (null) the runtime falls back to titan_max_hp / the D1 value.
    team_a_starting_health:
      Number(selected.team_a_starting_health) > 0 ? Number(selected.team_a_starting_health) : null,
    team_b_starting_health:
      Number(selected.team_b_starting_health) > 0 ? Number(selected.team_b_starting_health) : null,
    team_a_hp: num(selected.team_a_hp, 1000000),
    team_b_hp: num(selected.team_b_hp, 1000000),
    team_a_damage: num(selected.team_a_damage, 0),
    team_b_damage: num(selected.team_b_damage, 0),
    winner: String(selected.winner || '').trim() || null,
    status: String(selected.status || '').trim() || null,
  };
}

/**
 * Map a sheet team identifier to the site's fixed team_a/team_b slot.
 *
 * Resolution order: the scoreboard's team_a_id/team_b_id columns first (authoritative, lets a
 * season rename teams freely), then built-in aliases for the common cases.
 *
 * @param {string} value Raw team id from a sheet row (e.g. "molten", "frost", "team_a").
 * @param {object|null} scoreboard Parsed scoreboard row carrying team_a_id/team_b_id, if available.
 * @returns {''|'team_a'|'team_b'} The resolved slot, or '' if it cannot be mapped.
 */
function mapSheetTeamId(value, scoreboard) {
  const raw = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  if (!raw) return '';
  if (scoreboard) {
    if (scoreboard.team_a_id && raw === scoreboard.team_a_id) return 'team_a';
    if (scoreboard.team_b_id && raw === scoreboard.team_b_id) return 'team_b';
  }
  if (['team_a', 'a', 'red', 'team_red', 'molten'].includes(raw)) return 'team_a';
  if (['team_b', 'b', 'blue', 'team_blue', 'frost'].includes(raw)) return 'team_b';
  return '';
}

/**
 * Read a team's drop submissions from the per-team sheet tab (submissions_team_a / submissions_team_b).
 *
 * The Google Sheet is the source of truth; this only reads. Each row is enriched with an item icon
 * resolved from the _resources tab (by item name). Rejected rows are dropped — only pending and
 * approved submissions surface to members.
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @param {'team_a'|'team_b'} teamSlot The site team slot to read.
 * @param {{byItemName: Map<string,string>}} resources Icon lookup built from the _resources tab.
 * @returns {Promise<Array<object>>} Normalized submission rows, newest-first is not guaranteed.
 */
export async function readTeamSheetSubmissions(event, teamSlot, resources) {
  const tab = teamSlot === 'team_a' ? 'submissions_team_a' : 'submissions_team_b';
  const rows = await fetchSheetTabObjects(event, tab).catch(() => []);
  return (
    (rows || [])
      .map((row) => {
        const playerRsn =
          String(pickFirstNonEmpty(row, ['player_rsn', 'rsn']) || '').trim() || null;
        const itemName =
          String(pickFirstNonEmpty(row, ['item_name', 'item', 'name']) || '').trim() || null;
        const bossKey = String(row.boss_key || '').trim() || null;
        const reviewedStatus = String(
          pickFirstNonEmpty(row, ['reviewed_status', 'approval_status', 'status']) || 'pending',
        )
          .trim()
          .toLowerCase();
        const itemImageUrl = itemName ? resources.byItemName.get(normalizeRsnKey(itemName)) : null;
        // Submission time from the sheet (Apps Script writes `submitted_at`). Used by Results
        // damage-over-time charts; tolerate common aliases.
        const rawTs = pickFirstNonEmpty(row, [
          'submitted_at',
          'timestamp',
          'created_at',
          'dropped_at',
          'time',
          'datetime',
          'date_time',
        ]);
        const timestamp = parseLooseDateToIso(rawTs) || String(rawTs || '').trim() || null;
        return {
          player_rsn: playerRsn,
          team_id: teamSlot,
          boss_key: bossKey,
          item_name: itemName,
          item_image_url: String(itemImageUrl || '').trim() || null,
          reviewed_status: reviewedStatus,
          reviewed_by: String(row.reviewed_by || '').trim() || null,
          screenshot_url: String(row.screenshot_url || '').trim() || null,
          notes: String(row.notes || '').trim() || null,
          timestamp,
        };
      })
      // Surface pending + approved only; rejected drops stay hidden from members.
      .filter((row) => (row.player_rsn || row.item_name) && row.reviewed_status !== 'rejected')
  );
}

// The scoreboard tab is a single summary row (row 2) under a header. We constrain the gviz
// read to A1:Z2 on purpose: gviz infers ONE data type per column from ALL returned rows and
// blanks out cells that don't match. Numeric junk in the (unused) rows below the summary made
// gviz type text columns like team_b_id/team_b_label as numbers, silently dropping values such
// as "frost" and "Frost Forged Wardens". Reading only the header + summary row keeps every cell
// text-typed so the labels/ids parse correctly.
const SCOREBOARD_GVIZ_RANGE = 'A1:Z2';

/**
 * Fetches and parses the scoreboard tab for an event via the gviz CSV endpoint, constrained to
 * the header + summary row range ({@link SCOREBOARD_GVIZ_RANGE}).
 *
 * @param {object} event Active seasonal event row (provides sheet_id / sheet_tab_scoreboard).
 * @returns {Promise<object|null>} Parsed scoreboard state, or null when unconfigured or unreadable.
 */
export async function fetchSheetScoreboard(event) {
  const sheetId = String(event?.sheet_id || '').trim();
  if (!sheetId) return null;
  const sheetTab = String(event?.sheet_tab_scoreboard || 'scoreboard').trim();
  const base = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&range=${SCOREBOARD_GVIZ_RANGE}`;
  const csvUrl = sheetTab ? `${base}&sheet=${encodeURIComponent(sheetTab)}` : base;
  let csv;
  try {
    csv = await fetchSheetCsvText(csvUrl);
  } catch {
    return null;
  }
  return parseSingleScoreboardRow(csv, event.id);
}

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
    // (e.g. titan_max_hp, which no longer lives in the sheet).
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
  // stays at the planned calendar close (e.g. 7-31) after titans die earlier — don't push the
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

  applyNumber('titan_max_hp', sheetConfig.titan_max_hp);
  applyNumber('captains_per_team', sheetConfig.captains_per_team);
  applyNumber('daily_damage_cap_per_player', sheetConfig.daily_damage_cap_per_player);
  applyNumber('greenlog_default_bonus_damage', sheetConfig.greenlog_default_bonus_damage);
  applyBoolAsInt('enable_greenlog_bonus', sheetConfig.enable_greenlog_bonus);

  if (Array.isArray(sheetConfig.repeat_diminishing)) {
    merged.repeat_diminishing_json = JSON.stringify(sheetConfig.repeat_diminishing);
  }
  return merged;
}

/** Audit log embeds live in ../lib/seasonalDropSubmit.js (shared with the public plugin API). */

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
    titan_max_hp: parseNumberish(pickFirstNonEmpty(row, ['titan_max_hp', 'titan_hp', 'max_hp'])),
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
    'titan_max_hp',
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
  // count from column data types, and that heuristic can misfire on some tabs (observed on
  // submissions_team_a) — collapsing the entire tab into a single giant cell and returning zero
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

/**
 * Resolves an item icon from the _resources lookup, tolerating combined slash names.
 * A drop_values row like "Ice/Fire element staff crown" has no direct _resources entry
 * (which lists "Ice element staff crown" and "Fire element staff crown" separately), so
 * we expand the slash token into alternatives and reuse the first variant's icon.
 *
 * @param {{byItemName: Map<string,string>}} resources Icon lookup from the _resources tab.
 * @param {string} itemName Raw drop item name.
 * @returns {string} Icon URL, or '' when nothing matches.
 */
function resolveResourceIcon(resources, itemName) {
  if (!itemName) return '';
  const direct = resources.byItemName.get(normalizeRsnKey(itemName));
  if (direct) return String(direct).trim();
  if (itemName.includes('/')) {
    const words = itemName.split(/\s+/);
    const slashIdx = words.findIndex((w) => w.includes('/'));
    if (slashIdx !== -1) {
      const options = words[slashIdx]
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const opt of options) {
        const variant = words.slice();
        variant[slashIdx] = opt;
        const hit = resources.byItemName.get(normalizeRsnKey(variant.join(' ')));
        if (hit) return String(hit).trim();
      }
    }
  }
  return '';
}

/**
 * Reads the drop_values tab and enriches each row with an item icon resolved from
 * the _resources tab. This is the reference catalog of how much bonus damage each
 * boss drop is worth — identical for both teams.
 *
 * The optional `available_at` column gates a drop behind a team's titan HP: it is the remaining
 * HP fraction (0–1) at/below which the drop unlocks (e.g. 0.9999 = available once the team's titan
 * has lost 0.01% of its HP). A blank cell means the drop is always available. The gate is applied
 * client-side against the viewer's own team HP; the server just surfaces the threshold.
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @returns {Promise<Array<{boss_key: string, item_name: string, base_damage: number|null,
 *   available_at: number|null, item_image_url: string}>>} Flat catalog rows; grouping/sorting is
 *   left to the client.
 */
export async function fetchSheetDropCatalog(event) {
  const [dropRows, resourceRows] = await Promise.all([
    fetchSheetTabWithFallback(event, ['drop_values', 'drop values']).catch(() => []),
    fetchSheetTabWithFallback(event, ['_resources', 'resources']).catch(() => []),
  ]);
  const resources = buildResourceImageLookup(resourceRows);
  return (dropRows || [])
    .map((row) => {
      const bossKey = String(pickFirstNonEmpty(row, ['boss_key', 'boss', 'source']) || '').trim();
      const itemName = String(pickFirstNonEmpty(row, ['item_name', 'item', 'name']) || '').trim();
      const baseDamage = parseNumberish(
        pickFirstNonEmpty(row, ['base_damage', 'bonus_damage', 'damage', 'points', 'value']),
      );
      const availableAt = parseNumberish(
        pickFirstNonEmpty(row, ['available_at', 'available at', 'unlock_at', 'unlock at']),
      );
      const itemImageUrl = resolveResourceIcon(resources, itemName);
      return {
        boss_key: bossKey,
        item_name: itemName,
        base_damage: baseDamage,
        available_at: availableAt,
        item_image_url: itemImageUrl,
      };
    })
    .filter((r) => r.item_name || r.boss_key);
}

/**
 * Builds the set of normalized identity keys for a viewer, used to match them against a seasonal
 * roster whose entries are keyed by RSN. Includes every name we might know them by — their account
 * RSN, their linked clan_members RSN and display name, and their Discord global/user name — so a
 * member still resolves to their team when the sheet spells their name slightly differently from
 * their stored RSN (or when their account has no RSN at all). This is the common cause of "I'm on a
 * team but can't see the drops": team resolution previously only tried the two RSN fields, so an
 * unlinked/mismatched RSN left the viewer teamless and HP-gated drops (which fail closed) hidden.
 * All keys are normalized with normalizeRsnKey (case/space/punctuation-insensitive).
 *
 * @param {object} user Authenticated user row (AUTH_DB users) — may expose rsn/global_name/username.
 * @param {D1Database} db EVENT_TRACK_DB binding.
 * @returns {Promise<Set<string>>} Non-empty normalized candidate keys (possibly empty when unknown).
 */
export async function buildViewerRosterKeys(user, db) {
  const member = await db
    .prepare('SELECT rsn, display_name FROM clan_members WHERE discord_id = ?')
    .bind(user?.discord_id)
    .first()
    .catch(() => null);
  return new Set(
    [
      normalizeRsnKey(user?.rsn),
      normalizeRsnKey(user?.global_name),
      normalizeRsnKey(user?.username),
      normalizeRsnKey(member?.rsn),
      normalizeRsnKey(member?.display_name),
    ].filter(Boolean),
  );
}

/**
 * Returns whether a seasonal roster entry belongs to the viewer, matching the entry's RSN — and its
 * display name when present — against the viewer's candidate keys.
 *
 * @param {object} entry Roster entry (has at least `rsn`, sometimes `display_name`).
 * @param {Set<string>} keys Viewer candidate keys from {@link buildViewerRosterKeys}.
 * @returns {boolean} True when the entry matches the viewer.
 */
export function rosterEntryMatchesViewer(entry, keys) {
  if (keys.has(normalizeRsnKey(entry?.rsn))) return true;
  if (entry?.display_name && keys.has(normalizeRsnKey(entry.display_name))) return true;
  return false;
}

/**
 * Normalizes manual-roster sheet rows into roster entries, mapping each row's sheet team id to a
 * fixed slot (via the scoreboard) and dropping rows without an RSN or a resolvable team_a/team_b.
 *
 * @param {Array<Record<string, any>>} rows Raw manual-roster rows.
 * @param {object|null} scoreboard Parsed scoreboard used for team-id mapping.
 * @returns {Array<{rsn: string, team_id: string, is_captain: boolean, rank: string|null,
 *   ehb: number|null}>} Filtered roster entries.
 */
function parseManualRosterRows(rows, scoreboard) {
  return (rows || [])
    .map((row) => ({
      rsn: String(row?.rsn || '').trim(),
      team_id: mapSheetTeamId(row?.team_id, scoreboard),
      is_captain: normalizeBool(row?.is_captain),
      rank: String(row?.rank || '').trim() || null,
      ehb: Number.isFinite(Number(row?.ehb)) ? Number(row.ehb) : null,
    }))
    .filter((row) => row.rsn && ['team_a', 'team_b'].includes(row.team_id));
}

/**
 * Loads the manual roster from the sheet across several accepted tab names, de-duplicating entries
 * by RSN + team. The manual_roster tab is the source of truth for who is on which team.
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @param {object|null} [scoreboard] Optional pre-fetched scoreboard to reuse for team mapping.
 * @returns {Promise<Array<object>>} De-duplicated roster entries.
 */
export async function fetchSheetManualRoster(event, scoreboard) {
  // Resolve the team mapping from the scoreboard (molten/frost -> team_a/team_b). Reuse a
  // caller-provided scoreboard when available to avoid a redundant gviz fetch.
  const score = scoreboard || (await fetchSheetScoreboard(event).catch(() => null));
  const tabs = ['manual_roster', 'manual roster', 'roster'];
  const merged = [];
  const seen = new Set();
  for (const tab of tabs) {
    const raw = await fetchSheetTabObjects(event, tab).catch(() => []);
    const parsed = parseManualRosterRows(raw, score);
    for (const row of parsed) {
      const key = `${normalizeRsnKey(row.rsn)}::${row.team_id}`;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(row);
    }
  }
  return merged;
}

/**
 * Returns rows from the first tab (in the given order) that yields any data — used where a tab may
 * appear under multiple names (e.g. '_resources' vs 'resources').
 *
 * @param {object} event Active seasonal event row (provides sheet_id).
 * @param {string[]} tabNames Candidate tab names, tried in order.
 * @returns {Promise<Array<Record<string, string>>>} Rows from the first non-empty tab, else [].
 */
export async function fetchSheetTabWithFallback(event, tabNames) {
  for (const tab of tabNames || []) {
    const rows = await fetchSheetTabObjects(event, tab).catch(() => []);
    if (Array.isArray(rows) && rows.length > 0) return rows;
  }
  return [];
}

/**
 * Builds icon lookup maps from the _resources tab so submissions/catalog rows can be enriched with
 * item images, indexing by both item id and normalized item name. Rows without an image are skipped.
 *
 * @param {Array<Record<string, any>>} rows Raw _resources rows.
 * @returns {{byItemId: Map<number, string>, byItemName: Map<string, string>}} Icon lookup maps.
 */
export function buildResourceImageLookup(rows) {
  const byItemId = new Map();
  const byItemName = new Map();
  for (const row of rows || []) {
    const rawItemId = pickFirstNonEmpty(row, ['item_id', 'id', 'itemid']);
    const rawItemName = pickFirstNonEmpty(row, ['item_name', 'name', 'item']);
    const imageUrl = pickFirstNonEmpty(row, [
      'image_url',
      'item_image_url',
      'icon_url',
      'image',
      'item_image',
      'img',
      'icon',
      'url',
    ]);
    const image = String(imageUrl || '').trim();
    if (!image) continue;
    const itemId = Number(rawItemId);
    if (Number.isFinite(itemId)) byItemId.set(itemId, image);
    const itemNameKey = normalizeRsnKey(rawItemName);
    if (itemNameKey) byItemName.set(itemNameKey, image);
  }
  return { byItemId, byItemName };
}
