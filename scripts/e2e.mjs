#!/usr/bin/env node
/**
 * SnapVol browser end-to-end checks.
 *
 * Uses playwright-core with an already-installed Chrome / Edge / Chromium, so
 * no browser download is required. Run with:
 *
 *   npm install        # installs playwright-core (devDependency only)
 *   npm run test:e2e
 *
 * Set SNAPVOL_E2E_BROWSER to an explicit browser executable if auto-detection
 * does not find one. The checks run against demo-mode servers and never touch
 * real system audio.
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { chromium } from 'playwright-core';
import { createSnapVolServer } from '../src/server.js';

const silentLogger = { info() {}, warn() {}, error() {} };
const PASSWORD = ['snapvol', 'e2e', 'password'].join('-');
const SIGNING_KEY = ['snapvol', 'e2e', 'signing', 'key', '0123456789'].join('-');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const apps = [];
let checks = 0;

function ok(label) {
  checks += 1;
  console.log(`  \u2714 ${label}`);
}

function findBrowser() {
  const explicit = process.env.SNAPVOL_E2E_BROWSER;
  if (explicit && existsSync(explicit)) return explicit;

  const localAppData = process.env.LOCALAPPDATA;
  let candidates;
  if (process.platform === 'win32') {
    candidates = [
      localAppData && path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
  } else if (process.platform === 'darwin') {
    candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  } else {
    candidates = [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium',
    ];
  }
  return candidates.find((candidate) => candidate && existsSync(candidate)) || null;
}

async function startApp(config) {
  const app = createSnapVolServer(
    {
      host: '127.0.0.1',
      port: 0,
      backendName: 'demo',
      pollInterval: 30,
      retryInterval: 30,
      commandTimeout: 1500,
      ...config,
    },
    { logger: silentLogger },
  );
  const address = await app.start();
  apps.push(app);
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function apiCall(base, route, { method = 'GET', body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['X-SnapVol-Request'] = '1';
  const response = await fetch(`${base}${route}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(`API ${method} ${route} -> ${response.status}: ${JSON.stringify(payload)}`);
  }
  return payload;
}

async function resetState(base, { volume = 42, muted = false } = {}) {
  await apiCall(base, '/api/volume', { method: 'PUT', body: { volume } });
  await apiCall(base, '/api/mute', { method: 'POST', body: { muted } });
}

async function waitFor(check, label, timeout = 6000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(40);
  }
  throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ''}`);
}

async function waitForText(page, selector, expected, timeout = 6000) {
  await waitFor(
    async () => (await page.locator(selector).textContent())?.trim() === expected,
    `${selector} 文本为 ${expected}`,
    timeout,
  );
}

async function waitForSync(page) {
  await waitFor(
    async () => (await page.locator('#sync-pill').getAttribute('data-status')) === 'connected',
    'SSE 实时同步已连接',
  );
}

async function waitForServerState(base, predicate, label) {
  await waitFor(async () => predicate(await apiCall(base, '/api/state')), label);
}

function watchErrors(page, { allow = [] } = {}) {
  const errors = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (allow.some((pattern) => pattern.test(text))) return;
    errors.push(`console.error: ${text}`);
  });
  return errors;
}

async function viewportMetrics(page) {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  }));
}

async function setRestoreInputs(page, volume, seconds) {
  await page.locator('#restore-volume').fill(String(volume));
  await page.locator('#restore-volume').blur();
  await page.locator('#restore-seconds').fill(String(seconds));
  await page.locator('#restore-seconds').blur();
}

async function openApp(browser, base, contextOptions = {}) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'zh-CN',
    ...contextOptions,
  });
  const page = await context.newPage();
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await page.locator('#app-view').waitFor({ state: 'visible', timeout: 8000 });
  await waitForSync(page);
  return { context, page };
}

async function runDemoChecks(browser, demoBase) {
  console.log('\n[1/3] 手机端交互、同步与降级');
  await resetState(demoBase, { volume: 42, muted: false });

  const { context: mobile, page } = await openApp(browser, demoBase);
  const pageErrors = watchErrors(page);
  await waitForText(page, '#volume-value', '42');
  assert.match(await page.locator('#device-name').textContent(), /Demo Speakers/);
  ok('首次加载显示 42%、输出设备与实时同步状态');

  const fit = await viewportMetrics(page);
  assert.ok(fit.scrollWidth <= fit.innerWidth, `横向溢出：${JSON.stringify(fit)}`);
  assert.ok(fit.scrollHeight <= fit.innerHeight + 1, `纵向溢出：${JSON.stringify(fit)}`);
  ok('390×844 视口无横向/纵向滚动');

  await page.locator('#up-btn').click();
  await waitForText(page, '#volume-value', '47');
  await page.locator('#down-btn').click();
  await waitForText(page, '#volume-value', '42');
  await page.locator('.step-option[data-step="1"]').click();
  assert.equal(await page.locator('.step-option[data-step="1"]').getAttribute('aria-pressed'), 'true');
  await page.locator('#up-btn').click();
  await waitForText(page, '#volume-value', '43');
  assert.equal(await page.evaluate(() => localStorage.getItem('snapvol.step')), '1');
  await waitForServerState(demoBase, (state) => state.volume === 43 && !state.muted, '服务端音量为 43');
  ok('加减按钮、步进切换与 localStorage 持久化');

  await page.locator('#volume-slider').evaluate((element) => {
    for (const value of [50, 55, 60, 65, 70, 75, 80]) {
      element.value = String(value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await waitForText(page, '#volume-value', '80');
  await waitForServerState(demoBase, (state) => state.volume === 80, '服务端音量为 80');
  assert.equal(
    await page.locator('#volume-slider').evaluate((element) => element.style.getPropertyValue('--fill')),
    '80%',
  );
  assert.equal(
    await page.locator('#ring-value').evaluate((element) => element.style.strokeDashoffset),
    '20',
  );
  ok('滑块连续输入合并为最终值，圆环与轨道同步');

  await page.locator('#mute-btn').click();
  await waitFor(
    async () => (await page.locator('#mute-btn').getAttribute('aria-pressed')) === 'true',
    '静音按钮按下',
  );
  assert.equal(await page.locator('#mute-badge').isVisible(), true);
  assert.equal(
    await page.locator('#app-view').evaluate((element) => element.classList.contains('is-muted')),
    true,
  );
  await page.locator('#up-btn').click();
  await waitForText(page, '#volume-value', '81');
  await waitFor(
    async () => (await page.locator('#mute-btn').getAttribute('aria-pressed')) === 'false',
    '向上步进自动取消静音',
  );
  await waitForServerState(demoBase, (state) => state.volume === 81 && !state.muted, '服务端 81 且未静音');
  ok('静音按钮、状态徽标与向上步进自动取消静音');

  // ---------------------------------------------------- one-click restore
  assert.equal(await page.locator('#restore-volume').inputValue(), '50');
  assert.equal(await page.locator('#restore-seconds').inputValue(), '3');
  assert.match(await page.locator('#restore-btn').getAttribute('aria-label'), /50%.*3 秒/);
  ok('一键恢复默认设置为 50% / 3 秒');

  await setRestoreInputs(page, 30, 0.5);
  assert.equal(await page.evaluate(() => localStorage.getItem('snapvol.restoreVolume')), '30');
  assert.equal(await page.evaluate(() => localStorage.getItem('snapvol.restoreSeconds')), '0.5');
  await resetState(demoBase, { volume: 10, muted: false });
  await waitForText(page, '#volume-value', '10');
  await page.locator('#restore-btn').click();
  await waitFor(
    async () =>
      (await page.locator('#restore-btn').isDisabled()) &&
      (await page.locator('#restore-btn-text').textContent()) === '恢复中',
    '恢复按钮进入过渡状态',
  );
  const firstFadeMid = await waitFor(async () => {
    const value = Number((await page.locator('#volume-value').textContent())?.trim());
    return value > 10 && value < 30 ? value : null;
  }, '平滑过渡中出现中间音量');
  assert.ok(firstFadeMid > 10 && firstFadeMid < 30);
  await waitFor(
    async () =>
      (await page.locator('#volume-value').textContent())?.trim() === '30' &&
      !(await page.locator('#restore-btn').isDisabled()) &&
      (await page.locator('#restore-btn-text').textContent()) === '恢复',
    '平滑恢复到 30% 完成',
  );
  await waitForServerState(demoBase, (state) => state.volume === 30 && !state.muted, '服务端恢复到 30');
  ok('自定义目标 30% / 0.5 秒：平滑过渡并持久化设置');

  // Muted: fade in audibly from zero instead of jumping to the old volume.
  await resetState(demoBase, { volume: 50, muted: true });
  await waitFor(
    async () =>
      (await page.locator('#volume-value').textContent())?.trim() === '50' &&
      (await page.locator('#mute-btn').getAttribute('aria-pressed')) === 'true',
    '进入 50% 静音状态',
  );
  await setRestoreInputs(page, 30, 0.6);
  await page.locator('#restore-btn').click();
  const mutedFadeMid = await waitFor(async () => {
    const value = Number((await page.locator('#volume-value').textContent())?.trim());
    return value >= 1 && value < 30 ? value : null;
  }, '静音状态从 0 开始渐入');
  assert.ok(mutedFadeMid >= 1 && mutedFadeMid < 30);
  await waitFor(
    async () =>
      (await page.locator('#volume-value').textContent())?.trim() === '30' &&
      (await page.locator('#mute-btn').getAttribute('aria-pressed')) === 'false' &&
      !(await page.locator('#restore-btn').isDisabled()),
    '静音渐入完成',
  );
  await waitForServerState(demoBase, (state) => state.volume === 30 && !state.muted, '静音渐入到 30 且取消静音');
  ok('静音时从 0 平滑渐入到目标音量并自动取消静音');

  // Any main control cancels an active fade immediately.
  await resetState(demoBase, { volume: 0, muted: false });
  await waitForText(page, '#volume-value', '0');
  await setRestoreInputs(page, 100, 5);
  await page.locator('#restore-btn').click();
  await waitFor(async () => page.locator('#restore-btn').isDisabled(), '5 秒长过渡开始');
  await waitFor(async () => {
    const value = Number((await page.locator('#volume-value').textContent())?.trim());
    return value >= 2 && value < 100;
  }, '长过渡产生中间音量');
  const cancelStarted = Date.now();
  await page.locator('#up-btn').click();
  await waitFor(
    async () =>
      !(await page.locator('#restore-btn').isDisabled()) &&
      (await page.locator('#restore-btn-text').textContent()) === '恢复',
    '用户操作后恢复按钮复位',
  );
  assert.ok(Date.now() - cancelStarted < 2000, '取消恢复过渡不够及时');
  await sleep(250);
  const afterCancel = await apiCall(demoBase, '/api/state');
  assert.ok(afterCancel.volume >= 3 && afterCancel.volume < 100, `过渡未被取消：${afterCancel.volume}`);
  await waitForText(page, '#volume-value', String(afterCancel.volume));
  await sleep(250);
  const stable = await apiCall(demoBase, '/api/state');
  assert.equal(stable.volume, afterCancel.volume, '取消后渐变仍在继续');
  ok('过渡中点击其他控制会立即停止渐变并执行新操作');

  // Clamp inputs and keep a known setting for the reload check.
  await page.locator('#restore-volume').fill('150');
  await page.locator('#restore-volume').blur();
  await page.locator('#restore-seconds').fill('99');
  await page.locator('#restore-seconds').blur();
  assert.equal(await page.locator('#restore-volume').inputValue(), '100');
  assert.equal(await page.locator('#restore-seconds').inputValue(), '60');
  await page.locator('#restore-volume').fill('');
  await page.locator('#restore-volume').blur();
  assert.equal(await page.locator('#restore-volume').inputValue(), '100');
  await setRestoreInputs(page, 30, 0.5);
  ok('恢复目标与秒数输入自动夹紧到 0–100 / 0–60');

  await resetState(demoBase, { volume: 42, muted: false });
  await waitForText(page, '#volume-value', '42');
  await page.locator('.step-option[data-step="10"]').click();
  for (let i = 0; i < 5; i += 1) {
    await page.locator('#up-btn').click();
  }
  await waitForText(page, '#volume-value', '92');
  await waitForServerState(demoBase, (state) => state.volume === 92, '服务端音量为 92');
  await sleep(200);
  assert.equal((await page.locator('#volume-value').textContent()).trim(), '92');
  ok('连续快速点击按顺序串行执行（42 → 92）');

  // Second tab in the same context: it reads step=10 from localStorage.
  const page2 = await mobile.newPage();
  const page2Errors = watchErrors(page2);
  await page2.goto(`${demoBase}/`, { waitUntil: 'domcontentloaded' });
  await page2.locator('#app-view').waitFor({ state: 'visible', timeout: 8000 });
  await waitForSync(page2);
  await waitForText(page2, '#volume-value', '92');

  await page.locator('.step-option[data-step="1"]').click();
  await page.locator('#up-btn').click();
  await waitForText(page, '#volume-value', '93');
  await waitForText(page2, '#volume-value', '93');

  await apiCall(demoBase, '/api/volume', { method: 'PUT', body: { volume: 33 } });
  await waitForText(page, '#volume-value', '33');
  await waitForText(page2, '#volume-value', '33');
  ok('第二个页面通过 SSE 实时同步操作与外部音量改动');

  await page2.locator('body').click({ position: { x: 6, y: 6 } });
  await page2.keyboard.press('ArrowUp');
  await waitForText(page2, '#volume-value', '43');
  await waitForText(page, '#volume-value', '43');
  await page2.keyboard.press('m');
  await waitFor(
    async () => (await page2.locator('#mute-btn').getAttribute('aria-pressed')) === 'true',
    '键盘 M 静音',
  );
  await page2.keyboard.press('m');
  await waitFor(
    async () => (await page2.locator('#mute-btn').getAttribute('aria-pressed')) === 'false',
    '键盘 M 取消静音',
  );
  ok('键盘 ↑/↓ 调节与 M 静音快捷键');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#app-view').waitFor({ state: 'visible', timeout: 8000 });
  await waitForSync(page);
  await waitForText(page, '#volume-value', '43');
  assert.equal(await page.locator('.step-option[data-step="1"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#restore-volume').inputValue(), '30');
  assert.equal(await page.locator('#restore-seconds').inputValue(), '0.5');
  ok('刷新后恢复服务端状态、步进与恢复设置');

  assert.deepEqual(pageErrors, [], `页面控制台错误：${pageErrors.join('；')}`);
  assert.deepEqual(page2Errors, [], `第二页面控制台错误：${page2Errors.join('；')}`);
  ok('演示页面无 JS 异常与 CSP 违规');
  await mobile.close();

  // Small phone viewport (iPhone SE size).
  const small = await openApp(browser, demoBase, {
    viewport: { width: 320, height: 568 },
    deviceScaleFactor: 2,
  });
  const smallMetrics = await viewportMetrics(small.page);
  assert.ok(smallMetrics.scrollWidth <= smallMetrics.innerWidth, `小屏横向溢出：${JSON.stringify(smallMetrics)}`);
  assert.ok(smallMetrics.scrollHeight <= smallMetrics.innerHeight + 1, `小屏纵向溢出：${JSON.stringify(smallMetrics)}`);
  const buttonBox = await small.page.locator('#up-btn').boundingBox();
  const sliderBox = await small.page.locator('#volume-slider').boundingBox();
  assert.ok(buttonBox.width >= 44 && buttonBox.height >= 44, '按钮触控目标应至少 44px');
  assert.ok(sliderBox.height >= 44, '滑块触控区域应至少 44px');
  await small.context.close();
  ok('320×568 小屏无溢出，按钮与滑块触控区域 ≥ 44px');

  // SSE blocked: the client should fall back to polling.
  const fallbackContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    locale: 'zh-CN',
  });
  await fallbackContext.route('**/api/events', (route) => route.abort());
  const fallbackPage = await fallbackContext.newPage();
  await resetState(demoBase, { volume: 42, muted: false });
  await fallbackPage.goto(`${demoBase}/`, { waitUntil: 'domcontentloaded' });
  await fallbackPage.locator('#app-view').waitFor({ state: 'visible', timeout: 8000 });
  await waitFor(
    async () => (await fallbackPage.locator('#sync-pill').getAttribute('data-status')) === 'reconnecting',
    'SSE 失败后进入重连/轮询状态',
  );
  await apiCall(demoBase, '/api/volume', { method: 'PUT', body: { volume: 57 } });
  await waitForText(fallbackPage, '#volume-value', '57', 7000);
  ok('SSE 被阻断时自动降级为轮询并保持同步');
  await fallbackContext.close();
}

async function runAuthChecks(browser, authBase) {
  console.log('\n[2/3] 密码登录、会话保持与退出');
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  const errors = watchErrors(page, { allow: [/status of 401/] });

  await page.goto(`${authBase}/`, { waitUntil: 'domcontentloaded' });
  await page.locator('#login-view').waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await page.locator('#app-view').isHidden(), true);
  await waitFor(
    async () => (await page.evaluate(() => document.activeElement?.id)) === 'password',
    '自动聚焦密码输入框',
  );
  ok('开启密码后首先进入登录界面并自动聚焦密码框');

  await page.locator('#toggle-password').click();
  assert.equal(await page.locator('#password').getAttribute('type'), 'text');
  await page.locator('#toggle-password').click();
  assert.equal(await page.locator('#password').getAttribute('type'), 'password');
  ok('显示/隐藏密码切换');

  await page.locator('#password').fill('wrong-password');
  await page.locator('#login-submit').click();
  await page.locator('#login-error').waitFor({ state: 'visible' });
  assert.match(await page.locator('#login-error').textContent(), /访问密码不正确/);
  assert.equal(await page.locator('#login-view').isVisible(), true);
  assert.equal(await page.locator('#login-submit').isEnabled(), true);
  ok('错误密码显示行内错误且可再次提交');

  await page.locator('#password').fill(PASSWORD);
  await page.locator('#login-submit').click();
  await page.locator('#app-view').waitFor({ state: 'visible', timeout: 8000 });
  await waitForSync(page);
  await waitForText(page, '#volume-value', '42');
  assert.equal(await page.locator('#logout-btn').isVisible(), true);
  ok('正确密码登录成功并进入控制台');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#app-view').waitFor({ state: 'visible', timeout: 8000 });
  await waitForSync(page);
  assert.equal(await page.locator('#logout-btn').isVisible(), true);
  ok('刷新页面后保持登录状态');

  await page.locator('#logout-btn').click();
  await page.locator('#login-view').waitFor({ state: 'visible', timeout: 8000 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#login-view').waitFor({ state: 'visible', timeout: 8000 });
  assert.equal(await page.locator('#app-view').isHidden(), true);
  ok('退出登录后会话失效，刷新仍停留在登录界面');

  assert.deepEqual(errors, [], `登录页控制台错误：${errors.join('；')}`);
  await context.close();
}

async function runLayoutChecks(browser, demoBase) {
  console.log('\n[3/3] 桌面端布局');
  const desktop = await openApp(browser, demoBase, {
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
  });
  const errors = watchErrors(desktop.page);
  const metrics = await viewportMetrics(desktop.page);
  assert.ok(metrics.scrollWidth <= metrics.innerWidth && metrics.scrollHeight <= metrics.innerHeight);
  assert.equal(await desktop.page.locator('.shortcut-hint').isVisible(), true);
  const shell = await desktop.page.locator('.shell').boundingBox();
  assert.ok(shell.width <= 500, `桌面卡片宽度异常：${shell.width}`);
  assert.deepEqual(errors, [], `桌面页面控制台错误：${errors.join('；')}`);
  await desktop.context.close();
  ok('1280×900 居中卡片布局、快捷键提示可见、无控制台错误');

  const laptop = await openApp(browser, demoBase, {
    viewport: { width: 1366, height: 768 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
  });
  const laptopMetrics = await viewportMetrics(laptop.page);
  assert.ok(
    laptopMetrics.scrollWidth <= laptopMetrics.innerWidth &&
      laptopMetrics.scrollHeight <= laptopMetrics.innerHeight,
    `1366×768 布局溢出：${JSON.stringify(laptopMetrics)}`,
  );
  assert.equal(await laptop.page.locator('.shortcut-hint').isVisible(), true);
  await laptop.context.close();
  ok('1366×768 笔记本视口完整显示卡片与快捷键提示');
}

async function main() {
  const executablePath = findBrowser();
  if (!executablePath) {
    console.log('未找到 Chrome / Edge / Chromium，跳过浏览器 E2E。');
    console.log('可通过环境变量 SNAPVOL_E2E_BROWSER 指定浏览器可执行文件路径。');
    return 0;
  }

  let browser = null;
  try {
    const demo = await startApp({});
    const auth = await startApp({ password: PASSWORD, secretKey: SIGNING_KEY });

    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: process.platform === 'linux' ? ['--no-sandbox'] : [],
    });

    await runDemoChecks(browser, demo.base);
    await runAuthChecks(browser, auth.base);
    await runLayoutChecks(browser, demo.base);

    console.log(`\nE2E 全部通过：${checks} 组检查（浏览器：${path.basename(executablePath)}）。`);
    return 0;
  } finally {
    if (browser) await browser.close().catch(() => {});
    for (const app of apps.reverse()) {
      await app.close().catch(() => {});
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error('\nE2E 失败：');
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
