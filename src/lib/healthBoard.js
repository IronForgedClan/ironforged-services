/**
 * Staff Health page data (routes/admin.js): one status row per Iron Forged service. Our own
 * services are probed directly; crons, plugin endpoints and third-party services come from the
 * counts lib/metrics.js records, so building the board never calls a third party.
 */

import { siteHosts } from './siteDomain.js';
import { cronsEnabled } from './flags.js';

/** @typedef {'ok' | 'degraded' | 'down' | 'idle'} HealthStatus */
/**
 * @typedef {{ id: string, group: 'api' | 'site' | 'service' | 'outside', label: string,
 *   env?: 'prod' | 'staging', status: HealthStatus, version?: string | null, detail?: string,
 *   latencyMs?: number, history?: Array<{ t: string, status: HealthStatus }>, spark?: Array<number | null>,
 *   lastRunAt?: string, nextDueAt?: string }} HealthRow
 */

const PROBE_TIMEOUT_MS = 6000;

/** Cron jobs registered in scheduled() (src/index.js) that record a tick, with display labels. */
const CRON_JOBS = [
  ['sheet_mirror', 'Sheet mirror cron'],
  ['ironforged_mirror', 'Iron Forged mirror cron'],
  ['attendance_name_sync', 'Attendance name sync cron'],
  ['forge_heat', 'Forge Heat cron'],
  ['activity_snapshot', 'Activity snapshot cron'],
];

const HOUR_MS = 3600e3;
/** A cron may run this long past its cadence before the board calls it late. */
const CRON_GRACE_MS = 10 * 60e3;

/**
 * How often each cron records a `ran` tick. The Worker fires every minute (index.js `scheduled`);
 * what matters is how often the job itself does work.
 */
export const CRON_CADENCE_MS = {
  // index.js:164 runs it on every tick and runSheetMirrorCron (routes/clan/sheets.js:207) never skips.
  sheet_mirror: 60e3,
  // index.js:167 runs it on every tick; only an overlap/no-key skip is recorded as `skipped`.
  ironforged_mirror: 60e3,
  // attendanceNameSync.js:24 CRON_INTERVAL_MS (24 h), checked at :368.
  attendance_name_sync: 24 * HOUR_MS,
  // forgeHeatSync.js:33 REFRESH_INTERVAL_MS (6 h), checked at :253 and :260.
  forge_heat: 6 * HOUR_MS,
  // activitySnapshot.js INTERVAL_MS.
  activity_snapshot: 15 * 60e3,
};

/** Outside services the clan features use, in display order (metrics name → label). */
const OUTSIDE = [
  ['WOM', 'Wise Old Man'],
  ['RuneProfile', 'RuneProfile'],
  ['OSRS Wiki', 'OSRS Wiki'],
  ['Iron Forged', 'Iron Forged'],
  ['Discord', 'Discord'],
  ['Google', 'Google'],
];

/** @param {unknown} raw @returns {HealthStatus} */
function statusOf(raw) {
  const s = String(raw ?? '').toLowerCase();
  if (['healthy', 'ok', 'up', 'pass'].includes(s)) return 'ok';
  if (['degraded', 'warn', 'empty'].includes(s)) return 'degraded';
  return 'down';
}

/** "3 days" / "5 hours" / "12 minutes". @param {number} ms */
function ago(ms) {
  const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (ms >= 86400e3) return plural(Math.floor(ms / 86400e3), 'day');
  if (ms >= 3600e3) return plural(Math.floor(ms / 3600e3), 'hour');
  return plural(Math.max(1, Math.floor(ms / 60e3)), 'minute');
}

/** @param {{ status?: string, checks?: Record<string, string> } | null} health */
function apiDetail(health) {
  const failing = Object.entries(health?.checks || {})
    .filter(([, v]) => v !== 'healthy')
    .map(([k]) => k);
  return failing.length ? `${failing.join(', ')} failing` : 'databases ok';
}

/**
 * GET a JSON URL with a timeout. Never throws.
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 */
async function probe(fetchImpl, url) {
  const start = Date.now();
  try {
    const res = await fetchImpl(url, {
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    // Staging sits behind Cloudflare Access: a redirect to its login page means the host is up.
    const location = res.headers.get('location') || '';
    if (res.status >= 300 && res.status < 400 && /\.cloudflareaccess\.com\//.test(location)) {
      return {
        ok: true,
        gated: true,
        httpStatus: res.status,
        body: null,
        latencyMs: Date.now() - start,
      };
    }
    const body = await res.json().catch(() => null);
    return { ok: res.ok, httpStatus: res.status, body, latencyMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      httpStatus: null,
      body: null,
      latencyMs: Date.now() - start,
      error: err?.name === 'TimeoutError' ? 'timed out' : 'unreachable',
    };
  }
}

/**
 * 24 hourly cells, oldest to newest, keyed `YYYY-MM-DDTHH` (UTC) like the activity queries.
 * Hours with no entries are `idle`.
 *
 * @param {Array<{ t: string }>} entries
 * @param {number} now
 * @param {(hourEntries: any[]) => HealthStatus} rate
 * @returns {Array<{ t: string, status: HealthStatus }>}
 */
function strip(entries, now, rate) {
  const top = Math.floor(now / HOUR_MS) * HOUR_MS;
  return Array.from({ length: 24 }, (_, i) => {
    const t = new Date(top - (23 - i) * HOUR_MS).toISOString().slice(0, 13);
    const mine = entries.filter((e) => e.t === t);
    return { t, status: mine.length ? rate(mine) : 'idle' };
  });
}

/** 24 hourly p50 values, oldest to newest; hours with no samples are null (not 0 ms). */
const sparkOf = (latency, now) =>
  strip(latency, now, () => 'ok').map(({ t }) => latency.find((l) => l.t === t)?.p50 ?? null);

/** @param {any[]} mine @param {(e: any) => boolean} pred */
const countOf = (mine, pred) => mine.filter(pred).reduce((sum, e) => sum + Number(e.n || 0), 0);

/** One hour of outbound calls: any 429 degrades, all failures is down. */
function rateCalls(mine) {
  const calls = countOf(mine, () => true);
  if (calls === 0) return 'idle';
  if (countOf(mine, (e) => e.bucket === '5xx' || e.bucket === 'error') === calls) return 'down';
  return countOf(mine, (e) => e.bucket === '429') > 0 ? 'degraded' : 'ok';
}

/** One hour of cron ticks: all errors is down, some is degraded. */
function rateTicks(mine) {
  const total = countOf(mine, () => true);
  const failed = countOf(mine, (e) => e.outcome === 'error');
  if (total === 0) return 'idle';
  return failed === total ? 'down' : failed > 0 ? 'degraded' : 'ok';
}

const SEVERITY = { idle: 0, ok: 1, degraded: 2, down: 3 };

/** @param {Awaited<ReturnType<typeof probe>>} p */
const failText = (p) => p.error || `http ${p.httpStatus}`;

const GATED = 'behind Cloudflare Access';
/** Stand-in probe result for a host whose domain isn't configured. */
const NOT_CONFIGURED = { ok: false, httpStatus: null, body: null, error: 'not configured' };

/**
 * One row per outside service from 24h outbound buckets (`2xx`, `4xx`, `429`, `5xx`, `error`).
 *
 * @param {Array<{ service: string, bucket: string, n: number }>} buckets
 * @param {Array<{ t: string, service: string, bucket: string, n: number }> | null} [hourly]
 * @param {number} [now]
 * @returns {HealthRow[]}
 */
export function outboundRows(buckets, hourly = null, now = Date.now()) {
  return OUTSIDE.map(([service, label]) => {
    const mine = buckets.filter((b) => b.service === service);
    const count = (pred) => mine.filter(pred).reduce((sum, b) => sum + Number(b.n || 0), 0);
    const calls = count(() => true);
    const limited = count((b) => b.bucket === '429');
    const failed = count((b) => b.bucket === '5xx' || b.bucket === 'error');
    /** @type {HealthStatus} */
    let status = 'ok';
    if (calls === 0) status = 'idle';
    else if (failed === calls) status = 'down';
    else if (limited > 0 || failed / calls > 0.2) status = 'degraded';
    const parts = calls === 0 ? ['no calls in 24h'] : [`${calls} calls`];
    if (limited) parts.push(`${limited} rate-limited`);
    if (failed) parts.push(`${failed} failed`);
    /** @type {HealthRow} */
    const row = {
      id: `outside-${service}`,
      group: 'outside',
      label,
      status,
      detail: parts.join(' · '),
    };
    if (hourly) {
      row.history = strip(
        hourly.filter((h) => h.service === service),
        now,
        rateCalls,
      );
    }
    return row;
  });
}

/**
 * One row per registered cron from 24h tick counts (`ran`, `skipped`, `error`).
 * No ticks is idle: staging runs no crons, and `CRONS_ENABLED` can switch them off. A job's last
 * `ran` tick, when known, also rates it against its cadence: late is degraded, twice late is down.
 * On prod, a job missing from a known `lastRan` (no run in 7 days) is down. None of that applies
 * while `CRONS_ENABLED` is off (`enabled` false): no ticks are recorded then, so a quiet job is
 * switched off on purpose, not dead.
 *
 * @param {Array<{ job: string, outcome: string, n: number }>} ticks
 * @param {{ lastRan?: Array<{ job: string, at: string }> | null,
 *   hourly?: Array<{ t: string, job: string, outcome: string, n: number }> | null,
 *   now?: number, self?: 'prod' | 'staging', enabled?: boolean }} [extra]
 * @returns {HealthRow[]}
 */
export function cronRows(
  ticks,
  { lastRan = null, hourly = null, now = Date.now(), self = 'staging', enabled = true } = {},
) {
  return CRON_JOBS.map(([job, label]) => {
    const mine = ticks.filter((t) => t.job === job);
    const total = mine.reduce((sum, t) => sum + Number(t.n || 0), 0);
    const failed = mine
      .filter((t) => t.outcome === 'error')
      .reduce((sum, t) => sum + Number(t.n || 0), 0);
    /** @type {HealthStatus} */
    const status =
      total === 0 ? 'idle' : failed === total ? 'down' : failed > 0 ? 'degraded' : 'ok';
    const detail =
      total === 0 ? 'no ticks in 24h' : `${total} ticks${failed ? ` · ${failed} failed` : ''}`;
    /** @type {HealthRow} */
    const row = { id: `cron-${job}`, group: 'service', label, status, detail };
    const at = lastRan?.find((r) => r.job === job)?.at;
    if (!enabled) {
      if (total === 0) row.detail = 'crons switched off';
    } else if (at) {
      const ranAt = Date.parse(at);
      const late = CRON_CADENCE_MS[job] + CRON_GRACE_MS;
      const age = now - ranAt;
      const overdue = age <= late ? 'ok' : age <= 2 * late ? 'degraded' : 'down';
      if (SEVERITY[overdue] > SEVERITY[row.status]) row.status = overdue;
      row.lastRunAt = new Date(ranAt).toISOString();
      row.nextDueAt = new Date(ranAt + CRON_CADENCE_MS[job]).toISOString();
    } else if (lastRan && self === 'prod') {
      row.status = 'down';
    }
    if (hourly) {
      row.history = strip(
        hourly.filter((h) => h.job === job),
        now,
        rateTicks,
      );
    }
    return row;
  });
}

/**
 * Plugin endpoints (`/plugins/*`) from 24h request counts by status bucket.
 *
 * @param {Array<{ bucket: string, n: number }>} buckets
 * @returns {HealthRow}
 */
function pluginRow(buckets) {
  const sum = (pred) => buckets.filter(pred).reduce((acc, b) => acc + Number(b.n || 0), 0);
  const calls = sum(() => true);
  const failed = sum((b) => b.bucket === '5xx' || b.bucket === 'error');
  /** @type {HealthStatus} */
  const status =
    calls === 0 ? 'idle' : failed === calls ? 'down' : failed / calls > 0.2 ? 'degraded' : 'ok';
  const detail =
    calls === 0 ? 'no requests in 24h' : `${calls} requests${failed ? ` · ${failed} failed` : ''}`;
  return { id: 'plugins', group: 'service', label: 'Plugin endpoints', status, detail };
}

/** Numeric dotted-version compare: positive when a is newer than b. */
const compareVersions = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v).split('.').map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
};

/**
 * Calendar sheet write health from the newest `Active` sheet write (its first row is the header,
 * not an event).
 *
 * @param {Array<{ sheet: string, ok: boolean, rows: number, at: string }>} writes
 * @param {'prod' | 'staging'} self
 * @param {number} now
 * @returns {HealthRow}
 */
function calendarSheetRow(writes, self, now) {
  const newest = writes
    .filter((w) => w.sheet === 'Active')
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  /** @type {HealthRow} */
  const row = { id: 'calendar-sheet', group: 'service', label: 'Calendar sheet', status: 'idle' };
  if (!newest) {
    return { ...row, status: self === 'staging' ? 'idle' : 'down', detail: 'no writes in 24h' };
  }
  const age = now - Date.parse(newest.at);
  /** @type {HealthStatus} */
  let status = 'down';
  if (age < 3 * HOUR_MS) status = newest.ok ? 'ok' : 'degraded';
  else if (age <= 6 * HOUR_MS) status = 'degraded';
  const what = newest.ok ? `wrote ${Math.max(0, newest.rows - 1)} events` : 'last write failed';
  return {
    ...row,
    status: self === 'staging' ? 'idle' : status,
    detail: `${what} · ${ago(age)} ago`,
  };
}

/**
 * @param {Record<string, any>} env
 * @param {{ selfHealth: any, fetchImpl?: typeof fetch,
 *   outbound: Array<{ service: string, bucket: string, n: number }> | null,
 *   crons?: Array<{ job: string, outcome: string, n: number }> | null,
 *   plugins?: Array<{ bucket: string, n: number }> | null,
 *   hourly?: { outbound?: any[] | null, crons?: any[] | null,
 *     latency?: Array<{ t: string, p50: number }> | null } | null,
 *   lastRan?: Array<{ job: string, at: string }> | null,
 *   sheetWrites?: Array<{ sheet: string, ok: boolean, rows: number, at: string }> | null,
 *   now?: number }} opts
 *   A null (or missing) count list means it couldn't be read; those rows are then left out. A
 *   null hourly list leaves that row's history or spark off.
 * @returns {Promise<{ checkedAt: string, environment: 'prod' | 'staging', rows: HealthRow[],
 *   drift: { prod: string | null, staging: string | null, stagingAhead: boolean } }>}
 */
export async function buildHealthBoard(
  env,
  {
    selfHealth,
    fetchImpl = fetch,
    outbound,
    crons = null,
    plugins = null,
    hourly = null,
    lastRan = null,
    sheetWrites = null,
    now = Date.now(),
  },
) {
  const self = env.ENVIRONMENT === 'production' ? 'prod' : 'staging';
  const other = self === 'prod' ? 'staging' : 'prod';
  // Production and staging live on separate domains; OTHER_SITE_DOMAIN names the one this API isn't on.
  const hosts = {
    [self]: siteHosts(env),
    [other]: siteHosts({ SITE_DOMAIN: env.OTHER_SITE_DOMAIN }),
  };
  const sesh = String(env.SESH_WORKER_URL || '').replace(/\/$/, '');
  /** @param {string} host @param {string} path */
  const probeHost = (host, path) =>
    host ? probe(fetchImpl, `https://${host}${path}`) : Promise.resolve(NOT_CONFIGURED);

  const [otherApi, siteProd, siteStaging, calendar] = await Promise.all([
    probeHost(hosts[other].api, '/health'),
    probeHost(hosts.prod.site, '/version.json'),
    probeHost(hosts.staging.site, '/version.json'),
    sesh ? probe(fetchImpl, `${sesh}/health`) : Promise.resolve(null),
  ]);

  /** @type {Record<'prod' | 'staging', HealthRow>} */
  const api = {
    [self]: {
      id: `api-${self}`,
      group: 'api',
      env: self,
      label: 'Iron Forged API',
      status: statusOf(selfHealth?.status),
      version: selfHealth?.version ?? null,
      detail: apiDetail(selfHealth),
      ...(hourly?.latency && { spark: sparkOf(hourly.latency, now) }),
    },
    [other]: {
      id: `api-${other}`,
      group: 'api',
      env: other,
      label: 'Iron Forged API',
      status: otherApi.gated ? 'ok' : otherApi.ok ? statusOf(otherApi.body?.status) : 'down',
      version: otherApi.body?.version ?? null,
      detail: otherApi.gated ? GATED : otherApi.ok ? apiDetail(otherApi.body) : failText(otherApi),
      latencyMs: otherApi.latencyMs,
    },
  };

  /** @param {'prod' | 'staging'} which @param {Awaited<ReturnType<typeof probe>>} p @returns {HealthRow} */
  const site = (which, p) => ({
    id: `site-${which}`,
    group: 'site',
    env: which,
    label: hosts[which].site || which,
    status: p.gated || (p.ok && p.body?.version) ? 'ok' : 'down',
    version: p.body?.version ?? null,
    detail: p.gated ? GATED : p.ok ? undefined : failText(p),
    latencyMs: p.latencyMs,
  });

  const bot = selfHealth?.upstreams?.ironforged_bot;
  const mirror = selfHealth?.upstreams?.ironforged_mirror;

  /** @type {HealthRow[]} */
  const rows = [
    api.prod,
    api.staging,
    site('prod', siteProd),
    site('staging', siteStaging),
    {
      id: 'calendar',
      group: 'service',
      label: 'Calendar worker',
      status: !calendar ? 'down' : calendar.ok ? statusOf(calendar.body?.status) : 'down',
      version: calendar?.body?.version ?? null,
      detail: !calendar ? 'not configured' : calendar.ok ? undefined : failText(calendar),
      latencyMs: calendar?.latencyMs,
    },
    {
      id: 'bot',
      group: 'service',
      label: 'Iron Forged bot API',
      status: bot ? statusOf(bot.status) : 'down',
      version: bot?.version ?? null,
      detail: bot?.error || undefined,
    },
  ];
  if (mirror) {
    const age = Number.isFinite(mirror.newest_age_ms)
      ? `updated ${ago(mirror.newest_age_ms)} ago · `
      : '';
    const summary =
      mirror.error || `${age}${Number(mirror.score_count || 0).toLocaleString('en-US')} scores`;
    rows.push({
      id: 'mirror',
      group: 'service',
      label: 'Score mirror',
      // Staging runs no sync cron, so its mirror is stale by design.
      status: self === 'staging' ? 'idle' : statusOf(mirror.status),
      detail: self === 'staging' ? `no sync on staging · ${summary}` : summary,
    });
  }
  if (crons)
    rows.push(
      ...cronRows(crons, { lastRan, hourly: hourly?.crons, now, self, enabled: cronsEnabled(env) }),
    );
  if (sheetWrites) rows.push(calendarSheetRow(sheetWrites, self, now));
  if (plugins) rows.push(pluginRow(plugins));
  if (outbound) rows.push(...outboundRows(outbound, hourly?.outbound, now));

  const prodV = siteProd.body?.version ?? null;
  const stagingV = siteStaging.body?.version ?? null;
  const drift = {
    prod: prodV,
    staging: stagingV,
    stagingAhead: Boolean(prodV && stagingV && compareVersions(stagingV, prodV) > 0),
  };

  return { checkedAt: new Date(now).toISOString(), environment: self, rows, drift };
}
