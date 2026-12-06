/**
 * Unit tests for scripts/import-lib.mjs (run by `node --test`, CI "Import script tests"): image URL
 * to R2 key mapping, row and grant selection, upsert SQL, argument and credential checks.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import {
  urlToKey,
  selectRows,
  toUpsertSql,
  parseArgs,
  resolveCreds,
  parseJsonc,
  rankRowsFromApi,
  teamRoleIds,
  seededRoleIds,
  selectGrants,
  selectUsers,
  dropCacheConfig,
  isNotFound,
  withDiscordId,
  insertIfAbsentSql,
  assertClearable,
  assertSourceReadOnly,
} from './import-lib.mjs';
import { IF_MANAGED_ROLE_IDS, IF_PROTECTED_ROLE_IDS } from '../src/lib/ironforgedMembershipSync.js';

test('urlToKey: drop screenshots go under the event', () => {
  assert.equal(
    urlToKey('https://imgs-events.yume-api.yumekui.sh/drops/abc.png', 12),
    'seasonal-drops/12/abc.png',
  );
  assert.equal(urlToKey('https://x.r2.dev/seasonal-drops/7/a.png', 12), 'seasonal-drops/7/a.png');
  assert.equal(urlToKey('seasonal-drops/7/a.png', 12), 'seasonal-drops/7/a.png');
});

test('urlToKey: homepage slides, route form and R2 public url', () => {
  assert.equal(
    urlToKey('https://api.yumekui.sh/clan/homepage-slides/file/u-1.webp', 12),
    'homepage-slides/u-1.webp',
  );
  assert.equal(
    urlToKey('https://pub-abc.r2.dev/homepage-slides/u-1.webp', 12),
    'homepage-slides/u-1.webp',
  );
  assert.equal(urlToKey('homepage-slides/u-1.webp', 12), 'homepage-slides/u-1.webp');
});

test('urlToKey: rank icons on every old image host', () => {
  for (const h of ['imgs.ironforged-events.emuy.gg', 'imgs.yume-api.yumekui.sh', 'imgs.emuy.gg']) {
    assert.equal(urlToKey(`https://${h}/rank-icons/iron.png`, 12), 'rank-icons/iron.png');
  }
});

test('urlToKey: unknown hosts, traversal and blanks are null', () => {
  assert.equal(urlToKey('https://evil.example/drops/abc.png', 12), null);
  assert.equal(urlToKey('https://evil.example/rank-icons/a.png', 12), null);
  assert.equal(urlToKey('https://imgs.emuy.gg/rank-icons/../a.png', 12), null);
  assert.equal(urlToKey('', 12), null);
  assert.equal(urlToKey(null, 12), null);
});

test('selectRows keeps only the chosen event, passes global tables through', () => {
  const rows = [
    { event_id: 12, a: 1 },
    { event_id: '13', a: 2 },
    { event_id: '12', a: 3 },
  ];
  assert.deepEqual(
    selectRows('seasonal_signups', rows, 12).map((r) => r.a),
    [1, 3],
  );
  assert.deepEqual(selectRows('seasonal_events', [{ id: '12' }, { id: '9' }], 12), [{ id: '12' }]);
  assert.equal(selectRows('clan_members', [{ id: 1 }, { id: 2 }], 12).length, 2);
});

test('toUpsertSql run twice leaves one row and updates it', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE t (a TEXT, b INTEGER, "offset" INTEGER, n TEXT, PRIMARY KEY (a, b))');
  const rows = [{ a: "O'Brien", b: 1, offset: 5, n: null }];
  db.exec(toUpsertSql('t', rows, ['a', 'b']));
  db.exec(toUpsertSql('t', [{ ...rows[0], offset: 6 }], ['a', 'b']));
  const got = db.prepare('SELECT * FROM t').all();
  assert.equal(got.length, 1);
  assert.equal(got[0].a, "O'Brien");
  assert.equal(got[0].offset, 6);
  assert.equal(got[0].n, null);
  // pk-only table: DO NOTHING, still idempotent
  db.exec('CREATE TABLE k (a TEXT PRIMARY KEY)');
  db.exec(toUpsertSql('k', [{ a: 'x' }], ['a']) + toUpsertSql('k', [{ a: 'x' }], ['a']));
  assert.equal(db.prepare('SELECT count(*) c FROM k').get().c, 1);
});

test('parseArgs refuses cross-environment copies and bad input', () => {
  assert.deepEqual(
    parseArgs(['--from', 'staging', '--to', 'staging', '--event', '12', '--dry-run']),
    {
      from: 'staging',
      to: 'staging',
      eventId: '12',
      dryRun: true,
      skipR2: false,
    },
  );
  assert.equal(
    parseArgs(['--from', 'prod', '--to', 'prod', '--event', '1', '--skip-r2']).skipR2,
    true,
  );
  assert.throws(
    () => parseArgs(['--from', 'staging', '--to', 'prod', '--event', '1']),
    /same environment/,
  );
  assert.throws(
    () => parseArgs(['--from', 'prod', '--to', 'staging', '--event', '1']),
    /same environment/,
  );
  assert.throws(() => parseArgs(['--from', 'prod', '--to', 'prod']), /--event/);
  assert.throws(() => parseArgs(['--from', 'dev', '--to', 'dev', '--event', '1']), /--from/);
});

const OLD = 'e469b73f199408a0796fc241684711bf';
const NEW = '32217a5b1ee3b66d4e27fdd0b7eae651';

test('resolveCreds: SOURCE_* wins, falls back for reads, dry run needs no TARGET_*, names only in errors', () => {
  const env = { CLOUDFLARE_API_TOKEN: 'secret-a', CLOUDFLARE_ACCOUNT_ID: OLD };
  const c = resolveCreds(env, true);
  assert.deepEqual(c.source, { CLOUDFLARE_API_TOKEN: 'secret-a', CLOUDFLARE_ACCOUNT_ID: OLD });
  assert.equal(c.target, null);
  assert.throws(
    () => resolveCreds(env, false),
    (e) => /TARGET_CLOUDFLARE_API_TOKEN/.test(e.message) && !e.message.includes('secret-a'),
  );
  const full = resolveCreds(
    {
      ...env,
      SOURCE_CLOUDFLARE_API_TOKEN: 's',
      SOURCE_CLOUDFLARE_ACCOUNT_ID: OLD,
      TARGET_CLOUDFLARE_API_TOKEN: 't',
      TARGET_CLOUDFLARE_ACCOUNT_ID: NEW,
    },
    false,
  );
  assert.equal(full.source.CLOUDFLARE_API_TOKEN, 's');
  assert.equal(full.target.CLOUDFLARE_ACCOUNT_ID, NEW);
  assert.throws(() => resolveCreds({}, true), /SOURCE_CLOUDFLARE_API_TOKEN/);
});

test('resolveCreds: refuses unless source is the old account and target the Ironforged Clan account', () => {
  const ok = {
    SOURCE_CLOUDFLARE_API_TOKEN: 's',
    SOURCE_CLOUDFLARE_ACCOUNT_ID: OLD,
    TARGET_CLOUDFLARE_API_TOKEN: 't',
    TARGET_CLOUDFLARE_ACCOUNT_ID: NEW,
  };
  assert.doesNotThrow(() => resolveCreds(ok, false));
  const bad = [
    { SOURCE_CLOUDFLARE_ACCOUNT_ID: undefined }, // wrangler would guess the account
    { SOURCE_CLOUDFLARE_ACCOUNT_ID: NEW },
    { SOURCE_CLOUDFLARE_ACCOUNT_ID: 'other' },
    { TARGET_CLOUDFLARE_ACCOUNT_ID: OLD }, // writes into the old account
    { TARGET_CLOUDFLARE_ACCOUNT_ID: 'other' },
    { SOURCE_CLOUDFLARE_ACCOUNT_ID: NEW, TARGET_CLOUDFLARE_ACCOUNT_ID: NEW },
  ];
  for (const b of bad) assert.throws(() => resolveCreds({ ...ok, ...b }, false), /Refused/);
  // A dry run writes nothing but still reads only from the old account.
  assert.throws(() => resolveCreds({ ...ok, SOURCE_CLOUDFLARE_ACCOUNT_ID: NEW }, true), /Refused/);
});

test('resolveCreds: sourceR2 uses SOURCE_R2_CLOUDFLARE_API_TOKEN, else the source credentials', () => {
  const env = { SOURCE_CLOUDFLARE_API_TOKEN: 'd1', SOURCE_CLOUDFLARE_ACCOUNT_ID: OLD };
  assert.deepEqual(resolveCreds(env, true).sourceR2, resolveCreds(env, true).source);
  const r2 = resolveCreds({ ...env, SOURCE_R2_CLOUDFLARE_API_TOKEN: 'r2' }, true).sourceR2;
  assert.deepEqual(r2, { CLOUDFLARE_API_TOKEN: 'r2', CLOUDFLARE_ACCOUNT_ID: OLD });
});

test('assertSourceReadOnly: only SELECT via d1 execute --command, and r2 object get', () => {
  const ok = [
    ['d1', 'execute', 'auth-db', '--remote', '--json', '--command', 'SELECT * FROM users'],
    ['d1', 'execute', 'x', '--remote', '--json', '--command', 'SELECT COUNT(*) AS c FROM users'],
    ['r2', 'object', 'get', 'yume-submissions/a.png', '--remote', '--file', 'f'],
  ];
  for (const a of ok) assert.doesNotThrow(() => assertSourceReadOnly(a));
  const bad = [
    ['d1', 'execute', 'x', '--remote', '--command', 'DELETE FROM users'],
    ['d1', 'execute', 'x', '--remote', '--command', 'SELECT 1; DROP TABLE users'],
    ['d1', 'execute', 'x', '--remote', '--file', 'a.sql'],
    ['d1', 'execute', 'x', '--remote', '--command', 'SELECT 1', '--file', 'a.sql'],
    ['d1', 'export', 'x', '--remote'],
    ['r2', 'object', 'put', 'b/k', '--file', 'f'],
    ['r2', 'object', 'delete', 'b/k'],
    ['secret', 'put', 'X'],
    ['deploy'],
  ];
  for (const a of bad) assert.throws(() => assertSourceReadOnly(a), /Refused/);
});

test('parseJsonc: line comments, block comments and trailing commas', () => {
  const text = ['{', '  // c', '  "a": [1, 2,],', '  /* b */ "o": { "x": true, },', '}'].join('\n');
  assert.deepEqual(parseJsonc(text), { a: [1, 2], o: { x: true } });
});

test('rankRowsFromApi rewrites icon_url to a rank-icons key and drops the id', () => {
  const rows = rankRowsFromApi({
    ranks: [
      {
        id: 3,
        rank_name: 'iron',
        display_name: 'Iron',
        min_points: 0,
        color: '#fff',
        icon: 'iron',
        sort_order: 1,
        icon_url: 'https://imgs.ironforged-events.emuy.gg/rank-icons/iron.png',
        created_at: 'a',
        updated_at: 'b',
      },
      {
        id: 4,
        rank_name: 'odd',
        min_points: 5,
        icon: 'odd',
        icon_url: 'https://elsewhere.example/x.png',
      },
    ],
  });
  assert.equal(rows[0].icon, 'iron');
  assert.equal('icon_url' in rows[0], false);
  assert.equal('id' in rows[0], false);
  assert.equal(rows[1].icon, 'odd'); // unmapped host: keep the old icon name
});

const initSource = readFileSync(new URL('../src/db/init.js', import.meta.url), 'utf8');

test('teamRoleIds: seeded roles minus roster-managed minus protected', () => {
  const team = teamRoleIds(seededRoleIds(initSource), IF_MANAGED_ROLE_IDS, IF_PROTECTED_ROLE_IDS);
  assert.ok(team.has('events_team'));
  for (const r of [
    'super_admin',
    'developer',
    'staff',
    'owners',
    'member',
    'ironforged_member',
    'custom_x',
  ])
    assert.equal(team.has(r), false, r);
});

test('selectGrants keeps team grants only', () => {
  const team = new Set(['events_team']);
  const rows = [
    { discord_id: '1', role_id: 'events_team' },
    { discord_id: '1', role_id: 'super_admin' },
    { discord_id: '2', role_id: 'staff' },
    { discord_id: '3', role_id: 'mystery' },
  ];
  assert.deepEqual(selectGrants(rows, team), [rows[0]]);
});

test('selectUsers keeps only discord ids seen in IF data', () => {
  const users = [
    { discord_id: 'a', id: 1 },
    { discord_id: 'b', id: 2 },
    { discord_id: 'c', id: 3 },
  ];
  assert.deepEqual(
    selectUsers(users, [['a'], ['c', null]]).map((u) => u.discord_id),
    ['a', 'c'],
  );
});

test('dropCacheConfig removes cache and job-state keys, keeps real config', () => {
  const rows = [
    { key: 'wom::/players/x', value: '{}' },
    { key: 'osrs_items.mapping.v1', value: '{}' },
    { key: 'seasonal_analytics::1', value: '{}' },
    { key: 'public_api::x', value: '{}' },
    { key: 'clan_xp_race::lock', value: '1' },
    { key: 'something_else', value: '{"__cachedAt":123}' },
    { key: 'seasonal.config', value: '{"a":1}' },
  ];
  assert.deepEqual(
    dropCacheConfig(rows).map((r) => r.key),
    ['seasonal.config'],
  );
});

test('q refuses values SQLite cannot take; booleans become 0/1', () => {
  assert.throws(() => toUpsertSql('t', [{ a: { x: 1 } }], 'a'), /Unsupported value/);
  assert.throws(() => toUpsertSql('t', [{ a: undefined }], 'a'), /Unsupported value/);
  assert.match(toUpsertSql('t', [{ a: 'k', b: true, c: false }], 'a'), /VALUES \('k', 1, 0\)/);
});

test('isNotFound matches only a genuine R2 not-found', () => {
  assert.equal(isNotFound('X [ERROR] The specified key does not exist. [code: 10007]'), true);
  assert.equal(isNotFound('Authentication error [code: 10000]'), false);
  assert.equal(isNotFound('fetch failed'), false);
});

function upsertDb(createSql) {
  const db = new DatabaseSync(':memory:');
  db.exec(createSql);
  return db;
}

test('discord_id conflict: same discord_id under another id updates one row; same id, other discord_id keeps both', () => {
  const ddl =
    'CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT UNIQUE, name TEXT)';
  const db = upsertDb(ddl);
  db.exec("INSERT INTO users (id, discord_id, name) VALUES (50, 'd1', 'local')");
  const src = [
    { id: 1, discord_id: 'd1', name: 'imported' },
    { id: 50, discord_id: 'd2', name: 'other' },
  ];
  const sql = toUpsertSql('users', src, 'discord_id', { omit: ['id'] });
  db.exec(sql);
  db.exec(sql);
  const rows = db.prepare('SELECT id, discord_id, name FROM users ORDER BY discord_id').all();
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r) => [r.discord_id, r.name]),
    [
      ['d1', 'imported'],
      ['d2', 'other'],
    ],
  );
  assert.equal(rows[0].id, 50);
});

test('withDiscordId splits off rows that cannot be matched', () => {
  assert.deepEqual(withDiscordId([{ discord_id: 'a' }, { discord_id: null }, { discord_id: '' }]), {
    keep: [{ discord_id: 'a' }],
    rest: [{ discord_id: null }, { discord_id: null }],
  });
});

test('keepOnUpdate: drop_catalog keeps the target id on conflict, old id on a fresh insert', () => {
  const ddl =
    'CREATE TABLE c (id TEXT PRIMARY KEY, boss_key TEXT, item_key TEXT, enabled INTEGER, UNIQUE(boss_key, item_key))';
  const row = { id: 'old-1', boss_key: 'b', item_key: 'i', enabled: 1 };
  const sql = toUpsertSql('c', [row], ['boss_key', 'item_key'], { keepOnUpdate: ['id'] });
  const fresh = upsertDb(ddl);
  fresh.exec(sql);
  assert.equal(fresh.prepare('SELECT id FROM c').get().id, 'old-1');
  const target = upsertDb(ddl);
  target.exec("INSERT INTO c VALUES ('mine', 'b', 'i', 0)");
  target.exec(sql);
  const rows = target.prepare('SELECT * FROM c').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'mine');
  assert.equal(rows[0].enabled, 1);
});

test('insertIfAbsentSql: rows without discord_id insert once, case-insensitive on rsn', () => {
  const db = upsertDb(
    'CREATE TABLE clan_members (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT UNIQUE, rsn TEXT NOT NULL, notes TEXT)',
  );
  db.exec("INSERT INTO clan_members (rsn, notes) VALUES ('Bob', 'local')");
  const sql = insertIfAbsentSql(
    'clan_members',
    [
      { id: 9, discord_id: null, rsn: 'bob', notes: 'x' },
      { id: 10, discord_id: null, rsn: "O'Neil", notes: null },
    ],
    'rsn',
    { omit: ['id'] },
  );
  db.exec(sql);
  db.exec(sql);
  const rows = db.prepare('SELECT rsn, notes FROM clan_members ORDER BY id').all();
  assert.deepEqual(
    rows.map((r) => r.rsn),
    ['Bob', "O'Neil"],
  );
  assert.equal(rows[0].notes, 'local');
});

test('assertClearable refuses to clear on an empty source read', () => {
  assert.throws(() => assertClearable('attendance', []), /attendance/);
  assert.doesNotThrow(() => assertClearable('attendance', [{ id: 1 }]));
});

test('insertIfAbsentSql skips an rsn the target already has under any discord_id', () => {
  const db = upsertDb(
    'CREATE TABLE clan_members (id INTEGER PRIMARY KEY AUTOINCREMENT, discord_id TEXT UNIQUE, rsn TEXT NOT NULL)',
  );
  db.exec("INSERT INTO clan_members (discord_id, rsn) VALUES ('123', 'Bob')");
  db.exec(
    insertIfAbsentSql('clan_members', [{ id: 1, discord_id: null, rsn: 'BOB' }], 'rsn', {
      omit: ['id'],
    }),
  );
  assert.equal(db.prepare('SELECT count(*) c FROM clan_members').get().c, 1);
});

test('rankRowsFromApi keeps only clan_rank_config columns', () => {
  const [row] = rankRowsFromApi({
    ranks: [{ id: 1, rank_name: 'iron', name: 'Iron', min_points: 0, extra: 1, icon_url: 'x' }],
  });
  assert.deepEqual(Object.keys(row).sort(), ['display_name', 'min_points', 'rank_name']);
});

test('rankRowsFromApi maps the Firebase-shaped rows prod serves (id, name, xp_required)', () => {
  const [row] = rankRowsFromApi({
    ranks: [
      {
        id: 'god',
        name: 'God',
        min_points: 20000,
        xp_required: 5,
        icon_url: 'https://imgs.ironforged-events.emuy.gg/rank-icons/god.gif',
        color: null,
        sort_order: 1,
        created_at: 'a',
        updated_at: 'b',
      },
    ],
  });
  assert.deepEqual(row, {
    rank_name: 'god',
    display_name: 'God',
    min_points: 20000,
    color: null,
    icon: 'god',
    xp_required: 5,
    sort_order: 1,
    created_at: 'a',
    updated_at: 'b',
  });
});
