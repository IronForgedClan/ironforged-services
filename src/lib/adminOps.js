/**
 * Cloudflare API client for the staff metrics dashboard (read-only analytics token). Used by
 * lib/siteMetrics.js and routes/admin.js.
 */

const CF_API = 'https://api.cloudflare.com/client/v4';

/** Both secrets must be set before the metrics endpoint calls Cloudflare. */
export function metricsConfigError(env) {
  const missing = ['CLOUDFLARE_METRICS_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'].filter((k) => !env[k]);
  return missing.length ? `${missing.join(' and ')} not configured` : null;
}

/**
 * @param {object} env
 * @param {string} path
 */
export async function cloudflareApi(env, path) {
  if (!env.CLOUDFLARE_METRICS_TOKEN) throw new Error('CLOUDFLARE_METRICS_TOKEN is not configured');
  const response = await fetch(`${CF_API}${path}`, {
    headers: {
      Authorization: `Bearer ${env.CLOUDFLARE_METRICS_TOKEN}`,
      'Content-Type': 'application/json',
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false) {
    const msg =
      data?.errors?.[0]?.message || data?.messages?.[0] || `Cloudflare ${response.status}`;
    const err = new Error(`Cloudflare API ${response.status}: ${msg}`);
    err.status = response.status;
    throw err;
  }
  return data;
}
