/** JSON, error, success and redirect Response builders used by index.js and every route file. */

/**
 * Create a JSON response
 * @param {any} data - Response data
 * @param {number} status - HTTP status code
 * @param {object} headers - Additional headers
 * @returns {Response} JSON response with the given status and merged headers
 */
export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
  });
}

/**
 * Create an error response
 * @param {string} message - Error message
 * @param {number} status - HTTP status code
 * @param {object} headers - Additional headers
 * @returns {Response} JSON response of the form `{ error: message }`
 */
export function error(message, status = 400, headers = {}) {
  return json({ error: message }, status, headers);
}

/**
 * Create a success response
 * @param {any} data - Optional additional data
 * @param {object} headers - Additional headers
 * @returns {Response} JSON response of the form `{ success: true, ...data }` with status 200
 */
export function success(data = {}, headers = {}) {
  return json({ success: true, ...data }, 200, headers);
}

/**
 * Create a redirect response
 * @param {string} url - Redirect URL
 * @param {number} status - HTTP status code (302 or 301)
 * @returns {Response} Empty response with the `Location` header set
 */
export function redirect(url, status = 302) {
  return new Response(null, {
    status,
    headers: { Location: url },
  });
}
