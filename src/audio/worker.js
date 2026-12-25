/** AudioWorker: serializes backend access, polls for external changes and
 * broadcasts state snapshots to subscribers (used by the SSE endpoint).
 */

import { AudioBackendError, AudioUnavailableError } from './errors.js';
import { clampVolume, normalizeState, statesEqual } from './util.js';

const DEFAULT_POLL_INTERVAL = 400;
const DEFAULT_RETRY_INTERVAL = 2000;
const DEFAULT_COMMAND_TIMEOUT = 10000;

export class AudioWorker {
  constructor(backendFactory, options = {}) {
    if (typeof backendFactory !== 'function') {
      throw new TypeError('backendFactory must be a function');
    }

    this._factory = backendFactory;
    this._pollInterval = Math.max(5, options.pollInterval ?? DEFAULT_POLL_INTERVAL);
    this._retryInterval = Math.max(5, options.retryInterval ?? DEFAULT_RETRY_INTERVAL);
    this._commandTimeout = options.commandTimeout ?? DEFAULT_COMMAND_TIMEOUT;
    this._logger = options.logger ?? console;

    this._backend = null;
    this._initializing = null;
    this._lastInitError = null;
    this._lastInitLog = null;
    this._lastPollError = null;

    this._state = null;
    this._snapshot = null;
    this._revision = 0;
    this._updatedAt = null;

    this._queue = [];
    this._running = false;
    this._pollTimer = null;
    this._stopped = false;
    this._stopPromise = null;

    this._subscribers = new Map();
    this._nextSubscriberId = 1;

    // Initialize in the background. Commands and the poll loop await the same
    // in-flight promise, so only one helper process is ever spawned.
    this._tryInitialize().catch(() => {});
    this._schedulePoll(this._pollInterval);
  }

  // ------------------------------------------------------------- public API

  /** Read fresh state from the backend and return the authoritative snapshot. */
  getState() {
    return this._enqueue(() => this._readAndPublish());
  }

  /** Set absolute volume (0-100). A positive level automatically unmutes. */
  setVolume(volume) {
    const target = clampVolume(volume);
    return this._enqueue(() => this._applyVolume(target, 'set'));
  }

  /** Change volume relative to its current value, clamped to 0-100. */
  stepVolume(delta) {
    const numeric = Math.trunc(Number(delta));
    const amount = Number.isFinite(numeric) ? numeric : 0;
    return this._enqueue(() => this._applyVolume(amount, 'step'));
  }

  /** Set the mute flag explicitly. */
  setMuted(muted) {
    const value = Boolean(muted);
    return this._enqueue(() => this._applyMute(value));
  }

  /** Most recent snapshot without touching the backend. */
  get snapshot() {
    return this._snapshot ? { ...this._snapshot } : null;
  }

  /**
   * Subscribe to state changes. The listener receives a snapshot on every
   * change and `null` when the worker stops. Returns an unsubscribe function.
   */
  subscribe(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('listener must be a function');
    }
    const id = this._nextSubscriberId++;
    this._subscribers.set(id, listener);
    return () => {
      this._subscribers.delete(id);
    };
  }

  /** Stop polling, reject queued commands and notify subscribers with null. */
  stop() {
    if (this._stopPromise) return this._stopPromise;

    this._stopped = true;
    if (this._pollTimer) {
      clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
    this._rejectQueued();

    this._stopPromise = (async () => {
      if (this._initializing) {
        try {
          await this._initializing;
        } catch {
          // Initialization failures are already logged.
        }
      }
      const backend = this._backend;
      this._backend = null;
      if (backend) await this._closeBackend(backend);
      this._rejectQueued();

      const listeners = [...this._subscribers.values()];
      this._subscribers.clear();
      for (const listener of listeners) {
        try {
          listener(null);
        } catch {
          // Ignore listener errors during shutdown.
        }
      }
    })();

    return this._stopPromise;
  }

  // ----------------------------------------------------------- command queue

  _enqueue(task) {
    if (this._stopped) {
      return Promise.reject(new AudioUnavailableError('音频服务已停止。'));
    }
    return new Promise((resolve, reject) => {
      this._queue.push({ task, resolve, reject });
      this._startNext();
    });
  }

  _startNext() {
    if (this._running) return;
    if (this._stopped) {
      this._rejectQueued();
      return;
    }
    const entry = this._queue.shift();
    if (!entry) return;

    this._running = true;
    let settled = false;
    let timer = null;

    const settle = (ok, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (ok) entry.resolve(value);
      else entry.reject(value);
    };

    timer = setTimeout(() => {
      settle(false, new AudioUnavailableError('音频服务响应超时。'));
    }, this._commandTimeout);

    Promise.resolve()
      .then(entry.task)
      .then(
        (value) => {
          settle(true, value);
          this._running = false;
          this._startNext();
        },
        (error) => {
          settle(false, this._wrapError(error));
          this._running = false;
          this._startNext();
        },
      );
  }

  _rejectQueued() {
    while (this._queue.length > 0) {
      this._queue.shift().reject(new AudioUnavailableError('音频服务已停止。'));
    }
  }

  _wrapError(error) {
    if (error instanceof AudioUnavailableError) return error;
    if (error instanceof AudioBackendError) {
      return new AudioUnavailableError(error.message, { cause: error });
    }
    this._log('error', `音频命令执行失败：${error?.stack || error}`);
    return new AudioUnavailableError('音频控制发生内部错误。', { cause: error });
  }

  // ------------------------------------------------------------- backend use

  _log(level, message) {
    const logger = this._logger;
    const fn = logger && logger[level];
    if (typeof fn === 'function') {
      fn.call(logger, `[snapvol] ${message}`);
    }
  }

  async _closeBackend(backend) {
    const close = backend && backend.close;
    if (typeof close !== 'function') return;
    try {
      await close.call(backend);
    } catch (error) {
      this._log('warn', `关闭音频后端时出错：${error?.message || error}`);
    }
  }

  _tryInitialize() {
    if (this._backend) return Promise.resolve(true);
    if (this._initializing) return this._initializing;

    this._initializing = (async () => {
      try {
        const backend = await this._factory();
        if (this._stopped) {
          await this._closeBackend(backend);
          return false;
        }
        this._backend = backend;
        this._lastInitError = null;
        this._lastInitLog = null;
        this._lastPollError = null;
        this._log('info', `音频后端已就绪：${backend?.name || 'unknown'}`);
        return true;
      } catch (error) {
        const message =
          error instanceof AudioBackendError
            ? error.message
            : `音频后端初始化失败：${error?.message || error}`;
        this._lastInitError = message;
        if (this._lastInitLog !== message) {
          this._log('warn', `${message}（将自动重试）`);
          this._lastInitLog = message;
        }
        return false;
      }
    })().finally(() => {
      this._initializing = null;
    });

    return this._initializing;
  }

  async _ensureBackend() {
    if (this._backend) return this._backend;
    if (this._stopped) throw new AudioUnavailableError('音频服务已停止。');
    const ok = await this._tryInitialize();
    if (!ok || !this._backend) {
      throw new AudioUnavailableError(
        this._lastInitError || '音频后端不可用，请检查系统输出设备。',
      );
    }
    return this._backend;
  }

  async _readAndPublish() {
    const backend = await this._ensureBackend();
    const raw = await backend.getState();
    return this._publish(normalizeState(raw, backend.name));
  }

  async _applyVolume(value, mode) {
    const backend = await this._ensureBackend();
    const current = normalizeState(await backend.getState(), backend.name);

    let target;
    let unmute;
    if (mode === 'set') {
      target = clampVolume(value);
      unmute = target > 0 && current.muted;
    } else {
      target = clampVolume(current.volume + value);
      unmute = value > 0 && target > 0 && current.muted;
    }

    if (unmute) await backend.setMuted(false);
    if (target !== current.volume) await backend.setVolume(target);

    return this._publish(normalizeState(await backend.getState(), backend.name));
  }

  async _applyMute(muted) {
    const backend = await this._ensureBackend();
    const current = normalizeState(await backend.getState(), backend.name);
    if (current.muted !== muted) await backend.setMuted(muted);
    return this._publish(normalizeState(await backend.getState(), backend.name));
  }

  // ---------------------------------------------------------- poll & publish

  _schedulePoll(delay) {
    if (this._stopped) return;
    this._pollTimer = setTimeout(() => {
      this._pollTimer = null;
      if (this._stopped) return;
      this._enqueue(() => this._pollTask())
        .catch(() => {})
        .finally(() => {
          if (!this._stopped) {
            this._schedulePoll(this._backend ? this._pollInterval : this._retryInterval);
          }
        });
    }, delay);
  }

  async _pollTask() {
    try {
      if (!this._backend) {
        const ok = await this._tryInitialize();
        if (!ok) return;
      }
      const backend = this._backend;
      if (!backend) return;
      const state = normalizeState(await backend.getState(), backend.name);
      if (this._lastPollError !== null) {
        this._log('info', '系统音量轮询已恢复。');
        this._lastPollError = null;
      }
      this._publish(state);
    } catch (error) {
      const message = error?.message || String(error);
      if (message !== this._lastPollError) {
        this._log('warn', `轮询系统音量失败：${message}`);
        this._lastPollError = message;
      }
    }
  }

  _publish(state) {
    if (this._state && statesEqual(this._state, state)) {
      return { ...this._snapshot };
    }

    this._state = state;
    this._revision += 1;
    this._updatedAt = new Date().toISOString();
    const snapshot = Object.freeze({
      ...state,
      revision: this._revision,
      updated_at: this._updatedAt,
    });
    this._snapshot = snapshot;

    for (const listener of [...this._subscribers.values()]) {
      try {
        listener({ ...snapshot });
      } catch (error) {
        this._log('error', `状态订阅者回调出错：${error?.message || error}`);
      }
    }
    return { ...snapshot };
  }
}

export { AudioUnavailableError };
