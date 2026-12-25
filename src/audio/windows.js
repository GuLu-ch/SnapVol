/** Windows Core Audio backend.
 *
 * Spawns a long-lived PowerShell helper (src/helpers/windows-audio.ps1) that
 * talks to IAudioEndpointVolume through an in-memory C# COM interop layer.
 * Requests and responses are single lines of JSON over stdio, so no native
 * Node addon or compiler is needed.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { AudioBackendError } from './errors.js';
import { clampVolume } from './util.js';

const HELPER_PATH = fileURLToPath(new URL('../helpers/windows-audio.ps1', import.meta.url));
const DEFAULT_TIMEOUT_MS = 8000;

const HELPER_ERRORS = new Map([
  ['No active audio output device was found.', '未找到可用的音频输出设备。'],
  [
    'Could not access the default output device volume control.',
    '无法访问默认输出设备的音量控制。',
  ],
  ['Failed to read system volume.', '读取系统音量失败。'],
  ['Failed to read mute state.', '读取静音状态失败。'],
  ['Failed to set system volume.', '设置系统音量失败。'],
  ['Failed to set mute state.', '设置静音状态失败。'],
]);

function translateHelperError(raw) {
  const message = String(raw ?? '').trim() || 'Windows audio operation failed.';
  if (HELPER_ERRORS.has(message)) return HELPER_ERRORS.get(message);
  if (message.startsWith('Failed to load the Windows audio interop:')) {
    return `加载 Windows 音频组件失败：${message.slice('Failed to load the Windows audio interop:'.length).trim()}`;
  }
  if (message.startsWith('Unknown command:')) {
    return 'Windows 音频辅助进程收到未知命令。';
  }
  return `Windows 音频操作失败：${message}`;
}

function lastLine(text) {
  const lines = String(text ?? '')
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) || '';
}

export class WindowsBackend {
  name = 'windows';

  constructor({
    spawnImpl = nodeSpawn,
    helperPath = HELPER_PATH,
    powershellPath = 'powershell.exe',
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}) {
    this._spawn = spawnImpl;
    this._helperPath = helperPath;
    this._powershellPath = powershellPath;
    this._timeoutMs = timeoutMs;
    this._child = null;
    this._rl = null;
    this._pending = new Map();
    this._nextId = 1;
    this._stderr = '';
    this._fatalError = null;
    this._closed = false;
  }

  _spawnHelper() {
    const args = [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      this._helperPath,
    ];

    let child;
    try {
      child = this._spawn(this._powershellPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      throw new AudioBackendError(
        error?.code === 'ENOENT'
          ? '未找到 PowerShell，无法启动 Windows 音频辅助进程。'
          : `无法启动 Windows 音频辅助进程：${error?.message || error}`,
        { cause: error },
      );
    }

    this._child = child;
    this._stderr = '';
    this._fatalError = null;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    this._rl = createInterface({ input: child.stdout });
    this._rl.on('line', (line) => this._handleLine(line));
    child.stderr.on('data', (chunk) => {
      this._stderr = (this._stderr + chunk).slice(-2000);
    });
    child.stdin.on('error', () => {
      // EPIPE is reported through the child's exit/error event.
    });
    child.on('error', (error) => {
      if (this._child === child) this._handleExit(error);
    });
    child.on('exit', (code, signal) => {
      if (this._child === child) this._handleExit(null, code, signal);
    });

    return child;
  }

  _handleLine(rawLine) {
    const line = String(rawLine ?? '').replace(/^\uFEFF/, '').trim();
    if (!line.startsWith('{')) return;

    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }

    if (message.id === 0 || message.id === '0') {
      if (message.ok === false) this._fatalError = String(message.error || '');
      return;
    }

    const entry = this._pending.get(String(message.id));
    if (!entry) return;
    this._pending.delete(String(message.id));
    clearTimeout(entry.timer);

    if (message.ok === true) {
      entry.resolve(message.data ?? {});
    } else {
      entry.reject(new AudioBackendError(translateHelperError(message.error)));
    }
  }

  _handleExit(error, code, signal) {
    const child = this._child;
    this._child = null;
    if (this._rl) {
      try {
        this._rl.close();
      } catch {
        // Ignore: the stream is already closing.
      }
      this._rl = null;
    }
    if (child?.stdout?.destroy) child.stdout.destroy();
    if (child?.stderr?.destroy) child.stderr.destroy();

    let reason;
    if (this._closed) {
      reason = 'Windows 音频后端已关闭。';
    } else if (error?.code === 'ENOENT') {
      reason = '未找到 PowerShell，无法启动 Windows 音频辅助进程。';
    } else {
      const detail =
        this._fatalError ||
        lastLine(this._stderr) ||
        (error?.message
          ? error.message
          : `辅助进程已退出（${code ?? signal ?? '未知状态'}）`);
      reason = `Windows 音频辅助进程异常退出：${detail}`;
    }
    this._rejectAll(reason);
  }

  _rejectAll(message) {
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new AudioBackendError(message));
    }
    this._pending.clear();
  }

  _request(command) {
    if (this._closed) {
      return Promise.reject(new AudioBackendError('Windows 音频后端已关闭。'));
    }
    if (!this._child || this._child.exitCode !== null || this._child.killed) {
      try {
        this._spawnHelper();
      } catch (error) {
        return Promise.reject(error);
      }
    }

    const id = this._nextId++;
    const key = String(id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(key)) return;
        this._pending.delete(key);
        reject(new AudioBackendError('Windows 音频辅助进程响应超时。'));
        // A hung helper cannot be trusted anymore; kill it and respawn lazily.
        const child = this._child;
        this._child = null;
        if (this._rl) {
          try {
            this._rl.close();
          } catch {
            // Ignore cleanup errors.
          }
          this._rl = null;
        }
        if (child) {
          try {
            child.kill();
          } catch {
            // Ignore cleanup errors.
          }
        }
        this._rejectAll('Windows 音频辅助进程已重启。');
      }, this._timeoutMs);

      this._pending.set(key, { resolve, reject, timer });

      try {
        this._child.stdin.write(`${id} ${command}\n`, 'utf8', (error) => {
          if (!error) return;
          const entry = this._pending.get(key);
          if (!entry) return;
          this._pending.delete(key);
          clearTimeout(entry.timer);
          entry.reject(new AudioBackendError('向 Windows 音频辅助进程发送命令失败。', { cause: error }));
        });
      } catch (error) {
        this._pending.delete(key);
        clearTimeout(timer);
        reject(new AudioBackendError('向 Windows 音频辅助进程发送命令失败。', { cause: error }));
      }
    });
  }

  async getState() {
    const data = await this._request('read');
    return {
      volume: clampVolume(data.volume),
      muted: Boolean(data.muted),
      device: String(data.device || 'Windows 默认输出设备'),
      backend: this.name,
    };
  }

  async setVolume(volume) {
    await this._request(`setVolume ${clampVolume(volume)}`);
  }

  async setMuted(muted) {
    await this._request(`setMuted ${muted ? 1 : 0}`);
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    const child = this._child;
    this._child = null;
    this._rejectAll('Windows 音频后端已关闭。');
    if (child) {
      try {
        child.stdin.write('0 quit\n');
        child.stdin.end();
      } catch {
        // Ignore: the process may already be gone.
      }
      try {
        child.kill();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

export const _internal = { HELPER_PATH, translateHelperError, DEFAULT_TIMEOUT_MS };
