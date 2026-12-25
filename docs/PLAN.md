# SnapVol 项目规划

> 状态：v0.1.0 已实现（Node.js 方案） · 2026-12-25

## 1. 目标

SnapVol 是一个轻量、开箱即用的网页端系统音量控制器：在电脑上启动服务后，用手机或另一台电脑的浏览器即可控制这台电脑的主音量，包括：

- 查看当前音量、静音状态与当前输出设备
- 拖动滑块精确设置音量（0–100）
- 按步进（1 / 5 / 10）一点一点增大或减小音量
- 一键静音 / 取消静音
- 多个浏览器之间实时同步状态
- 可选的访问密码；可部署在局域网，也可通过反向代理安全地暴露到公网
- 手机优先的响应式界面，可添加到主屏幕

### 非目标（v0.1.0）

- 不做用户体系、多租户、权限分组
- 不做单应用音量混合器、音频路由、均衡器
- 不修改系统默认输出设备（仅控制当前默认输出设备）
- 不内置 TLS 证书管理；公网访问交给反向代理或组网工具

## 2. 技术选型

| 层 | 选型 | 理由 |
| --- | --- | --- |
| 运行时 | Node.js ≥ 20（ESM） | 跨平台、单运行时即可运行，目录拷贝即迁移 |
| HTTP 服务 | Node 内置 `http` | 无需 Express 等框架，零运行时依赖 |
| 实时同步 | Server-Sent Events（SSE） | 单向状态推送，原生 `EventSource` 自动重连，实现简单 |
| Windows 音频 | 常驻 PowerShell 辅助进程 + 内存 C# COM 互操作 | 直接调用 Core Audio `IAudioEndpointVolume`；无需原生 Node 插件、无需编译器、无 node-gyp |
| Linux 音频 | `pactl` | PulseAudio / PipeWire 通用，免额外依赖 |
| macOS 音频 | `osascript` | 系统自带，免额外依赖 |
| 前端 | 原生 HTML / CSS / JavaScript | 零构建、零外部 CDN，离线可用，加载快 |
| 测试 | Node 内置 `node:test` | 零测试依赖，`npm test` 即用 |

**核心决策：运行时零 npm 依赖。** 整个项目克隆后只要有 Node.js 就能直接启动，不需要 `npm install`，不存在原生模块编译失败的问题；迁移到另一台电脑只需复制项目目录并运行 `node bin/snapvol.js`（或全局安装后运行 `snapvol`）。

### 为什么 Windows 使用 PowerShell 辅助进程

Windows 没有内置的命令行音量工具，而 Node 无法直接调用 Core Audio COM 接口。常见 npm 原生方案（`loudness`、`win-audio` 等）要么每次调用启动外部 exe、要么需要 `node-gyp` 与 Visual Studio 构建工具，迁移成本高。

SnapVol 的做法：Node 启动一个常驻的 `powershell.exe` 子进程，加载 `src/helpers/windows-audio.ps1`。脚本通过 `Add-Type` 在内存中编译一小段 C# COM 互操作代码，直接访问默认输出设备的 `IAudioEndpointVolume`。Node 与辅助进程之间使用按行分隔的 JSON 协议通信：

```text
Node → PowerShell:  12 setVolume 42
PowerShell → Node:  {"id":12,"ok":true,"data":{"volume":42,"muted":false,"device":"扬声器 (Realtek(R) Audio)"}}
```

- 启动时一次性编译，后续命令毫秒级响应
- 强制 UTF-8 输入输出，正确传递中文设备名
- 辅助进程异常退出时，下一次调用会自动重启
- 所有代码开源可见，不需要分发黑盒二进制文件
- 纯 ASCII 脚本，兼容 Windows PowerShell 5.1（不依赖文件编码或 PowerShell 7）

## 3. 总体架构

```text
手机 / 电脑浏览器
   │  HTTP(S) + SSE（Cookie 会话、CSRF 头）
   ▼
Node.js HTTP 服务（bin/snapvol.js → src/server.js）
   ├── 静态资源（手机优先的单页界面）
   ├── /api/* 路由、参数校验、鉴权、登录限流
   └── SSE 事件流 /api/events
          │  串行命令队列（Promise 链）
          ▼
   AudioWorker（src/audio/worker.js）
   ├── 独占音频后端，串行执行读取 / 设置音量 / 步进 / 静音
   ├── 每 400ms 轮询真实状态，检测外部改动
   ├── 状态变化时递增 revision 并广播给所有订阅者
   └── 初始化失败自动重试，恢复后推送最新状态
          │
          ▼
   平台后端：WindowsBackend / LinuxBackend / MacOSBackend / DemoBackend
```

### 为什么需要 AudioWorker

1. **串行化写入**：多个手机同时点“+1”时，步进操作必须基于最新音量依次执行，不能各自读到旧值再覆盖。Worker 用 Promise 链保证同一时刻只有一个音频命令在运行。
2. **统一轮询与广播**：一个定时器轮询系统音量，既能发现用户在电脑上按音量键造成的变化，也能通过 SSE 推送给所有客户端。
3. **优雅降级**：服务启动时即使没有可用音频设备，Web 服务仍可启动；Worker 定期重试初始化，恢复后自动推送最新状态。
4. **隔离平台差异**：路由层只与 Worker 交互，Windows / Linux / macOS / Demo 后端都实现相同的异步接口。

### 状态模型

- 音频后端只负责最小原语：`getState()`、`setVolume(int)`、`setMuted(bool)`。
- Worker 维护权威快照：`volume`（0–100 整数）、`muted`、`device`、`backend`、`revision`（单调递增）、`updated_at`。
- 每次命令执行后 Worker 重新读取真实状态；只有状态发生变化时才递增 `revision` 并广播。
- 音量操作语义（与系统音量键一致）：
  - 将音量设置为大于 0 的值，或向上步进且结果大于 0 时，自动取消静音。
  - 降低音量、将音量设为 0 时，保持原有静音状态。
  - 步进结果夹紧在 0–100。

## 4. API 设计

所有接口返回 JSON；写操作要求请求头 `X-SnapVol-Request: 1`（防跨站表单/简单请求），错误统一格式：

```json
{ "error": { "code": "invalid_request", "message": "volume 必须是 0 到 100 的整数" } }
```

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/health` | 否 | 存活检查与版本号 |
| GET | `/api/session` | 否 | 是否需要密码、当前是否已登录 |
| POST | `/api/login` | 否 | 校验密码，写入 HttpOnly 会话 Cookie；失败限流 |
| POST | `/api/logout` | 否 | 清除会话 |
| GET | `/api/state` | 是 | 当前权威状态 |
| PUT | `/api/volume` | 是 | `{ "volume": 0..100 }` 精确设置 |
| POST | `/api/volume/step` | 是 | `{ "delta": -100..100, 非 0 }` 相对步进 |
| POST | `/api/mute` | 是 | `{ "muted": true }` 或 `{ "muted": false }` 设置静音 |
| GET | `/api/events` | 是 | SSE：`state` 状态事件、`unavailable` 音频不可用事件 |

“鉴权 = 是”表示：当服务端配置了访问密码时需要通过登录校验；未配置密码时直接放行。

## 5. 安全设计

- **可选密码**：未设置密码时零门槛，适合可信局域网；设置 `SNAPVOL_PASSWORD` 或 `--password` 后，所有控制接口均需登录。
- **会话 Cookie**：会话保存在服务端内存中，Cookie 仅携带随机会话 ID 与其签名（`snapvol_session`），并设置 `HttpOnly`、`SameSite=Lax`、`Path=/`，默认 30 天有效。退出登录或修改密码会立即使旧会话失效；服务重启后需重新登录。签名密钥来自 `SNAPVOL_SECRET_KEY`，否则持久化到 `~/.snapvol/secret_key`。
- **登录限流**：同一 IP 在 60 秒内连续失败 5 次后暂时锁定，返回 429 与 `Retry-After`。
- **CSRF 防护**：写接口要求自定义请求头，配合 SameSite Cookie 与不启用 CORS，阻止跨站请求伪造。
- **安全响应头**：CSP（仅允许同源脚本/样式/连接）、`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`。
- **HTTPS**：通过 `SNAPVOL_COOKIE_SECURE=1` 让 Cookie 仅经 HTTPS 发送；公网部署必须放在 HTTPS 反向代理或 VPN/组网之后，README 提供 Caddy 示例。
- **不暴露敏感信息**：密码不出现在日志中；启动时若监听非回环地址且未设置密码，给出明确风险提示。

## 6. 前端设计

- 单页应用，深色主题、青绿色强调色、移动优先；无外部字体/CDN/构建步骤。
- 主界面：环形音量仪表 + 当前输出设备 + 大号滑块 + 三个大按钮（减小 / 静音 / 增大）+ 步进选择（1 / 5 / 10）。
- 交互：点击/拖动立即乐观更新界面；客户端维护串行操作队列，滑块操作自动合并，避免请求乱序与界面抖动。
- 实时同步：优先 SSE；断线自动重连并降级为轮询。状态以 `revision` 比较新旧，忽略过期事件。
- 登录视图、启动加载/失败重试视图、Toast 错误提示、键盘快捷键（↑/↓ 调节，M 静音）。
- 可访问性：语义化标签、ARIA 状态、可见焦点、`prefers-reduced-motion` 支持、触控目标 ≥ 44px。
- PWA 元数据：manifest 与多尺寸图标，可“添加到主屏幕”。

## 7. 配置与运行

```text
node bin/snapvol.js [--host 0.0.0.0] [--port 8080] [--password 密码] [--demo]
# 或 npm start / npm run demo / npx snapvol
```

| 配置 | CLI | 环境变量 | 默认值 |
| --- | --- | --- | --- |
| 监听地址 | `--host` | `SNAPVOL_HOST` | `0.0.0.0` |
| 端口 | `--port` | `SNAPVOL_PORT` | `8080` |
| 访问密码 | `--password` | `SNAPVOL_PASSWORD` | 空（不启用） |
| 演示模式 | `--demo` | `SNAPVOL_BACKEND=demo` | 自动选择平台后端 |
| 会话密钥 | — | `SNAPVOL_SECRET_KEY` | 持久化随机生成 |
| HTTPS Cookie | — | `SNAPVOL_COOKIE_SECURE=1` | 关闭 |
| 信任反向代理 | — | `SNAPVOL_TRUST_PROXY=1` | 关闭 |

启动时在终端打印本机可访问的局域网地址；`--demo` 使用内存模拟后端，方便无音频设备的开发与预览。

## 8. 目录结构

```text
SnapVol/
├── bin/snapvol.js              # CLI 入口（shebang，可 npm link / 全局安装）
├── src/
│   ├── server.js               # createServer：路由、静态资源、SSE
│   ├── config.js               # 参数与环境变量解析
│   ├── auth.js                 # 会话签名、登录限流
│   ├── audio/
│   │   ├── index.js            # 平台后端选择
│   │   ├── worker.js           # AudioWorker：串行队列、轮询、订阅
│   │   ├── errors.js
│   │   ├── demo.js / windows.js / linux.js / macos.js
│   ├── helpers/windows-audio.ps1  # Windows Core Audio 辅助进程（纯 ASCII）
│   └── static/                 # index.html / app.css / app.js / 图标
├── test/                       # node:test 单元与集成测试
├── scripts/e2e.mjs             # 浏览器端到端检查（playwright-core + 本机 Chrome/Edge）
├── docs/                       # 规划、API 文档、截图
├── .github/workflows/          # CI
├── package.json                # 零运行时依赖（仅 playwright-core 开发依赖）
├── package-lock.json
└── README.md
```

## 9. 里程碑与提交计划

| 阶段 | 内容 | 提交信息（约定式提交） |
| --- | --- | --- |
| 0 | 仓库初始化、LICENSE、.gitignore | `chore: initialize SnapVol repository` |
| 1 | 规划文档（已按 Node.js 方案修订） | `docs: revise project plan for Node.js runtime` |
| 2 | 音频后端（含 Windows PowerShell 辅助进程）、AudioWorker、测试 | `feat: add audio backends and worker in Node.js` |
| 3 | HTTP API、鉴权、限流、SSE 与测试 | `feat: add HTTP API, authentication and SSE` |
| 4 | 手机优先界面、图标、manifest | `feat: add mobile-first web interface` |
| 5 | 端到端浏览器验证与截图 | `test: add browser end-to-end checks and screenshots` |
| 6 | 完整 README、API 文档、截图资源 | `docs: write README and API reference` |
| 7 | GitHub Actions CI | `ci: add test workflow` |

> 进度（2026-12-25）：阶段 0–7 全部完成。CI 在 Ubuntu / Windows、Node.js 20 / 22 / 24 上通过，覆盖单元与 API 测试、浏览器端到端测试（demo 模式）以及 Windows 真实音频冒烟测试（无输出设备时自动跳过）。

每完成一个阶段运行测试、检查 diff，并推送到 `origin/main`。

## 10. 测试策略

- **单元测试**：Worker 状态转换、步进边界、自动取消静音、外部变化轮询、并发步进、初始化失败重试；Linux/macOS 后端注入 fake 命令执行器校验参数与输出解析；Windows 后端注入 fake 子进程校验协议、错误映射与自动重启。
- **真实音频冒烟测试**：在本机 Windows 上通过辅助进程读取 → 设置 → 静音 → 恢复原值，确认 Core Audio 链路正常（默认跳过，设置 `SNAPVOL_TEST_REAL_AUDIO=1` 后运行）。
- **API 测试**：无密码/有密码流程、错误密码与限流、CSRF 头校验、参数校验、全部状态接口、SSE 初始事件与更新事件、登出后失效。
- **静态资源测试**：CSP 与安全头、无内联脚本/外链、DOM ID 与脚本一致性、manifest/图标、路径穿越防护。
- **浏览器端到端**：`npm run test:e2e` 启动 demo 服务，用 `playwright-core` 驱动本机 Chrome/Edge/Chromium，在真实 CSP 下覆盖手机/桌面视口、滑块、按钮、静音、多页面实时同步、轮询降级、登录/退出与键盘快捷键；另在本机 Windows 真实音频后端上人工验证并截图。

## 11. 后续路线（v0.1.0 之后）

- 输出设备切换与设备列表
- 单应用音量混合器
- 二维码扫码直达、一次性配对令牌
- 更细的 PWA 离线壳与安装引导
- Docker 镜像与 systemd / Windows 服务示例

## 12. 增量功能记录

### 一键恢复（平滑恢复音量）

在 v0.1.0 基础上新增的一键恢复能力：

- **界面**：主控制区底部新增“一键恢复”工具条，可设置目标音量（0–100%）和过渡秒数（0–60 秒，支持小数；0 表示立即），设置保存在 `localStorage`；点击 `恢复` 后按钮进入“恢复中”状态，圆环与滑块随 SSE 推送逐级变化。
- **语义**：目标大于 0 时自动取消静音；当前静音时从 0 开始渐入到目标，避免先跳到旧音量；目标为 0 时保持静音标记并渐弱到 0；已处于目标且未静音时立即返回。
- **取消**：过渡期间点击 `−` / `+`、拖动滑块、静音、退出登录或调用 `POST /api/volume/restore/cancel` 会立即停止渐变；任何新的写命令也会自动取消正在进行的渐变。`GET /api/state` 在过渡期间立即返回最近发布的快照，不阻塞。
- **API**：`POST /api/volume/restore`（`{ volume, seconds }`，等待渐变结束或被打断后返回最终状态）、`POST /api/volume/restore/cancel`（返回 `{ cancelled }`）。
- **实现**：`AudioWorker.restoreVolume()` 以 50ms 为基准节拍（最多 120 个节拍）平滑改变音量，每级变化都会递增 `revision` 并通过 SSE 广播；后端写入沿用同一串行命令队列，无需改动各平台音频后端。
- **测试**：Worker 单元测试覆盖渐强、静音渐入、渐弱到 0、无操作立即返回、取消、被新命令打断与快速读取；API 测试覆盖校验、SSE 中间状态与取消；E2E 覆盖界面交互、输入夹紧、取消、刷新持久化与 320×568 / 1366×768 布局。
