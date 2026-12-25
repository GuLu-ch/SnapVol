import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ConfigError,
  DEFAULT_HOST,
  DEFAULT_PORT,
  loadConfig,
  parseCliArgs,
} from '../src/config.js';
import { formatBanner, runCli } from '../src/cli.js';
import { buildAccessUrls, getLanAddresses, isLoopbackHost } from '../src/network.js';

const INTERFACES = {
  Ethernet: [
    { address: '172.16.192.32', family: 'IPv4', internal: false },
    { address: 'fe80::1', family: 'IPv6', internal: false },
  ],
  Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  LinkLocal: [{ address: '169.254.1.2', family: 'IPv4', internal: false }],
  Wifi: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
  Duplicate: [{ address: '192.168.1.20', family: 4, internal: false }],
};

function captureIo() {
  return {
    logs: [],
    errors: [],
    log(message) {
      this.logs.push(String(message));
    },
    error(message) {
      this.errors.push(String(message));
    },
  };
}

// ------------------------------------------------------------------ config


test('parseCliArgs parses options and flags', () => {
  assert.deepEqual(parseCliArgs([]), {
    help: false,
    version: false,
    host: undefined,
    port: undefined,
    password: undefined,
    demo: false,
  });

  assert.deepEqual(
    parseCliArgs(['--host', '127.0.0.1', '--port', '9000', '--password', 'my pass', '--demo']),
    {
      help: false,
      version: false,
      host: '127.0.0.1',
      port: 9000,
      password: 'my pass',
      demo: true,
    },
  );

  assert.equal(parseCliArgs(['-h']).help, true);
  assert.equal(parseCliArgs(['--help']).help, true);
  assert.equal(parseCliArgs(['-v']).version, true);
  assert.equal(parseCliArgs(['--port', '0']).port, 0);
});

test('parseCliArgs rejects invalid arguments with ConfigError', () => {
  for (const argv of [
    ['--port', 'abc'],
    ['--port', '-1'],
    ['--port', '70000'],
    ['--port', '80.5'],
    ['--port'],
    ['--unknown'],
    ['positional'],
    ['--demo=yes'],
  ]) {
    assert.throws(() => parseCliArgs(argv), ConfigError, `argv: ${argv.join(' ')}`);
  }
});

test('loadConfig applies defaults, environment variables and CLI precedence', () => {
  const defaults = loadConfig([], {});
  assert.equal(defaults.host, DEFAULT_HOST);
  assert.equal(defaults.port, DEFAULT_PORT);
  assert.equal(defaults.password, '');
  assert.equal(defaults.backendName, '');
  assert.equal(defaults.cookieSecure, false);
  assert.equal(defaults.trustProxy, false);
  assert.equal(defaults.sessionTtlSeconds, 30 * 24 * 60 * 60);
  assert.equal(defaults.loginMaxAttempts, 5);

  const fromEnv = loadConfig([], {
    SNAPVOL_HOST: '127.0.0.1',
    SNAPVOL_PORT: '9001',
    SNAPVOL_PASSWORD: 'env-password',
    SNAPVOL_BACKEND: 'Linux',
    SNAPVOL_COOKIE_SECURE: 'true',
    SNAPVOL_TRUST_PROXY: '1',
    SNAPVOL_SECRET_KEY: 'signing-key',
    SNAPVOL_DATA_DIR: '.snapvol-test',
  });
  assert.equal(fromEnv.host, '127.0.0.1');
  assert.equal(fromEnv.port, 9001);
  assert.equal(fromEnv.password, 'env-password');
  assert.equal(fromEnv.backendName, 'linux');
  assert.equal(fromEnv.cookieSecure, true);
  assert.equal(fromEnv.trustProxy, true);
  assert.equal(fromEnv.secretKey, 'signing-key');
  assert.match(fromEnv.dataDir, /\.snapvol-test$/);

  const overridden = loadConfig(
    ['--host', '0.0.0.0', '--port', '8081', '--password', 'cli-password', '--demo'],
    {
      SNAPVOL_HOST: '127.0.0.1',
      SNAPVOL_PORT: '9001',
      SNAPVOL_PASSWORD: 'env-password',
      SNAPVOL_BACKEND: 'linux',
    },
  );
  assert.equal(overridden.host, '0.0.0.0');
  assert.equal(overridden.port, 8081);
  assert.equal(overridden.password, 'cli-password');
  assert.equal(overridden.backendName, 'demo');

  assert.throws(() => loadConfig([], { SNAPVOL_PORT: 'nope' }), ConfigError);
  assert.deepEqual(loadConfig(['--help'], {}), { help: true, version: false });
  assert.deepEqual(loadConfig(['-v'], {}), { help: false, version: true });
});

// ----------------------------------------------------------------- network


test('buildAccessUrls lists usable LAN URLs and skips loopback/link-local entries', () => {
  assert.deepEqual(buildAccessUrls('0.0.0.0', 8080, INTERFACES), [
    'http://172.16.192.32:8080',
    'http://192.168.1.20:8080',
    'http://localhost:8080',
  ]);
  assert.deepEqual(buildAccessUrls('127.0.0.1', 8080, INTERFACES), ['http://127.0.0.1:8080']);
  assert.deepEqual(buildAccessUrls('localhost', 8080, INTERFACES), ['http://localhost:8080']);
  assert.deepEqual(buildAccessUrls('::1', 8080, INTERFACES), ['http://[::1]:8080']);
  assert.deepEqual(buildAccessUrls('192.168.1.50', 8080, INTERFACES), ['http://192.168.1.50:8080']);
  assert.deepEqual(buildAccessUrls('::', 8080, {}), ['http://localhost:8080']);
});

test('network helpers handle loopback detection and empty interface lists', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('192.168.1.2'), false);
  assert.deepEqual(getLanAddresses(INTERFACES), ['172.16.192.32', '192.168.1.20']);
  assert.deepEqual(getLanAddresses({}), []);
});

// --------------------------------------------------------------------- CLI


test('formatBanner shows URLs, backend details and password warnings', () => {
  const demoBanner = formatBanner(
    { host: '0.0.0.0', password: '' },
    'demo',
    8080,
    INTERFACES,
  );
  assert.match(demoBanner, /SnapVol v0\.1\.0/);
  assert.match(demoBanner, /模拟后端/);
  assert.match(demoBanner, /http:\/\/172\.16\.192\.32:8080/);
  assert.match(demoBanner, /http:\/\/localhost:8080/);
  assert.match(demoBanner, /未启用访问密码/);

  const protectedBanner = formatBanner(
    { host: '127.0.0.1', password: 'secret' },
    'windows',
    9000,
    INTERFACES,
  );
  assert.match(protectedBanner, /Windows Core Audio/);
  assert.match(protectedBanner, /http:\/\/127\.0\.0\.1:9000/);
  assert.match(protectedBanner, /访问密码\s+已启用/);
  assert.doesNotMatch(protectedBanner, /未启用访问密码/);
  assert.doesNotMatch(protectedBanner, /192\.168\.1\.20/);
});

test('runCli handles help, version, config errors and backend errors without starting', async () => {
  const helpIo = captureIo();
  assert.equal(await runCli(['--help'], {}, helpIo), 0);
  assert.match(helpIo.logs.join('\n'), /用法:/);
  assert.match(helpIo.logs.join('\n'), /--password/);

  const versionIo = captureIo();
  assert.equal(await runCli(['--version'], {}, versionIo), 0);
  assert.equal(versionIo.logs.join('').trim(), '0.1.0');

  const badIo = captureIo();
  assert.equal(await runCli(['--port', 'not-a-port'], {}, badIo), 2);
  assert.match(badIo.errors.join('\n'), /端口/);

  const unknownBackendIo = captureIo();
  assert.equal(await runCli([], { SNAPVOL_BACKEND: 'unknown-backend' }, unknownBackendIo), 1);
  assert.match(unknownBackendIo.errors.join('\n'), /未知的音频后端/);
});
