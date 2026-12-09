/**
 * Unit tests for lib/healthBoard.js: the staff Health board rows for the APIs, sites, calendar,
 * bot, crons and outbound calls.
 */
import { describe, expect, it } from 'vitest';
import { buildHealthBoard, cronRows, outboundRows, CRON_CADENCE_MS } from './healthBoard.js';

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

describe('history strips, overdue crons, calendar sheet, drift', () => {
  const now = Date.parse('2026-12-08T12:30:00Z');
  const min = (n) => new Date(now - n * 60e3).toISOString();
  const board = (opts, e = env) =>
    buildHealthBoard(e, { selfHealth, fetchImpl: stubFetch({}), outbound: [], now, ...opts });
  const byId = (b) => Object.fromEntries(b.rows.map((r) => [r.id, r]));
  const prod = { ...env, ENVIRONMENT: 'production', CRONS_ENABLED: 'true' };

  it('gives outside rows 24 hourly cells with gaps kept in place', async () => {
    const b = await board({
      hourly: {
        outbound: [
          { t: '2026-12-08T12', service: 'WOM', bucket: '2xx', n: 3 },
          { t: '2026-12-08T10', service: 'WOM', bucket: '2xx', n: 3 },
          { t: '2026-12-08T10', service: 'WOM', bucket: '429', n: 1 },
          { t: '2026-12-08T09', service: 'WOM', bucket: '5xx', n: 2 },
          { t: '2026-12-08T09', service: 'WOM', bucket: 'error', n: 1 },
        ],
      },
    });
    const h = byId(b)['outside-WOM'].history;
    expect(h).toHaveLength(24);
    expect(h[23]).toEqual({ t: '2026-12-08T12', status: 'ok' });
    expect(h[22].status).toBe('idle');
    expect(h[21].status).toBe('degraded');
    expect(h[20].status).toBe('down');
    expect(h[0].t).toBe('2026-12-07T13');
    expect(byId(b)['outside-Discord'].history.every((c) => c.status === 'idle')).toBe(true);
  });

  it('leaves history off when the hourly query failed', async () => {
    const b = await board({ hourly: { outbound: null, crons: null, latency: null } });
    expect(byId(b)['outside-WOM'].history).toBeUndefined();
    expect(byId(b)['api-staging'].spark).toBeUndefined();
  });

  it('sparks the self API row from hourly p50 latency', async () => {
    const b = await board({ hourly: { latency: [{ t: '2026-12-08T12', p50: 42 }] } });
    const spark = byId(b)['api-staging'].spark;
    expect(spark).toHaveLength(24);
    expect(spark[23]).toBe(42);
    expect(spark[0]).toBeNull();
  });

  it('marks crons overdue against their cadence', async () => {
    const run = (job, mins) => ({ job, at: min(mins) });
    const b = await board(
      {
        crons: [{ job: 'attendance_name_sync', outcome: 'ran', n: 1 }],
        lastRan: [
          run('attendance_name_sync', 30),
          run('forge_heat', 7 * 60),
          run('sheet_mirror', 49 * 60),
        ],
      },
      prod,
    );
    const r = byId(b);
    expect(r['cron-attendance_name_sync']).toMatchObject({
      status: 'ok',
      lastRunAt: min(30),
      nextDueAt: new Date(now - 30 * 60e3 + CRON_CADENCE_MS.attendance_name_sync).toISOString(),
    });
    expect(r['cron-forge_heat'].status).toBe('degraded');
    expect(r['cron-sheet_mirror'].status).toBe('down');
    // The 24 h job: 25 h is late, 49 h is more than twice late.
    for (const [hours, status] of [
      [25, 'degraded'],
      [49, 'down'],
    ]) {
      const late = await board(
        { crons: [], lastRan: [run('attendance_name_sync', hours * 60)] },
        prod,
      );
      expect(byId(late)['cron-attendance_name_sync'].status).toBe(status);
    }
  });

  it('keeps a cron idle when it never ticked (staging)', async () => {
    const b = await board({ crons: [], lastRan: [] });
    expect(byId(b)['cron-forge_heat'].status).toBe('idle');
  });

  it('calls a prod cron down when it has not run in 7 days, but only if lastRan is known', async () => {
    const dead = await board({ crons: [], lastRan: [] }, prod);
    expect(byId(dead)['cron-forge_heat'].status).toBe('down');
    const unknown = await board({ crons: [], lastRan: null }, prod);
    expect(byId(unknown)['cron-forge_heat'].status).toBe('idle');
  });

  it('leaves prod crons idle when they are switched off on purpose', async () => {
    const off = await board({ crons: [], lastRan: [] }, { ...prod, CRONS_ENABLED: 'false' });
    expect(byId(off)['cron-forge_heat']).toMatchObject({
      status: 'idle',
      detail: 'crons switched off',
    });
  });

  it('builds cron history from hourly ticks', async () => {
    const b = await board({
      crons: [{ job: 'forge_heat', outcome: 'ran', n: 2 }],
      hourly: {
        crons: [
          { t: '2026-12-08T12', job: 'forge_heat', outcome: 'ran', n: 1 },
          { t: '2026-12-08T11', job: 'forge_heat', outcome: 'error', n: 1 },
        ],
      },
    });
    const h = byId(b)['cron-forge_heat'].history;
    expect([h[23].status, h[22].status, h[21].status]).toEqual(['ok', 'down', 'idle']);
  });

  it('rates the calendar sheet row by newest Active write', async () => {
    const w = (mins, extra = {}) => [
      { sheet: 'Active', ok: true, rows: 15, at: min(mins), ...extra },
    ];
    const row = async (sheetWrites, e = prod) =>
      byId(await board({ sheetWrites }, e))['calendar-sheet'];
    expect(await row(w(5))).toMatchObject({
      status: 'ok',
      group: 'service',
      detail: 'wrote 14 events · 5 minutes ago',
    });
    expect((await row(w(4 * 60))).status).toBe('degraded');
    expect((await row(w(5, { ok: false }))).status).toBe('degraded');
    expect((await row(w(7 * 60))).status).toBe('down');
    expect((await row([{ sheet: 'Other', ok: true, rows: 3, at: min(5) }])).status).toBe('down');
    expect((await row(w(5), env)).status).toBe('idle');
    expect(byId(await board({}, prod))['calendar-sheet']).toBeUndefined();
  });

  it('flags when staging runs a newer site than prod', async () => {
    const fetchImpl = stubFetch({
      'https://ironforged.gg/version.json': ok({ version: '2.4.2' }),
      'https://ironforged.dev/version.json': ok({ version: '2.10.0' }),
    });
    const b = await board({ fetchImpl });
    expect(b.drift).toEqual({ prod: '2.4.2', staging: '2.10.0', stagingAhead: true });
    const same = await board({
      fetchImpl: stubFetch({
        'https://ironforged.gg/version.json': ok({ version: '2.4.2' }),
        'https://ironforged.dev/version.json': ok({ version: '2.4.2' }),
      }),
    });
    expect(same.drift.stagingAhead).toBe(false);
    expect((await board({})).drift).toEqual({ prod: null, staging: null, stagingAhead: false });
  });
});
