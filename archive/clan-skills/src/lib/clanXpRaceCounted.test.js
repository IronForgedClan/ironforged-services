/**
 * Unit tests for computeCountedMerge in lib/clanXpRace.js: the XP race counts gains toward 99 and
 * freezes a skill once the clan reaches it.
 */

import { describe, expect, it } from 'vitest';
import { computeCountedMerge, XP_RACE_SKILLS } from './clanXpRace.js';

const CAP = 1000;

/**
 * @param {string} rsn
 * @param {Record<string, number>} skills
 */
function rawEntry(rsn, skills) {
  return { rsn, skills };
}

describe('computeCountedMerge', () => {
  it('credits raw gains toward 99 while under the cap', () => {
    const previous = [];
    const next = new Map([
      ['alice', rawEntry('Alice', { attack: 400 })],
      ['bob', rawEntry('Bob', { attack: 300 })],
    ]);
    const { rows, frozenSkills } = computeCountedMerge(previous, next, CAP);
    const byKey = Object.fromEntries(rows.map((row) => [row.rsnKey, row]));
    expect(byKey.alice.counted.attack).toBe(400);
    expect(byKey.bob.counted.attack).toBe(300);
    expect(frozenSkills.includes('attack')).toBe(false);
  });

  it('freezes a skill once clan counted hits 99 and ignores later gains', () => {
    const previous = [
      {
        rsnKey: 'alice',
        rsn: 'Alice',
        raw: { attack: 600 },
        counted: { attack: 600 },
      },
      {
        rsnKey: 'bob',
        rsn: 'Bob',
        raw: { attack: 400 },
        counted: { attack: 400 },
      },
    ];
    const next = new Map([
      ['alice', rawEntry('Alice', { attack: 900 })],
      ['bob', rawEntry('Bob', { attack: 800 })],
    ]);
    const { rows, frozenSkills } = computeCountedMerge(previous, next, CAP);
    const byKey = Object.fromEntries(rows.map((row) => [row.rsnKey, row]));
    expect(byKey.alice.counted.attack).toBe(600);
    expect(byKey.bob.counted.attack).toBe(400);
    expect(byKey.alice.raw.attack).toBe(900);
    expect(frozenSkills.includes('attack')).toBe(true);
  });

  it('proportionally fills only the remaining XP when crossing 99', () => {
    const previous = [
      {
        rsnKey: 'alice',
        rsn: 'Alice',
        raw: { attack: 700 },
        counted: { attack: 700 },
      },
      {
        rsnKey: 'bob',
        rsn: 'Bob',
        raw: { attack: 200 },
        counted: { attack: 200 },
      },
    ];
    const next = new Map([
      ['alice', rawEntry('Alice', { attack: 900 })],
      ['bob', rawEntry('Bob', { attack: 400 })],
    ]);
    const { rows, frozenSkills } = computeCountedMerge(previous, next, CAP);
    const byKey = Object.fromEntries(rows.map((row) => [row.rsnKey, row]));
    expect(byKey.alice.counted.attack + byKey.bob.counted.attack).toBe(CAP);
    expect(byKey.alice.counted.attack).toBe(750);
    expect(byKey.bob.counted.attack).toBe(250);
    expect(frozenSkills.includes('attack')).toBe(true);
  });

  it('does not credit members missing from the latest WOM pull', () => {
    const previous = [
      {
        rsnKey: 'alice',
        rsn: 'Alice',
        raw: { attack: 100 },
        counted: { attack: 100 },
      },
      {
        rsnKey: 'bob',
        rsn: 'Bob',
        raw: { attack: 100 },
        counted: { attack: 100 },
      },
    ];
    const next = new Map([['alice', rawEntry('Alice', { attack: 500 })]]);
    const { rows } = computeCountedMerge(previous, next, CAP);
    const byKey = Object.fromEntries(rows.map((row) => [row.rsnKey, row]));
    expect(byKey.alice.counted.attack).toBe(500);
    expect(byKey.bob.counted.attack).toBe(100);
  });

  it('covers every tracked skill key', () => {
    expect(XP_RACE_SKILLS.includes('sailing')).toBe(true);
    expect(XP_RACE_SKILLS.length).toBeGreaterThanOrEqual(23);
  });
});
