/**
 * GET /docs: the bot API reference. A static page that loads Scalar from jsDelivr, pinned to one
 * version with an SRI hash (a changed or tampered file will not run), and reads /v1/openapi.json.
 * Bump SCALAR_VERSION and SCALAR_SRI together:
 *   curl -sL <url> | openssl dgst -sha384 -binary | openssl base64 -A
 */

const SCALAR_VERSION = '1.87.1';
const SCALAR_SRI = 'sha384-YfnkC9iq1snsT68j3AW/rvMG5aX/CARjtg3Tou/l5rhf1PlV3S0vObPxeocU4ksK';

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Iron Forged bot API</title>
</head>
<body>
<script id="api-reference" data-url="/v1/openapi.json" data-configuration='{"withDefaultFonts":false}'></script>
<script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@${SCALAR_VERSION}/dist/browser/standalone.js" integrity="${SCALAR_SRI}" crossorigin="anonymous"></script>
</body>
</html>
`;

// Only the pinned jsDelivr script (also SRI-checked) and our own origin may load. withDefaultFonts
// is off so Scalar does not fetch fonts from fonts.scalar.com. Scalar injects <style> elements, so
// style-src needs 'unsafe-inline'. connect-src is 'self': "Try it" works from the host serving
// /docs, not from the other environment.
const CSP = [
  "default-src 'none'",
  'script-src https://cdn.jsdelivr.net',
  "style-src 'unsafe-inline' https://cdn.jsdelivr.net",
  "connect-src 'self'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * @param {Request} request
 * @param {URL} url
 * @returns {Response|null} Null unless this is GET or HEAD /docs.
 */
export function handleDocsRoutes(request, url) {
  if (url.pathname !== '/docs' || (request.method !== 'GET' && request.method !== 'HEAD'))
    return null;
  return new Response(request.method === 'HEAD' ? null : PAGE, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'Content-Security-Policy': CSP,
    },
  });
}
