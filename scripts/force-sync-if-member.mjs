/**
 * One-shot: pull one IF member (score + breakdown + ingots) into D1.
 * Usage: doppler run --project ironforged-services --config prd -- node scripts/force-sync-if-member.mjs "Some Name"
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const rsnArg = process.argv[2] || 'y u m e';
const targetKey = normalizeRsnKey(rsnArg);
const baseUrl = (process.env.IRONFORGED_API_BASE || 'https://runite.ironforged.cc').replace(
  /\/$/,
  '',
);
const apiKey = String(process.env.IRONFORGED_PROD_API_KEY || '').trim();
if (!apiKey) {
  console.error('Missing IRONFORGED_PROD_API_KEY');
  process.exit(1);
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

function sqlStr(v) {
  if (v == null) return 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function quoteUnsafeJsonIntegers(text) {
  return String(text || '').replace(
    /([:[,]\s*)(-?\d{16,})(\s*[,}\]])/g,
    (_, pre, digits, post) => `${pre}"${digits}"${post}`,
  );
}

async function ifGet(path) {
  const res = await fetch(`${baseUrl}${path}`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(20000),
  });
  let body = null;
  try {
    const text = await res.text();
    body = text ? JSON.parse(quoteUnsafeJsonIntegers(text)) : null;
  } catch {
    /* ignore */
  }
  return {
    ok: res.ok,
    status: res.status,
    data: body?.data ?? null,
    error: body?.error?.message || `http ${res.status}`,
  };
}

function d1(sql) {
  const file = join(tmpdir(), `if-sync-${Date.now()}.sql`);
  writeFileSync(file, sql, 'utf8');
  try {
    execFileSync(
      'npx',
      ['wrangler', 'd1', 'execute', 'event_tracking', '--remote', '--file', file],
      { stdio: ['ignore', 'pipe', 'pipe'], cwd: process.cwd(), shell: true },
    );
  } finally {
    try {
      unlinkSync(file);
    } catch {
      /* ignore */
    }
  }
}

console.log(`Force sync target rsn_key="${targetKey}" via ${baseUrl}`);

let member = null;
let offset = 0;
for (let page = 0; page < 20; page++) {
  const res = await ifGet(`/members?limit=100&offset=${offset}&filter=active`);
  if (!res.ok) {
    console.error('members list failed:', res.status, res.error);
    process.exit(1);
  }
  const members = Array.isArray(res.data?.members) ? res.data.members : [];
  const total = Number(res.data?.total) || 0;
  member = members.find((m) => normalizeRsnKey(m.nickname) === targetKey) || null;
  if (member) break;
  offset += members.length;
  if (!members.length || offset >= total) break;
}

if (!member) {
  console.error(`No active IF member matching rsn_key="${targetKey}"`);
  process.exit(1);
}

const nickname = String(member.nickname);
const memberId = String(member.id);
const discordId = member.discord_id != null ? String(member.discord_id) : null;
const rsnKey = normalizeRsnKey(nickname);
const nowIso = new Date().toISOString();

const scorePath = `/score/${encodeURIComponent(nickname)}`;
// Prefer internal UUID for ingots — avoids any remaining snowflake path issues.
const [scoreRes, breakdownRes, ingotsRes] = await Promise.all([
  ifGet(scorePath),
  ifGet(`${scorePath}/breakdown`),
  ifGet(`/members/${encodeURIComponent(memberId)}/ingots`),
]);

if (!scoreRes.ok) console.error('score failed:', scoreRes.status, scoreRes.error);
if (!breakdownRes.ok) console.error('breakdown failed:', breakdownRes.status, breakdownRes.error);
if (!ingotsRes.ok) console.error('ingots failed:', ingotsRes.status, ingotsRes.error);

const ddl = `
CREATE TABLE IF NOT EXISTS ironforged_members (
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
);
CREATE INDEX IF NOT EXISTS idx_ironforged_members_discord ON ironforged_members(discord_id);
CREATE INDEX IF NOT EXISTS idx_ironforged_members_rsn ON ironforged_members(rsn_key);
CREATE TABLE IF NOT EXISTS ironforged_scores (
  rsn_key TEXT PRIMARY KEY,
  player_name TEXT NOT NULL,
  discord_id TEXT,
  member_id TEXT,
  total_points INTEGER,
  rank TEXT,
  synced_at TEXT NOT NULL,
  raw_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_ironforged_scores_discord ON ironforged_scores(discord_id);
CREATE TABLE IF NOT EXISTS ironforged_score_breakdowns (
  rsn_key TEXT PRIMARY KEY,
  player_name TEXT NOT NULL,
  discord_id TEXT,
  member_id TEXT,
  total_points INTEGER,
  rank TEXT,
  breakdown_json TEXT NOT NULL,
  synced_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ironforged_ingots (
  member_id TEXT PRIMARY KEY,
  discord_id TEXT,
  nickname TEXT,
  ingots INTEGER NOT NULL DEFAULT 0,
  synced_at TEXT NOT NULL,
  raw_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_ironforged_ingots_discord ON ironforged_ingots(discord_id);
`;

const memberSql = `
INSERT INTO ironforged_members (
  id, discord_id, nickname, rsn_key, role, rank, joined_date,
  is_booster, is_prospect, is_blacklisted, is_banned, synced_at, raw_json
) VALUES (
  ${sqlStr(memberId)}, ${sqlStr(discordId)}, ${sqlStr(nickname)}, ${sqlStr(rsnKey)},
  ${sqlStr(member.role)}, ${sqlStr(member.rank)}, ${sqlStr(member.joined_date)},
  ${member.is_booster ? 1 : 0}, ${member.is_prospect ? 1 : 0},
  ${member.is_blacklisted ? 1 : 0}, ${member.is_banned ? 1 : 0},
  ${sqlStr(nowIso)}, ${sqlStr(JSON.stringify(member))}
)
ON CONFLICT(id) DO UPDATE SET
  discord_id = excluded.discord_id,
  nickname = excluded.nickname,
  rsn_key = excluded.rsn_key,
  role = excluded.role,
  rank = excluded.rank,
  joined_date = excluded.joined_date,
  is_booster = excluded.is_booster,
  is_prospect = excluded.is_prospect,
  is_blacklisted = excluded.is_blacklisted,
  is_banned = excluded.is_banned,
  synced_at = excluded.synced_at,
  raw_json = excluded.raw_json;
`;

let scoreSql = '';
if (scoreRes.ok) {
  const playerName = String(scoreRes.data?.player_name || nickname);
  scoreSql = `
INSERT INTO ironforged_scores (
  rsn_key, player_name, discord_id, member_id, total_points, rank, synced_at, raw_json
) VALUES (
  ${sqlStr(normalizeRsnKey(playerName))}, ${sqlStr(playerName)}, ${sqlStr(discordId)}, ${sqlStr(memberId)},
  ${Number(scoreRes.data?.total_points) || 0}, ${sqlStr(scoreRes.data?.rank)}, ${sqlStr(nowIso)},
  ${sqlStr(JSON.stringify(scoreRes.data))}
)
ON CONFLICT(rsn_key) DO UPDATE SET
  player_name = excluded.player_name,
  discord_id = excluded.discord_id,
  member_id = excluded.member_id,
  total_points = excluded.total_points,
  rank = excluded.rank,
  synced_at = excluded.synced_at,
  raw_json = excluded.raw_json;
`;
}

let breakdownSql = '';
if (breakdownRes.ok) {
  const playerName = String(breakdownRes.data?.player_name || nickname);
  breakdownSql = `
INSERT INTO ironforged_score_breakdowns (
  rsn_key, player_name, discord_id, member_id, total_points, rank, breakdown_json, synced_at
) VALUES (
  ${sqlStr(normalizeRsnKey(playerName))}, ${sqlStr(playerName)}, ${sqlStr(discordId)}, ${sqlStr(memberId)},
  ${Number(breakdownRes.data?.total_points) || 0}, ${sqlStr(breakdownRes.data?.rank)},
  ${sqlStr(JSON.stringify(breakdownRes.data))}, ${sqlStr(nowIso)}
)
ON CONFLICT(rsn_key) DO UPDATE SET
  player_name = excluded.player_name,
  discord_id = excluded.discord_id,
  member_id = excluded.member_id,
  total_points = excluded.total_points,
  rank = excluded.rank,
  breakdown_json = excluded.breakdown_json,
  synced_at = excluded.synced_at;
`;
}

let ingotsSql = '';
let ingotsCount = null;
if (ingotsRes.ok) {
  ingotsCount = Number(ingotsRes.data?.ingots) || 0;
  ingotsSql = `
INSERT INTO ironforged_ingots (member_id, discord_id, nickname, ingots, synced_at, raw_json)
VALUES (
  ${sqlStr(memberId)}, ${sqlStr(discordId)},
  ${sqlStr(ingotsRes.data?.nickname || nickname)}, ${ingotsCount},
  ${sqlStr(nowIso)}, ${sqlStr(JSON.stringify(ingotsRes.data))}
)
ON CONFLICT(member_id) DO UPDATE SET
  discord_id = excluded.discord_id,
  nickname = excluded.nickname,
  ingots = excluded.ingots,
  synced_at = excluded.synced_at,
  raw_json = excluded.raw_json;
`;
}

console.log('Writing D1 upserts…');
d1(ddl + memberSql + scoreSql + breakdownSql + ingotsSql);

console.log(
  JSON.stringify(
    {
      ok: true,
      nickname,
      rsn_key: rsnKey,
      score_ok: scoreRes.ok,
      score_points: scoreRes.ok ? Number(scoreRes.data?.total_points) || 0 : null,
      breakdown_ok: breakdownRes.ok,
      ingots_ok: ingotsRes.ok,
      ingots: ingotsCount,
      synced_at: nowIso,
    },
    null,
    2,
  ),
);
