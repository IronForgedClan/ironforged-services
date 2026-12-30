/**
 * Worker tests for the staff drop inbox: access, listing, approval, screenshots, delete and purge.
 */
import { createExecutionContext, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { apiRequest, initTestTables, seedAuthUser } from './helpers.js';

describe('drop inbox staff review', () => {
  it('rejects anonymous and non-events callers', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);

    const anon = await worker.fetch(
      apiRequest('/clan/drop-inbox'),
      testEnv,
      createExecutionContext(),
    );
    expect(anon.status).toBe(401);

    const { token } = await seedAuthUser(testEnv, { discordId: 'member-1', roleNames: ['member'] });
    const forbidden = await worker.fetch(
      apiRequest('/clan/drop-inbox', { token }),
      testEnv,
      createExecutionContext(),
    );
    expect(forbidden.status).toBe(403);
  });

  it('lets events team list and approve a pending drop', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    const { token } = await seedAuthUser(testEnv, {
      discordId: 'events-1',
      permissions: ['is_events_team_member'],
    });

    await testEnv.EVENT_TRACK_DB.prepare(
      `INSERT INTO drop_inbox (
        id, rsn, boss, item, notes, screenshot_url, source, reviewed_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
      .bind(
        'drop-1',
        'Faal Kun',
        'Callisto',
        'Tyrannical ring',
        null,
        'https://cdn.example/drop.png',
        'plugin',
        '2026-08-15T16:00:00.000Z',
      )
      .run();

    const listed = await worker.fetch(
      apiRequest('/clan/drop-inbox?status=pending', { token }),
      testEnv,
      createExecutionContext(),
    );
    expect(listed.status).toBe(200);
    const listBody = await listed.json();
    expect(listBody.total).toBe(1);
    expect(listBody.items[0].rsn).toBe('Faal Kun');

    const patched = await worker.fetch(
      apiRequest('/clan/drop-inbox/drop-1', {
        method: 'PATCH',
        token,
        body: { status: 'approved', note: 'looks good' },
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(patched.status).toBe(200);
    const reviewed = await patched.json();
    expect(reviewed.reviewed_status).toBe('approved');
    expect(reviewed.review_note).toBe('looks good');

    // { exact_item } alone corrects the item and leaves the review as it was.
    const fixed = await worker.fetch(
      apiRequest('/clan/drop-inbox/drop-1', {
        method: 'PATCH',
        token,
        body: { exact_item: '  Lightbearer ' },
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(fixed.status).toBe(200);
    const fixedBody = await fixed.json();
    expect(fixedBody.exact_item).toBe('Lightbearer');
    expect(fixedBody.reviewed_status).toBe('approved');
  });

  it('returns 404 when a drop has no stored screenshot', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    const { token } = await seedAuthUser(testEnv, {
      discordId: 'events-2',
      permissions: ['is_events_team_member'],
    });
    await testEnv.EVENT_TRACK_DB.prepare(
      `INSERT INTO drop_inbox (
        id, rsn, boss, item, notes, screenshot_url, source, reviewed_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
      .bind(
        'drop-no-shot',
        'Faal Kun',
        'Callisto',
        'Tyrannical ring',
        null,
        null,
        'plugin',
        '2026-08-15T16:00:00.000Z',
      )
      .run();

    const missing = await worker.fetch(
      apiRequest('/clan/drop-inbox/drop-no-shot/screenshot', { token }),
      testEnv,
      createExecutionContext(),
    );
    expect(missing.status).toBe(404);
  });

  it('deletes rejected drops and refuses to delete pending ones', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    const { token } = await seedAuthUser(testEnv, {
      discordId: 'events-3',
      permissions: ['is_events_team_member'],
    });
    await testEnv.EVENT_TRACK_DB.prepare(
      `INSERT INTO drop_inbox (
        id, rsn, boss, item, notes, screenshot_url, source, reviewed_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        'drop-pending',
        'Faal Kun',
        'Callisto',
        'Tyrannical ring',
        null,
        null,
        'plugin',
        'pending',
        '2026-08-15T16:00:00.000Z',
      )
      .run();
    await testEnv.EVENT_TRACK_DB.prepare(
      `INSERT INTO drop_inbox (
        id, rsn, boss, item, notes, screenshot_url, source, reviewed_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        'drop-rejected',
        'Faal Kun',
        'Callisto',
        'Tyrannical ring',
        null,
        null,
        'plugin',
        'rejected',
        '2026-08-15T16:05:00.000Z',
      )
      .run();

    const blocked = await worker.fetch(
      apiRequest('/clan/drop-inbox/drop-pending', { method: 'DELETE', token }),
      testEnv,
      createExecutionContext(),
    );
    expect(blocked.status).toBe(409);

    const removed = await worker.fetch(
      apiRequest('/clan/drop-inbox/drop-rejected', { method: 'DELETE', token }),
      testEnv,
      createExecutionContext(),
    );
    expect(removed.status).toBe(200);
    const gone = await testEnv.EVENT_TRACK_DB.prepare('SELECT id FROM drop_inbox WHERE id = ?')
      .bind('drop-rejected')
      .first();
    expect(gone).toBeNull();
  });

  it('purges every rejected drop and leaves pending rows', async () => {
    const testEnv = { ...env, JWT_SECRET: env.JWT_SECRET || 'test-jwt-secret' };
    await initTestTables(testEnv);
    const { token } = await seedAuthUser(testEnv, {
      discordId: 'events-4',
      permissions: ['is_events_team_member'],
    });
    await testEnv.EVENT_TRACK_DB.prepare(
      `INSERT INTO drop_inbox (
        id, rsn, boss, item, notes, screenshot_url, source, reviewed_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'rejected', ?)`,
    )
      .bind(
        'rej-1',
        'A',
        'Callisto',
        'Tyrannical ring',
        null,
        null,
        'plugin',
        '2026-08-15T16:00:00.000Z',
      )
      .run();
    await testEnv.EVENT_TRACK_DB.prepare(
      `INSERT INTO drop_inbox (
        id, rsn, boss, item, notes, screenshot_url, source, reviewed_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
      .bind(
        'pend-1',
        'B',
        'Callisto',
        'Tyrannical ring',
        null,
        null,
        'plugin',
        '2026-08-15T16:01:00.000Z',
      )
      .run();

    const purged = await worker.fetch(
      apiRequest('/clan/drop-inbox/purge-rejected', { method: 'POST', token, body: {} }),
      testEnv,
      createExecutionContext(),
    );
    expect(purged.status).toBe(200);
    const body = await purged.json();
    expect(body.deleted).toBe(1);
    const remaining = await testEnv.EVENT_TRACK_DB.prepare(
      'SELECT id, reviewed_status FROM drop_inbox ORDER BY id',
    ).all();
    expect(remaining.results).toEqual([{ id: 'pend-1', reviewed_status: 'pending' }]);
  });
});
