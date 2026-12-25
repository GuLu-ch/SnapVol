/** macOS backend driven by the built-in osascript command. */

import { execFile } from 'node:child_process';
import { AudioBackendError } from './errors.js';
import { clampVolume } from './util.js';

const VOLUME_RE = /output volume:\s*(\d+)/;
const MUTE_RE = /output muted:\s*(true|false)/i;

function defaultRunner(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

export class MacOSBackend {
  name = 'macos';

  constructor({ runner = defaultRunner, timeoutMs = 5000 } = {}) {
    this._runner = runner;
    this._timeoutMs = timeoutMs;
  }

  async _run(script) {
    try {
      const result = await this._runner('osascript', ['-e', script], {
        timeout: this._timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      return String(result?.stdout ?? '');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new AudioBackendError('未找到 osascript 命令。', { cause: error });
      }
      if (error?.killed && error?.signal) {
        throw new AudioBackendError('osascript 执行超时。', { cause: error });
      }
      const detail = String(error?.stderr ?? '')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      const reason = detail.at(-1) || error?.message || '未知错误';
      throw new AudioBackendError(`osascript 执行失败：${reason}`, { cause: error });
    }
  }

  async getState() {
    const output = await this._run('get volume settings');
    const volumeMatch = VOLUME_RE.exec(output);
    const muteMatch = MUTE_RE.exec(output);
    if (!volumeMatch || !muteMatch) {
      throw new AudioBackendError('无法解析 osascript 输出。');
    }
    return {
      volume: clampVolume(Number(volumeMatch[1])),
      muted: muteMatch[1].toLowerCase() === 'true',
      device: 'macOS 系统输出',
      backend: this.name,
    };
  }

  async setVolume(volume) {
    await this._run(`set volume output volume ${clampVolume(volume)}`);
  }

  async setMuted(muted) {
    await this._run(`set volume output muted ${muted ? 'true' : 'false'}`);
  }
}
