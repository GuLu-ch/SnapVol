/** In-memory backend used for demos, UI development and tests. */

import { clampVolume } from './util.js';

export class DemoBackend {
  name = 'demo';

  constructor({
    initialVolume = 42,
    muted = false,
    device = 'Demo Speakers (模拟设备)',
  } = {}) {
    this._volume = clampVolume(initialVolume);
    this._muted = Boolean(muted);
    this._device = device;
  }

  async getState() {
    return {
      volume: this._volume,
      muted: this._muted,
      device: this._device,
      backend: this.name,
    };
  }

  async setVolume(volume) {
    this._volume = clampVolume(volume);
  }

  async setMuted(muted) {
    this._muted = Boolean(muted);
  }
}
