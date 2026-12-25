import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SESSION_COOKIE,
  createAuth,
  loadOrCreateSecretKey,
  parseCookies,
} from '../src/auth.js';

const SECRET = ['snapvol', 'unit-test', 'signing-key', '0123456789abcdef'].join('-');

function reqWithCookie(cookie) {
  return { headers: cookie ? { cookie } : {}, socket: { remoteAddress: '::ffff:127.0.0.1' } };
}

function cookieToken(setCookie) {
  const first = setCookie.split(';')[0];
  return first.slice(first.indexOf('=') + 1);
}

test('parseCookies handles values, quoting and malformed pairs', () => {
  assert.deepEqual(parseCookies(''), {});
  assert.deepEqual(parseCookies('a=1; b=hello%20world; c="quoted"; broken; a=2'), {
    a: '1',
    b: 'hello world',
    c: 'quoted',
  });
  assert.deepEqual(parseCookies(undefined), {});
});

test('without a password every request is authenticated', () => {
  const auth = createAuth({ password: '', secretKey: SECRET });
  assert.equal(auth.required, false);
  assert.equal(auth.isAuthenticated(reqWithCookie('')), true);
  assert.equal(auth.isAuthenticated(undefined), true);
});

test('password sessions are signed, verified, revocable and bound to the password', () => {
  const auth = createAuth({ password: 's3cret!', secretKey: SECRET });
  assert.equal(auth.required, true);
  assert.equal(auth.verifyPassword('s3cret!'), true);
  assert.equal(auth.verifyPassword('wrong'), false);
  assert.equal(auth.verifyPassword(123), false);

  assert.equal(auth.isAuthenticated(reqWithCookie('')), false);

  const setCookie = auth.createSessionCookie();
  assert.match(setCookie, /^snapvol_session=[^;]+;/);
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Max-Age=2592000/);
  assert.doesNotMatch(setCookie, /Secure/);

  const token = cookieToken(setCookie);
  const cookie = `${SESSION_COOKIE}=${token}`;
  const req = reqWithCookie(cookie);
  assert.equal(auth.isAuthenticated(req), true);

  // Tampering with either part of the token is rejected.
  const [id, signature] = token.split('.');
  assert.equal(auth.isAuthenticated(reqWithCookie(`${SESSION_COOKIE}=${id}.x${signature.slice(1)}`)), false);
  assert.equal(auth.isAuthenticated(reqWithCookie(`${SESSION_COOKIE}=x${id}.${signature}`)), false);
  assert.equal(auth.isAuthenticated(reqWithCookie(`${SESSION_COOKIE}=garbage`)), false);

  // A different password (even with the same signing key) rejects old cookies.
  const changed = createAuth({ password: 'new-password', secretKey: SECRET });
  assert.equal(changed.isAuthenticated(req), false);

  // Logout removes the server-side session, so replaying the cookie fails.
  const cleared = auth.clearSessionCookie(req);
  assert.match(cleared, /^snapvol_session=;/);
  assert.match(cleared, /Max-Age=0/);
  assert.equal(auth.isAuthenticated(req), false);
});

test('session cookies expire and honor the Secure flag', () => {
  let clock = 1_700_000_000_000;
  const auth = createAuth({
    password: 'pw',
    secretKey: SECRET,
    sessionTtlSeconds: 10,
    cookieSecure: true,
    now: () => clock,
  });

  const setCookie = auth.createSessionCookie();
  assert.match(setCookie, /; Secure$/);
  const req = reqWithCookie(`${SESSION_COOKIE}=${cookieToken(setCookie)}`);
  assert.equal(auth.isAuthenticated(req), true);

  clock += 9_000;
  assert.equal(auth.isAuthenticated(req), true);
  clock += 2_000;
  assert.equal(auth.isAuthenticated(req), false);
});

test('sessions are isolated per auth instance (restart requires login)', () => {
  const first = createAuth({ password: 'pw', secretKey: SECRET });
  const second = createAuth({ password: 'pw', secretKey: SECRET });
  const token = cookieToken(first.createSessionCookie());
  const req = reqWithCookie(`${SESSION_COOKIE}=${token}`);
  assert.equal(first.isAuthenticated(req), true);
  assert.equal(second.isAuthenticated(req), false);
});

test('login throttling locks an IP, reports Retry-After and resets after cooldown', () => {
  let clock = 1_700_000_000_000;
  const auth = createAuth({
    password: 'pw',
    secretKey: SECRET,
    maxAttempts: 3,
    windowMs: 60_000,
    lockMs: 60_000,
    now: () => clock,
  });

  assert.deepEqual(auth.checkLoginAllowed('1.2.3.4'), { allowed: true, retryAfterSeconds: 0 });
  assert.deepEqual(auth.recordLoginFailure('1.2.3.4'), { locked: false, retryAfterSeconds: 0 });
  assert.deepEqual(auth.recordLoginFailure('1.2.3.4'), { locked: false, retryAfterSeconds: 0 });
  assert.deepEqual(auth.recordLoginFailure('1.2.3.4'), { locked: true, retryAfterSeconds: 60 });

  let gate = auth.checkLoginAllowed('1.2.3.4');
  assert.equal(gate.allowed, false);
  assert.equal(gate.retryAfterSeconds, 60);
  // Other addresses are unaffected.
  assert.equal(auth.checkLoginAllowed('5.6.7.8').allowed, true);

  clock += 30_000;
  gate = auth.checkLoginAllowed('1.2.3.4');
  assert.equal(gate.allowed, false);
  assert.equal(gate.retryAfterSeconds, 30);

  clock += 30_001;
  assert.equal(auth.checkLoginAllowed('1.2.3.4').allowed, true);

  // After the cooldown the failure counter starts from zero again.
  assert.equal(auth.recordLoginFailure('1.2.3.4').locked, false);
  auth.recordLoginSuccess('1.2.3.4');
  assert.equal(auth.recordLoginFailure('1.2.3.4').locked, false);
  assert.equal(auth.recordLoginFailure('1.2.3.4').locked, false);
});

test('failures outside the time window do not accumulate', () => {
  let clock = 1_700_000_000_000;
  const auth = createAuth({
    password: 'pw',
    secretKey: SECRET,
    maxAttempts: 2,
    windowMs: 60_000,
    lockMs: 60_000,
    now: () => clock,
  });

  assert.equal(auth.recordLoginFailure('ip').locked, false);
  clock += 60_001;
  assert.equal(auth.recordLoginFailure('ip').locked, false);
  assert.equal(auth.checkLoginAllowed('ip').allowed, true);
});

test('getClientIp respects trustProxy and normalizes IPv4-mapped addresses', () => {
  const direct = createAuth({ password: 'pw', secretKey: SECRET });
  assert.equal(
    direct.getClientIp({ headers: { 'x-forwarded-for': '203.0.113.7' }, socket: { remoteAddress: '::ffff:192.168.1.5' } }),
    '192.168.1.5',
  );
  assert.equal(direct.getClientIp({ headers: {}, socket: {} }), 'unknown');

  const proxied = createAuth({ password: 'pw', secretKey: SECRET, trustProxy: true });
  assert.equal(
    proxied.getClientIp({ headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' }, socket: { remoteAddress: '10.0.0.2' } }),
    '203.0.113.7',
  );
  assert.equal(
    proxied.getClientIp({ headers: {}, socket: { remoteAddress: '::ffff:10.0.0.2' } }),
    '10.0.0.2',
  );
});

test('loadOrCreateSecretKey uses explicit keys and persists generated ones', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'snapvol-secret-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(loadOrCreateSecretKey('explicit-key', dir), 'explicit-key');

  const first = loadOrCreateSecretKey('', dir);
  const second = loadOrCreateSecretKey('', dir);
  assert.ok(first.length >= 32);
  assert.equal(second, first);
  assert.equal(readFileSync(path.join(dir, 'secret_key'), 'utf8').trim(), first);
});
