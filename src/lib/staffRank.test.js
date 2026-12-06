/**
 * Unit tests for lib/staffRank.js: admiral+ and brigadier+ rank matching.
 */
import { describe, expect, it } from 'vitest';
import {
  ADMIRAL_PLUS_ROLE_IDENTIFIERS,
  hasBrigadierPlusRank,
  hasAdmiralPlusRank,
  roleIsAdmiralPlus,
} from './staffRank.js';

describe('staffRank admiral+ identifiers', () => {
  it('includes admiral / marshal / owner variants', () => {
    expect(ADMIRAL_PLUS_ROLE_IDENTIFIERS.has('admiral')).toBe(true);
    expect(ADMIRAL_PLUS_ROLE_IDENTIFIERS.has('admirals')).toBe(true);
    expect(ADMIRAL_PLUS_ROLE_IDENTIFIERS.has('marshal')).toBe(true);
    expect(ADMIRAL_PLUS_ROLE_IDENTIFIERS.has('owners')).toBe(true);
    expect(ADMIRAL_PLUS_ROLE_IDENTIFIERS.has('staff')).toBe(false);
    expect(ADMIRAL_PLUS_ROLE_IDENTIFIERS.has('brigadier')).toBe(false);
  });
});

describe('roleIsAdmiralPlus / hasAdmiralPlusRank', () => {
  it('matches role id or name case-insensitively', () => {
    expect(roleIsAdmiralPlus({ id: 'Admirals', name: 'Admirals' })).toBe(true);
    expect(roleIsAdmiralPlus({ id: 'x', name: 'Marshal' })).toBe(true);
    expect(roleIsAdmiralPlus({ id: 'staff', name: 'Staff' })).toBe(false);
  });

  it('returns true when any assigned role is admiral+', () => {
    expect(
      hasAdmiralPlusRank([
        { id: 'staff', name: 'Staff' },
        { id: 'admiral', name: 'Admiral' },
      ]),
    ).toBe(true);
  });

  it('returns false for empty / non-admiral roles', () => {
    expect(hasAdmiralPlusRank([])).toBe(false);
    expect(hasAdmiralPlusRank([{ id: 'events', name: 'Events' }])).toBe(false);
  });
});

describe('hasBrigadierPlusRank', () => {
  it('counts brigadier and every rank above it, not staff', () => {
    expect(hasBrigadierPlusRank([{ id: 'brigadier', name: 'Brigadier' }])).toBe(true);
    expect(hasBrigadierPlusRank([{ id: 'x', name: 'Brigadiers' }])).toBe(true);
    expect(hasBrigadierPlusRank([{ id: 'admirals', name: 'Admirals' }])).toBe(true);
    expect(hasBrigadierPlusRank([{ id: 'owner', name: 'Owner' }])).toBe(true);
    expect(hasBrigadierPlusRank([{ id: 'staff', name: 'Staff' }])).toBe(false);
    expect(hasBrigadierPlusRank([])).toBe(false);
  });
});
