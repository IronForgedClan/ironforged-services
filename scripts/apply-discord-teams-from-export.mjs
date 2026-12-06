/**
 * Wipe Discord-managed team role grants, then rebuild them from a Discord export.
 *
 * Usage:
 *   node scripts/apply-discord-teams-from-export.mjs path/to/export.json
 *   node scripts/apply-discord-teams-from-export.mjs path/to/export.json --db=auth-db-dev
 *   node scripts/apply-discord-teams-from-export.mjs path/to/export.json --db=both
 *
 * Default --db=both (prod auth-db + staging auth-db-dev).
 */
import { execFileSync, execSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exportPath = process.argv[2];
const dbArg = process.argv.find((a) => a.startsWith('--db='))?.slice(5) || 'both';

if (!exportPath) {
  console.error(
    'Usage: node scripts/apply-discord-teams-from-export.mjs <export.json> [--db=auth-db|auth-db-dev|both]',
  );
  process.exit(1);
}

/** Discord role name (lowercased) → RBAC role id. Teams only — not IF staff ranks. */
const TEAM_ROLE_ALIASES = new Map([
  ['events team', 'events_team'],
  ['events team member', 'events_team'],
  ['discord team', 'discord_team'],
  ['recruitment team', 'recruitment_team'],
  ['pvm mentor team', 'pvm_mentor_team'],
  ['pvm mentor', 'pvm_mentor_team'],
]);

const TEAM_ROLE_IDS = [...new Set(TEAM_ROLE_ALIASES.values())];

function sqlStr(v) {
  if (v == null) return 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function d1Json(database, command) {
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
  const file = join(tmpdir(), `discord-teams-${database}-${Date.now()}.sql`);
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

const raw = JSON.parse(readFileSync(exportPath, 'utf8'));
const members = Array.isArray(raw.members) ? raw.members : [];
if (members.length === 0) {
  console.error('Export has no members[]');
  process.exit(1);
}

/** @type {Map<string, Set<string>>} discordId → desired team role ids */
const desiredByUser = new Map();
const counts = Object.fromEntries(TEAM_ROLE_IDS.map((id) => [id, 0]));

for (const member of members) {
  const discordId = String(member.id || member.discord_id || '').trim();
  if (!/^\d{17,20}$/.test(discordId)) continue;

  const roleNames = Array.isArray(member.roleNames)
    ? member.roleNames
    : Array.isArray(member.roles)
      ? member.roles.map((r) => (typeof r === 'string' ? r : r?.name)).filter(Boolean)
      : [];

  const desired = new Set();
  for (const name of roleNames) {
    const roleId = TEAM_ROLE_ALIASES.get(String(name).trim().toLowerCase());
    if (roleId) desired.add(roleId);
  }
  if (desired.size === 0) continue;

  desiredByUser.set(discordId, desired);
  for (const roleId of desired) counts[roleId] += 1;
}

console.log(
  JSON.stringify(
    {
      exportPath,
      members: members.length,
      usersWithTeams: desiredByUser.size,
      teamCountsFromExport: counts,
      databases: dbArg,
    },
    null,
    2,
  ),
);

const databases =
  dbArg === 'both'
    ? ['auth-db', 'auth-db-dev']
    : dbArg === 'auth-db-dev'
      ? ['auth-db-dev']
      : ['auth-db'];

for (const database of databases) {
  console.log(`\n=== ${database} ===`);

  // Ensure role rows exist
  d1File(
    database,
    [
      `INSERT OR IGNORE INTO rbac_roles (id, name, description, color, priority, is_default) VALUES
        ('events_team', 'Events Team', 'Events team workspace access', '#0097bd', 9, 0),
        ('discord_team', 'Discord Team', 'Discord team workspace access', '#5865f2', 9, 0),
        ('recruitment_team', 'Recruitment Team', 'Recruitment team workspace access', '#22c55e', 9, 0),
        ('pvm_mentor_team', 'PvM Mentor Team', 'PvM mentor team workspace access', '#a855f7', 9, 0);`,
      `INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id) VALUES
        ('events_team', 'is_events_team_member');`,
    ].join('\n'),
  );

  // Wipe previous team grants (including prod→staging copies)
  const wipeSql = TEAM_ROLE_IDS.map(
    (id) => `DELETE FROM rbac_user_roles WHERE role_id = ${sqlStr(id)};`,
  ).join('\n');
  console.log(`Clearing ${TEAM_ROLE_IDS.join(', ')}…`);
  d1File(database, wipeSql);

  // Ensure users exist + assign teams from export
  const statements = [];
  for (const [discordId, desired] of desiredByUser) {
    const member = members.find((m) => String(m.id || m.discord_id) === discordId);
    const username = String(member?.username || '').trim() || null;
    const globalName = String(member?.globalName || member?.global_name || '').trim() || null;
    const nick = String(member?.nick || '').trim() || null;

    statements.push(
      `INSERT OR IGNORE INTO users (discord_id, username, global_name, rsn, created_at, updated_at)
       VALUES (${sqlStr(discordId)}, ${sqlStr(username)}, ${sqlStr(globalName)}, ${sqlStr(nick)}, datetime('now'), datetime('now'));`,
    );
    if (username || globalName || nick) {
      statements.push(
        `UPDATE users SET
           username = COALESCE(${sqlStr(username)}, username),
           global_name = COALESCE(${sqlStr(globalName)}, global_name),
           rsn = COALESCE(${sqlStr(nick)}, rsn),
           updated_at = datetime('now')
         WHERE discord_id = ${sqlStr(discordId)};`,
      );
    }
    for (const roleId of desired) {
      statements.push(
        `INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
         VALUES (${sqlStr(discordId)}, ${sqlStr(roleId)}, 'discord-export', datetime('now'));`,
      );
    }
  }

  console.log(`Writing ${statements.length} statements…`);
  const CHUNK = 200;
  for (let i = 0; i < statements.length; i += CHUNK) {
    const slice = statements.slice(i, i + CHUNK);
    console.log(`  chunk ${i / CHUNK + 1} (${slice.length})`);
    d1File(database, slice.join('\n'));
  }

  const after = d1Json(
    database,
    `SELECT role_id, COUNT(*) AS n FROM rbac_user_roles
     WHERE role_id IN (${TEAM_ROLE_IDS.map(sqlStr).join(', ')})
     GROUP BY role_id ORDER BY role_id`,
  );
  console.log(JSON.stringify({ database, after }, null, 2));
}

console.log('\nDone. Team roles now match the Discord export only.');
