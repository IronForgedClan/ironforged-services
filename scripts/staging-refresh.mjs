#!/usr/bin/env node
/**
 * One-shot staging refresh: replaces staging's event database copies of the prod-mirrored tables plus
 * the active seasonal event (sign-ups, groups, members, teams, Delve tasks/rows/boards) and drop_catalog
 * with prod's. Until prod's own copy runs after each cron job (src/lib/stagingCopy.js) this is how staging
 * catches up, and it resets what that copy cannot (deleted rows).
 *
 * Zero third-party calls: prod is read with SELECTs on its own D1; the only write goes to the staging D1.
 * It backs staging up first (D1 export into _backups/, local only) and prints the Time Travel bookmark.
 * Attendance is not refreshed: only its sync-state row is mirrored, and that arrives with the next copy.
 *
 *   npm run staging:refresh      (Doppler ironforged-ci/prd; needs the clan CLOUDFLARE_API_TOKEN / ACCOUNT_ID)
 */
import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COPY_PLAN } from '../src/lib/stagingCopy.js';
import { clanCreds } from './schema-lib.mjs';

const CONFIG = resolve(dirname(fileURLToPath(import.meta.url)), '../wrangler.jsonc');
const PROD_DB = 'ironforged-events';
const STAGING_DB = 'ironforged-events-dev';
const BACKUP_ROOT = 'O:/nexus_workspace/_backups';
const WIN = process.platform === 'win32';

/** Tables keyed by event_id that follow the replaced event around. */
const EVENT_TABLES = [
  'seasonal_teams',
  'seasonal_signups',
  'seasonal_signup_groups',
  'seasonal_signup_members',
  'delve_tasks',
  'delve_rows',
  'delve_boards',
];
/** Replaced in full, whatever the event. */
const FULL_TABLES = [
  'drop_catalog',
  ...Object.values(COPY_PLAN)
    .filter((p) => p.db === 'EVENT_TRACK_DB')
    .flatMap((p) => p.tables.map((t) => t.name)),
];

/** SQL literal for one value; quotes are doubled so a name like O'Brien survives. */
export const lit = (v) =>
  v === null || v === undefined
    ? 'NULL'
    : typeof v === 'number' || typeof v === 'bigint'
      ? String(v)
      : `'${String(v).replace(/'/g, "''")}'`;

/** One INSERT per row with every column named, restricted to columns both databases have. */
export function insertSql(table, rows, columns) {
  return rows.map(
    (r) =>
      `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map((c) => lit(r[c])).join(', ')});`,
  );
}

// Self-check: an apostrophe, a NULL and a number come out right.
assert.equal(
  insertSql('t', [{ a: "O'Brien", b: null, c: 5 }], ['a', 'b', 'c'])[0],
  `INSERT INTO "t" ("a", "b", "c") VALUES ('O''Brien', NULL, 5);`,
);

function wrangler(args, creds) {
  return execFileSync(
    'npx',
    ['wrangler', ...args].map((a) => (WIN && /\s/.test(a) ? `"${a}"` : a)),
    {
      encoding: 'utf8',
      maxBuffer: 512 * 1024 * 1024,
      shell: WIN,
      env: { ...process.env, ...creds },
    },
  );
}

/** Read-only query on prod (top-level config) or staging (--env staging). Refuses anything but SELECT/PRAGMA. */
function query(creds, target, sql) {
  assert.match(sql, /^(SELECT|PRAGMA)\b/i, 'only reads go through query()');
  const args =
    target === 'prod'
      ? ['d1', 'execute', PROD_DB, '--remote', '--config', CONFIG, '--json', '--command', sql]
      : [
          'd1',
          'execute',
          STAGING_DB,
          '--env',
          'staging',
          '--remote',
          '--config',
          CONFIG,
          '--json',
          '--command',
          sql,
        ];
  return JSON.parse(wrangler(args, creds))[0]?.results ?? [];
}

const creds = clanCreds(process.env);
const day = new Date().toISOString().slice(0, 10);
const backupDir = join(BACKUP_ROOT, `d1-${day}`);
mkdirSync(backupDir, { recursive: true });
const backupFile = join(backupDir, `${STAGING_DB}-before-refresh-${Date.now()}.sql`);

// 1. Back staging up, and note the bookmark that can roll it back.
wrangler(
  [
    'd1',
    'export',
    STAGING_DB,
    '--env',
    'staging',
    '--remote',
    '--config',
    CONFIG,
    '--output',
    backupFile,
  ],
  creds,
);
console.log(`backup: ${backupFile}`);
console.log(
  wrangler(['d1', 'time-travel', 'info', STAGING_DB, '--env', 'staging', '--config', CONFIG], creds)
    .split('\n')
    .filter((l) => /bookmark/i.test(l))
    .join('\n'),
);

// 2. Which event is "the active one" on each side (same ordering as getActiveSeasonalEvent).
const pick = (target) =>
  query(
    creds,
    target,
    `SELECT id FROM seasonal_events WHERE status IN ('active','draft','ended','complete','completed') ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END, updated_at DESC LIMIT 1`,
  )[0]?.id;
const prodEvent = pick('prod');
const stagingEvent = pick('staging');
const replacedIds = [...new Set([prodEvent, stagingEvent].filter(Boolean))];
console.log(
  `prod event: ${prodEvent ?? 'none'}; staging's own active event: ${stagingEvent ?? 'none'}`,
);

// 3. Build the replacement SQL from prod rows.
const stagingCols = (table) =>
  query(creds, 'staging', `PRAGMA table_info("${table}")`).map((c) => c.name);
const sql = [];
const expected = {};
function replace(table, where, whereSql) {
  const theirs = stagingCols(table);
  const ours = query(creds, 'prod', `PRAGMA table_info("${table}")`).map((c) => c.name);
  if (!theirs.length || !ours.length)
    return console.log(`skipped ${table}: missing on ${theirs.length ? 'prod' : 'staging'}`);
  const columns = ours.filter((c) => theirs.includes(c));
  const dropped = ours.filter((c) => !theirs.includes(c));
  if (dropped.length) console.log(`${table}: staging lacks ${dropped.join(', ')}; not copied`);
  const rows = query(
    creds,
    'prod',
    `SELECT ${columns.map((c) => `"${c}"`).join(', ')} FROM "${table}"${whereSql}`,
  );
  sql.push(...insertSql(table, rows, columns));
  expected[table] = { count: rows.length, where };
}

const ids = replacedIds.map(lit).join(', ');
if (replacedIds.length) {
  for (const t of EVENT_TABLES) sql.push(`DELETE FROM "${t}" WHERE "event_id" IN (${ids});`);
  sql.push(`DELETE FROM "drop_inbox" WHERE "event_id" IN (${ids});`);
  sql.push(`DELETE FROM "seasonal_events" WHERE "id" IN (${ids});`);
}
for (const t of FULL_TABLES) sql.push(`DELETE FROM "${t}";`);
if (prodEvent) {
  replace('seasonal_events', `"id" = ${lit(prodEvent)}`, ` WHERE "id" = ${lit(prodEvent)}`);
  for (const t of EVENT_TABLES)
    replace(t, `"event_id" = ${lit(prodEvent)}`, ` WHERE "event_id" = ${lit(prodEvent)}`);
}
for (const t of FULL_TABLES) replace(t, '1 = 1', '');

// 4. Apply to staging only, then check the counts.
const file = join(mkdtempSync(join(tmpdir(), 'staging-refresh-')), 'refresh.sql');
writeFileSync(file, sql.join('\n') + '\n');
const writeArgs = [
  'd1',
  'execute',
  STAGING_DB,
  '--env',
  'staging',
  '--remote',
  '--config',
  CONFIG,
  '--file',
  file,
];
assert.ok(
  writeArgs.includes(STAGING_DB) && !writeArgs.includes(PROD_DB),
  'the write targets staging only',
);
wrangler(writeArgs, creds);

let bad = 0;
for (const [table, { count, where }] of Object.entries(expected)) {
  const n = query(creds, 'staging', `SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`)[0].n;
  console.log(`${table}: ${n}${n === count ? '' : `  (expected ${count})`}`);
  if (n !== count) bad++;
}
if (bad) {
  console.error(`${bad} table(s) differ from prod; restore from ${backupFile} if needed.`);
  process.exit(1);
}
