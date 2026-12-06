/**
 * Service-to-service endpoints for sesh-calendar-worker and the Iron Forged bot. Every route needs
 * the X-Service-Key header to equal SERVICE_KEY (else 403):
 * POST /internal/sheets/write, POST /internal/sheets/read, POST /internal/sesh-hosts/resolve,
 * POST /internal/forge-heat/run, GET /internal/status.
 */

import { APP_NAME } from '../version.js';
import { json, error } from '../utils/response.js';
import { base64urlEncode } from '../utils/jwt.js';
import { lookupSeshHostsFromCache, normalizeSeshDiscordIds } from '../lib/seshAuthorMap.js';
import { runForgeHeatCron } from '../lib/forgeHeatSync.js';

/**
 * Verify the caller presented the shared service key.
 *
 * @param {Request} request - Incoming request (expects an `X-Service-Key` header).
 * @param {object} env - Worker environment holding `SERVICE_KEY`.
 * @returns {boolean} True when the header matches the configured key.
 */
function verifyServiceKey(request, env) {
  const serviceKey = request.headers.get('X-Service-Key');
  if (!serviceKey || serviceKey !== env.SERVICE_KEY) {
    return false;
  }
  return true;
}

/**
 * Returns missing Google service account secret names.
 * The gateway pattern keeps these secrets only in ironforged-services.
 *
 * @param {object} env - Worker environment.
 * @returns {string[]} Names of the required secrets that are not set (empty when all present).
 */
function getMissingGoogleServiceAccountSecrets(env) {
  const missingSecrets = [];
  if (!env.GOOGLE_SERVICE_ACCOUNT_EMAIL) {
    missingSecrets.push('GOOGLE_SERVICE_ACCOUNT_EMAIL');
  }
  if (!env.GOOGLE_PRIVATE_KEY) {
    missingSecrets.push('GOOGLE_PRIVATE_KEY');
  }
  return missingSecrets;
}

/**
 * Import a PEM private key for a Google service account.
 * Handles both actual newlines and literal `\n` characters.
 *
 * @param {string} pem - PKCS#8 PEM private key (possibly with escaped newlines).
 * @returns {Promise<CryptoKey>} An RSASSA-PKCS1-v1_5 signing key.
 */
async function importGooglePrivateKey(pem) {
  // Handle literal \n characters (common when secrets are copy/pasted)
  const normalizedPem = pem.replace(/\\n/g, '\n');

  const pemContents = normalizedPem
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s/g, '');

  const binaryKey = Uint8Array.from(atob(pemContents), (c) => c.charCodeAt(0));

  return crypto.subtle.importKey(
    'pkcs8',
    binaryKey,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

/**
 * Create a signed JWT for Google service account authentication (OAuth2 JWT bearer flow).
 *
 * @param {string} serviceAccountEmail - The service account's email (JWT `iss`).
 * @param {string} privateKeyPem - The service account's PEM private key.
 * @param {string} scope - Space-separated Google API scope(s) to request.
 * @returns {Promise<string>} A signed RS256 JWT valid for one hour.
 */
async function createGoogleJWT(serviceAccountEmail, privateKeyPem, scope) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);

  const payload = {
    iss: serviceAccountEmail,
    scope: scope,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  };

  const encodedHeader = base64urlEncode(JSON.stringify(header));
  const encodedPayload = base64urlEncode(JSON.stringify(payload));
  const signatureInput = `${encodedHeader}.${encodedPayload}`;

  const privateKey = await importGooglePrivateKey(privateKeyPem);
  const signature = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    privateKey,
    new TextEncoder().encode(signatureInput),
  );

  return `${signatureInput}.${base64urlEncode(signature)}`;
}

/**
 * Exchange a signed service-account JWT for a Google OAuth2 access token.
 *
 * @param {string} jwt - A signed Google service-account JWT (see {@link createGoogleJWT}).
 * @returns {Promise<string>} The bearer access token.
 * @throws {Error} If the token endpoint returns a non-OK response.
 */
async function getGoogleAccessToken(jwt) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get Google access token: ${errorText}`);
  }

  const data = await response.json();
  return data.access_token;
}

/**
 * Handle internal routes
 * @param {Request} request
 * @param {object} env
 * @param {URL} url
 * @returns {Promise<Response|null>}
 */
export async function handleInternalRoutes(request, env, url) {
  const { method } = request;

  // All internal routes require service key
  if (!verifyServiceKey(request, env)) {
    return error('Invalid or missing service key', 403);
  }

  // =========================================================================
  // GOOGLE SHEETS
  // =========================================================================

  // POST /internal/sheets/write - Write data to Google Sheets
  if (method === 'POST' && url.pathname === '/internal/sheets/write') {
    try {
      const body = await request.json();
      const { spreadsheet_id, sheet_name, rows, clear_first } = body;

      if (!spreadsheet_id || !sheet_name || !rows) {
        return error('spreadsheet_id, sheet_name, and rows are required');
      }

      // Check for Google credentials
      const missingGoogleSecrets = getMissingGoogleServiceAccountSecrets(env);
      if (missingGoogleSecrets.length > 0) {
        return error(
          `Google service account not configured in ironforged-services (missing: ${missingGoogleSecrets.join(', ')}). Configure these secrets on ironforged-services, not sesh-calendar-worker.`,
          500,
        );
      }

      // Get Google access token
      const jwt = await createGoogleJWT(
        env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        env.GOOGLE_PRIVATE_KEY,
        'https://www.googleapis.com/auth/spreadsheets',
      );
      const accessToken = await getGoogleAccessToken(jwt);

      // Write first, then clear leftover rows. Clearing A:Z before the write
      // left the tab blank whenever the worker timed out mid-request.
      const writeResponse = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheet_id}/values/${sheet_name}!A1?valueInputOption=USER_ENTERED`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ values: rows }),
        },
      );

      if (!writeResponse.ok) {
        const errorText = await writeResponse.text();
        throw new Error(`Google Sheets API error: ${errorText}`);
      }

      const result = await writeResponse.json();

      if (clear_first !== false) {
        const leftoverStart = Math.max(rows.length, 1) + 1;
        await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheet_id}/values/${sheet_name}!A${leftoverStart}:Z:clear`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}` },
          },
        );
      }

      return json({
        success: true,
        updated_cells: result.updatedCells,
        updated_rows: result.updatedRows,
      });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // POST /internal/sheets/read - Read data from Google Sheets
  if (method === 'POST' && url.pathname === '/internal/sheets/read') {
    try {
      const body = await request.json();
      const { spreadsheet_id, sheet_name, range } = body;

      if (!spreadsheet_id || !sheet_name) {
        return error('spreadsheet_id and sheet_name are required');
      }

      const missingGoogleSecrets = getMissingGoogleServiceAccountSecrets(env);
      if (missingGoogleSecrets.length > 0) {
        return error(
          `Google service account not configured in ironforged-services (missing: ${missingGoogleSecrets.join(', ')}). Configure these secrets on ironforged-services, not sesh-calendar-worker.`,
          500,
        );
      }

      const jwt = await createGoogleJWT(
        env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        env.GOOGLE_PRIVATE_KEY,
        'https://www.googleapis.com/auth/spreadsheets.readonly',
      );
      const accessToken = await getGoogleAccessToken(jwt);

      const readRange = range || `${sheet_name}!A:Z`;
      const readResponse = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheet_id}/values/${readRange}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        },
      );

      if (!readResponse.ok) {
        const errorText = await readResponse.text();
        throw new Error(`Google Sheets API error: ${errorText}`);
      }

      const result = await readResponse.json();

      return json({
        success: true,
        values: result.values || [],
        range: result.range,
      });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // =========================================================================
  // SESH HOST LOOKUP
  // =========================================================================

  // POST /internal/sesh-hosts/resolve - Discord ID → cached RSN / nickname
  if (method === 'POST' && url.pathname === '/internal/sesh-hosts/resolve') {
    try {
      const body = await request.json().catch(() => ({}));
      const discordIds = normalizeSeshDiscordIds(body.discord_ids || body.ids);
      const hosts = await lookupSeshHostsFromCache(env, discordIds);
      return json({
        success: true,
        hosts,
        unresolved: discordIds.filter((id) => !hosts[id]),
      });
    } catch (err) {
      return error(err.message, 500);
    }
  }

  // =========================================================================
  // SERVICE STATUS
  // =========================================================================

  // GET /internal/status - Internal service status
  // POST /internal/forge-heat/run - compute today's Forge Heat now.
  // Staging deliberately has no cron triggers, so this is the only way to get
  // a reading on dev. `{ "force": true }` recomputes a day already stored.
  if (method === 'POST' && url.pathname === '/internal/forge-heat/run') {
    const force = url.searchParams.get('force') === 'true';
    try {
      return json(await runForgeHeatCron(env, { force }));
    } catch (err) {
      return error(`forge-heat run failed: ${err?.message ?? err}`, 500);
    }
  }

  if (method === 'GET' && url.pathname === '/internal/status') {
    return json({
      service: APP_NAME,
      status: 'healthy',
      capabilities: {
        google_sheets: !!(env.GOOGLE_SERVICE_ACCOUNT_EMAIL && env.GOOGLE_PRIVATE_KEY),
        discord_oauth: !!(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET),
        wom_api: !!env.WOM_API_KEY,
      },
      timestamp: new Date().toISOString(),
    });
  }

  return null;
}
