/**
 * Notable-drop inbox (drop_inbox): plugin and site submissions that staff review; Delve claims are
 * rows here too. Used by lib/seasonalDropSubmit.js and the drop inbox, Delve and clan routes.
 */

import { createDropInboxTable } from '../db/init.js';
import { mediaKeyFromValue } from './media.js';

export const DROP_INBOX_STATUSES = ['pending', 'approved', 'rejected'];
const DROP_INBOX_SOURCES = ['plugin', 'web'];

const LIST_MAX = 100;
const LIST_DEFAULT = 40;

/** @type {boolean} */
let dropInboxReady = false;

/**
 * Escapes LIKE wildcards so search input cannot inject `%` / `_`.
 *
 * @param {string} str
 * @returns {string}
 */
export function escapeLike(str) {
  return String(str || '').replace(/[%_\\]/g, '\\$&');
}

/**
 * @param {unknown} raw
 * @returns {object|null}
 */
function parseDataJson(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Creates drop_inbox once per isolate. Plugin submits never pass through the clan router's
 * ensureClanTables, so every inbox entry point calls this.
 *
 * @param {D1Database} db
 * @returns {Promise<void>}
 */
async function ensureDropInboxTable(db) {
  // Share a done flag, never the in-flight promise: if the request that started the DDL is cancelled
  // (client gone), its D1 calls are cancelled too and every request awaiting that promise hangs
  // forever. Concurrent cold requests each run the idempotent DDL instead.
  if (dropInboxReady) return;
  await createDropInboxTable(db);
  dropInboxReady = true;
}

/**
 * @param {object|null|undefined} data
 * @param {...string} keys
 * @returns {string}
 */
function pickPayloadString(data, ...keys) {
  for (const key of keys) {
    const value = data?.[key];
    if (value != null && String(value).trim()) return String(value).trim();
  }
  return '';
}

/**
 * @param {string} iso
 * @returns {{ date: string, time: string }}
 */
function splitInboxTimestamp(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return { date: '', time: '' };
  const stamp = date.toISOString();
  return { date: stamp.slice(0, 10), time: stamp.slice(11, 19) };
}

/**
 * R2 object key for a stored drop screenshot.
 *
 * @param {object|null|undefined} row
 * @param {object|null} [data]
 * @returns {string|null}
 */
export function resolveInboxScreenshotKey(row, data = null) {
  const payload = data || parseDataJson(row?.data_json) || {};
  const fromData = String(payload.screenshot_key || '').trim();
  if (fromData && !fromData.includes('..') && !fromData.startsWith('/')) return fromData;
  const key = mediaKeyFromValue(row?.screenshot_url);
  return key?.startsWith('seasonal-drops/') ? key : null;
}

/**
 * @param {object|null|undefined} row
 * @returns {object|null}
 */
export function presentDropInboxRow(row) {
  if (!row) return null;
  const data = parseDataJson(row.data_json);
  const fallback = splitInboxTimestamp(row.created_at);
  const screenshotKey = resolveInboxScreenshotKey(row, data);
  const itemIdRaw = data?.item_id;
  const itemId =
    itemIdRaw == null || itemIdRaw === ''
      ? null
      : Number.isFinite(Number(itemIdRaw))
        ? Number(itemIdRaw)
        : String(itemIdRaw);
  return {
    id: row.id,
    rsn: row.rsn,
    clan: pickPayloadString(data, 'clan'),
    boss: row.boss,
    item: row.item,
    item_id: itemId,
    item_name: pickPayloadString(data, 'item_name') || row.item,
    date: pickPayloadString(data, 'date') || fallback.date,
    time: pickPayloadString(data, 'time') || fallback.time,
    event_passphrase: pickPayloadString(
      data,
      'event_passphrase',
      'seasonal_event_passphrase',
      'EventPassphrase',
    ),
    notes: row.notes || '',
    data,
    screenshot_url: row.screenshot_url || null,
    screenshot_key: screenshotKey,
    screenshot_available: Boolean(screenshotKey || row.screenshot_url),
    client: row.client || '',
    source: row.source || 'plugin',
    submitted_by: row.submitted_by || '',
    submitted_by_discord_id: row.submitted_by_discord_id || '',
    reviewed_status: row.reviewed_status || 'pending',
    reviewed_by: row.reviewed_by || null,
    reviewed_at: row.reviewed_at || null,
    review_note: row.review_note || '',
    event_id: row.event_id || null,
    team_slot: row.team_slot ?? null,
    delve_task_id: row.delve_task_id ?? null,
    delve_pet: Boolean(row.delve_pet),
    ai_verdict: row.ai_verdict || null,
    ai_reason: row.ai_reason || null,
    ai_seen: row.ai_seen || null,
    ai_keyword_seen: row.ai_keyword_seen == null ? null : Boolean(row.ai_keyword_seen),
    ai_item: row.ai_item || null,
    exact_item: row.exact_item || null,
    ai_shot_time: row.ai_shot_time || null,
    shot_at: row.shot_at || null,
    tile_opened_at: row.tile_opened_at || null,
    ai_model: row.ai_model || null,
    ai_checked_at: row.ai_checked_at || null,
    ai_error: row.ai_error || null,
    created_at: row.created_at,
  };
}

/**
 * @param {object} input
 * @returns {Promise<string>} New row id
 */
export async function insertDropInbox(db, input) {
  await ensureDropInboxTable(db);
  const id = String(input.id || crypto.randomUUID());
  const createdAt = String(input.created_at || new Date().toISOString());
  const dataJson =
    input.data_json != null
      ? String(input.data_json)
      : input.data
        ? JSON.stringify(input.data)
        : null;

  await db
    .prepare(
      `INSERT INTO drop_inbox (
        id, rsn, boss, item, notes, data_json, screenshot_url, client, source,
        submitted_by, submitted_by_discord_id, reviewed_status, event_id, created_at, team_slot, delve_task_id, delve_pet,
        delve_part, client_tz_offset, tile_opened_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      String(input.rsn || '').trim(),
      String(input.boss || '').trim(),
      String(input.item || '').trim(),
      String(input.notes || '').trim() || null,
      dataJson,
      input.screenshot_url || null,
      String(input.client || '').trim() || null,
      DROP_INBOX_SOURCES.includes(input.source) ? input.source : 'plugin',
      String(input.submitted_by || '').trim() || null,
      String(input.submitted_by_discord_id || '').trim() || null,
      String(input.event_id || '').trim() || null,
      createdAt,
      input.team_slot ?? null,
      input.delve_task_id ?? null,
      input.delve_pet ? 1 : 0,
      input.delve_part ?? null,
      input.client_tz_offset ?? null,
      input.tile_opened_at ?? null,
    )
    .run();

  return id;
}

/**
 * Builds parameterized list SQL from staff filters.
 *
 * @param {object} filters
 * @returns {{ sql: string, countSql: string, params: unknown[], limit: number, offset: number }}
 */
export function buildDropInboxListQuery(filters = {}) {
  const clauses = ['1=1'];
  const params = [];

  const status = String(filters.status || 'pending')
    .trim()
    .toLowerCase();
  if (status && status !== 'all' && DROP_INBOX_STATUSES.includes(status)) {
    clauses.push('reviewed_status = ?');
    params.push(status);
  }

  const source = String(filters.source || '')
    .trim()
    .toLowerCase();
  if (source === 'delve') {
    clauses.push('delve_task_id IS NOT NULL');
  } else if (DROP_INBOX_SOURCES.includes(source)) {
    clauses.push('source = ?');
    params.push(source);
    if (source === 'web') clauses.push('delve_task_id IS NULL');
  }

  // ai=error: the check failed; ai=unverified: checked but not likely valid ("Couldn't verify" on the site);
  // the other values are the suggested verdicts.
  const ai = String(filters.ai || '').trim();
  if (ai === 'error') clauses.push('ai_error IS NOT NULL');
  else if (ai === 'unverified') clauses.push("ai_verdict IN ('likely_invalid', 'unsure')");
  else if (['likely_valid', 'likely_invalid', 'unsure'].includes(ai)) {
    clauses.push('ai_verdict = ?');
    params.push(ai);
  }

  const q = String(filters.q || '').trim();
  if (q) {
    const like = `%${escapeLike(q)}%`;
    clauses.push(`(rsn LIKE ? ESCAPE '\\' OR boss LIKE ? ESCAPE '\\' OR item LIKE ? ESCAPE '\\')`);
    params.push(like, like, like);
  }

  const from = String(filters.from || '').trim();
  if (from) {
    clauses.push('created_at >= ?');
    params.push(from);
  }
  const to = String(filters.to || '').trim();
  if (to) {
    clauses.push('created_at < ?');
    params.push(to);
  }

  const where = clauses.join(' AND ');
  // sort=team groups by team slot (rows without a team last), newest first within each team.
  const order =
    filters.sort === 'team' ? 'team_slot IS NULL, team_slot, created_at DESC' : 'created_at DESC';
  const limit = Math.min(Math.max(Number(filters.limit) || LIST_DEFAULT, 1), LIST_MAX);
  const offset = Math.max(Number(filters.offset) || 0, 0);

  return {
    sql: `SELECT * FROM drop_inbox WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
    countSql: `SELECT COUNT(*) AS total FROM drop_inbox WHERE ${where}`,
    params,
    limit,
    offset,
  };
}

/**
 * @param {D1Database} db
 * @param {object} filters
 * @returns {Promise<{ items: object[], total: number, limit: number, offset: number }>}
 */
export async function listDropInbox(db, filters = {}) {
  await ensureDropInboxTable(db);
  const query = buildDropInboxListQuery(filters);
  const [rows, count] = await Promise.all([
    db
      .prepare(query.sql)
      .bind(...query.params, query.limit, query.offset)
      .all(),
    db
      .prepare(query.countSql)
      .bind(...query.params)
      .first(),
  ]);
  return {
    items: (rows?.results || []).map(presentDropInboxRow),
    total: Number(count?.total || 0),
    limit: query.limit,
    offset: query.offset,
  };
}

/**
 * @param {D1Database} db
 * @param {string} id
 * @returns {Promise<object|null>}
 */
export async function getDropInbox(db, id) {
  await ensureDropInboxTable(db);
  const row = await db.prepare('SELECT * FROM drop_inbox WHERE id = ?').bind(id).first();
  return presentDropInboxRow(row);
}

/**
 * Sets the staff-corrected exact item on a claim; an empty value clears it back to the AI's.
 *
 * @param {D1Database} db
 * @param {string} id
 * @param {string|null} item
 * @returns {Promise<object|null>} The updated row, or null when it doesn't exist.
 */
export async function setDropInboxExactItem(db, id, item) {
  await ensureDropInboxTable(db);
  const value =
    String(item ?? '')
      .trim()
      .slice(0, 100) || null;
  const { meta } = await db
    .prepare('UPDATE drop_inbox SET exact_item = ? WHERE id = ?')
    .bind(value, id)
    .run();
  return meta.changes ? getDropInbox(db, id) : null;
}

/**
 * @param {D1Database} db
 * @param {string} id
 * @param {{ status: string, reviewedBy: string, note?: string }} review
 * @returns {Promise<object|null>}
 */
export async function reviewDropInbox(db, id, review) {
  const status = String(review.status || '')
    .trim()
    .toLowerCase();
  if (status !== 'approved' && status !== 'rejected') {
    throw new Error('status must be approved or rejected');
  }
  await ensureDropInboxTable(db);
  const existing = await getDropInbox(db, id);
  if (!existing) return null;

  const reviewedAt = new Date().toISOString();
  await db
    .prepare(
      `UPDATE drop_inbox
       SET reviewed_status = ?, reviewed_by = ?, reviewed_at = ?, review_note = ?
       WHERE id = ?`,
    )
    .bind(
      status,
      String(review.reviewedBy || '').trim() || null,
      reviewedAt,
      String(review.note || '').trim() || null,
      id,
    )
    .run();

  return getDropInbox(db, id);
}

/**
 * Deletes the R2 screenshot for an inbox row. Missing objects are fine.
 *
 * @param {R2Bucket|null|undefined} bucket
 * @param {object} row
 * @returns {Promise<{ deleted: boolean, key: string|null }>}
 */
async function removeInboxScreenshot(bucket, row) {
  const key = resolveInboxScreenshotKey(row, row?.data);
  if (!key || !bucket) return { deleted: false, key };
  try {
    await bucket.delete(key);
    return { deleted: true, key };
  } catch {
    return { deleted: false, key };
  }
}

/**
 * Permanently removes a rejected inbox row and its screenshot.
 *
 * @param {D1Database} db
 * @param {R2Bucket|null|undefined} bucket
 * @param {string} id
 * @returns {Promise<{ ok: true, id: string, screenshot_deleted: boolean, screenshot_key: string|null }|{ ok: false, status: number, error: string }>}
 */
export async function deleteRejectedDropInbox(db, bucket, id) {
  const row = await getDropInbox(db, id);
  if (!row) return { ok: false, status: 404, error: 'Drop not found' };
  if (row.reviewed_status !== 'rejected') {
    return { ok: false, status: 409, error: 'Only rejected drops can be deleted' };
  }
  const screenshot = await removeInboxScreenshot(bucket, row);
  await db.prepare('DELETE FROM drop_inbox WHERE id = ?').bind(id).run();
  await db
    .prepare('DELETE FROM seasonal_drop_submissions WHERE id = ?')
    .bind(id)
    .run()
    .catch(() => null);
  return {
    ok: true,
    id,
    screenshot_deleted: screenshot.deleted,
    screenshot_key: screenshot.key,
  };
}

/**
 * Deletes every rejected inbox row and its screenshot.
 *
 * @param {D1Database} db
 * @param {R2Bucket|null|undefined} bucket
 * @returns {Promise<{ deleted: number, screenshots: number }>}
 */
export async function purgeRejectedDropInbox(db, bucket) {
  await ensureDropInboxTable(db);
  const listed = await db
    .prepare(`SELECT * FROM drop_inbox WHERE reviewed_status = 'rejected'`)
    .all();
  const rows = (listed?.results || []).map(presentDropInboxRow);
  let deleted = 0;
  let screenshots = 0;
  for (const row of rows) {
    const result = await deleteRejectedDropInbox(db, bucket, row.id);
    if (result.ok) {
      deleted += 1;
      if (result.screenshot_deleted) screenshots += 1;
    }
  }
  return { deleted, screenshots };
}
