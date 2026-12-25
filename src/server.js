/** SnapVol HTTP server: static files, JSON API, auth and SSE. */

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AudioUnavailableError } from './audio/errors.js';
import { createBackend, resolveBackendName } from './audio/index.js';
import { MAX_RESTORE_SECONDS } from './audio/util.js';
import { AudioWorker } from './audio/worker.js';
import {
  createAuth,
  loadOrCreateSecretKey,
  DEFAULT_SESSION_TTL_SECONDS,
} from './auth.js';
import { DEFAULT_HOST, DEFAULT_PORT } from './config.js';
import { APP_NAME, VERSION } from './version.js';

const STATIC_ROOT = path.resolve(fileURLToPath(new URL('./static/', import.meta.url)));
const MAX_BODY_BYTES = 16 * 1024;
const SSE_HEARTBEAT_MS = 15_000;
const TIMEOUT = Symbol('timeout');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': [
    "default-src 'self'",
    "img-src 'self' data:",
    "style-src 'self'",
    "script-src 'self'",
    "connect-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; '),
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const API_METHODS = new Map([
  ['/api/health', ['GET']],
  ['/api/session', ['GET']],
  ['/api/login', ['POST']],
  ['/api/logout', ['POST']],
  ['/api/state', ['GET']],
  ['/api/volume', ['PUT']],
  ['/api/volume/step', ['POST']],
  ['/api/volume/restore', ['POST']],
  ['/api/volume/restore/cancel', ['POST']],
  ['/api/mute', ['POST']],
  ['/api/events', ['GET']],
]);

export class ApiError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, code, message, headers = {}) {
  sendJson(res, status, { error: { code, message } }, headers);
}

function sendText(res, status, text, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  const body = `${text}\n`;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (contentType !== 'application/json') {
      req.resume();
      reject(new ApiError(415, 'unsupported_media_type', '请求体必须是 application/json。'));
      return;
    }

    const chunks = [];
    let size = 0;
    let tooLarge = false;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooLarge) {
        reject(new ApiError(413, 'payload_too_large', '请求体过大。'));
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        reject(new ApiError(400, 'invalid_json', '请求体不能为空。'));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        reject(new ApiError(400, 'invalid_json', '请求体不是合法的 JSON。'));
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new ApiError(400, 'invalid_json', '请求体必须是 JSON 对象。'));
        return;
      }
      resolve(parsed);
    });

    req.on('error', () => {
      reject(new ApiError(400, 'invalid_request', '读取请求体失败。'));
    });
  });
}

function createChannel() {
  const buffer = [];
  let waiter = null;

  return {
    push(item) {
      if (waiter) {
        const current = waiter;
        waiter = null;
        clearTimeout(current.timer);
        current.resolve(item);
      } else {
        buffer.push(item);
      }
    },
    next(timeoutMs) {
      if (buffer.length > 0) return Promise.resolve(buffer.shift());
      return new Promise((resolve) => {
        const entry = { resolve, timer: null };
        entry.timer = setTimeout(() => {
          if (waiter === entry) waiter = null;
          resolve(TIMEOUT);
        }, timeoutMs);
        waiter = entry;
      });
    },
    dispose() {
      if (!waiter) return;
      const current = waiter;
      waiter = null;
      clearTimeout(current.timer);
      current.resolve(null);
    },
  };
}

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function cacheControlFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png' || ext === '.ico' || ext === '.svg') {
    return 'public, max-age=86400';
  }
  return 'no-cache';
}

/**
 * Create a SnapVol server instance.
 *
 * @param {object} config  merged config from src/config.js (or partial overrides)
 * @param {object} options optional injections for tests: worker, auth, backendFactory, logger, now
 */
export function createSnapVolServer(config = {}, options = {}) {
  const logger = options.logger ?? console;
  const cfg = {
    host: config.host ?? DEFAULT_HOST,
    port: config.port ?? DEFAULT_PORT,
    password: config.password ?? '',
    backendName: config.backendName ?? '',
    secretKey: config.secretKey ?? '',
    cookieSecure: Boolean(config.cookieSecure),
    trustProxy: Boolean(config.trustProxy),
    dataDir: config.dataDir ?? path.join(os.homedir(), '.snapvol'),
    sessionTtlSeconds: config.sessionTtlSeconds ?? DEFAULT_SESSION_TTL_SECONDS,
    loginMaxAttempts: config.loginMaxAttempts ?? 5,
    loginWindowMs: config.loginWindowMs ?? 60_000,
    loginLockMs: config.loginLockMs ?? 60_000,
    pollInterval: config.pollInterval ?? 400,
    retryInterval: config.retryInterval ?? 2000,
    commandTimeout: config.commandTimeout ?? 10_000,
  };

  const backendName = resolveBackendName(cfg.backendName);
  const backendFactory = options.backendFactory ?? (() => createBackend(backendName));
  const worker =
    options.worker ??
    new AudioWorker(backendFactory, {
      pollInterval: cfg.pollInterval,
      retryInterval: cfg.retryInterval,
      commandTimeout: cfg.commandTimeout,
      logger,
    });

  let auth = options.auth;
  if (!auth) {
    const secretKey =
      options.secretKey ??
      (cfg.password
        ? loadOrCreateSecretKey(cfg.secretKey, cfg.dataDir)
        : randomBytes(32).toString('hex'));
    auth = createAuth({
      password: cfg.password,
      secretKey,
      cookieSecure: cfg.cookieSecure,
      trustProxy: cfg.trustProxy,
      sessionTtlSeconds: cfg.sessionTtlSeconds,
      maxAttempts: cfg.loginMaxAttempts,
      windowMs: cfg.loginWindowMs,
      lockMs: cfg.loginLockMs,
      ...(options.now ? { now: options.now } : {}),
    });
  }

  function requireAuth(req) {
    if (!auth.isAuthenticated(req)) {
      throw new ApiError(401, 'unauthorized', '需要登录后才能继续。');
    }
  }

  async function handleLogin(req, res) {
    const body = await readJsonBody(req);
    if (!auth.required) {
      sendJson(res, 200, { authenticated: true, auth_required: false });
      return;
    }

    const ip = auth.getClientIp(req);
    const gate = auth.checkLoginAllowed(ip);
    if (!gate.allowed) {
      throw new ApiError(
        429,
        'too_many_attempts',
        `登录尝试次数过多，请在 ${gate.retryAfterSeconds} 秒后重试。`,
        { 'Retry-After': String(gate.retryAfterSeconds) },
      );
    }

    if (typeof body.password !== 'string') {
      throw new ApiError(400, 'invalid_request', 'password 必须是字符串。');
    }

    if (!auth.verifyPassword(body.password)) {
      const result = auth.recordLoginFailure(ip);
      if (result.locked) {
        throw new ApiError(
          429,
          'too_many_attempts',
          `密码错误次数过多，请在 ${result.retryAfterSeconds} 秒后重试。`,
          { 'Retry-After': String(result.retryAfterSeconds) },
        );
      }
      throw new ApiError(401, 'invalid_credentials', '访问密码不正确。');
    }

    auth.recordLoginSuccess(ip);
    sendJson(
      res,
      200,
      { authenticated: true, auth_required: true },
      { 'Set-Cookie': auth.createSessionCookie() },
    );
  }

  function handleEvents(req, res) {
    const channel = createChannel();
    let closed = false;
    let lastRevision = 0;
    let unsubscribe = () => {};

    const cleanup = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      channel.push(null);
      channel.dispose();
    };

    res.on('close', cleanup);
    res.on('error', cleanup);
    req.on('error', cleanup);

    unsubscribe = worker.subscribe((snapshot) => {
      if (!closed) channel.push(snapshot);
    });

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    if (res.socket) {
      res.socket.setNoDelay?.(true);
      res.socket.setKeepAlive?.(true);
    }
    res.write(': connected\n\n');

    (async () => {
      try {
        let initial = worker.snapshot;
        if (!initial) {
          try {
            initial = await worker.getState();
          } catch (error) {
            if (!closed) {
              writeSse(res, 'unavailable', {
                message:
                  error instanceof AudioUnavailableError
                    ? error.message
                    : '音频服务暂时不可用。',
              });
            }
            initial = null;
          }
        }
        if (closed) return;

        if (initial) {
          lastRevision = initial.revision;
          writeSse(res, 'state', initial);
        }

        while (!closed && !res.writableEnded) {
          const item = await channel.next(SSE_HEARTBEAT_MS);
          if (closed) break;
          if (item === TIMEOUT) {
            res.write(': ping\n\n');
            continue;
          }
          if (item === null) break;
          if (item.revision <= lastRevision) continue;
          lastRevision = item.revision;
          writeSse(res, 'state', item);
        }
      } catch (error) {
        if (!closed) {
          logger.error?.(`[snapvol] SSE 连接出错：${error?.stack || error}`);
        }
      } finally {
        if (!closed) {
          closed = true;
          unsubscribe();
          channel.dispose();
        }
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // Socket already closed.
          }
        }
      }
    })();
  }

  async function handleApi(req, res, method, pathname) {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      if (req.headers['x-snapvol-request'] !== '1') {
        throw new ApiError(403, 'forbidden', '缺少 X-SnapVol-Request 请求头。');
      }
    }

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { status: 'ok', name: APP_NAME, version: VERSION });
      return;
    }

    if (method === 'GET' && pathname === '/api/session') {
      sendJson(res, 200, {
        auth_required: auth.required,
        authenticated: auth.isAuthenticated(req),
        version: VERSION,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/login') {
      await handleLogin(req, res);
      return;
    }

    if (method === 'POST' && pathname === '/api/logout') {
      sendJson(
        res,
        200,
        { authenticated: false, auth_required: auth.required },
        { 'Set-Cookie': auth.clearSessionCookie(req) },
      );
      return;
    }

    if (method === 'GET' && pathname === '/api/state') {
      requireAuth(req);
      sendJson(res, 200, await worker.getState());
      return;
    }

    if (method === 'PUT' && pathname === '/api/volume') {
      requireAuth(req);
      const body = await readJsonBody(req);
      if (!Number.isInteger(body.volume) || body.volume < 0 || body.volume > 100) {
        throw new ApiError(400, 'invalid_request', 'volume 必须是 0 到 100 的整数。');
      }
      sendJson(res, 200, await worker.setVolume(body.volume));
      return;
    }

    if (method === 'POST' && pathname === '/api/volume/step') {
      requireAuth(req);
      const body = await readJsonBody(req);
      if (
        !Number.isInteger(body.delta) ||
        body.delta === 0 ||
        body.delta < -100 ||
        body.delta > 100
      ) {
        throw new ApiError(400, 'invalid_request', 'delta 必须是 -100 到 100 之间的非零整数。');
      }
      sendJson(res, 200, await worker.stepVolume(body.delta));
      return;
    }

    if (method === 'POST' && pathname === '/api/volume/restore') {
      requireAuth(req);
      const body = await readJsonBody(req);
      if (!Number.isInteger(body.volume) || body.volume < 0 || body.volume > 100) {
        throw new ApiError(400, 'invalid_request', 'volume 必须是 0 到 100 的整数。');
      }
      if (
        typeof body.seconds !== 'number' ||
        !Number.isFinite(body.seconds) ||
        body.seconds < 0 ||
        body.seconds > MAX_RESTORE_SECONDS
      ) {
        throw new ApiError(
          400,
          'invalid_request',
          `seconds 必须是 0 到 ${MAX_RESTORE_SECONDS} 之间的数字。`,
        );
      }
      sendJson(res, 200, await worker.restoreVolume(body.volume, body.seconds));
      return;
    }

    if (method === 'POST' && pathname === '/api/volume/restore/cancel') {
      requireAuth(req);
      sendJson(res, 200, { cancelled: worker.cancelRestore() });
      return;
    }

    if (method === 'POST' && pathname === '/api/mute') {
      requireAuth(req);
      const body = await readJsonBody(req);
      if (typeof body.muted !== 'boolean') {
        throw new ApiError(400, 'invalid_request', 'muted 必须是布尔值。');
      }
      sendJson(res, 200, await worker.setMuted(body.muted));
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      requireAuth(req);
      handleEvents(req, res);
      return;
    }

    const allowed = API_METHODS.get(pathname);
    if (allowed) {
      throw new ApiError(405, 'method_not_allowed', `该接口仅支持 ${allowed.join('、')} 方法。`, {
        Allow: allowed.join(', '),
      });
    }
    throw new ApiError(404, 'not_found', '接口不存在。');
  }

  function handleStatic(req, res, method, pathname) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
      return;
    }

    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendText(res, 400, 'Bad Request');
      return;
    }
    if (decoded.includes('\0')) {
      sendText(res, 400, 'Bad Request');
      return;
    }

    const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const filePath = path.resolve(STATIC_ROOT, relative);
    if (filePath !== STATIC_ROOT && !filePath.startsWith(STATIC_ROOT + path.sep)) {
      sendText(res, 404, 'Not Found');
      return;
    }

    let stats;
    try {
      stats = statSync(filePath);
    } catch {
      sendText(res, 404, 'Not Found');
      return;
    }
    if (!stats.isFile()) {
      sendText(res, 404, 'Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': stats.size,
      'Cache-Control': cacheControlFor(filePath),
      'Last-Modified': stats.mtime.toUTCString(),
    };

    if (method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }

    res.writeHead(200, headers);
    const stream = createReadStream(filePath);
    stream.on('error', () => {
      res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      sendError(res, 400, 'bad_request', '请求地址无效。');
      return;
    }

    const method = req.method || 'GET';
    try {
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, method, url.pathname);
      } else {
        handleStatic(req, res, method, url.pathname);
      }
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (error instanceof ApiError) {
        sendError(res, error.status, error.code, error.message, error.headers);
        return;
      }
      if (error instanceof AudioUnavailableError) {
        sendError(res, 503, 'audio_unavailable', error.message);
        return;
      }
      logger.error?.(`[snapvol] 请求处理出错：${error?.stack || error}`);
      sendError(res, 500, 'internal_error', '服务器内部错误。');
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      logger.error?.(`[snapvol] 未捕获的请求错误：${error?.stack || error}`);
      if (!res.headersSent) {
        sendError(res, 500, 'internal_error', '服务器内部错误。');
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  server.on('clientError', (error, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
  });

  function start(port = cfg.port, host = cfg.host) {
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        resolve({
          host,
          port: address && typeof address === 'object' ? address.port : port,
        });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  async function close() {
    await worker.stop();
    if (!server.listening) return;
    await new Promise((resolve) => {
      let finished = false;
      let forceTimer = null;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (forceTimer) clearTimeout(forceTimer);
        resolve();
      };
      server.close(finish);
      server.closeIdleConnections?.();
      forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
        finish();
      }, 500);
      forceTimer.unref?.();
    });
  }

  return {
    server,
    worker,
    auth,
    config: cfg,
    backendName,
    start,
    close,
  };
}
