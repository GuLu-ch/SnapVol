/** Linux backend using pactl (PulseAudio / PipeWire). */

import { execFile } from 'node:child_process';
import { AudioBackendError } from './errors.js';
import { clampVolume } from './util.js';

const VOLUME_RE = /\/\s*(\d+)%/;
const MUTE_RE = /Mute:\s*(yes|no)/i;
const DEFAULT_SINK_RE = /^Default Sink:\s*(.+)$/m;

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

function isMissingBinary(error) {
  return error?.code === 'ENOENT';
}

function isTimeout(error) {
  return Boolean(error?.killed && error?.signal);
}

export class LinuxBackend {
  name = 'linux';

  constructor({ runner = defaultRunner, timeoutMs = 5000 } = {}) {
    this._runner = runner;
    this._timeoutMs = timeoutMs;
    this._descriptions = new Map();
  }

  async _run(args) {
    const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
    try {
      const result = await this._runner('pactl', args, {
        timeout: this._timeoutMs,
        env,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      return String(result?.stdout ?? '');
    } catch (error) {
      if (isMissingBinary(error)) {
        throw new AudioBackendError(
          '未找到 pactl 命令，请安装 pulseaudio-utils 或 pipewire-pulse。',
          { cause: error },
        );
      }
      if (isTimeout(error)) {
        throw new AudioBackendError('pactl 执行超时。', { cause: error });
      }
      const detail = String(error?.stderr ?? '')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      const reason = detail.at(-1) || error?.message || '未知错误';
      throw new AudioBackendError(`pactl 执行失败：${reason}`, { cause: error });
    }
  }

  async _defaultSink() {
    try {
      const output = await this._run(['get-default-sink']);
      const first = output.trim().split(/\r?\n/)[0]?.trim();
      if (first) return first;
      throw new AudioBackendError('pactl 未返回默认输出设备。');
    } catch (firstError) {
      // Older PulseAudio releases lack `get-default-sink`.
      try {
        const info = await this._run(['info']);
        const match = DEFAULT_SINK_RE.exec(info);
        if (match) return match[1].trim();
      } catch {
        // Fall through and surface the original error.
      }
      throw firstError;
    }
  }

  async _deviceName(sink) {
    if (!this._descriptions.has(sink)) {
      try {
        const listing = await this._run(['list', 'sinks']);
        let current = null;
        for (const rawLine of listing.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (line.startsWith('Name:')) {
            current = line.slice('Name:'.length).trim();
          } else if (line.startsWith('Description:') && current) {
            this._descriptions.set(current, line.slice('Description:'.length).trim());
            current = null;
          }
        }
      } catch {
        return sink;
      }
    }
    return this._descriptions.get(sink) || sink;
  }

  async getState() {
    const sink = await this._defaultSink();
    const volumeOutput = await this._run(['get-sink-volume', '@DEFAULT_SINK@']);
    const muteOutput = await this._run(['get-sink-mute', '@DEFAULT_SINK@']);

    const volumeMatch = VOLUME_RE.exec(volumeOutput);
    const muteMatch = MUTE_RE.exec(muteOutput);
    if (!volumeMatch || !muteMatch) {
      throw new AudioBackendError('无法解析 pactl 输出。');
    }

    return {
      volume: clampVolume(Number(volumeMatch[1])),
      muted: muteMatch[1].toLowerCase() === 'yes',
      device: await this._deviceName(sink),
      backend: this.name,
    };
  }

  async setVolume(volume) {
    await this._run(['set-sink-volume', '@DEFAULT_SINK@', `${clampVolume(volume)}%`]);
  }

  async setMuted(muted) {
    await this._run(['set-sink-mute', '@DEFAULT_SINK@', muted ? '1' : '0']);
  }
}
