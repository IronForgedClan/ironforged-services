/**
 * Apply IF membership sync against remote D1 without waiting for Worker cron.
 * Usage: node scripts/apply-membership-via-d1.mjs
 */
import { execFileSync, execSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const IF_MANAGED_ROLE_IDS = new Set([
  'member',
  'prospect',
  'staff',
  'owners',
  'marshal',
  'brigadier',
  'ironforged_member',
]);
const IF_PROTECTED_ROLE_IDS = new Set([
  'super_admin',
  'developer',
]);
const IF_ROLE_TO_RBAC = {
  staff: 'staff',
  owners: 'owners',
  owner: 'owners',
  marshal: 'marshal',
  marshals: 'marshal',
  brigadier: 'brigadier',
  brigadiers: 'brigadier',
  admiral: 'admirals',
  admirals: 'admirals',
  leadership: 'admirals',
};

function desiredManagedRolesForMember(row) {
  const desired = new Set();
  if (row.is_prospect) desired.add('prospect');
  else desired.add('member');
  const key = String(row.role || '')
    .trim()
    .toLowerCase();
  const org = key && key !== 'member' ? IF_ROLE_TO_RBAC[key] || null : null;
  if (org) desired.add(org);
  return desired;
}

function sqlStr(v) {
  if (v == null) return 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function d1Json(database, command) {
  // Use PowerShell so --command "SELECT …" stays a single argument on Windows.
  const ps = `npx wrangler d1 execute ${database} --remote --json --command @'\n${command}\n'@`;
  const out = execSync(ps, {
    cwd: process.cwd(),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    shell: 'powershell.exe',
  });
  const start = out.indexOf('[');
  if (start < 0) throw new Error(`No JSON in wrangler output:\n${out.slice(0, 400)}`);
  const parsed = JSON.parse(out.slice(start));
  const block = Array.isArray(parsed) ? parsed[0] : parsed;
  return block?.results || [];
}

function d1File(database, sql) {
  const file = join(tmpdir(), `if-apply-${database}-${Date.now()}.sql`);
  writeFileSync(file, sql, 'utf8');
  try {
    execFileSync('npx', ['wrangler', 'd1', 'execute', database, '--remote', '--file', file], {
      cwd: process.cwd(),
      stdio: 'inherit',
      shell: true,
    });
  } finally {
    try {
      unlinkSync(file);
    } catch {
      /* ignore */
    }
  }
}

const EVENT_DB = String(process.env.EVENT_TRACK_DB || 'event_tracking').trim();
const AUTH_DB = String(process.env.AUTH_DB || 'auth-db').trim();
console.log(`Using EVENT_TRACK_DB=${EVENT_DB} AUTH_DB=${AUTH_DB}`);

const members = d1Json(
  EVENT_DB,
  'SELECT discord_id, nickname, role, rank, is_prospect FROM ironforged_members',
);
const roleRows = d1Json(AUTH_DB, 'SELECT id FROM rbac_roles');
const existingRoleIds = new Set(roleRows.map((r) => String(r.id)));

const targets = [];
for (const row of members) {
  const discordId = row.discord_id != null ? String(row.discord_id).trim() : '';
  if (!/^\d{17,20}$/.test(discordId)) continue;
  const nickname = String(row.nickname || '').trim();
  if (!nickname) continue;
  const desired = desiredManagedRolesForMember(row);
  for (const roleId of [...desired]) {
    if (!existingRoleIds.has(roleId)) desired.delete(roleId);
  }
  targets.push({
    discordId,
    nickname,
    rank: String(row.rank || '').trim() || 'member',
    desired,
  });
}

const activeIds = new Set(targets.map((t) => t.discordId));
console.log(`Applying ${targets.length} active IF members…`);

const authSql = [];
const eventSql = [];
let rolesAdded = 0;
let rolesRemoved = 0;

for (const t of targets) {
  authSql.push(`INSERT OR IGNORE INTO users (discord_id, username, global_name, rsn, created_at, updated_at)
    VALUES (${sqlStr(t.discordId)}, ${sqlStr(t.nickname)}, ${sqlStr(t.nickname)}, ${sqlStr(t.nickname)}, datetime('now'), datetime('now'));`);
  authSql.push(
    `UPDATE users SET rsn = ${sqlStr(t.nickname)}, updated_at = datetime('now') WHERE discord_id = ${sqlStr(t.discordId)};`,
  );
  eventSql.push(`INSERT INTO clan_members (discord_id, rsn, display_name, rank, is_active, created_at, updated_at)
    VALUES (${sqlStr(t.discordId)}, ${sqlStr(t.nickname)}, ${sqlStr(t.nickname)}, ${sqlStr(t.rank)}, 1, datetime('now'), datetime('now'))
    ON CONFLICT(discord_id) DO UPDATE SET
      rsn = excluded.rsn,
      display_name = excluded.display_name,
      rank = excluded.rank,
      is_active = 1,
      updated_at = datetime('now');`);

  for (const roleId of t.desired) {
    if (IF_PROTECTED_ROLE_IDS.has(roleId)) continue;
    authSql.push(
      `INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
       VALUES (${sqlStr(t.discordId)}, ${sqlStr(roleId)}, 'ironforged-sync', datetime('now'));`,
    );
    rolesAdded += 1;
  }

  // Remove managed roles not desired (SQLite: delete where not in desired list).
  const keep = [...t.desired].map(sqlStr).join(', ') || "''";
  const managed = [...IF_MANAGED_ROLE_IDS].map(sqlStr).join(', ');
  const protectedIds = [...IF_PROTECTED_ROLE_IDS].map(sqlStr).join(', ');
  authSql.push(
    `DELETE FROM rbac_user_roles
     WHERE discord_id = ${sqlStr(t.discordId)}
       AND role_id IN (${managed})
       AND role_id NOT IN (${keep})
       AND role_id NOT IN (${protectedIds});`,
  );
  rolesRemoved += 1; // statement count, not row count
}

const activeClan = d1Json(
  EVENT_DB,
  'SELECT discord_id FROM clan_members WHERE is_active = 1',
);
let deactivated = 0;
for (const row of activeClan) {
  const discordId = String(row.discord_id || '').trim();
  if (!discordId || activeIds.has(discordId)) continue;
  eventSql.push(
    `UPDATE clan_members SET is_active = 0, updated_at = datetime('now') WHERE discord_id = ${sqlStr(discordId)};`,
  );
  const managed = [...IF_MANAGED_ROLE_IDS].map(sqlStr).join(', ');
  const protectedIds = [...IF_PROTECTED_ROLE_IDS].map(sqlStr).join(', ');
  authSql.push(
    `DELETE FROM rbac_user_roles
     WHERE discord_id = ${sqlStr(discordId)}
       AND role_id IN (${managed})
       AND role_id NOT IN (${protectedIds});`,
  );
  deactivated += 1;
}

console.log(`Writing ${EVENT_DB} SQL (${eventSql.length} statements)…`);
d1File(EVENT_DB, eventSql.join('\n'));
console.log(`Writing ${AUTH_DB} SQL (${authSql.length} statements)…`);
// Chunk auth SQL — wrangler file size / statement limits
const CHUNK = 200;
for (let i = 0; i < authSql.length; i += CHUNK) {
  const slice = authSql.slice(i, i + CHUNK);
  console.log(`  auth chunk ${i / CHUNK + 1} (${slice.length})`);
  d1File(AUTH_DB, slice.join('\n'));
}

console.log(
  JSON.stringify(
    {
      ok: true,
      targets: targets.length,
      deactivated,
      roleStatementsApprox: rolesAdded,
      removeStatementsApprox: rolesRemoved,
    },
    null,
    2,
  ),
);
