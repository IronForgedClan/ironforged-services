/**
 * Unit tests for lib/media.js: R2 media keys from stored values, legacy URLs and rank icon names.
 */
import { describe, expect, it } from 'vitest';
import { mediaKeyFromValue, mediaUrl, rankIconUrl } from './media.js';

const O = 'https://api.example';
describe('media keys', () => {
  it('passes keys through and extracts them from legacy URLs', () => {
    expect(mediaKeyFromValue('seasonal-drops/7/a.png')).toBe('seasonal-drops/7/a.png');
    expect(mediaKeyFromValue('https://imgs.x/seasonal-drops/7/a.png')).toBe(
      'seasonal-drops/7/a.png',
    );
    expect(mediaKeyFromValue('https://x/clan/homepage-slides/file/u.webp')).toBe(
      'homepage-slides/u.webp',
    );
    expect(mediaKeyFromValue('https://x/other/a.png')).toBeNull();
    expect(mediaKeyFromValue('/clan-slideshow/a.webp')).toBeNull();
    expect(mediaKeyFromValue('seasonal-drops/../x')).toBeNull();
    expect(mediaKeyFromValue(null)).toBeNull();
  });
  it('mediaUrl returns unknown values unchanged', () => {
    expect(mediaUrl(O, 'homepage-slides/a.png')).toBe(`${O}/media/homepage-slides/a.png`);
    expect(mediaUrl(O, '/clan-slideshow/a.webp')).toBe('/clan-slideshow/a.webp');
    expect(mediaUrl(O, null)).toBeNull();
  });
  it('rankIconUrl maps keys, filenames, legacy URLs and blanks under rank-icons/', () => {
    const want = `${O}/media/rank-icons/iron.png`;
    expect(rankIconUrl(O, 'rank-icons/iron.png', 'iron')).toBe(want);
    expect(rankIconUrl(O, 'iron.png', 'x')).toBe(want);
    expect(rankIconUrl(O, 'https://imgs.old/rank-icons/iron.png', 'x')).toBe(want);
    expect(rankIconUrl(O, '', 'iron')).toBe(want);
    expect(rankIconUrl(O, 'https://elsewhere/a.png', 'iron')).toBe('https://elsewhere/a.png');
  });
});
