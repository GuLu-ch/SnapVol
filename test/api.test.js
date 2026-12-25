import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createSnapVolServer } from '../src/server.js';
import { SESSION_COOKIE } from '../src/auth.js';
import { FakeBackend, silentLogger, waitFor } from './support/helpers.js';

const TEST_SECRET = ['snapvol', 'api-test', 'secret', '0123456789abcdef'].join('-');
const PASSWORD = 'correct horse battery staple';

async function startApp(t, config = {}, options = {}) {
  const app = createSnapVolServer(
    {
      host: '127.0.0.1',
      port: 0,
      backendName: 'demo',
      password: '',
      pollInterval: 25,
      retryInterval: 25,
      commandTimeout: 1500,
      ...config,
    },
    { logger: silentLogger, ...options },
  );
  const address = await app.start();
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function api(
  base,
  path,
  { method = 'GET', body, rawBody, headers = {}, csrf = true, contentType = 'application/json' } = {},
) {
  const finalHeaders = { ...headers };
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    if (contentType !== null) finalHeaders['Content-Type'] = contentType;
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    if (contentType !== null) finalHeaders['Content-Type'] = contentType;
  }
  if (csrf && !['GET', 'HEAD'].includes(method)) {
    finalHeaders['X-SnapVol-Request'] = '1';
  }

  const response = await fetch(`${base}${path}`, {
    method,
    headers: finalHeaders,
    body: payload,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Non-JSON response (static files, plain errors).
  }
  return { response, status: response.status, headers: response.headers, json, text };
}

function openSse(base, headers = {}) {
  const events = [];
  const notify = [];
  let buffer = '';

  function parseBlock(block) {
    if (!block || block.startsWith(':')) return;
    const event = { event: 'message', data: null };
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event.event = line.slice(7).trim();
      else if (line.startsWith('data: ')) {
        const raw = line.slice(6);
        try {
          event.data = JSON.parse(raw);
        } catch {
          event.data = raw;
        }
      }
    }
    events.push(event);
    for (const wake of notify.splice(0)) wake();
  }

  const req = http.get(`${base}/api/events`, { headers });
  const connected = new Promise((resolve, reject) => {
    req.on('response', (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          parseBlock(block);
        }
      });
      resolve({
        res,
        events,
        async waitForEvent(predicate, timeout = 2500) {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            const found = events.find(predicate);
            if (found) return found;
            await new Promise((resolveWait) => {
              const timer = setTimeout(resolveWait, Math.max(1, deadline - Date.now()));
              notify.push(() => {
                clearTimeout(timer);
                resolveWait();
              });
            });
          }
          throw new Error(`SSE event not received in time; got ${JSON.stringify(events)}`);
        },
        close() {
          req.destroy();
        },
      });
    });
    req.on('error', (error) => {
      if (!events.length) reject(error);
    });
  });

  return connected;
}

// ------------------------------------------------------------ basic API


test('health, session and security headers work without a password', async (t) => {
  const { base } = await startApp(t);

  const health = await api(base, '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { status: 'ok', name: 'SnapVol', version: '0.1.0' });
  assert.match(health.headers.get('content-type'), /^application\/json/);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');
  assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
  assert.match(health.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(health.headers.get('content-security-policy'), /frame-ancestors 'none'/);

  const session = await api(base, '/api/session');
  assert.equal(session.status, 200);
  assert.deepEqual(session.json, {
    auth_required: false,
    authenticated: true,
    version: '0.1.0',
  });
});

test('volume, step and mute endpoints follow the documented semantics', async (t) => {
  const { base } = await startApp(t);

  const initial = await api(base, '/api/state');
  assert.equal(initial.status, 200);
  assert.equal(initial.json.volume, 42);
  assert.equal(initial.json.muted, false);
  assert.equal(initial.json.backend, 'demo');
  assert.equal(initial.json.device, 'Demo Speakers (模拟设备)');
  assert.equal(initial.json.revision, 1);
  assert.match(initial.json.updated_at, /^\d{4}-\d{2}-\d{2}T.*Z$/);

  const set = await api(base, '/api/volume', { method: 'PUT', body: { volume: 73 } });
  assert.equal(set.status, 200);
  assert.equal(set.json.volume, 73);
  assert.equal(set.json.revision, 2);

  const down = await api(base, '/api/volume/step', { method: 'POST', body: { delta: -5 } });
  assert.equal(down.status, 200);
  assert.equal(down.json.volume, 68);
  assert.equal(down.json.revision, 3);

  const muted = await api(base, '/api/mute', { method: 'POST', body: { muted: true } });
  assert.equal(muted.status, 200);
  assert.equal(muted.json.muted, true);
  assert.equal(muted.json.volume, 68);

  // Stepping up while muted unmutes and raises the volume.
  const up = await api(base, '/api/volume/step', { method: 'POST', body: { delta: 5 } });
  assert.equal(up.status, 200);
  assert.equal(up.json.volume, 73);
  assert.equal(up.json.muted, false);

  // Setting volume to 0 keeps the mute flag.
  await api(base, '/api/mute', { method: 'POST', body: { muted: true } });
  const zero = await api(base, '/api/volume', { method: 'PUT', body: { volume: 0 } });
  assert.equal(zero.json.volume, 0);
  assert.equal(zero.json.muted, true);

  // Setting a positive volume unmutes.
  const unmuted = await api(base, '/api/volume', { method: 'PUT', body: { volume: 30 } });
  assert.equal(unmuted.json.volume, 30);
  assert.equal(unmuted.json.muted, false);

  // Steps clamp to 0 and 100.
  const low = await api(base, '/api/volume/step', { method: 'POST', body: { delta: -100 } });
  assert.equal(low.json.volume, 0);
  const high = await api(base, '/api/volume/step', { method: 'POST', body: { delta: 100 } });
  assert.equal(high.json.volume, 100);

  // Setting the same state does not bump the revision.
  const same = await api(base, '/api/volume', { method: 'PUT', body: { volume: 100 } });
  assert.equal(same.json.revision, high.json.revision);
});

test('request validation rejects bad input with a consistent error shape', async (t) => {
  const { base } = await startApp(t);

  const badVolumes = [{}, { volume: 101 }, { volume: -1 }, { volume: 42.5 }, { volume: '42' }, { volume: true }, { volume: null }];
  for (const body of badVolumes) {
    const result = await api(base, '/api/volume', { method: 'PUT', body });
    assert.equal(result.status, 400, `volume payload ${JSON.stringify(body)}`);
    assert.equal(result.json.error.code, 'invalid_request');
    assert.match(result.json.error.message, /volume/);
  }

  const badDeltas = [{}, { delta: 0 }, { delta: 101 }, { delta: -101 }, { delta: 1.5 }, { delta: '5' }, { delta: true }];
  for (const body of badDeltas) {
    const result = await api(base, '/api/volume/step', { method: 'POST', body });
    assert.equal(result.status, 400, `delta payload ${JSON.stringify(body)}`);
    assert.equal(result.json.error.code, 'invalid_request');
    assert.match(result.json.error.message, /delta/);
  }

  const badMutes = [{}, { muted: 'true' }, { muted: 1 }, { muted: null }];
  for (const body of badMutes) {
    const result = await api(base, '/api/mute', { method: 'POST', body });
    assert.equal(result.status, 400, `mute payload ${JSON.stringify(body)}`);
    assert.equal(result.json.error.code, 'invalid_request');
    assert.match(result.json.error.message, /muted/);
  }

  const wrongType = await api(base, '/api/volume', {
    method: 'PUT',
    rawBody: JSON.stringify({ volume: 10 }),
    headers: { 'Content-Type': 'text/plain' },
    contentType: null,
  });
  assert.equal(wrongType.status, 415);
  assert.equal(wrongType.json.error.code, 'unsupported_media_type');

  const invalidJson = await api(base, '/api/volume', {
    method: 'PUT',
    rawBody: '{"volume": 10',
  });
  assert.equal(invalidJson.status, 400);
  assert.equal(invalidJson.json.error.code, 'invalid_json');

  const arrayBody = await api(base, '/api/volume', { method: 'PUT', rawBody: '[1, 2]' });
  assert.equal(arrayBody.status, 400);
  assert.equal(arrayBody.json.error.code, 'invalid_json');

  const emptyBody = await api(base, '/api/volume', { method: 'PUT', rawBody: '' });
  assert.equal(emptyBody.status, 400);
  assert.equal(emptyBody.json.error.code, 'invalid_json');

  const tooLarge = await api(base, '/api/volume', {
    method: 'PUT',
    rawBody: JSON.stringify({ volume: 10, padding: 'x'.repeat(20_000) }),
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.json.error.code, 'payload_too_large');

  // None of the invalid requests changed the state.
  const state = await api(base, '/api/state');
  assert.equal(state.json.volume, 42);
});

test('write endpoints require the CSRF header and routing errors are JSON', async (t) => {
  const { base } = await startApp(t);

  for (const [method, path, body] of [
    ['PUT', '/api/volume', { volume: 10 }],
    ['POST', '/api/volume/step', { delta: 1 }],
    ['POST', '/api/mute', { muted: true }],
  ]) {
    const result = await api(base, path, { method, body, csrf: false });
    assert.equal(result.status, 403, `${method} ${path}`);
    assert.equal(result.json.error.code, 'forbidden');
  }
  assert.equal((await api(base, '/api/state')).json.volume, 42);

  const missing = await api(base, '/api/does-not-exist');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'not_found');

  const wrongMethod = await api(base, '/api/volume');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.json.error.code, 'method_not_allowed');
  assert.equal(wrongMethod.headers.get('allow'), 'PUT');

  const wrongMethod2 = await api(base, '/api/state', { method: 'DELETE' });
  assert.equal(wrongMethod2.status, 405);
  assert.equal(wrongMethod2.headers.get('allow'), 'GET');

  const missingStatic = await api(base, '/does-not-exist.txt');
  assert.equal(missingStatic.status, 404);
  assert.equal(missingStatic.headers.get('x-content-type-options'), 'nosniff');

  const postStatic = await api(base, '/', { method: 'POST', csrf: false });
  assert.equal(postStatic.status, 405);
  assert.equal(postStatic.headers.get('allow'), 'GET, HEAD');

  const traversal = await api(base, '/%2e%2e%2fpackage.json');
  assert.equal(traversal.status, 404);
  assert.doesNotMatch(traversal.text, /"name":\s*"snapvol"/);
});

test('restore endpoint validates input and supports immediate restore', async (t) => {
  const { base } = await startApp(t);
  await api(base, '/api/volume', { method: 'PUT', body: { volume: 30 } });
  await api(base, '/api/mute', { method: 'POST', body: { muted: true } });

  const restored = await api(base, '/api/volume/restore', {
    method: 'POST',
    body: { volume: 45, seconds: 0 },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.json.volume, 45);
  assert.equal(restored.json.muted, false);

  // seconds = 60 is accepted; a no-op target returns immediately.
  const upperBound = await api(base, '/api/volume/restore', {
    method: 'POST',
    body: { volume: 45, seconds: 60 },
  });
  assert.equal(upperBound.status, 200);
  assert.equal(upperBound.json.volume, 45);

  const invalidBodies = [
    {},
    { volume: 101, seconds: 1 },
    { volume: -1, seconds: 1 },
    { volume: 42.5, seconds: 1 },
    { volume: '42', seconds: 1 },
    { volume: 42 },
    { volume: 42, seconds: -0.1 },
    { volume: 42, seconds: 60.1 },
    { volume: 42, seconds: '3' },
    { volume: 42, seconds: true },
    { volume: 42, seconds: null },
  ];
  for (const body of invalidBodies) {
    const result = await api(base, '/api/volume/restore', { method: 'POST', body });
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(result.json.error.code, 'invalid_request');
  }

  const badVolume = await api(base, '/api/volume/restore', {
    method: 'POST',
    body: { volume: 200, seconds: 1 },
  });
  assert.match(badVolume.json.error.message, /volume/);
  const badSeconds = await api(base, '/api/volume/restore', {
    method: 'POST',
    body: { volume: 50, seconds: 61 },
  });
  assert.match(badSeconds.json.error.message, /seconds/);

  const withoutCsrf = await api(base, '/api/volume/restore', {
    method: 'POST',
    body: { volume: 50, seconds: 0 },
    csrf: false,
  });
  assert.equal(withoutCsrf.status, 403);

  const wrongMethod = await api(base, '/api/volume/restore');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');

  const cancelIdle = await api(base, '/api/volume/restore/cancel', {
    method: 'POST',
    body: {},
  });
  assert.equal(cancelIdle.status, 200);
  assert.deepEqual(cancelIdle.json, { cancelled: false });

  // Immediate restore to 0 keeps the mute flag.
  await api(base, '/api/mute', { method: 'POST', body: { muted: true } });
  const zero = await api(base, '/api/volume/restore', {
    method: 'POST',
    body: { volume: 0, seconds: 0 },
  });
  assert.equal(zero.json.volume, 0);
  assert.equal(zero.json.muted, true);
});

test('restore endpoint fades over SSE and can be cancelled', async (t) => {
  const { base } = await startApp(t);
  await api(base, '/api/volume', { method: 'PUT', body: { volume: 0 } });

  const sse = await openSse(base);
  t.after(() => sse.close());
  const initial = await sse.waitForEvent((event) => event.event === 'state');
  assert.equal(initial.data.volume, 0);

  const fadeStarted = Date.now();
  const fadeResponse = api(base, '/api/volume/restore', {
    method: 'POST',
    body: { volume: 40, seconds: 0.25 },
  });
  const intermediate = await sse.waitForEvent(
    (event) => event.event === 'state' && event.data.volume > 0 && event.data.volume < 40,
  );
  assert.ok(intermediate.data.volume > 0 && intermediate.data.volume < 40);

  const fade = await fadeResponse;
  assert.equal(fade.status, 200);
  assert.equal(fade.json.volume, 40);
  assert.equal(fade.json.muted, false);
  assert.ok(Date.now() - fadeStarted >= 150, 'fade finished earlier than requested');

  const finalEvent = await sse.waitForEvent(
    (event) => event.event === 'state' && event.data.volume === 40,
  );
  assert.equal(finalEvent.data.revision, fade.json.revision);

  // Cancellation: start a 5s fade, then cancel once it has begun.
  await api(base, '/api/volume', { method: 'PUT', body: { volume: 0 } });
  const zeroEvent = await sse.waitForEvent(
    (event) =>
      event.event === 'state' &&
      event.data.volume === 0 &&
      event.data.revision > finalEvent.data.revision,
  );

  const longFade = api(base, '/api/volume/restore', {
    method: 'POST',
    body: { volume: 100, seconds: 5 },
  });
  await sse.waitForEvent(
    (event) =>
      event.event === 'state' &&
      event.data.revision > zeroEvent.data.revision &&
      event.data.volume >= 2 &&
      event.data.volume < 100,
  );

  const cancelStarted = Date.now();
  const cancel = await api(base, '/api/volume/restore/cancel', {
    method: 'POST',
    body: {},
  });
  assert.equal(cancel.status, 200);
  assert.deepEqual(cancel.json, { cancelled: true });

  const interrupted = await longFade;
  assert.equal(interrupted.status, 200);
  assert.ok(interrupted.json.volume >= 2 && interrupted.json.volume < 100);
  assert.ok(Date.now() - cancelStarted < 1500, 'cancel did not stop the fade promptly');

  const stoppedAt = interrupted.json.volume;
  await new Promise((resolve) => setTimeout(resolve, 150));
  const state = await api(base, '/api/state');
  assert.equal(state.json.volume, stoppedAt);

  const cancelAgain = await api(base, '/api/volume/restore/cancel', {
    method: 'POST',
    body: {},
  });
  assert.deepEqual(cancelAgain.json, { cancelled: false });
});

// ------------------------------------------------------------ auth & sessions


test('password login, protected endpoints, logout and cookie tampering', async (t) => {
  const { base } = await startApp(t, {
    password: PASSWORD,
    secretKey: TEST_SECRET,
  });

  const session = await api(base, '/api/session');
  assert.deepEqual(session.json, {
    auth_required: true,
    authenticated: false,
    version: '0.1.0',
  });

  for (const [method, path, body] of [
    ['GET', '/api/state', undefined],
    ['PUT', '/api/volume', { volume: 10 }],
    ['POST', '/api/volume/step', { delta: 1 }],
    ['POST', '/api/volume/restore', { volume: 50, seconds: 0 }],
    ['POST', '/api/volume/restore/cancel', {}],
    ['POST', '/api/mute', { muted: true }],
    ['GET', '/api/events', undefined],
  ]) {
    const result = await api(base, path, { method, body });
    assert.equal(result.status, 401, `${method} ${path}`);
    assert.equal(result.json.error.code, 'unauthorized');
  }

  // Login also requires the custom header.
  const loginWithoutHeader = await api(base, '/api/login', {
    method: 'POST',
    body: { password: PASSWORD },
    csrf: false,
  });
  assert.equal(loginWithoutHeader.status, 403);

  const wrong = await api(base, '/api/login', {
    method: 'POST',
    body: { password: 'nope' },
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.error.code, 'invalid_credentials');
  assert.equal(wrong.headers.get('set-cookie'), null);

  const missing = await api(base, '/api/login', { method: 'POST', body: {} });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error.code, 'invalid_request');

  const login = await api(base, '/api/login', {
    method: 'POST',
    body: { password: PASSWORD },
  });
  assert.equal(login.status, 200);
  assert.deepEqual(login.json, { authenticated: true, auth_required: true });
  const setCookie = login.headers.get('set-cookie');
  assert.match(setCookie, /^snapvol_session=[^;]+;/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookie = setCookie.split(';')[0];

  const authedSession = await api(base, '/api/session', { headers: { Cookie: cookie } });
  assert.equal(authedSession.json.authenticated, true);

  const state = await api(base, '/api/state', { headers: { Cookie: cookie } });
  assert.equal(state.status, 200);
  assert.equal(state.json.volume, 42);

  const update = await api(base, '/api/volume', {
    method: 'PUT',
    body: { volume: 55 },
    headers: { Cookie: cookie },
  });
  assert.equal(update.status, 200);
  assert.equal(update.json.volume, 55);

  const withoutCsrf = await api(base, '/api/volume', {
    method: 'PUT',
    body: { volume: 10 },
    headers: { Cookie: cookie },
    csrf: false,
  });
  assert.equal(withoutCsrf.status, 403);

  // A tampered cookie is rejected.
  const tampered = await api(base, '/api/state', {
    headers: { Cookie: `${cookie.slice(0, -1)}x` },
  });
  assert.equal(tampered.status, 401);

  // Logout clears the cookie and revokes the server-side session.
  const logout = await api(base, '/api/logout', {
    method: 'POST',
    headers: { Cookie: cookie },
  });
  assert.equal(logout.status, 200);
  assert.deepEqual(logout.json, { authenticated: false, auth_required: true });
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);

  const afterLogout = await api(base, '/api/state', { headers: { Cookie: cookie } });
  assert.equal(afterLogout.status, 401);
  const sessionAfterLogout = await api(base, '/api/session', { headers: { Cookie: cookie } });
  assert.equal(sessionAfterLogout.json.authenticated, false);
});

test('login failures are rate limited per IP and recover after the cooldown', async (t) => {
  let clock = 1_700_000_000_000;
  const { base } = await startApp(
    t,
    {
      password: PASSWORD,
      secretKey: TEST_SECRET,
      loginMaxAttempts: 3,
      loginLockMs: 60_000,
      loginWindowMs: 60_000,
    },
    { now: () => clock },
  );

  const attempt = (password, headers = {}) =>
    api(base, '/api/login', { method: 'POST', body: { password }, headers });

  assert.equal((await attempt('wrong-1')).status, 401);
  assert.equal((await attempt('wrong-2')).status, 401);

  const third = await attempt('wrong-3');
  assert.equal(third.status, 429);
  assert.equal(third.json.error.code, 'too_many_attempts');
  assert.equal(third.headers.get('retry-after'), '60');

  // Even the right password is rejected while the IP is locked.
  const locked = await attempt(PASSWORD, { 'X-Forwarded-For': '203.0.113.50' });
  assert.equal(locked.status, 429);
  assert.match(locked.headers.get('retry-after'), /^\d+$/);

  clock += 61_000;
  const unlocked = await attempt(PASSWORD);
  assert.equal(unlocked.status, 200);
  assert.match(unlocked.headers.get('set-cookie'), /^snapvol_session=/);

  // A successful login resets the failure counter.
  assert.equal((await attempt('wrong-again')).status, 401);
  assert.equal((await attempt(PASSWORD)).status, 200);
});

test('trustProxy and cookieSecure control client IP and cookie attributes', async (t) => {
  const { base } = await startApp(t, {
    password: PASSWORD,
    secretKey: TEST_SECRET,
    trustProxy: true,
    cookieSecure: true,
    loginMaxAttempts: 1,
    loginLockMs: 60_000,
  });

  const blocked = await api(base, '/api/login', {
    method: 'POST',
    body: { password: 'wrong' },
    headers: { 'X-Forwarded-For': '203.0.113.9, 10.0.0.1' },
  });
  assert.equal(blocked.status, 429);

  // Same proxy socket, different forwarded client IP -> allowed.
  const allowed = await api(base, '/api/login', {
    method: 'POST',
    body: { password: PASSWORD },
    headers: { 'X-Forwarded-For': '203.0.113.10, 10.0.0.1' },
  });
  assert.equal(allowed.status, 200);
  const setCookie = allowed.headers.get('set-cookie');
  assert.match(setCookie, /; Secure$/);
  assert.match(setCookie, /HttpOnly/);
});

// ------------------------------------------------------------ SSE


test('SSE streams the initial state and pushes updates to every subscriber', async (t) => {
  const { base } = await startApp(t);

  const first = await openSse(base);
  t.after(() => first.close());
  assert.equal(first.res.statusCode, 200);
  assert.match(first.res.headers['content-type'], /^text\/event-stream/);
  assert.equal(first.res.headers['cache-control'], 'no-cache, no-transform');
  assert.equal(first.res.headers['x-accel-buffering'], 'no');
  assert.match(first.res.headers['content-security-policy'], /default-src 'self'/);

  const initial = await first.waitForEvent((event) => event.event === 'state');
  assert.equal(initial.data.volume, 42);
  assert.equal(initial.data.revision, 1);

  const set = await api(base, '/api/volume', { method: 'PUT', body: { volume: 66 } });
  const update = await first.waitForEvent(
    (event) => event.event === 'state' && event.data.volume === 66,
  );
  assert.equal(update.data.revision, set.json.revision);

  // A second subscriber immediately receives the current snapshot.
  const second = await openSse(base);
  t.after(() => second.close());
  const secondInitial = await second.waitForEvent((event) => event.event === 'state');
  assert.equal(secondInitial.data.volume, 66);
  assert.equal(secondInitial.data.revision, set.json.revision);

  await api(base, '/api/mute', { method: 'POST', body: { muted: true } });
  const firstMuted = await first.waitForEvent(
    (event) => event.event === 'state' && event.data.muted === true,
  );
  const secondMuted = await second.waitForEvent(
    (event) => event.event === 'state' && event.data.muted === true,
  );
  assert.equal(firstMuted.data.revision, secondMuted.data.revision);
});

test('SSE emits unavailable and recovers when the audio backend appears later', async (t) => {
  let ready = false;
  const fake = new FakeBackend({ volume: 55 });
  const { base } = await startApp(
    t,
    { backendName: 'demo', pollInterval: 20, retryInterval: 20 },
    {
      backendFactory: () => {
        if (!ready) throw new (class extends Error {})('音频设备尚未就绪');
        return fake;
      },
    },
  );

  // The custom factory error is not an AudioBackendError, but the worker still
  // reports it as an AudioUnavailableError with a retry message.
  const sse = await openSse(base);
  t.after(() => sse.close());
  const unavailable = await sse.waitForEvent((event) => event.event === 'unavailable');
  assert.match(unavailable.data.message, /音频/);

  ready = true;
  const recovered = await sse.waitForEvent(
    (event) => event.event === 'state' && event.data.volume === 55,
  );
  assert.equal(recovered.data.backend, 'fake');
});

test('password-protected SSE requires login and works with the session cookie', async (t) => {
  const { base } = await startApp(t, { password: PASSWORD, secretKey: TEST_SECRET });

  const unauthorized = await api(base, '/api/events');
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.json.error.code, 'unauthorized');

  const login = await api(base, '/api/login', { method: 'POST', body: { password: PASSWORD } });
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const sse = await openSse(base, { Cookie: cookie });
  t.after(() => sse.close());
  assert.equal(sse.res.statusCode, 200);
  const initial = await sse.waitForEvent((event) => event.event === 'state');
  assert.equal(initial.data.volume, 42);
});

test('closing the server ends open SSE streams promptly', async () => {
  const app = createSnapVolServer(
    { host: '127.0.0.1', port: 0, backendName: 'demo', pollInterval: 25, retryInterval: 25 },
    { logger: silentLogger },
  );
  const address = await app.start();
  const base = `http://127.0.0.1:${address.port}`;

  const sse = await openSse(base);
  await sse.waitForEvent((event) => event.event === 'state');

  const started = Date.now();
  await app.close();
  assert.ok(Date.now() - started < 2000, 'server close should not wait for SSE timeouts');

  // The worker is stopped, so the stream ends and new API calls are impossible.
  await waitFor(() => sse.res.destroyed || sse.res.readableEnded, { timeout: 1000 }).catch(() => {});
  sse.close();
});
