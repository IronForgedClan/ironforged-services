/** JSON and error Response builders used by index.js and every route file. */

/**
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
 * @param {string} message - Error message
 * @param {number} status - HTTP status code
 * @param {object} headers - Additional headers
 * @returns {Response} JSON response of the form `{ error: message }`
 */
export function error(message, status = 400, headers = {}) {
  return json({ error: message }, status, headers);
}
