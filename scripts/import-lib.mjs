/**
 * Pure helpers for scripts/import-from-yume.mjs. No I/O, so every rule here is unit-tested.
 * Old hostnames appear here on purpose: this reads the old stack. They never belong in src/.
 */

const IMAGE_HOSTS = new Set([
  'imgs.ironforged-events.emuy.gg',
  'imgs-events.yume-api.yumekui.sh',
  'imgs.yume-api.yumekui.sh',
  'imgs.emuy.gg',
  'api.yumekui.sh',
  'dev-api.yumekui.sh',
  'api.emuy.gg',
  'api.ironforged.gg',
  'dev-api.ironforged.gg',
]);
const isImageHost = (h) =>
  IMAGE_HOSTS.has(h) || h.endsWith('.r2.dev') || h.endsWith('.r2.cloudflarestorage.com');
const SAFE_SEG = /^[A-Za-z0-9._ -]+$/;
const safe = (segs) =>
  segs.length > 0 && segs.every((s) => s !== '.' && s !== '..' && SAFE_SEG.test(s));

/** Old URL (or already a key) to the new R2 key; null when it is not one of ours. */
export function urlToKey(value, eventId) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  let path = v;
  if (/^https?:\/\//i.test(v)) {
    let u;
    try {
      u = new URL(v);
    } catch {
      return null;
    }
    if (!isImageHost(u.hostname)) return null;
    path = u.pathname;
  } else if (v.includes(':')) return null;
  const segs = path.split('/').filter(Boolean);
  // Strip the old route prefix: /clan/homepage-slides/file/<name>
  if (segs[0] === 'clan' && segs[1] === 'homepage-slides') segs.splice(0, 2, 'homepage-slides');
  if (segs[0] === 'homepage-slides' && segs[1] === 'file') segs.splice(1, 1);
  const [kind, ...rest] = segs;
  if (!safe(rest)) return null;
  if (kind === 'rank-icons' && rest.length === 1) return `rank-icons/${rest[0]}`;
  if (kind === 'homepage-slides' && rest.length === 1) return `homepage-slides/${rest[0]}`;
  if (kind === 'seasonal-drops' && rest.length === 2) return `seasonal-drops/${rest.join('/')}`;
  if (kind === 'drops' && rest.length === 1) return `seasonal-drops/${eventId}/${rest[0]}`;
  return null;
}

// Column holding the event, per table. Tables not listed are copied whole.
const EVENT_COLUMN = {
  seasonal_events: 'id',
  seasonal_signups: 'event_id',
  seasonal_signup_groups: 'event_id',
  seasonal_signup_members: 'event_id',
  seasonal_teams: 'event_id',
  delve_tasks: 'event_id',
  delve_rows: 'event_id',
  delve_boards: 'event_id',
  drop_inbox: 'event_id',
};

export function selectRows(table, rows, eventId) {
  const col = EVENT_COLUMN[table];
  return col ? rows.filter((r) => String(r[col]) === String(eventId)) : rows;
}

function q(v) {
  if (v === null) return 'NULL';
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'string') return `'${v.replace(/'/g, "''")}'`;
  throw new Error(`Unsupported value of type ${typeof v} in an import row`);
}
const id = (c) => `"${c.replace(/"/g, '""')}"`;

/** One upsert per row, so a rerun changes nothing but values that differ. `pk` is a column or a list of them. */
export function toUpsertSql(table, rows, pk, { omit = [], keepOnUpdate = [] } = {}) {
  const keys = [pk].flat();
  return rows
    .map((row) => {
      const r = Object.fromEntries(Object.entries(row).filter(([c]) => !omit.includes(c)));
      const cols = Object.keys(r);
      const set = cols
        .filter((c) => !keys.includes(c) && !keepOnUpdate.includes(c))
        .map((c) => `${id(c)} = excluded.${id(c)}`);
      const conflict = `ON CONFLICT(${keys.map(id).join(', ')}) ${set.length ? `DO UPDATE SET ${set.join(', ')}` : 'DO NOTHING'}`;
      return `INSERT INTO ${id(table)} (${cols.map(id).join(', ')}) VALUES (${cols.map((c) => q(r[c])).join(', ')}) ${conflict};`;
    })
    .join('\n');
}

export function parseArgs(argv) {
  const out = { from: null, to: null, eventId: null, dryRun: false, skipR2: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--skip-r2') out.skipR2 = true;
    else if (a === '--from') out.from = argv[++i];
    else if (a === '--to') out.to = argv[++i];
    else if (a === '--event') out.eventId = argv[++i];
    else throw new Error(`Unknown argument ${a}`);
  }
  for (const k of ['from', 'to']) {
    if (!['prod', 'staging'].includes(out[k])) throw new Error(`--${k} must be prod or staging`);
  }
  if (out.from !== out.to)
    throw new Error(
      'Refused: --from and --to must be the same environment (staging seeds from staging, prod from prod).',
    );
  if (!out.eventId) throw new Error('--event <id> is required');
  return out;
}

// The only accounts this script may touch: reads from the owner's personal account (old yume-api), writes to Ironforged Clan.
export const SOURCE_ACCOUNT_ID = 'e469b73f199408a0796fc241684711bf';
export const TARGET_ACCOUNT_ID = '32217a5b1ee3b66d4e27fdd0b7eae651';

/** Wrangler env vars per account. Error text names variables only, never values. */
export function resolveCreds(env, dryRun) {
  const pick = (prefix, fallback, expected) => {
    const token = env[`${prefix}CLOUDFLARE_API_TOKEN`] || (fallback && env.CLOUDFLARE_API_TOKEN);
    const account =
      env[`${prefix}CLOUDFLARE_ACCOUNT_ID`] || (fallback && env.CLOUDFLARE_ACCOUNT_ID);
    if (!token) throw new Error(`${prefix}CLOUDFLARE_API_TOKEN is not set.`);
    // Named explicitly: a stale wrangler account cache once pointed a deploy at the wrong account.
    if (account !== expected)
      throw new Error(`Refused: ${prefix}CLOUDFLARE_ACCOUNT_ID must be ${expected}.`);
    return { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account };
  };
  const source = pick('SOURCE_', true, SOURCE_ACCOUNT_ID);
  // The R2 read token may be a separate, R2-only token; without it the D1 source token is used for R2 too.
  const r2Token = env.SOURCE_R2_CLOUDFLARE_API_TOKEN;
  const sourceR2 = r2Token ? { ...source, CLOUDFLARE_API_TOKEN: r2Token } : source;
  const target = dryRun ? null : pick('TARGET_', false, TARGET_ACCOUNT_ID);
  if (target && target.CLOUDFLARE_ACCOUNT_ID === source.CLOUDFLARE_ACCOUNT_ID)
    throw new Error('Refused: source and target are the same account.');
  return { source, sourceR2, target };
}

/** Every wrangler call against the source account must be a read: a single SELECT, or an R2 object get. */
export function assertSourceReadOnly(args) {
  const [a, b, c] = args;
  const command = args[args.indexOf('--command') + 1];
  const select =
    a === 'd1' &&
    b === 'execute' &&
    args.includes('--command') &&
    !args.includes('--file') &&
    /^\s*SELECT\b[^;]*$/i.test(command ?? '');
  const get = a === 'r2' && b === 'object' && c === 'get';
  if (!select && !get)
    throw new Error(`Refused: not a read against the source: wrangler ${a} ${b}`);
}

/** Prod's GET /clan/ranks/config body to clan_rank_config rows; icon_url becomes the rank-icons key in `icon`. */
export function rankRowsFromApi(body) {
  const COLS = [
    'rank_name',
    'display_name',
    'min_points',
    'color',
    'icon',
    'xp_required',
    'sort_order',
    'created_at',
    'updated_at',
  ];
  return (body?.ranks ?? []).map((r) => {
    // Prod serves Firebase-shaped rows: id is the rank key, name the display name.
    const src = { ...r, rank_name: r.rank_name ?? r.id, display_name: r.display_name ?? r.name };
    const row = Object.fromEntries(COLS.filter((c) => c in src).map((c) => [c, src[c]]));
    const key = urlToKey(r.icon_url, null);
    // The Worker builds the icon URL from the bare name (clan_rank_config has no icon_url column), so store `god`, not the key.
    return key ? { ...row, icon: key.slice('rank-icons/'.length).replace(/\.[^.]+$/, '') } : row;
  });
}

/** Role ids the new Worker seeds, read from the rbac_roles INSERT in src/db/init.js. */
export function seededRoleIds(initSource) {
  const block =
    initSource.match(/INSERT OR IGNORE INTO rbac_roles[\s\S]*?VALUES([\s\S]*?)`/)?.[1] ?? '';
  return new Set([...block.matchAll(/\(\s*'([a-z_]+)'\s*,/g)].map((m) => m[1]));
}

/** Event-team roles: seeded, not roster-managed, not protected. Only these grants are imported. */
export const teamRoleIds = (seeded, managed, protectedIds) =>
  new Set([...seeded].filter((r) => !managed.has(r) && !protectedIds.has(r)));

export const selectGrants = (rows, team) => rows.filter((r) => team.has(r.role_id));

/** Users whose discord_id appears in any of the given lists of ids (clan_members, signups, grants). */
export function selectUsers(users, idLists) {
  const seen = new Set(idLists.flat().filter(Boolean).map(String));
  return users.filter((u) => seen.has(String(u.discord_id)));
}

const CACHE_PREFIXES = [
  'wom::',
  'osrs_items.',
  'seasonal_analytics::',
  'public_api::',
  'clan_xp_race::',
];
/** clan_app_config also holds d1JsonCache entries and job state; those are rebuilt, not copied. */
export const dropCacheConfig = (rows) =>
  rows.filter(
    (r) =>
      !CACHE_PREFIXES.some((p) => String(r.key).startsWith(p)) &&
      !String(r.value ?? '').includes('"__cachedAt"'),
  );

/** Splits rows with and without a discord_id; the latter can't use the discord_id conflict key. */
export function withDiscordId(rows) {
  return {
    keep: rows.filter((r) => r.discord_id),
    rest: rows.filter((r) => !r.discord_id).map((r) => ({ ...r, discord_id: null })),
  };
}

/** Insert each row unless the target already has one with the same `matchCol` (case-insensitive). For keyless rows. */
export function insertIfAbsentSql(table, rows, matchCol, { omit = [] } = {}) {
  return rows
    .map((row) => {
      const cols = Object.keys(row).filter((c) => !omit.includes(c));
      const vals = cols.map((c) => q(row[c])).join(', ');
      return `INSERT INTO ${id(table)} (${cols.map(id).join(', ')}) SELECT ${vals} WHERE NOT EXISTS (SELECT 1 FROM ${id(table)} WHERE ${id(matchCol)} = ${q(row[matchCol])} COLLATE NOCASE);`;
    })
    .join('\n');
}

/** Clearing a target table is only safe when there is something to put back. */
export function assertClearable(table, rows) {
  if (!rows.length)
    throw new Error(
      `Refused: the source read of ${table} returned no rows, so the target would be wiped for nothing.`,
    );
}

/** wrangler's message for a missing R2 object; anything else (auth, network) must not read as "missing". */
export const isNotFound = (stderr) =>
  /specified key does not exist|code: 10007|NoSuchKey/i.test(String(stderr));

/** wrangler.jsonc to an object. Line comments only start a line in these files; trailing commas are allowed. */
export function parseJsonc(text) {
  return JSON.parse(
    text
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/,(\s*[}\]])/g, '$1'),
  );
}
