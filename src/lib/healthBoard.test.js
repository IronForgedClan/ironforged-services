/**
 * Unit tests for lib/healthBoard.js: the staff Health board rows for the APIs, sites, calendar,
 * bot, crons and outbound calls.
 */
import { describe, expect, it } from 'vitest';
import { buildHealthBoard, cronRows, outboundRows } from './healthBoard.js';

const ok = (body) => new Response(JSON.stringify(body), { status: 200 });

/** fetch stub keyed by URL prefix; unknown URLs reject like a network failure. */
function stubFetch(map) {
  return async (url) => {
    const hit = Object.keys(map).find((k) => String(url).startsWith(k));
    if (!hit) throw new Error('network');
    const v = map[hit];
    return typeof v === 'function' ? v() : v;
  };
}

const selfHealth = {
  status: 'healthy',
  version: '2.48.0',
  checks: { auth_db: 'healthy', event_db: 'healthy' },
  upstreams: {
    ironforged_bot: { status: 'down', version: null, error: 'http 502' },
    ironforged_mirror: { status: 'degraded', score_count: 686, newest_age_ms: 3 * 86400e3 },
  },
};

const env = {
  ENVIRONMENT: 'staging',
  SITE_DOMAIN: 'ironforged.dev',
  OTHER_SITE_DOMAIN: 'ironforged.gg',
  SESH_WORKER_URL: 'https://sesh.example',
};

describe('buildHealthBoard', () => {
  it('reports both APIs, both sites, the calendar and the bot', async () => {
    const fetchImpl = stubFetch({
      'https://api.ironforged.gg/health': ok({
        status: 'healthy',
        version: '2.19.1',
        checks: { auth_db: 'healthy' },
      }),
      'https://ironforged.gg/version.json': ok({ version: '1.58.0' }),
      'https://ironforged.dev/version.json': ok({ version: '1.63.0' }),
      'https://sesh.example/health': ok({ status: 'healthy', version: '1.0.9' }),
    });
    const board = await buildHealthBoard(env, { selfHealth, fetchImpl, outbound: [] });
    const byId = Object.fromEntries(board.rows.map((r) => [r.id, r]));

    expect(byId['api-staging']).toMatchObject({ status: 'ok', version: '2.48.0' });
    expect(byId['api-prod']).toMatchObject({ status: 'ok', version: '2.19.1' });
    expect(byId['site-prod']).toMatchObject({ status: 'ok', version: '1.58.0' });
    expect(byId['site-staging']).toMatchObject({ status: 'ok', version: '1.63.0' });
    expect(byId.calendar).toMatchObject({ status: 'ok', version: '1.0.9' });
    expect(byId.bot).toMatchObject({ status: 'down', detail: 'http 502' });
    // Staging runs no sync cron, so its mirror is stale by design: idle, not a problem.
    expect(byId.mirror).toMatchObject({ status: 'idle' });
    expect(byId.mirror.detail).toMatch(/no sync on staging/);
    expect(byId.mirror.detail).toMatch(/3 days/);
  });

  it('marks an unreachable service down without failing the rest', async () => {
    const fetchImpl = stubFetch({
      'https://ironforged.gg/version.json': ok({ version: '1.58.0' }),
    });
    const board = await buildHealthBoard(env, { selfHealth, fetchImpl, outbound: [] });
    const byId = Object.fromEntries(board.rows.map((r) => [r.id, r]));
    expect(byId['api-prod'].status).toBe('down');
    expect(byId.calendar.status).toBe('down');
    expect(byId['site-prod'].status).toBe('ok');
  });

  it('labels each site with its own domain, never a dev.* host', async () => {
    const board = await buildHealthBoard(env, {
      selfHealth,
      fetchImpl: stubFetch({}),
      outbound: [],
    });
    const byId = Object.fromEntries(board.rows.map((r) => [r.id, r]));
    expect(byId['site-prod'].label).toBe('ironforged.gg');
    expect(byId['site-staging'].label).toBe('ironforged.dev');
  });

  it('counts a Cloudflare Access login redirect as up', async () => {
    const gated = () =>
      new Response(null, {
        status: 302,
        headers: {
          location: 'https://ironforged-clan.cloudflareaccess.com/cdn-cgi/access/login/x',
        },
      });
    const board = await buildHealthBoard(
      {
        ...env,
        ENVIRONMENT: 'production',
        SITE_DOMAIN: 'ironforged.gg',
        OTHER_SITE_DOMAIN: 'ironforged.dev',
      },
      {
        selfHealth,
        fetchImpl: stubFetch({
          'https://api.ironforged.dev/health': gated,
          'https://ironforged.dev/version.json': gated,
        }),
        outbound: [],
      },
    );
    const byId = Object.fromEntries(board.rows.map((r) => [r.id, r]));
    expect(byId['api-staging']).toMatchObject({ status: 'ok', detail: 'behind Cloudflare Access' });
    expect(byId['site-staging']).toMatchObject({
      status: 'ok',
      detail: 'behind Cloudflare Access',
    });
  });

  it('says so when the other environment has no domain configured', async () => {
    const { OTHER_SITE_DOMAIN: _unused, ...noOther } = env;
    const board = await buildHealthBoard(noOther, {
      selfHealth,
      fetchImpl: stubFetch({}),
      outbound: [],
    });
    const byId = Object.fromEntries(board.rows.map((r) => [r.id, r]));
    expect(byId['api-prod']).toMatchObject({ status: 'down', detail: 'not configured' });
    expect(byId['site-prod']).toMatchObject({ status: 'down', detail: 'not configured' });
  });

  it('flags an API whose database check fails as degraded', async () => {
    const board = await buildHealthBoard(env, {
      selfHealth: {
        ...selfHealth,
        status: 'degraded',
        checks: { auth_db: 'unhealthy', event_db: 'healthy' },
      },
      fetchImpl: stubFetch({}),
      outbound: [],
    });
    const self = board.rows.find((r) => r.id === 'api-staging');
    expect(self.status).toBe('degraded');
    expect(self.detail).toMatch(/auth_db/);
  });
});

describe('outboundRows', () => {
  it('turns 24h call buckets into one row per service', () => {
    const rows = outboundRows([
      { service: 'WOM', bucket: '2xx', n: 14 },
      { service: 'WOM', bucket: '5xx', n: 1 },
      { service: 'RuneProfile', bucket: '429', n: 3 },
      { service: 'RuneProfile', bucket: '2xx', n: 40 },
      { service: 'Iron Forged', bucket: 'error', n: 9 },
    ]);
    const by = Object.fromEntries(rows.map((r) => [r.label, r]));
    expect(by['Wise Old Man']).toMatchObject({ status: 'ok', detail: '15 calls · 1 failed' });
    expect(by.RuneProfile).toMatchObject({
      status: 'degraded',
      detail: '43 calls · 3 rate-limited',
    });
    expect(by['Iron Forged']).toMatchObject({ status: 'down', detail: '9 calls · 9 failed' });
    expect(by['OSRS Wiki']).toMatchObject({ status: 'idle', detail: 'no calls in 24h' });
  });
});

describe('score mirror on prod', () => {
  it('keeps the real status where the sync runs', async () => {
    const board = await buildHealthBoard(
      { ...env, ENVIRONMENT: 'production' },
      { selfHealth, fetchImpl: stubFetch({}), outbound: [] },
    );
    expect(board.rows.find((r) => r.id === 'mirror')).toMatchObject({ status: 'degraded' });
  });
});

describe('board contents', () => {
  it('lists only Iron Forged things: API, site, sesh worker, the crons, plugin endpoints', async () => {
    const board = await buildHealthBoard(env, {
      selfHealth,
      fetchImpl: stubFetch({}),
      outbound: [],
      crons: [{ job: 'forge_heat', outcome: 'ran', n: 1 }],
      plugins: [{ bucket: '2xx', n: 10 }],
    });
    const ids = board.rows.map((r) => r.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'api-prod',
        'api-staging',
        'site-prod',
        'site-staging',
        'calendar',
        'cron-sheet_mirror',
        'cron-ironforged_mirror',
        'cron-attendance_name_sync',
        'cron-forge_heat',
        'plugins',
      ]),
    );
    expect(board.rows.map((r) => `${r.id} ${r.label}`).join(' ')).not.toMatch(
      /firebase|github|rfl|bronzeman|yumekui|emuy/i,
    );
  });

  it('turns 24h cron ticks and plugin requests into rows', () => {
    const rows = cronRows([
      { job: 'forge_heat', outcome: 'ran', n: 2 },
      { job: 'sheet_mirror', outcome: 'error', n: 3 },
      { job: 'attendance_name_sync', outcome: 'ran', n: 5 },
      { job: 'attendance_name_sync', outcome: 'error', n: 1 },
    ]);
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by['cron-forge_heat'].status).toBe('ok');
    expect(by['cron-sheet_mirror'].status).toBe('down');
    expect(by['cron-sheet_mirror'].detail).toContain('·');
    expect(by['cron-attendance_name_sync'].status).toBe('degraded');
    expect(by['cron-ironforged_mirror']).toMatchObject({
      status: 'idle',
      detail: 'no ticks in 24h',
    });
  });
});
