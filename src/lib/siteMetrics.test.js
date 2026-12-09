/**
 * Unit tests for activityLast24h: the health board's Analytics Engine reads, each failing on its own.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activityLast24h } from './siteMetrics.js';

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
  [
    "blob1 = 'external' AND",
    [{ t: '2026-12-08 10:00:00', service: 'WOM', bucket: '2xx', n: '4' }],
  ],
  ["blob1 = 'request' AND timestamp >= NOW() - INTERVAL '1' DAY GROUP BY t, bucket", [
    { t: '2026-12-08 10:00:00', bucket: '2xx', n: '9' },
  ]],
  ["blob1 = 'cron' AND timestamp >= NOW() - INTERVAL '1' DAY GROUP BY t", [
    { t: '2026-12-08 10:00:00', job: 'forge_heat', outcome: 'ran', n: '2' },
  ]],
  ['quantileExactWeighted', [{ t: '2026-12-08 10:00:00', p50: '12.4' }]],
  ["blob3 = 'ran'", [{ job: 'forge_heat', at: '2026-12-08 09:59:00' }]],
  ["blob1 = 'sheet_write'", [
    { sheet: 'Active', outcome: 'ok', rows: '15', at: '2026-12-08 09:58:00' },
    { sheet: 'Active', outcome: 'error', rows: '3', at: '2026-12-08 08:00:00' },
  ]],
];

afterEach(() => vi.unstubAllGlobals());

describe('activityLast24h', () => {
  it('maps hourly history, last cron run and sheet writes', async () => {
    stubAe(base);
    const r = await activityLast24h(env, 'staging');
    expect(r.outbound).toEqual([{ service: 'WOM', bucket: '2xx', n: 4 }]);
    expect(r.hourly.outbound).toEqual([{ t: '2026-12-08T10', service: 'WOM', bucket: '2xx', n: 4 }]);
    expect(r.hourly.requests).toEqual([{ t: '2026-12-08T10', bucket: '2xx', n: 9 }]);
    expect(r.hourly.crons).toEqual([{ t: '2026-12-08T10', job: 'forge_heat', outcome: 'ran', n: 2 }]);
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
