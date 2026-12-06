/**
 * HS256 JWT sign/verify, SHA-256 hashing and UUIDs. Used by utils/auth.js, routes/auth/session.js
 * and routes/internal.js.
 */

/**
 * Base64url encode
 * @param {string|ArrayBuffer} input
 * @returns {string}
 */
export function base64urlEncode(input) {
  let base64;
  if (typeof input === 'string') {
    base64 = btoa(input);
  } else {
    base64 = btoa(String.fromCharCode(...new Uint8Array(input)));
  }
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Base64url decode
 * @param {string} str
 * @returns {string}
 */
export function base64urlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return atob(str);
}

/**
 * Create HMAC signature
 * @param {string} data - Data to sign
 * @param {string} secret - Secret key
 * @returns {Promise<string>}
 */
async function createHmacSignature(data, secret) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return base64urlEncode(signature);
}

/**
 * Verify HMAC signature
 * @param {string} data - Original data
 * @param {string} signature - Signature to verify
 * @param {string} secret - Secret key
 * @returns {Promise<boolean>}
 */
async function verifyHmacSignature(data, signature, secret) {
  const expectedSignature = await createHmacSignature(data, secret);
  return signature === expectedSignature;
}

/**
 * Create a JWT token
 * @param {object} payload - Token payload
 * @param {string} secret - Secret key
 * @returns {Promise<string>}
 */
export async function createJWT(payload, secret) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const encodedHeader = base64urlEncode(JSON.stringify(header));
  const encodedPayload = base64urlEncode(JSON.stringify(payload));
  const signature = await createHmacSignature(`${encodedHeader}.${encodedPayload}`, secret);
  return `${encodedHeader}.${encodedPayload}.${signature}`;
}

/**
 * Verify and decode a JWT token
 * @param {string} token - JWT token
 * @param {string} secret - Secret key
 * @returns {Promise<object|null>}
 */
export async function verifyJWT(token, secret) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [encodedHeader, encodedPayload, signature] = parts;
  const isValid = await verifyHmacSignature(
    `${encodedHeader}.${encodedPayload}`,
    signature,
    secret,
  );

  if (!isValid) return null;

  try {
    const payload = JSON.parse(base64urlDecode(encodedPayload));
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Hash a string using SHA-256
 * @param {string} str
 * @returns {Promise<string>}
 */
export async function hashString(str) {
  const encoder = new TextEncoder();
  const data = encoder.encode(str);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Generate a UUID v4
 * @returns {string}
 */
export function generateUUID() {
  return crypto.randomUUID();
}
