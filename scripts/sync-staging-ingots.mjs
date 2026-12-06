#!/usr/bin/env node
/**
 * Copies Iron Forged ingot balances from prod D1 (read-only SELECT) into staging D1, because staging runs no
 * mirror cron and its ingots never refresh. Run by hand; there is no schedule (GitHub holds no secrets).
 * No Iron Forged API calls: prod's own mirror keeps prod current.
 *
 * usage: doppler run --project ironforged-ci --config prd -- node scripts/sync-staging-ingots.mjs
 * (needs only CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID)
 */
import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const PROD_DB = 'event_tracking';
const STAGING_DB = 'event_tracking-dev';
const COLS = ['member_id', 'discord_id', 'nickname', 'ingots', 'synced_at'];

const q = (v) =>
  v === null || v === undefined
    ? 'NULL'
    : typeof v === 'number'
      ? String(v)
      : `'${String(v).replace(/'/g, "''")}'`;

/** One upsert per row; keyed on member_id, which both mirrors take from the same Iron Forged member ids. */
export function buildUpsertSql(rows) {
  return rows
    .map(
      (r) =>
        `INSERT INTO ironforged_ingots (${COLS.join(', ')}) VALUES (${COLS.map((c) => q(r[c])).join(', ')}) ` +
        `ON CONFLICT(member_id) DO UPDATE SET discord_id = excluded.discord_id, nickname = excluded.nickname, ingots = excluded.ingots, synced_at = excluded.synced_at;`,
    )
    .join('\n');
}

// Self-check: quoting survives an apostrophe and nulls stay NULL.
assert.equal(
  buildUpsertSql([
    { member_id: 'm1', discord_id: null, nickname: "O'Brien", ingots: 5, synced_at: 't' },
  ])
    .split(' VALUES ')[1]
    .split(' ON ')[0],
  "('m1', NULL, 'O''Brien', 5, 't')",
);

// Windows needs a shell to find npx.cmd, and the shell splits on spaces, so quote those args there.
const WIN = process.platform === 'win32';
const wrangler = (args) =>
  execFileSync(
    'npx',
    ['wrangler', ...args].map((a) => (WIN && /\s/.test(a) ? `"${a}"` : a)),
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      shell: WIN,
    },
  );

const out = wrangler([
  'd1',
  'execute',
  PROD_DB,
  '--remote',
  '--json',
  '--command',
  `SELECT ${COLS.join(', ')} FROM ironforged_ingots`,
]);
const rows = JSON.parse(out)[0]?.results ?? [];
if (!rows.length) {
  console.log('prod returned no ingot rows; nothing written');
  process.exit(0);
}

const file = join(mkdtempSync(join(tmpdir(), 'ingots-')), 'upsert.sql');
writeFileSync(file, buildUpsertSql(rows));
const writeArgs = ['d1', 'execute', STAGING_DB, '--env', 'staging', '--remote', '--file', file];
// Guard: the only write this script makes is to the staging database.
assert.ok(
  writeArgs.includes('--env') && writeArgs.includes(STAGING_DB) && !writeArgs.includes(PROD_DB),
);
wrangler(writeArgs);
console.log(`copied ${rows.length} ingot balances prod → staging`);
