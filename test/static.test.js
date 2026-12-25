import test from 'node:test';
import assert from 'node:assert/strict';

import { createSnapVolServer } from '../src/server.js';
import { silentLogger } from './support/helpers.js';

async function startApp(t) {
  const app = createSnapVolServer(
    { host: '127.0.0.1', port: 0, backendName: 'demo', pollInterval: 25, retryInterval: 25 },
    { logger: silentLogger },
  );
  const address = await app.start();
  t.after(() => app.close());
  return { base: `http://127.0.0.1:${address.port}` };
}

async function get(base, path, options = {}) {
  const response = await fetch(`${base}${path}`, options);
  const buffer = Buffer.from(await response.arrayBuffer());
  return { response, status: response.status, headers: response.headers, buffer, text: buffer.toString('utf8') };
}

test('serves the mobile web app shell with strict security headers', async (t) => {
  const { base } = await startApp(t);
  const page = await get(base, '/');

  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html; charset=utf-8/);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(page.headers.get('content-security-policy'), /style-src 'self'/);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /unsafe-inline|unsafe-eval/);

  assert.match(page.text, /<title>SnapVol · 电脑音量控制<\/title>/);
  assert.match(page.text, /<html lang="zh-CN">/);
  assert.match(page.text, /name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/);
  assert.match(page.text, /<script type="module" src="\/app\.js"><\/script>/);
  assert.match(page.text, /<link rel="stylesheet" href="\/app\.css">/);
  assert.match(page.text, /<link rel="manifest" href="\/manifest\.webmanifest">/);
  assert.doesNotMatch(page.text, /<script(?![^>]*\bsrc=)[^>]*>/i, 'no inline scripts');
  assert.doesNotMatch(page.text, /\sstyle="/i, 'no inline style attributes');
  assert.doesNotMatch(page.text, /\son[a-z]+="/i, 'no inline event handlers');
  assert.doesNotMatch(page.text, /(?:src|href)="https?:\/\//i, 'no external assets');
});

test('all DOM ids used by app.js exist in index.html', async (t) => {
  const { base } = await startApp(t);
  const [html, js] = await Promise.all([get(base, '/'), get(base, '/app.js')]);

  const usedIds = new Set([...js.text.matchAll(/byId\('([^']+)'\)/g)].map((match) => match[1]));
  assert.ok(usedIds.size >= 20);
  for (const id of usedIds) {
    assert.match(html.text, new RegExp(`id="${id}"`), `missing #${id} in index.html`);
  }
  assert.match(html.text, /class="step-option"/);
});

test('serves CSS, JS and manifest locally without external dependencies', async (t) => {
  const { base } = await startApp(t);
  const [css, js, manifest] = await Promise.all([
    get(base, '/app.css'),
    get(base, '/app.js'),
    get(base, '/manifest.webmanifest'),
  ]);

  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css; charset=utf-8/);
  assert.equal(css.headers.get('cache-control'), 'no-cache');
  assert.match(css.text, /@media \(prefers-reduced-motion: reduce\)/);
  assert.doesNotMatch(css.text, /@import|url\(\s*['"]?https?:/i, 'no external CSS imports');

  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /^text\/javascript; charset=utf-8/);
  assert.equal(js.headers.get('cache-control'), 'no-cache');
  assert.match(js.text, /new EventSource\('\/api\/events'/);
  assert.match(js.text, /X-SnapVol-Request/);
  assert.doesNotMatch(js.text, /https?:\/\//, 'no external URLs in app.js');

  assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get('content-type'), /^application\/manifest\+json; charset=utf-8/);
  const parsed = JSON.parse(manifest.text);
  assert.equal(parsed.name, 'SnapVol · 电脑音量控制');
  assert.equal(parsed.short_name, 'SnapVol');
  assert.equal(parsed.display, 'standalone');
  assert.equal(parsed.start_url, '/');
  assert.equal(parsed.theme_color, '#070b14');
  assert.ok(parsed.icons.length >= 3);

  for (const icon of parsed.icons) {
    assert.equal(icon.type, 'image/png');
    const iconResponse = await get(base, icon.src);
    assert.equal(iconResponse.status, 200, icon.src);
    assert.equal(iconResponse.headers.get('content-type'), 'image/png');
    assert.equal(iconResponse.buffer.subarray(1, 4).toString('ascii'), 'PNG');
  }
});

test('serves icons and favicons with long-lived cache headers', async (t) => {
  const { base } = await startApp(t);

  for (const [path, type] of [
    ['/icons/icon-192.png', 'image/png'],
    ['/icons/icon-512.png', 'image/png'],
    ['/icons/icon-maskable-512.png', 'image/png'],
    ['/icons/apple-touch-icon.png', 'image/png'],
    ['/favicon.svg', 'image/svg+xml'],
    ['/favicon.ico', 'image/x-icon'],
  ]) {
    const asset = await get(base, path);
    assert.equal(asset.status, 200, path);
    assert.equal(asset.headers.get('content-type'), type, path);
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=86400', path);
    assert.ok(asset.buffer.length > 100, `${path} should not be empty`);
  }
});

test('supports HEAD requests and blocks path traversal', async (t) => {
  const { base } = await startApp(t);

  const head = await get(base, '/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.buffer.length, 0);
  assert.ok(Number(head.headers.get('content-length')) > 500);

  for (const path of [
    '/%2e%2e/package.json',
    '/%2e%2e%2fpackage.json',
    '/..%5cpackage.json',
    '/%2e%2e%2fsrc/server.js',
    '/icons/%2e%2e/%2e%2e/package.json',
  ]) {
    const attempt = await get(base, path);
    assert.equal(attempt.status, 404, path);
    assert.doesNotMatch(attempt.text, /"name":\s*"snapvol"|createSnapVolServer/);
  }
});
