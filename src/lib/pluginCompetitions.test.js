/**
 * Unit tests for lib/pluginCompetitions.js: which WOM competitions the plugin sees, and their shape.
 */
import { describe, expect, it } from 'vitest';
import {
  getPluginCompetitions,
  isSpotlightTitle,
  pickActiveSpotlights,
  pickLastEnded,
  shapeCompetition,
  spotlightKind,
} from './pluginCompetitions.js';

describe('isSpotlightTitle', () => {
  it('matches boss/skill of the day/week and their short forms', () => {
    for (const t of [
      'BOTW - Zulrah',
      'SOTW Woodcutting',
      'botd: Vardorvis',
      'Boss of the Day',
      'Skill of the Week: Mining',
    ]) {
      expect(isSpotlightTitle(t)).toBe(true);
    }
    for (const t of ['Bottle run', 'Clan XP race', '', null]) {
      expect(isSpotlightTitle(t)).toBe(false);
    }
  });
});

describe('pickActiveSpotlights', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  it('keeps running spotlights, newest first', () => {
    const list = [
      {
        id: 1,
        title: 'SOTW Woodcutting',
        startsAt: '2026-12-14T00:00:00Z',
        endsAt: '2026-12-21T00:00:00Z',
      },
      {
        id: 2,
        title: 'BOTD Vardorvis',
        startsAt: '2026-12-18T01:00:00Z',
        endsAt: '2026-12-19T01:00:00Z',
      },
      {
        id: 3,
        title: 'BOTW Zulrah',
        startsAt: '2026-12-01T00:00:00Z',
        endsAt: '2026-12-08T00:00:00Z',
      },
      {
        id: 4,
        title: 'Clan XP race',
        startsAt: '2026-12-14T00:00:00Z',
        endsAt: '2026-12-21T00:00:00Z',
      },
    ];
    expect(pickActiveSpotlights(list, now).map((c) => c.id)).toEqual([2, 1]);
    expect(pickActiveSpotlights(null, now)).toEqual([]);
  });
});

describe('shapeCompetition', () => {
  it('ranks everyone by gain', () => {
    const shaped = shapeCompetition({
      id: 77,
      title: 'BOTD Vardorvis',
      metric: 'vardorvis',
      startsAt: 'a',
      endsAt: 'b',
      participations: [
        { player: { displayName: 'Low' }, progress: { gained: 1 } },
        { player: { username: 'high' }, progress: { gained: 9 } },
        { player: {}, progress: { gained: 5 } },
      ],
    });
    expect(shaped.id).toBe(77);
    expect(shaped.standings).toEqual([
      { rsn: 'high', gained: 9 },
      { rsn: 'Low', gained: 1 },
    ]);
  });
});

describe('getPluginCompetitions', () => {
  it('answers disabled without calling WOM when switched off', async () => {
    expect(await getPluginCompetitions({ PLUGIN_COMPETITIONS: 'off' })).toEqual({ disabled: true });
  });
});

describe('pickLastEnded', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  it('keeps the latest finished competition of each kind from the last 8 days', () => {
    const list = [
      {
        id: 1,
        title: 'BOTD Vardorvis',
        startsAt: '2026-12-16T01:00:00Z',
        endsAt: '2026-12-17T01:00:00Z',
      },
      {
        id: 2,
        title: 'BOTD TzKal-Zuk',
        startsAt: '2026-12-17T01:00:00Z',
        endsAt: '2026-12-18T01:00:00Z',
      },
      {
        id: 3,
        title: 'BOTD CoX',
        startsAt: '2026-12-18T01:00:00Z',
        endsAt: '2026-12-19T01:00:00Z',
      },
      {
        id: 4,
        title: 'Skill of the Week: Mining',
        startsAt: '2026-12-06T00:00:00Z',
        endsAt: '2026-12-13T00:00:00Z',
      },
      {
        id: 5,
        title: 'BOTW Zulrah',
        startsAt: '2026-11-20T00:00:00Z',
        endsAt: '2026-11-27T00:00:00Z',
      },
    ];
    expect(pickLastEnded(list, now).map((c) => c.id)).toEqual([2, 4]);
  });

  it('names the kind from short and spelled-out titles', () => {
    expect(spotlightKind('botd - Vardorvis')).toBe('BOTD');
    expect(spotlightKind('Skill of the Week: Mining')).toBe('SOTW');
    expect(spotlightKind('Clan XP race')).toBeNull();
  });
});
