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
