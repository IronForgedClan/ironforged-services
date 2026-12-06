#!/usr/bin/env node
/**
 * Copies Iron Forged data from the old yume-api databases/buckets (personal Cloudflare account) into this
 * Worker's databases/buckets (Ironforged Clan account). Idempotent: every write is an upsert, R2 copies skip
 * keys already present. Run by hand: rehearsed in test week, for real at cutover.
 *
 *   node scripts/import-from-yume.mjs --from staging --to staging --event <id> [--dry-run]
 *
 * Env: SOURCE_CLOUDFLARE_API_TOKEN / SOURCE_CLOUDFLARE_ACCOUNT_ID (reads; fall back to CLOUDFLARE_*),
 *      both account ids are required and must be the two fixed ids in import-lib (SOURCE_/TARGET_ACCOUNT_ID),
 *      SOURCE_R2_CLOUDFLARE_API_TOKEN (optional: a separate R2-read token for the source bucket reads),
 *      TARGET_CLOUDFLARE_API_TOKEN / TARGET_CLOUDFLARE_ACCOUNT_ID (writes; not needed for --dry-run).
 * The only HTTP call is GET <old prod API>/clan/ranks/config (our own API). A dry run writes nothing anywhere.
 * Reads use `wrangler d1 execute --json SELECT` rather than `d1 export`: export emits SQL text, and the
 * per-event filter needs rows.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseArgs,
  resolveCreds,
  selectRows,
  toUpsertSql,
  insertIfAbsentSql,
  assertClearable,
  urlToKey,
  rankRowsFromApi,
  selectGrants,
  selectUsers,
  dropCacheConfig,
  withDiscordId,
  seededRoleIds,
  teamRoleIds,
  isNotFound,
  parseJsonc,
  assertSourceReadOnly,
} from './import-lib.mjs';
import { missingTables } from './schema-lib.mjs';
import { IF_MANAGED_ROLE_IDS, IF_PROTECTED_ROLE_IDS } from '../src/lib/ironforgedMembershipSync.js';

const OLD_PROD_API = 'https://api.yumekui.sh';
const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE_CONFIG = resolve(HERE, '../../yume-api/wrangler.jsonc');
const TARGET_CONFIG = resolve(HERE, '../wrangler.jsonc');
const CHUNK = 200;

// [table, conflict key, options]. Not copied: sessions, rate_limits, sheet_cache, wom/item caches, ironforged_* mirror, older events.
// omit: columns left out of the insert (autoincrement ids, so the target keeps its own). clear: the table has no natural key,
// so a real run empties the target copy first. prep: narrows the rows (ctx holds the tables already read).
// Order matters: users is scoped by the tables before it.
const ids = (rows) => rows.map((r) => r.discord_id);
const DBS = {
  event_tracking: [
    ['seasonal_events', 'id'],
    ['seasonal_signups', ['event_id', 'discord_id']],
    ['seasonal_signup_groups', 'id'],
    ['seasonal_signup_members', ['group_id', 'rsn_key']],
    ['seasonal_teams', ['event_id', 'slot']],
    ['delve_tasks', 'id'],
    ['delve_rows', ['event_id', 'row_index']],
    ['delve_boards', ['event_id', 'team_slot', 'row_index', 'col_index']],
    ['drop_inbox', 'id'],
    // The natural key (boss_key, item_key) is the conflict target; id is inserted (it is nullable TEXT) but a target row keeps its own.
    ['drop_catalog', ['boss_key', 'item_key'], { keepOnUpdate: ['id'] }],
    ['homepage_slides', 'id'],
    ['forge_heat', 'date'],
    ['forge_heat_member_seen', 'rsn'],
    ['clan_members', 'discord_id', { omit: ['id'], orphanKey: 'rsn' }],
    ['clan_suggestions', 'id'],
    ['clan_app_config', 'key', { prep: dropCacheConfig }],
  ],
  'auth-db': [
    [
      'rbac_user_roles',
      ['discord_id', 'role_id'],
      { prep: (rows, ctx) => selectGrants(rows, ctx.teamRoles) },
    ],
    [
      'users',
      'discord_id',
      {
        omit: ['id'],
        prep: (rows, ctx) =>
          selectUsers(rows, [
            ids(ctx.clan_members),
            ids(ctx.seasonal_signups),
            ids(ctx.rbac_user_roles),
          ]),
      },
    ],
  ],
  // attendance has no unique key (rows are name/event/date/host), so a real run clears the target table first.
  'attendance-db': [
    ['attendance', 'id', { clear: true }],
    ['attendance_name_sync_state', 'id'],
  ],
};
// Columns that hold an image: rewritten to R2 keys on the way in.
const IMAGE_COLUMNS = { drop_inbox: ['screenshot_url'], homepage_slides: ['image_url', 'r2_key'] };

const WIN = process.platform === 'win32';
function wrangler(args, creds, config, staging) {
  if (config === SOURCE_CONFIG) assertSourceReadOnly(args);
  const full = ['wrangler', ...args, '--config', config, ...(staging ? ['--env', 'staging'] : [])];
  return execFileSync(
    'npx',
    full.map((a) => (WIN && /\s/.test(a) ? `"${a}"` : a)),
    {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      shell: WIN,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...creds },
    },
  );
}
const redact = (s, creds) =>
  Object.values(creds).reduce((t, v) => (v ? t.split(v).join('***') : t), String(s));
const fail = (err, creds) =>
  new Error(
    redact(String(err.stderr || err.message), creds)
      .split('\n')
      .slice(0, 6)
      .join('\n'),
  );

/** Bucket name for a binding, read from a wrangler.jsonc. */
function bucketName(config, binding, staging) {
  const json = parseJsonc(readFileSync(config, 'utf8'));
  const list = (staging ? json.env?.staging?.r2_buckets : json.r2_buckets) ?? [];
  const b = list.find((x) => x.binding === binding)?.bucket_name;
  if (!b || /^todo/i.test(b)) throw new Error(`No bucket configured for ${binding} in ${config}.`);
  return b;
}

function readTable(db, table, creds, staging) {
  const name = staging ? `${db}-dev` : db;
  try {
    const run = (sql) =>
      JSON.parse(
        wrangler(
          ['d1', 'execute', name, '--remote', '--json', '--command', sql],
          creds,
          SOURCE_CONFIG,
          staging,
        ),
      )[0]?.results ?? [];
    const rows = run(`SELECT * FROM ${table}`);
    const count = Number(run(`SELECT COUNT(*) AS c FROM ${table}`)[0]?.c);
    if (count !== rows.length)
      throw new Error(
        `${table}: COUNT(*) is ${count} but the read returned ${rows.length} rows; refusing.`,
      );
    return rows;
  } catch (e) {
    if (/no such table/i.test(String(e.stderr || e.message))) return null;
    throw fail(e, creds);
  }
}

/** Rewrites image columns to keys. Returns the keys to copy (with where they sit in the old bucket) and a count of values left alone. */
function rewriteImages(table, rows, eventId, wanted) {
  let unmapped = 0;
  for (const row of rows) {
    for (const col of IMAGE_COLUMNS[table] ?? []) {
      const old = row[col];
      if (old == null || old === '') continue;
      // homepage r2_key is already the key; image_url may hold the old URL.
      const key = urlToKey(old, eventId);
      if (!key) {
        unmapped++;
        continue;
      }
      let srcPath = String(old).replace(/^https?:\/\/[^/]+\//, '');
      if (!srcPath || srcPath === old) srcPath = key;
      wanted.set(key, new Set([...(wanted.get(key) ?? []), srcPath.split('?')[0], key]));
      row[col] = key;
    }
    if (table === 'homepage_slides' && String(row.image_url).startsWith('homepage-slides/'))
      row.r2_key = row.image_url;
  }
  return unmapped;
}

const contentType = (k) =>
  ({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
  })[k.split('.').pop().toLowerCase()] ?? 'application/octet-stream';

function copyObjects(wanted, creds, srcBuckets, dstBucket, staging) {
  const tmp = mkdtempSync(join(tmpdir(), 'if-import-'));
  const file = join(tmp, 'obj');
  const stats = { copied: 0, skipped: 0, missing: [] };
  for (const [key, candidates] of wanted) {
    try {
      wrangler(
        ['r2', 'object', 'get', `${dstBucket}/${key}`, '--remote', '--file', file],
        creds.target,
        TARGET_CONFIG,
        staging,
      );
      stats.skipped++;
      continue;
    } catch (e) {
      if (!isNotFound(e.stderr || e.message)) throw fail(e, creds.target);
    }
    let found = false;
    for (const bucket of srcBuckets) {
      for (const path of candidates) {
        try {
          wrangler(
            ['r2', 'object', 'get', `${bucket}/${path}`, '--remote', '--file', file],
            creds.sourceR2,
            SOURCE_CONFIG,
            staging,
          );
          found = true;
        } catch (e) {
          if (!isNotFound(e.stderr || e.message)) throw fail(e, creds.sourceR2);
        }
        if (found) break;
      }
      if (found) break;
    }
    if (!found) {
      stats.missing.push(key);
      continue;
    }
    try {
      wrangler(
        [
          'r2',
          'object',
          'put',
          `${dstBucket}/${key}`,
          '--remote',
          '--file',
          file,
          '--content-type',
          contentType(key),
        ],
        creds.target,
        TARGET_CONFIG,
        staging,
      );
    } catch (e) {
      throw fail(e, creds.target);
    }
    stats.copied++;
  }
  return stats;
}

// New database names (wrangler.jsonc); the old ones are the keys of DBS.
const NEW_DB = {
  'auth-db': 'ironforged-auth',
  event_tracking: 'ironforged-events',
  'attendance-db': 'ironforged-attendance',
};

function writeRows(db, table, pk, rows, creds, staging, opts = {}) {
  const name = NEW_DB[db] + (staging ? '-dev' : '');
  const dir = mkdtempSync(join(tmpdir(), 'if-import-'));
  if (opts.orphans?.length) {
    const file = join(dir, `${table}-orphans.sql`);
    writeFileSync(file, insertIfAbsentSql(table, opts.orphans, opts.orphanKey, opts));
    try {
      wrangler(['d1', 'execute', name, '--remote', '--file', file], creds, TARGET_CONFIG, staging);
    } catch (e) {
      throw fail(e, creds);
    }
  }
  if (opts.clear) {
    try {
      wrangler(
        ['d1', 'execute', name, '--remote', '--command', `DELETE FROM ${table}`],
        creds,
        TARGET_CONFIG,
        staging,
      );
    } catch (e) {
      throw fail(e, creds);
    }
    console.log(`  cleared target ${table} before insert`);
  }
  for (let i = 0; i < rows.length; i += CHUNK) {
    const file = join(dir, `${table}-${i}.sql`);
    writeFileSync(file, toUpsertSql(table, rows.slice(i, i + CHUNK), pk, opts));
    try {
      wrangler(['d1', 'execute', name, '--remote', '--file', file], creds, TARGET_CONFIG, staging);
    } catch (e) {
      throw fail(e, creds);
    }
  }
}

/** Stops before any source read when a target database has no tables yet (a fresh D1). */
function assertTargetSchema(creds, staging) {
  const required = {
    ...Object.fromEntries(Object.entries(DBS).map(([db, t]) => [db, t.map((x) => x[0])])),
  };
  required.event_tracking.push('clan_rank_config');
  for (const [db, tables] of Object.entries(required)) {
    const name = NEW_DB[db] + (staging ? '-dev' : '');
    let out;
    try {
      out = wrangler(
        [
          'd1',
          'execute',
          name,
          '--remote',
          '--json',
          '--command',
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        ],
        creds,
        TARGET_CONFIG,
        staging,
      );
    } catch (e) {
      throw fail(e, creds);
    }
    const have = JSON.parse(out)[0].results.map((r) => r.name);
    const missing = missingTables(tables, have);
    if (missing.length)
      throw new Error(
        `${name} is missing ${missing.join(', ')}: run npm run db:schema:${staging ? 'staging' : 'prod'}:doppler first.`,
      );
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const creds = resolveCreds(process.env, args.dryRun);
  const staging = args.from === 'staging';
  if (!args.dryRun) assertTargetSchema(creds.target, staging);
  console.log(
    `import ${args.from} -> ${args.to}, event ${args.eventId}${args.dryRun ? ' (dry run: nothing is written)' : ''}`,
  );

  const seeded = seededRoleIds(readFileSync(resolve(HERE, '../src/db/init.js'), 'utf8'));
  const ctx = { teamRoles: teamRoleIds(seeded, IF_MANAGED_ROLE_IDS, IF_PROTECTED_ROLE_IDS) };
  const plan = []; // [db, table, pk, rows, opts]
  const wanted = new Map(); // new key -> candidate source paths
  for (const [db, tables] of Object.entries(DBS)) {
    for (const [table, pk, opts = {}] of tables) {
      const all = readTable(db, table, creds.source, staging);
      if (all === null) {
        console.log(`  ${table}: not in source, skipped`);
        continue;
      }
      let rows = selectRows(table, all, args.eventId);
      if (opts.prep) rows = opts.prep(rows, ctx);
      let orphans = [];
      if (opts.orphanKey) ({ keep: rows, rest: orphans } = withDiscordId(rows));
      if (opts.clear) assertClearable(table, rows);
      ctx[table] = rows;
      const unmapped = rewriteImages(table, rows, args.eventId, wanted);
      plan.push([db, table, pk, rows, { ...opts, orphans }]);
      console.log(
        `  ${db}.${table}: ${rows.length} of ${all.length} rows${orphans.length ? `, plus ${orphans.length} without discord_id (insert if absent)` : ''}${unmapped ? `, ${unmapped} image values that are not R2 images (static paths etc., kept as is)` : ''}`,
      );
    }
  }

  const res = await fetch(`${OLD_PROD_API}/clan/ranks/config`);
  if (!res.ok) throw new Error(`GET /clan/ranks/config answered ${res.status}`);
  const body = await res.json();
  const ranks = rankRowsFromApi(body);
  for (const r of body.ranks ?? []) {
    const k = urlToKey(r.icon_url, null);
    if (k) wanted.set(k, new Set([k]));
  }
  console.log(
    `  event_tracking.clan_rank_config: ${ranks.length} rows from ${OLD_PROD_API}/clan/ranks/config`,
  );
  console.log(`  R2 objects referenced: ${wanted.size}`);
  if (args.dryRun) return console.log('dry run done; no writes, no R2 puts.');

  if (args.skipR2)
    console.log('  R2: skipped (--skip-r2); copy the referenced objects separately.');
  else {
    const srcBuckets = ['SUBMISSIONS_BUCKET', 'EVENT_SUBMISSIONS_BUCKET'].map((b) =>
      bucketName(SOURCE_CONFIG, b, staging),
    );
    const dst = bucketName(TARGET_CONFIG, 'SUBMISSIONS_BUCKET', staging);
    const r2 = copyObjects(wanted, creds, srcBuckets, dst, staging);
    console.log(
      `  R2: copied ${r2.copied}, already there ${r2.skipped}, not found in source ${r2.missing.length}`,
    );
    for (const k of r2.missing) console.log(`    missing: ${k}`);
  }
  for (const [db, table, pk, rows, opts] of plan)
    if (rows.length || opts.clear || opts.orphans.length)
      writeRows(db, table, pk, rows, creds.target, staging, opts);
  if (ranks.length)
    writeRows('event_tracking', 'clan_rank_config', 'rank_name', ranks, creds.target, staging);
  console.log('import done.');
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
