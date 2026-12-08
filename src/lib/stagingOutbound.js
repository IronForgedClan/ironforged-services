/**
 * Staging outbound guard. Staging shares live Discord channels, Google Sheets and the sesh
 * worker, so a staging test must never write to them. Installed at the Worker entry, it wraps
 * globalThis.fetch and answers blocked writes with 204 instead of sending them. Reads and
 * Discord OAuth are untouched.
 */

const WRITE_HOSTS = new Set([
  'sheets.googleapis.com',
  'script.google.com',
  'script.googleusercontent.com',
]);
const WEBHOOK_HOSTS = new Set(['discord.com', 'discordapp.com']);
// Module-level, not marked on fetch: initMetrics re-wraps globalThis.fetch each request, which
// would hide a mark. env is constant per isolate, so the first staging env is the one that counts.
let installed = false;

function seshHost(env) {
  try {
    return new URL(env.SESH_WORKER_URL).host;
  } catch {
    return null;
  }
}

/**
 * @param {object} env
 * @param {string} url
 * @param {string} method
 * @returns {boolean} True when this call is a write to a live target and env is staging.
 */
export function isBlockedStagingWrite(env, url, method) {
  if (env?.ENVIRONMENT !== 'staging') return false;
  const verb = method.toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (WRITE_HOSTS.has(u.hostname)) return true;
  if (WEBHOOK_HOSTS.has(u.hostname) && /^\/api\/(v\d+\/)?webhooks\//.test(u.pathname)) return true;
  return u.host === seshHost(env);
}

/**
 * Replaces globalThis.fetch with the guarded wrapper on staging; a no-op elsewhere or if
 * already installed.
 *
 * @param {object} env
 */
export function installStagingOutboundGuard(env) {
  if (env?.ENVIRONMENT !== 'staging' || installed) return;
  installed = true;
  const realFetch = globalThis.fetch;
  const guarded = (input, init) => {
    const isRequest = typeof input === 'object' && 'url' in input;
    const url = isRequest ? input.url : String(input);
    const method = init?.method || (isRequest ? input.method : 'GET');
    if (isBlockedStagingWrite(env, url, method)) {
      const { host, pathname } = new URL(url);
      console.log(`staging: skipped ${method.toUpperCase()} ${host}${pathname}`);
      return Promise.resolve(
        new Response(null, { status: 204, headers: { 'X-Staging-Skipped': '1' } }),
      );
    }
    return realFetch(input, init);
  };
  globalThis.fetch = guarded;
}
