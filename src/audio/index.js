/** Backend selection for the host operating system. */

import { DemoBackend } from './demo.js';
import { AudioBackendError } from './errors.js';
import { LinuxBackend } from './linux.js';
import { MacOSBackend } from './macos.js';
import { WindowsBackend } from './windows.js';

export const BACKEND_NAMES = ['windows', 'linux', 'macos', 'demo'];

/** Resolve the backend name from an explicit value, env var or platform. */
export function resolveBackendName(explicit) {
  let chosen = String(explicit || process.env.SNAPVOL_BACKEND || '')
    .trim()
    .toLowerCase();

  if (!chosen) {
    switch (process.platform) {
      case 'win32':
        chosen = 'windows';
        break;
      case 'darwin':
        chosen = 'macos';
        break;
      case 'linux':
        chosen = 'linux';
        break;
      default:
        throw new AudioBackendError(`当前平台不受支持：${process.platform}`);
    }
  }

  if (!BACKEND_NAMES.includes(chosen)) {
    throw new AudioBackendError(
      `未知的音频后端：${chosen}（可选：${BACKEND_NAMES.join('、')}）`,
    );
  }
  return chosen;
}

/** Create a backend instance for the given (or auto-detected) name. */
export function createBackend(name) {
  const chosen = resolveBackendName(name);
  switch (chosen) {
    case 'demo':
      return new DemoBackend();
    case 'windows':
      return new WindowsBackend();
    case 'linux':
      return new LinuxBackend();
    case 'macos':
      return new MacOSBackend();
    default:
      throw new AudioBackendError(
        `未知的音频后端：${chosen}（可选：${BACKEND_NAMES.join('、')}）`,
      );
  }
}

export { AudioBackendError };
export { DemoBackend, LinuxBackend, MacOSBackend, WindowsBackend };
