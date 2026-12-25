/** Shared helpers for node:test suites (contains no tests itself). */

import { AudioBackendError } from '../../src/audio/errors.js';
import { clampVolume } from '../../src/audio/util.js';

export const silentLogger = {
  info() {},
  warn() {},
  error() {},
};

export class FakeBackend {
  constructor({ volume = 30, muted = false, device = 'Fake Speakers' } = {}) {
    this.name = 'fake';
    this.volume = volume;
    this.muted = muted;
    this.device = device;
    this.calls = [];
    this.failGet = false;
    this.failWrite = false;
    this.delayMs = 0;
    this.closed = false;
  }

  async _delay() {
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
  }

  async getState() {
    await this._delay();
    if (this.failGet) throw new AudioBackendError('读取失败');
    return {
      volume: this.volume,
      muted: this.muted,
      device: this.device,
      backend: this.name,
    };
  }

  async setVolume(volume) {
    await this._delay();
    this.calls.push(['setVolume', volume]);
    if (this.failWrite) throw new AudioBackendError('写入失败');
    this.volume = clampVolume(volume);
  }

  async setMuted(muted) {
    await this._delay();
    this.calls.push(['setMuted', muted]);
    if (this.failWrite) throw new AudioBackendError('写入失败');
    this.muted = Boolean(muted);
  }

  async close() {
    this.closed = true;
  }
}

export async function waitFor(predicate, { timeout = 2000, interval = 10 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error('condition was not met before timeout');
}

export function createWorker(t, backendFactory, options = {}) {
  // Imported lazily so helper tests can import without loading the worker.
  return import('../../src/audio/worker.js').then(({ AudioWorker }) => {
    const worker = new AudioWorker(backendFactory, {
      pollInterval: 20,
      retryInterval: 20,
      commandTimeout: 2000,
      logger: silentLogger,
      ...options,
    });
    t.after(() => worker.stop());
    return worker;
  });
}
