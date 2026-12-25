/** Optional password protection: signed session cookies and login throttling.
 *
 * Sessions are random IDs kept in memory and signed with an HMAC before
 * being sent to the browser. Keeping the session table server-side means a
 * logout (or a password change) really invalidates the old cookie, and a
 * restart of SnapVol simply asks clients to log in again.
 */

import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const SESSION_COOKIE = 'snapvol_session';
export const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest();
}

function safeEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseCookies(header) {
  const cookies = {};
  if (typeof header !== 'string' || header.length === 0) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name || Object.hasOwn(cookies, name)) continue;
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

/**
 * Load the session signing key from SNAPVOL_SECRET_KEY, or create and persist
 * a random key in the user's data directory.
 */
export function loadOrCreateSecretKey(explicit, dataDir) {
  if (typeof explicit === 'string' && explicit.length > 0) return explicit;

  const file = path.join(dataDir, 'secret_key');
  try {
    const existing = readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32).toString('hex');
  writeFileSync(file, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
  return key;
}

export function createAuth({
  password = '',
  secretKey,
  cookieSecure = false,
  trustProxy = false,
  sessionTtlSeconds = DEFAULT_SESSION_TTL_SECONDS,
  maxAttempts = 5,
  windowMs = 60_000,
  lockMs = 60_000,
  now = Date.now,
} = {}) {
  if (typeof secretKey !== 'string' || secretKey.length === 0) {
    throw new Error('secretKey is required to create the auth helper');
  }

  const required = typeof password === 'string' && password.length > 0;
  const secret = Buffer.from(secretKey, 'utf8');
  const passwordDigest = sha256(password);
  const fingerprint = createHmac('sha256', secret)
    .update(`snapvol-password:${password}`)
    .digest('base64url');

  // sessionId -> { fingerprint, expiresAt (ms) }
  const sessions = new Map();
  // ip -> { failures: number[], lockedUntil: number (ms) }
  const attempts = new Map();

  function sign(sessionId) {
    return createHmac('sha256', secret)
      .update(`snapvol-session:${sessionId}`)
      .digest('base64url');
  }

  function pruneSessions(timestamp) {
    if (sessions.size <= 200) return;
    for (const [id, session] of sessions) {
      if (session.expiresAt <= timestamp) sessions.delete(id);
    }
  }

  function createSessionToken() {
    const timestamp = now();
    pruneSessions(timestamp);
    const sessionId = randomBytes(24).toString('base64url');
    sessions.set(sessionId, {
      fingerprint,
      expiresAt: timestamp + sessionTtlSeconds * 1000,
    });
    return `${sessionId}.${sign(sessionId)}`;
  }

  function verifyToken(token) {
    if (typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const [sessionId, signature] = parts;
    if (!sessionId || !signature) return false;

    const expected = sign(sessionId);
    if (!safeEqual(Buffer.from(signature, 'utf8'), Buffer.from(expected, 'utf8'))) {
      return false;
    }

    const session = sessions.get(sessionId);
    if (!session) return false;
    if (!safeEqual(session.fingerprint, fingerprint)) {
      sessions.delete(sessionId);
      return false;
    }
    if (session.expiresAt <= now()) {
      sessions.delete(sessionId);
      return false;
    }
    return true;
  }

  function revokeRequestSession(req) {
    const token = parseCookies(req?.headers?.cookie)[SESSION_COOKIE];
    if (typeof token !== 'string') return;
    const [sessionId, signature] = token.split('.');
    if (!sessionId || !signature) return;
    const expected = sign(sessionId);
    if (!safeEqual(Buffer.from(signature, 'utf8'), Buffer.from(expected, 'utf8'))) {
      return;
    }
    sessions.delete(sessionId);
  }

  function cookieAttributes(maxAge) {
    return [
      `${SESSION_COOKIE}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAge}`,
    ];
  }

  function createSessionCookie() {
    const parts = cookieAttributes(sessionTtlSeconds);
    parts[0] = `${SESSION_COOKIE}=${createSessionToken()}`;
    if (cookieSecure) parts.push('Secure');
    return parts.join('; ');
  }

  function clearSessionCookie(req) {
    revokeRequestSession(req);
    const parts = cookieAttributes(0);
    parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    if (cookieSecure) parts.push('Secure');
    return parts.join('; ');
  }

  function isAuthenticated(req) {
    if (!required) return true;
    const cookies = parseCookies(req?.headers?.cookie);
    return verifyToken(cookies[SESSION_COOKIE]);
  }

  function verifyPassword(candidate) {
    if (typeof candidate !== 'string') return false;
    return safeEqual(sha256(candidate), passwordDigest);
  }

  function getClientIp(req) {
    if (trustProxy) {
      const header = req?.headers?.['x-forwarded-for'];
      const raw = Array.isArray(header) ? header[0] : header;
      const first = String(raw ?? '').split(',')[0].trim();
      if (first) return normalizeIp(first);
    }
    return normalizeIp(req?.socket?.remoteAddress || 'unknown');
  }

  function normalizeIp(ip) {
    const value = String(ip || 'unknown');
    return value.startsWith('::ffff:') ? value.slice(7) : value;
  }

  function prune(ip, entry, timestamp) {
    if (entry.lockedUntil > 0 && entry.lockedUntil <= timestamp) {
      entry.lockedUntil = 0;
      entry.failures = [];
    }
    entry.failures = entry.failures.filter((ts) => timestamp - ts < windowMs);
    if (entry.lockedUntil === 0 && entry.failures.length === 0) {
      attempts.delete(ip);
    }
  }

  function cleanup(timestamp) {
    if (attempts.size <= 500) return;
    for (const [ip, entry] of attempts) {
      prune(ip, entry, timestamp);
    }
  }

  function checkLoginAllowed(ip) {
    const timestamp = now();
    const entry = attempts.get(ip);
    if (!entry) return { allowed: true, retryAfterSeconds: 0 };
    prune(ip, entry, timestamp);
    if (entry.lockedUntil > timestamp) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.lockedUntil - timestamp) / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  function recordLoginFailure(ip) {
    const timestamp = now();
    const entry = attempts.get(ip) || { failures: [], lockedUntil: 0 };
    prune(ip, entry, timestamp);
    entry.failures.push(timestamp);

    let result = { locked: false, retryAfterSeconds: 0 };
    if (entry.failures.length >= maxAttempts) {
      entry.lockedUntil = timestamp + lockMs;
      entry.failures = [];
      result = { locked: true, retryAfterSeconds: Math.max(1, Math.ceil(lockMs / 1000)) };
    }
    attempts.set(ip, entry);
    cleanup(timestamp);
    return result;
  }

  function recordLoginSuccess(ip) {
    attempts.delete(ip);
  }

  return {
    required,
    cookieSecure,
    sessionTtlSeconds,
    verifyPassword,
    createSessionCookie,
    clearSessionCookie,
    isAuthenticated,
    getClientIp,
    checkLoginAllowed,
    recordLoginFailure,
    recordLoginSuccess,
  };
}
