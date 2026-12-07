/**
 * OSRS item names and icons for Delve tiles, from the OSRS Wiki, kept on our side.
 * Called by routes/delve.js (item search and the icon mirror).
 *
 * Third-party budget (.claude/rules/external-apis.md): the item list is one request to the Wiki's
 * `/mapping` endpoint per 7 days (cached in D1, trimmed to id/name/icon). Each icon image is fetched
 * from the Wiki at most once ever: it's stored in R2 under `delve-icons/<id>.png` and served from
 * there. Members never load anything from the Wiki directly. Untradeable items (pets, tokkul, many
 * uniques) aren't in `/mapping`; for those, and only when a Delve task uses the id, the icon is found
 * once via Special:Lookup (one redirect plus at most three file tries) and stored the same way.
 */
import { getCachedJson, setCachedJson } from './d1JsonCache.js';

const MAPPING_URL = 'https://prices.runescape.wiki/api/v1/osrs/mapping';
const IMAGE_BASE = 'https://oldschool.runescape.wiki/images/';
const WIKI_PAGE = 'https://oldschool.runescape.wiki/w/';
const LOOKUP_URL = `${WIKI_PAGE}Special:Lookup?type=item&id=`;
const FILE_URL = `${WIKI_PAGE}Special:FilePath/`;
const IMAGE_TYPES = ['image/png', 'image/gif', 'image/webp', 'image/jpeg'];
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
 * Icon file names to try for the item page Special:Lookup redirected to. A `#Variant` anchor names the
 * variant's own file first ("Sled (unwaxed).png"); a numbered variant drops the title's trailing
 * qualifier ("Pharaoh's sceptre (discontinued)#(3)" → "Pharaoh's sceptre (3).png"). Anything that
 * isn't an item page on the Wiki (e.g. the search page for an unknown id) gives no names.
 *
 * @param {string | null | undefined} pageUrl
 * @returns {string[]}
 */
export function iconFileCandidates(pageUrl) {
  if (!pageUrl || !String(pageUrl).startsWith(WIKI_PAGE)) return [];
  const [rawTitle, rawVariant] = String(pageUrl).slice(WIKI_PAGE.length).split('#');
  const title = decodeURIComponent(rawTitle).replace(/_/g, ' ').trim();
  if (!title || title.includes(':') || title.includes('?')) return [];
  const variant = rawVariant ? decodeURIComponent(rawVariant).replace(/_/g, ' ').trim() : '';
  const names = [];
  if (variant.startsWith('(')) {
    names.push(`${title.replace(/\s*\([^)]*\)$/, '')} ${variant}.png`);
  } else if (variant) {
    names.push(`${title} (${variant}).png`, `${title} (${variant.toLowerCase()}).png`);
  }
  names.push(`${title}.png`);
  return [...new Set(names)];
}

/** Content type of an image response we're willing to store and serve, else null. */
function imageType(res) {
  const type = String(res.headers.get('content-type') || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return res.ok && IMAGE_TYPES.includes(type) ? type : null;
}

/**
 * Icon for an item that isn't in `/mapping`: Special:Lookup gives its page, then the first candidate
 * file that exists. null when the Wiki has no such item or no icon file matches.
 *
 * @param {number} itemId
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<{ body: ArrayBuffer, type: string } | null>}
 */
export async function fetchUnlistedIcon(itemId, fetchFn = fetch) {
  const lookup = await fetchFn(LOOKUP_URL + itemId, { headers: HEADERS, redirect: 'manual' });
  for (const name of iconFileCandidates(lookup.headers.get('location'))) {
    const res = await fetchFn(FILE_URL + encodeURIComponent(name.replace(/ /g, '_')), {
      headers: HEADERS,
    });
    const type = imageType(res);
    if (type) return { body: await res.arrayBuffer(), type };
  }
  return null;
}

/** Whether any Delve task uses this item id (the only unlisted ids the lookup fallback serves). */
async function usedByDelveTask(env, itemId) {
  const row = await env.EVENT_TRACK_DB?.prepare(
    'SELECT 1 FROM delve_tasks WHERE item_id = ? LIMIT 1',
  )
    .bind(itemId)
    .first();
  return Boolean(row);
}

/**
 * Icon bytes for an item id: from R2, or fetched from the Wiki once and stored. Only ids in the item
 * list or used by a Delve task are fetched, so this can't be used to fill the bucket with arbitrary ids.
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
  let icon = null;
  if (item) {
    const res = await fetch(IMAGE_BASE + encodeURIComponent(item.icon.replace(/ /g, '_')), {
      headers: HEADERS,
    });
    if (!res.ok) throw new Error(`icon http ${res.status}`);
    // Served from our own origin, so only plain raster images are kept.
    const type = imageType(res);
    if (!type) throw new Error('icon is not an image');
    icon = { body: await res.arrayBuffer(), type };
  } else if (await usedByDelveTask(env, itemId)) {
    icon = await fetchUnlistedIcon(itemId);
  }
  if (!icon) return null;
  await bucket?.put(key, icon.body, { httpMetadata: { contentType: icon.type } });
  return icon;
}
