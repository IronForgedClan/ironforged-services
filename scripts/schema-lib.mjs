/**
 * Pure helpers for scripts/apply-schema.mjs and the import's table check. The Worker creates its tables
 * lazily per route, so a brand-new D1 has none; this replays src/db/init.js on an in-memory SQLite and
 * keeps the statements that succeed, so the schema is exactly what the Worker would build.
 */
import { DatabaseSync } from 'node:sqlite';
import { TARGET_ACCOUNT_ID } from './import-lib.mjs';

const lit = (v) =>
  v === null || v === undefined
    ? 'NULL'
    : typeof v === 'number'
      ? String(v)
      : `'${String(v).replace(/'/g, "''")}'`;

/** Fake D1 whose run() executes on SQLite and logs the statement (parameters inlined) only on success. */
function recorder(log) {
  const mem = new DatabaseSync(':memory:');
  const stmt = (sql, params = []) => ({
    bind: (...p) => stmt(sql, p),
    async run() {
      mem.prepare(sql).run(...params); // throws like D1; init.js's own try/catch decides
      let i = 0;
      log.push(
        sql
          .replace(/\?/g, () => lit(params[i++]))
          .trim()
          .replace(/;?$/, ';'),
      );
      return { success: true };
    },
  });
  return { prepare: (sql) => stmt(sql) };
}

/**
 * Statements per database. ALTERs that the fresh CREATE already covers fail here and are dropped, as in
 * the Worker. The ALTERs that remain (columns added after the CREATE) are not re-runnable: see schemaSteps.
 */
export async function recordSchema() {
  const init = await import('../src/db/init.js');
  const plan = {
    auth: [init.initAuthTables, init.seedIronforgedRbacDefaults],
    events: [init.initClanTables],
    attendance: [init.initAttendanceTables],
  };
  const out = {};
  for (const [name, fns] of Object.entries(plan)) {
    const log = [];
    const db = recorder(log); // one SQLite per database: the seed needs the tables created before it
    for (const fn of fns) await fn(db);
    out[name] = log;
  }
  return out;
}

/**
 * Splits recorded statements into order-preserving steps. Everything but ALTER is IF NOT EXISTS / OR IGNORE,
 * so consecutive ones share a step; each ALTER ADD COLUMN is its own step that tolerates "duplicate column"
 * (SQLite has no IF NOT EXISTS for columns), which is what makes a re-run a no-op.
 */
export function schemaSteps(statements) {
  const steps = [];
  for (const sql of statements) {
    const alter = /^ALTER\b/i.test(sql);
    const last = steps.at(-1);
    if (!alter && last && !last.alter) last.sql += `\n${sql}`;
    else steps.push({ sql, alter });
  }
  return steps;
}

export const isDuplicateColumn = (message) => /duplicate column name/i.test(String(message));

/** Wrangler env for the clan account only; anything else is refused (the personal account is never a target). */
export function clanCreds(env) {
  if (!env.CLOUDFLARE_API_TOKEN) throw new Error('CLOUDFLARE_API_TOKEN is not set.');
  if (env.CLOUDFLARE_ACCOUNT_ID !== TARGET_ACCOUNT_ID)
    throw new Error(`Refused: CLOUDFLARE_ACCOUNT_ID must be ${TARGET_ACCOUNT_ID}.`);
  return {
    CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: TARGET_ACCOUNT_ID,
  };
}

export const missingTables = (required, existing) => required.filter((t) => !existing.includes(t));
