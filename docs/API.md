# SnapVol HTTP API 参考

> 适用版本：v0.1.0 · 基础地址：`http://<电脑IP>:8080`（默认端口 8080）

SnapVol 的 Web 界面完全构建在这套 HTTP API 之上，你也可以用脚本、Home Assistant、快捷指令或其他程序直接调用它。

## 1. 约定

- 所有 API 路径以 `/api/` 开头，响应均为 UTF-8 JSON（SSE 除外）。
- 写操作（`POST`、`PUT`、`DELETE`、`PATCH`）必须携带请求头：

  ```http
  X-SnapVol-Request: 1
  ```

  这是 CSRF 防护的一部分。服务端不启用 CORS，浏览器跨站请求无法携带该自定义头。
- 带请求体的接口必须使用 `Content-Type: application/json`，请求体必须是一个 JSON 对象，最大 16 KB。
- 错误响应统一格式：

  ```json
  {
    "error": {
      "code": "invalid_request",
      "message": "volume 必须是 0 到 100 的整数。"
    }
  }
  ```

### 鉴权说明

| 服务端配置 | 行为 |
| --- | --- |
| 未设置访问密码 | 所有“需要登录”的接口直接放行，`/api/session` 返回 `auth_required: false`、`authenticated: true` |
| 已设置访问密码 | 先调用 `POST /api/login` 获取会话 Cookie，后续请求携带该 Cookie |

会话 Cookie 名为 `snapvol_session`，属性为 `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`（设置 `SNAPVOL_COOKIE_SECURE=1` 时追加 `Secure`）。会话保存在服务端内存中：退出登录、修改密码或重启服务都会使旧会话失效。

### 错误码一览

| HTTP 状态码 | `error.code` | 含义 |
| --- | --- | --- |
| 400 | `invalid_request` | 参数缺失或类型/范围不合法 |
| 400 | `invalid_json` | 请求体为空、不是合法 JSON 或不是 JSON 对象 |
| 401 | `unauthorized` | 需要登录，或会话已过期/已注销 |
| 401 | `invalid_credentials` | 登录密码错误 |
| 403 | `forbidden` | 缺少 `X-SnapVol-Request: 1` 请求头 |
| 404 | `not_found` | 接口或静态资源不存在 |
| 405 | `method_not_allowed` | 路径存在但不支持该方法（响应含 `Allow` 头） |
| 413 | `payload_too_large` | 请求体超过 16 KB |
| 415 | `unsupported_media_type` | 请求体不是 `application/json` |
| 429 | `too_many_attempts` | 登录失败次数过多，响应含 `Retry-After` 头（秒） |
| 500 | `internal_error` | 服务端内部错误 |
| 503 | `audio_unavailable` | 系统音频后端不可用（无输出设备、PowerShell 异常、pactl 缺失等） |

## 2. 状态对象

`/api/state`、音量接口、静音接口与 SSE `state` 事件返回同一种状态对象：

```json
{
  "volume": 42,
  "muted": false,
  "device": "扬声器 (Realtek(R) Audio)",
  "backend": "windows",
  "revision": 7,
  "updated_at": "2026-12-25T03:45:12.345Z"
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `volume` | integer | 当前主音量，0–100（四舍五入后的整数） |
| `muted` | boolean | 是否静音 |
| `device` | string | 当前默认输出设备的名称（各平台取值不同） |
| `backend` | string | `windows`、`linux`、`macos` 或 `demo` |
| `revision` | integer | 状态版本号，仅在音量、静音、设备或后端实际变化时递增 |
| `updated_at` | string | 最近一次状态变化时间，ISO 8601 UTC（毫秒精度） |

### 音量操作语义

- **精确设置**：`volume` 大于 0 时会自动取消静音；`volume` 等于 0 时保持原有静音状态。
- **相对步进**：`delta > 0` 且结果大于 0 时会自动取消静音；`delta < 0` 保持原有静音状态。
- **边界夹紧**：步进结果自动限制在 0–100，不会报错。
- 只有状态实际变化时 `revision` 才递增；重复设置相同状态会返回原快照。
- 所有命令由单个音频工作线程串行执行，因此并发步进不会丢失更新。

## 3. 接口

### 3.1 `GET /api/health`

存活检查，无需登录、无需 CSRF 头。

```json
{ "status": "ok", "name": "SnapVol", "version": "0.1.0" }
```

### 3.2 `GET /api/session`

查询是否需要密码以及当前请求是否已登录。无需登录。

```json
{ "auth_required": true, "authenticated": false, "version": "0.1.0" }
```

### 3.3 `POST /api/login`

需要 `X-SnapVol-Request: 1` 与 JSON 请求体。

```json
{ "password": "your-password" }
```

| 情况 | 响应 |
| --- | --- |
| 未启用密码 | `200` `{ "authenticated": true, "auth_required": false }` |
| 密码正确 | `200` `{ "authenticated": true, "auth_required": true }`，并设置 `Set-Cookie: snapvol_session=<会话令牌>; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` |
| 密码错误 | `401` `invalid_credentials` |
| `password` 不是字符串 | `400` `invalid_request` |
| 连续失败达到上限（默认 60 秒内 5 次） | `429` `too_many_attempts`，带 `Retry-After` 头；锁定期内即使密码正确也返回 429 |

限流按客户端 IP 计算，默认 60 秒窗口内失败 5 次后锁定 60 秒；成功登录会清零计数。只有设置 `SNAPVOL_TRUST_PROXY=1` 时才会采用 `X-Forwarded-For` 的第一项作为客户端 IP。

### 3.4 `POST /api/logout`

需要 `X-SnapVol-Request: 1`。使当前 Cookie 对应的服务端会话立即失效，并返回清除 Cookie 的 `Set-Cookie`（`Max-Age=0`）。

```json
{ "authenticated": false, "auth_required": true }
```

### 3.5 `GET /api/state`

需要登录（若启用了密码）。读取一次最新的真实状态并返回状态对象。

### 3.6 `PUT /api/volume`

需要登录与 `X-SnapVol-Request: 1`。

```json
{ "volume": 73 }
```

- `volume` 必须是 0–100 的整数（JSON 数字，不接受字符串、布尔值或小数）。
- 成功返回 `200` 与新的状态对象。
- 失败返回 `400 invalid_request`。

### 3.7 `POST /api/volume/step`

需要登录与 `X-SnapVol-Request: 1`。

```json
{ "delta": -5 }
```

- `delta` 必须是 -100 到 100 之间的非零整数。
- 成功返回 `200` 与新的状态对象；结果自动夹紧到 0–100。
- 失败返回 `400 invalid_request`。

### 3.8 `POST /api/mute`

需要登录与 `X-SnapVol-Request: 1`。

```json
{ "muted": true }
```

- `muted` 必须是布尔值。
- 成功返回 `200` 与新的状态对象。
- 失败返回 `400 invalid_request`。

### 3.9 `GET /api/events`（SSE）

需要登录（浏览器使用 `EventSource` 时会自动携带同源 Cookie）。响应头：

```http
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

连接建立后立即发送当前状态，之后每次状态变化（包括其他客户端操作、在电脑上按音量键等外部改动）都会推送。事件格式：

```text
event: state
data: {"volume":42,"muted":false,"device":"扬声器 (Realtek(R) Audio)","backend":"windows","revision":7,"updated_at":"2026-12-25T03:45:12.345Z"}

```

如果连接时音频后端尚不可用，会先收到：

```text
event: unavailable
data: {"message":"未找到可用的音频输出设备。"}

```

之后后端恢复时会在同一连接上收到 `state` 事件。服务端每 15 秒发送一次注释行 `: ping` 作为心跳。客户端应比较 `revision`，忽略小于等于已应用版本的过期事件。

> 反向代理注意：Nginx 需要关闭缓冲（`proxy_buffering off;`）并设置足够长的读超时；Caddy 默认支持流式响应。前端在 SSE 不可用时会自动降级为每 2.5 秒轮询 `/api/state`。

## 4. 调用示例

以下示例默认服务运行在 `http://localhost:8080`。

### 无密码模式

```bash
# 读取状态
curl http://localhost:8080/api/state

# 设置音量为 37
curl -X PUT http://localhost:8080/api/volume \
  -H "Content-Type: application/json" \
  -H "X-SnapVol-Request: 1" \
  -d '{"volume":37}'

# 增加 5
curl -X POST http://localhost:8080/api/volume/step \
  -H "Content-Type: application/json" \
  -H "X-SnapVol-Request: 1" \
  -d '{"delta":5}'

# 静音 / 取消静音
curl -X POST http://localhost:8080/api/mute \
  -H "Content-Type: application/json" \
  -H "X-SnapVol-Request: 1" \
  -d '{"muted":true}'
```

### 密码模式（Cookie 会话）

```bash
# 1. 登录并保存 Cookie
curl -c cookies.txt -X POST http://localhost:8080/api/login \
  -H "Content-Type: application/json" \
  -H "X-SnapVol-Request: 1" \
  -d '{"password":"your-password"}'

# 2. 携带 Cookie 调用受保护接口
curl -b cookies.txt http://localhost:8080/api/state

curl -b cookies.txt -X PUT http://localhost:8080/api/volume \
  -H "Content-Type: application/json" \
  -H "X-SnapVol-Request: 1" \
  -d '{"volume":60}'

# 3. 订阅 SSE（-N 关闭 curl 缓冲）
curl -N -b cookies.txt http://localhost:8080/api/events

# 4. 退出登录（服务端立即吊销会话）
curl -b cookies.txt -c cookies.txt -X POST http://localhost:8080/api/logout \
  -H "X-SnapVol-Request: 1"
```

### Windows PowerShell

```powershell
$headers = @{ "X-SnapVol-Request" = "1" }
$body = @{ volume = 37 } | ConvertTo-Json
Invoke-RestMethod -Method Put -Uri "http://localhost:8080/api/volume" `
  -ContentType "application/json" -Headers $headers -Body $body
```

### Node.js（18+ 内置 fetch）

```js
const base = 'http://localhost:8080';
const headers = {
  'Content-Type': 'application/json',
  'X-SnapVol-Request': '1',
};

const state = await fetch(`${base}/api/state`).then((response) => response.json());
console.log(`当前音量：${state.volume}%`);

const updated = await fetch(`${base}/api/volume/step`, {
  method: 'POST',
  headers,
  body: JSON.stringify({ delta: 5 }),
}).then((response) => response.json());
console.log(`调整后：${updated.volume}%`);
```

## 5. 静态资源

| 路径 | 说明 |
| --- | --- |
| `GET /` | 单页应用 `index.html`（`Cache-Control: no-cache`） |
| `GET /app.css`、`GET /app.js` | 本地样式与脚本，无外部 CDN |
| `GET /manifest.webmanifest` | PWA 清单 |
| `GET /favicon.svg`、`GET /favicon.ico`、`GET /icons/*` | 图标（缓存 1 天） |

所有响应都带有 `Content-Security-Policy`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer` 等安全头。

## 6. 版本与兼容性

v0.1.0 的 API 路径未加版本前缀。后续若出现不兼容变更，会在 1.0 之前通过文档与 `revision` 语义明确说明；新增字段视为向后兼容。
