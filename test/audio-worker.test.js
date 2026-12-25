import test from 'node:test';
import assert from 'node:assert/strict';

import { AudioBackendError } from '../src/audio/errors.js';
import {
  FakeBackend,
  createWorker,
  waitFor,
} from './support/helpers.js';

test('reads and normalizes the initial state', async (t) => {
  const fake = new FakeBackend({ volume: 30 });
  const worker = await createWorker(t, () => fake);

  const state = await worker.getState();
  assert.equal(state.volume, 30);
  assert.equal(state.muted, false);
  assert.equal(state.device, 'Fake Speakers');
  assert.equal(state.backend, 'fake');
  assert.equal(state.revision, 1);
  assert.match(state.updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual(worker.snapshot, state);
});

test('setting a positive volume unmutes first', async (t) => {
  const fake = new FakeBackend({ volume: 30, muted: true });
  const worker = await createWorker(t, () => fake);
  await worker.getState();
  fake.calls = [];

  const state = await worker.setVolume(35);
  assert.equal(state.volume, 35);
  assert.equal(state.muted, false);
  assert.deepEqual(fake.calls, [
    ['setMuted', false],
    ['setVolume', 35],
  ]);
});

test('setting volume to zero keeps the mute flag', async (t) => {
  const fake = new FakeBackend({ volume: 25, muted: true });
  const worker = await createWorker(t, () => fake);
  await worker.getState();
  fake.calls = [];

  const state = await worker.setVolume(0);
  assert.equal(state.volume, 0);
  assert.equal(state.muted, true);
  assert.deepEqual(fake.calls, [['setVolume', 0]]);
});

test('stepping up unmutes and clamps at 100', async (t) => {
  const fake = new FakeBackend({ volume: 97, muted: true });
  const worker = await createWorker(t, () => fake);
  await worker.getState();

  const first = await worker.stepVolume(5);
  assert.equal(first.volume, 100);
  assert.equal(first.muted, false);

  const second = await worker.stepVolume(10);
  assert.equal(second.volume, 100);
  assert.equal(second.muted, false);
  assert.equal(second.revision, first.revision);
});

test('stepping down clamps at 0 and preserves mute', async (t) => {
  const fake = new FakeBackend({ volume: 3, muted: true });
  const worker = await createWorker(t, () => fake);
  await worker.getState();

  const first = await worker.stepVolume(-10);
  assert.equal(first.volume, 0);
  assert.equal(first.muted, true);

  fake.volume = 50;
  fake.muted = false;
  const second = await worker.stepVolume(-5);
  assert.equal(second.volume, 45);
  assert.equal(second.muted, false);
});

test('revision only changes when the state actually changes', async (t) => {
  const fake = new FakeBackend({ volume: 30, muted: false });
  const worker = await createWorker(t, () => fake);
  const first = await worker.getState();

  assert.equal((await worker.setVolume(30)).revision, first.revision);
  assert.equal((await worker.setMuted(false)).revision, first.revision);

  const second = await worker.setVolume(80);
  assert.equal(second.revision, first.revision + 1);
});

test('concurrent steps are serialized without lost updates', async (t) => {
  const fake = new FakeBackend({ volume: 0 });
  fake.delayMs = 2;
  const worker = await createWorker(t, () => fake);
  await worker.getState();

  const results = await Promise.all(
    Array.from({ length: 10 }, () => worker.stepVolume(1)),
  );

  assert.equal(fake.volume, 10);
  assert.deepEqual(
    results.map((state) => state.volume).sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  assert.equal((await worker.getState()).volume, 10);
});

test('polling detects changes made outside of SnapVol', async (t) => {
  const fake = new FakeBackend({ volume: 30 });
  const worker = await createWorker(t, () => fake);
  const first = await worker.getState();

  fake.volume = 77;
  fake.device = 'Headphones';
  await waitFor(() => worker.snapshot?.volume === 77);

  const snapshot = worker.snapshot;
  assert.equal(snapshot.device, 'Headphones');
  assert.ok(snapshot.revision > first.revision);
});

test('subscribers receive follow-up snapshots and can unsubscribe', async (t) => {
  const fake = new FakeBackend({ volume: 30 });
  const worker = await createWorker(t, () => fake);
  await worker.getState();

  const events = [];
  const unsubscribe = worker.subscribe((snapshot) => events.push(snapshot));

  await worker.setVolume(64);
  assert.equal(events.at(-1).volume, 64);

  unsubscribe();
  const count = events.length;
  await worker.setVolume(10);
  assert.equal(events.length, count);
});

test('initialization failures are retried until the backend is available', async (t) => {
  let attempts = 0;
  const created = [];
  const factory = () => {
    attempts += 1;
    if (attempts <= 2) throw new AudioBackendError('没有输出设备');
    const backend = new FakeBackend({ volume: 55 });
    created.push(backend);
    return backend;
  };

  const worker = await createWorker(t, factory);

  await assert.rejects(worker.getState(), /没有输出设备/);
  await waitFor(() => worker.snapshot?.volume === 55);
  assert.ok(attempts >= 3);
  assert.equal(created.length, 1);
  assert.equal((await worker.getState()).volume, 55);
});

test('backend write errors surface as AudioUnavailableError and are recoverable', async (t) => {
  const fake = new FakeBackend({ volume: 30 });
  const worker = await createWorker(t, () => fake);
  await worker.getState();

  fake.failWrite = true;
  await assert.rejects(worker.setVolume(50), (error) => {
    assert.equal(error.name, 'AudioUnavailableError');
    assert.match(error.message, /写入失败/);
    return true;
  });

  fake.failWrite = false;
  assert.equal((await worker.setVolume(50)).volume, 50);
});

test('stop notifies subscribers with null and rejects new commands', async (t) => {
  const fake = new FakeBackend({ volume: 30 });
  const worker = await createWorker(t, () => fake);
  await worker.getState();

  const events = [];
  worker.subscribe((snapshot) => events.push(snapshot));

  await worker.stop();
  assert.deepEqual(events, [null]);
  assert.equal(fake.closed, true);
  await assert.rejects(worker.getState(), /音频服务已停止/);
  await worker.stop(); // idempotent
});

test('a slow command times out for the caller without wedging the queue', async (t) => {
  const fake = new FakeBackend({ volume: 30 });
  fake.delayMs = 80;
  const worker = await createWorker(t, () => fake, {
    pollInterval: 5000,
    retryInterval: 5000,
    commandTimeout: 20,
  });

  await assert.rejects(worker.getState(), /响应超时/);

  // The timed-out task finishes in the background, then the next command works.
  await new Promise((resolve) => setTimeout(resolve, 100));
  fake.delayMs = 0;
  const state = await worker.getState();
  assert.equal(state.volume, 30);
});

test('a worker keeps retrying a failing backend factory until it recovers', async (t) => {
  const fake = new FakeBackend({ volume: 42 });
  let ready = false;
  const worker = await createWorker(
    t,
    () => {
      if (!ready) throw new AudioBackendError('设备未就绪');
      return fake;
    },
  );

  await assert.rejects(worker.getState(), /设备未就绪/);
  ready = true;
  await waitFor(() => worker.snapshot?.volume === 42);
});

// ------------------------------------------------------------ restore fade

test('restoreVolume with zero seconds behaves like setVolume', async (t) => {
  const fake = new FakeBackend({ volume: 20, muted: true });
  const worker = await createWorker(t, () => fake, { pollInterval: 5000 });
  await worker.getState();
  fake.calls = [];

  const state = await worker.restoreVolume(55, 0);
  assert.equal(state.volume, 55);
  assert.equal(state.muted, false);
  assert.deepEqual(fake.calls, [
    ['setMuted', false],
    ['setVolume', 55],
  ]);

  fake.calls = [];
  fake.muted = true;
  const zero = await worker.restoreVolume(0, 0);
  assert.equal(zero.volume, 0);
  assert.equal(zero.muted, true);
  assert.deepEqual(fake.calls, [['setVolume', 0]]);
});

test('restoreVolume fades gradually over the requested duration', async (t) => {
  const fake = new FakeBackend({ volume: 20, muted: false });
  const worker = await createWorker(t, () => fake, { pollInterval: 5000 });
  await worker.getState();
  fake.calls = [];

  const events = [];
  worker.subscribe((snapshot) => events.push(snapshot));

  const started = Date.now();
  const state = await worker.restoreVolume(60, 0.2);
  const elapsed = Date.now() - started;

  assert.equal(state.volume, 60);
  assert.equal(state.muted, false);
  assert.ok(elapsed >= 150, `fade finished too quickly: ${elapsed}ms`);
  assert.ok(elapsed < 2000, `fade took too long: ${elapsed}ms`);

  const volumes = fake.calls
    .filter(([method]) => method === 'setVolume')
    .map(([, volume]) => volume);
  assert.deepEqual(volumes, [30, 40, 50, 60]);
  const published = events.filter(Boolean).map((snapshot) => snapshot.volume);
  assert.ok(published.some((volume) => volume > 20 && volume < 60), 'intermediate state was not published');
  assert.equal(published.at(-1), 60);
  assert.equal(state.revision, events.at(-1).revision);
});

test('restoreVolume from muted fades in audibly from zero', async (t) => {
  const fake = new FakeBackend({ volume: 50, muted: true });
  const worker = await createWorker(t, () => fake, { pollInterval: 5000 });
  await worker.getState();
  fake.calls = [];

  const state = await worker.restoreVolume(30, 0.2);
  assert.equal(state.volume, 30);
  assert.equal(state.muted, false);

  assert.deepEqual(fake.calls[0], ['setVolume', 0]);
  assert.deepEqual(fake.calls[1], ['setMuted', false]);
  const volumes = fake.calls
    .filter(([method]) => method === 'setVolume')
    .map(([, volume]) => volume);
  assert.equal(volumes[0], 0);
  assert.equal(volumes.at(-1), 30);
  for (let i = 1; i < volumes.length; i += 1) {
    assert.ok(volumes[i] >= volumes[i - 1], `volumes should rise: ${volumes}`);
  }
});

test('restoreVolume to zero fades down and preserves the mute flag', async (t) => {
  const fake = new FakeBackend({ volume: 40, muted: true });
  const worker = await createWorker(t, () => fake, { pollInterval: 5000 });
  await worker.getState();
  fake.calls = [];

  const state = await worker.restoreVolume(0, 0.15);
  assert.equal(state.volume, 0);
  assert.equal(state.muted, true);
  assert.equal(fake.calls.some(([method, value]) => method === 'setMuted' && value === false), false);

  const volumes = fake.calls
    .filter(([method]) => method === 'setVolume')
    .map(([, volume]) => volume);
  assert.ok(volumes.length >= 2);
  assert.equal(volumes.at(-1), 0);
  for (let i = 1; i < volumes.length; i += 1) {
    assert.ok(volumes[i] <= volumes[i - 1], `volumes should fall: ${volumes}`);
  }
});

test('restoreVolume is immediate when already at the target and unmuted', async (t) => {
  const fake = new FakeBackend({ volume: 50, muted: false });
  const worker = await createWorker(t, () => fake, { pollInterval: 5000 });
  await worker.getState();
  fake.calls = [];

  const started = Date.now();
  const state = await worker.restoreVolume(50, 5);
  const elapsed = Date.now() - started;

  assert.equal(state.volume, 50);
  assert.equal(state.muted, false);
  assert.ok(elapsed < 300, `no-op restore should not wait for the fade: ${elapsed}ms`);
  assert.deepEqual(fake.calls, []);
});

test('getState returns the latest snapshot immediately during a fade', async (t) => {
  const fake = new FakeBackend({ volume: 0, muted: false });
  const worker = await createWorker(t, () => fake, { pollInterval: 5000 });
  await worker.getState();

  const fade = worker.restoreVolume(100, 5);
  await waitFor(() => (worker.snapshot?.volume ?? 0) >= 2);

  const started = Date.now();
  const state = await worker.getState();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 200, `getState blocked behind the fade for ${elapsed}ms`);
  assert.ok(state.volume >= 2 && state.volume < 100);
  assert.equal(state.volume, worker.snapshot.volume);

  worker.cancelRestore();
  const final = await fade;
  assert.equal(final.volume, fake.volume);
});

test('cancelRestore stops the fade early and resolves with the interrupted state', async (t) => {
  const fake = new FakeBackend({ volume: 0, muted: false });
  const worker = await createWorker(t, () => fake, { pollInterval: 5000 });
  await worker.getState();

  const started = Date.now();
  const fade = worker.restoreVolume(100, 5);
  await waitFor(() => (worker.snapshot?.volume ?? 0) >= 3);

  assert.equal(worker.cancelRestore(), true);
  const state = await fade;
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `cancel should resolve promptly, took ${elapsed}ms`);
  assert.ok(state.volume >= 3 && state.volume < 100);
  assert.equal(fake.volume, state.volume);

  const stoppedAt = fake.volume;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(fake.volume, stoppedAt, 'fade kept writing after cancellation');
  assert.equal(worker.cancelRestore(), false);
});

test('a mutating command cancels an active fade automatically', async (t) => {
  const fake = new FakeBackend({ volume: 0, muted: false });
  const worker = await createWorker(t, () => fake, { pollInterval: 5000 });
  await worker.getState();

  const started = Date.now();
  const fade = worker.restoreVolume(100, 5);
  await waitFor(() => (worker.snapshot?.volume ?? 0) >= 3);

  const result = await worker.setVolume(33);
  const elapsed = Date.now() - started;
  assert.equal(result.volume, 33);
  assert.equal(fake.volume, 33);
  assert.ok(elapsed < 1500, `setVolume waited for the fade, took ${elapsed}ms`);

  const interrupted = await fade;
  assert.ok(interrupted.volume >= 3 && interrupted.volume < 100);

  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(fake.volume, 33, 'fade resumed after a newer command');
});

test('stepVolume and setMuted also cancel an active fade', async (t) => {
  const fake = new FakeBackend({ volume: 0, muted: false });
  const worker = await createWorker(t, () => fake, { pollInterval: 5000 });
  await worker.getState();

  const fade = worker.restoreVolume(100, 5);
  await waitFor(() => (worker.snapshot?.volume ?? 0) >= 3);
  const stepped = await worker.stepVolume(1);
  await fade;
  assert.equal(stepped.volume, fake.volume);
  assert.ok(stepped.volume < 100);

  const fade2 = worker.restoreVolume(100, 5);
  await waitFor(() => (worker.snapshot?.volume ?? 0) > stepped.volume);
  const muted = await worker.setMuted(true);
  await fade2;
  assert.equal(muted.muted, true);
  assert.equal(fake.muted, true);
  const stoppedAt = fake.volume;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(fake.volume, stoppedAt);
});
