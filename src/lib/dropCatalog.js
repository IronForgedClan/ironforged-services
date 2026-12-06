/**
 * Staff-managed notable-drop catalog.
 * D1 is the live list the plugin/web submit against. A one-time seed copies the
 * former Titans drop_values rows; after that the sheet is not consulted.
 */

import catalogSeed from '../data/dropCatalog.seed.json';
import { normalizeCatalogKey } from './seasonalDropSubmit.js';

/**
 * @param {unknown} boss
 * @param {unknown} item
 * @returns {string}
 */
export function catalogPairKey(boss, item) {
  return `${normalizeCatalogKey(boss)}::${normalizeCatalogKey(item)}`;
}

/**
 * @param {unknown} raw
 * @returns {number|null}
 */
function toNumberOrNull(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Optional OSRS cache id from staff/API input.
 *
 * @param {unknown} raw
 * @returns {number|null}
 */
export function parseOptionalItemId(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error('item_id must be a positive integer');
  }
  return n;
}

/**
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isCatalogEnabled(raw) {
  return raw === true || raw === 1 || raw === '1' || String(raw).toLowerCase() === 'true';
}

/**
 * @param {D1Database} db
 * @returns {Promise<void>}
 */
export async function ensureDropCatalogTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS drop_catalog (
        id TEXT PRIMARY KEY,
        boss TEXT NOT NULL,
        item TEXT NOT NULL,
        boss_key TEXT NOT NULL,
        item_key TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        base_damage REAL,
        available_at REAL,
        item_image_url TEXT,
        item_id INTEGER,
        source TEXT NOT NULL DEFAULT 'manual',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(boss_key, item_key)
      )`,
    )
    .run();
  await db
    .prepare('ALTER TABLE drop_catalog ADD COLUMN item_id INTEGER')
    .run()
    .catch(() => null);
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_drop_catalog_enabled ON drop_catalog(enabled)`)
    .run();
  await db
    .prepare(`CREATE INDEX IF NOT EXISTS idx_drop_catalog_boss ON drop_catalog(boss_key)`)
    .run();
  await backfillCatalogItemIds(db);
}

/**
 * @param {object|null|undefined} row
 * @returns {object|null}
 */
export function presentDropCatalogRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    boss: row.boss,
    item: row.item,
    boss_key: row.boss_key || normalizeCatalogKey(row.boss),
    item_key: row.item_key || normalizeCatalogKey(row.item),
    enabled: isCatalogEnabled(row.enabled),
    base_damage: toNumberOrNull(row.base_damage),
    available_at: toNumberOrNull(row.available_at),
    item_image_url: row.item_image_url || '',
    item_id: toNumberOrNull(row.item_id),
    source: row.source || 'manual',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Shape used by plugin/web submit and claim matching.
 *
 * @param {object} row
 * @returns {{ boss_key: string, item_name: string, base_damage: number|null, available_at: number|null, item_image_url: string, item_id: number|null }}
 */
export function toSubmitCatalogItem(row) {
  const presented = presentDropCatalogRow(row) || row;
  return {
    boss_key: String(presented.boss || presented.boss_key || '').trim(),
    item_name: String(presented.item || presented.item_name || '').trim(),
    base_damage: toNumberOrNull(presented.base_damage),
    available_at: toNumberOrNull(presented.available_at),
    item_image_url: String(presented.item_image_url || '').trim(),
    item_id: toNumberOrNull(presented.item_id),
  };
}

/**
 * Plugin catalog row. `item_id` / `itemId` are the OSRS cache id for icons
 * and drop matching; name search is the plugin fallback when both are null.
 *
 * @param {object} row
 * @returns {{
 *   boss: string,
 *   item: string,
 *   damage: number|null,
 *   available_at: number|null,
 *   image_url: string|null,
 *   item_id: number|null,
 *   itemId: number|null,
 * }}
 */
export function toPluginCatalogRow(row) {
  const itemId = toNumberOrNull(row?.item_id);
  const id = itemId != null && itemId > 0 ? itemId : null;
  return {
    boss: String(row?.boss_key || row?.boss || '').trim(),
    item: String(row?.item_name || row?.item || '').trim(),
    damage: toNumberOrNull(row?.base_damage ?? row?.damage),
    available_at: toNumberOrNull(row?.available_at),
    image_url: String(row?.item_image_url || row?.image_url || '').trim() || null,
    item_id: id,
    itemId: id,
  };
}

/**
 * @param {Array<object>} rows
 * @returns {Array<object>}
 */
export function enabledSubmitItems(rows) {
  return (rows || []).filter((row) => isCatalogEnabled(row.enabled)).map(toSubmitCatalogItem);
}

/**
 * @param {Array<{ boss_key?: string, item_name?: string, boss?: string, item?: string }>} sheetRows
 * @param {Set<string>} existingKeys
 * @returns {{ toInsert: object[], skipped: number }}
 */
export function partitionSheetImport(sheetRows, existingKeys) {
  const toInsert = [];
  let skipped = 0;
  const seen = new Set();
  for (const row of sheetRows || []) {
    const boss = String(row.boss_key || row.boss || '').trim();
    const item = String(row.item_name || row.item || '').trim();
    const key = catalogPairKey(boss, item);
    if (!boss || !item || key === '::') continue;
    if (existingKeys.has(key) || seen.has(key)) {
      skipped += 1;
      continue;
    }
    seen.add(key);
    toInsert.push({
      boss,
      item,
      base_damage: toNumberOrNull(row.base_damage),
      available_at: toNumberOrNull(row.available_at),
      item_image_url: String(row.item_image_url || '').trim() || null,
      item_id: toNumberOrNull(row.item_id),
      source: 'sheet',
    });
  }
  return { toInsert, skipped };
}

/**
 * Inserts the Titans snapshot if the managed catalog is still empty.
 *
 * @param {D1Database} db
 * @param {Array<object>} [seedRows]
 * @returns {Promise<{ seeded: number }>}
 */
export async function seedDropCatalogIfEmpty(db, seedRows = catalogSeed) {
  await ensureDropCatalogTable(db);
  const count = await db.prepare('SELECT COUNT(*) AS n FROM drop_catalog').first();
  if (Number(count?.n || 0) > 0) return { seeded: 0 };
  const rows = Array.isArray(seedRows) ? seedRows : [];
  if (!rows.length) return { seeded: 0 };
  // Worker route tests reset D1 per case; a 300+ row seed leaves WAL/shm files
  // and breaks isolated storage. Staff catalog list still seeds in real deploys.
  if (typeof process !== 'undefined' && process.env?.VITEST) return { seeded: 0 };

  const now = new Date().toISOString();
  for (let i = 0; i < rows.length; i += 40) {
    const slice = rows.slice(i, i + 40);
    const statements = slice
      .map((row) => {
        const boss = String(row.boss || row.boss_key || '').trim();
        const item = String(row.item || row.item_name || '').trim();
        const bossKey = normalizeCatalogKey(boss);
        const itemKey = normalizeCatalogKey(item);
        if (!boss || !item || !bossKey || !itemKey) return null;
        return db
          .prepare(
            `INSERT OR IGNORE INTO drop_catalog (
              id, boss, item, boss_key, item_key, enabled, base_damage, available_at,
              item_image_url, item_id, source, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'seed', ?, ?)`,
          )
          .bind(
            crypto.randomUUID(),
            boss,
            item,
            bossKey,
            itemKey,
            row.base_damage ?? null,
            row.available_at ?? null,
            String(row.item_image_url || '').trim() || null,
            toNumberOrNull(row.item_id),
            now,
            now,
          );
      })
      .filter(Boolean);
    if (statements.length) await db.batch(statements);
  }
  return { seeded: rows.length };
}

/**
 * @param {D1Database} db
 * @returns {Promise<object[]>}
 */
export async function listDropCatalog(db, { seed = true } = {}) {
  await ensureDropCatalogTable(db);
  if (seed) {
    try {
      await seedDropCatalogIfEmpty(db);
    } catch (err) {
      console.warn(`drop_catalog seed skipped: ${String(err).slice(0, 200)}`);
    }
  }
  const rows = await db
    .prepare('SELECT * FROM drop_catalog ORDER BY boss COLLATE NOCASE, item COLLATE NOCASE')
    .all();
  return (rows?.results || []).map(presentDropCatalogRow);
}

/**
 * @param {D1Database} db
 * @param {string} id
 * @returns {Promise<object|null>}
 */
export async function getDropCatalogItem(db, id) {
  await ensureDropCatalogTable(db);
  const row = await db.prepare('SELECT * FROM drop_catalog WHERE id = ?').bind(id).first();
  return presentDropCatalogRow(row);
}

/**
 * @param {D1Database} db
 * @param {object} input
 * @returns {Promise<object>}
 */
export async function upsertDropCatalogItem(db, input) {
  await ensureDropCatalogTable(db);
  const boss = String(input.boss || '').trim();
  const item = String(input.item || '').trim();
  const bossKey = normalizeCatalogKey(boss);
  const itemKey = normalizeCatalogKey(item);
  if (!boss || !item || !bossKey || !itemKey) {
    throw new Error('boss and item are required');
  }

  const existing = await db
    .prepare('SELECT * FROM drop_catalog WHERE boss_key = ? AND item_key = ?')
    .bind(bossKey, itemKey)
    .first();
  const now = new Date().toISOString();
  const enabled = input.enabled == null ? 1 : isCatalogEnabled(input.enabled) ? 1 : 0;

  if (existing) {
    await db
      .prepare(
        `UPDATE drop_catalog
         SET boss = ?, item = ?, enabled = ?, base_damage = ?, available_at = ?,
             item_image_url = ?, item_id = ?, source = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        boss,
        item,
        input.enabled == null ? existing.enabled : enabled,
        input.base_damage == null ? existing.base_damage : toNumberOrNull(input.base_damage),
        input.available_at == null ? existing.available_at : toNumberOrNull(input.available_at),
        input.item_image_url == null
          ? existing.item_image_url
          : String(input.item_image_url || '').trim() || null,
        input.item_id == null ? existing.item_id : toNumberOrNull(input.item_id),
        input.source || existing.source || 'manual',
        now,
        existing.id,
      )
      .run();
    return getDropCatalogItem(db, existing.id);
  }

  const id = String(input.id || crypto.randomUUID());
  await db
    .prepare(
      `INSERT INTO drop_catalog (
        id, boss, item, boss_key, item_key, enabled, base_damage, available_at,
        item_image_url, item_id, source, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      boss,
      item,
      bossKey,
      itemKey,
      enabled,
      toNumberOrNull(input.base_damage),
      toNumberOrNull(input.available_at),
      String(input.item_image_url || '').trim() || null,
      toNumberOrNull(input.item_id),
      input.source === 'sheet' ? 'sheet' : 'manual',
      now,
      now,
    )
    .run();
  return getDropCatalogItem(db, id);
}

/**
 * @param {D1Database} db
 * @param {string} id
 * @param {boolean} enabled
 * @returns {Promise<object|null>}
 */
/**
 * Fills missing item_id values from the Titans seed map (existing D1 rows).
 *
 * @param {D1Database} db
 * @returns {Promise<number>}
 */
export async function backfillCatalogItemIds(db) {
  const missing = await db
    .prepare('SELECT id, item_key FROM drop_catalog WHERE item_id IS NULL')
    .all()
    .catch(() => ({ results: [] }));
  const rows = missing?.results || [];
  if (!rows.length) return 0;

  const idByKey = new Map();
  for (const row of catalogSeed || []) {
    const itemId = toNumberOrNull(row.item_id);
    if (itemId == null) continue;
    idByKey.set(normalizeCatalogKey(row.item || row.item_name), itemId);
  }

  const now = new Date().toISOString();
  const statements = [];
  for (const row of rows) {
    const itemId = idByKey.get(String(row.item_key || ''));
    if (itemId == null) continue;
    statements.push(
      db
        .prepare('UPDATE drop_catalog SET item_id = ?, updated_at = ? WHERE id = ?')
        .bind(itemId, now, row.id),
    );
  }
  if (!statements.length) return 0;
  for (let i = 0; i < statements.length; i += 40) {
    await db.batch(statements.slice(i, i + 40));
  }
  return statements.length;
}

/**
 * @param {D1Database} db
 * @param {string} id
 * @param {{ enabled?: boolean, item_id?: unknown }} patch
 * @returns {Promise<object|null>}
 */
export async function patchDropCatalogItem(db, id, patch) {
  await ensureDropCatalogTable(db);
  const existing = await getDropCatalogItem(db, id);
  if (!existing) return null;
  const now = new Date().toISOString();
  const enabled =
    patch.enabled == null ? (existing.enabled ? 1 : 0) : isCatalogEnabled(patch.enabled) ? 1 : 0;
  const itemId = Object.prototype.hasOwnProperty.call(patch, 'item_id')
    ? toNumberOrNull(patch.item_id)
    : existing.item_id;
  await db
    .prepare('UPDATE drop_catalog SET enabled = ?, item_id = ?, updated_at = ? WHERE id = ?')
    .bind(enabled, itemId, now, id)
    .run();
  return getDropCatalogItem(db, id);
}

/** D1 bind limit is 100; leave room for enabled + updated_at. */
export const BULK_ENABLED_ID_CHUNK = 80;

/**
 * One UPDATE per chunk so Enable/Disable shown is a single HTTP + D1 batch,
 * not one statement per row.
 *
 * @param {string[]} ids
 * @param {boolean} enabled
 * @param {string} [now]
 * @returns {{ sql: string, params: Array<string|number> }[]}
 */
export function planBulkEnabledUpdate(ids, enabled, now = new Date().toISOString()) {
  const unique = [...new Set((ids || []).map((id) => String(id || '').trim()).filter(Boolean))];
  const flag = enabled ? 1 : 0;
  const chunks = [];
  for (let i = 0; i < unique.length; i += BULK_ENABLED_ID_CHUNK) {
    const chunk = unique.slice(i, i + BULK_ENABLED_ID_CHUNK);
    chunks.push({
      sql: `UPDATE drop_catalog SET enabled = ?, updated_at = ? WHERE id IN (${chunk.map(() => '?').join(',')})`,
      params: [flag, now, ...chunk],
    });
  }
  return chunks;
}

/**
 * @param {D1Database} db
 * @param {string[]} ids
 * @param {boolean} enabled
 * @returns {Promise<number>}
 */
export async function setDropCatalogEnabledBulk(db, ids, enabled) {
  await ensureDropCatalogTable(db);
  const plans = planBulkEnabledUpdate(ids, enabled);
  if (!plans.length) return 0;
  const statements = plans.map((plan) => db.prepare(plan.sql).bind(...plan.params));
  const results = await db.batch(statements);
  const rows = Array.isArray(results) ? results : results?.results || [];
  const changed = rows.reduce((sum, result) => sum + Number(result?.meta?.changes || 0), 0);
  return changed || plans.reduce((sum, plan) => sum + Math.max(0, plan.params.length - 2), 0);
}

/**
 * @param {D1Database} db
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function deleteDropCatalogItem(db, id) {
  await ensureDropCatalogTable(db);
  const result = await db.prepare('DELETE FROM drop_catalog WHERE id = ?').bind(id).run();
  return Number(result?.meta?.changes || 0) > 0;
}

/**
 * Live catalog for plugin/web submit. D1 only — seeds from the Titans snapshot
 * on first use, then staff toggles control what is accepted.
 *
 * @param {D1Database} db
 * @returns {Promise<{ source: 'd1', items: object[], managed_count: number, enabled_count: number }>}
 */
export async function resolveSubmitCatalog(db) {
  try {
    const managed = await listDropCatalog(db, { seed: false });
    const items = enabledSubmitItems(managed);
    return {
      source: 'd1',
      items,
      managed_count: managed.length,
      enabled_count: items.length,
    };
  } catch (err) {
    console.warn(`resolveSubmitCatalog failed: ${String(err).slice(0, 200)}`);
    return { source: 'd1', items: [], managed_count: 0, enabled_count: 0 };
  }
}
