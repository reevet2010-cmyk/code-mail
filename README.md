# code-mail · 链接取码邮箱

后台批量生成「邮箱地址 ---- 取码链接」，打开链接不用登录就能看该邮箱收到的验证码；每个邮箱可单独设置有效期，可更换链接、延长、删除，过期自动清理。整套跑在 Cloudflare 免费额度上：单 Worker + D1，无构建步骤、无外部依赖，只收信、不发信。

> **English:** code-mail is a self-hosted, receive-only verification-code mailbox on Cloudflare Workers + D1. An admin batch-generates `address----https://mail.example.com/code#token` pairs with per-mailbox expiry; anyone holding the link can read that mailbox's incoming mail and extracted OTP code without logging in. Links can be reset (old link dies instantly, mailbox keeps receiving) or extended, expired mailboxes are cleaned up automatically, and tokens are stored in D1 so the admin list can show and copy the full link again.

> ⚠️ **Fork / 克隆后必须改成你自己的值**：本仓库 `wrangler.toml` 里的 `MAIL_DOMAIN` 和 D1 `database_id` 是原部署者自己的值。部署前务必把 `MAIL_DOMAIN` 改成你的邮箱域名、把 `database_id` 改成你自己 `wrangler d1 create` 输出的值，否则生成的邮箱地址和数据库绑定都会指向别人的配置。管理员密码不要写进任何文件，用 `wrangler secret put ADMIN_PASSWORD` 设置。

## 功能

- **后台批量生成**：`/admin` 密码登录，选数量（1–500）和有效期（1 小时 / 1 天 / 7 天 / 30 天 / 永久 / 自定义小时数），一次生成一批。
- **一对一发放格式**：输出一行一个 `随机邮箱----https://mail.你的域名/code#随机token`，一键复制或导出 txt。
- **免登录取码页**：`/code#token` 只显示对应邮箱的邮件，验证码大字展示 + 一键复制，页面每 5 秒自动刷新；过期 / 已更换的旧链接 / 不存在的链接显示失效提示。
- **每链接独立有效期**：每个邮箱单独计时，到期链接自动失效，邮件随邮箱一起被 cron 清理。
- **后台管理**：列表查看每个邮箱的状态（有效 / 过期，旧数据可能有已撤销）、剩余时间、收信数；可单独更换链接、延长（+1 天 / +7 天）、删除，也可勾选多个邮箱（支持全选）批量更换、批量延长、批量删除。
- **验证码自动提取**：优先提取 code / 验证码 / OTP 等关键词附近的 4–8 位数字，其次独立数字，最后字母数字混合码；提取不到时取码页仍显示邮件全文。
- **只收不发**：未知、过期地址的来信直接拒收（`setReject`），不入库；没有发信功能，不会被拿去发垃圾邮件。
- **零成本运行**：Workers + D1 + Email Routing 全在 Cloudflare 免费额度内，不绑卡、不开 R2。

## 工作原理

```text
                    ┌──────────────────────── Cloudflare ────────────────────────┐
                    │                                                            │
  外部发件人 ──────▶ │  Email Routing（域名 catch-all）                            │
  (Gmail/QQ/…)      │        │                                                   │
                    │        ▼                                                   │
                    │  Worker: code-mail ──email()──▶ 按收件地址查邮箱           │
                    │        │                        ├─ 有效 → 存入 D1          │
                    │        │                        └─ 未知/过期 → 拒收   │
                    │        │                                                   │
                    │        ├── fetch() ──▶ /admin   后台：生成/更换链接/延长/删除 │
                    │        │           └─▶ /code#token 取码页（免登录，只读）  │
                    │        │                                                   │
                    │        └── scheduled() ──▶ 每小时 cron 清理过期邮箱及邮件  │
                    │                                                            │
                    │  D1 数据库 code-mail-db（mailboxes / messages 两张表）     │
                    └────────────────────────────────────────────────────────────┘
```

- 域名在 Cloudflare 开 Email Routing，catch-all（全收）规则指向本 Worker，所有地址的来信都进 Worker。
- Worker 按收件地址查 D1：邮箱存在且未过期才存邮件并提取验证码，否则拒收。
- `/admin` 生成邮箱时随机生成 10 位前缀和 32 字节 token；token 明文与 SHA-256 哈希都存入数据库，后台列表的 token 列只显示 token，点「复制链接」复制「邮箱----完整取码链接」整行方便对比（改版前生成的旧邮箱没有明文 token，点「更换链接」后即可显示）。
- 取码页从 URL 的 `#` 后面读 token，放进请求头调 API；token 不进 URL query、不进服务器日志的路径部分。

## 项目结构

```text
code-mail/
├── src/worker.js   # 全部逻辑：后台、取码页、API、收信、cron 清理
├── schema.sql      # 建表语句（Worker 首次运行自动建表，也可手动执行）
├── wrangler.toml   # Worker 配置（D1 绑定 DB、每小时 cron、MAIL_DOMAIN）
├── test.mjs        # 本地自测（mock D1，node test.mjs）
├── LICENSE         # MIT
└── README.md
```

## 快速开始

### 部署前准备

1. 一个域名，DNS 已托管在 Cloudflare（站点状态 Active）。没有域名的话，免费二级域名（如 DNSHE 的 `.cc.cd` 等支持改 NS 的服务）也可以，见下方常见问题。
2. 本机装好 Node.js（用 `npx wrangler` 即可，无需全局安装）。
3. 注意：一个域名的 catch-all 只能指向一个 Worker。如果该域名已用于别的邮箱系统，请换一个域名跑本系统。

### 部署步骤（wrangler）

```bash
git clone <本仓库地址>
cd code-mail

# 1. 登录 Cloudflare
npx wrangler login

# 2. 创建 D1 数据库，记下输出的 database_id
npx wrangler d1 create code-mail-db

# 3. 改 wrangler.toml（fork 后必须改成你自己的）：
#    MAIL_DOMAIN  → 你的邮箱域名，如 example.com
#    database_id  → 上一步输出的值

# 4. 设置管理员密码（secret，不要写进文件/聊天）
npx wrangler secret put ADMIN_PASSWORD
# 可选：会话签名密钥，不设则由 ADMIN_PASSWORD 派生
npx wrangler secret put SESSION_SECRET

# 5. 部署
npx wrangler deploy
```

部署后在 Cloudflare 控制台做两件事：

6. **绑定自定义域名**：Workers & Pages → `code-mail` → 设置 → 域和路由 → 添加自定义域，例如 `mail.你的域名`（取码链接就用这个域名；也可以先用 workers.dev 子域名验证）。
7. **开收信**：域名站点 → 电子邮件 → Email Routing → 启用（自动添加 MX 记录），把 **Catch-all（全收）** 规则设为「发送到 Worker」→ 选 `code-mail`，保存。

数据库表会在 Worker 首次运行时自动创建（`CREATE TABLE IF NOT EXISTS`），无需手动建表；想手动初始化也可以执行 `schema.sql`。

## 使用方法

1. 打开 `https://mail.你的域名/admin`，用管理员密码登录。
2. 选数量（1–500）和有效期（1 小时 / 1 天 / 7 天 / 30 天 / 永久 / 自定义小时数），点「批量生成」。
3. 输出一行一个 `邮箱----取码链接`，一键复制或导出 txt。token 已存入数据库，之后在后台邮箱列表里也能看 token，点「复制链接」复制完整整行。
4. 把邮箱地址填到需要收验证码的地方，打开对应取码链接即可看验证码（大字 + 复制按钮）和邮件列表，页面每 5 秒自动刷新新邮件。
5. 后台列表可看每个邮箱的 token（token 列只显示 token，点「复制链接」复制 `邮箱----完整取码链接` 整行）、状态、剩余时间、收信数：
   - **更换链接**：只换 token，旧链接立即失效、新链接填入上方输出框；邮箱地址不变，已收邮件保留，新邮件继续入库。链接发错人/泄露时用这个，不影响邮箱继续使用。
   - **延长**：在当前到期时间上 +1 天 / +7 天，链接不变。
   - **删除**：立即删除邮箱及其全部邮件，不可恢复。
   - **批量操作**：勾选列表左侧复选框（表头可全选），用列表上方的批量更换 / 批量 +1天 / 批量 +7天 / 批量删除一次处理多个邮箱；批量更换和删除会先弹确认框，批量更换的新链接会填入上方输出框。
6. 过期后链接自动失效，来信拒收，每小时 cron 删除过期邮箱及邮件。

## 变量清单

| 变量 | 类型 | 说明 |
|---|---|---|
| `MAIL_DOMAIN` | `wrangler.toml` 的 `[vars]` | 邮箱域名，生成的地址是 `xxxxxxxxxx@MAIL_DOMAIN`。**fork 后必须改成你自己的** |
| D1 `database_id` | `wrangler.toml` 的 `[[d1_databases]]` | `wrangler d1 create code-mail-db` 输出的值，绑定变量名固定 `DB`。**fork 后必须改成你自己的** |
| `ADMIN_PASSWORD` | secret | 后台 `/admin` 登录密码。只能用 `wrangler secret put` 或控制台密钥变量设置，不进文件、不进聊天 |
| `SESSION_SECRET` | secret（可选） | 后台会话 cookie 的 HMAC 签名密钥；不设则由 `ADMIN_PASSWORD` 派生 |
| `API_KEY` | secret（可选） | 程序调用后台 API 的密钥；设置后请求头带 `X-API-Key` 或 `Authorization: Bearer` 即可免登录调用，不设则只能用后台密码登录 cookie |

## API

后台和取码页都由 API 驱动，可以直接用程序调用。下面示例里的 `mail.example.com` 换成你部署的域名（如 `mail.你的域名`）。

### 通用说明

- 所有接口的响应都是 JSON（`Content-Type: application/json; charset=utf-8`），成功时含 `"ok": true`；失败时格式为 `{"error": "错误说明"}`，状态码见各接口和文末汇总表。
- 带请求体的接口请发 `Content-Type: application/json`，请求体为 JSON 对象；请求体不是合法 JSON 时按空对象处理，必填参数会因此校验失败返回 400。
- 时间字段（`expires_at`、`created_at`、`received_at`）都是毫秒级 Unix 时间戳。永久邮箱的 `expires_at` 固定为 `253402300799000`（9999-12-31），判断永久可看它是否远大于当前时间。
- `lines` / `line` 格式为一行一个 `邮箱地址----取码链接`，例如 `abc1234567@example.com----https://mail.example.com/code#<token>`。取码链接的域名取请求本身的域名（origin），用哪个域名调生成接口，链接就是哪个域名。
- token 明文与 SHA-256 哈希都存入数据库，后台列表接口会返回 `token`、拼好的 `url` 和整行 `line`，方便对比和找回；改版前生成的旧邮箱 token 为 `null`，更换链接后才有。token 等同于该邮箱的只读凭证，请妥善保管后台密码和 API Key，不要写进公开代码或日志。
- 取码没有推送，靠轮询：建议每 5 秒调一次 `GET /api/code`（取码页就是这个间隔），拿到验证码后停止；长时间无邮件时可放慢到 10–30 秒，避免无谓请求。

### 鉴权

后台接口（`/admin/api/*`，登录接口除外）需要鉴权，二选一：

1. **会话 cookie**：先 `POST /admin/api/login` 用管理员密码登录，响应 `Set-Cookie` 给出 `cm_session`（HttpOnly、Secure、SameSite=Lax），有效期 12 小时，后续请求带上该 cookie。登出调 `POST /admin/api/logout`，服务端会下发清除 cookie 的响应头（会话本身是无状态签名，旧 cookie 在过期前技术上仍可用，介意的话改 `SESSION_SECRET`/`ADMIN_PASSWORD` 可使全部会话失效）。
2. **API Key**：设置 `API_KEY` secret 后，请求头带 `X-API-Key: <key>` 或 `Authorization: Bearer <key>` 即可免登录调用。两个头都带时以 `X-API-Key` 为准。校验是常数时间比较（先 SHA-256 再逐字节比）。

设置 API Key：`npx wrangler secret put API_KEY`，或在 Cloudflare 控制台 Worker 设置 → 变量和密钥里添加密钥变量 `API_KEY`。key 自己生成一段足够长的随机字符串，不要写进代码仓库。**未设置 `API_KEY` 时**，带任何 key 都会被忽略，只能用 cookie 鉴权；key 错误时也会回落到 cookie 校验，两者都没有则返回 401 `{"error":"未登录"}`。

取码接口 `GET /api/code` 不用后台鉴权，凭请求头里的取码 token 访问（见下）。

### 接口一览

| 接口 | 方法 | 鉴权 | 说明 |
|---|---|---|---|
| `/api/code` | GET | 取码 token | 查某邮箱的邮件和验证码 |
| `/admin/api/login` | POST | 无 | 管理员密码登录，拿会话 cookie |
| `/admin/api/logout` | POST | 后台 | 登出，清除 cookie |
| `/admin/api/generate` | POST | 后台 | 批量生成邮箱+取码链接 |
| `/admin/api/mailboxes` | GET | 后台 | 邮箱列表 |
| `/admin/api/mailboxes/:id/reset` | POST | 后台 | 更换链接（旧链接失效） |
| `/admin/api/mailboxes/:id/extend` | POST | 后台 | 延长有效期 |
| `/admin/api/mailboxes/:id` | DELETE | 后台 | 删除邮箱及其邮件 |
| `/admin/api/mailboxes/batch` | POST | 后台 | 批量更换/删除/延长 |

### GET /api/code — 取码

凭取码 token 读取对应邮箱的邮件（最新 50 封，按接收时间倒序）和自动提取的验证码。

请求头：

| 头 | 必填 | 说明 |
|---|---|---|
| `X-Code-Token` | 是 | 取码链接 `#` 后面的 token 原文 |

成功响应（200）：

```json
{
  "ok": true,
  "address": "abc1234567@example.com",
  "expires_at": 1798761600000,
  "messages": [
    {
      "id": 12,
      "sender": "Meta <notification@email.meta.com>",
      "subject": "你的验证码",
      "body": "你的验证码是 123456，10 分钟内有效。",
      "code": "123456",
      "received_at": 1798675200000
    }
  ]
}
```

- `messages[].code` 是自动提取的验证码，提取不到时为 `null`，此时看 `body` 全文；`body` 是纯文本（HTML 邮件已转文本，附件不保存），最长 20000 字符。
- 还没收到邮件时 `messages` 为空数组，继续轮询即可。

错误：未带 token 返回 410 `{"error":"链接已失效"}`；token 不存在、邮箱已过期或已被撤销（旧数据）返回 410 `{"error":"链接已失效（过期、已撤销或不存在）"}`。更换链接后旧 token 同样返回 410。

```bash
curl https://mail.example.com/api/code -H "X-Code-Token: <token>"
```

### POST /admin/api/login — 登录

请求体：

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `password` | string | 是 | 管理员密码（`ADMIN_PASSWORD`） |

成功响应（200）：`{"ok": true}`，并带 `Set-Cookie: cm_session=...`（12 小时）。用 curl 时加 `-c cookies.txt` 保存、后续请求加 `-b cookies.txt`。

错误：密码错误返回 401 `{"error":"密码错误"}`；同一 IP 10 分钟内失败满 10 次后返回 429 `{"error":"登录失败次数过多，请稍后再试"}`（内存计数，实例间不共享）；服务端未设置 `ADMIN_PASSWORD` 返回 500。

```bash
curl -X POST https://mail.example.com/admin/api/login \
  -H "Content-Type: application/json" \
  -d '{"password":"<管理员密码>"}' -c cookies.txt
```

### POST /admin/api/logout — 登出

无请求体。成功响应（200）：`{"ok": true}`，并下发清除 `cm_session` 的 `Set-Cookie`。未鉴权调用返回 401。

```bash
curl -X POST https://mail.example.com/admin/api/logout -b cookies.txt
```

### POST /admin/api/generate — 批量生成

一次生成一批邮箱地址和一对一取码链接，同一批共用同一个到期时间。

请求体：

| 参数 | 类型 | 必填 | 范围/说明 |
|---|---|---|---|
| `count` | number | 是 | 1–500，小数会被向下取整 |
| `ttlHours` | number | 是 | 有效期小时数：大于 0 且不超过 8760（365 天），可为小数；`-1` 表示永久有效。常用值：`1`=1 小时、`24`=1 天、`168`=7 天、`720`=30 天 |

成功响应（200）：

```json
{
  "ok": true,
  "lines": [
    "abc1234567@example.com----https://mail.example.com/code#<token>",
    "xyz9876543@example.com----https://mail.example.com/code#<token>"
  ],
  "expires_at": 1798761600000
}
```

邮箱前缀为 10 位小写字母+数字随机串；`lines` 长度等于 `count`，token 只在这次响应里出现，请立即保存。

错误：`count` 不在 1–500 返回 400 `{"error":"数量必须是 1-500"}`；`ttlHours` 不合法返回 400 `{"error":"有效期不合法"}`；未鉴权 401；服务端未设置 `MAIL_DOMAIN` 返回 500；极小概率随机前缀/token 反复冲突生成失败返回 500，响应里带已生成的 `lines`，可重试补齐。

```bash
# 用 API Key 生成 10 个 1 天有效期的邮箱
curl -X POST https://mail.example.com/admin/api/generate \
  -H "X-API-Key: <你的 API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"count":10,"ttlHours":24}'

# 生成 5 个永久邮箱
curl -X POST https://mail.example.com/admin/api/generate \
  -H "X-API-Key: <你的 API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"count":5,"ttlHours":-1}'
```

### GET /admin/api/mailboxes — 邮箱列表

无参数，返回全部邮箱（按创建时间倒序），含已过期/已撤销的（过期邮箱每小时被 cron 清理，清理前仍会出现在列表里）。

成功响应（200）：

```json
{
  "ok": true,
  "mailboxes": [
    {
      "id": 3,
      "address": "abc1234567@example.com",
      "token": "<token>",
      "url": "https://mail.example.com/code#<token>",
      "line": "abc1234567@example.com----https://mail.example.com/code#<token>",
      "expires_at": 253402300799000,
      "revoked": 0,
      "created_at": 1798675200000,
      "message_count": 2
    }
  ]
}
```

字段说明：`id` 是后续更换/延长/删除/批量操作用的邮箱 ID；`token` 是存入数据库的取码 token，`url` 是拼好的完整取码链接，`line` 是 `邮箱----链接` 整行，方便对比和复制；改版前生成的旧邮箱这三项为 `null`，更换链接后才有。`revoked` 为 1 表示旧版撤销状态（新版前端已改用更换链接）；`message_count` 是该邮箱已入库邮件数。

错误：未鉴权 401。

```bash
curl https://mail.example.com/admin/api/mailboxes -H "X-API-Key: <你的 API_KEY>"
```

### POST /admin/api/mailboxes/:id/reset — 更换链接

邮箱地址不变、已收邮件保留、新邮件继续入库，只换 token：旧链接立即失效，响应给出新行。已撤销的旧邮箱更换后恢复可用；已过期的邮箱更换后链接仍因过期不可用，需要先延长有效期。

路径参数：`id` 为邮箱 ID（正整数，来自列表接口）。无请求体。

成功响应（200）：

```json
{"ok": true, "line": "abc1234567@example.com----https://mail.example.com/code#<新token>"}
```

错误：邮箱不存在返回 404 `{"error":"邮箱不存在"}`；未鉴权 401。

```bash
curl -X POST https://mail.example.com/admin/api/mailboxes/3/reset \
  -H "X-API-Key: <你的 API_KEY>"
```

### POST /admin/api/mailboxes/:id/extend — 延长有效期

在原到期时间上加 `hours` 小时；已过期的从当前时间起算（相当于复活并续期）。永久邮箱延长后到期时间仍远超当前时间，实际仍是永久。

请求体：

| 参数 | 类型 | 必填 | 范围/说明 |
|---|---|---|---|
| `hours` | number | 是 | 大于 0，可为小数；单个延长接口不设上限，批量延长的上限是 8760 |

成功响应（200）：`{"ok": true, "expires_at": 1798848000000}`（新的到期时间戳）。

错误：`hours` 不合法返回 400 `{"error":"延长时长不合法"}`；邮箱不存在返回 404；未鉴权 401。

```bash
curl -X POST https://mail.example.com/admin/api/mailboxes/3/extend \
  -H "X-API-Key: <你的 API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"hours":168}'
```

### DELETE /admin/api/mailboxes/:id — 删除邮箱

立即删除该邮箱及其全部邮件，不可恢复，取码链接随之失效。无请求体。

成功响应（200）：`{"ok": true}`。邮箱本来就不存在时也返回成功（幂等）。未鉴权返回 401。

```bash
curl -X DELETE https://mail.example.com/admin/api/mailboxes/3 \
  -H "X-API-Key: <你的 API_KEY>"
```

### POST /admin/api/mailboxes/batch — 批量操作

对一批邮箱做同一种操作：更换链接、删除或延长。

请求体：

| 参数 | 类型 | 必填 | 范围/说明 |
|---|---|---|---|
| `action` | string | 是 | `"reset"` 更换链接 / `"delete"` 删除 / `"extend"` 延长 |
| `ids` | number[] | 是 | 1–500 个正整数（邮箱 ID），重复 ID 会自动去重 |
| `hours` | number | 仅 extend 必填 | 大于 0 且不超过 8760，可为小数 |

成功响应（200）按 action 不同：

- `reset`：`{"ok": true, "affected": 2, "lines": ["地址----新链接", "..."]}`，`lines` 与成功更换的邮箱一一对应（不存在的 ID 跳过，不计入 `affected`）。
- `delete`：`{"ok": true, "affected": 2}`，`affected` 是实际删除的邮箱数（连同其邮件一起删）。
- `extend`：`{"ok": true, "affected": 2}`，`affected` 是实际延长的邮箱数；已过期从当前时间起算，永久邮箱保持不变（仍计入 affected）。

错误：`action` 不合法返回 400 `{"error":"批量操作不合法"}`；`ids` 不是 1–500 个正整数返回 400 `{"error":"ids 必须是 1-500 个正整数"}`；extend 时 `hours` 不合法返回 400 `{"error":"延长时长不合法"}`；未鉴权 401。ID 不存在不报错，只是 `affected` 相应减少。

```bash
# 批量更换链接
curl -X POST https://mail.example.com/admin/api/mailboxes/batch \
  -H "X-API-Key: <你的 API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"action":"reset","ids":[3,4,5]}'

# 批量延长 7 天
curl -X POST https://mail.example.com/admin/api/mailboxes/batch \
  -H "X-API-Key: <你的 API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"action":"extend","ids":[3,4,5],"hours":168}'

# 批量删除
curl -X POST https://mail.example.com/admin/api/mailboxes/batch \
  -H "X-API-Key: <你的 API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"action":"delete","ids":[3,4,5]}'
```

### 状态码汇总

| 状态码 | 何时出现 |
|---|---|
| 200 | 成功，响应含 `"ok": true` |
| 400 | 参数不合法：`count`/`ttlHours`/`ids`/`hours`/`action` 超出范围或类型不对 |
| 401 | 后台接口未鉴权（无 cookie、cookie 过期、API Key 错误或未设置），或登录密码错误 |
| 404 | 邮箱 ID 不存在（更换/延长），或路径/方法不存在 |
| 410 | 取码 token 缺失、不存在、邮箱已过期/已撤销（链接失效） |
| 429 | 登录失败过于频繁（同 IP 10 分钟内失败 10 次） |
| 500 | 服务端配置缺失（未设置 `ADMIN_PASSWORD`/`MAIL_DOMAIN`）或生成冲突重试耗尽 |

### 给 AI 的使用说明

想让 AI 助手（Muse、Cursor、Muse 等）直接操作你的 code-mail，把下面这段复制给它，替换域名和 API Key 即可：

```text
你可以用 API 操作我的链接取码邮箱系统 code-mail，信息如下：

- Base URL：https://mail.example.com（换成我的实际域名）
- 鉴权：所有后台接口请求头带 X-API-Key: <我的 API_KEY>（不要把这个 key 写进任何公开代码、仓库或日志，也不要转发给第三方）

常用操作：
1. 生成邮箱：POST /admin/api/generate，JSON 体 {"count":10,"ttlHours":24}
   count 1-500；ttlHours 是有效期小时数（1=1小时，24=1天，168=7天，720=30天），-1 表示永久。
   响应 lines 数组一行一个「邮箱地址----取码链接」，把邮箱和链接成对保存；token 已存库，之后也能从列表接口找回。
2. 取验证码：从取码链接的 # 后面取出 token，每 5 秒轮询
   GET /api/code，请求头 X-Code-Token: <token>
   响应 messages 数组按时间倒序，最新一封的 code 字段就是验证码（为 null 时看 body 全文）；
   messages 为空说明还没收到，继续轮询，拿到后停止。
3. 邮箱列表：GET /admin/api/mailboxes，返回 id、address、token、url（拼好的取码链接）、
   line（邮箱----链接整行）、expires_at（毫秒时间戳，253402300799000 表示永久）、message_count；
   旧邮箱 token/url/line 可能为 null，更换链接后才有。
4. 更换链接：POST /admin/api/mailboxes/{id}/reset，旧链接立即失效，响应 line 是新行；
   邮箱地址不变、邮件保留。
5. 延长有效期：POST /admin/api/mailboxes/{id}/extend，JSON 体 {"hours":168}。
6. 删除邮箱：DELETE /admin/api/mailboxes/{id}，连同邮件一起删，不可恢复，删前先跟我确认。
7. 批量操作：POST /admin/api/mailboxes/batch，
   JSON 体 {"action":"reset"|"delete"|"extend","ids":[1,2,3],"hours":168}
   ids 1-500 个；reset 返回 lines，delete/extend 返回 affected 数量。

错误处理：
- 401：API Key 不对或没带，检查请求头，不要反复重试猜 key。
- 400：参数超出范围（count/ttlHours/ids/hours），按上面范围修正后重试。
- 410：取码链接失效（过期或已被更换），不要继续轮询；需要的话用 reset 换新链接，
  或重新生成邮箱。
- 404：邮箱 id 不存在，先调列表接口确认 id。

安全边界：API Key 和取码 token 都是凭证，只用于调用上面接口，不外泄、不写进公开代码；
删除和批量删除前先向我确认数量和范围。
```

## AI 安装方法

如果你有 AI 编程助手（Muse、Cursor、Muse 等能操作终端或浏览器的 AI），可以把下面这段提示词复制给它，替换尖括号里的仓库地址和你的域名，AI 会按步骤完成部署；只有填管理员密码一步需要你亲自操作。

```text
请帮我把这个开源项目部署到我自己的 Cloudflare 账号上：
- 仓库地址：<仓库地址>
- 我的域名：<你的域名，例如 example.com>（DNS 应该已经托管在 Cloudflare）
- 取码页子域名用：mail.<你的域名>

请严格按以下步骤做，每步做完向我汇报结果再继续：
1. 先检查 <你的域名> 的 NS 是否已指向 Cloudflare、站点是否 Active；如果没有，停下来告诉我需要先做什么，不要替我注册域名或改注册商设置。
2. 克隆仓库，阅读 README 和 wrangler.toml，确认部署方式。
3. 创建 D1 数据库 code-mail-db，拿到 database_id。
4. 修改 wrangler.toml：MAIL_DOMAIN 改成 <你的域名>，database_id 改成上一步的值。注意仓库里原有的 MAIL_DOMAIN 和 database_id 是原作者的，必须替换，不能沿用。
5. 部署 Worker（wrangler deploy 或控制台从 Git 导入均可），Worker 名 code-mail。
6. 给 Worker 绑定自定义域名 mail.<你的域名>。
7. 在 <你的域名> 站点启用 Email Routing，把 catch-all 规则设为发送到 Worker code-mail。
8. 停下来让我亲自填写 ADMIN_PASSWORD secret（我会在终端或控制台里自己输入）。不要向我索要密码、不要替我编密码、不要把密码写进任何文件或聊天记录。SESSION_SECRET 可选，不设也可以。
9. 我填完密码后，做验收测试：打开 https://mail.<你的域名>/admin 确认能登录，后台生成 1 个有效期 1 天的邮箱；然后让我从外部邮箱发一封含 6 位数字的测试信到该地址，确认打开取码链接能看到验证码，才算部署完成。只看 DNS/MX 记录正确不算完成。

安全边界：
- 不索要、不记录我的密码、token、API 密钥；需要密钥时停下来让我亲自填。
- 全程使用 Cloudflare 免费套餐：不绑卡、不开 R2、不升级付费计划。
- 只操作 <你的域名> 和本项目新建的 Worker/D1，不要改动我账号里其他域名、Worker 或数据库的配置。
- 如果某一步失败，把错误原文发给我并停下，不要反复重试或绕过。
```

## 验收测试（部署后必做）

1. 打开 `https://mail.你的域名/admin`，用管理员密码登录，后台生成 1 个邮箱（有效期 1 天），保存输出的那一行。
2. 从外部邮箱（Gmail / QQ 等）发一封含 6 位数字的测试信到该地址，例如正文写「你的验证码是 123456」。
3. 打开取码链接，应能看到验证码大字和邮件正文。**看到才算收信通**；只看 DNS / MX 记录正确、页面能打开，都不算通。
4. 再发一封到一个没生成过的随机地址，应被拒收（收到退信），这是预期行为。
5. 在后台点「更换链接」，再打开旧取码链接应显示失效；打开输出框里的新链接应能正常看码，且新邮件仍能收到。

## 安全说明

- **token 明文存库**：为方便后台列表显示 token、复制时拼出完整链接整行对比，取码 token 明文与 SHA-256 哈希都存入 D1。代价是数据库或后台/API Key 泄露时，攻击者能直接拿到全部可用取码链接；请务必保管好管理员密码、API Key 和 Cloudflare 账号。
- **token 不进 query**：取码页从 URL fragment（`#` 后）读 token 并放进 `X-Code-Token` 请求头，fragment 不会发给服务器、不进访问日志路径。
- **只收不发**：系统没有任何发信功能，不能被用来冒充你的域名发垃圾邮件。
- **未知地址拒收**：没生成过、已过期的地址来信直接 `setReject`，不入库、不占存储。
- **管理员密码是 secret**：通过 `wrangler secret put ADMIN_PASSWORD` 或控制台加密变量设置，不写进代码、配置文件或聊天；后台会话是 HMAC 签名 cookie（12 小时），所有后台 API 都校验会话。
- **防 XSS**：取码页邮件正文用纯文本渲染（`textContent`），HTML 邮件先转纯文本，附件不保存。
- **响应头**：页面和 API 带 `no-store` / `noindex`，避免缓存和搜索引擎收录。
- 拿到取码链接的人就能看该邮箱的全部邮件——链接即凭证，发放后请当密码一样保管；泄露了就去后台更换链接，旧链接立即失效、邮箱继续可用。

## 局限

- 验证码提取是正则简版：优先找 code / 验证码 / OTP 等词附近的 4–8 位数字，其次独立数字，最后字母数字混合码；复杂格式可能提取不到，但取码页始终显示邮件全文，可手动看。
- MIME 解析是简版：支持 text/plain、text/html 转文本、base64 / quoted-printable、encoded-word 主题与发件人；附件不保存，冷门编码可能显示乱码。
- 登录限速是 Worker 内存计数（10 分钟内失败 10 次锁定该 IP），实例间不共享、重启清零，只能挡单实例暴力尝试；介意的话再加 Cloudflare WAF / Turnstile，并用强密码。
- 每小时 cron 清理过期邮箱及邮件。
- 没有发信、没有 IMAP、没有多用户权限：后台只有一个管理员密码，取码链接是只读的。
- 数据存在 Cloudflare D1，依赖 Cloudflare Email Routing；迁出 Cloudflare 需要重写收信部分。

## 常见问题

**收不到信，怎么排查？**

按顺序查：① 域名站点是否 Active、NS 是否指向 Cloudflare；② Email Routing 是否已启用、MX 记录是否生效（可用任意 DNS 查询工具查域名的 MX，应是 `route1/2/3.mx.cloudflare.net`）；③ catch-all 规则是否指向 `code-mail` Worker 且已启用；④ 你发的地址是不是后台刚生成的、还没过期的地址（发给没生成的地址会被拒收，属正常）；⑤ 域名刚接上 Cloudflare 时 MX 可能需要几分钟到几小时传播，发信方还可能缓存旧状态，稍等再发；⑥ 看发信邮箱有没有退信，退信原因最能说明问题；⑦ 到 Cloudflare 控制台 Email Routing 的活动日志和 Worker 日志看这封信的去向。

**catch-all 冲突怎么办？**

一个域名的 catch-all 只能指向一个 Worker。如果域名已经在跑别的邮箱系统（如 cloud-mail、cloudflare_temp_email），不要把 catch-all 改过来，否则原系统收不到信。给本系统单独准备一个域名（或子域名体系下的新域名）是最稳妥的做法。

**没有域名，能用免费域名吗？**

可以。选支持改 NS 托管到 Cloudflare 的免费二级域名服务（如 DNSHE），注册后把 NS 改成 Cloudflare 给的两个，等站点 Active 再部署。注意：免费域名所有权归平台、可能被回收，通常需要每年免费续期；邮箱地址会比较长（如 `xxxxxxxxxx@你的名字.cc.cd`），适合临时取码，不适合当长期正式邮箱。

**链接丢了能找回吗？**

新生成或更换过链接的邮箱可以：后台列表 token 列会显示 token，点「复制链接」复制完整整行，列表接口也返回 `token`/`url`/`line`。改版前生成的旧邮箱没存明文 token、无法反推，点「更换链接」后新 token 就会显示在列表里（旧链接随之失效）。

**生成的邮箱能收多久？**

到你设置的有效期为止；需要更久就在后台点延长（+1 天 / +7 天），链接不变。过期后自动失效并被清理。

**会花钱吗？**

个人用量在 Cloudflare 免费额度内（Workers 请求、D1 存储、Email Routing 收信），不需要绑卡。批量生成上限 500 个/次，取码页 5 秒轮询会产生请求量，发放量很大时留意 Workers 每日请求额度。

## 本地测试

```bash
node test.mjs
```

用 mock D1 跑 59 项自测：登录、批量生成格式、token 明文存库与列表拼链接、旧邮箱无 token、收信入库、验证码提取、取码 API、过期 / 假 token 拒绝、延长、删除、批量操作、更换链接（旧失效/新可用/继续收信）、页面内嵌脚本语法、数据库异常时登录与接口报错、cron 清理。全部通过才建议部署。

## 许可证

[MIT](LICENSE) © Felix
