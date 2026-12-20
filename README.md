# code-mail · 链接取码邮箱

单 Worker + D1，无构建步骤、无外部依赖。后台批量生成
`随机邮箱----https://你的域名/code#token`，打开链接不用登录即可看该邮箱收到的验证码，
每个邮箱可单独设有效期、撤销、延长、删除；过期自动清理，只收信不发信。

## 结构

- `src/worker.js` — 全部逻辑（后台、取码页、API、收信、cron 清理）
- `schema.sql` — 建表语句（Worker 首次运行自动建表，手动部署时也可先执行）
- `wrangler.toml` — Worker 配置（D1 绑定 `DB`、每小时 cron）
- `test.mjs` — 本地自测（mock D1，`node test.mjs`）

## 部署前准备

1. 一个域名，DNS 已托管在 Cloudflare（站点状态 Active）。
   注意：一个域名的 catch-all 只能指向一个 Worker，
   如果该域名已用于别的邮箱系统，请换一个域名跑本系统。
2. 本机装好 Node.js（用 `npx wrangler` 即可，无需全局安装）。

## 部署步骤（wrangler）

```bash
cd code-mail

# 1. 登录 Cloudflare
npx wrangler login

# 2. 创建 D1 数据库，把输出的 database_id 填进 wrangler.toml
npx wrangler d1 create code-mail-db

# 3. 改 wrangler.toml：MAIL_DOMAIN 改成你的邮箱域名，
#    database_id 改成上一步的值

# 4. 设置管理员密码（密钥，不要写进文件/聊天）
npx wrangler secret put ADMIN_PASSWORD
# 可选：会话签名密钥，不设则由 ADMIN_PASSWORD 派生
npx wrangler secret put SESSION_SECRET

# 5. 部署
npx wrangler deploy
```

部署后在 Cloudflare 控制台做两件事：

6. **绑定自定义域名**：Workers & Pages → `code-mail` → 设置 → 域和路由 →
   添加自定义域，例如 `mail.你的域名`（取码链接就用这个域名；不用 workers.dev 也行）。
7. **开收信**：域名站点 → 电子邮件 → Email Routing → 启用（自动添加 MX 记录），
   把 **Catch-all（全收）** 规则设为「发送到 Worker」→ 选 `code-mail`，保存。

## 需要填的变量清单

| 变量 | 类型 | 说明 |
|---|---|---|
| `MAIL_DOMAIN` | wrangler.toml `[vars]` | 邮箱域名，生成的地址是 `xxxxxxxxxx@MAIL_DOMAIN` |
| `ADMIN_PASSWORD` | secret | 后台 `/admin` 登录密码，自己填，不进文件 |
| `SESSION_SECRET` | secret（可选） | 会话 cookie 签名密钥，不设则由 `ADMIN_PASSWORD` 派生 |
| D1 `database_id` | wrangler.toml | `wrangler d1 create` 输出的值，绑定变量名固定 `DB` |

## 使用

1. 打开 `https://mail.你的域名/admin`，用管理员密码登录。
2. 选数量（1-500）和有效期（1 小时 / 1 天 / 7 天 / 30 天 / 自定义小时数），点「批量生成」。
3. 输出一行一个 `邮箱----取码链接`，一键复制或导出 txt。
   **链接只显示这一次**（数据库只存 token 的 SHA-256 哈希），请及时保存。
4. 把邮箱填到需要验证码的地方，打开对应链接即可看验证码（大字 + 复制按钮），
   页面每 5 秒自动刷新；过期/撤销后链接失效。
5. 后台列表可看每个邮箱状态、剩余时间、收信数，可撤销、延长（+1 天/+7 天）、删除。

## 验收测试（部署后必做）

1. 后台生成 1 个邮箱（有效期 1 天）。
2. 从外部邮箱（Gmail/QQ 等）发一封含 6 位数字的测试信到该地址。
3. 打开取码链接，应能看到验证码和邮件正文。看到才算收信通；
   只看 DNS/MX 记录正确不算通。
4. 再发一封到一个没生成的随机地址，应被拒收（退信），这是预期行为。

## 说明与局限

- 未知/过期/已撤销地址的来信会被 `setReject` 拒收，不会入库。
- 验证码提取是正则简版：优先找 code/验证码/OTP 等词附近的 4-8 位数字，
  其次独立数字，最后字母数字混合码；提取不到时取码页仍显示邮件全文。
- MIME 解析是简版：text/plain、text/html 转文本、base64/quoted-printable、
  encoded-word 主题/发件人；附件不保存。
- 登录限速是 Worker 内存计数（10 分钟内失败 10 次锁定该 IP），
  实例间不共享、重启清零，只能挡单实例暴力尝试；介意的话再加 Cloudflare WAF/Turnstile。
- 每小时 cron 清理过期邮箱及其邮件；已撤销但未过期的邮箱保留到过期为止。
- 全部跑在 Cloudflare 免费额度内（Workers + D1 + Email Routing），不绑卡、不开 R2。
