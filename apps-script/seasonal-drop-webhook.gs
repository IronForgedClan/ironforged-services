/**
 * Seasonal Drop Submission Webhook (Google Apps Script Web App)
 * ============================================================
 *
 * Receives drop submissions relayed from ironforged-services (POST /clan/seasonal-event/submit-drop when the
 * admin destination toggle is set to "Google Sheet") and appends each one to the correct per-team
 * submissions tab, routing by the roster mapping found in the sheet.
 *
 * Deployment:
 *   1. Extensions -> Apps Script inside the seasonal event spreadsheet.
 *   2. Paste this file, then Deploy -> New deployment -> Web app.
 *      - Execute as: Me
 *      - Who has access: Anyone (the deployment URL is the shared secret).
 *   3. Copy the /exec URL into Staff -> Seasonal Settings -> Drop Submission Destination ->
 *      "Google Sheet webhook URL", and set the destination toggle to "Google Sheet".
 *
 * Incoming JSON payload (from ironforged-services):
 *   { event_id, boss, item, notes, rsn, screenshot_url, submitted_by, submitted_by_discord_id, submitted_at }
 *
 * Required sheet structure:
 *   - `manual_roster` tab: columns `rsn` and `team_id` (team_id may be a sheet team name such as
 *     "molten"/"frost", an alias like red/blue/a/b, or team_a/team_b directly).
 *   - `scoreboard` tab (optional but recommended): columns `team_a_id` / `team_b_id` giving the
 *     sheet team names that map to team_a / team_b. This lets a new season rename teams freely.
 *   - `submissions_team_a` / `submissions_team_b` tabs with a header row. Recognized headers:
 *     player_rsn, item_name, boss_key, reviewed_status, reviewed_by, screenshot_url, notes,
 *     submitted_at, submitted_by. The submitted_at (submission time) column sits directly after
 *     notes and is inserted automatically on older tabs that lack it. Unknown target columns are
 *     left blank; missing tabs/headers are created on demand.
 *
 * Optional security:
 *   Set a Script Property named SHARED_SECRET to require the payload to include a matching `secret`
 *   field. Leave it unset to rely on URL secrecy. If enabled, ironforged-services must be wired to send it.
 *
 * @throws Logs and surfaces a 500 (via thrown error) on unexpected failures so the gateway can
 *   report the delivery as failed.
 */

// ---- Named constants (never inline these) ---------------------------------------------------

/** Roster tab name candidates, in priority order. */
var ROSTER_TAB_CANDIDATES = ['manual_roster', 'manual roster', 'roster'];

/** Scoreboard tab that carries the team_a_id/team_b_id name mapping. */
var SCOREBOARD_TAB = 'scoreboard';

/** Per-slot submissions tab names. */
var SUBMISSION_TABS = { team_a: 'submissions_team_a', team_b: 'submissions_team_b' };

/** Fallback tab for submissions whose RSN is not on any roster (never silently dropped). */
var UNASSIGNED_TAB = 'submissions_unassigned';

/** Default header layout used when a submissions tab has no header row yet. */
var DEFAULT_HEADERS = [
  'player_rsn',
  'item_name',
  'boss_key',
  'reviewed_status',
  'reviewed_by',
  'screenshot_url',
  'notes',
  'submitted_at',
  'submitted_by',
];

/** Header written for the submission-time column, positioned immediately after notes. */
var TIMESTAMP_HEADER = 'submitted_at';

/**
 * Header aliases treated as the submission-time column. If any of these already exist on a tab we
 * reuse it instead of adding a second timestamp column.
 */
var TIMESTAMP_HEADER_KEYS = [
  'submitted_at',
  'timestamp',
  'created_at',
  'time',
  'datetime',
  'date_time',
];

/** Allowed review states, surfaced as a dropdown on the reviewed_status column. */
var STATUS_OPTIONS = ['Approved', 'Pending', 'Rejected'];

/** Status stamped on every freshly submitted drop (must be one of STATUS_OPTIONS). */
var PENDING_STATUS = 'Pending';

/** Header aliases that identify the review-status column. */
var STATUS_HEADER_KEYS = ['reviewed_status', 'status', 'approval_status'];

/** Script Property key for the optional shared secret. */
var SHARED_SECRET_PROP = 'SHARED_SECRET';

// ---- Entry points ---------------------------------------------------------------------------

/**
 * Handles the POST relay from ironforged-services. Always returns JSON. On success returns
 * { ok: true, routed_to }, otherwise throws (500) or returns { ok: false, error } for
 * client-side validation problems.
 *
 * @param {GoogleAppsScript.Events.DoPost} e The POST event.
 * @returns {GoogleAppsScript.Content.TextOutput} JSON response.
 */
function doPost(e) {
  try {
    var payload = parsePayload_(e);

    var requiredSecret = PropertiesService.getScriptProperties().getProperty(SHARED_SECRET_PROP);
    if (requiredSecret && String(payload.secret || '') !== String(requiredSecret)) {
      return jsonResponse_({ ok: false, error: 'unauthorized' });
    }

    var rsn = String(payload.rsn || '').trim();
    var boss = String(payload.boss || '').trim();
    var item = String(payload.item || '').trim();
    if (!boss || !item) {
      return jsonResponse_({ ok: false, error: 'boss and item are required' });
    }

    var slot = resolveTeamSlot_(rsn);
    var targetTab = slot ? SUBMISSION_TABS[slot] : UNASSIGNED_TAB;

    appendSubmission_(targetTab, payload);

    return jsonResponse_({
      ok: true,
      routed_to: slot || 'unassigned',
      tab: targetTab,
    });
  } catch (err) {
    Logger.log('doPost failed: ' + err + (err && err.stack ? '\n' + err.stack : ''));
    // Rethrow so Apps Script returns a non-2xx and the gateway records a failed delivery.
    throw err;
  }
}

/**
 * Simple health check for manual verification in a browser.
 *
 * @returns {GoogleAppsScript.Content.TextOutput} JSON status.
 */
function doGet() {
  return jsonResponse_({ ok: true, service: 'seasonal-drop-webhook' });
}

// ---- Core logic -----------------------------------------------------------------------------

/**
 * Parses the POST body into an object, tolerating both JSON and form-encoded content types.
 *
 * @param {GoogleAppsScript.Events.DoPost} e The POST event.
 * @returns {!Object} The parsed payload (empty object when nothing is provided).
 */
function parsePayload_(e) {
  if (e && e.postData && e.postData.contents) {
    var type = String(e.postData.type || '');
    if (type.indexOf('application/json') !== -1) {
      return JSON.parse(e.postData.contents);
    }
    try {
      return JSON.parse(e.postData.contents);
    } catch (ignored) {
      // Fall through to form params below.
    }
  }
  return e && e.parameter ? e.parameter : {};
}

/**
 * Resolves the site team slot (team_a/team_b) for an RSN using the roster mapping, or '' when the
 * RSN is not found on any roster.
 *
 * @param {string} rsn The submitter RSN.
 * @returns {''|'team_a'|'team_b'} The resolved slot, or '' when unmatched.
 */
function resolveTeamSlot_(rsn) {
  var wanted = normalizeRsnKey_(rsn);
  if (!wanted) return '';

  var scoreboard = readScoreboard_();
  var rosterRows = readTabObjects_(ROSTER_TAB_CANDIDATES);
  for (var i = 0; i < rosterRows.length; i++) {
    var row = rosterRows[i];
    if (normalizeRsnKey_(row.rsn) !== wanted) continue;
    var slot = mapSheetTeamId_(row.team_id, scoreboard);
    if (slot) return slot;
  }
  return '';
}

/**
 * Appends one submission to the target tab, mapping payload fields onto the tab's header columns.
 * Creates the tab and/or a default header row when they are missing.
 *
 * @param {string} tabName The destination tab name.
 * @param {!Object} payload The parsed submission payload.
 */
function appendSubmission_(tabName, payload) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    sheet = ss.insertSheet(tabName);
  }

  // Ensure a header row exists.
  var lastCol = sheet.getLastColumn();
  var headers;
  if (sheet.getLastRow() === 0 || lastCol === 0) {
    headers = DEFAULT_HEADERS.slice();
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    lastCol = headers.length;
  } else {
    headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  }

  // Guarantee a submission-time column sits directly after notes. On older tabs that predate this
  // column it is inserted on demand so every logged drop records when it came in.
  headers = ensureTimestampAfterNotes_(sheet, headers);

  var values = buildFieldValues_(payload);
  var rowOut = [];
  var statusColIndex = -1;
  for (var c = 0; c < headers.length; c++) {
    var key = normalizeHeaderName_(headers[c]);
    if (statusColIndex === -1 && STATUS_HEADER_KEYS.indexOf(key) !== -1) {
      statusColIndex = c;
    }
    rowOut.push(Object.prototype.hasOwnProperty.call(values, key) ? values[key] : '');
  }
  sheet.appendRow(rowOut);

  // Attach an Approved/Pending/Rejected dropdown to the new row's status cell (default Pending).
  if (statusColIndex !== -1) {
    applyStatusDropdown_(sheet, sheet.getLastRow(), statusColIndex + 1);
  }
}

/**
 * Ensures a submission-time column sits immediately to the right of the notes column, inserting a
 * new one when the tab has a notes column but no timestamp column yet. Tabs that already carry a
 * timestamp column (under any recognized alias) are left as-is so we never add a duplicate.
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet The destination tab.
 * @param {!Array} headers The current header row values.
 * @returns {!Array} The header row after any insertion (unchanged when nothing was inserted).
 */
function ensureTimestampAfterNotes_(sheet, headers) {
  var notesIdx = -1;
  var hasTimestamp = false;
  for (var c = 0; c < headers.length; c++) {
    var key = normalizeHeaderName_(headers[c]);
    if (notesIdx === -1 && (key === 'notes' || key === 'note')) {
      notesIdx = c;
    }
    if (TIMESTAMP_HEADER_KEYS.indexOf(key) !== -1) {
      hasTimestamp = true;
    }
  }

  // No notes column to anchor to, or a timestamp column already exists — leave the layout alone.
  if (notesIdx === -1 || hasTimestamp) {
    return headers;
  }

  sheet.insertColumnAfter(notesIdx + 1);
  sheet.getRange(1, notesIdx + 2).setValue(TIMESTAMP_HEADER);

  var updated = [];
  for (var i = 0; i <= notesIdx; i++) {
    updated.push(headers[i]);
  }
  updated.push(TIMESTAMP_HEADER);
  for (var j = notesIdx + 1; j < headers.length; j++) {
    updated.push(headers[j]);
  }
  return updated;
}

/**
 * One-off maintenance helper: ensures both team submission tabs (and the unassigned tab) have a
 * submission-time column directly after their notes column, inserting an empty one where missing.
 * Existing timestamp columns are left untouched. Run manually from the Apps Script editor to
 * backfill the column on tabs created before this change without waiting for the next submission.
 */
function ensureTimestampColumns() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var tabs = [SUBMISSION_TABS.team_a, SUBMISSION_TABS.team_b, UNASSIGNED_TAB];
  for (var t = 0; t < tabs.length; t++) {
    var sheet = ss.getSheetByName(tabs[t]);
    if (!sheet) continue;
    var lastCol = sheet.getLastColumn();
    if (lastCol < 1) continue;
    var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
    ensureTimestampAfterNotes_(sheet, headers);
  }
  Logger.log('Timestamp column check complete for: ' + tabs.join(', '));
}

/**
 * Applies a single-select dropdown (STATUS_OPTIONS) to one status cell.
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet The target sheet.
 * @param {number} row 1-based row index.
 * @param {number} col 1-based column index.
 */
function applyStatusDropdown_(sheet, row, col) {
  var rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(STATUS_OPTIONS, true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange(row, col).setDataValidation(rule);
}

/**
 * One-off maintenance helper: applies the Approved/Pending/Rejected dropdown to the entire
 * reviewed_status column of both team submission tabs (existing rows included), and stamps any
 * blank status cell with the default. Run manually from the Apps Script editor when needed.
 */
function backfillStatusDropdowns() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var tabs = [SUBMISSION_TABS.team_a, SUBMISSION_TABS.team_b, UNASSIGNED_TAB];
  for (var t = 0; t < tabs.length; t++) {
    var sheet = ss.getSheetByName(tabs[t]);
    if (!sheet) continue;
    var lastRow = sheet.getLastRow();
    var lastCol = sheet.getLastColumn();
    if (lastRow < 1 || lastCol < 1) continue;

    var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
    var statusColIndex = -1;
    for (var c = 0; c < headers.length; c++) {
      if (STATUS_HEADER_KEYS.indexOf(normalizeHeaderName_(headers[c])) !== -1) {
        statusColIndex = c;
        break;
      }
    }
    if (statusColIndex === -1 || lastRow < 2) continue;

    var col = statusColIndex + 1;
    var dataRows = lastRow - 1;
    var range = sheet.getRange(2, col, dataRows, 1);
    var rule = SpreadsheetApp.newDataValidation()
      .requireValueInList(STATUS_OPTIONS, true)
      .setAllowInvalid(false)
      .build();
    var rules = [];
    var current = range.getValues();
    for (var r = 0; r < dataRows; r++) {
      rules.push([rule]);
      if (String(current[r][0]).trim() === '') current[r][0] = PENDING_STATUS;
    }
    range.setDataValidations(rules);
    range.setValues(current);
  }
  Logger.log('Backfill complete for: ' + tabs.join(', '));
}

/**
 * Builds a lookup of normalized-header -> value for a submission, covering the header aliases the
 * gateway's reader understands.
 *
 * @param {!Object} payload The parsed submission payload.
 * @returns {!Object<string,string>} Header key -> cell value.
 */
function buildFieldValues_(payload) {
  var rsn = String(payload.rsn || '').trim();
  var boss = String(payload.boss || '').trim();
  var item = String(payload.item || '').trim();
  var notes = String(payload.notes || '').trim();
  var screenshotUrl = String(payload.screenshot_url || '').trim();
  var submittedBy = String(payload.submitted_by || '').trim();
  var submittedAt = String(payload.submitted_at || new Date().toISOString()).trim();

  return {
    player_rsn: rsn,
    rsn: rsn,
    item_name: item,
    item: item,
    name: item,
    boss_key: boss,
    boss: boss,
    reviewed_status: PENDING_STATUS,
    status: PENDING_STATUS,
    approval_status: PENDING_STATUS,
    reviewed_by: '',
    screenshot_url: screenshotUrl,
    screenshot: screenshotUrl,
    notes: notes,
    submitted_by: submittedBy,
    // Every recognized timestamp header alias (see TIMESTAMP_HEADER_KEYS) maps to the submission
    // time so the column populates no matter which of these names the sheet uses.
    submitted_at: submittedAt,
    timestamp: submittedAt,
    created_at: submittedAt,
    time: submittedAt,
    datetime: submittedAt,
    date_time: submittedAt,
  };
}

// ---- Sheet reading helpers ------------------------------------------------------------------

/**
 * Reads the first existing tab from a list of candidate names into an array of objects keyed by
 * normalized header name.
 *
 * @param {!Array<string>} candidateNames Tab names to try, in order.
 * @returns {!Array<!Object>} Row objects (empty array when no tab/data is found).
 */
function readTabObjects_(candidateNames) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  for (var i = 0; i < candidateNames.length; i++) {
    var sheet = ss.getSheetByName(candidateNames[i]);
    if (!sheet) continue;
    var lastRow = sheet.getLastRow();
    var lastCol = sheet.getLastColumn();
    if (lastRow < 2 || lastCol < 1) return [];
    var data = sheet.getRange(1, 1, lastRow, lastCol).getValues();
    var headers = data[0].map(normalizeHeaderName_);
    var out = [];
    for (var r = 1; r < data.length; r++) {
      var obj = {};
      for (var c = 0; c < headers.length; c++) {
        obj[headers[c]] = data[r][c];
      }
      out.push(obj);
    }
    return out;
  }
  return [];
}

/**
 * Reads the scoreboard team-name mapping (team_a_id / team_b_id), if present.
 *
 * @returns {{team_a_id: string, team_b_id: string}|null} Slug mapping, or null when unavailable.
 */
function readScoreboard_() {
  var rows = readTabObjects_([SCOREBOARD_TAB]);
  if (!rows.length) return null;
  var row = rows[0];
  return {
    team_a_id: slugifyTeam_(row.team_a_id),
    team_b_id: slugifyTeam_(row.team_b_id),
  };
}

// ---- Mapping / normalization (mirrors ironforged-services) ---------------------------------------------

/**
 * Maps a raw sheet team identifier to the fixed team_a/team_b slot, preferring the scoreboard's
 * team_a_id/team_b_id names, then falling back to common aliases.
 *
 * @param {string} value Raw team id from a roster row.
 * @param {{team_a_id: string, team_b_id: string}|null} scoreboard Parsed scoreboard mapping.
 * @returns {''|'team_a'|'team_b'} The resolved slot, or '' when unmapped.
 */
function mapSheetTeamId_(value, scoreboard) {
  var raw = slugifyTeam_(value);
  if (!raw) return '';
  if (scoreboard) {
    if (scoreboard.team_a_id && raw === scoreboard.team_a_id) return 'team_a';
    if (scoreboard.team_b_id && raw === scoreboard.team_b_id) return 'team_b';
  }
  if (['team_a', 'a', 'red', 'team_red', 'molten'].indexOf(raw) !== -1) return 'team_a';
  if (['team_b', 'b', 'blue', 'team_blue', 'frost'].indexOf(raw) !== -1) return 'team_b';
  return '';
}

/**
 * Lowercases + underscores a team identifier for stable comparison.
 *
 * @param {*} value Raw value.
 * @returns {string} Slugified value.
 */
function slugifyTeam_(value) {
  return String(value == null ? '' : value)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

/**
 * Normalizes an RSN into a comparison key. Mirrors ironforged-services' normalizeRsnKey.
 *
 * @param {*} value Raw RSN.
 * @returns {string} Normalized key.
 */
function normalizeRsnKey_(value) {
  return String(value == null ? '' : value)
    .trim()
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 ]/g, '')
    .trim();
}

/**
 * Normalizes a header cell into a snake_case key (e.g. "Player RSN" -> "player_rsn").
 *
 * @param {*} value Raw header cell.
 * @returns {string} Normalized header key.
 */
function normalizeHeaderName_(value) {
  return String(value == null ? '' : value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

// ---- Response helper ------------------------------------------------------------------------

/**
 * Serializes an object as a JSON TextOutput response.
 *
 * @param {!Object} obj The response body.
 * @returns {GoogleAppsScript.Content.TextOutput} JSON output.
 */
function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON,
  );
}
