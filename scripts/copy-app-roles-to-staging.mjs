/**
 * Copy app/team role grants from auth-db → auth-db-dev.
 * Usage: node scripts/copy-app-roles-to-staging.mjs
 */
import { execFileSync, execSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROLE_IDS = [
  'events_team',
  'developer',
  'super_admin',
  'discord_team',
  'recruitment_team',
  'pvm_mentor_team',
  'admirals',
];

function sqlStr(v) {
  if (v == null) return 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function d1Json(database, command) {
  // PowerShell keeps --command as one argument on Windows.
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

const inList = ROLE_IDS.map(sqlStr).join(', ');
const rows = d1Json(
  'auth-db',
  `SELECT discord_id, role_id, granted_by FROM rbac_user_roles WHERE role_id IN (${inList})`,
);

console.log(`Fetched ${rows.length} role grants from prod`);

const statements = rows.map(
  (r) =>
    `INSERT OR IGNORE INTO rbac_user_roles (discord_id, role_id, granted_by, granted_at)
     VALUES (${sqlStr(r.discord_id)}, ${sqlStr(r.role_id)}, ${sqlStr(r.granted_by || 'prod-copy')}, datetime('now'));`,
);

const file = join(tmpdir(), `copy-app-roles-${Date.now()}.sql`);
writeFileSync(file, statements.join('\n'), 'utf8');
try {
  execFileSync('npx', ['wrangler', 'd1', 'execute', 'auth-db-dev', '--remote', '--file', file], {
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

const counts = d1Json(
  'auth-db-dev',
  `SELECT role_id, COUNT(*) AS n FROM rbac_user_roles
   WHERE role_id IN (${inList})
   GROUP BY role_id ORDER BY role_id`,
);
console.log(JSON.stringify({ ok: true, stagingCounts: counts }, null, 2));
