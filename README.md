# code-mail · 链接取码邮箱

后台批量生成「邮箱地址 ---- 取码链接」，打开链接不用登录就能看该邮箱收到的验证码；每个邮箱可单独设置有效期，可更换链接、延长、删除，过期自动清理。整套跑在 Cloudflare 免费额度上：单 Worker + D1，无构建步骤、无外部依赖，只收信、不发信。

> **English:** code-mail is a self-hosted, receive-only verification-code mailbox on Cloudflare Workers + D1. An admin batch-generates `address----https://mail.example.com/code#token` pairs with per-mailbox expiry; anyone holding the link can read that mailbox's incoming mail and extracted OTP code without logging in. Links can be reset (old link dies instantly, mailbox keeps receiving) or extended, expired mailboxes are cleaned up automatically, and tokens are stored only as SHA-256 hashes.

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
- `/admin` 生成邮箱时随机生成 10 位前缀和 32 字节 token；token 只在生成结果里出现一次，数据库只存它的 SHA-256 哈希。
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
3. 输出一行一个 `邮箱----取码链接`，一键复制或导出 txt。**链接只显示这一次**（数据库只存 token 哈希，无法找回），请及时保存；丢了只能重新生成或在后台删除该邮箱。
4. 把邮箱地址填到需要收验证码的地方，打开对应取码链接即可看验证码（大字 + 复制按钮）和邮件列表，页面每 5 秒自动刷新新邮件。
5. 后台列表可看每个邮箱的状态、剩余时间、收信数：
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

后台和取码页都由 API 驱动，可以直接用程序调用。

**鉴权**（后台接口 `/admin/api/*`，登录接口除外）：二选一——
1. 先 `POST /admin/api/login` 拿会话 cookie（12 小时），后续请求带 cookie；
2. 设置 `API_KEY` secret 后，请求头带 `X-API-Key: <key>` 或 `Authorization: Bearer <key>`，免登录直接调用。

设置 API Key：`npx wrangler secret put API_KEY`，或在 Cloudflare 控制台 Worker 设置 → 变量和密钥里添加密钥变量 `API_KEY`。key 自己生成一段足够长的随机字符串，不要写进代码仓库。

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/code` | GET | 取码：请求头 `X-Code-Token: <token>`，返回邮箱、有效期、邮件列表（含提取的验证码）；链接失效返回 410 |
| `/admin/api/login` | POST | `{password}` 登录，返回会话 cookie |
| `/admin/api/generate` | POST | `{count, ttlHours}` 批量生成，`ttlHours=-1` 为永久，返回 `lines`（一行一个 `邮箱----链接`） |
| `/admin/api/mailboxes` | GET | 邮箱列表（状态、到期时间、收信数） |
| `/admin/api/mailboxes/:id/reset` | POST | 更换链接，返回新行 `line`，旧链接立即失效 |
| `/admin/api/mailboxes/:id/extend` | POST | `{hours}` 延长有效期 |
| `/admin/api/mailboxes/:id` | DELETE | 删除邮箱及其邮件 |
| `/admin/api/mailboxes/batch` | POST | `{action: "reset"\|"delete"\|"extend", ids: [...], hours}` 批量操作，reset 返回 `lines` |

示例（用 API Key 生成 10 个 1 天有效期的邮箱）：

```bash
curl -X POST https://mail.example.com/admin/api/generate \
  -H "X-API-Key: <你的 API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"count":10,"ttlHours":24}'
```

取码示例（token 是取码链接 `#` 后面的部分）：

```bash
curl https://mail.example.com/api/code -H "X-Code-Token: <token>"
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

- **token 只存哈希**：取码链接的 token 是 32 字节随机数，数据库只存 SHA-256 哈希；即使数据库泄露，也无法反推出可用链接。链接只在生成时显示一次。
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

不能。数据库只存 token 哈希，后台也看不到链接原文。重新生成一个新邮箱即可，旧的可以在后台删除。

**生成的邮箱能收多久？**

到你设置的有效期为止；需要更久就在后台点延长（+1 天 / +7 天），链接不变。过期后自动失效并被清理。

**会花钱吗？**

个人用量在 Cloudflare 免费额度内（Workers 请求、D1 存储、Email Routing 收信），不需要绑卡。批量生成上限 500 个/次，取码页 5 秒轮询会产生请求量，发放量很大时留意 Workers 每日请求额度。

## 本地测试

```bash
node test.mjs
```

用 mock D1 跑 50 项自测：登录、批量生成格式、token 只存哈希、收信入库、验证码提取、取码 API、过期 / 假 token 拒绝、延长、删除、批量操作、更换链接（旧失效/新可用/继续收信）、cron 清理。全部通过才建议部署。

## 许可证

[MIT](LICENSE) © Felix
