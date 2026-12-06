/**
 * Iron Forged API client (mithril staging, runite production; Bearer token, 30 requests/minute
 * per route). Used by the mirror, attendance name sync, sign-ups, staff user admin and /health.
 * API docs: https://github.com/IronForgedClan/IronForgedAPI/blob/main/README.md
 */

const IRONFORGED_STAGING_BASE = 'https://mithril.ironforged.cc';
const IRONFORGED_PROD_BASE = 'https://runite.ironforged.cc';

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeRsnKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 ]/g, '')
    .trim();
}

/**
 * Resolve base URL + API key from worker env.
 * Production → runite + IRONFORGED_PROD_API_KEY.
 * Staging → runite + IRONFORGED_PROD_API_KEY (same clan SoT); falls back to mithril + DEV key.
 *
 * @param {Record<string, any>} env
 * @returns {{ baseUrl: string, apiKey: string|null, label: 'prod'|'staging' }}
 */
export function resolveIronforgedConfig(env) {
  const isProd = String(env?.ENVIRONMENT || '').toLowerCase() === 'production';
  const explicitBase = String(env?.IRONFORGED_API_BASE || '')
    .trim()
    .replace(/\/$/, '');
  const prodKey = String(env?.IRONFORGED_PROD_API_KEY || '').trim();
  const devKey = String(env?.IRONFORGED_DEV_API_KEY || '').trim();

  if (isProd) {
    if (prodKey) {
      return { baseUrl: explicitBase || IRONFORGED_PROD_BASE, apiKey: prodKey, label: 'prod' };
    }
    if (devKey) {
      return { baseUrl: explicitBase || IRONFORGED_STAGING_BASE, apiKey: devKey, label: 'staging' };
    }
    return { baseUrl: explicitBase || IRONFORGED_PROD_BASE, apiKey: null, label: 'prod' };
  }

  // Staging worker: prefer runite + PROD key (same clan SoT as production / mirrored D1).
  // Fall back to mithril + DEV key only when the prod key is absent.
  if (prodKey) {
    return { baseUrl: explicitBase || IRONFORGED_PROD_BASE, apiKey: prodKey, label: 'prod' };
  }
  if (devKey) {
    return { baseUrl: explicitBase || IRONFORGED_STAGING_BASE, apiKey: devKey, label: 'staging' };
  }
  return { baseUrl: explicitBase || IRONFORGED_PROD_BASE, apiKey: null, label: 'staging' };
}

/**
 * @typedef {object} IronforgedApiResult
 * @property {boolean} ok
 * @property {number} status
 * @property {any} data
 * @property {string|null} errorCode
 * @property {string|null} errorMessage
 * @property {string|null} requestId
 * @property {number|null} retryAfterSec
 */

/**
 * Quote JSON integers outside Number.MAX_SAFE_INTEGER so Discord snowflakes stay exact.
 * @param {string} text
 * @returns {string}
 */
function quoteUnsafeJsonIntegers(text) {
  return String(text || '').replace(
    /([:[,]\s*)(-?\d{16,})(\s*[,}\]])/g,
    (_, pre, digits, post) => `${pre}"${digits}"${post}`,
  );
}

/**
 * Authenticated GET against the Iron Forged API.
 *
 * @param {Record<string, any>} env
 * @param {string} path - Absolute path beginning with `/`
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<IronforgedApiResult>}
 */
export async function ironforgedGet(env, path, opts = {}) {
  const { baseUrl, apiKey } = resolveIronforgedConfig(env);
  const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  const headers = { Accept: 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: opts.signal || AbortSignal.timeout(12000),
    });
    let body = null;
    try {
      // Discord snowflakes exceed Number.MAX_SAFE_INTEGER; quote wide integers before JSON.parse.
      const text = await res.text();
      body = text ? JSON.parse(quoteUnsafeJsonIntegers(text)) : null;
    } catch {
      /* non-JSON */
    }
    const requestId = res.headers.get('X-Request-ID') || body?.meta?.request_id || null;
    const retryAfterRaw = res.headers.get('Retry-After');
    const retryAfterSec = retryAfterRaw != null ? Number(retryAfterRaw) : null;

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: body?.data ?? null,
        errorCode: body?.error?.code || (res.status === 429 ? 'rate_limited' : 'http_error'),
        errorMessage: body?.error?.message || `http ${res.status}`,
        requestId,
        retryAfterSec: Number.isFinite(retryAfterSec) ? retryAfterSec : null,
      };
    }

    return {
      ok: true,
      status: res.status,
      data: body?.data ?? body,
      errorCode: null,
      errorMessage: null,
      requestId,
      retryAfterSec: null,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      errorCode: err?.name === 'TimeoutError' ? 'timeout' : 'unreachable',
      errorMessage: err?.message || 'unreachable',
      requestId: null,
      retryAfterSec: null,
    };
  }
}

/**
 * Public /health probe (no Bearer required).
 *
 * @param {Record<string, any>} env
 * @returns {Promise<IronforgedApiResult>}
 */
export async function ironforgedHealth(env) {
  const { baseUrl } = resolveIronforgedConfig(env);
  const url = `${baseUrl}/health`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON */
    }
    return {
      ok: res.ok,
      status: res.status,
      data: body?.data ?? body,
      errorCode: res.ok ? null : body?.error?.code || 'http_error',
      errorMessage: res.ok ? null : body?.error?.message || `http ${res.status}`,
      requestId: res.headers.get('X-Request-ID') || body?.meta?.request_id || null,
      retryAfterSec: null,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      errorCode: err?.name === 'TimeoutError' ? 'timeout' : 'unreachable',
      errorMessage: err?.message || 'unreachable',
      requestId: null,
      retryAfterSec: null,
    };
  }
}
