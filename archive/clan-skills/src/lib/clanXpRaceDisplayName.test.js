/**
 * Unit tests for normalizeXpRaceDisplayName, the XP race's public name.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_XP_RACE_DISPLAY_NAME, normalizeXpRaceDisplayName } from './clanXpRace.js';

describe('normalizeXpRaceDisplayName', () => {
  it('defaults empty values', () => {
    expect(normalizeXpRaceDisplayName('')).toBe(DEFAULT_XP_RACE_DISPLAY_NAME);
    expect(normalizeXpRaceDisplayName(null)).toBe(DEFAULT_XP_RACE_DISPLAY_NAME);
  });

  it('trims and collapses whitespace', () => {
    expect(normalizeXpRaceDisplayName('  John   Ironforged  ')).toBe('John Ironforged');
  });

  it('caps length', () => {
    const long = 'A'.repeat(100);
    expect(normalizeXpRaceDisplayName(long)).toHaveLength(64);
  });
});
