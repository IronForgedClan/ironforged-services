/**
 * RuneProfile public API client (https://api.runeprofile.com/v1).
 * Spec-verified shapes — see ReinhardtR/runeprofile OpenAPI + local reference notes.
 *
 * Always proxy through ironforged-services so User-Agent + optional X-API-Key are applied
 * (browsers cannot set User-Agent).
 */

export const RUNEPROFILE_BASE = 'https://api.runeprofile.com/v1';

/** Default Iron Forged clan name on RuneProfile. */
export const IRON_FORGED_CLAN_NAME = 'Iron Forged';

export class RuneProfileError extends Error {
  /**
   * @param {number} status
   * @param {{ error?: string, code?: string }|null} body
   * @param {string} url
   */
  constructor(status, body, url) {
    super(body?.error || `RuneProfile ${status} on ${url}`);
    this.name = 'RuneProfileError';
    this.status = status;
    this.code = body?.code || String(status);
    this.url = url;
  }

  get isNotFound() {
    return this.status === 404;
  }

  get isRateLimit() {
    return this.status === 429;
  }
}

const seg = (value) => encodeURIComponent(String(value));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} [opts]
 * @param {string} [opts.apiKey]
 * @param {string} [opts.userAgent]
 * @param {typeof fetch} [opts.fetch]
 * @param {number} [opts.cacheTtlMs]
 * @param {number} [opts.maxRetries]
 */
export function createRuneProfileClient({
  apiKey,
  userAgent = 'ironforged-services (@ironforged)',
  fetch: fetchImpl = globalThis.fetch,
  cacheTtlMs = 60_000,
  maxRetries = 3,
} = {}) {
  /** @type {Map<string, { expires: number, promise: Promise<any> }>} */
  const cache = new Map();

  /**
   * @param {string} path
   * @param {Record<string, unknown>} [query]
   */
  async function raw(path, query) {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(query || {})) {
      if (value === undefined || value === null || value === '') continue;
      qs.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }
    const url = `${RUNEPROFILE_BASE}${path}${qs.size ? `?${qs}` : ''}`;

    const hit = cache.get(url);
    if (hit && hit.expires > Date.now()) return hit.promise;

    const promise = (async () => {
      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const res = await fetchImpl(url, {
          headers: {
            Accept: 'application/json',
            'User-Agent': userAgent,
            ...(apiKey ? { 'X-API-Key': apiKey } : {}),
          },
        });

        if (res.ok) return res.json();

        const body = await res.json().catch(() => null);
        if (res.status !== 429 && res.status < 500) {
          throw new RuneProfileError(res.status, body, url);
        }

        const retryAfter = Number(res.headers.get('retry-after'));
        const backoff =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : Math.min(2 ** attempt * 1000, 30_000) + Math.random() * 300;

        lastErr = new RuneProfileError(res.status, body, url);
        if (attempt < maxRetries) await sleep(backoff);
      }
      throw lastErr;
    })();

    cache.set(url, { expires: Date.now() + cacheTtlMs, promise });
    promise.catch(() => cache.delete(url));
    return promise;
  }

  return {
    raw,
    clearCache: () => cache.clear(),

    accounts: {
      summary: (username) => raw(`/accounts/${seg(username)}`),
      skills: (username) => raw(`/accounts/${seg(username)}/skills`).then((r) => r.data),
      quests: (username) => raw(`/accounts/${seg(username)}/quests`).then((r) => r.data),
      achievementDiaries: (username) =>
        raw(`/accounts/${seg(username)}/achievement-diaries`).then((r) => r.data),
      combatAchievements: (username) =>
        raw(`/accounts/${seg(username)}/combat-achievements`).then((r) => r.data),
      combatAchievementTasks: (username) =>
        raw(`/accounts/${seg(username)}/combat-achievements/tasks`),
      collectionLog: (username) => raw(`/accounts/${seg(username)}/collection-log`),
      collectionLogTab: (username, tab) =>
        raw(`/accounts/${seg(username)}/collection-log/${seg(tab)}`),
      collectionLogPage: (username, tab, page) =>
        raw(`/accounts/${seg(username)}/collection-log/${seg(tab)}/${seg(page)}`),
      activities: (username, query = {}) =>
        raw(`/accounts/${seg(username)}/activities`, query),
      full: (username) => raw(`/accounts/${seg(username)}/full`),
    },

    clans: {
      info: (name, query = {}) => raw(`/clans/${seg(name)}`, query),
      activities: (name, query = {}) => raw(`/clans/${seg(name)}/activities`, query),
    },
  };
}

/**
 * Build a client from the Worker env (optional RUNEPROFILE_API_KEY).
 *
 * @param {Record<string, any>} env
 */
export function runeProfileFromEnv(env) {
  const apiKey = env?.RUNEPROFILE_API_KEY ? String(env.RUNEPROFILE_API_KEY) : undefined;
  // Without an API key, RuneProfile is ~30 req/min — keep isolate hits longer.
  return createRuneProfileClient({
    apiKey,
    userAgent: 'ironforged-services (@ironforged)',
    cacheTtlMs: apiKey ? 60_000 : 5 * 60_000,
  });
}
