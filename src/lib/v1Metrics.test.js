/** Shaping of the staff metrics and health payloads into the bot API's allow-listed summaries. */
import { describe, expect, it } from 'vitest';
import { shapeStatus, shapeSummary } from './v1Metrics.js';

const metrics = {
  site: [
    { t: 'a', uniques: 10, pageViews: 30, requests: 99 },
    { t: 'b', uniques: 5, pageViews: 20, requests: 99 },
  ],
  requests: [
    { t: 'a', bucket: '2xx', n: 90 },
    { t: 'a', bucket: '5xx', n: 10 },
    { t: 'b', bucket: '2xx', n: 100 },
  ],
  routeStatus: [
    { t: 'a', route: '/plugins/seasonal', bucket: '2xx', n: 7 },
    { t: 'b', route: '/plugins/events', bucket: '5xx', n: 3 },
    { t: 'b', route: '/clan/profile', bucket: '2xx', n: 50 },
  ],
  generatedAt: '2026-12-08T10:00:00.000Z',
  external: [{ service: 'WOM', n: 1 }],
};

describe('shapeSummary', () => {
  it('maps the metrics payload and counts', () => {
    expect(shapeSummary('7d', metrics, { seasonalDrops: 4, eventsThisRange: 2 })).toEqual({
      range: '7d',
      visitors: 15,
      pageViews: 50,
      apiRequests: 200,
      apiErrorRate: 0.05,
      pluginRequests: 10,
      seasonalDrops: 4,
      eventsThisRange: 2,
    });
  });

  it('is zero-safe on an empty payload', () => {
    const s = shapeSummary('24h', {}, { seasonalDrops: 0, eventsThisRange: 0 });
    expect(s).toMatchObject({ visitors: 0, apiRequests: 0, apiErrorRate: 0, pluginRequests: 0 });
  });
});

describe('shapeStatus', () => {
  it('keeps label, status and version only, with no hosts', () => {
    const out = shapeStatus({
      checkedAt: '2026-12-08T10:00:00.000Z',
      drift: { prod: '1.0.0' },
      rows: [
        {
          id: 'site-staging',
          group: 'site',
          env: 'staging',
          label: 'ironforged.dev',
          status: 'ok',
          version: '2.4.2',
          detail: 'https://x.ironforged.dev',
          latencyMs: 9,
        },
        {
          id: 'api-prod',
          group: 'api',
          env: 'prod',
          label: 'Iron Forged API',
          status: 'down',
          detail: 'api.ironforged.gg 500',
        },
      ],
    });
    expect(out).toEqual({
      checkedAt: '2026-12-08T10:00:00.000Z',
      rows: [
        { label: 'Site (staging)', status: 'ok', version: '2.4.2' },
        { label: 'Iron Forged API', status: 'down', version: null },
      ],
    });
    expect(JSON.stringify(out)).not.toMatch(/\.(dev|gg|cc)\b|https?:/);
  });
});
