/**
 * Unit tests for lib/seshAuthorMap.js: resolving sesh event hosts' Discord ids to clan names.
 */
import { describe, expect, it } from 'vitest';
import { applyAuthorName, buildSeshAuthorMap, normalizeSeshDiscordIds } from './seshAuthorMap.js';

describe('applyAuthorName', () => {
  it('skips empty ids and names', () => {
    const map = {};
    applyAuthorName(map, '', 'Bob');
    applyAuthorName(map, '111', '  ');
    applyAuthorName(map, null, 'Bob');
    expect(map).toEqual({});
  });

  it('trims and writes a name', () => {
    const map = {};
    applyAuthorName(map, ' 111 ', '  Bob  ');
    expect(map['111']).toBe('Bob');
  });
});

describe('buildSeshAuthorMap', () => {
  it('prefers clan / IF RSN over Discord names and curated overrides', () => {
    const map = buildSeshAuthorMap({
      users: [
        { discord_id: '111', username: 'discuser', global_name: 'Discord Nick', rsn: null },
        { discord_id: '222', username: 'other', global_name: 'Other', rsn: 'StaleRsn' },
      ],
      clanMembers: [{ discord_id: '111', rsn: 'ClanRsn' }],
      ironforgedMembers: [{ discord_id: '222', nickname: 'IfRsn' }],
      overrides: [{ discord_id: '111', display_name: 'Override Nick' }],
    });

    expect(map['111']).toBe('ClanRsn');
    expect(map['222']).toBe('IfRsn');
  });

  it('uses users.rsn when no clan / IF row exists', () => {
    const map = buildSeshAuthorMap({
      users: [{ discord_id: '333', username: 'x', global_name: 'X', rsn: 'UserRsn' }],
    });
    expect(map['333']).toBe('UserRsn');
  });

  it('falls back to curated override, then Discord name, never a raw id', () => {
    const map = buildSeshAuthorMap({
      users: [{ discord_id: '444', username: 'fallback', global_name: '', rsn: '' }],
      overrides: [{ discord_id: '555', display_name: 'Laviras' }],
    });
    expect(map['444']).toBe('fallback');
    expect(map['555']).toBe('Laviras');
    expect(Object.values(map).some((name) => /^\d{15,}$/.test(name))).toBe(false);
  });
});

describe('normalizeSeshDiscordIds', () => {
  it('trims, drops empties, and dedupes', () => {
    expect(normalizeSeshDiscordIds([' 111 ', '', '111', null, '222'])).toEqual(['111', '222']);
  });
});
