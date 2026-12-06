/**
 * Mints a 12-hour staging session for DEV_LOGIN_RSN and opens the URL in Agent Cockpit's Preview.
 * Usage: npm run dev-login:doppler -- https://dev.ironforged.dev/staff
 * Staging only, and it never prints the token. See dev-login-lib.mjs.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { d1Command, runDevLogin } from './dev-login-lib.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

// wrangler needs the Doppler Cloudflare token, but never the signing secret.
const { JWT_SECRET: _notForWrangler, ...wranglerEnv } = process.env;

// A VS Code started from here would hand its environment to every terminal and agent inside it,
// so it gets just enough to run, not the Doppler secrets.
const codeEnv = Object.fromEntries(
  [
    'PATH',
    'PATHEXT',
    'SystemRoot',
    'SystemDrive',
    'ComSpec',
    'TEMP',
    'TMP',
    'TMPDIR',
    'HOME',
    'USER',
    'USERNAME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'ProgramFiles',
    'DISPLAY',
  ]
    .filter((name) => process.env[name] !== undefined)
    .map((name) => [name, process.env[name]]),
);

async function d1(sql) {
  // A single command string: npx and code are .cmd files on Windows, which need a shell.
  const run = spawnSync(d1Command(sql), {
    shell: true,
    cwd: repoRoot,
    env: wranglerEnv,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  let parsed;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {}
  if (run.status !== 0 || !Array.isArray(parsed) || !parsed[0]?.success) {
    throw new Error(
      `wrangler d1 failed: ${parsed?.error?.text ?? `exit ${run.status}`} ${parsed?.error?.notes?.[0]?.text ?? ''}`,
    );
  }
  return parsed[0].results;
}

async function openUrl(uri) {
  // encodeURIComponent has already encoded " so the URI can't leave these quotes.
  const run = spawnSync(`code --open-url "${uri}"`, { shell: true, env: codeEnv, stdio: 'ignore' });
  if (run.status !== 0) throw new Error('code failed');
}

try {
  await runDevLogin({
    args: process.argv.slice(2),
    env: process.env,
    d1,
    fetch,
    openUrl,
    log: console.log,
  });
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
