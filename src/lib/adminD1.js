/**
 * Read-only D1 helpers for the staff console browser.
 * Never runs mutating SQL; table names are validated against sqlite_master.
 */

/** @typedef {'auth'|'event'|'attendance'} D1BindingId */

/**
 * Catalog of D1 bindings exposed to the staff console browser.
 * ATTENDANCE_DB is also used by /attendance/* (ironforged Staff).
 */
export const D1_DATABASES = [
  {
    id: 'auth',
    binding: 'AUTH_DB',
    label: 'auth-db',
    note: 'identity · sessions · RBAC · audit',
  },
  {
    id: 'event',
    binding: 'EVENT_TRACK_DB',
    label: 'event_tracking',
    note: 'clan · seasonal · IF mirror · OSRS · widgets',
  },
  {
    id: 'attendance',
    binding: 'ATTENDANCE_DB',
    label: 'attendance-db',
    note: 'Cruddy SoT · /attendance/*',
  },
];

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_BROWSE = 200;
const MAX_CSV = 5000;
const MAX_QUERY_ROWS = 500;

/**
 * @param {object} env
 * @param {string} id
 * @returns {{ id: string, label: string, note: string, db: D1Database }|null}
 */
export function resolveD1Database(env, id) {
  const meta = D1_DATABASES.find((d) => d.id === id);
  if (!meta) return null;
  const db = env[meta.binding];
  if (!db) return null;
  return { id: meta.id, label: meta.label, note: meta.note, db };
}

/**
 * Reject anything that is not a single read-only statement.
 *
 * @param {string} sql
 * @returns {{ ok: true, sql: string }|{ ok: false, error: string }}
 */
export function assertReadOnlySql(sql) {
  const trimmed = String(sql || '').trim();
  if (!trimmed) return { ok: false, error: 'Empty SQL' };
  // Strip trailing semicolons; reject multi-statement.
  const withoutTrail = trimmed.replace(/;+\s*$/, '');
  if (withoutTrail.includes(';')) {
    return { ok: false, error: 'Multiple statements are not allowed' };
  }
  const upper = withoutTrail.replace(/^\s*\(\s*/, '').toUpperCase();
  const allowed =
    upper.startsWith('SELECT') ||
    upper.startsWith('WITH') ||
    upper.startsWith('EXPLAIN') ||
    upper.startsWith('PRAGMA TABLE_INFO') ||
    upper.startsWith('PRAGMA INDEX_LIST') ||
    upper.startsWith('PRAGMA INDEX_INFO');
  if (!allowed) {
    return {
      ok: false,
      error: 'Only SELECT / WITH / EXPLAIN / PRAGMA table_info|index_* are allowed',
    };
  }
  // Belt-and-suspenders: block obvious write keywords even inside CTE abuse.
  if (
    /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|ATTACH|DETACH|VACUUM|REINDEX)\b/i.test(
      withoutTrail,
    )
  ) {
    return { ok: false, error: 'Mutating keywords are not allowed' };
  }
  return { ok: true, sql: withoutTrail };
}

/**
 * @param {string} name
 * @returns {boolean}
 */
export function isSafeIdent(name) {
  return IDENT_RE.test(String(name || ''));
}

/**
 * @param {D1Database} db
 * @returns {Promise<Array<{ name: string, type: string }>>}
 */
export async function listTables(db) {
  const { results } = await db
    .prepare(
      `SELECT name, type FROM sqlite_master
       WHERE type IN ('table', 'view')
         AND name NOT LIKE 'sqlite_%'
         AND name NOT LIKE '_cf_%'
       ORDER BY type, name`,
    )
    .all();
  return (results || []).map((r) => ({
    name: String(r.name),
    type: String(r.type || 'table'),
  }));
}

/**
 * @param {D1Database} db
 * @param {string} table
 * @returns {Promise<boolean>}
 */
export async function tableExists(db, table) {
  if (!isSafeIdent(table)) return false;
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM sqlite_master
       WHERE type IN ('table', 'view') AND name = ? LIMIT 1`,
    )
    .bind(table)
    .first();
  return Boolean(row?.ok);
}

/**
 * @param {D1Database} db
 * @param {string} table
 * @returns {Promise<number|null>}
 */
export async function countTableRows(db, table) {
  if (!(await tableExists(db, table))) return null;
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first();
  return Number(row?.n) || 0;
}

/**
 * @param {D1Database} db
 * @param {string} table
 * @param {{ limit?: number, offset?: number }} [opts]
 */
export async function browseTable(db, table, opts = {}) {
  if (!(await tableExists(db, table))) {
    return { error: 'Table not found', status: 404 };
  }
  const limit = Math.min(Math.max(1, Number(opts.limit) || 50), MAX_BROWSE);
  const offset = Math.max(0, Number(opts.offset) || 0);
  const total = await countTableRows(db, table);
  const { results } = await db
    .prepare(`SELECT * FROM "${table}" LIMIT ? OFFSET ?`)
    .bind(limit, offset)
    .all();
  const rows = results || [];
  const columns = rows.length > 0 ? Object.keys(rows[0]) : await columnNames(db, table);
  return {
    table,
    columns,
    rows,
    total,
    limit,
    offset,
  };
}

/**
 * @param {D1Database} db
 * @param {string} table
 */
async function columnNames(db, table) {
  const { results } = await db.prepare(`PRAGMA table_info("${table}")`).all();
  return (results || []).map((r) => String(r.name));
}

/**
 * @param {D1Database} db
 * @param {string} sql
 * @param {number} [maxRows]
 */
export async function runReadQuery(db, sql, maxRows = MAX_QUERY_ROWS) {
  const check = assertReadOnlySql(sql);
  if (!check.ok) return { error: check.error, status: 400 };
  const limit = Math.min(Math.max(1, Number(maxRows) || MAX_QUERY_ROWS), MAX_QUERY_ROWS);
  // Wrap to enforce a hard row cap when the caller omitted LIMIT.
  const wrapped = `SELECT * FROM (${check.sql}) AS _yk_q LIMIT ${limit}`;
  try {
    const { results } = await db.prepare(wrapped).all();
    const rows = results || [];
    const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    return { columns, rows, truncated: rows.length >= limit, limit };
  } catch (err) {
    return { error: err?.message || 'Query failed', status: 400 };
  }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function csvEscape(value) {
  if (value == null) return '';
  const s = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * @param {D1Database} db
 * @param {string} table
 * @returns {Promise<{ error: string, status: number }|{ csv: string, filename: string }>}
 */
export async function exportTableCsv(db, table) {
  if (!(await tableExists(db, table))) {
    return { error: 'Table not found', status: 404 };
  }
  const { results } = await db.prepare(`SELECT * FROM "${table}" LIMIT ?`).bind(MAX_CSV).all();
  const rows = results || [];
  const columns = rows.length > 0 ? Object.keys(rows[0]) : await columnNames(db, table);
  const lines = [columns.map(csvEscape).join(',')];
  for (const row of rows) {
    lines.push(columns.map((c) => csvEscape(row[c])).join(','));
  }
  return {
    csv: `${lines.join('\n')}\n`,
    filename: `${table}.csv`,
    rowCount: rows.length,
    capped: rows.length >= MAX_CSV,
  };
}

export { MAX_BROWSE, MAX_CSV, MAX_QUERY_ROWS };
