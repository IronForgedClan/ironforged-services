/**
 * OSRS item names and icons for Delve tiles, from the OSRS Wiki, kept on our side.
 * Called by routes/delve.js (item search and the icon mirror).
 *
 * Third-party budget (.claude/rules/external-apis.md): the item list is one request to the Wiki's
 * `/mapping` endpoint per 7 days (cached in D1, trimmed to id/name/icon). Each icon image is fetched
 * from the Wiki at most once ever: it's stored in R2 under `delve-icons/<id>.png` and served from
 * there. Members never load anything from the Wiki directly.
 */
import { getCachedJson, setCachedJson } from './d1JsonCache.js';

const MAPPING_URL = 'https://prices.runescape.wiki/api/v1/osrs/mapping';
const IMAGE_BASE = 'https://oldschool.runescape.wiki/images/';
const MAPPING_KEY = 'osrs_items.mapping.v1';
const MAPPING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// The Wiki asks API users for a descriptive User-Agent.
const HEADERS = {
  'User-Agent': 'IronForged clan site (ironforged-services) - Delve Bingo tile icons',
};

/**
 * The trimmed item list `[{ id, name, icon }]`, from D1 when fresh, else the Wiki. On a Wiki failure
 * a stale copy is served rather than an error.
 *
 * @param {object} env
 * @returns {Promise<Array<{ id: number, name: string, icon: string }>>}
 */
export async function getItemMapping(env) {
  const db = env.EVENT_TRACK_DB;
  const fresh = await getCachedJson(db, MAPPING_KEY, MAPPING_TTL_MS);
  if (fresh?.data?.length) return fresh.data;
  try {
    const res = await fetch(MAPPING_URL, { headers: HEADERS });
    if (!res.ok) throw new Error(`mapping http ${res.status}`);
    const raw = await res.json();
    const items = (Array.isArray(raw) ? raw : [])
      .filter((i) => Number.isInteger(i?.id) && i?.name && i?.icon)
      .map((i) => ({ id: i.id, name: String(i.name), icon: String(i.icon) }));
    if (!items.length) throw new Error('mapping empty');
    await setCachedJson(db, MAPPING_KEY, items);
    return items;
  } catch (err) {
    const stale = await getCachedJson(db, MAPPING_KEY, Infinity);
    if (stale?.data?.length) return stale.data;
    throw err;
  }
}

/**
 * Up to `limit` items whose name contains `q` (case-insensitive), names starting with `q` first.
 *
 * @param {Array<{ id: number, name: string }>} items
 * @param {string} q
 * @param {number} [limit]
 */
export function searchItems(items, q, limit = 20) {
  const needle = String(q || '')
    .trim()
    .toLowerCase();
  if (needle.length < 2) return [];
  const starts = [];
  const contains = [];
  for (const i of items) {
    const name = i.name.toLowerCase();
    if (name.startsWith(needle)) starts.push(i);
    else if (name.includes(needle)) contains.push(i);
    if (starts.length >= limit) break;
  }
  return [...starts, ...contains].slice(0, limit).map(({ id, name }) => ({ id, name }));
}

/**
 * Icon bytes for an item id: from R2, or fetched from the Wiki once and stored. Only ids in the item
 * list are accepted, so this can't be used to fetch arbitrary URLs or fill the bucket.
 *
 * @param {object} env
 * @param {number} itemId
 * @returns {Promise<{ body: ArrayBuffer, type: string } | null>} null for an unknown item
 */
export async function getItemIcon(env, itemId) {
  const key = `delve-icons/${itemId}.png`;
  const bucket = env.SUBMISSIONS_BUCKET;
  const stored = await bucket?.get(key);
  if (stored)
    return {
      body: await stored.arrayBuffer(),
      type: stored.httpMetadata?.contentType || 'image/png',
    };

  const item = (await getItemMapping(env)).find((i) => i.id === itemId);
  if (!item) return null;
  const res = await fetch(IMAGE_BASE + encodeURIComponent(item.icon.replace(/ /g, '_')), {
    headers: HEADERS,
  });
  if (!res.ok) throw new Error(`icon http ${res.status}`);
  const type = String(res.headers.get('content-type') || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  // Served from our own origin, so only plain raster images are kept.
  if (!['image/png', 'image/gif', 'image/webp', 'image/jpeg'].includes(type))
    throw new Error('icon is not an image');
  const body = await res.arrayBuffer();
  await bucket?.put(key, body, { httpMetadata: { contentType: type } });
  return { body, type };
}
