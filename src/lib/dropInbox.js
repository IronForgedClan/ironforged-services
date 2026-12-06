/**
 * Notable-drop inbox — D1 is the source of truth for plugin/web submissions.
 * Claiming later matches approved rows to a catalog; no seasonal event required.
 */

import { catalogAllowsDrop } from './seasonalDropSubmit.js';
import { mediaKeyFromValue } from './media.js';

export const DROP_INBOX_STATUSES = ['pending', 'approved', 'rejected'];
export const DROP_INBOX_SOURCES = ['plugin', 'web'];

const LIST_MAX = 100;
const LIST_DEFAULT = 40;

/** @type {Promise<void>|null} */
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
 * Creates the inbox table (idempotent). Safe to call from plugin submit, which
 * does not go through clan `ensureClanTables`.
 *
 * @param {D1Database} db
 * @returns {Promise<void>}
 */
export async function ensureDropInboxTable(db) {
  // Share a done flag, never the in-flight promise: if the request that started the DDL is cancelled
  // (client gone), its D1 calls are cancelled too and every request awaiting that promise hangs
  // forever. Concurrent cold requests each run the idempotent DDL instead.
  if (dropInboxReady) return;
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS drop_inbox (
        id TEXT PRIMARY KEY,
        rsn TEXT NOT NULL,
        boss TEXT NOT NULL,
        item TEXT NOT NULL,
        notes TEXT,
        data_json TEXT,
        screenshot_url TEXT,
        client TEXT,
        source TEXT NOT NULL DEFAULT 'plugin',
        submitted_by TEXT,
        submitted_by_discord_id TEXT,
        reviewed_status TEXT NOT NULL DEFAULT 'pending',
        reviewed_by TEXT,
        reviewed_at TEXT,
        review_note TEXT,
        event_id TEXT,
        created_at TEXT NOT NULL
      )`,
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_drop_inbox_status_created ON drop_inbox(reviewed_status, created_at)`,
    )
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_drop_inbox_created ON drop_inbox(created_at)`)
    .run();
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_drop_inbox_rsn ON drop_inbox(rsn)`).run();
  for (const col of [
    'team_slot INTEGER',
    'delve_task_id TEXT',
    'delve_pet INTEGER NOT NULL DEFAULT 0',
  ]) {
    try {
      await db.prepare(`ALTER TABLE drop_inbox ADD COLUMN ${col}`).run();
    } catch {
      // Column already exists
    }
  }
  await db
    .prepare(
      // Multi-count tiles allow several open claims per tile; the claim route enforces the cap.
      'DROP INDEX IF EXISTS idx_drop_inbox_delve_open',
    )
    .run();
  // Every Delve board load counts one team's claims; without this it walks every pending/approved drop.
  await db
    .prepare(
      'CREATE INDEX IF NOT EXISTS idx_drop_inbox_delve_team ON drop_inbox(event_id, team_slot, delve_task_id)',
    )
    .run();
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
export function splitInboxTimestamp(iso) {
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
        submitted_by, submitted_by_discord_id, reviewed_status, event_id, created_at, team_slot, delve_task_id, delve_pet
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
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
  const limit = Math.min(Math.max(Number(filters.limit) || LIST_DEFAULT, 1), LIST_MAX);
  const offset = Math.max(Number(filters.offset) || 0, 0);

  return {
    sql: `SELECT * FROM drop_inbox WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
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
export async function removeInboxScreenshot(bucket, row) {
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

/**
 * Whether a stored drop falls inside an event's configured window.
 *
 * @param {{ created_at?: string }} row
 * @param {{ starts_at?: string, ends_at?: string }} event
 * @returns {boolean}
 */
export function dropInEventWindow(row, event) {
  const created = Date.parse(String(row?.created_at || ''));
  const start = Date.parse(String(event?.starts_at || ''));
  const end = Date.parse(String(event?.ends_at || ''));
  if (!Number.isFinite(created) || !Number.isFinite(start) || !Number.isFinite(end)) return false;
  return created >= start && created < end;
}

/**
 * Unclaimed approved drops whose boss/item is in the live catalog.
 *
 * @param {D1Database} db
 * @param {Array<{ boss_key?: string, item_name?: string }>} catalog
 * @returns {Promise<object[]>}
 */
export async function listClaimableDrops(db, catalog) {
  await ensureDropInboxTable(db);
  const rows = await db
    .prepare(
      `SELECT * FROM drop_inbox
       WHERE event_id IS NULL
         AND reviewed_status = 'approved'
       ORDER BY created_at ASC`,
    )
    .all();

  return (rows?.results || [])
    .filter((row) => catalogAllowsDrop(catalog, row.boss, row.item))
    .map(presentDropInboxRow);
}
