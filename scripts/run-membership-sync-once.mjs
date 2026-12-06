/**
 * One-shot: pull full IF active roster into D1, then apply membership sync locally
 * against remote D1 via wrangler (used when cron hasn't run yet).
 *
 * Prefer the deployed path after deploy:
 *   POST /auth/admin/ironforged/sync-membership
 *
 * This script only refreshes ironforged_members from runite (same as force-sync helper).
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function quoteUnsafeJsonIntegers(text) {
  return String(text || '').replace(
    /([:[,]\s*)(-?\d{16,})(\s*[,}\]])/g,
    (_, pre, digits, post) => `${pre}"${digits}"${post}`,
  );
}

function sqlStr(v) {
  if (v == null) return 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function normalizeRsnKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 ]/g, '')
    .trim();
}

const base = (process.env.IRONFORGED_API_BASE || 'https://runite.ironforged.cc').replace(/\/$/, '');
const apiKey = String(process.env.IRONFORGED_PROD_API_KEY || '').trim();
if (!apiKey) {
  console.error('Missing IRONFORGED_PROD_API_KEY');
  process.exit(1);
}

const nowIso = new Date().toISOString();
const rows = [];
let offset = 0;
for (;;) {
  const res = await fetch(`${base}/members?limit=100&offset=${offset}&filter=active`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
  });
  const text = await res.text();
  if (!res.ok) {
    console.error('members failed', res.status, text.slice(0, 200));
    process.exit(1);
  }
  const body = JSON.parse(quoteUnsafeJsonIntegers(text));
  const members = body.data?.members || [];
  const total = Number(body.data?.total) || 0;
  for (const m of members) {
    const id = String(m.id || '').trim();
    const nickname = String(m.nickname || '').trim();
    if (!id || !nickname) continue;
    rows.push({
      id,
      discord_id: m.discord_id != null ? String(m.discord_id) : null,
      nickname,
      rsn_key: normalizeRsnKey(nickname),
      role: m.role != null ? String(m.role) : null,
      rank: m.rank != null ? String(m.rank) : null,
      joined_date: m.joined_date != null ? String(m.joined_date) : null,
      is_booster: m.is_booster ? 1 : 0,
      is_prospect: m.is_prospect ? 1 : 0,
      is_blacklisted: m.is_blacklisted ? 1 : 0,
      is_banned: m.is_banned ? 1 : 0,
      raw_json: JSON.stringify(m),
    });
  }
  offset += members.length;
  if (!members.length || offset >= total) break;
}

console.log(`Fetched ${rows.length} active IF members`);

const statements = [
  `CREATE TABLE IF NOT EXISTS ironforged_members (
    id TEXT PRIMARY KEY,
    discord_id TEXT,
    nickname TEXT NOT NULL,
    rsn_key TEXT NOT NULL,
    role TEXT,
    rank TEXT,
    joined_date TEXT,
    is_booster INTEGER NOT NULL DEFAULT 0,
    is_prospect INTEGER NOT NULL DEFAULT 0,
    is_blacklisted INTEGER NOT NULL DEFAULT 0,
    is_banned INTEGER NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL,
    raw_json TEXT
  );`,
  'DELETE FROM ironforged_members;',
];

for (const m of rows) {
  statements.push(`INSERT INTO ironforged_members (
    id, discord_id, nickname, rsn_key, role, rank, joined_date,
    is_booster, is_prospect, is_blacklisted, is_banned, synced_at, raw_json
  ) VALUES (
    ${sqlStr(m.id)}, ${sqlStr(m.discord_id)}, ${sqlStr(m.nickname)}, ${sqlStr(m.rsn_key)},
    ${sqlStr(m.role)}, ${sqlStr(m.rank)}, ${sqlStr(m.joined_date)},
    ${m.is_booster}, ${m.is_prospect}, ${m.is_blacklisted}, ${m.is_banned},
    ${sqlStr(nowIso)}, ${sqlStr(m.raw_json)}
  );`);
}

const eventDb = String(process.env.EVENT_TRACK_DB || 'event_tracking').trim();
const file = join(tmpdir(), `if-members-${Date.now()}.sql`);
writeFileSync(file, statements.join('\n'), 'utf8');
try {
  execFileSync('npx', ['wrangler', 'd1', 'execute', eventDb, '--remote', '--file', file], {
    stdio: 'inherit',
    cwd: process.cwd(),
    shell: true,
  });
} finally {
  try {
    unlinkSync(file);
  } catch {
    /* ignore */
  }
}

console.log(
  JSON.stringify(
    {
      ok: true,
      eventDb,
      mirrored: rows.length,
      prospects: rows.filter((r) => r.is_prospect).length,
      note: 'Roster mirrored. Run apply-membership-via-d1.mjs (set AUTH_DB / EVENT_TRACK_DB for staging) or POST /auth/admin/ironforged/sync-membership.',
    },
    null,
    2,
  ),
);
