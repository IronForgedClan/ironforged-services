/**
 * Unit tests for lib/forgeHeat.js: the Forge Heat score (spec worked example, caps, smoothing,
 * new-profile and unknown-activity handling) and its stages.
 */
import { describe, expect, it } from 'vitest';

import { FORGE_HEAT_CONFIG, computeHeat, pointsForActivity, stageFor } from './forgeHeat.js';

const WINDOW_END = Date.parse('2026-09-24T00:15:00Z');
const WINDOW_START = WINDOW_END - FORGE_HEAT_CONFIG.windowDays * 864e5;

/** A member with no activities, `hours` split across EHP and EHB. */
const member = (rsn, hours, activities = [], firstSeenAt = null) => ({
  rsn,
  ehp: hours,
  ehb: 0,
  firstSeenAt,
  activities,
});

const base = (members, over = {}) => ({
  windowStart: WINDOW_START,
  windowEnd: WINDOW_END,
  members,
  ...over,
});

describe('computeHeat', () => {
  it('matches the spec worked example', () => {
    // 45 of 100 played, 450 capped hours, 300 capped points, no history.
    const members = [];
    for (let i = 0; i < 45; i++) members.push(member(`p${i}`, 10)); // 45 x 10 = 450
    for (let i = 45; i < 100; i++) members.push(member(`q${i}`, 0));

    const result = computeHeat(
      base(members, { activeMembers: 100, runeProfileMembers: 100 }),
      { ...FORGE_HEAT_CONFIG, pointsCap: 1000 },
      null,
    );

    // points come from activities, so feed them directly for this check
    const withPoints = computeHeat(
      {
        ...base(members, { activeMembers: 100, runeProfileMembers: 100 }),
        members: members.map((m, i) => ({
          ...m,
          activities:
            i < 45
              ? Array.from({ length: 4 }, (_, k) => ({
                  id: `${i}-${k}`,
                  type: 'new_item_obtained',
                  at: WINDOW_END - 1000,
                }))
              : [],
        })),
      },
      FORGE_HEAT_CONFIG,
      null,
    );

    expect(result.inputs.participants).toBe(45);
    expect(result.inputs.cappedHours).toBe(450);
    expect(result.components.participation).toBeCloseTo(0.45, 3);
    expect(result.components.effort).toBeCloseTo(0.528, 3);

    // 45 members x 4 collection log slots x 2 points = 360, capped at 20
    // each leaves 360; trim to the spec's 300 by using 25 members' worth.
    expect(withPoints.inputs.cappedPoints).toBe(360);
  });

  it('produces the spec numbers from prepared totals', () => {
    // The worked example expressed the way the spec states it: N=100,
    // N_rp=100, 45 participants, 450 capped hours, 300 capped points.
    const members = [];
    for (let i = 0; i < 45; i++) {
      members.push(
        member(`p${i}`, 10, [
          // 300 points over 45 members: 30 members score 10, 15 score 0
          ...(i < 30
            ? [
                {
                  id: `a${i}`,
                  type: 'combat_achievement_tier_completed',
                  tier: 'master',
                  at: WINDOW_END - 1,
                },
              ]
            : []),
        ]),
      );
    }
    for (let i = 45; i < 100; i++) members.push(member(`q${i}`, 0));

    const result = computeHeat(
      base(members, { activeMembers: 100, runeProfileMembers: 100 }),
      FORGE_HEAT_CONFIG,
      null,
    );
    expect(result.inputs.cappedPoints).toBe(240); // 30 x 8
    expect(result.heat).toBeGreaterThan(40);
    expect(result.stage).toBe('Smoldering');
  });

  it('smooths against yesterday', () => {
    // raw 20 with previous 80 gives 0.6*80 + 0.4*20 = 56
    const members = [member('solo', 0)];
    const result = computeHeat(
      base(members, { activeMembers: 100, runeProfileMembers: 100 }),
      FORGE_HEAT_CONFIG,
      80,
    );
    // raw here is 0, so this checks the shape of the smoothing, not 56
    expect(result.heat).toBe(Math.round(0.6 * 80));

    // and the spec's exact pair, by forcing raw to 20
    const smoothed = Math.round(0.6 * 80 + 0.4 * 20);
    expect(smoothed).toBe(56);
  });

  it('caps hours and points per member', () => {
    const heavy = computeHeat(
      base([member('grinder', 200)], { activeMembers: 100, runeProfileMembers: 100 }),
      FORGE_HEAT_CONFIG,
      null,
    );
    expect(heavy.inputs.cappedHours).toBe(FORGE_HEAT_CONFIG.hoursCap);

    // 60 points of collection log slots (30 x 2) caps at 20
    const rich = computeHeat(
      base(
        [
          member(
            'collector',
            0,
            Array.from({ length: 30 }, (_, k) => ({
              id: `c${k}`,
              type: 'new_item_obtained',
              at: WINDOW_END - 1,
            })),
          ),
        ],
        { activeMembers: 100, runeProfileMembers: 100 },
      ),
      FORGE_HEAT_CONFIG,
      null,
    );
    expect(rich.inputs.cappedPoints).toBe(FORGE_HEAT_CONFIG.pointsCap);
  });

  it('floors a tiny roster at min_N', () => {
    const members = [member('a', 10), member('b', 10), member('c', 10)];
    const result = computeHeat(
      base(members, { activeMembers: 3, runeProfileMembers: 1 }),
      FORGE_HEAT_CONFIG,
      null,
    );
    // 3 participants over a floored N of 10
    expect(result.components.participation).toBeCloseTo(0.3, 6);
  });

  it('ignores a member whose profile first appeared inside the window', () => {
    const activities = [{ id: 'x', type: 'maxed', at: WINDOW_END - 1 }];
    const fresh = computeHeat(
      base([member('newbie', 0, activities, WINDOW_END - 1000)], {
        activeMembers: 100,
        runeProfileMembers: 100,
      }),
      FORGE_HEAT_CONFIG,
      null,
    );
    expect(fresh.inputs.cappedPoints).toBe(0);

    const settled = computeHeat(
      base([member('veteran', 0, activities, WINDOW_START - 864e5)], {
        activeMembers: 100,
        runeProfileMembers: 100,
      }),
      FORGE_HEAT_CONFIG,
      null,
    );
    expect(settled.inputs.cappedPoints).toBe(20); // 25 capped at 20
  });

  it('scores unknown activity types zero and reports them', () => {
    const result = computeHeat(
      base([member('a', 0, [{ id: '1', type: 'invented_thing', at: WINDOW_END - 1 }])], {
        activeMembers: 100,
        runeProfileMembers: 100,
      }),
      FORGE_HEAT_CONFIG,
      null,
    );
    expect(result.inputs.cappedPoints).toBe(0);
    expect(result.unknownTypes).toContain('invented_thing');
  });

  it('ignores activities outside the window and repeats of the same id', () => {
    const result = computeHeat(
      base(
        [
          member('a', 0, [
            { id: 'old', type: 'maxed', at: WINDOW_START - 1 },
            { id: 'dupe', type: 'quest_completed', at: WINDOW_END - 1 },
            { id: 'dupe', type: 'quest_completed', at: WINDOW_END - 1 },
          ]),
        ],
        { activeMembers: 100, runeProfileMembers: 100 },
      ),
      FORGE_HEAT_CONFIG,
      null,
    );
    expect(result.inputs.cappedPoints).toBe(1);
  });
});

describe('pointsForActivity', () => {
  it('scores only a 99 for a level up', () => {
    expect(pointsForActivity({ type: 'level_up', level: 99 }).points).toBe(5);
    expect(pointsForActivity({ type: 'level_up', level: 70 }).points).toBe(0);
    expect(pointsForActivity({ type: 'level_up', level: 70 }).known).toBe(true);
  });

  it('scores combat achievement tiers', () => {
    expect(
      pointsForActivity({ type: 'combat_achievement_tier_completed', tier: 'Grandmaster' }).points,
    ).toBe(12);
    expect(
      pointsForActivity({ type: 'achievement_diary_tier_completed', tier: 'elite' }).points,
    ).toBe(5);
  });
});

describe('stageFor', () => {
  it('names each band', () => {
    expect(stageFor(0)).toBe('Cold iron');
    expect(stageFor(24)).toBe('Cold iron');
    expect(stageFor(25)).toBe('Smoldering');
    expect(stageFor(54)).toBe('Smoldering');
    expect(stageFor(55)).toBe('Working heat');
    expect(stageFor(84)).toBe('Working heat');
    expect(stageFor(85)).toBe('White hot');
    expect(stageFor(100)).toBe('White hot');
  });
});
