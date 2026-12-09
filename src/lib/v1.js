/**
 * Shared pieces of the read-only /v1 bot API: error envelope, list envelope, opaque cursors,
 * limit/date parsing, and the request -> client name map that metrics reads.
 */

import { json } from '../utils/response.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/** Thrown by parsers and handlers; the router turns it into the error envelope. */
export class V1Error extends Error {
  /** @param {string} code @param {string} message @param {number} [status] */
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * @param {string} code - One of unauthorized, forbidden_scope, rate_limited, not_found,
 *   upstream_unavailable, bad_request, method_not_allowed.
 * @param {string} message
 * @param {number} status
 * @param {Record<string, string>} [headers]
 * @returns {Response} `{ error: { code, message } }`
 */
export function v1Error(code, message, status, headers = {}) {
  return json({ error: { code, message } }, status, headers);
}

/**
 * @param {unknown[]} rows
 * @param {string|null} [nextCursor]
 * @returns {Response} `{ data, next_cursor }`
 */
export function v1List(rows, nextCursor = null) {
  return json({ data: rows, next_cursor: nextCursor });
}

/** @param {Uint8Array} bytes */
const b64u = (bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/**
 * @param {{ route: string } & Record<string, unknown>} obj - `route` names the list it pages.
 * @returns {string} Opaque base64url token.
 */
export function encodeCursor(obj) {
  return b64u(new TextEncoder().encode(JSON.stringify(obj)));
}

/**
 * @param {string} s
 * @param {string} route - Must equal the `route` the cursor was issued for.
 * @returns {Record<string, any>}
 * @throws {V1Error} bad_request on garbage or a cursor from another route.
 */
export function decodeCursor(s, route) {
  let obj;
  try {
    const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
    obj = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
  } catch {
    throw new V1Error('bad_request', 'Invalid cursor');
  }
  if (!obj || typeof obj !== 'object' || obj.route !== route) {
    throw new V1Error('bad_request', 'Invalid cursor');
  }
  return obj;
}

/**
 * @param {string|null} param - Raw `limit` query value.
 * @returns {number} 50 when absent, clamped to 200.
 * @throws {V1Error} bad_request unless a positive integer.
 */
export function parseLimit(param) {
  if (param === null || param === undefined || param === '') return DEFAULT_LIMIT;
  if (!/^\d+$/.test(param) || Number(param) < 1) {
    throw new V1Error('bad_request', 'limit must be a positive integer');
  }
  return Math.min(Number(param), MAX_LIMIT);
}

/**
 * @param {string|null} param - Raw query value, e.g. `2026-12-01` or `2026-12-01T10:00:00Z`.
 * @param {string} name - Parameter name for the error message.
 * @returns {string|null} ISO 8601 UTC, or null when absent.
 * @throws {V1Error} bad_request on anything that is not an ISO date.
 */
export function parseIsoDate(param, name) {
  if (param === null || param === undefined || param === '') return null;
  const ms = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(param)
    ? Date.parse(param)
    : NaN;
  // Date.parse rolls 2026-02-31 over to March; the calendar day must survive a round trip.
  const [y, m, d] = param.slice(0, 10).split('-').map(Number);
  const real = new Date(Date.UTC(y, m - 1, d));
  const calendarOk =
    real.getUTCFullYear() === y && real.getUTCMonth() === m - 1 && real.getUTCDate() === d;
  if (Number.isNaN(ms) || !calendarOk)
    throw new V1Error('bad_request', `${name} must be an ISO 8601 date`);
  return new Date(ms).toISOString();
}

/** Request -> client name, set by the gate so index.js can tag the request metric. */
const clientNames = new WeakMap();

/** @param {Request} request @param {string} name */
export function setRequestClient(request, name) {
  clientNames.set(request, name);
}

/** @param {Request} request @returns {string} '' when the request never authenticated. */
export function getRequestClient(request) {
  return clientNames.get(request) ?? '';
}

/**
 * Pages an in-memory list with an offset cursor. The sources behind these lists (sheet, feed,
 * grouped attendance) are small and cached, so the whole list is read and sliced per request.
 *
 * @param {unknown[]} rows
 * @param {URL} url - Reads `limit` and `cursor`.
 * @param {string} route - Cursor namespace, e.g. `applicants`.
 * @returns {Response} `{ data, next_cursor }`
 * @throws {V1Error} bad_request on a bad limit or cursor.
 */
export function pagedList(rows, url, route) {
  const limit = parseLimit(url.searchParams.get('limit'));
  const raw = url.searchParams.get('cursor');
  const offset = raw ? Number(decodeCursor(raw, route).offset) : 0;
  if (!Number.isInteger(offset) || offset < 0) throw new V1Error('bad_request', 'Invalid cursor');
  const end = offset + limit;
  return v1List(
    rows.slice(offset, end),
    end < rows.length ? encodeCursor({ route, offset: end }) : null,
  );
}
