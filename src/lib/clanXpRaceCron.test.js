import { describe, expect, it } from 'vitest';
import { planXpRaceCronTick, XP_RACE_CRON_REFRESH_MS } from './clanXpRace.js';

const NOW = Date.parse('2026-08-15T14:00:00.000Z');

describe('planXpRaceCronTick', () => {
  it('continues an in-progress job instead of starting over', () => {
    expect(
      planXpRaceCronTick(
        { active: true, phase: 'persist' },
        { computedAt: '2026-08-15T10:00:00.000Z' },
        NOW,
      ),
    ).toEqual({ action: 'step', reason: 'continue' });
  });

  it('skips when the published snapshot is still fresh', () => {
    expect(
      planXpRaceCronTick(
        { active: false, phase: 'done' },
        { computedAt: '2026-08-15T13:55:00.000Z' },
        NOW,
      ),
    ).toEqual({ action: 'skip', reason: 'fresh' });
  });

  it('starts a new pass when the snapshot is older than the refresh window', () => {
    const staleAt = new Date(NOW - XP_RACE_CRON_REFRESH_MS - 1000).toISOString();
    expect(
      planXpRaceCronTick({ active: false, phase: 'done' }, { computedAt: staleAt }, NOW),
    ).toEqual({
      action: 'start',
      reason: 'stale',
    });
  });

  it('starts a new pass when no snapshot has been published', () => {
    expect(planXpRaceCronTick({ active: false }, {}, NOW)).toEqual({
      action: 'start',
      reason: 'missing',
    });
  });
});
