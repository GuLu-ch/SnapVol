/** CLI orchestration: help, startup banner, server lifecycle. */

import { ConfigError, loadConfig } from './config.js';
import { buildAccessUrls, isLoopbackHost } from './network.js';
import { createSnapVolServer } from './server.js';
import { APP_NAME, VERSION } from './version.js';

export const HELP_TEXT = `${APP_NAME} v${VERSION} — 在局域网内用手机浏览器控制电脑音量的轻量工具

用法:
  snapvol [选项]
  node bin/snapvol.js [选项]
  npm start -- [选项]

选项:
  --host <地址>       监听地址（默认 0.0.0.0，允许局域网访问；仅本机使用可设为 127.0.0.1）
  --port <端口>       监听端口（默认 8080）
  --password <密码>   启用访问密码（推荐；也可通过环境变量 SNAPVOL_PASSWORD 设置）
  --demo              演示模式：使用模拟音量后端，不会修改真实系统音量
  -v, --version       显示版本号
  -h, --help          显示本帮助

环境变量:
  SNAPVOL_HOST, SNAPVOL_PORT, SNAPVOL_PASSWORD, SNAPVOL_BACKEND
  SNAPVOL_SECRET_KEY, SNAPVOL_COOKIE_SECURE=1, SNAPVOL_TRUST_PROXY=1
  SNAPVOL_DATA_DIR

示例:
  npm start
  npm run demo
  node bin/snapvol.js --port 9000 --password "my-secret"

手机与电脑连接同一个 Wi-Fi / 局域网后，在手机浏览器打开启动时打印的局域网地址即可。
`;

const BACKEND_LABELS = {
  windows: 'Windows Core Audio',
  linux: 'pactl (PulseAudio / PipeWire)',
  macos: 'osascript',
  demo: '模拟后端（演示模式）',
};

export function formatBanner(config, backendName, port, interfaces) {
  const lines = [];
  lines.push('');
  lines.push(`  ${APP_NAME} v${VERSION}`);
  lines.push(`  音频后端  ${backendName}${BACKEND_LABELS[backendName] ? ` · ${BACKEND_LABELS[backendName]}` : ''}`);
  if (backendName === 'demo') {
    lines.push('  演示模式  使用模拟音量，不会控制系统声音');
  }
  lines.push('  访问地址');
  const urls = buildAccessUrls(config.host, port, interfaces);
  for (const url of urls) {
    lines.push(`    ${url}`);
  }
  lines.push(`  访问密码  ${config.password ? '已启用' : '未启用'}`);
  if (!config.password && !isLoopbackHost(config.host)) {
    lines.push('  提示      未启用访问密码：同一网络中的任何人都能控制这台电脑的音量');
    lines.push('            如需密码保护，请使用 --password 或设置环境变量 SNAPVOL_PASSWORD');
  }
  lines.push('');
  lines.push('  手机与电脑连接同一个 Wi-Fi 后，在手机浏览器打开上面的局域网地址。');
  lines.push('  按 Ctrl+C 停止服务。');
  lines.push('');
  return lines.join('\n');
}

function describeListenError(error, config) {
  if (error?.code === 'EADDRINUSE') {
    return `端口 ${config.port} 已被占用，请换一个端口（例如 --port 8090）。`;
  }
  if (error?.code === 'EACCES') {
    return `没有权限监听 ${config.host}:${config.port}，请尝试使用大于 1024 的端口。`;
  }
  if (error?.code === 'EADDRNOTAVAIL') {
    return `本机不存在地址 ${config.host}，请检查 --host 参数。`;
  }
  return `无法启动服务：${error?.message || error}`;
}

/**
 * Run the CLI. Returns a numeric exit code for immediate exits (help, version,
 * errors). On success it resolves only after the server is shut down.
 */
export async function runCli(
  argv = process.argv.slice(2),
  env = process.env,
  io = console,
) {
  let config;
  try {
    config = loadConfig(argv, env);
  } catch (error) {
    if (error instanceof ConfigError) {
      io.error(`${APP_NAME}: ${error.message}`);
      io.error('运行 snapvol --help 查看用法。');
      return 2;
    }
    throw error;
  }

  if (config.help) {
    io.log(HELP_TEXT);
    return 0;
  }
  if (config.version) {
    io.log(VERSION);
    return 0;
  }

  let app;
  try {
    app = createSnapVolServer(config);
  } catch (error) {
    io.error(`${APP_NAME} 启动失败：${error?.message || error}`);
    return 1;
  }

  let address;
  try {
    address = await app.start();
  } catch (error) {
    await app.close();
    io.error(`${APP_NAME} 启动失败：${describeListenError(error, config)}`);
    return 1;
  }

  io.log(formatBanner(config, app.backendName, address.port));

  await new Promise((resolve) => {
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      io.log('\n正在关闭 SnapVol…');
      try {
        await app.close();
      } finally {
        resolve();
      }
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });

  return 0;
}
