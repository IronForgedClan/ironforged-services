/** CRONS_ENABLED and MAINTENANCE switches, checked by index.js before crons and writes. */

const MAINTENANCE_BODY = JSON.stringify({
  error: 'maintenance',
  message: 'Moving servers, back shortly.',
});

/** @param {object} env @returns {boolean} true only for the literal string "true". */
export function cronsEnabled(env) {
  return env.CRONS_ENABLED === 'true';
}

/**
 * 503 for any write while MAINTENANCE is "true"; null otherwise.
 *
 * No CORS headers here: the caller wraps it with the CORS of the branch it is on.
 *
 * @param {Request} request
 * @param {object} env
 * @returns {Response|null}
 */
export function maintenanceResponse(request, env) {
  if (env.MAINTENANCE !== 'true') return null;
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return null;
  return new Response(MAINTENANCE_BODY, {
    status: 503,
    headers: { 'Content-Type': 'application/json' },
  });
}
