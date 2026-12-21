// 本地自测：mock D1（内存实现 prepare/bind/run/all/first 最小子集）+ mock env
// 运行：node test.mjs
import worker from "./src/worker.js";

class MockStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql.replace(/\s+/g, " ").trim();
    this.args = [];
  }
  bind(...args) {
    this.args = args;
    return this;
  }
  async run() {
    return this.db.execute(this.sql, this.args);
  }
  async all() {
    return { results: this.db.query(this.sql, this.args) };
  }
  async first() {
    const rows = this.db.query(this.sql, this.args);
    return rows[0] ?? null;
  }
}

class MockD1 {
  constructor() {
    this.mailboxes = [];
    this.messages = [];
    this.nextMailboxId = 1;
    this.nextMessageId = 1;
  }
  prepare(sql) {
    return new MockStatement(this, sql);
  }
  execute(sql, a) {
    if (/^CREATE (TABLE|INDEX)/i.test(sql)) return { meta: {} };
    if (/^ALTER TABLE mailboxes ADD COLUMN token/i.test(sql)) return { meta: {} };
    if (sql.startsWith("INSERT INTO mailboxes")) {
      const [address, token, token_hash, expires_at, created_at] = a;
      if (this.mailboxes.some((b) => b.address === address || b.token_hash === token_hash)) {
        throw new Error("UNIQUE constraint failed");
      }
      const row = { id: this.nextMailboxId++, address, token, token_hash, expires_at, revoked: 0, created_at };
      this.mailboxes.push(row);
      return { meta: { last_row_id: row.id } };
    }
    if (sql.startsWith("INSERT INTO messages")) {
      const [mailbox_id, sender, subject, body, code, received_at] = a;
      const row = { id: this.nextMessageId++, mailbox_id, sender, subject, body, code, received_at };
      this.messages.push(row);
      return { meta: { last_row_id: row.id } };
    }
    if (sql.startsWith("UPDATE mailboxes SET revoked = 1 WHERE id IN")) {
      let changes = 0;
      for (const b of this.mailboxes) {
        if (a.includes(b.id) && !b.revoked) { b.revoked = 1; changes++; }
      }
      return { meta: { changes } };
    }
    if (sql.startsWith("UPDATE mailboxes SET expires_at = CASE")) {
      const [permanentAt, now, delta, fromNow, ...ids] = a;
      let changes = 0;
      for (const b of this.mailboxes) {
        if (!ids.includes(b.id)) continue;
        if (b.expires_at >= permanentAt) { /* 永久保持不变 */ }
        else if (b.expires_at > now) b.expires_at += delta;
        else b.expires_at = fromNow;
        changes++;
      }
      return { meta: { changes } };
    }
    if (sql.startsWith("DELETE FROM messages WHERE mailbox_id IN (") && !sql.includes("SELECT")) {
      const before = this.messages.length;
      this.messages = this.messages.filter((m) => !a.includes(m.mailbox_id));
      return { meta: { changes: before - this.messages.length } };
    }
    if (sql.startsWith("DELETE FROM mailboxes WHERE id IN")) {
      const before = this.mailboxes.length;
      this.mailboxes = this.mailboxes.filter((b) => !a.includes(b.id));
      return { meta: { changes: before - this.mailboxes.length } };
    }
    if (sql.startsWith("UPDATE mailboxes SET token =")) {
      const row = this.mailboxes.find((b) => b.id === a[2]);
      if (!row) return { meta: { changes: 0 } };
      if (this.mailboxes.some((b) => b.id !== row.id && b.token_hash === a[1])) {
        throw new Error("UNIQUE constraint failed");
      }
      row.token = a[0];
      row.token_hash = a[1];
      row.revoked = 0;
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE mailboxes SET revoked = 1")) {
      const row = this.mailboxes.find((b) => b.id === a[0]);
      if (row) row.revoked = 1;
      return { meta: {} };
    }
    if (sql.startsWith("UPDATE mailboxes SET expires_at")) {
      const row = this.mailboxes.find((b) => b.id === a[1]);
      if (row) row.expires_at = a[0];
      return { meta: {} };
    }
    if (sql.startsWith("DELETE FROM messages WHERE mailbox_id IN")) {
      const expiredIds = new Set(this.mailboxes.filter((b) => b.expires_at < a[0]).map((b) => b.id));
      this.messages = this.messages.filter((m) => !expiredIds.has(m.mailbox_id));
      return { meta: {} };
    }
    if (sql.startsWith("DELETE FROM messages WHERE mailbox_id =")) {
      this.messages = this.messages.filter((m) => m.mailbox_id !== a[0]);
      return { meta: {} };
    }
    if (sql.startsWith("DELETE FROM mailboxes WHERE expires_at <")) {
      this.mailboxes = this.mailboxes.filter((b) => b.expires_at >= a[0]);
      return { meta: {} };
    }
    if (sql.startsWith("DELETE FROM mailboxes WHERE id =")) {
      this.mailboxes = this.mailboxes.filter((b) => b.id !== a[0]);
      return { meta: {} };
    }
    throw new Error("MockD1 未实现 execute: " + sql);
  }
  query(sql, a) {
    if (sql.includes("COUNT(msg.id)")) {
      return [...this.mailboxes]
        .sort((x, y) => y.created_at - x.created_at || y.id - x.id)
        .map((b) => ({
          id: b.id,
          address: b.address,
          token: b.token ?? null,
          expires_at: b.expires_at,
          revoked: b.revoked,
          created_at: b.created_at,
          message_count: this.messages.filter((m) => m.mailbox_id === b.id).length,
        }));
    }
    if (sql.startsWith("SELECT * FROM mailboxes WHERE token_hash")) {
      return this.mailboxes.filter((b) => b.token_hash === a[0]);
    }
    if (sql.startsWith("SELECT * FROM mailboxes WHERE address")) {
      return this.mailboxes.filter((b) => b.address === a[0]);
    }
    if (sql.startsWith("SELECT * FROM mailboxes WHERE id")) {
      return this.mailboxes.filter((b) => b.id === a[0]);
    }
    if (sql.startsWith("SELECT id, sender, subject, body, code, received_at FROM messages")) {
      return this.messages
        .filter((m) => m.mailbox_id === a[0])
        .sort((x, y) => y.received_at - x.received_at || y.id - x.id)
        .slice(0, 50)
        .map(({ id, sender, subject, body, code, received_at }) => ({
          id, sender, subject, body, code, received_at,
        }));
    }
    throw new Error("MockD1 未实现 query: " + sql);
  }
}

const db = new MockD1();
const env = {
  DB: db,
  ADMIN_PASSWORD: "test-admin-pass",
  SESSION_SECRET: "test-session-secret",
  API_KEY: "test-api-key",
  MAIL_DOMAIN: "example.test",
};
const BASE = "https://mail.example.test";

let passed = 0;
function check(name, cond, extra = "") {
  if (!cond) throw new Error(`FAIL: ${name} ${extra}`);
  passed++;
  console.log(`ok ${passed} - ${name}`);
}

async function req(path, opts = {}) {
  return worker.fetch(new Request(BASE + path, opts), env, {});
}

// 1. 未登录访问后台 API 被拒
let res = await req("/admin/api/mailboxes");
check("未登录访问后台 API 返回 401", res.status === 401);

// 2. 错密码被拒
res = await req("/admin/api/login", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ password: "wrong" }),
});
check("错密码登录返回 401", res.status === 401);

// 3. 正确登录拿到会话 cookie
res = await req("/admin/api/login", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ password: "test-admin-pass" }),
});
check("正确密码登录成功", res.status === 200);
const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
check("登录返回会话 cookie", cookie.startsWith("cm_session="));
const auth = { Cookie: cookie, "Content-Type": "application/json" };

// 4. 批量生成 + 格式校验
res = await req("/admin/api/generate", {
  method: "POST",
  headers: auth,
  body: JSON.stringify({ count: 3, ttlHours: 24 }),
});
const gen = await res.json();
check("批量生成返回 3 行", res.status === 200 && gen.lines.length === 3);
const lineRe = /^[a-z0-9]{10}@example\.test----https:\/\/mail\.example\.test\/code#[A-Za-z0-9_-]{43}$/;
check("生成格式 邮箱----链接#token 正确", gen.lines.every((l) => lineRe.test(l)), gen.lines[0]);
const [address, link] = gen.lines[0].split("----");
const token = link.split("#")[1];
check("数据库存 token 明文与哈希", db.mailboxes.find((b) => b.address === address)?.token === token &&
  db.mailboxes.every((b) => b.token_hash !== b.token && /^[0-9a-f]{64}$/.test(b.token_hash)));
res = await req("/admin/api/mailboxes", { headers: auth });
const genList = await res.json();
const genBox = genList.mailboxes.find((b) => b.address === address);
check("列表拼出完整取码链接方便对比", genBox?.token === token && genBox?.url === link && genBox?.line === gen.lines[0]);

// 5. 模拟 email() 收一封含验证码的邮件（multipart + encoded-word 主题）
const subjectB64 = Buffer.from("您的验证码", "utf-8").toString("base64");
const bodyB64 = Buffer.from("您好，您的验证码是 482913，10 分钟内有效。", "utf-8").toString("base64");
const rawMail = [
  `From: =?UTF-8?B?${Buffer.from("测试服务").toString("base64")}?=<noreply@service.test>`,
  `To: ${address}`,
  `Subject: =?UTF-8?B?${subjectB64}?=`,
  "MIME-Version: 1.0",
  'Content-Type: multipart/alternative; boundary="BOUNDARY"',
  "",
  "--BOUNDARY",
  'Content-Type: text/plain; charset="utf-8"',
  "Content-Transfer-Encoding: base64",
  "",
  bodyB64,
  "--BOUNDARY",
  'Content-Type: text/html; charset="utf-8"',
  "",
  "<p>您的验证码是 <b>482913</b></p>",
  "--BOUNDARY--",
  "",
].join("\r\n");
let rejected = null;
await worker.email(
  {
    to: address,
    from: "noreply@service.test",
    headers: new Headers(),
    raw: rawMail,
    setReject(reason) { rejected = reason; },
  },
  env,
  {}
);
check("email() 正常收信未拒收", rejected === null);
check("邮件已入库", db.messages.length === 1);
check("主题 encoded-word 解码正确", db.messages[0].subject === "您的验证码", db.messages[0].subject);
check("正文 base64 解码正确", db.messages[0].body.includes("482913"));
check("验证码提取正确", db.messages[0].code === "482913", String(db.messages[0].code));

// 6. 取码 API 凭 token 拿到验证码
res = await req("/api/code", { headers: { "X-Code-Token": token } });
const codeData = await res.json();
check("取码 API 返回 200", res.status === 200);
check("取码 API 拿到验证码 482913", codeData.messages[0]?.code === "482913");
check("取码 API 返回邮箱地址", codeData.address === address);
check("响应带 no-store 头", (res.headers.get("cache-control") || "").includes("no-store"));

// 7. 假 token 被拒
res = await req("/api/code", { headers: { "X-Code-Token": "invalid-token" } });
check("假 token 返回 410", res.status === 410);

// 8. 未知地址来信被 setReject
rejected = null;
await worker.email(
  { to: "nosuchbox1@example.test", from: "a@b.test", headers: new Headers(), raw: rawMail,
    setReject(reason) { rejected = reason; } },
  env,
  {}
);
check("未知地址来信被拒收", rejected !== null);

// 9. 过期 token 被拒（直接改库模拟过期）
const box = db.mailboxes.find((b) => b.address === address);
const savedExpiry = box.expires_at;
box.expires_at = Date.now() - 1000;
res = await req("/api/code", { headers: { "X-Code-Token": token } });
check("过期 token 返回 410", res.status === 410);
box.expires_at = savedExpiry;

// 10. 撤销后被拒
res = await req(`/admin/api/mailboxes/${box.id}/revoke`, { method: "POST", headers: auth });
check("撤销接口成功", res.status === 200);
res = await req("/api/code", { headers: { "X-Code-Token": token } });
check("撤销后取码返回 410", res.status === 410);

// 11. 延长 + 列表 + 删除 + cron 清理
res = await req(`/admin/api/mailboxes/${box.id}/extend`, {
  method: "POST", headers: auth, body: JSON.stringify({ hours: 24 }),
});
const ext = await res.json();
check("延长接口返回新到期时间", res.status === 200 && ext.expires_at > savedExpiry);
res = await req("/admin/api/mailboxes", { headers: auth });
const list = await res.json();
check("后台列表含收信数", list.mailboxes.find((b) => b.id === box.id)?.message_count === 1);
res = await req(`/admin/api/mailboxes/${box.id}`, { method: "DELETE", headers: auth });
check("删除接口成功", res.status === 200 && !db.mailboxes.some((b) => b.id === box.id));

// 12. 批量操作：延长 / 撤销 / 非法参数 / 删除 / 永久不变
res = await req("/admin/api/generate", {
  method: "POST", headers: auth, body: JSON.stringify({ count: 4, ttlHours: 24 }),
});
const gen2 = await res.json();
const batchBoxes = gen2.lines.map((l) => {
  const [addr, lnk] = l.split("----");
  return { ...db.mailboxes.find((b) => b.address === addr), token: lnk.split("#")[1] };
});
const batchIds = batchBoxes.map((b) => b.id);
const expiryBefore = batchBoxes.map((b) => db.mailboxes.find((x) => x.id === b.id).expires_at);
res = await req("/admin/api/mailboxes/batch", {
  method: "POST", headers: auth,
  body: JSON.stringify({ action: "extend", ids: [batchIds[0], batchIds[1]], hours: 24 }),
});
const batchExt = await res.json();
check("批量延长 affected=2", res.status === 200 && batchExt.affected === 2);
check("批量延长后到期时间 +约24小时",
  db.mailboxes.find((b) => b.id === batchIds[0]).expires_at >= expiryBefore[0] + 23 * 3600 * 1000 &&
  db.mailboxes.find((b) => b.id === batchIds[2]).expires_at === expiryBefore[2]);
res = await req("/admin/api/mailboxes/batch", {
  method: "POST", headers: auth,
  body: JSON.stringify({ action: "revoke", ids: [batchIds[0], batchIds[2]] }),
});
const batchRev = await res.json();
check("批量撤销 affected=2", res.status === 200 && batchRev.affected === 2);
res = await req("/api/code", { headers: { "X-Code-Token": batchBoxes[0].token } });
check("批量撤销后取码返回 410", res.status === 410);
for (const [name, payload] of [
  ["批量空 ids 返回 400", { action: "revoke", ids: [] }],
  ["批量非整数 ids 返回 400", { action: "revoke", ids: ["1"] }],
  ["批量超 500 ids 返回 400", { action: "revoke", ids: Array.from({ length: 501 }, (_, i) => i + 1) }],
  ["批量非法 action 返回 400", { action: "nope", ids: [batchIds[1]] }],
  ["批量延长非法 hours 返回 400", { action: "extend", ids: [batchIds[1]], hours: 0 }],
]) {
  res = await req("/admin/api/mailboxes/batch", {
    method: "POST", headers: auth, body: JSON.stringify(payload),
  });
  check(name, res.status === 400);
}
res = await req("/admin/api/generate", {
  method: "POST", headers: auth, body: JSON.stringify({ count: 1, ttlHours: -1 }),
});
const permLine = (await res.json()).lines[0];
const permAddr = permLine.split("----")[0];
const permToken = permLine.split("#")[1];
const permBox = db.mailboxes.find((b) => b.address === permAddr);
const permExpiry = permBox.expires_at;
res = await req("/admin/api/mailboxes/batch", {
  method: "POST", headers: auth,
  body: JSON.stringify({ action: "extend", ids: [permBox.id], hours: 168 }),
});
check("批量延长永久邮箱到期不变",
  res.status === 200 && db.mailboxes.find((b) => b.id === permBox.id).expires_at === permExpiry);
res = await req("/admin/api/mailboxes/batch", {
  method: "POST", headers: auth,
  body: JSON.stringify({ action: "delete", ids: [batchIds[1], batchIds[3]] }),
});
const batchDel = await res.json();
check("批量删除 affected=2 且记录消失",
  res.status === 200 && batchDel.affected === 2 &&
  !db.mailboxes.some((b) => b.id === batchIds[1] || b.id === batchIds[3]));

// 13. 更换链接：旧 token 失效、新 token 可用、已撤销恢复、新邮件继续入库
// 模拟改版前旧邮箱：token 列为空，列表链接为空，更换后恢复显示
db.mailboxes.find((b) => b.id === batchIds[0]).token = null;
res = await req("/admin/api/mailboxes", { headers: auth });
const legacyBox = (await res.json()).mailboxes.find((b) => b.id === batchIds[0]);
check("旧邮箱未存 token 时列表链接为空", legacyBox?.token === null && legacyBox?.url === null && legacyBox?.line === null);
res = await req(`/admin/api/mailboxes/${batchIds[0]}/reset`, { method: "POST", headers: auth });
const reset1 = await res.json();
check("更换链接返回新行", res.status === 200 && lineRe.test(reset1.line) &&
  reset1.line.startsWith(db.mailboxes.find((b) => b.id === batchIds[0]).address + "----"));
const resetToken = reset1.line.split("#")[1];
res = await req("/admin/api/mailboxes", { headers: auth });
const resetBox = (await res.json()).mailboxes.find((b) => b.id === batchIds[0]);
check("更换后列表同步新 token 与链接", resetBox?.token === resetToken && resetBox?.line === reset1.line);
res = await req("/api/code", { headers: { "X-Code-Token": batchBoxes[0].token } });
check("更换后旧 token 取码返回 410", res.status === 410);
res = await req("/api/code", { headers: { "X-Code-Token": resetToken } });
check("更换后新 token 取码返回 200（已撤销恢复可用）", res.status === 200);
rejected = null;
const resetAddr = db.mailboxes.find((b) => b.id === batchIds[0]).address;
const msgCountBefore = db.messages.filter((m) => m.mailbox_id === batchIds[0]).length;
await worker.email(
  { to: resetAddr, from: "noreply@service.test", headers: new Headers(),
    raw: rawMail.replace(address, resetAddr),
    setReject(reason) { rejected = reason; } },
  env, {}
);
check("更换后新邮件继续入库", rejected === null &&
  db.messages.filter((m) => m.mailbox_id === batchIds[0]).length === msgCountBefore + 1);
res = await req("/api/code", { headers: { "X-Code-Token": resetToken } });
check("新链接能看到更换后收到的验证码", (await res.json()).messages[0]?.code === "482913");

// 14. 批量更换：返回 lines、旧链接失效、新链接可用
res = await req("/admin/api/mailboxes/batch", {
  method: "POST", headers: auth,
  body: JSON.stringify({ action: "reset", ids: [batchIds[2], permBox.id] }),
});
const batchReset = await res.json();
check("批量更换 affected=2 且返回 2 行新链接",
  res.status === 200 && batchReset.affected === 2 && batchReset.lines.length === 2 &&
  batchReset.lines.every((l) => lineRe.test(l)));
res = await req("/api/code", { headers: { "X-Code-Token": batchBoxes[2].token } });
check("批量更换后旧 token 返回 410", res.status === 410);
res = await req("/api/code", { headers: { "X-Code-Token": permToken } });
check("批量更换后永久邮箱旧 token 返回 410", res.status === 410);
res = await req("/api/code", { headers: { "X-Code-Token": batchReset.lines[0].split("#")[1] } });
check("批量更换后新 token 返回 200", res.status === 200);
res = await req("/admin/api/mailboxes/999999/reset", { method: "POST", headers: auth });
check("更换不存在的邮箱返回 404", res.status === 404);

// 15. API Key 鉴权：正确 key 免登录、错误 key 拒绝、未设置时带 key 仍拒绝
res = await req("/admin/api/generate", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-API-Key": "test-api-key" },
  body: JSON.stringify({ count: 1, ttlHours: 24 }),
});
const apiGen = await res.json();
check("正确 X-API-Key 不登录可生成邮箱",
  res.status === 200 && apiGen.lines?.length === 1 && lineRe.test(apiGen.lines[0]));
res = await req("/admin/api/mailboxes", {
  headers: { Authorization: "Bearer test-api-key" },
});
check("正确 Bearer API Key 不登录可看列表", res.status === 200);
res = await req("/admin/api/mailboxes", {
  headers: { "X-API-Key": "wrong-key" },
});
check("错误 API Key 返回 401", res.status === 401);
delete env.API_KEY;
res = await req("/admin/api/mailboxes", {
  headers: { "X-API-Key": "test-api-key" },
});
check("未设置 API_KEY 时带 key 仍返回 401", res.status === 401);
env.API_KEY = "test-api-key";

// 16. 登录反馈与异常可见：数据库异常时登录仍返回明确结果，接口异常返回 JSON
res = await req("/admin");
const adminHtml = await res.text();
check("后台页有登录中与超时提示", adminHtml.includes("登录中…") && adminHtml.includes("请求超时，请重试"));
check("后台列表 token 列只显示 token、复制整行", adminHtml.includes("<th>token</th>") &&
  !adminHtml.includes("<th>取码链接</th>") &&
  adminHtml.includes("span.textContent=b.token") &&
  adminHtml.includes("cp.onclick=()=>copyText(b.line,cp)"));
// 页面内嵌脚本必须能解析：模板字符串里未转义的 \n 曾让整段脚本语法错误、登录按钮无反应
for (const pagePath of ["/admin", "/code"]) {
  const pageHtml = await (await req(pagePath)).text();
  const scripts = [...pageHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  let scriptsOk = scripts.length > 0;
  for (const s of scripts) {
    try { new Function(s); } catch { scriptsOk = false; }
  }
  check(`${pagePath} 页面内嵌脚本语法正确`, scriptsOk);
}
const brokenEnv = {
  ...env,
  DB: { prepare() { throw new Error("D1 unavailable"); } },
};
res = await worker.fetch(new Request(BASE + "/admin/api/login", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ password: "" }),
}), brokenEnv, {});
check("数据库异常时空密码登录仍返回 401", res.status === 401 && (await res.json()).error === "密码错误");
res = await worker.fetch(new Request(BASE + "/admin/api/mailboxes", {
  headers: { "X-API-Key": "test-api-key" },
}), brokenEnv, {});
check("数据库异常时接口返回 JSON 500", res.status === 500 && (await res.json()).error === "服务端错误，请稍后重试");

db.mailboxes.forEach((b) => (b.expires_at = Date.now() - 1000));
let cronDone;
await worker.scheduled({}, env, { waitUntil: (p) => (cronDone = p) });
await cronDone;
check("cron 清理过期邮箱", db.mailboxes.length === 0);

console.log(`\n全部 ${passed} 项自测通过`);
