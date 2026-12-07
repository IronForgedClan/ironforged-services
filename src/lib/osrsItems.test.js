/**
 * Unit tests for lib/osrsItems.js: the item picker search and the icon lookup for unlisted items.
 */
import { describe, expect, it } from 'vitest';
import { fetchUnlistedIcon, iconFileCandidates, searchItems } from './osrsItems.js';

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

describe('iconFileCandidates (Special:Lookup page → icon file names)', () => {
  it('tries the variant file, then the plain one', () => {
    expect(iconFileCandidates('https://oldschool.runescape.wiki/w/Sled#Unwaxed')).toEqual([
      'Sled (Unwaxed).png',
      'Sled (unwaxed).png',
      'Sled.png',
    ]);
  });
  it('decodes the title and drops a trailing qualifier before a numbered variant', () => {
    expect(
      iconFileCandidates(
        'https://oldschool.runescape.wiki/w/Pharaoh%27s_sceptre_(discontinued)#(3)',
      ),
    ).toContain("Pharaoh's sceptre (3).png");
  });
  it('refuses anything that is not an item page', () => {
    expect(
      iconFileCandidates('https://oldschool.runescape.wiki/w/Special:Search?search=x'),
    ).toEqual([]);
    expect(iconFileCandidates('https://example.com/w/Sled')).toEqual([]);
    expect(iconFileCandidates(null)).toEqual([]);
  });
});

describe('fetchUnlistedIcon', () => {
  const png = () =>
    new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } });

  it('follows Special:Lookup and returns the first icon file that exists', async () => {
    const calls = [];
    const fetchFn = async (url) => {
      calls.push(String(url));
      if (String(url).includes('Special:Lookup'))
        return new Response(null, {
          status: 302,
          headers: { location: 'https://oldschool.runescape.wiki/w/Sled#Unwaxed' },
        });
      return String(url).endsWith('Sled_(unwaxed).png')
        ? png()
        : new Response('nope', { status: 404 });
    };
    const icon = await fetchUnlistedIcon(4083, fetchFn);
    expect(icon?.type).toBe('image/png');
    expect(calls[0]).toContain('Special:Lookup?type=item&id=4083');
    expect(calls.at(-1)).toContain('Sled_(unwaxed).png');
  });

  it('returns null when the Wiki has no such item', async () => {
    const fetchFn = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://oldschool.runescape.wiki/w/Special:Search?search=1' },
      });
    expect(await fetchUnlistedIcon(9999999, fetchFn)).toBeNull();
  });
});
