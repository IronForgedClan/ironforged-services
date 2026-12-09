/**
 * Unit tests for lib/metrics.js: route grouping, service names, status buckets and the outbound
 * call and cron counters.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  initMetrics,
  recordCron,
  recordRequest,
  recordSheetWrite,
  resetMetricsForTests,
  routeGroup,
  serviceForHost,
  statusBucket,
} from './metrics.js';

afterEach(() => {
  resetMetricsForTests();
  vi.unstubAllGlobals();
});

describe('metrics helpers', () => {
  it('groups routes by their first two segments and collapses ids', () => {
    expect(routeGroup('/clan/profile/Some Name')).toBe('/clan/profile');
    expect(routeGroup('/plugins/seasonal/drops')).toBe('/plugins/seasonal');
    expect(routeGroup('/competitions/158787')).toBe('/competitions/:id');
    expect(routeGroup('/')).toBe('/');
  });

  it('names services by host', () => {
    expect(serviceForHost('api.wiseoldman.net')).toBe('WOM');
    expect(serviceForHost('runite.ironforged.cc')).toBe('Iron Forged');
    expect(serviceForHost('docs.google.com')).toBe('Google');
    expect(serviceForHost('example.org')).toBe('example.org');
    expect(serviceForHost('x.firebaseio.com')).toBe('x.firebaseio.com');
    expect(serviceForHost('api.github.com')).toBe('api.github.com');
  });

  it('buckets statuses with 429 on its own', () => {
    expect(statusBucket(200)).toBe('2xx');
    expect(statusBucket(429)).toBe('429');
    expect(statusBucket(503)).toBe('5xx');
    expect(statusBucket(0)).toBe('error');
  });
});

describe('initMetrics', () => {
  it('counts outbound calls by service and feature, and cron outcomes', async () => {
    const points = [];
    const sink = { writeDataPoint: (p) => points.push(p) };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 429 })),
    );
    initMetrics({ METRICS: sink });
    await fetch('https://api.wiseoldman.net/v2/players/a', {
      headers: { 'User-Agent': 'IronForged-Profile/1.0' },
    });
    await fetch('https://runite.ironforged.cc/score/a');
    recordCron('forge_heat', { skipped: 'fresh' }, 3);

    expect(points.map((p) => p.blobs.slice(0, 4))).toEqual([
      ['external', 'WOM', 'Profile', '429'],
      ['external', 'Iron Forged', 'score', '429'],
      ['cron', 'forge_heat', 'skipped', ''],
    ]);
  });
});

describe('recordSheetWrite', () => {
  it('writes one sheet_write point with the tab name, outcome, duration and row count', () => {
    const points = [];
    initMetrics({ METRICS: { writeDataPoint: (p) => points.push(p) } });
    recordSheetWrite('Active', 15, true, 820);
    recordSheetWrite('Active', 3, false, 40);
    expect(points[0]).toEqual({
      indexes: ['sheet_write'],
      blobs: ['sheet_write', 'Active', 'ok', '', ''],
      doubles: [820, 15],
    });
    expect(points[1].blobs[2]).toBe('error');
  });
});

describe('recordRequest', () => {
  it('writes the /v1 client as blob6', () => {
    const writeDataPoint = vi.fn();
    initMetrics({ METRICS: { writeDataPoint } });
    recordRequest(new URL('https://api.example.com/v1/events'), 'GET', 200, 5, 'sesh-bot');
    expect(writeDataPoint.mock.calls[0][0].blobs[5]).toBe('sesh-bot');
    recordRequest(new URL('https://api.example.com/health'), 'GET', 200, 5);
    expect(writeDataPoint.mock.calls[1][0].blobs[5]).toBe('');
  });
});
