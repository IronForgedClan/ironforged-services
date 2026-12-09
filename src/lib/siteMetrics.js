/**
 * Staff metrics dashboard data (routes/admin.js): Cloudflare analytics plus the Analytics Engine
 * points lib/metrics.js writes. One load is one GraphQL and eleven SQL calls to Cloudflare's own API,
 * cached ten minutes by the route. Each panel fails on its own: a missing scope blanks one chart.
 */

import { siteHosts } from './siteDomain.js';
import { cloudflareApi, metricsConfigError } from './adminOps.js';

/** Daily call budgets per outbound service: the line each bar is drawn against. */
const EXTERNAL_BUDGETS = {
  WOM: 300,
  'Iron Forged': 40000,
  Google: 5000,
  RuneProfile: 500,
  Discord: 2000,
  'OSRS Wiki': 2000,
  Cloudflare: 3000,
};
/** Worker script, Analytics Engine dataset and D1 names per environment. */
const TARGETS = {
  prod: {
    script: 'ironforged-services',
    dataset: 'ironforged_services_metrics',
    d1: {
      'd5bef04c-3be3-4412-b237-b0bbf75e7016': 'ironforged-auth',
      'f2bbd1c2-6911-47a0-bf9b-229a1ea404f6': 'ironforged-events',
      '2e3ccf9a-8802-4cc7-b615-c68c432f96d0': 'ironforged-attendance',
    },
  },
  staging: {
    script: 'ironforged-services-staging',
    dataset: 'ironforged_services_metrics_staging',
    d1: {
      'ba18f5e4-4b11-4ce8-bcd9-5736ee77a2c6': 'ironforged-auth-dev',
      '02ef567c-a111-4786-a079-882cadcd1b12': 'ironforged-events-dev',
      'e4974c52-02f9-4f07-8645-4c3a852b2d03': 'ironforged-attendance-dev',
    },
  },
};

export const METRIC_RANGES = { '24h': 1, '7d': 7, '30d': 30 };

let zoneIdCache = null;

/**
 * @param {Record<string, any>} env
 * @returns {Promise<string>}
 */
async function zoneId(env) {
  if (env.IRONFORGED_ZONE_ID) return String(env.IRONFORGED_ZONE_ID);
  if (zoneIdCache) return zoneIdCache;
  if (!siteHosts(env).site) throw new Error('SITE_DOMAIN is not configured');
  const { data } = await cloudflareApi(env, `/zones?name=${siteHosts(env).site}`);
  const id = data?.result?.[0]?.id;
  if (!id) throw new Error(`zone ${siteHosts(env).site} not visible to the token`);
  zoneIdCache = id;
  return id;
}

/**
 * Bucket key: `YYYY-MM-DDTHH` hourly, `YYYY-MM-DD` daily.
 *
 * @param {string} value
 * @param {boolean} hourly
 */
function bucketKey(value, hourly) {
  const iso = String(value).replace(' ', 'T');
  return hourly ? iso.slice(0, 13) : iso.slice(0, 10);
}

/**
 * @param {Record<string, any>} env
 * @param {string} query
 */
async function graphql(env, query) {
  const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.CLOUDFLARE_METRICS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok && !body?.data) throw new Error(`GraphQL ${res.status}`);
  return { data: body?.data || {}, errors: Array.isArray(body?.errors) ? body.errors : [] };
}

/**
 * @param {Record<string, any>} env
 * @param {string} sql
 * @returns {Promise<Array<Record<string, any>>>}
 */
async function aeSql(env, sql) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/analytics_engine/sql`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.CLOUDFLARE_METRICS_TOKEN}` },
      body: sql,
    },
  );
  const text = await res.text();
  if (!res.ok) throw new Error(`Analytics Engine ${res.status}: ${text.slice(0, 160)}`);
  const body = JSON.parse(text);
  return Array.isArray(body?.data) ? body.data : [];
}

/**
 * GraphQL errors name the field that failed; map them to panels.
 *
 * @param {Array<{ message?: string, path?: string[] }>} errors
 * @param {string} alias
 */
function errorFor(errors, alias) {
  const hit = errors.find(
    (e) => (e.path || []).includes(alias) || String(e.message || '').includes(alias),
  );
  return hit ? String(hit.message || 'failed') : null;
}

/**
 * @param {Record<string, any>} env
 * @param {{ range: keyof typeof METRIC_RANGES, target: keyof typeof TARGETS }} opts
 */
export async function loadSiteMetrics(env, opts) {
  const notConfigured = metricsConfigError(env);
  if (notConfigured) throw new Error(notConfigured);
  const days = METRIC_RANGES[opts.range] ?? 7;
  const target = TARGETS[opts.target] ?? TARGETS.prod;
  const hourly = days === 1;
  const now = new Date();
  const since = new Date(now.getTime() - days * 864e5);
  const sinceIso = since.toISOString().slice(0, 19) + 'Z';
  const nowIso = now.toISOString().slice(0, 19) + 'Z';
  const sinceDate = since.toISOString().slice(0, 10);
  const today = now.toISOString().slice(0, 10);
  // Zone rows are fetched for twice the range: the older half is the previous period.
  const prevSince = new Date(now.getTime() - 2 * days * 864e5);
  const prevSinceIso = prevSince.toISOString().slice(0, 19) + 'Z';
  const prevSinceDate = prevSince.toISOString().slice(0, 10);
  const aeUnit = hourly ? 'HOUR' : 'DAY';
  const aeSince = `timestamp >= NOW() - INTERVAL '${days}' DAY`;
  const ds = target.dataset;

  /** @type {Record<string, string>} */
  const errors = {};
  const out = {
    generatedAt: now.toISOString(),
    range: opts.range,
    target: opts.target,
    bucket: hourly ? 'hour' : 'day',
    script: target.script,
    zone: siteHosts(env).site,
    budgets: EXTERNAL_BUDGETS,
    site: [],
    worker: [],
    d1: [],
    external: [],
    externalFeatures: [],
    requests: [],
    latency: [],
    routes: [],
    crons: [],
    p99Window: 0,
    routeStatus: [],
    cronTimeline: [],
    previous: {
      requests: 0,
      errors: 0,
      p99: 0,
      visitors: 0,
      pageViews: 0,
      external: 0,
      limited: 0,
    },
    errors,
  };

  const cf = (async () => {
    let zone = null;
    try {
      zone = await zoneId(env);
    } catch (err) {
      errors.site = err instanceof Error ? err.message : String(err);
    }
    const zonePart = zone
      ? hourly
        ? `site: zones(filter: { zoneTag: "${zone}" }) { rows: httpRequests1hGroups(limit: 200, filter: { datetime_geq: "${prevSinceIso}", datetime_lt: "${nowIso}" }, orderBy: [datetime_ASC]) { dimensions { t: datetime } sum { requests pageViews cachedRequests threats } uniq { uniques } } }`
        : `site: zones(filter: { zoneTag: "${zone}" }) { rows: httpRequests1dGroups(limit: 200, filter: { date_geq: "${prevSinceDate}", date_leq: "${today}" }, orderBy: [date_ASC]) { dimensions { t: date } sum { requests pageViews cachedRequests threats } uniq { uniques } } }`
      : '';
    const workerDims = hourly ? 't: datetimeHour' : 't: date';
    const workerOrder = hourly ? 'datetimeHour_ASC' : 'date_ASC';
    const query = `{ viewer {
      ${zonePart}
      acct: accounts(filter: { accountTag: "${env.CLOUDFLARE_ACCOUNT_ID}" }) {
        worker: workersInvocationsAdaptive(limit: 2000, filter: { scriptName: "${target.script}", datetime_geq: "${sinceIso}", datetime_lt: "${nowIso}" }, orderBy: [${workerOrder}]) {
          dimensions { ${workerDims} } sum { requests errors subrequests } quantiles { cpuTimeP50 cpuTimeP99 }
        }
        d1: d1AnalyticsAdaptiveGroups(limit: 2000, filter: { date_geq: "${sinceDate}", date_leq: "${today}" }, orderBy: [date_ASC]) {
          dimensions { t: date databaseId } sum { readQueries writeQueries rowsRead rowsWritten }
        }
      }
    } }`;
    const { data, errors: gqlErrors } = await graphql(env, query);
    const acct = data?.viewer?.acct?.[0] || {};

    if (zone) {
      const siteError = errorFor(gqlErrors, 'site');
      if (siteError) errors.site = siteError;
      for (const row of data?.viewer?.site?.[0]?.rows || []) {
        const t = bucketKey(row.dimensions.t, hourly);
        if (t < bucketKey(hourly ? sinceIso : sinceDate, hourly)) {
          out.previous.visitors += row.uniq.uniques;
          out.previous.pageViews += row.sum.pageViews;
          continue;
        }
        out.site.push({
          t,
          requests: row.sum.requests,
          pageViews: row.sum.pageViews,
          cached: row.sum.cachedRequests,
          threats: row.sum.threats,
          uniques: row.uniq.uniques,
        });
      }
    }

    const workerError = errorFor(gqlErrors, 'worker');
    if (workerError) errors.worker = workerError;
    /** @type {Map<string, any>} */
    const byT = new Map();
    for (const row of acct.worker || []) {
      const t = bucketKey(row.dimensions.t, hourly);
      const cur = byT.get(t) || { t, requests: 0, errors: 0, subrequests: 0, cpuP50: 0, cpuP99: 0 };
      cur.requests += row.sum.requests;
      cur.errors += row.sum.errors;
      cur.subrequests += row.sum.subrequests;
      cur.cpuP50 = Math.max(cur.cpuP50, row.quantiles.cpuTimeP50 / 1000);
      cur.cpuP99 = Math.max(cur.cpuP99, row.quantiles.cpuTimeP99 / 1000);
      byT.set(t, cur);
    }
    out.worker = [...byT.values()];

    const d1Error = errorFor(gqlErrors, 'd1');
    if (d1Error) errors.d1 = d1Error;
    for (const row of acct.d1 || []) {
      const db = target.d1[row.dimensions.databaseId];
      if (!db) continue;
      out.d1.push({
        t: row.dimensions.t,
        db,
        reads: row.sum.readQueries,
        writes: row.sum.writeQueries,
        rowsRead: row.sum.rowsRead,
        rowsWritten: row.sum.rowsWritten,
      });
    }
    if (!acct.worker && !errors.worker && gqlErrors.length)
      errors.worker = String(gqlErrors[0].message);
  })().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    errors.site ??= message;
    errors.worker ??= message;
    errors.d1 ??= message;
  });

  const ae = async (key, sql, map) => {
    try {
      const rows = await aeSql(env, sql);
      out[key] = rows.map(map);
    } catch (err) {
      errors[key] = err instanceof Error ? err.message : String(err);
    }
  };
  const aePrev = `timestamp >= NOW() - INTERVAL '${2 * days}' DAY AND timestamp < NOW() - INTERVAL '${days}' DAY`;
  // Totals for the equal-length window before this one; zone visitors are added by `cf` above.
  const previous = async () => {
    try {
      const [totals, [latency]] = await Promise.all([
        aeSql(
          env,
          `SELECT blob1 AS kind, blob4 AS bucket, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 IN ('request', 'external') AND ${aePrev} GROUP BY kind, bucket`,
        ),
        aeSql(
          env,
          `SELECT quantileExactWeighted(0.99)(double1, _sample_interval) AS p99 FROM ${ds} WHERE blob1 = 'request' AND ${aePrev}`,
        ),
      ]);
      const p = out.previous;
      for (const r of totals) {
        const n = Number(r.n) || 0;
        if (r.kind === 'request') {
          p.requests += n;
          if (r.bucket === '5xx') p.errors += n;
        } else {
          p.external += n;
          if (r.bucket === '429') p.limited += n;
        }
      }
      p.p99 = Math.round(Number(latency?.p99)) || 0;
    } catch (err) {
      errors.previous = err instanceof Error ? err.message : String(err);
    }
  };
  const tCol = `toStartOfInterval(timestamp, INTERVAL '1' ${aeUnit}) AS t`;

  await Promise.all([
    cf,
    ae(
      'external',
      `SELECT ${tCol}, blob2 AS service, blob4 AS bucket, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'external' AND ${aeSince} GROUP BY t, service, bucket ORDER BY t`,
      (r) => ({ t: bucketKey(r.t, hourly), service: r.service, bucket: r.bucket, n: Number(r.n) }),
    ),
    ae(
      'externalFeatures',
      `SELECT blob2 AS service, blob3 AS feature, SUM(_sample_interval) AS n, SUM(_sample_interval * double1) / SUM(_sample_interval) AS avg_ms, SUM(IF(blob4 = '429', _sample_interval, 0)) AS limited FROM ${ds} WHERE blob1 = 'external' AND ${aeSince} GROUP BY service, feature ORDER BY n DESC LIMIT 30`,
      (r) => ({
        service: r.service,
        feature: r.feature,
        n: Number(r.n),
        avgMs: Math.round(Number(r.avg_ms)),
        limited: Number(r.limited) || 0,
      }),
    ),
    ae(
      'requests',
      `SELECT ${tCol}, blob4 AS bucket, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'request' AND ${aeSince} GROUP BY t, bucket ORDER BY t`,
      (r) => ({ t: bucketKey(r.t, hourly), bucket: r.bucket, n: Number(r.n) }),
    ),
    ae(
      'latency',
      `SELECT ${tCol}, quantileExactWeighted(0.5)(double1, _sample_interval) AS p50, quantileExactWeighted(0.99)(double1, _sample_interval) AS p99 FROM ${ds} WHERE blob1 = 'request' AND ${aeSince} GROUP BY t ORDER BY t`,
      (r) => ({
        t: bucketKey(r.t, hourly),
        p50: Math.round(Number(r.p50)),
        p99: Math.round(Number(r.p99)),
      }),
    ),
    ae(
      'routes',
      `SELECT blob2 AS route, SUM(_sample_interval) AS n, SUM(_sample_interval * double1) / SUM(_sample_interval) AS avg_ms FROM ${ds} WHERE blob1 = 'request' AND ${aeSince} GROUP BY route ORDER BY n DESC LIMIT 15`,
      (r) => ({ route: r.route, n: Number(r.n), avgMs: Math.round(Number(r.avg_ms)) }),
    ),
    ae(
      'crons',
      `SELECT blob2 AS job, blob3 AS outcome, SUM(_sample_interval) AS n, SUM(_sample_interval * double1) / SUM(_sample_interval) AS avg_ms FROM ${ds} WHERE blob1 = 'cron' AND ${aeSince} GROUP BY job, outcome ORDER BY job`,
      (r) => ({
        job: r.job,
        outcome: r.outcome,
        n: Number(r.n),
        avgMs: Math.round(Number(r.avg_ms)),
      }),
    ),
    ae(
      'routeStatus',
      `SELECT ${tCol}, blob2 AS route, blob4 AS bucket, SUM(_sample_interval) AS n, SUM(_sample_interval * double1) / SUM(_sample_interval) AS avg_ms FROM ${ds} WHERE blob1 = 'request' AND ${aeSince} GROUP BY t, route, bucket ORDER BY t DESC LIMIT 5000`,
      (r) => ({
        t: bucketKey(r.t, hourly),
        route: r.route,
        bucket: r.bucket,
        n: Number(r.n),
        avgMs: Math.round(Number(r.avg_ms)),
      }),
    ),
    ae(
      'cronTimeline',
      `SELECT ${tCol}, blob2 AS job, blob3 AS outcome, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'cron' AND ${aeSince} GROUP BY t, job, outcome ORDER BY t`,
      (r) => ({ t: bucketKey(r.t, hourly), job: r.job, outcome: r.outcome, n: Number(r.n) }),
    ),
    ae(
      'p99Window',
      `SELECT quantileExactWeighted(0.99)(double1, _sample_interval) AS p99 FROM ${ds} WHERE blob1 = 'request' AND ${aeSince}`,
      (r) => Math.round(Number(r.p99)) || 0,
    ),
    previous(),
  ]);
  // `ae` stores rows; the window p99 is the single value.
  if (Array.isArray(out.p99Window)) out.p99Window = out.p99Window[0] ?? 0;

  return out;
}

/** AE timestamps come back as `YYYY-MM-DD HH:MM:SS` UTC. */
const isoUtc = (value) => `${String(value).replace(' ', 'T').replace(/Z$/, '').slice(0, 19)}Z`;

/**
 * Last 24 hours of outbound calls, cron ticks and `/plugins/*` requests, for the health board, plus
 * hourly history, each job's last `ran` tick (7 days) and recent calendar sheet writes. One Analytics
 * Engine SQL call each to Cloudflare's API; the added fields are null when their own call fails.
 *
 * @param {Record<string, any>} env
 * @param {keyof typeof TARGETS} target
 * @returns {Promise<{
 *   outbound: Array<{ service: string, bucket: string, n: number }>,
 *   crons: Array<{ job: string, outcome: string, n: number }>,
 *   plugins: Array<{ bucket: string, n: number }>,
 *   hourly: {
 *     outbound: Array<{ t: string, service: string, bucket: string, n: number }> | null,
 *     requests: Array<{ t: string, bucket: string, n: number }> | null,
 *     crons: Array<{ t: string, job: string, outcome: string, n: number }> | null,
 *     latency: Array<{ t: string, p50: number }> | null },
 *   lastRan: Array<{ job: string, at: string }> | null,
 *   sheetWrites: Array<{ sheet: string, ok: boolean, rows: number, at: string }> | null }>}
 */
export async function activityLast24h(env, target) {
  const ds = TARGETS[target].dataset;
  const day = "timestamp >= NOW() - INTERVAL '1' DAY";
  const t = "toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS t";
  const hour = (r) => bucketKey(r.t, true);
  const optional = (sql, map) =>
    aeSql(env, sql)
      .then((rows) => rows.map(map))
      .catch(() => null);
  const n = (r) => Number(r.n) || 0;

  const [rows, outbound, requests, crons, latency, lastRan, sheetWrites] = await Promise.all([
    aeSql(
      env,
      `SELECT blob1 AS kind, blob2 AS name, blob3 AS outcome, blob4 AS bucket, SUM(_sample_interval) AS n FROM ${ds} WHERE (blob1 IN ('external', 'cron') OR (blob1 = 'request' AND blob2 LIKE '/plugins%')) AND ${day} GROUP BY kind, name, outcome, bucket`,
    ),
    optional(
      `SELECT ${t}, blob2 AS service, blob4 AS bucket, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'external' AND ${day} GROUP BY t, service, bucket ORDER BY t`,
      (r) => ({ t: hour(r), service: String(r.service), bucket: String(r.bucket), n: n(r) }),
    ),
    optional(
      `SELECT ${t}, blob4 AS bucket, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'request' AND ${day} GROUP BY t, bucket ORDER BY t`,
      (r) => ({ t: hour(r), bucket: String(r.bucket), n: n(r) }),
    ),
    optional(
      `SELECT ${t}, blob2 AS job, blob3 AS outcome, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'cron' AND ${day} GROUP BY t, job, outcome ORDER BY t`,
      (r) => ({ t: hour(r), job: String(r.job), outcome: String(r.outcome), n: n(r) }),
    ),
    optional(
      `SELECT ${t}, quantileExactWeighted(0.5)(double1, _sample_interval) AS p50 FROM ${ds} WHERE blob1 = 'request' AND ${day} GROUP BY t ORDER BY t`,
      (r) => ({ t: hour(r), p50: Math.round(Number(r.p50)) || 0 }),
    ),
    optional(
      `SELECT blob2 AS job, MAX(timestamp) AS at FROM ${ds} WHERE blob1 = 'cron' AND blob3 = 'ran' AND timestamp >= NOW() - INTERVAL '7' DAY GROUP BY job`,
      (r) => ({ job: String(r.job), at: isoUtc(r.at) }),
    ),
    optional(
      `SELECT blob2 AS sheet, blob3 AS outcome, double2 AS rows, timestamp AS at FROM ${ds} WHERE blob1 = 'sheet_write' AND ${day} ORDER BY at DESC LIMIT 20`,
      (r) => ({
        sheet: String(r.sheet),
        ok: r.outcome === 'ok',
        rows: Number(r.rows) || 0,
        at: isoUtc(r.at),
      }),
    ),
  ]);
  return {
    outbound: rows
      .filter((r) => r.kind === 'external')
      .map((r) => ({ service: String(r.name), bucket: String(r.bucket), n: n(r) })),
    crons: rows
      .filter((r) => r.kind === 'cron')
      .map((r) => ({ job: String(r.name), outcome: String(r.outcome), n: n(r) })),
    plugins: rows
      .filter((r) => r.kind === 'request')
      .map((r) => ({ bucket: String(r.bucket), n: n(r) })),
    hourly: { outbound, requests, crons, latency },
    lastRan,
    sheetWrites,
  };
}
