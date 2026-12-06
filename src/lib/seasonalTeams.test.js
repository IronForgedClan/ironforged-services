/**
 * Unit tests for lib/seasonalTeams.js: member, colour and team normalisation for the roster the
 * plugin reads.
 */
import { describe, expect, it } from 'vitest';
import { MAX_TEAMS, normalizeColor, normalizeMember, normalizeTeams } from './seasonalTeams.js';

describe('normalizeMember', () => {
  it('accepts the three shapes the plugin contract allows', () => {
    expect(normalizeMember('Alice')).toBe('Alice');
    expect(normalizeMember({ rsn: 'Bob' })).toBe('Bob');
    expect(normalizeMember({ name: 'Carol' })).toBe('Carol');
  });

  it('trims and drops entries with no usable name', () => {
    expect(normalizeMember('  Dave  ')).toBe('Dave');
    expect(normalizeMember('   ')).toBeNull();
    expect(normalizeMember({})).toBeNull();
    expect(normalizeMember(null)).toBeNull();
    expect(normalizeMember(42)).toBeNull();
  });
});

describe('normalizeColor', () => {
  it('accepts #RRGGBB only', () => {
    expect(normalizeColor('#C45C26')).toBe('#C45C26');
    expect(normalizeColor('#abcdef')).toBe('#abcdef');
  });

  it('rejects anything the plugin cannot render', () => {
    expect(normalizeColor('#FFF')).toBeNull();
    expect(normalizeColor('red')).toBeNull();
    expect(normalizeColor('C45C26')).toBeNull();
    expect(normalizeColor('')).toBeNull();
    expect(normalizeColor(null)).toBeNull();
  });
});

describe('normalizeTeams', () => {
  it('assigns slots by array order when omitted', () => {
    const { teams, errors } = normalizeTeams([{ name: 'Copper' }, { name: 'Steel' }]);
    expect(errors).toEqual([]);
    expect(teams.map((t) => t.slot)).toEqual([1, 2]);
  });

  it('honours explicit slots and returns them sorted', () => {
    const { teams } = normalizeTeams([
      { slot: 3, name: 'C' },
      { slot: 1, name: 'A' },
    ]);
    expect(teams.map((t) => t.slot)).toEqual([1, 3]);
    expect(teams[0].name).toBe('A');
  });

  it('accepts members and players, normalizing mixed entry shapes', () => {
    const { teams } = normalizeTeams([
      { members: ['Alice', { rsn: 'Bob' }, { name: 'Carol' }, '  '] },
    ]);
    expect(teams[0].members).toEqual(['Alice', 'Bob', 'Carol']);
    const viaPlayers = normalizeTeams([{ players: ['Dave'] }]);
    expect(viaPlayers.teams[0].members).toEqual(['Dave']);
  });

  it('accepts exactly the plugin cap', () => {
    const atCap = Array.from({ length: MAX_TEAMS }, (_, i) => ({ name: `T${i}` }));
    const { teams, errors } = normalizeTeams(atCap);
    expect(errors).toEqual([]);
    expect(teams).toHaveLength(MAX_TEAMS);
  });

  it('rejects more teams than the plugin cap rather than truncating', () => {
    const tooMany = Array.from({ length: MAX_TEAMS + 1 }, (_, i) => ({ name: `T${i}` }));
    const { teams, errors } = normalizeTeams(tooMany);
    expect(teams).toEqual([]);
    // Derived from MAX_TEAMS so the assertion cannot drift from the constant again.
    expect(errors[0]).toMatch(new RegExp(`exceeds the ${MAX_TEAMS}-team plugin cap`));
  });

  it('rejects duplicate and out-of-range slots', () => {
    const range = new RegExp(`must be an integer 1-${MAX_TEAMS}`);
    expect(normalizeTeams([{ slot: 1 }, { slot: 1 }]).errors[0]).toMatch(/used more than once/);
    expect(normalizeTeams([{ slot: 0 }]).errors[0]).toMatch(range);
    // MAX_TEAMS is the last valid slot; the next one up must be rejected.
    expect(normalizeTeams([{ slot: MAX_TEAMS }]).errors).toEqual([]);
    expect(normalizeTeams([{ slot: MAX_TEAMS + 1 }]).errors[0]).toMatch(range);
  });

  it('rejects a malformed colour instead of silently dropping it', () => {
    expect(normalizeTeams([{ name: 'A', color: 'blue' }]).errors[0]).toMatch(/must be #RRGGBB/);
    // An absent colour is fine — the plugin falls back to its own palette.
    expect(normalizeTeams([{ name: 'A' }]).errors).toEqual([]);
    expect(normalizeTeams([{ name: 'A', color: '' }]).errors).toEqual([]);
  });

  it('preserves duplicate RSNs across teams so the plugin can flag the conflict', () => {
    const { teams } = normalizeTeams([{ members: ['Alice'] }, { members: ['Alice'] }]);
    expect(teams[0].members).toEqual(['Alice']);
    expect(teams[1].members).toEqual(['Alice']);
  });

  it('rejects a non-array teams payload', () => {
    expect(normalizeTeams(null).errors).toEqual(['teams must be an array']);
    expect(normalizeTeams({}).errors).toEqual(['teams must be an array']);
  });
});
