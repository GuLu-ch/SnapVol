import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

import {
  BACKEND_NAMES,
  DemoBackend,
  LinuxBackend,
  MacOSBackend,
  WindowsBackend,
  createBackend,
  resolveBackendName,
} from '../src/audio/index.js';
import { AudioBackendError } from '../src/audio/errors.js';

// ------------------------------------------------------------------ demo


test('DemoBackend clamps volume and stores mute state', async () => {
  const backend = new DemoBackend({ initialVolume: 120, muted: true });
  assert.deepEqual(await backend.getState(), {
    volume: 100,
    muted: true,
    device: 'Demo Speakers (模拟设备)',
    backend: 'demo',
  });

  await backend.setVolume(-5);
  await backend.setMuted(false);
  const state = await backend.getState();
  assert.equal(state.volume, 0);
  assert.equal(state.muted, false);
});

test('createBackend resolves explicit names and rejects unknown ones', () => {
  assert.ok(createBackend('demo') instanceof DemoBackend);
  assert.deepEqual(BACKEND_NAMES, ['windows', 'linux', 'macos', 'demo']);
  assert.equal(resolveBackendName('  Demo '), 'demo');
  assert.throws(() => createBackend('does-not-exist'), AudioBackendError);
});

// ----------------------------------------------------------------- linux


function createLinuxRunner(overrides = {}) {
  const calls = [];
  const responses = {
    'get-default-sink': { stdout: 'alsa_output.pci.analog-stereo\n' },
    'get-sink-volume @DEFAULT_SINK@': {
      stdout:
        'Volume: front-left: 26214 /  40% / -23.88 dB,   front-right: 26214 /  40% / -23.88 dB\n',
    },
    'get-sink-mute @DEFAULT_SINK@': { stdout: 'Mute: no\n' },
    'list sinks': {
      stdout:
        'Sink #0\n\tState: RUNNING\n\tName: alsa_output.pci.analog-stereo\n\tDescription: Built-in Audio Analog Stereo\n',
    },
    'set-sink-volume @DEFAULT_SINK@ 55%': { stdout: '' },
    'set-sink-mute @DEFAULT_SINK@ 1': { stdout: '' },
    'set-sink-mute @DEFAULT_SINK@ 0': { stdout: '' },
    ...overrides,
  };

  const runner = async (file, args, options) => {
    calls.push({ file, args, options });
    const response = responses[args.join(' ')];
    if (!response) throw new Error(`unexpected pactl call: ${args.join(' ')}`);
    if (response instanceof Error) throw response;
    return { stdout: response.stdout ?? '', stderr: response.stderr ?? '' };
  };
  runner.calls = calls;
  return runner;
}

test('LinuxBackend parses state, caches device names and sends pactl commands', async () => {
  const runner = createLinuxRunner();
  const backend = new LinuxBackend({ runner });

  const state = await backend.getState();
  assert.deepEqual(state, {
    volume: 40,
    muted: false,
    device: 'Built-in Audio Analog Stereo',
    backend: 'linux',
  });

  await backend.getState();
  const listCalls = runner.calls.filter((call) => call.args.join(' ') === 'list sinks');
  assert.equal(listCalls.length, 1);

  await backend.setVolume(55);
  await backend.setMuted(true);
  await backend.setMuted(false);

  const commands = runner.calls.map((call) => call.args);
  assert.deepEqual(commands.slice(-3), [
    ['set-sink-volume', '@DEFAULT_SINK@', '55%'],
    ['set-sink-mute', '@DEFAULT_SINK@', '1'],
    ['set-sink-mute', '@DEFAULT_SINK@', '0'],
  ]);
  assert.equal(runner.calls[0].file, 'pactl');
  assert.equal(runner.calls[0].options.env.LC_ALL, 'C');
  assert.equal(runner.calls[0].options.env.LANG, 'C');
});

test('LinuxBackend parses muted output', async () => {
  const runner = createLinuxRunner({
    'get-sink-mute @DEFAULT_SINK@': { stdout: 'Mute: yes\n' },
  });
  assert.equal((await new LinuxBackend({ runner }).getState()).muted, true);
});

test('LinuxBackend falls back to `pactl info` for older releases', async () => {
  const unsupported = Object.assign(new Error('Unknown command'), { code: 1, stderr: '' });
  const runner = createLinuxRunner({
    'get-default-sink': unsupported,
    info: { stdout: 'Server Name: pulseaudio\nDefault Sink: fallback.sink\n' },
  });

  const state = await new LinuxBackend({ runner }).getState();
  assert.equal(state.device, 'fallback.sink');
  assert.equal(state.volume, 40);
});

test('LinuxBackend reports missing binary, failed commands and bad output', async () => {
  const missing = Object.assign(new Error('spawn pactl ENOENT'), { code: 'ENOENT' });
  const runner = createLinuxRunner({ 'get-default-sink': missing });
  await assert.rejects(
    new LinuxBackend({ runner }).getState(),
    /未找到 pactl 命令/,
  );

  const failed = Object.assign(new Error('Command failed'), {
    code: 1,
    stderr: 'Connection failure\n',
  });
  const failingRunner = createLinuxRunner({
    'get-sink-volume @DEFAULT_SINK@': failed,
  });
  await assert.rejects(
    new LinuxBackend({ runner: failingRunner }).getState(),
    /Connection failure/,
  );

  const garbageRunner = createLinuxRunner({
    'get-sink-volume @DEFAULT_SINK@': { stdout: 'garbage' },
  });
  await assert.rejects(
    new LinuxBackend({ runner: garbageRunner }).getState(),
    /无法解析 pactl 输出/,
  );
});

// ----------------------------------------------------------------- macos


function createMacRunner(overrides = {}) {
  const calls = [];
  const responses = {
    'get volume settings': {
      stdout: 'output volume:65, input volume:50, alert volume:100, output muted:false\n',
    },
    'set volume output volume 31': { stdout: '' },
    'set volume output muted true': { stdout: '' },
    'set volume output muted false': { stdout: '' },
    ...overrides,
  };

  const runner = async (file, args, options) => {
    calls.push({ file, args, options });
    const response = responses[args[1]];
    if (!response) throw new Error(`unexpected osascript call: ${args[1]}`);
    if (response instanceof Error) throw response;
    return { stdout: response.stdout ?? '', stderr: response.stderr ?? '' };
  };
  runner.calls = calls;
  return runner;
}

test('MacOSBackend parses state and sends AppleScript commands', async () => {
  const runner = createMacRunner();
  const backend = new MacOSBackend({ runner });

  assert.deepEqual(await backend.getState(), {
    volume: 65,
    muted: false,
    device: 'macOS 系统输出',
    backend: 'macos',
  });

  await backend.setVolume(31);
  await backend.setMuted(true);
  await backend.setMuted(false);

  assert.deepEqual(
    runner.calls.map((call) => call.args),
    [
      ['-e', 'get volume settings'],
      ['-e', 'set volume output volume 31'],
      ['-e', 'set volume output muted true'],
      ['-e', 'set volume output muted false'],
    ],
  );
  assert.equal(runner.calls[0].file, 'osascript');
});

test('MacOSBackend handles muted state and errors', async () => {
  const muted = createMacRunner({
    'get volume settings': { stdout: 'output volume:12, output muted:true\n' },
  });
  assert.deepEqual(await new MacOSBackend({ runner: muted }).getState(), {
    volume: 12,
    muted: true,
    device: 'macOS 系统输出',
    backend: 'macos',
  });

  const garbage = createMacRunner({ 'get volume settings': { stdout: 'nonsense' } });
  await assert.rejects(new MacOSBackend({ runner: garbage }).getState(), /无法解析 osascript 输出/);

  const denied = Object.assign(new Error('Command failed'), {
    code: 1,
    stderr: 'execution error: not allowed\n',
  });
  const failing = createMacRunner({ 'get volume settings': denied });
  await assert.rejects(new MacOSBackend({ runner: failing }).getState(), /not allowed/);
});

// --------------------------------------------------------------- windows


class FakeChild extends EventEmitter {
  constructor(onLine) {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.exitCode = null;
    this.killed = false;
    this.lines = [];
    this._onLine = onLine;

    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        for (const rawLine of chunk.toString('utf8').split('\n')) {
          const line = rawLine.trim();
          if (!line) continue;
          this.lines.push(line);
          const response = this._onLine(line, this);
          if (response) {
            queueMicrotask(() => {
              if (this.exitCode === null) {
                this.stdout.write(`${JSON.stringify(response)}\n`);
              }
            });
          }
        }
        callback();
      },
    });
  }

  crash(code = 1) {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    queueMicrotask(() => this.emit('exit', code, null));
  }

  kill() {
    if (this.killed) return true;
    this.killed = true;
    if (this.exitCode === null) {
      this.exitCode = 0;
      queueMicrotask(() => this.emit('exit', 0, null));
    }
    return true;
  }
}

function fakeWindowsState() {
  return { volume: 42, muted: false, device: '扬声器 (Realtek(R) Audio)' };
}

function defaultHelperHandler(state) {
  return (line) => {
    const match = /^(\d+)\s+(.*)$/.exec(line);
    if (!match) return null;
    const id = Number(match[1]);
    const command = match[2];
    if (command === 'quit') return null;
    if (command === 'read') return { id, ok: true, data: { ...state } };

    let m = /^setVolume (\d+)$/.exec(command);
    if (m) {
      state.volume = Number(m[1]);
      return { id, ok: true, data: { ...state } };
    }
    m = /^setMuted ([01])$/.exec(command);
    if (m) {
      state.muted = m[1] === '1';
      return { id, ok: true, data: { ...state } };
    }
    return { id, ok: false, error: `Unknown command: ${command}` };
  };
}

function createFakeWindowsSpawn(handler) {
  const children = [];
  const spawnCalls = [];
  const spawnImpl = (command, args, options) => {
    const index = children.length;
    const child = new FakeChild((line, current) => handler(line, current, index));
    children.push(child);
    spawnCalls.push({ command, args, options });
    return child;
  };
  return { spawnImpl, children, spawnCalls };
}

test('WindowsBackend speaks the line protocol and normalizes state', async () => {
  const state = fakeWindowsState();
  const { spawnImpl, children, spawnCalls } = createFakeWindowsSpawn(defaultHelperHandler(state));
  const backend = new WindowsBackend({ spawnImpl });

  assert.deepEqual(await backend.getState(), {
    volume: 42,
    muted: false,
    device: '扬声器 (Realtek(R) Audio)',
    backend: 'windows',
  });

  await backend.setVolume(37);
  await backend.setMuted(true);
  assert.equal(state.volume, 37);
  assert.equal(state.muted, true);

  const commands = children[0].lines.map((line) => line.replace(/^\d+\s+/, ''));
  assert.deepEqual(commands, ['read', 'setVolume 37', 'setMuted 1']);

  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, 'powershell.exe');
  assert.ok(spawnCalls[0].args.includes('-File'));
  assert.ok(spawnCalls[0].args.some((arg) => arg.endsWith('windows-audio.ps1')));
  assert.equal(spawnCalls[0].options.windowsHide, true);

  await backend.close();
  assert.equal(children[0].killed, true);
});

test('WindowsBackend maps helper errors to Chinese messages', async () => {
  let reads = 0;
  const state = fakeWindowsState();
  const { spawnImpl } = createFakeWindowsSpawn((line, child, index) => {
    const match = /^(\d+)\s+(.*)$/.exec(line);
    if (!match) return null;
    const id = Number(match[1]);
    if (match[2] === 'read') {
      reads += 1;
      if (reads === 1) {
        return { id, ok: false, error: 'No active audio output device was found.' };
      }
    }
    return defaultHelperHandler(state)(line, child, index);
  });

  const backend = new WindowsBackend({ spawnImpl });
  await assert.rejects(backend.getState(), /未找到可用的音频输出设备/);
  assert.equal((await backend.getState()).volume, 42);
  await backend.close();
});

test('WindowsBackend rejects pending work when the helper crashes, then respawns', async () => {
  const state = fakeWindowsState();
  const normal = defaultHelperHandler(state);
  const { spawnImpl, children } = createFakeWindowsSpawn((line, child, index) => {
    if (index === 0) {
      child.stderr.write('boom\n');
      child.crash(1);
      return null;
    }
    return normal(line, child, index);
  });

  const backend = new WindowsBackend({ spawnImpl });
  await assert.rejects(backend.getState(), /异常退出：boom/);
  assert.equal(children.length, 1);

  assert.equal((await backend.getState()).volume, 42);
  assert.equal(children.length, 2);
  await backend.close();
});

test('WindowsBackend times out a hung helper, kills it and recovers lazily', async () => {
  const state = fakeWindowsState();
  const normal = defaultHelperHandler(state);
  const { spawnImpl, children } = createFakeWindowsSpawn((line, child, index) => {
    if (index === 0) return null; // First helper never answers.
    return normal(line, child, index);
  });

  const backend = new WindowsBackend({ spawnImpl, timeoutMs: 30 });
  await assert.rejects(backend.getState(), /响应超时/);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(children[0].killed, true);

  assert.equal((await backend.getState()).volume, 42);
  assert.equal(children.length, 2);
  await backend.close();
});

test('WindowsBackend maps spawn ENOENT to a helpful error', async () => {
  const child = new FakeChild(() => null);
  const spawnImpl = () => {
    queueMicrotask(() => {
      child.emit('error', Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' }));
    });
    return child;
  };
  const backend = new WindowsBackend({ spawnImpl });
  await assert.rejects(backend.getState(), /未找到 PowerShell/);
});

// Real hardware smoke test. Opt-in so `npm test` never changes your volume:
//   Windows PowerShell:  $env:SNAPVOL_TEST_REAL_AUDIO="1"; npm test
test(
  'Windows helper controls the real default output device',
  {
    skip:
      process.platform !== 'win32' || process.env.SNAPVOL_TEST_REAL_AUDIO !== '1',
  },
  async (t) => {
    const backend = new WindowsBackend();
    let original;
    try {
      original = await backend.getState();
    } catch (error) {
      await backend.close();
      if (/未找到可用|无法访问/.test(error.message)) {
        t.skip(`本机没有可用的默认输出设备：${error.message}`);
        return;
      }
      throw error;
    }

    try {
      await backend.setVolume(37);
      let state = await backend.getState();
      assert.equal(state.volume, 37);
      assert.equal(typeof state.device, 'string');
      assert.ok(state.device.length > 0);

      await backend.setMuted(false);
      state = await backend.getState();
      assert.equal(state.muted, false);

      await backend.setMuted(true);
      state = await backend.getState();
      assert.equal(state.muted, true);
    } finally {
      await backend.setMuted(original.muted);
      await backend.setVolume(original.volume);
      await backend.close();
    }
  },
);
