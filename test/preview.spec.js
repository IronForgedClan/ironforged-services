/**
 * Worker tests for staging "preview as" (lib/preview.js): header parsing, who may preview, and
 * what /auth/me, logout and CORS do while previewing.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { parsePreviewHeader } from '../src/lib/preview.js';
import { generateDelveBoards, getDelveBoard, saveDelveTask } from '../src/lib/delveStore.js';
import { resolveRosterEventId, saveSeasonalTeams } from '../src/lib/seasonalTeams.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

const ADMIN = '200000000000000001';
const TARGET = '200000000000000002';

async function setup() {
  const base = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
  await initTestTables(base);
  const admin = await seedAuthUser(base, { discordId: ADMIN });
  const target = await seedAuthUser(base, { discordId: TARGET });
  return {
    base,
    adminToken: admin.token,
    targetToken: target.token,
    staging: { ...base, ENVIRONMENT: 'staging', SUPER_ADMIN_IDS: ADMIN },
  };
}

function call(testEnv, path, { token, preview, method } = {}) {
  const req = apiRequest(path, { token, method });
  if (preview) req.headers.set('X-Preview-As', preview);
  return worker.fetch(req, testEnv, createExecutionContext());
}

describe('parsePreviewHeader', () => {
  it.each([
    ['member:123', { kind: 'member', targetDiscordId: '123' }],
    ['logged-out', { kind: 'logged-out' }],
    [
      'rank:admiral;team=2;events',
      { kind: 'rank', rank: 'admiral', roleIds: ['admirals', 'events_team'], teamSlot: 2 },
    ],
    [
      'rank:deputy_owner',
      { kind: 'rank', rank: 'deputy_owner', roleIds: ['owners'], teamSlot: null },
    ],
    [
      'rank:staff;pvm_mentor;seasonal;discord;recruitment;web_admin',
      {
        kind: 'rank',
        rank: 'staff',
        roleIds: [
          'staff',
          'pvm_mentor_team',
          'seasonal_team',
          'discord_team',
          'recruitment_team',
          'developer',
        ],
        teamSlot: null,
      },
    ],
    [
      'rank:member;pvm_mentor',
      { kind: 'rank', rank: 'member', roleIds: ['member', 'pvm_mentor_team'], teamSlot: null },
    ],
    [
      'rank:member;seasonal',
      { kind: 'rank', rank: 'member', roleIds: ['member', 'seasonal_team'], teamSlot: null },
    ],
    [
      'rank:member;discord',
      { kind: 'rank', rank: 'member', roleIds: ['member', 'discord_team'], teamSlot: null },
    ],
    [
      'rank:member;recruitment',
      { kind: 'rank', rank: 'member', roleIds: ['member', 'recruitment_team'], teamSlot: null },
    ],
    [
      'rank:member;web_admin',
      { kind: 'rank', rank: 'member', roleIds: ['member', 'developer'], teamSlot: null },
    ],
    ['rank:member;events;events', null],
    ['rank:member;discord;discord', null],
    ['rank:member;leadership', null],
    ['rank:general', null],
    ['member:', null],
    ['', null],
    [null, null],
  ])('%s', (value, expected) => {
    expect(parsePreviewHeader(value)).toEqual(expected);
  });
});

describe('preview identity', () => {
  it('lets a super admin preview a member', async () => {
    const { staging, adminToken } = await setup();
    const body = await (
      await call(staging, '/auth/me', { token: adminToken, preview: `member:${TARGET}` })
    ).json();
    expect(body.user.id).toBe(TARGET);
    expect(body.is_super_admin).toBe(false);
    expect(body.preview).toEqual({ as: `member:${TARGET}`, real_discord_id: ADMIN });
  });

  it('ignores the header for non super admins', async () => {
    const { staging, targetToken } = await setup();
    const body = await (
      await call(staging, '/auth/me', { token: targetToken, preview: `member:${ADMIN}` })
    ).json();
    expect(body.user.id).toBe(TARGET);
    expect(body).not.toHaveProperty('preview');
  });

  it('ignores the header on production', async () => {
    const { staging, adminToken } = await setup();
    const body = await (
      await call({ ...staging, ENVIRONMENT: 'production' }, '/auth/me', {
        token: adminToken,
        preview: `member:${TARGET}`,
      })
    ).json();
    expect(body.user.id).toBe(ADMIN);
    expect(body).not.toHaveProperty('preview');
  });

  it('previews logged out', async () => {
    const { staging, adminToken } = await setup();
    const body = await (
      await call(staging, '/auth/me', { token: adminToken, preview: 'logged-out' })
    ).json();
    expect(body.authenticated).toBe(false);
    expect(body.preview.as).toBe('logged-out');
  });

  it('treats an unknown member as logged out, with banner data', async () => {
    const { staging, adminToken } = await setup();
    const body = await (
      await call(staging, '/auth/me', { token: adminToken, preview: 'member:999' })
    ).json();
    expect(body.authenticated).toBe(false);
    expect(body.preview).toBeDefined();
  });

  it('logout while previewing revokes the real session only', async () => {
    const { staging, adminToken } = await setup();
    await call(staging, '/auth/logout?return_url=https://ironforged.dev/', {
      token: adminToken,
      preview: `member:${TARGET}`,
    });
    const sessions = (
      await staging.AUTH_DB.prepare('SELECT discord_id FROM sessions').all()
    ).results.map((r) => r.discord_id);
    expect(sessions).not.toContain(ADMIN);
    expect(sessions).toContain(TARGET);
  });

  it('allows the header in CORS', async () => {
    const { staging } = await setup();
    const req = new Request('https://api.example.com/auth/me', {
      method: 'OPTIONS',
      headers: { Origin: 'https://ironforged.dev' },
    });
    const res = await worker.fetch(req, staging, createExecutionContext());
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('X-Preview-As');
  });
});

describe('rank preview', () => {
  const eventRow = (scope) =>
    env.EVENT_TRACK_DB.prepare(
      `INSERT OR REPLACE INTO seasonal_events (id, name, starts_at, ends_at, status, event_type, seasonal_visibility_scope)
       VALUES ('ev-preview', 'Delve', ?, ?, 'active', 'delve', ?)`,
    )
      .bind(
        new Date(Date.now() - 3600e3).toISOString(),
        new Date(Date.now() + 3600e3).toISOString(),
        scope,
      )
      .run();

  async function roleFixtures(base) {
    for (const [id, p] of [
      ['brigadier', 5],
      ['events_team', 4],
      ['staff', 3],
    ]) {
      await base.AUTH_DB.prepare(
        "INSERT OR REPLACE INTO rbac_roles (id, name, description, priority) VALUES (?, ?, 'x', ?)",
      )
        .bind(id, id, p)
        .run();
    }
    await base.AUTH_DB.prepare(
      "INSERT OR IGNORE INTO rbac_permissions (id, name, category) VALUES ('perm_a','perm_a','x'),('perm_b','perm_b','x')",
    ).run();
    await base.AUTH_DB.prepare(
      "INSERT OR IGNORE INTO rbac_role_permissions (role_id, permission_id) VALUES ('brigadier','perm_a'),('events_team','perm_a'),('events_team','perm_b')",
    ).run();
  }

  it('reports the built roles', async () => {
    const { staging, adminToken, base } = await setup();
    await roleFixtures(base);
    const body = await (
      await call(staging, '/auth/me', { token: adminToken, preview: 'rank:brigadier;events' })
    ).json();
    expect(body.roles.map((r) => r.id)).toEqual(['brigadier', 'events_team']);
    expect(body.is_super_admin).toBe(false);
    expect([...body.permissions].sort()).toEqual(['perm_a', 'perm_b']);
  });

  it('passes the Web Admin gate only with the web_admin flag', async () => {
    const { staging, adminToken, base } = await setup();
    await base.AUTH_DB.prepare(
      "INSERT OR REPLACE INTO rbac_roles (id, name, description, priority) VALUES ('developer', 'Developer', 'x', 30), ('member', 'member', 'x', 1)",
    ).run();
    const gate = '/clan/app-config/suggestion-webhook';
    const without = await call(staging, gate, { token: adminToken, preview: 'rank:member' });
    expect(without.status).toBe(403);
    const withFlag = await call(staging, gate, {
      token: adminToken,
      preview: 'rank:member;web_admin',
    });
    expect(withFlag.status).toBe(200);
  });

  it('drops super admin', async () => {
    const { staging, adminToken, base } = await setup();
    await roleFixtures(base);
    await eventRow('admiral');
    const board = '/clan/seasonal-event/delve/board';
    expect((await call(staging, board, { token: adminToken })).status).toBe(200);
    expect((await call(staging, board, { token: adminToken, preview: 'rank:staff' })).status).toBe(
      403,
    );
  });

  it("sees the previewed team's board", async () => {
    const { staging, adminToken } = await setup();
    await eventRow('member');
    const { eventId } = await resolveRosterEventId(staging);
    await saveSeasonalTeams(staging.EVENT_TRACK_DB, eventId, [
      { slot: 2, name: 'Team B', color: '#0000ff', members: ['Bravo'] },
    ]);
    const board = '/clan/seasonal-event/delve/board';
    const withTeam = await (
      await call(staging, board, { token: adminToken, preview: 'rank:member;team=2' })
    ).json();
    expect(withTeam.team.slot).toBe(2);
    const noTeam = await (
      await call(staging, board, { token: adminToken, preview: 'rank:member' })
    ).json();
    expect(noTeam.state).toBe('no_team');
  });
});

describe('team preview claims', () => {
  it('team preview claims are credited to the admin, not a team member', async () => {
    const { staging, adminToken } = await setup();
    const db = staging.EVENT_TRACK_DB;
    await staging.AUTH_DB.prepare('UPDATE users SET rsn = ? WHERE discord_id = ?')
      .bind('AdminRsn', ADMIN)
      .run();
    await db
      .prepare(
        `INSERT OR REPLACE INTO seasonal_events (id, name, starts_at, ends_at, status, event_type, seasonal_visibility_scope)
         VALUES ('ev-claim', 'Delve', ?, ?, 'active', 'delve', 'member')`,
      )
      .bind(
        new Date(Date.now() - 3600e3).toISOString(),
        new Date(Date.now() + 3600e3).toISOString(),
      )
      .run();
    const { eventId } = await resolveRosterEventId(staging);
    await saveSeasonalTeams(db, eventId, [
      { slot: 2, name: 'Team B', color: '#0000ff', members: ['Bravo'] },
    ]);
    for (let r = 1; r <= 9; r++)
      for (let i = 0; i < 15; i++)
        await saveDelveTask(db, eventId, {
          id: `t-${r}-${i}`,
          row_index: r,
          title: `T${r}-${i}`,
          description: 'd',
          proof_hint: 'h',
        });
    await generateDelveBoards(db, eventId, [2]);
    const open = (await getDelveBoard(db, eventId, 2)).find((x) => x.row_index === 1);

    const fd = new FormData();
    fd.set('task_id', open.task_id);
    fd.set(
      'screenshot',
      new File([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], 'a.png', { type: 'image/png' }),
    );
    const res = await worker.fetch(
      new Request('https://api.example.com/clan/seasonal-event/delve/claims', {
        method: 'POST',
        headers: { Cookie: `auth_token=${adminToken}`, 'X-Preview-As': 'rank:member;team=2' },
        body: fd,
      }),
      staging,
      createExecutionContext(),
    );
    expect(res.status).toBe(201);
    const row = await db
      .prepare('SELECT rsn, team_slot FROM drop_inbox WHERE delve_task_id = ?')
      .bind(open.task_id)
      .first();
    expect(row).toEqual({ rsn: 'AdminRsn', team_slot: 2 });
  });
});

describe('preview audit', () => {
  it('records the real admin while previewing', async () => {
    const { staging, adminToken } = await setup();
    const res = await worker.fetch(
      new Request('https://api.example.com/auth/audit', {
        method: 'POST',
        headers: {
          Cookie: `auth_token=${adminToken}`,
          'X-Preview-As': `member:${TARGET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'mention_maker_open' }),
      }),
      staging,
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
    const row = await staging.AUTH_DB.prepare(
      "SELECT discord_id, details FROM activity_logs WHERE action = 'mention_maker_open' ORDER BY id DESC",
    ).first();
    expect(row.discord_id).toBe(TARGET);
    expect(JSON.parse(row.details).preview_by).toBe(ADMIN);
  });
});

describe('preview picker data', () => {
  const RANKS = ['member', 'staff', 'brigadier', 'admiral', 'marshal', 'deputy_owner', 'owner'];

  async function seedMembers(db) {
    await db
      .prepare(
        `INSERT OR REPLACE INTO clan_members (discord_id, rsn, is_active) VALUES
         ('301', 'Alpha Smith', 1), ('302', 'alphabet', 1), ('303', 'Alpha Gone', 0), (NULL, 'Alpha NoDiscord', 1)`,
      )
      .run();
  }

  it('returns ranks and the current roster teams to an admin', async () => {
    const { staging, adminToken } = await setup();
    await env.EVENT_TRACK_DB.prepare(
      `INSERT OR REPLACE INTO seasonal_events (id, name, starts_at, ends_at, status, event_type, seasonal_visibility_scope)
       VALUES ('ev-picker', 'Delve', ?, ?, 'active', 'delve', 'member')`,
    )
      .bind(
        new Date(Date.now() - 3600e3).toISOString(),
        new Date(Date.now() + 3600e3).toISOString(),
      )
      .run();
    const { eventId } = await resolveRosterEventId(staging);
    await saveSeasonalTeams(staging.EVENT_TRACK_DB, eventId, [
      { slot: 2, name: 'Team B', color: '#0000ff', members: ['Bravo'] },
    ]);
    const res = await call(staging, '/auth/preview/options', { token: adminToken });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ranks.map((r) => r.id)).toEqual(RANKS);
    expect(body.ranks.map((r) => r.label)).toEqual([
      'Member',
      'Staff',
      'Brigadier',
      'Admiral',
      'Marshal',
      'Deputy Owner',
      'Owner',
    ]);
    expect(body.teams).toEqual([{ slot: 2, name: 'Team B' }]);
  });

  it('searches active members with a discord id by rsn', async () => {
    const { staging, adminToken } = await setup();
    await seedMembers(staging.EVENT_TRACK_DB);
    const res = await call(staging, '/auth/preview/members?q=ALPHA', { token: adminToken });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { discord_id: '301', rsn: 'Alpha Smith' },
      { discord_id: '302', rsn: 'alphabet' },
    ]);
  });

  it('returns nothing for a query under 2 characters', async () => {
    const { staging, adminToken } = await setup();
    await seedMembers(staging.EVENT_TRACK_DB);
    const res = await call(staging, '/auth/preview/members?q=a', { token: adminToken });
    expect(await res.json()).toEqual([]);
  });

  it('is 404 for a non super admin', async () => {
    const { staging, targetToken } = await setup();
    expect((await call(staging, '/auth/preview/options', { token: targetToken })).status).toBe(404);
    expect((await call(staging, '/auth/preview/members?q=al', { token: targetToken })).status).toBe(
      404,
    );
  });

  it('is 404 on production', async () => {
    const { staging, adminToken } = await setup();
    const prod = { ...staging, ENVIRONMENT: 'production' };
    expect((await call(prod, '/auth/preview/options', { token: adminToken })).status).toBe(404);
  });

  it('picker still works while previewing a member', async () => {
    const { staging, adminToken } = await setup();
    const res = await call(staging, '/auth/preview/options', {
      token: adminToken,
      preview: `member:${TARGET}`,
    });
    expect(res.status).toBe(200);
  });
});
