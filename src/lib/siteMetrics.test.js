/**
 * Unit tests for activityLast24h: the health board's Analytics Engine reads, each failing on its own.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activityLast24h, loadSiteMetrics } from './siteMetrics.js';

const env = { CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_METRICS_TOKEN: 'tok' };

/** Answers each SQL body by a marker in its text; a null answer is a 500. */
function stubAe(answers) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      const sql = String(init.body);
      const hit = answers.find(([marker]) => sql.includes(marker));
      if (!hit || hit[1] === null) return new Response('boom', { status: 500 });
      return new Response(JSON.stringify({ data: hit[1] }), { status: 200 });
    }),
  );
}

const base = [
  ['blob1 IN', [{ kind: 'external', name: 'WOM', outcome: '', bucket: '2xx', n: '4' }]],
  ["blob1 = 'external' AND", [{ t: '2026-12-08 10:00:00', service: 'WOM', bucket: '2xx', n: '4' }]],
  [
    "blob1 = 'request' AND timestamp >= NOW() - INTERVAL '1' DAY GROUP BY t, bucket",
    [{ t: '2026-12-08 10:00:00', bucket: '2xx', n: '9' }],
  ],
  [
    "blob1 = 'cron' AND timestamp >= NOW() - INTERVAL '1' DAY GROUP BY t",
    [{ t: '2026-12-08 10:00:00', job: 'forge_heat', outcome: 'ran', n: '2' }],
  ],
  ['quantileExactWeighted', [{ t: '2026-12-08 10:00:00', p50: '12.4' }]],
  ["blob3 = 'ran'", [{ job: 'forge_heat', at: '2026-12-08 09:59:00' }]],
  [
    "blob1 = 'sheet_write'",
    [
      { sheet: 'Active', outcome: 'ok', rows: '15', at: '2026-12-08 09:58:00' },
      { sheet: 'Active', outcome: 'error', rows: '3', at: '2026-12-08 08:00:00' },
    ],
  ],
];

afterEach(() => vi.unstubAllGlobals());

describe('activityLast24h', () => {
  it('maps hourly history, last cron run and sheet writes', async () => {
    stubAe(base);
    const r = await activityLast24h(env, 'staging');
    expect(r.outbound).toEqual([{ service: 'WOM', bucket: '2xx', n: 4 }]);
    expect(r.hourly.outbound).toEqual([
      { t: '2026-12-08T10', service: 'WOM', bucket: '2xx', n: 4 },
    ]);
    expect(r.hourly.requests).toEqual([{ t: '2026-12-08T10', bucket: '2xx', n: 9 }]);
    expect(r.hourly.crons).toEqual([
      { t: '2026-12-08T10', job: 'forge_heat', outcome: 'ran', n: 2 },
    ]);
    expect(r.hourly.latency).toEqual([{ t: '2026-12-08T10', p50: 12 }]);
    expect(r.lastRan).toEqual([{ job: 'forge_heat', at: '2026-12-08T09:59:00Z' }]);
    expect(r.sheetWrites).toEqual([
      { sheet: 'Active', ok: true, rows: 15, at: '2026-12-08T09:58:00Z' },
      { sheet: 'Active', ok: false, rows: 3, at: '2026-12-08T08:00:00Z' },
    ]);
  });

  it('nulls only the field whose query failed', async () => {
    stubAe(base.map((a) => (a[0] === "blob1 = 'sheet_write'" ? [a[0], null] : a)));
    const r = await activityLast24h(env, 'staging');
    expect(r.sheetWrites).toBeNull();
    expect(r.outbound).toHaveLength(1);
    expect(r.lastRan).toHaveLength(1);
  });
});

describe('loadSiteMetrics drill-down', () => {
  const menv = { ...env, IRONFORGED_ZONE_ID: 'zone' };
  const day = (offset) => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);
  const zoneRow = (offset, uniques, pageViews) => ({
    dimensions: { t: day(offset) },
    sum: { requests: 1, pageViews, cachedRequests: 0, threats: 0 },
    uniq: { uniques },
  });

  /** AE answers by SQL text, GraphQL by URL; a null AE answer is a 500. */
  function stub(answers) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        if (String(url).endsWith('/graphql'))
          return new Response(
            JSON.stringify({
              data: {
                viewer: { site: [{ rows: [zoneRow(-10, 5, 7), zoneRow(-2, 3, 4)] }], acct: [{}] },
              },
            }),
          );
        const sql = String(init.body);
        const hit = answers.find(([marker]) => sql.includes(marker));
        if (!hit) return new Response(JSON.stringify({ data: [] }), { status: 200 });
        if (hit[1] === null) return new Response('boom', { status: 500 });
        return new Response(JSON.stringify({ data: hit[1] }), { status: 200 });
      }),
    );
  }
  const answers = [
    [
      'GROUP BY t, route, bucket',
      [{ t: '2026-12-08 00:00:00', route: '/a', bucket: '5xx', n: '2', avg_ms: '10.4' }],
    ],
    [
      "blob1 = 'cron' AND timestamp >= NOW() - INTERVAL '7' DAY GROUP BY t",
      [{ t: '2026-12-08 00:00:00', job: 'j', outcome: 'ran', n: '3' }],
    ],
    ['AS limited', [{ service: 'WOM', feature: 'f', n: '10', avg_ms: '5', limited: '2' }]],
    [
      'GROUP BY kind, bucket',
      [
        { kind: 'request', bucket: '2xx', n: '90' },
        { kind: 'request', bucket: '5xx', n: '10' },
        { kind: 'external', bucket: '429', n: '4' },
        { kind: 'external', bucket: '2xx', n: '6' },
      ],
    ],
    ['AS p99', [{ p99: '321.6' }]],
  ];

  it('maps routeStatus, cronTimeline, limited and previous totals; splits zone rows at since', async () => {
    stub(answers);
    const r = await loadSiteMetrics(menv, { range: '7d', target: 'staging' });
    expect(r.routeStatus).toEqual([
      { t: '2026-12-08', route: '/a', bucket: '5xx', n: 2, avgMs: 10 },
    ]);
    expect(r.cronTimeline).toEqual([{ t: '2026-12-08', job: 'j', outcome: 'ran', n: 3 }]);
    expect(r.externalFeatures[0].limited).toBe(2);
    expect(r.previous).toEqual({
      requests: 100,
      errors: 10,
      p99: 322,
      visitors: 5,
      pageViews: 7,
      external: 10,
      limited: 4,
    });
    expect(r.site).toHaveLength(1);
    expect(r.site[0].uniques).toBe(3);
  });

  it('a failing routeStatus query leaves routes filled', async () => {
    stub(
      [...answers, ['GROUP BY route ORDER', [{ route: '/a', n: '1', avg_ms: '1' }]]].map((a) =>
        a[0] === 'GROUP BY t, route, bucket' ? [a[0], null] : a,
      ),
    );
    const r = await loadSiteMetrics(menv, { range: '7d', target: 'staging' });
    expect(r.errors.routeStatus).toMatch(/500/);
    expect(r.routes).toHaveLength(1);
  });

  it('p99Window is the current window p99, 0 when its query fails', async () => {
    stub([['AS p99 FROM', [{ p99: '210.4' }]]]);
    expect((await loadSiteMetrics(menv, { range: '7d', target: 'staging' })).p99Window).toBe(210);
    stub([['AS p99 FROM', null]]);
    const r = await loadSiteMetrics(menv, { range: '7d', target: 'staging' });
    expect(r.p99Window).toBe(0);
    expect(r.errors.p99Window).toMatch(/500/);
  });
});
