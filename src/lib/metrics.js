/**
 * Usage metrics written to Workers Analytics Engine (binding `METRICS`): index.js counts requests,
 * lib/audit.js counts cron ticks, and a wrapped global fetch counts outbound calls.
 *
 * Four kinds of data point, read back by lib/siteMetrics.js for the staff dashboard:
 *   external  one per outbound fetch, by service (WOM, Iron Forged, Google, ...)
 *   request   one per API request, by route group
 *   cron      one per cron job tick
 *   sheet_write  one per calendar sheet write (blob2 tab name, blob3 ok|error, double1 ms, double2 rows)
 *
 * Layout (keep in sync with the SQL in siteMetrics.js):
 *   blob1 kind · blob2 service | route | job · blob3 feature | method | outcome
 *   blob4 status bucket · blob5 host · blob6 /v1 API client name (request points only)
 *   double1 duration ms · double2 http status
 *
 * Writing never throws and never blocks: no binding (tests, local) means no-op.
 */

/** @type {{ writeDataPoint: (point: object) => void } | null} */
let sink = null;
let fetchWrapped = false;

/** Outbound hosts by the service name the dashboard groups on. */
const SERVICES = [
  [/(^|\.)wiseoldman\.net$/, 'WOM'],
  [/(^|\.)ironforged\.cc$/, 'Iron Forged'],
  [/(^|\.)(googleapis\.com|google\.com)$/, 'Google'],
  [/(^|\.)runeprofile\.com$/, 'RuneProfile'],
  [/(^|\.)(discord\.com|discordapp\.com)$/, 'Discord'],
  [/(^|\.)runescape\.wiki$/, 'OSRS Wiki'],
  [/(^|\.)cloudflare\.com$/, 'Cloudflare'],
];

/**
 * @param {string} host
 * @returns {string}
 */
export function serviceForHost(host) {
  for (const [pattern, name] of SERVICES) if (pattern.test(host)) return name;
  return host;
}

/**
 * @param {number} status
 * @returns {string}
 */
export function statusBucket(status) {
  if (!status) return 'error';
  if (status === 429) return '429';
  return `${Math.floor(status / 100)}xx`;
}

/**
 * Route group for a request path: the first two segments, with id-like segments
 * collapsed, so `/clan/profile/Some Name` and `/clan/profile/Other` share a row.
 *
 * @param {string} pathname
 * @returns {string}
 */
export function routeGroup(pathname) {
  const parts = pathname.split('/').filter(Boolean).slice(0, 2);
  if (parts.length === 0) return '/';
  return `/${parts.map((p) => (/\d{3,}|^[0-9a-f-]{16,}$/i.test(p) ? ':id' : p)).join('/')}`;
}

/**
 * Feature behind an outbound call: the `IronForged-<Feature>/x` User-Agent tag
 * when the caller set one, otherwise the first path segment of the target.
 *
 * @param {URL} target
 * @param {HeadersInit|undefined} headers
 * @returns {string}
 */
function featureFor(target, headers) {
  let agent = '';
  try {
    agent = new Headers(headers || {}).get('User-Agent') || '';
  } catch {
    agent = '';
  }
  const tagged = /^IronForged-([\w-]+)\//.exec(agent);
  if (tagged) return tagged[1];
  const first = target.pathname.split('/').filter(Boolean)[0] || '/';
  return /^v\d+$/.test(first) ? target.pathname.split('/').filter(Boolean)[1] || first : first;
}

/** @param {object} point */
function write(point) {
  if (!sink) return;
  try {
    sink.writeDataPoint(point);
  } catch {
    // Metrics must never break a request.
  }
}

/**
 * Point the recorder at this env's dataset and, once per isolate, wrap the global
 * fetch so every outbound call is counted. Call at the top of fetch() and scheduled().
 *
 * @param {Record<string, any>} env
 */
export function initMetrics(env) {
  sink = env?.METRICS && typeof env.METRICS.writeDataPoint === 'function' ? env.METRICS : null;
  if (fetchWrapped || !sink) return;
  fetchWrapped = true;
  const original = globalThis.fetch;
  globalThis.fetch = async function countedFetch(input, init) {
    const started = Date.now();
    let target = null;
    try {
      target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    } catch {
      target = null;
    }
    const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    try {
      const res = await original(input, init);
      if (target) recordExternal(target, headers, res.status, Date.now() - started);
      return res;
    } catch (err) {
      if (target) recordExternal(target, headers, 0, Date.now() - started);
      throw err;
    }
  };
}

/**
 * @param {URL} target
 * @param {HeadersInit|undefined} headers
 * @param {number} status
 * @param {number} ms
 */
function recordExternal(target, headers, status, ms) {
  const service = serviceForHost(target.hostname);
  write({
    indexes: ['external'],
    blobs: [
      'external',
      service,
      featureFor(target, headers),
      statusBucket(status),
      target.hostname,
    ],
    doubles: [ms, status],
  });
}

/**
 * @param {URL} url
 * @param {string} method
 * @param {number} status
 * @param {number} ms
 * @param {string} [client] - /v1 API client name, '' otherwise.
 */
export function recordRequest(url, method, status, ms, client = '') {
  if (method === 'OPTIONS') return;
  write({
    indexes: ['request'],
    blobs: [
      'request',
      routeGroup(url.pathname),
      method,
      statusBucket(status),
      url.hostname,
      client,
    ],
    doubles: [ms, status],
  });
}

/**
 * @param {string} job
 * @param {unknown} result
 * @param {number} ms
 */
export function recordCron(job, result, ms) {
  const r = /** @type {Record<string, any>} */ (result && typeof result === 'object' ? result : {});
  const outcome = r.error ? 'error' : r.skipped ? 'skipped' : 'ran';
  write({ indexes: ['cron'], blobs: ['cron', job, outcome, '', ''], doubles: [ms, 0] });
}

/**
 * @param {string} sheetName
 * @param {number} rows
 * @param {boolean} ok
 * @param {number} ms
 */
export function recordSheetWrite(sheetName, rows, ok, ms) {
  write({
    indexes: ['sheet_write'],
    blobs: ['sheet_write', sheetName, ok ? 'ok' : 'error', '', ''],
    doubles: [ms, rows],
  });
}

/** Test hook. */
export function resetMetricsForTests() {
  sink = null;
}
