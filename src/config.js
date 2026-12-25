/** Configuration loading: CLI arguments override environment variables. */

import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

export const DEFAULT_HOST = '0.0.0.0';
export const DEFAULT_PORT = 8080;
export const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function envFlag(value) {
  return ['1', 'true', 'yes', 'on'].includes(
    String(value ?? '')
      .trim()
      .toLowerCase(),
  );
}

function parsePort(value, source) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw new ConfigError(`${source} 必须是 0 到 65535 之间的整数。`);
  }
  const port = Number(text);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`${source} 必须是 0 到 65535 之间的整数。`);
  }
  return port;
}

/** Parse command-line arguments. Throws ConfigError on invalid input. */
export function parseCliArgs(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        host: { type: 'string' },
        port: { type: 'string' },
        password: { type: 'string' },
        demo: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (error) {
    throw new ConfigError(`命令行参数错误：${error.message}`);
  }

  const { values } = parsed;
  return {
    help: Boolean(values.help),
    version: Boolean(values.version),
    host: values.host,
    port: values.port === undefined ? undefined : parsePort(values.port, '端口（--port）'),
    password: values.password,
    demo: Boolean(values.demo),
  };
}

/** Merge CLI arguments, environment variables and defaults. */
export function loadConfig(argv = process.argv.slice(2), env = process.env) {
  const cli = parseCliArgs(argv);
  if (cli.help || cli.version) {
    return { help: cli.help, version: cli.version };
  }

  const host = String(cli.host ?? env.SNAPVOL_HOST ?? DEFAULT_HOST).trim() || DEFAULT_HOST;

  let port;
  if (cli.port !== undefined) {
    port = cli.port;
  } else if (env.SNAPVOL_PORT !== undefined && String(env.SNAPVOL_PORT).trim() !== '') {
    port = parsePort(env.SNAPVOL_PORT, 'SNAPVOL_PORT');
  } else {
    port = DEFAULT_PORT;
  }

  const password =
    cli.password !== undefined ? String(cli.password) : String(env.SNAPVOL_PASSWORD ?? '');
  const backendName = cli.demo
    ? 'demo'
    : String(env.SNAPVOL_BACKEND ?? '')
        .trim()
        .toLowerCase();
  const dataDir = env.SNAPVOL_DATA_DIR
    ? path.resolve(String(env.SNAPVOL_DATA_DIR))
    : path.join(os.homedir(), '.snapvol');

  return {
    help: false,
    version: false,
    host,
    port,
    password,
    backendName,
    secretKey: String(env.SNAPVOL_SECRET_KEY ?? ''),
    cookieSecure: envFlag(env.SNAPVOL_COOKIE_SECURE),
    trustProxy: envFlag(env.SNAPVOL_TRUST_PROXY),
    dataDir,
    sessionTtlSeconds: DEFAULT_SESSION_TTL_SECONDS,
    loginMaxAttempts: 5,
    loginWindowMs: 60_000,
    loginLockMs: 60_000,
    pollInterval: 400,
    retryInterval: 2000,
    commandTimeout: 10_000,
  };
}
