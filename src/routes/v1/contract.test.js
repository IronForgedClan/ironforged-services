/**
 * Contract test for the bot API: every route in V1_ROUTES is called through the real gate over
 * node:sqlite fixtures, and each body is validated with Ajv against its schema in the committed
 * OpenAPI document. A route without a spec entry (or the reverse) fails here.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { initClanTables } from '../../db/init.js';
import { createApiClient } from '../../lib/apiClients.js';
import { handleDocsRoutes } from '../docs.js';
import { buildSpec } from '../../../scripts/build-openapi.mjs';

vi.mock('../../lib/applicantsSheet.js', () => ({
  loadApplicants: async () => ({
    applicants: [
      {
        row: 2,
        applicant: 'Alice',
        referral: 'friend',
        ironmanType: 'Ironman',
        reachedOut: 'yes',
        reachedOutBy: 'Mod',
        time: '20:00 UTC',
        notes: '',
      },
    ],
  }),
}));
let feedFails = false;
vi.mock('../../lib/pluginEvents.js', () => ({
  getPluginEventsFeed: async () => {
    if (feedFails) throw new Error('sesh down');
    return {
      data: {
        events: [
          {
            name: 'Raids night',
            description: 'Chambers',
            startAt: new Date(Date.now() - 3600e3).toISOString(),
            endAt: new Date(Date.now() + 3600e3).toISOString(),
            host: 'Hosty',
            location: 'Discord',
            url: 'https://sesh.fyi/e/1',
          },
        ],
      },
    };
  },
}));
vi.mock('../../lib/forgeHeatSync.js', () => ({
  readLatestForgeHeat: async () => ({
    heat: 40,
    stage: 'warm',
    updatedAt: '2026-12-08T00:00:00.000Z',
    stale: false,
    components: { participation: 1, effort: 2, achievements: 3 },
    inputs: {
      activeMembers: 9,
      runeProfileMembers: 8,
      participants: 7,
      cappedHours: 6,
      cappedPoints: 5,
    },
    history: [{ date: '2026-12-08', heat: 40 }],
  }),
}));
vi.mock('../osrs.js', () => ({
  getBotwSotw: async () => ({
    data: {
      botw: [
        {
          id: 7,
          title: 'BOTW: Zulrah',
          metric: 'zulrah',
          type: 'classic',
          startsAt: '2026-12-01T00:00:00.000Z',
          endsAt: '2026-12-08T00:00:00.000Z',
          participantCount: 1,
          participations: [{ player: { displayName: 'B' }, progress: { gained: 9 } }],
        },
      ],
      sotw: [],
    },
  }),
}));
vi.mock('../../lib/devopsData.js', () => ({
  getSiteMetrics: async () => ({
    data: {
      site: [{ uniques: 3, pageViews: 9 }],
      requests: [
        { bucket: '2xx', n: 18 },
        { bucket: '5xx', n: 2 },
      ],
      routeStatus: [{ route: '/plugins/x', bucket: '2xx', n: 5 }],
    },
  }),
  getHealthBoard: async () => ({
    board: {
      checkedAt: '2026-12-08T10:00:00.000Z',
      rows: [
        { group: 'api', env: 'prod', label: 'Iron Forged API', status: 'ok', version: '1.0.0' },
      ],
    },
  }),
}));

const { handleV1Routes, V1_ROUTES } = await import('./index.js');
for (const area of [
  'applicants',
  'events',
  'attendance',
  'competitions',
  'seasonal',
  'delve',
  'activity',
  'metrics',
]) {
  await import(`./${area}.js`);
}

/** Spec path template -> a request that returns data from the fixtures below. */
const SAMPLES = {
  '/v1/applicants': '/v1/applicants',
  '/v1/events': '/v1/events',
  '/v1/attendance/events': '/v1/attendance/events?since=2026-12-01',
  '/v1/attendance/members/{rsn}': '/v1/attendance/members/Alice',
  '/v1/competitions/current': '/v1/competitions/current',
  '/v1/forge-heat': '/v1/forge-heat',
  '/v1/seasonal/current': '/v1/seasonal/current',
  '/v1/seasonal/teams': '/v1/seasonal/teams',
  '/v1/seasonal/signups': '/v1/seasonal/signups',
  '/v1/seasonal/drops': '/v1/seasonal/drops',
  '/v1/seasonal/delve/tasks': '/v1/seasonal/delve/tasks',
  '/v1/seasonal/delve/teams': '/v1/seasonal/delve/teams',
  '/v1/seasonal/delve/teams/{slot}/tiles': '/v1/seasonal/delve/teams/1/tiles',
  '/v1/seasonal/delve/claims': '/v1/seasonal/delve/claims',
  '/v1/seasonal/delve/tasks/{id}': '/v1/seasonal/delve/tasks/t1',
  '/v1/seasonal/delve/events': '/v1/seasonal/delve/events',
  '/v1/seasonal/delve/players': '/v1/seasonal/delve/players',
  '/v1/seasonal/delve/items': '/v1/seasonal/delve/items',
  '/v1/activity': '/v1/activity',
  '/v1/metrics/summary': '/v1/metrics/summary',
  '/v1/status': '/v1/status',
};
const SCOPES = [
  'applicants:read',
  'events:read',
  'attendance:read',
  'seasonal:read',
  'delve:read',
  'activity:read',
  'competitions:read',
  'metrics:read',
];

const spec = JSON.parse(readFileSync(new URL('../../generated/openapi.json', import.meta.url)));
const ajv = addFormats(new Ajv2020({ strict: false, allErrors: true }));
/** Compiles `#/components/schemas/<name>` against the whole document so $refs resolve. */
const validator = (name) =>
  ajv.compile({ $ref: `#/components/schemas/${name}`, components: spec.components });
const bodySchemaName = (op, status) =>
  op.responses[status].content['application/json'].schema.$ref.split('/').pop();

function fakeD1(sqlite = new DatabaseSync(':memory:')) {
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return { prepare: (sql) => stmt(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
}

let env;
let key;
const call = async (path, { token = key, method = 'GET' } = {}) => {
  const request = new Request(`https://api.example.com${path}`, {
    method,
    headers: {
      'CF-Connecting-IP': '203.0.113.7',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  const res = await handleV1Routes(request, env, new URL(request.url), { waitUntil: () => {} });
  return { res, body: await res.json() };
};

beforeAll(async () => {
  const att = new DatabaseSync(':memory:');
  att.exec(
    `CREATE TABLE attendance (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, event TEXT, date TEXT NOT NULL, host TEXT, recorded_at TEXT, recorded_by TEXT)`,
  );
  att
    .prepare('INSERT INTO attendance (name, event, date, host) VALUES (?, ?, ?, ?)')
    .run('Alice', 'Raids', '2026-12-05', 'Hosty');
  const events = new DatabaseSync(':memory:');
  env = {
    AUTH_DB: fakeD1(),
    ATTENDANCE_DB: fakeD1(att),
    EVENT_TRACK_DB: fakeD1(events),
    SITE_DOMAIN: 'ironforged.example',
    CLOUDFLARE_METRICS_TOKEN: 't',
    CLOUDFLARE_ACCOUNT_ID: 'a',
  };
  await initClanTables(env.EVENT_TRACK_DB);
  const now = new Date(Date.now() - 3600e3).toISOString();
  events.exec(`
    INSERT INTO seasonal_events (id, name, status, starts_at, ends_at, event_type, seasonal_visibility_scope, signups_open_at, signups_close_at)
      VALUES ('ev1', 'Delve', 'active', '2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z', 'delve', 'member', '2026-11-20T00:00:00Z', '2026-11-30T00:00:00Z');
    INSERT INTO seasonal_teams (event_id, slot, key, name, color, members_json) VALUES ('ev1', 1, 'a', 'Alpha', '#ff0000', '["Alice"]');
    INSERT INTO seasonal_signups VALUES ('ev1', '111', 'Alice', 'alice', '2026-11-21T00:00:00Z');
    INSERT INTO seasonal_signup_groups VALUES ('g1', 'ev1', '111', '2026-11-21T00:00:00Z');
    INSERT INTO seasonal_signup_members VALUES ('g1', 'ev1', 'alice', 'Alice', 'leader', '2026-11-21T00:00:00Z', NULL);
    INSERT INTO drop_inbox (id, rsn, boss, item, reviewed_status, team_slot, created_at, event_id)
      VALUES ('d1', 'Alice', 'Zulrah', 'Tanzanite fang', 'approved', 1, '${now}', 'ev1');
    INSERT INTO delve_tasks (id, event_id, row_index, title, required_count, parts_json, item_id)
      VALUES ('t1', 'ev1', 1, 'Zulrah uniques', 2, '[{"name":"Tanzanite fang","count":1},{"name":"Magic fang","count":1}]', 12922),
             ('t2', 'ev1', 2, 'Any pet', 1, NULL, NULL);
    INSERT INTO delve_boards VALUES ('ev1', 1, 1, 0, 't1'), ('ev1', 1, 2, 0, 't2');
    INSERT INTO drop_inbox (id, rsn, boss, item, reviewed_status, team_slot, created_at, reviewed_at, event_id, delve_task_id, delve_part)
      VALUES ('c1', 'Alice', 'Zulrah', 'Tanzanite fang', 'approved', 1, '${now}', '${now}', 'ev1', 't1', 'Tanzanite fang'),
             ('c2', 'Alice', 'Zulrah', 'Magic fang', 'approved', 1, '${now}', '${now}', 'ev1', 't1', 'Magic fang');
    INSERT INTO clan_activity VALUES ('a', 'level_up', 'Alice', '2026-12-08T11:00:00.000Z', '{"level":99}', 'x');
  `);
  ({ key } = await createApiClient(env.AUTH_DB, { name: 'bot', scopes: SCOPES }));
});

describe('registry and spec agree', () => {
  it('has a spec operation for every route, with the same scope, and the reverse', () => {
    const matched = new Set();
    for (const route of V1_ROUTES) {
      const entry = Object.entries(SAMPLES).find(([, sample]) =>
        route.path.test(sample.split('?')[0]),
      );
      expect(entry, `route ${route.path} has no sample`).toBeDefined();
      const op = spec.paths[entry[0]]?.get;
      expect(op, `${route.path} missing from openapi/v1.yaml`).toBeDefined();
      expect(op.security).toEqual([{ bearerAuth: [route.scope] }]);
      matched.add(entry[0]);
    }
    expect([...matched].sort()).toEqual(Object.keys(spec.paths).sort());
  });

  it('commits a generated document that matches openapi/v1.yaml', () => {
    expect(buildSpec()).toEqual(spec);
  });
});

describe('responses match the schemas', () => {
  for (const [template, sample] of Object.entries(SAMPLES)) {
    it(`GET ${template}`, async () => {
      const { res, body } = await call(sample);
      expect(res.status).toBe(200);
      const op = spec.paths[template].get;
      const validate = validator(bodySchemaName(op, '200'));
      expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
      if (body.data) expect(body.data.length ?? 1).toBeGreaterThan(0);
    });

    it(`documents the shared failure statuses for ${template}`, () => {
      const codes = Object.keys(spec.paths[template].get.responses);
      expect(codes).toEqual(expect.arrayContaining(['200', '401', '403', '429', '502']));
    });
  }

  it('validates a nullable metrics summary when a source fails', async () => {
    feedFails = true;
    const { body } = await call('/v1/metrics/summary');
    feedFails = false;
    expect(body.eventsThisRange).toBeNull();
    const validate = validator('MetricsSummary');
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  });
});

describe('error envelope', () => {
  const check = (body, code) => {
    const validate = validator('Error');
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    expect(body.error.code).toBe(code);
  };

  it('covers 401, 403, 404, 400 and 405', async () => {
    check((await call('/v1/events', { token: null })).body, 'unauthorized');
    const { key: narrow } = await createApiClient(env.AUTH_DB, {
      name: 'narrow',
      scopes: ['events:read'],
    });
    check((await call('/v1/status', { token: narrow })).body, 'forbidden_scope');
    check((await call('/v1/attendance/members/Nobody')).body, 'not_found');
    check((await call('/v1/events?limit=0')).body, 'bad_request');
    const post = await call('/v1/events', { method: 'POST' });
    expect(post.res.status).toBe(405);
    check(post.body, 'method_not_allowed');
  });

  it('lists every code the gate can emit', () => {
    expect([...spec.components.schemas.Error.properties.error.properties.code.enum].sort()).toEqual(
      [
        'bad_request',
        'forbidden_scope',
        'method_not_allowed',
        'not_found',
        'rate_limited',
        'unauthorized',
        'upstream_unavailable',
      ].sort(),
    );
  });
});

describe('/v1/openapi.json', () => {
  it('is public and cached for five minutes', async () => {
    const { res, body } = await call('/v1/openapi.json', { token: null });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(body).toEqual(spec);
  });
});

describe('/docs', () => {
  const docs = async (method = 'GET') =>
    handleDocsRoutes(
      new Request('https://api.example.com/docs', { method }),
      new URL('https://api.example.com/docs'),
    );

  it('loads only the pinned Scalar script, with no default fonts, under a CSP', async () => {
    const res = await docs();
    const html = await res.text();
    expect(html).toContain(`data-configuration='{"withDefaultFonts":false}'`);
    expect(html).toMatch(/@scalar\/api-reference@\d+\.\d+\.\d+\/.* integrity="sha384-/);
    const csp = res.headers.get('Content-Security-Policy');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('script-src https://cdn.jsdelivr.net');
    expect(csp).toContain("connect-src 'self'");
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=300');
  });

  it('answers HEAD like GET without a body, and ignores other methods', async () => {
    const head = await docs('HEAD');
    expect(head.headers.get('Content-Security-Policy')).toBeTruthy();
    expect(await head.text()).toBe('');
    expect(await docs('POST')).toBeNull();
  });
});
