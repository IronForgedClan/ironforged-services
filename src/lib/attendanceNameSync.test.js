/**
 * Unit tests for lib/attendanceNameSync.js: paging the WOM group name-change feed and turning it
 * into attendance renames.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildProposalsFromFeed, fetchGroupNameChanges } from './attendanceNameSync.js';
import { resetWomForTests } from './wom.js';

/**
 * @param {number} id
 * @param {number} playerId
 * @param {string} oldName
 * @param {string} newName
 * @param {string} current
 */
const change = (id, playerId, oldName, newName, current) => ({
  id,
  playerId,
  oldName,
  newName,
  status: 'approved',
  player: { displayName: current },
});

/** @param {Array<Array<object>>} pages */
function stubPages(pages) {
  const fetchMock = vi.fn(async (url) => {
    const offset = Number(new URL(url).searchParams.get('offset')) || 0;
    return new Response(JSON.stringify(pages[offset / 50] || []), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetWomForTests();
});

describe('fetchGroupNameChanges', () => {
  it('stops at the last handled change in one request', async () => {
    const full = Array.from({ length: 50 }, (_, i) =>
      change(200 - i, i, `o${i}`, `n${i}`, `n${i}`),
    );
    const fetchMock = stubPages([full, full]);
    const feed = await fetchGroupNameChanges({}, { sinceId: 190, maxPages: 4 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(feed.changes.map((c) => c.id)).toEqual([
      200, 199, 198, 197, 196, 195, 194, 193, 192, 191,
    ]);
  });

  it('never reads more than maxPages', async () => {
    const full = Array.from({ length: 50 }, (_, i) =>
      change(1000 - i, i, `o${i}`, `n${i}`, `n${i}`),
    );
    const fetchMock = stubPages([full, full, full, full, full]);
    await fetchGroupNameChanges({}, { maxPages: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('buildProposalsFromFeed', () => {
  const attendance = {
    nameCounts: new Map([
      ['alpha', { display: 'Alpha', count: 3 }],
      ['beta', { display: 'Beta', count: 2 }],
    ]),
    hostCounts: new Map([['alpha', { display: 'Alpha', count: 1 }]]),
    presentKeys: new Set(['alpha', 'beta']),
  };

  it('maps every old name in a chain to the current name', () => {
    const proposals = buildProposalsFromFeed(
      [change(2, 7, 'Beta', 'Gamma', 'Gamma'), change(1, 7, 'Alpha', 'Beta', 'Gamma')].map((c) => ({
        ...c,
        current: c.player.displayName,
      })),
      attendance,
    );
    expect(proposals.map((p) => [p.old_name, p.new_name, p.name_rows, p.host_rows])).toEqual([
      ['Alpha', 'Gamma', 3, 1],
      ['Beta', 'Gamma', 2, 0],
    ]);
  });

  it('skips names that are not in attendance', () => {
    const proposals = buildProposalsFromFeed(
      [{ id: 1, playerId: 1, oldName: 'Nobody', newName: 'Someone', current: 'Someone' }],
      attendance,
    );
    expect(proposals).toEqual([]);
  });
});
