'use strict';

const crypto = require('node:crypto');
const { unauthorized, forbidden } = require('./errors');

const VALID_ROLES = new Set(['customer', 'restaurant', 'rider', 'admin']);

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  let padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const rem = padded.length % 4;
  if (rem) padded += '='.repeat(4 - rem);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function signJwt(payload, secret, expiresInSec = 86400) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const body = {
    ...payload,
    iat: nowSec,
    exp: nowSec + expiresInSec,
  };
  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const payloadB64 = base64UrlEncode(JSON.stringify(body));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

function verifyJwt(token, secret) {
  if (!token || typeof token !== 'string') {
    throw unauthorized('MISSING_TOKEN', 'Bearer token is required');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw unauthorized('INVALID_TOKEN', 'Malformed JWT token');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(headerB64));
    payload = JSON.parse(base64UrlDecode(payloadB64));
  } catch {
    throw unauthorized('INVALID_TOKEN', 'Malformed JWT encoding');
  }

  if (header.alg !== 'HS256' || header.typ !== 'JWT') {
    throw unauthorized('INVALID_TOKEN', 'Unsupported JWT algorithm');
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', secret).update(signingInput).digest()
  );

  const a = Buffer.from(sigB64, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw unauthorized('INVALID_TOKEN', 'Invalid JWT signature');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && nowSec >= payload.exp) {
    throw unauthorized('TOKEN_EXPIRED', 'JWT token has expired');
  }

  if (!payload.sub || !VALID_ROLES.has(payload.role)) {
    throw unauthorized('INVALID_TOKEN', 'JWT claims are invalid');
  }

  return payload;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, keyHex] = parts;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(keyHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function extractTokenFromRequest(req, query = {}) {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (typeof query.token === 'string' && query.token.trim().length > 0) {
    return query.token.trim();
  }
  return null;
}

function requireRoles(user, ...allowedRoles) {
  if (!user) {
    throw unauthorized('UNAUTHORIZED', 'Authentication required');
  }
  if (!allowedRoles.includes(user.role)) {
    throw forbidden(
      'INSUFFICIENT_ROLE',
      `Role '${user.role}' is not permitted; required one of: ${allowedRoles.join(', ')}`,
      { role: user.role, allowed_roles: allowedRoles }
    );
  }
}

function verifyWebhookSignature(rawBody, signatureHeader, secret, toleranceSec = 300) {
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    throw unauthorized('MISSING_WEBHOOK_SIGNATURE', 'Missing X-Signature header');
  }

  // Parse "t=<unix seconds>,v1=<hex>"
  const parts = {};
  for (const seg of signatureHeader.split(',')) {
    const idx = seg.indexOf('=');
    if (idx === -1) continue;
    const k = seg.slice(0, idx).trim();
    const v = seg.slice(idx + 1).trim();
    parts[k] = v;
  }

  if (!parts.t || !/^\d+$/.test(parts.t) || !parts.v1 || !/^[0-9a-fA-F]{64}$/.test(parts.v1)) {
    throw unauthorized(
      'INVALID_WEBHOOK_SIGNATURE_FORMAT',
      'X-Signature must follow format t=<unix_seconds>,v1=<hex_hmac_sha256>'
    );
  }

  const ts = Number.parseInt(parts.t, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > toleranceSec) {
    throw unauthorized(
      'WEBHOOK_TIMESTAMP_EXPIRED',
      `Webhook timestamp is outside allowed ${toleranceSec}s window`,
      { timestamp: ts, server_time: nowSec, tolerance_sec: toleranceSec }
    );
  }

  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${parts.t}.${bodyStr}`)
    .digest('hex');

  const provided = Buffer.from(parts.v1.toLowerCase(), 'hex');
  const expected = Buffer.from(expectedHex.toLowerCase(), 'hex');
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    throw unauthorized('INVALID_WEBHOOK_SIGNATURE', 'Webhook HMAC signature verification failed');
  }

  return { timestamp: ts };
}

function signWebhookPayload(rawBody, secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const v1 = crypto.createHmac('sha256', secret).update(`${timestampSec}.${bodyStr}`).digest('hex');
  return `t=${timestampSec},v1=${v1}`;
}

function hashPayload(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

module.exports = {
  VALID_ROLES,
  signJwt,
  verifyJwt,
  hashPassword,
  verifyPassword,
  extractTokenFromRequest,
  requireRoles,
  verifyWebhookSignature,
  signWebhookPayload,
  hashPayload,
};
