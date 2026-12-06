/**
 * Unit tests for searchItems in lib/osrsItems.js (the item picker search).
 */
import { describe, expect, it } from 'vitest';
import { searchItems } from './osrsItems.js';

const items = [
  { id: 1735, name: 'Shears', icon: 'Shears.png' },
  { id: 1737, name: 'Wool', icon: 'Wool.png' },
  { id: 1759, name: 'Ball of wool', icon: 'Ball of wool.png' },
];

describe('searchItems', () => {
  it('puts names starting with the query first, then contains, case-insensitive', () => {
    expect(searchItems(items, 'wo').map((i) => i.name)).toEqual(['Wool', 'Ball of wool']);
    expect(searchItems(items, 'SHE')).toEqual([{ id: 1735, name: 'Shears' }]);
  });
  it('needs at least two characters', () => expect(searchItems(items, 'w')).toEqual([]));
});
