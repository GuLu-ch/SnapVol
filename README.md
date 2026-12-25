<p align="center">
  <img src="src/static/icons/icon-192.png" width="104" height="104" alt="SnapVol icon">
</p>

<h1 align="center">SnapVol</h1>

<p align="center"><strong>在局域网内用手机浏览器控制电脑音量的轻量工具</strong><br>
<sub>Control your computer's master volume from any phone or browser on your network.</sub></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-5eead4?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%E2%89%A520-2dd4bf?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20"></a>
  <img src="https://img.shields.io/badge/runtime%20dependencies-0-38bdf8?style=flat-square" alt="Zero runtime dependencies">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-64748b?style=flat-square" alt="Platforms">
  <a href="https://github.com/GuLu-ch/SnapVol/actions/workflows/ci.yml"><img src="https://github.com/GuLu-ch/SnapVol/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/PRs-welcome-fb7185?style=flat-square" alt="PRs welcome">
</p>

<p align="center">
  <img src="docs/screenshots/preview.webp" alt="SnapVol desktop and mobile preview" width="100%">
</p>

## 目录

- [为什么是 SnapVol](#为什么是-snapvol)
- [功能特性](#功能特性)
- [快速开始](#快速开始)
- [界面与操作](#界面与操作)
- [配置项](#配置项)
- [平台支持与实现原理](#平台支持与实现原理)
- [局域网与公网访问](#局域网与公网访问)
- [API 概览](#api-概览)
- [项目结构](#项目结构)
- [开发与测试](#开发与测试)
- [常见问题](#常见问题)
- [路线图](#路线图)
- [参与贡献](#参与贡献)
- [English](#english)
- [许可证](#许可证)

## 为什么是 SnapVol

坐在沙发上用电脑放歌、看视频，想调音量却要起身去按键盘？SnapVol 只做一件事：**在电脑上启动一个极小的服务，然后用手机浏览器控制这台电脑的系统主音量**。

- **零运行时依赖**：只用 Node.js 内置模块，克隆后 `node bin/snapvol.js` 直接运行，不需要 `npm install`。
- **迁移简单**：没有 Python 环境、没有 `node-gyp`、没有 Visual Studio 构建工具、没有原生 `.node` 插件。拷贝目录到另一台电脑即可运行（Windows 上只需要系统自带的 PowerShell）。
- **为手机设计**：大圆环读数、大滑块、三个大按钮、触控目标 ≥ 44px，单手即可操作。
- **局域网 / 公网都能用**：默认监听 `0.0.0.0`，手机连同一 Wi-Fi 即可访问；也提供密码保护、会话管理与 HTTPS 反向代理部署方案。

## 功能特性

- 🎚️ **精确控制**：拖动滑块设置 0–100 的任意整数音量
- ➕➖ **步进调节**：`1` / `5` / `10` 三档步进，记住上次选择；连续快速点击按顺序执行，不丢更新
- 🔇 **一键静音**：独立静音按钮与醒目的静音状态；静音时向上调音量会自动取消静音
- ⏱️ **一键恢复**：自定义目标音量（0–100）和过渡秒数（0–60 秒，0 表示立即），点击后平滑渐变到目标音量；静音时从 0 渐入并自动取消静音，过渡中操作任意控件会立即停止渐变
- 🖥️ **当前输出设备**：显示默认输出设备名称（如 `扬声器 (Realtek(R) Audio)`）
- 🔄 **多端实时同步**：基于 SSE，多个手机/电脑页面与电脑本机音量键的改动都会实时同步；SSE 不可用时自动降级为轮询
- 🔐 **可选密码保护**：登录会话、失败限流、退出即吊销、修改密码后旧会话失效
- 📱 **可添加到主屏幕**：提供 manifest 与多尺寸图标，手机浏览器可“添加到主屏幕”作为应用打开
- ⌨️ **桌面快捷键**：`↑` / `↓`（或 `←` / `→`）调节音量，`M` 切换静音
- 🎨 **无外部资源**：所有 CSS、JS、图标、字体栈均本地化，不请求任何 CDN，不收集任何数据
- 🧪 **完整测试**：单元测试、API/SSE 测试、静态资源与安全检查、可选浏览器端到端测试

<p align="center">
  <img src="docs/screenshots/states.webp" alt="SnapVol login screen and muted state" width="560">
</p>

## 快速开始

### 环境要求

- **Node.js ≥ 20**（推荐 20 / 22 / 24 LTS），检查：`node -v`
- 操作系统：Windows 10 / 11（完整验证）、Linux（实验性）、macOS（实验性）
- 手机与电脑连接同一个 Wi-Fi / 局域网

### 方式一：直接运行（推荐）

```bash
git clone https://github.com/GuLu-ch/SnapVol.git
cd SnapVol
node bin/snapvol.js
```

不需要 `npm install`。启动后终端会打印可访问地址，例如：

```text
  SnapVol v0.1.0
  音频后端  windows · Windows Core Audio
  访问地址
    http://192.168.1.23:8080
    http://localhost:8080
  访问密码  未启用

  手机与电脑连接同一个 Wi-Fi 后，在手机浏览器打开上面的局域网地址。
  按 Ctrl+C 停止服务。
```

在手机浏览器打开上面的**局域网地址**（如 `http://192.168.1.23:8080`）即可开始控制。

> Windows 首次启动时，如果系统弹出“Windows 安全中心警报”，请勾选“专用网络”并允许访问，否则手机可能无法连接。
> 如果自动列出的局域网地址不正确，可在电脑上执行 `ipconfig` 查看当前 Wi-Fi/以太网网卡的 IPv4 地址。

也可以使用 npm 脚本（仍然不需要 `npm install`）：

```bash
npm start        # 等同于 node bin/snapvol.js
npm run demo     # 演示模式：模拟音量，不修改真实系统音量
```

### 方式二：全局安装命令

```bash
git clone https://github.com/GuLu-ch/SnapVol.git
cd SnapVol
npm install -g .
snapvol --help
```

安装后可以在任意目录运行 `snapvol`。

### 方式三：演示模式（不碰真实音量）

没有可用音频设备、只想看看界面，或正在开发调试时：

```bash
node bin/snapvol.js --demo
```

演示模式使用内存模拟后端（初始音量 42%，设备名 `Demo Speakers (模拟设备)`），重启后恢复初始值，**不会修改电脑真实音量**。

### 开启访问密码

```bash
# 方式 A：命令行参数
node bin/snapvol.js --password "my-secret-password"

# 方式 B：环境变量（推荐，避免密码出现在命令历史/进程列表中）
# Windows PowerShell
$env:SNAPVOL_PASSWORD = "my-secret-password"; node bin/snapvol.js
# macOS / Linux / Git Bash
SNAPVOL_PASSWORD="my-secret-password" node bin/snapvol.js
```

开启后，手机首次访问会看到登录界面，输入密码即可进入；会话默认保持 30 天。

## 界面与操作

| 操作 | 效果 |
| --- | --- |
| 拖动滑块 | 精确设置 0–100 音量；拖动过程中的连续输入会合并，不会刷屏请求 |
| 点击 `−` / `+` | 按当前步进减小 / 增大音量，到达 0 或 100 自动停止 |
| 点击 `步进 1 / 5 / 10` | 切换步进值，保存在浏览器 `localStorage` |
| 点击中间圆形按钮 | 静音 / 取消静音；静音时圆环、读数与滑块变为灰色，按钮变为红色 |
| 设置“一键恢复”并点击 `恢复` | 在左侧输入目标音量（0–100）与过渡秒数（0–60，支持 0.5 秒小数；0 为立即），点击 `恢复` 后平滑渐变到目标音量；设置保存在 `localStorage`；过渡中按钮显示 `恢复中` |
| 过渡中操作其他控件 | 点击 `−` / `+`、拖动滑块、静音或退出登录会立即停止渐变，并执行新的操作 |
| 键盘 `↑` / `→` | 增加一个步进（焦点在滑块上时使用原生方向键行为） |
| 键盘 `↓` / `←` | 减少一个步进 |
| 键盘 `M` | 切换静音 |
| 顶部状态胶囊 | `实时同步`（SSE 正常）、`连接中`、`重连中`（已降级为轮询）、`离线` |
| 右上角 `退出` | 仅开启密码时显示；点击后立即吊销当前会话 |

**音量语义**（与系统音量键习惯一致）：

- 将音量设为大于 0 的值，或向上步进且结果大于 0 时，**自动取消静音**。
- 降低音量或把音量设为 0 时，保持原来的静音状态。
- **一键恢复**：目标大于 0 时自动取消静音；若当前已静音，则从 0 开始渐入到目标音量（避免先跳到旧音量）；目标为 0 时保持原静音状态并渐弱到 0；过渡时长为 0 秒时等同于立即设置。
- 在电脑本机上按键盘音量键、使用系统音量合成器或切换默认输出设备，网页会在约 0.4 秒内同步。

## 配置项

命令行参数优先于环境变量，环境变量优先于默认值。

### 命令行参数

| 参数 | 说明 | 默认值 |
| --- | --- | --- |
| `--host <地址>` | 监听地址；仅本机使用可设为 `127.0.0.1` | `0.0.0.0` |
| `--port <端口>` | 监听端口（0–65535） | `8080` |
| `--password <密码>` | 启用访问密码 | 未启用 |
| `--demo` | 使用模拟音频后端，不控制系统音量 | 关闭 |
| `-v`, `--version` | 打印版本号 | — |
| `-h`, `--help` | 打印帮助 | — |

### 环境变量

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `SNAPVOL_HOST` | 监听地址 | `0.0.0.0` |
| `SNAPVOL_PORT` | 监听端口 | `8080` |
| `SNAPVOL_PASSWORD` | 访问密码；留空表示不启用 | 空 |
| `SNAPVOL_BACKEND` | 音频后端：`windows` / `linux` / `macos` / `demo` | 按系统自动选择 |
| `SNAPVOL_SECRET_KEY` | 会话签名密钥；不设置时自动生成并保存 | 自动生成 |
| `SNAPVOL_COOKIE_SECURE` | 设为 `1` / `true` 时 Cookie 仅通过 HTTPS 发送 | 关闭 |
| `SNAPVOL_TRUST_PROXY` | 设为 `1` / `true` 时信任 `X-Forwarded-For` 第一项作为客户端 IP（仅用于登录限流） | 关闭 |
| `SNAPVOL_DATA_DIR` | 保存 `secret_key` 的目录 | `~/.snapvol`（Windows 为 `C:\Users\<你>\.snapvol`） |

> SnapVol **不会自动读取 `.env` 文件**；请在启动它的终端、系统服务或容器环境中设置上述环境变量。
>
> 使用 `--password` 时，密码可能出现在 shell 历史或进程列表中；长期运行建议改用 `SNAPVOL_PASSWORD` 环境变量或反向代理认证。

## 平台支持与实现原理

| 平台 | 后端 | 状态 | 说明 |
| --- | --- | --- | --- |
| Windows 10 / 11 | `windows` | ✅ 已完整验证 | 通过常驻 PowerShell 辅助进程调用 Core Audio `IAudioEndpointVolume` |
| Linux | `linux` | 🧪 实验性 | 通过 `pactl` 控制默认 sink，需要 PulseAudio 或 PipeWire（安装 `pulseaudio-utils` 或 `pipewire-pulse`）；已用模拟命令做单元测试，尚未在实体 Linux 桌面上完整验证 |
| macOS | `macos` | 🧪 实验性 | 通过系统自带 `osascript` 读取/设置输出音量；已用模拟命令做单元测试，尚未在实体 Mac 上完整验证 |
| 任意平台 | `demo` | ✅ 可用 | 内存模拟后端，用于演示、开发与端到端测试 |

当前版本只控制**系统默认输出设备**的主音量，不切换默认设备，也不做单应用音量混合。

### Windows：没有原生模块，也不需要编译器

Node.js 无法直接调用 Windows Core Audio 的 COM 接口，而常见的 Node 原生音量库要么每次调用都启动外部 exe，要么依赖 `node-gyp` 和 Visual Studio 构建工具，迁移到另一台电脑很麻烦。

SnapVol 的做法（`src/helpers/windows-audio.ps1` + `src/audio/windows.js`）：

1. Node 启动一个常驻的 `powershell.exe` 子进程（Windows 10/11 自带 Windows PowerShell 5.1）。
2. 脚本用 `Add-Type` 在内存中编译一小段 C# COM 互操作代码，直接访问默认输出设备的 `IAudioEndpointVolume`。
3. Node 与辅助进程通过按行分隔的 JSON 通信：

   ```text
   Node → PowerShell:  12 setVolume 42
   PowerShell → Node:  {"id":12,"ok":true,"data":{"volume":42,"muted":false,"device":"扬声器 (Realtek(R) Audio)"}}
   ```

4. 辅助进程启动时编译一次（通常约 0.5–1 秒），之后每条命令毫秒级响应；异常退出后下一次调用会自动重启。
5. 脚本为纯 ASCII，并强制 UTF-8 通信，兼容中文设备名和 Windows PowerShell 5.1 的编码行为。

因此 Windows 上只需要 Node.js 和系统自带的 PowerShell，**不需要 `npm install`，不需要 Visual Studio，不需要分发黑盒二进制文件**。

### 架构概览

```text
手机 / 电脑浏览器
   │  HTTP(S) + SSE（Cookie 会话、X-SnapVol-Request 头）
   ▼
Node.js HTTP 服务（src/server.js，无 Web 框架）
   ├── 静态资源（src/static，零构建原生前端）
   ├── /api/* 路由、参数校验、鉴权、登录限流
   └── SSE 事件流 /api/events
          │  串行 Promise 队列
          ▼
   AudioWorker（src/audio/worker.js）
   ├── 独占音频后端，串行执行读取 / 设置 / 步进 / 静音 / 恢复渐变
   ├── 每 400ms 轮询真实状态，检测外部改动
   ├── 状态变化时递增 revision 并广播给所有 SSE 订阅者
   └── 初始化失败自动重试，恢复后推送最新状态
          │
          ▼
   WindowsBackend / LinuxBackend / MacOSBackend / DemoBackend
```

更详细的设计与决策记录见 [`docs/PLAN.md`](docs/PLAN.md)。

## 局域网与公网访问

### 局域网（默认）

- 默认监听 `0.0.0.0:8080`，同一 Wi-Fi 下的设备都可以访问。
- **未设置密码时，同一网络中的任何人都能控制这台电脑的音量**。在宿舍、办公室、公共 Wi-Fi 等环境请务必设置 `--password` 或 `SNAPVOL_PASSWORD`。
- 若手机打不开页面，请检查：手机与电脑是否在同一子网、路由器是否开启了 AP 隔离/访客网络隔离、Windows 防火墙是否允许 Node.js 在专用网络通信。
- 需要放行防火墙时，可在管理员 PowerShell 中执行：

  ```powershell
  New-NetFirewallRule -DisplayName "SnapVol" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow -Profile Private
  ```

### 公网访问（务必使用 HTTPS）

SnapVol 本身只提供 HTTP。**不要把没有 TLS 的 SnapVol 直接暴露在公网上**，否则密码与会话 Cookie 会以明文传输。推荐两种方式：

1. **组网工具（最简单、最安全）**：使用 Tailscale、ZeroTier 或 WireGuard 把手机和电脑加入同一个虚拟局域网，然后继续通过内网地址访问，无需开放公网端口。
2. **HTTPS 反向代理**：让 SnapVol 只监听本机回环地址，由 Caddy / Nginx 提供 HTTPS。

   ```bash
   # SnapVol 只监听 127.0.0.1，并开启密码与 Secure Cookie
   SNAPVOL_HOST=127.0.0.1 \
   SNAPVOL_PORT=8080 \
   SNAPVOL_PASSWORD="your-strong-password" \
   SNAPVOL_COOKIE_SECURE=1 \
   SNAPVOL_TRUST_PROXY=1 \
   node bin/snapvol.js
   ```

   **Caddy**（自动申请并续期证书）：

   ```caddyfile
   volume.example.com {
       reverse_proxy 127.0.0.1:8080
   }
   ```

   **Nginx**（注意 SSE 需要关闭缓冲并延长读超时）：

   ```nginx
   server {
       listen 443 ssl http2;
       server_name volume.example.com;
       # ssl_certificate / ssl_certificate_key 略

       location / {
           proxy_pass http://127.0.0.1:8080;
           proxy_http_version 1.1;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
           proxy_set_header Connection "";
           proxy_buffering off;
           proxy_read_timeout 1h;
       }
   }
   ```

   > `SNAPVOL_TRUST_PROXY=1` 只应在请求确实经过你控制的反向代理时开启；若客户端可以绕过代理直连 SnapVol，它就能伪造 `X-Forwarded-For` 绕过按 IP 的登录限流。反向代理已负责 HTTPS 时，SnapVol 的 `--host 127.0.0.1` 可以避免被绕过。

### 安全机制一览

- 可选密码；使用常量时间比较校验密码摘要
- 随机会话 ID + 签名 Cookie，`HttpOnly`、`SameSite=Lax`，可选 `Secure`
- 会话保存在服务端内存中：退出登录立即吊销，修改密码后旧会话失效，服务重启后需重新登录
- 登录限流：同一 IP 60 秒内失败 5 次后锁定 60 秒（第 5 次失败即返回 429 + `Retry-After`）
- 所有写接口要求 `X-SnapVol-Request: 1` 自定义请求头，且服务端不启用 CORS
- 严格 CSP（无内联脚本/样式、无外部资源）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`
- 请求体限制 16 KB，静态资源目录防路径穿越

## API 概览

完整接口说明、错误码与示例见 **[`docs/API.md`](docs/API.md)**。

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/health` | 否 | 存活检查与版本号 |
| `GET` | `/api/session` | 否 | 是否需要密码、当前是否已登录 |
| `POST` | `/api/login` | 否 | 校验密码并设置会话 Cookie |
| `POST` | `/api/logout` | 否 | 注销并吊销当前会话 |
| `GET` | `/api/state` | 是 | 读取当前权威状态 |
| `PUT` | `/api/volume` | 是 | 精确设置音量 `{ "volume": 0..100 }` |
| `POST` | `/api/volume/step` | 是 | 相对步进 `{ "delta": -100..100, 非 0 }` |
| `POST` | `/api/volume/restore` | 是 | 平滑恢复 `{ "volume": 0..100, "seconds": 0..60 }`，返回最终状态 |
| `POST` | `/api/volume/restore/cancel` | 是 | 立即停止正在进行的恢复渐变，返回 `{ "cancelled": boolean }` |
| `POST` | `/api/mute` | 是 | 设置静音 `{ "muted": true / false }` |
| `GET` | `/api/events` | 是 | SSE：`state` 状态事件、`unavailable` 音频不可用事件 |

> “鉴权 = 是”表示：启用了访问密码时需要通过登录校验；未启用密码时直接放行。

```bash
# 读取状态
curl http://localhost:8080/api/state

# 设置音量
curl -X PUT http://localhost:8080/api/volume \
  -H "Content-Type: application/json" \
  -H "X-SnapVol-Request: 1" \
  -d '{"volume":37}'

# 3 秒平滑恢复到 50%
curl -X POST http://localhost:8080/api/volume/restore \
  -H "Content-Type: application/json" \
  -H "X-SnapVol-Request: 1" \
  -d '{"volume":50,"seconds":3}'

# 订阅实时事件（-N 关闭缓冲）
curl -N http://localhost:8080/api/events
```

错误响应统一格式：

```json
{ "error": { "code": "invalid_request", "message": "volume 必须是 0 到 100 的整数。" } }
```

## 项目结构

```text
SnapVol/
├── bin/
│   └── snapvol.js                  # CLI 入口（可执行）
├── src/
│   ├── audio/
│   │   ├── index.js                # 平台后端选择与名称校验
│   │   ├── worker.js               # AudioWorker：串行队列、轮询、发布订阅
│   │   ├── errors.js / util.js
│   │   ├── windows.js              # Windows 辅助进程协议与错误映射
│   │   ├── linux.js                # pactl 后端
│   │   ├── macos.js                # osascript 后端
│   │   └── demo.js                 # 内存模拟后端
│   ├── helpers/
│   │   └── windows-audio.ps1       # 常驻 PowerShell + 内存 C# COM 互操作
│   ├── static/
│   │   ├── index.html / app.css / app.js
│   │   ├── manifest.webmanifest
│   │   ├── favicon.svg / favicon.ico
│   │   └── icons/                  # 192 / 512 / maskable / apple-touch-icon
│   ├── server.js                   # HTTP 服务、API 路由、SSE、静态资源
│   ├── auth.js                     # 会话、密码校验、登录限流
│   ├── config.js                   # CLI 参数与环境变量
│   ├── cli.js                      # 启动横幅、帮助与生命周期
│   ├── network.js / version.js
├── test/                           # node:test 单元/API/SSE/静态资源测试
├── scripts/
│   └── e2e.mjs                     # 浏览器端到端检查（playwright-core）
├── docs/
│   ├── PLAN.md                     # 项目规划与架构决策
│   ├── API.md                      # 完整 HTTP API 参考
│   └── screenshots/                # README 与文档截图
├── .github/workflows/ci.yml        # GitHub Actions：测试 + 端到端检查
├── package.json                    # 零运行时依赖
├── package-lock.json
├── LICENSE
└── README.md
```

## 开发与测试

### 运行测试

运行时不需要任何依赖，测试也只使用 Node.js 内置的 `node:test`：

```bash
npm test            # 或 node --test
npm run test:watch  # 监听文件变化
```

测试覆盖：

- **`test/audio-worker.test.js`**：初始读取、步进边界、自动取消静音、并发步进串行化、平滑恢复（渐强 / 静音渐入 / 渐弱到 0）、过渡取消与打断、过渡期间快速读取、外部变化轮询、初始化失败重试、超时与停止
- **`test/audio-backends.test.js`**：Demo 后端、Linux `pactl` 解析与回退、macOS `osascript` 解析、Windows 行协议/错误映射/崩溃重启/超时恢复
- **`test/api.test.js`**：全部接口（含恢复与取消）、参数校验、CSRF、安全响应头、密码登录/退出、登录限流、代理 IP、SSE 初始/更新/过渡中间状态/不可用/恢复/关闭
- **`test/auth.test.js`**：Cookie 签名与篡改、会话过期、Secure 属性、吊销、限流窗口、密钥持久化
- **`test/config.test.js`**：CLI 参数、环境变量优先级、访问地址生成、启动横幅、CLI 错误码
- **`test/static.test.js`**：页面结构、DOM ID 与脚本一致性、无外部依赖、CSP 与缓存头、manifest/图标、路径穿越防护

### 真实音频冒烟测试（Windows，可选）

默认 `npm test` 不会修改你的系统音量。要在真实默认输出设备上验证完整链路（读取 → 设置 → 静音 → 恢复原值），可显式开启：

```powershell
$env:SNAPVOL_TEST_REAL_AUDIO = "1"; npm test
```

macOS / Linux 上可使用演示模式开发界面；真实后端需在对应系统上手动验证。

### 浏览器端到端测试

端到端脚本只依赖开发依赖 `playwright-core` 和本机已安装的 Chrome / Edge / Chromium（不会下载浏览器，也不会碰真实系统音量）：

```bash
npm install        # 只安装 playwright-core 开发依赖
npm run test:e2e   # 使用自动检测到的浏览器
# 或显式指定浏览器路径：
# Windows PowerShell: $env:SNAPVOL_E2E_BROWSER = "C:\Program Files\Google\Chrome\Application\chrome.exe"; npm run test:e2e
```

端到端检查在真实 CSP 下覆盖：手机/小屏/桌面视口、加减按钮与步进持久化、滑块合并、静音与自动取消静音、一键恢复（默认设置、自定义目标与秒数、平滑过渡、静音渐入、输入夹紧、过渡中取消）、快速连点队列、多页面 SSE 同步、外部 API 改动同步、键盘快捷键、刷新后恢复设置、SSE 被阻断后的轮询降级、密码登录/错误提示/会话保持/退出登录，以及无控制台错误与 CSP 违规。

### 本地开发小贴士

```bash
npm run demo                         # 启动演示实例（http://localhost:8080）
node bin/snapvol.js --port 9000 --demo
node bin/snapvol.js --host 127.0.0.1 --port 8080 --password "dev-pass"
```

- 前端没有构建步骤：修改 `src/static/` 后刷新浏览器即可（HTML/CSS/JS 响应均为 `Cache-Control: no-cache`）。
- 想新增平台后端：在 `src/audio/` 中实现 `name`、`async getState()`、`async setVolume(volume)`、`async setMuted(muted)`（可选 `async close()`），并在 `src/audio/index.js` 注册。
- 提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/)（如 `feat:`、`fix:`、`docs:`、`test:`）。

## 常见问题

**手机打不开页面怎么办？**
确认手机和电脑连接同一个 Wi-Fi，使用启动横幅里的局域网 IP（不是 `localhost`）；检查 Windows 防火墙是否允许 Node.js 在专用网络通信，路由器是否开启了 AP 隔离。仍不行可尝试用 `--port 9000` 换端口，并确认 `--host` 没有被设为 `127.0.0.1`。

**页面一直显示“重连中”或“离线”？**
“重连中”表示 SSE 连接断开、前端已降级为每 2.5 秒轮询，操作仍然有效；检查网络波动或反向代理是否关闭了缓冲/超时过短。“离线”表示轮询请求也失败了，请确认电脑上的 SnapVol 仍在运行。

**Windows 上提示音频不可用或辅助进程异常退出？**
SnapVol 需要系统自带的 Windows PowerShell 5.1 与可用的默认播放设备。请确认没有删除/禁用 PowerShell，且组策略未禁止 `Add-Type`；错误详情会通过界面 Toast 与启动日志显示。辅助进程会在下一次操作时自动重启。

**为什么静音状态下点“+”或拖动滑块后声音恢复了？**
这是有意设计：把音量调大视为希望听到声音，因此自动取消静音；把音量调小或设为 0 则保持静音。此行为与系统音量键一致。

**“一键恢复”的秒数是什么意思？**
表示从当前音量平滑过渡到目标音量的时长（0–60 秒，支持 `0.5` 这样的小数）；`0` 表示立即切换。过渡期间音量会逐级变化并同步到所有页面；点击 `−` / `+`、拖动滑块、静音或调用取消接口都会立刻停止渐变并执行新的操作。静音状态下恢复到大于 0 的目标时会从 0 开始渐入并自动取消静音。目标音量和秒数会保存在浏览器 `localStorage` 中，下次打开页面继续使用。

**为什么重启服务后要重新登录？**
会话保存在服务端内存中，重启即全部失效，避免旧 Cookie 长期有效。密码本身通过命令行或环境变量提供，不受重启影响。

**支持切换输出设备或单独调节某个应用吗？**
v0.1.0 只控制当前默认输出设备的主音量。切换默认设备、单应用混音已在[路线图](#路线图)中。

**SnapVol 会联网或上传数据吗？**
不会。页面不加载任何外部字体、脚本或 CDN 资源，服务端也不包含遥测或更新检查；只有浏览器与你的 SnapVol 服务之间的本地请求。

**端口 8080 被占用怎么办？**
使用 `--port 8090` 或设置 `SNAPVOL_PORT` 换一个端口。

## 路线图

- [ ] 输出设备列表与默认输出设备切换
- [ ] 单应用音量混合器（Windows 音频会话）
- [ ] 二维码扫码直达、一次性配对令牌
- [ ] 更完整的 PWA 离线壳与安装引导
- [ ] Docker 镜像、systemd 单元、Windows 服务示例
- [ ] 在实体 Linux / macOS 设备上验证并完善平台后端

欢迎在 [Issues](https://github.com/GuLu-ch/SnapVol/issues) 中提出需求或报告问题。

## 参与贡献

1. Fork 本仓库并创建特性分支：`git checkout -b feat/my-feature`
2. 保持运行时零依赖；如确需开发依赖，请说明理由。
3. 运行 `npm test`（以及涉及界面时的 `npm run test:e2e`）确保全部通过。
4. 使用清晰的提交信息，提交 Pull Request 并描述改动动机与验证方式。

发现安全问题时，请优先通过 GitHub 私下联系维护者，而不是直接公开利用细节。

## English

**SnapVol** lets you control your computer's master volume from any phone or browser on the same network. It is a lightweight Node.js (≥ 20) application with **zero runtime npm dependencies** — no Python, no native addons, no compiler, no build step.

```bash
git clone https://github.com/GuLu-ch/SnapVol.git
cd SnapVol
node bin/snapvol.js                  # open the printed LAN URL on your phone
node bin/snapvol.js --demo           # try the UI without touching real audio
node bin/snapvol.js --password "..." # enable password protection
```

- **Windows 10/11**: fully supported via a persistent PowerShell helper that talks to Core Audio `IAudioEndpointVolume` through in-memory C# COM interop. Only Node.js and the built-in PowerShell are required.
- **Linux** (`pactl`) and **macOS** (`osascript`): implemented and unit-tested with mocked command runners; treat them as experimental until verified on real desktops.
- Features: mobile-first UI, volume slider, ±1/5/10 steps, mute, **one-click restore** (configurable target 0–100% and fade duration 0–60 s; fades in from 0 when muted and is cancelled immediately by any other control), live multi-client sync over SSE (with polling fallback), optional password login with rate limiting and revocable sessions, keyboard shortcuts, PWA manifest/icons, strict CSP, and no external requests.
- For internet exposure, always put SnapVol behind HTTPS (Caddy/Nginx reverse proxy) or a private overlay network such as Tailscale/WireGuard. See the Chinese sections above for ready-to-copy configurations.
- API reference: [`docs/API.md`](docs/API.md) · Design notes: [`docs/PLAN.md`](docs/PLAN.md) · Tests: `npm test`, `npm run test:e2e`.

## 许可证

[MIT](LICENSE) © 2026 GuLu-ch

感谢 Node.js、Playwright（仅用于开发期端到端测试）以及 Windows Core Audio 文档等开源与公开资料。
