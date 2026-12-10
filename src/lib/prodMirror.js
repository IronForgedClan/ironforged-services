/**
 * Prod mirror status for the staging IF sync page: staging runs no crons, so it reads the
 * `ironforged_mirror` block from our own prod API /health instead (no third-party call).
 */

const PROD_HEALTH_URL = 'https://api.ironforged.gg/health';
const TIMEOUT_MS = 5000;
const CACHE_MS = 60_000;

let cache = null;

/** Clears the isolate cache (tests only). */
export function resetProdMirrorCache() {
  cache = null;
}

/**
 * Fetches prod's `upstreams.ironforged_mirror`, cached ~60 s per isolate.
 *
 * @returns {Promise<Record<string, any>|null>} null on any failure
 */
export async function getProdMirrorStatus() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  let value = null;
  try {
    const res = await fetch(PROD_HEALTH_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.ok) value = (await res.json())?.upstreams?.ironforged_mirror ?? null;
  } catch {
    value = null;
  }
  cache = { at: Date.now(), value };
  return value;
}
