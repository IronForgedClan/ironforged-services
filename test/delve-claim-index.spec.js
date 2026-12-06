/**
 * Every Delve board load counts a team's claims; with ~200 players that query must use an index on
 * (event_id, team_slot, ...) instead of walking every pending/approved drop in the inbox.
 */
import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { initTestTables } from './helpers.js';

beforeAll(async () => {
  await initTestTables({ ...env });
});

describe('delve claim status index', () => {
  it('the per-team claim count searches by event and team slot', async () => {
    const { results } = await env.EVENT_TRACK_DB.prepare(
      `EXPLAIN QUERY PLAN SELECT delve_task_id, reviewed_status, delve_pet, COUNT(*) AS n FROM drop_inbox
       WHERE event_id = ? AND team_slot = ? AND delve_task_id IS NOT NULL AND reviewed_status IN ('pending','approved') AND id IS NOT ?
       GROUP BY delve_task_id, reviewed_status, delve_pet`,
    )
      .bind('e', 1, null)
      .all();
    expect(results.map((r) => r.detail).join(' | ')).toMatch(
      /USING INDEX idx_drop_inbox_delve_team/,
    );
  });
});
