/**
 * The logic behind scripts/dev-login.mjs, with every outside call injected so its tests can drive it.
 * Staging only: the database, environment and API host are constants, so no option can point it
 * elsewhere. The token must never reach stdout, an error or a wrangler command line.
 */
import { createJWT, generateUUID, hashString } from '../src/utils/jwt.js';

export const STAGING_CONFIG = 'stg';

const D1_COMMAND = 'npx wrangler d1 execute ironforged-auth-dev --env staging --remote --json';
const AUTH_ME_URL = 'https://api.ironforged.dev/auth/me';
const SESSION_MS = 12 * 60 * 60 * 1000;
const USER_AGENT = 'dev-login';
const USAGE = 'Usage: npm run dev-login:doppler -- <url>';

/** Staging pages only: prod hosts stay out. */
export function isAllowedTarget(raw) {
  if (raw.includes('\\')) return false; // WHATWG parsing would hide the real host behind it
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return url.hostname === 'ironforged.dev' && url.port === '';
  return url.protocol === 'http:' && url.hostname === 'localhost';
}

export function isValidRsn(rsn) {
  return rsn.length <= 12 && /^[A-Za-z0-9](?:[A-Za-z0-9 _-]*[A-Za-z0-9])?$/.test(rsn);
}

/**
 * The editor preview link that opens the target logged in. The link prefix is local to whoever runs
 * this (DEV_LOGIN_PREVIEW_URI, e.g. a VS Code extension's `vscode://<publisher>.<ext>/preview?url=`).
 */
export function buildPreviewUri(target, token, prefix) {
  if (!prefix)
    throw new Error('Set DEV_LOGIN_PREVIEW_URI to the preview link prefix (ends with ?url=).');
  const url = new URL(target);
  url.searchParams.set('auth_token', token);
  return prefix + encodeURIComponent(url.toString());
}

/** The full wrangler command. Runs through a shell, so the SQL must not be able to leave its quotes. */
export function d1Command(sql) {
  if (/["\r\n$`%&|^]/.test(sql))
    throw new Error('Refused: SQL has characters unsafe on a shell command line.');
  return `${D1_COMMAND} --command "${sql}"`;
}

const sqlString = (value) => `'${String(value).replace(/'/g, "''")}'`;

// OSRS treats - _ and space as the same character, so fold all three and ignore case.
const foldRsn = (rsn) => rsn.toLowerCase().replace(/[-_]/g, ' ');

/**
 * Looks up the account, inserts a session, signs its token, confirms it on staging, then opens it.
 *
 * @param {object} deps
 * @param {string[]} deps.args Command-line arguments.
 * @param {object} deps.env Environment (Doppler plus the shell).
 * @param {(sql: string) => Promise<object[]>} deps.d1 Runs one statement on ironforged-auth-dev, returns rows.
 * @param {typeof fetch} deps.fetch
 * @param {(uri: string) => Promise<void>} deps.openUrl Runs `code --open-url`.
 * @param {(line: string) => void} deps.log stdout.
 * @param {() => number} [deps.now]
 */
export async function runDevLogin({ args, env, d1, fetch, openUrl, log, now = Date.now }) {
  if (args.length !== 1) throw new Error(USAGE);
  const [target] = args;
  if (!isAllowedTarget(target)) {
    throw new Error(`Refused: only https://ironforged.dev and http://localhost. ${USAGE}`);
  }
  if (env.ENVIRONMENT && env.ENVIRONMENT !== 'staging') {
    throw new Error(`Refused: ENVIRONMENT is ${env.ENVIRONMENT}, not staging.`);
  }
  if (env.DOPPLER_CONFIG !== STAGING_CONFIG) {
    throw new Error(`Refused: run through the Doppler ${STAGING_CONFIG} config. ${USAGE}`);
  }
  if (!env.JWT_SECRET)
    throw new Error(`JWT_SECRET is not in the Doppler ${STAGING_CONFIG} config.`);
  // Staging sits behind Cloudflare Access; the service token lets this script through.
  if (!env.CF_ACCESS_CLIENT_ID || !env.CF_ACCESS_CLIENT_SECRET)
    throw new Error(
      `CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET are not in the Doppler ${STAGING_CONFIG} config.`,
    );
  if (!env.DEV_LOGIN_PREVIEW_URI)
    throw new Error('Set DEV_LOGIN_PREVIEW_URI to the preview link prefix (ends with ?url=).');
  const rsn = env.DEV_LOGIN_RSN;
  if (!rsn)
    throw new Error('DEV_LOGIN_RSN is not set. Set it to your RSN on staging in your shell.');
  if (!isValidRsn(rsn))
    throw new Error('DEV_LOGIN_RSN is not a valid RSN (1-12 letters, digits, spaces, - or _).');

  const users = await d1(
    `SELECT discord_id, is_banned FROM users WHERE REPLACE(REPLACE(LOWER(rsn), '_', ' '), '-', ' ') = ${sqlString(foldRsn(rsn))} LIMIT 2`,
  );
  if (users.length === 0) throw new Error(`No staging user has the RSN ${rsn}.`);
  if (users.length > 1)
    throw new Error(`More than one staging user matches the RSN ${rsn}; not guessing.`);
  const [{ discord_id: discordId, is_banned: isBanned }] = users;
  if (isBanned) throw new Error(`The staging user ${rsn} is banned.`);
  if (!/^[\w-]+$/.test(discordId))
    throw new Error(`Refused: unexpected discord_id shape for ${rsn}.`);

  const sessionId = generateUUID();
  const exp = now() + SESSION_MS;
  const expiresAt = new Date(exp).toISOString();
  const values = [sessionId, discordId, await hashString(sessionId), USER_AGENT]
    .map(sqlString)
    .join(', ');
  await d1(
    `INSERT INTO sessions (id, discord_id, token_hash, user_agent, ip_address, expires_at) VALUES (${values}, NULL, ${sqlString(expiresAt)})`,
  );

  const removeSessionAndFail = async (message) => {
    try {
      await d1(
        `DELETE FROM sessions WHERE id = ${sqlString(sessionId)} AND user_agent = ${sqlString(USER_AGENT)}`,
      );
    } catch {
      throw new Error(
        `${message} Could not remove session ${sessionId}; it expires at ${expiresAt}.`,
      );
    }
    throw new Error(`${message} Session removed.`);
  };

  let token;
  let me;
  let status;
  try {
    token = await createJWT({ sub: discordId, sid: sessionId, exp }, env.JWT_SECRET);
    const res = await fetch(AUTH_ME_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID,
        'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET,
      },
    });
    status = res.status;
    me = status === 401 ? null : await res.json();
  } catch {
    return removeSessionAndFail(`Could not read ${AUTH_ME_URL} (status ${status ?? 'none'}).`);
  }
  // A bad token gets 200 {authenticated:false} from the API; 401 is kept for safety.
  if (status === 401 || (status === 200 && me?.authenticated === false)) {
    // Never suggests changing a secret: the deployed one can't be read back, and D1 replication alone can cause this.
    return removeSessionAndFail(
      `The Doppler ${STAGING_CONFIG} JWT_SECRET does not match staging, or the session wasn't visible on staging. Try again.`,
    );
  }
  if (status !== 200 || me?.authenticated !== true || me?.user?.id !== discordId) {
    return removeSessionAndFail(`Unexpected reply from ${AUTH_ME_URL} (status ${status}).`);
  }

  try {
    await openUrl(buildPreviewUri(target, token, env.DEV_LOGIN_PREVIEW_URI));
  } catch {
    // Not the error's own text: it can quote the command, which carries the token.
    return removeSessionAndFail('Could not run code --open-url. Is VS Code on your PATH?');
  }

  const shown = new URL(target);
  shown.searchParams.delete('auth_token');
  log(`Opened ${shown} as ${rsn}, expires ${expiresAt}`);
}
