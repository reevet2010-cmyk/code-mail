// code-mail: 链接取码邮箱（单 Worker + D1，无外部依赖）
// 后台 /admin 生成「邮箱----https://域名/code#token」，取码页凭 token 只读看验证码。

const SESSION_COOKIE = "cm_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_BODY_CHARS = 20000;

// 登录失败限速：内存计数。局限：Worker 实例不共享内存、重启即清零，
// 只能挡住单实例上的暴力尝试；正式使用建议再加 Cloudflare WAF/Turnstile。
const loginFailures = new Map(); // ip -> {count, firstAt}
const LOGIN_MAX_FAILURES = 10;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS mailboxes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     address TEXT NOT NULL UNIQUE,
     token TEXT,
     token_hash TEXT NOT NULL UNIQUE,
     expires_at INTEGER NOT NULL,
     revoked INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS messages (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     mailbox_id INTEGER NOT NULL REFERENCES mailboxes(id),
     sender TEXT NOT NULL DEFAULT '',
     subject TEXT NOT NULL DEFAULT '',
     body TEXT NOT NULL DEFAULT '',
     code TEXT,
     received_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_mailboxes_expires ON mailboxes(expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_mailbox ON messages(mailbox_id, received_at DESC)`,
];

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const sql of SCHEMA_STATEMENTS) {
        await env.DB.prepare(sql).run();
      }
      // 旧库迁移：token 明文列（新库建表时已有）。旧邮箱此列为空，
      // 无法从哈希反推，点「更换链接」或新生成后才有完整链接可显示。
      try {
        await env.DB.prepare("ALTER TABLE mailboxes ADD COLUMN token TEXT").run();
      } catch (err) {
        if (!/duplicate column/i.test(String(err && err.message))) throw err;
      }
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

/* ---------------- 工具 ---------------- */

function securityHeaders(extra = {}) {
  return {
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extra,
  };
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: securityHeaders({ "Content-Type": "application/json; charset=utf-8", ...extraHeaders }),
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: securityHeaders({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'",
    }),
  });
}

const enc = new TextEncoder();

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken() {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

function randomPrefix() {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}

async function timingSafeEqual(a, b) {
  const [ha, hb] = await Promise.all([sha256Hex(String(a)), sha256Hex(String(b))]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

function sessionSecret(env) {
  return env.SESSION_SECRET || env.ADMIN_PASSWORD || "";
}

async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function makeSessionCookie(env) {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = `v1.${exp}`;
  const sig = await hmacHex(sessionSecret(env), payload);
  return `${SESSION_COOKIE}=${payload}.${sig}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`;
}

async function hasValidApiKey(request, env) {
  if (!env.API_KEY) return false;
  let provided = request.headers.get("x-api-key") || "";
  if (!provided) {
    const auth = request.headers.get("authorization") || "";
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) provided = match[1].trim();
  }
  if (!provided) return false;
  return timingSafeEqual(provided, env.API_KEY);
}

async function isAdmin(request, env) {
  if (await hasValidApiKey(request, env)) return true;
  if (!env.ADMIN_PASSWORD) return false;
  const cookie = request.headers.get("cookie") || "";
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  if (!match) return false;
  const parts = match[1].split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = await hmacHex(sessionSecret(env), `v1.${parts[1]}`);
  return timingSafeEqual(parts[2], expected);
}

/* ---------------- 页面 ---------------- */

const PAGE_CSS = `
  *{box-sizing:border-box} body{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;
  margin:0;background:#f5f6f8;color:#1c1e21} .wrap{max-width:920px;margin:0 auto;padding:20px 16px 48px}
  h1{font-size:20px} .card{background:#fff;border:1px solid #e3e5e8;border-radius:10px;padding:16px;margin:14px 0}
  label{font-size:13px;color:#555;display:block;margin:8px 0 4px}
  input,select,textarea{width:100%;padding:9px;border:1px solid #ccd0d5;border-radius:8px;font-size:14px}
  .row{display:flex;gap:10px;flex-wrap:wrap} .row>div{flex:1;min-width:140px}
  button{background:#1877f2;color:#fff;border:0;border-radius:8px;padding:9px 16px;font-size:14px;cursor:pointer}
  button.ghost{background:#eef1f5;color:#1c1e21} button.danger{background:#e41e3f}
  button.small{padding:5px 10px;font-size:12px;margin-right:6px}
  button:disabled{opacity:.45;cursor:not-allowed}
  .batchbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:10px 0}
  .batchbar .muted{font-size:13px}
  input[type=checkbox]{width:auto;padding:0;cursor:pointer}
  table{width:100%;border-collapse:collapse;font-size:13px} th,td{text-align:left;padding:8px 6px;border-bottom:1px solid #eee;vertical-align:top}
  .tablewrap{overflow-x:auto} .tokencell{min-width:200px;max-width:300px;word-break:break-all;font-size:12px;font-family:ui-monospace,monospace}
  .tokencell button{margin-top:6px;font-family:inherit}
  .muted{color:#777;font-size:12px} .err{color:#c00} .ok{color:#0a7d2c}
  .code{font-size:40px;font-weight:700;letter-spacing:4px;margin:8px 0;word-break:break-all}
  pre{white-space:pre-wrap;word-break:break-word;background:#f7f8fa;border-radius:8px;padding:10px;font-size:13px}
  textarea{height:150px;font-family:ui-monospace,monospace;font-size:12px}
`;

function adminPage() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>链接取码邮箱 · 后台</title><style>${PAGE_CSS}</style></head><body><div class="wrap" style="max-width:1180px">
<h1>链接取码邮箱 · 后台</h1>

<div class="card" id="loginCard">
  <label>管理员密码</label>
  <input type="password" id="password" autocomplete="current-password">
  <p><button id="loginBtn">登录</button></p>
  <p class="err" id="loginErr"></p>
</div>

<div id="panel" hidden>
  <div class="card">
    <div class="row">
      <div><label>数量（1-500）</label><input type="number" id="count" value="10" min="1" max="500"></div>
      <div><label>有效期</label><select id="ttl">
        <option value="1">1 小时</option><option value="24" selected>1 天</option>
        <option value="168">7 天</option><option value="720">30 天</option>
        <option value="permanent">永久</option>
        <option value="custom">自定义小时数</option></select></div>
      <div id="customWrap" hidden><label>自定义小时数</label><input type="number" id="customHours" value="48" min="1"></div>
    </div>
    <p><button id="genBtn">批量生成</button>
       <button class="ghost" id="copyBtn">一键复制</button>
       <button class="ghost" id="downloadBtn">导出 txt</button>
       <button class="ghost" id="logoutBtn">退出登录</button></p>
    <textarea id="output" readonly placeholder="生成结果：一行一个 邮箱----取码链接"></textarea>
    <p class="muted">token 会存入数据库，邮箱列表的 token 列只显示 token，点「复制链接」复制「邮箱----完整取码链接」整行；旧邮箱未存 token，点「更换链接」后即可显示。拿到链接即可看码，请保管好后台密码和 API Key。</p>
    <p class="err" id="genErr"></p>
  </div>

  <div class="card">
    <div class="row"><div><strong>邮箱列表</strong></div>
    <div style="text-align:right"><button class="ghost small" id="refreshBtn">刷新</button></div></div>
    <div class="batchbar">
      <span class="muted" id="batchCount">已选 0 个</span>
      <button class="ghost small" id="batchReset" disabled>批量更换</button>
      <button class="ghost small" id="batchExtend1" disabled>批量 +1天</button>
      <button class="ghost small" id="batchExtend7" disabled>批量 +7天</button>
      <button class="danger small" id="batchDelete" disabled>批量删除</button>
    </div>
    <div class="tablewrap"><table><thead><tr><th><input type="checkbox" id="selectAll" title="全选"></th><th>邮箱</th><th>token</th><th>状态</th><th>剩余时间</th><th>收信数</th><th>操作</th></tr></thead>
    <tbody id="listBody"></tbody></table></div>
  </div>
</div>
</div>
<script>
const $=id=>document.getElementById(id);
async function api(path,opts={}){
  const ctl=new AbortController();
  const timer=setTimeout(()=>ctl.abort(),15000);
  let r;
  try{
    r=await fetch(path,{headers:{'Content-Type':'application/json'},...opts,signal:ctl.signal});
  }catch(e){
    throw new Error(e&&e.name==='AbortError'?'请求超时，请重试':'网络请求失败，请检查连接后重试');
  }finally{clearTimeout(timer);}
  const d=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(d.error||('HTTP '+r.status));
  return d;
}
function fmtRemain(ms){
  if(ms>100*365*24*3600*1000)return'永久';
  if(ms<=0)return'已过期';
  const m=Math.floor(ms/60000),d=Math.floor(m/1440),h=Math.floor(m%1440/60),mm=m%60;
  return (d?d+'天':'')+(h?h+'小时':'')+mm+'分钟';
}
const selected=new Set();
function updateBatchBar(){
  $('batchCount').textContent='已选 '+selected.size+' 个';
  for(const id of['batchReset','batchExtend1','batchExtend7','batchDelete'])
    $(id).disabled=selected.size===0;
  const boxes=[...document.querySelectorAll('.rowCheck')];
  const all=$('selectAll');
  all.checked=boxes.length>0&&boxes.every(c=>c.checked);
  all.indeterminate=boxes.some(c=>c.checked)&&!all.checked;
}
async function batchAction(action,hours,confirmText){
  if(!selected.size){alert('请先勾选邮箱');return;}
  if(confirmText&&!confirm(confirmText.replace('{n}',selected.size)))return;
  try{
    const d=await api('/admin/api/mailboxes/batch',{method:'POST',
      body:JSON.stringify({action,ids:[...selected],hours})});
    if(d.lines&&d.lines.length){
      $('output').value=d.lines.join('\\n');
      $('genErr').textContent='已更换 '+d.lines.length+' 个链接，旧链接已失效，新链接在上方输出框，token 在下方列表里。';
    }
    selected.clear();
    await loadList();
  }catch(e){alert(e.message);}
}
async function loadList(){
  const d=await api('/admin/api/mailboxes');
  selected.clear();
  const tb=$('listBody');tb.textContent='';
  for(const b of d.mailboxes){
    const tr=document.createElement('tr');
    const checkTd=document.createElement('td');
    const check=document.createElement('input');
    check.type='checkbox';check.className='rowCheck';check.value=b.id;
    check.onchange=()=>{check.checked?selected.add(b.id):selected.delete(b.id);updateBatchBar();};
    checkTd.appendChild(check);tr.appendChild(checkTd);
    const status=b.revoked?'已撤销':(b.expires_at<=Date.now()?'已过期':'有效');
    const addrTd=document.createElement('td');addrTd.textContent=b.address;tr.appendChild(addrTd);
    const tokenTd=document.createElement('td');tokenTd.className='tokencell';
    if(b.token){
      const span=document.createElement('span');span.textContent=b.token;
      tokenTd.appendChild(span);
      const cp=document.createElement('button');cp.textContent='复制链接';cp.className='small ghost';
      cp.title='复制邮箱----完整取码链接整行';
      cp.onclick=()=>copyText(b.line,cp);
      tokenTd.appendChild(document.createElement('br'));tokenTd.appendChild(cp);
    }else{
      tokenTd.textContent='旧邮箱未存 token，点「更换链接」后显示';
      tokenTd.classList.add('muted');
    }
    tr.appendChild(tokenTd);
    const cells=[status,fmtRemain(b.expires_at-Date.now()),String(b.message_count)];
    for(const c of cells){const td=document.createElement('td');td.textContent=c;tr.appendChild(td);}
    const td=document.createElement('td');
    const mk=(label,cls,fn)=>{const btn=document.createElement('button');btn.textContent=label;
      btn.className='small '+cls;btn.onclick=async()=>{try{await fn();loadList();}catch(e){alert(e.message);}};td.appendChild(btn);};
    mk('更换链接','ghost',async()=>{
      const d=await api('/admin/api/mailboxes/'+b.id+'/reset',{method:'POST'});
      $('output').value=d.line;
      $('genErr').textContent='已更换链接，旧链接已失效，新链接在上方输出框，token 在下方列表里。邮箱地址不变，新邮件继续入库。';
    });
    mk('+1天','ghost',()=>api('/admin/api/mailboxes/'+b.id+'/extend',{method:'POST',body:JSON.stringify({hours:24})}));
    mk('+7天','ghost',()=>api('/admin/api/mailboxes/'+b.id+'/extend',{method:'POST',body:JSON.stringify({hours:168})}));
    mk('删除','danger',()=>{if(confirm('删除 '+b.address+' 及其邮件？'))return api('/admin/api/mailboxes/'+b.id,{method:'DELETE'});});
    tr.appendChild(td);tb.appendChild(tr);
  }
  updateBatchBar();
}
async function showPanel(){await loadList();$('loginCard').hidden=true;$('panel').hidden=false;}
$('loginBtn').onclick=async()=>{
  const btn=$('loginBtn');
  if(btn.disabled)return;
  btn.disabled=true;btn.textContent='登录中…';$('loginErr').textContent='';
  try{await api('/admin/api/login',{method:'POST',body:JSON.stringify({password:$('password').value})});
  await showPanel();}
  catch(e){$('loginCard').hidden=false;$('panel').hidden=true;$('loginErr').textContent=e.message;}
  finally{btn.disabled=false;btn.textContent='登录';}
};
$('password').addEventListener('keydown',e=>{if(e.key==='Enter')$('loginBtn').click();});
$('logoutBtn').onclick=async()=>{await api('/admin/api/logout',{method:'POST'});location.reload();};
$('ttl').onchange=()=>{$('customWrap').hidden=$('ttl').value!=='custom';};
$('genBtn').onclick=async()=>{
  try{
    const ttlHours=$('ttl').value==='custom'?Number($('customHours').value):($('ttl').value==='permanent'?-1:Number($('ttl').value));
    const d=await api('/admin/api/generate',{method:'POST',
      body:JSON.stringify({count:Number($('count').value),ttlHours})});
    $('output').value=d.lines.join('\\n');$('genErr').textContent='';await loadList();
  }catch(e){$('genErr').textContent=e.message;}
};
async function copyText(t,btn){
  const old=btn.textContent;
  try{await navigator.clipboard.writeText(t);}
  catch(e){
    const ta=document.createElement('textarea');ta.value=t;ta.style.position='fixed';ta.style.opacity='0';
    document.body.appendChild(ta);ta.focus();ta.select();
    try{document.execCommand('copy');}catch(_){}
    ta.remove();
  }
  btn.textContent='已复制 ✓';setTimeout(()=>{btn.textContent=old;},1500);
}
$('copyBtn').onclick=e=>copyText($('output').value,e.currentTarget);
$('downloadBtn').onclick=()=>{
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([$('output').value],{type:'text/plain'}));
  a.download='code-mail.txt';a.click();URL.revokeObjectURL(a.href);
};
$('refreshBtn').onclick=loadList;
$('selectAll').onchange=e=>{
  selected.clear();
  for(const c of document.querySelectorAll('.rowCheck')){
    c.checked=e.target.checked;
    if(c.checked)selected.add(Number(c.value));
  }
  updateBatchBar();
};
$('batchReset').onclick=()=>batchAction('reset',undefined,'更换选中的 {n} 个邮箱的链接？旧链接将立即失效，新链接填入上方输出框，邮箱地址不变、新邮件继续入库。');
$('batchExtend1').onclick=()=>batchAction('extend',24);
$('batchExtend7').onclick=()=>batchAction('extend',168);
$('batchDelete').onclick=()=>batchAction('delete',undefined,'删除选中的 {n} 个邮箱及其全部邮件？不可恢复。');
// 已有会话则直接进面板
api('/admin/api/mailboxes').then(()=>showPanel()).catch(()=>{});
</script></body></html>`;
}

function codePage() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>邮箱验证码</title><style>${PAGE_CSS}</style></head><body><div class="wrap">
<h1>邮箱验证码</h1>
<div class="card" id="statusCard"><p class="muted" id="status">加载中…</p>
<div class="code" id="bigCode" hidden></div>
<p><button id="copyCode" hidden>复制验证码</button></p>
<p id="mailSource" hidden></p>
<p id="mailTime" hidden></p>
<p class="muted" id="updatedAt"></p>
<p class="muted">请妥善保管链接，持有链接即可查询此邮箱验证码；链接过期、更换链接后旧链接、或删除后失效。</p></div>
<div id="messages"></div>
</div>
<script>
const $=id=>document.getElementById(id);
const token=decodeURIComponent(location.hash.replace(/^#/,'')); 
let latestCode='';
async function load(){
  if(!token){$('status').textContent='链接无效：缺少 token';return;}
  try{
    const r=await fetch('/api/code',{headers:{'X-Code-Token':token}});
    const d=await r.json().catch(()=>({}));
    if(!r.ok){$('status').textContent=d.error||'链接已失效';$('bigCode').hidden=true;$('copyCode').hidden=true;$('mailSource').hidden=true;$('mailTime').hidden=true;return;}
    $('status').textContent=d.address+(d.expires_at-Date.now()>100*365*24*3600*1000?' · 永久有效':' · 有效期至 '+new Date(d.expires_at).toLocaleString());
    const withCode=d.messages.find(m=>m.code);
    latestCode=withCode?withCode.code:'';
    $('bigCode').hidden=!latestCode;$('copyCode').hidden=!latestCode;
    $('bigCode').textContent=latestCode||'';
    $('mailSource').hidden=!withCode;$('mailTime').hidden=!withCode;
    if(withCode){
      $('mailSource').textContent='邮件来源：'+(withCode.sender||'');
      $('mailTime').textContent='接收时间：'+new Date(withCode.received_at).toLocaleString();
    }
    $('updatedAt').textContent='已更新 · '+new Date().toLocaleTimeString('zh-CN',{hour12:false})+' · 每 5 秒自动刷新';
    const box=$('messages');box.textContent='';
    if(!d.messages.length){
      const c=document.createElement('div');c.className='card';
      c.textContent='还没有收到邮件，页面会自动刷新…';box.appendChild(c);
    }
    for(const m of d.messages){
      const c=document.createElement('div');c.className='card';
      const head=document.createElement('div');
      head.textContent=(m.subject||'(无主题)')+' — '+(m.sender||'');
      const time=document.createElement('div');time.className='muted';
      time.textContent=new Date(m.received_at).toLocaleString()+(m.code?' · 验证码：'+m.code:'');
      const pre=document.createElement('pre');pre.textContent=m.body||'';
      c.append(head,time,pre);box.appendChild(c);
    }
  }catch(e){$('status').textContent='加载失败，稍后自动重试';}
}
async function copyText(t,btn){
  const old=btn.textContent;
  try{await navigator.clipboard.writeText(t);}
  catch(e){
    const ta=document.createElement('textarea');ta.value=t;ta.style.position='fixed';ta.style.opacity='0';
    document.body.appendChild(ta);ta.focus();ta.select();
    try{document.execCommand('copy');}catch(_){}
    ta.remove();
  }
  btn.textContent='已复制 ✓';setTimeout(()=>{btn.textContent=old;},1500);
}
$('copyCode').onclick=e=>{if(latestCode)copyText(latestCode,e.currentTarget);};
load();setInterval(load,5000);
</script></body></html>`;
}

/* ---------------- API ---------------- */

async function handleLogin(request, env) {
  if (!env.ADMIN_PASSWORD) return json({ error: "服务端未设置 ADMIN_PASSWORD" }, 500);
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const now = Date.now();
  const rec = loginFailures.get(ip);
  if (rec && now - rec.firstAt < LOGIN_WINDOW_MS && rec.count >= LOGIN_MAX_FAILURES) {
    return json({ error: "登录失败次数过多，请稍后再试" }, 429);
  }
  const body = await request.json().catch(() => ({}));
  if (await timingSafeEqual(body.password || "", env.ADMIN_PASSWORD)) {
    loginFailures.delete(ip);
    return json({ ok: true }, 200, { "Set-Cookie": await makeSessionCookie(env) });
  }
  if (!rec || now - rec.firstAt >= LOGIN_WINDOW_MS) loginFailures.set(ip, { count: 1, firstAt: now });
  else rec.count++;
  return json({ error: "密码错误" }, 401);
}

async function handleGenerate(request, env) {
  const body = await request.json().catch(() => ({}));
  const count = Math.floor(Number(body.count));
  const ttlHours = Number(body.ttlHours);
  if (!Number.isFinite(count) || count < 1 || count > 500) {
    return json({ error: "数量必须是 1-500" }, 400);
  }
  // ttlHours = -1 表示永久有效
  if (!Number.isFinite(ttlHours) || (ttlHours !== -1 && (ttlHours <= 0 || ttlHours > 24 * 365))) {
    return json({ error: "有效期不合法" }, 400);
  }
  const domain = (env.MAIL_DOMAIN || "").trim().toLowerCase();
  if (!domain) return json({ error: "服务端未设置 MAIL_DOMAIN" }, 500);

  const now = Date.now();
  const expiresAt = ttlHours === -1 ? 253402300799000 : now + Math.round(ttlHours * 3600 * 1000);
  const origin = new URL(request.url).origin;
  const lines = [];

  for (let i = 0; i < count; i++) {
    let inserted = false;
    for (let attempt = 0; attempt < 10 && !inserted; attempt++) {
      const address = `${randomPrefix()}@${domain}`;
      const token = randomToken();
      const tokenHash = await sha256Hex(token);
      try {
        await env.DB.prepare(
          "INSERT INTO mailboxes (address, token, token_hash, expires_at, revoked, created_at) VALUES (?, ?, ?, ?, 0, ?)"
        )
          .bind(address, token, tokenHash, expiresAt, now)
          .run();
        lines.push(`${address}----${origin}/code#${token}`);
        inserted = true;
      } catch (err) {
        if (!/unique|constraint/i.test(String(err && err.message))) throw err;
        // 前缀或 token 撞了，换一个重试
      }
    }
    if (!inserted) return json({ error: "生成失败，请重试", lines }, 500);
  }
  return json({ ok: true, lines, expires_at: expiresAt });
}

async function handleList(request, env) {
  const origin = new URL(request.url).origin;
  const { results } = await env.DB.prepare(
    `SELECT m.id, m.address, m.token, m.expires_at, m.revoked, m.created_at,
            COUNT(msg.id) AS message_count
       FROM mailboxes m
       LEFT JOIN messages msg ON msg.mailbox_id = m.id
      GROUP BY m.id
      ORDER BY m.created_at DESC, m.id DESC`
  ).all();
  const mailboxes = (results || []).map((row) => {
    const token = row.token || null;
    const url = token ? `${origin}/code#${token}` : null;
    return { ...row, token, url, line: url ? `${row.address}----${url}` : null };
  });
  return json({ ok: true, mailboxes });
}

// 更换链接：邮箱地址不变、邮件保留，只换 token；旧链接立即失效。
// 已撤销的旧邮箱重置后恢复可用（revoked 清零），新邮件继续入库。
async function resetMailboxLink(env, id, origin) {
  const row = await env.DB.prepare("SELECT * FROM mailboxes WHERE id = ?").bind(id).first();
  if (!row) return null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const token = randomToken();
    const tokenHash = await sha256Hex(token);
    try {
      await env.DB.prepare("UPDATE mailboxes SET token = ?, token_hash = ?, revoked = 0 WHERE id = ?")
        .bind(token, tokenHash, id)
        .run();
      return `${row.address}----${origin}/code#${token}`;
    } catch (err) {
      if (!/unique|constraint/i.test(String(err && err.message))) throw err;
    }
  }
  return null;
}

async function handleMailboxAction(request, env, id, action) {
  if (action === "reset") {
    const origin = new URL(request.url).origin;
    const line = await resetMailboxLink(env, id, origin);
    if (!line) return json({ error: "邮箱不存在" }, 404);
    return json({ ok: true, line });
  }
  if (action === "revoke") {
    await env.DB.prepare("UPDATE mailboxes SET revoked = 1 WHERE id = ?").bind(id).run();
    return json({ ok: true });
  }
  if (action === "extend") {
    const body = await request.json().catch(() => ({}));
    const hours = Number(body.hours);
    if (!Number.isFinite(hours) || hours <= 0) return json({ error: "延长时长不合法" }, 400);
    const row = await env.DB.prepare("SELECT * FROM mailboxes WHERE id = ?").bind(id).first();
    if (!row) return json({ error: "邮箱不存在" }, 404);
    // 已过期的从现在起算，未过期的在原到期时间上加
    const base = Math.max(row.expires_at, Date.now());
    const expiresAt = base + Math.round(hours * 3600 * 1000);
    await env.DB.prepare("UPDATE mailboxes SET expires_at = ? WHERE id = ?").bind(expiresAt, id).run();
    return json({ ok: true, expires_at: expiresAt });
  }
  if (action === "delete") {
    await env.DB.prepare("DELETE FROM messages WHERE mailbox_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM mailboxes WHERE id = ?").bind(id).run();
    return json({ ok: true });
  }
  return json({ error: "未知操作" }, 404);
}

const PERMANENT_EXPIRES_AT = 253402300799000;

async function handleBatchAction(request, env) {
  const body = await request.json().catch(() => ({}));
  const { action } = body;
  if (!["revoke", "delete", "extend", "reset"].includes(action)) {
    return json({ error: "批量操作不合法" }, 400);
  }
  if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 500 ||
      !body.ids.every((id) => Number.isInteger(id) && id > 0)) {
    return json({ error: "ids 必须是 1-500 个正整数" }, 400);
  }
  const ids = [...new Set(body.ids)];
  const placeholders = ids.map(() => "?").join(",");

  if (action === "revoke") {
    const r = await env.DB.prepare(
      `UPDATE mailboxes SET revoked = 1 WHERE id IN (${placeholders}) AND revoked = 0`
    ).bind(...ids).run();
    return json({ ok: true, affected: r.meta?.changes ?? 0 });
  }
  if (action === "reset") {
    const origin = new URL(request.url).origin;
    const lines = [];
    for (const id of ids) {
      const line = await resetMailboxLink(env, id, origin);
      if (line) lines.push(line);
    }
    return json({ ok: true, affected: lines.length, lines });
  }
  if (action === "delete") {
    await env.DB.prepare(
      `DELETE FROM messages WHERE mailbox_id IN (${placeholders})`
    ).bind(...ids).run();
    const r = await env.DB.prepare(
      `DELETE FROM mailboxes WHERE id IN (${placeholders})`
    ).bind(...ids).run();
    return json({ ok: true, affected: r.meta?.changes ?? 0 });
  }
  // extend：已过期从现在起算，未过期在原到期上加，永久邮箱保持不变
  const hours = Number(body.hours);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) {
    return json({ error: "延长时长不合法" }, 400);
  }
  const now = Date.now();
  const delta = Math.round(hours * 3600 * 1000);
  const r = await env.DB.prepare(
    `UPDATE mailboxes SET expires_at = CASE
       WHEN expires_at >= ? THEN expires_at
       WHEN expires_at > ? THEN expires_at + ?
       ELSE ? END
     WHERE id IN (${placeholders})`
  ).bind(PERMANENT_EXPIRES_AT, now, delta, now + delta, ...ids).run();
  return json({ ok: true, affected: r.meta?.changes ?? 0 });
}

async function handleCodeApi(request, env) {
  const token = request.headers.get("x-code-token") || "";
  if (!token) return json({ error: "链接已失效" }, 410);
  const tokenHash = await sha256Hex(token);
  const box = await env.DB.prepare("SELECT * FROM mailboxes WHERE token_hash = ?")
    .bind(tokenHash)
    .first();
  if (!box || box.revoked || box.expires_at <= Date.now()) {
    return json({ error: "链接已失效（过期、已撤销或不存在）" }, 410);
  }
  const { results } = await env.DB.prepare(
    "SELECT id, sender, subject, body, code, received_at FROM messages WHERE mailbox_id = ? ORDER BY received_at DESC, id DESC LIMIT 50"
  )
    .bind(box.id)
    .all();
  return json({
    ok: true,
    address: box.address,
    expires_at: box.expires_at,
    messages: results || [],
  });
}

/* ---------------- MIME 简版解析 ---------------- */

function decodeBytes(bytes, charset) {
  const label = (charset || "utf-8").toLowerCase();
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    try {
      return new TextDecoder("utf-8").decode(bytes);
    } catch {
      return [...bytes].map((b) => String.fromCharCode(b)).join("");
    }
  }
}

function base64ToBytes(b64) {
  const clean = b64.replace(/[^A-Za-z0-9+/=]/g, "");
  const bin = atob(clean);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function qpToBytes(text) {
  const clean = text.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(clean.slice(i + 1, i + 3))) {
      bytes.push(parseInt(clean.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(clean.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

// encoded-word: =?charset?B/Q?text?=
function decodeEncodedWords(value) {
  if (!value) return "";
  return value
    .replace(/(\?=)\s+(=\?)/g, "$1$2")
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, charset, encType, text) => {
      try {
        const bytes =
          encType.toLowerCase() === "b"
            ? base64ToBytes(text)
            : qpToBytes(text.replace(/_/g, " "));
        return decodeBytes(bytes, charset);
      } catch {
        return text;
      }
    });
}

function parseHeaders(rawHead) {
  const headers = {};
  let lastKey = null;
  for (const line of rawHead.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && lastKey) {
      headers[lastKey] += " " + line.trim();
      continue;
    }
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    lastKey = line.slice(0, idx).trim().toLowerCase();
    headers[lastKey] = line.slice(idx + 1).trim();
  }
  return headers;
}

function splitHeadBody(raw) {
  const m = raw.match(/\r?\n\r?\n/);
  if (!m) return { head: raw, body: "" };
  return { head: raw.slice(0, m.index), body: raw.slice(m.index + m[0].length) };
}

function parseContentType(value) {
  const parts = (value || "text/plain").split(";");
  const type = parts[0].trim().toLowerCase();
  const params = {};
  for (const p of parts.slice(1)) {
    const m = p.match(/^\s*([^=]+)=(?:"([^"]*)"|([^;]*))/);
    if (m) params[m[1].trim().toLowerCase()] = (m[2] ?? m[3] ?? "").trim();
  }
  return { type, params };
}

function decodePartBody(body, encoding, charset) {
  const encType = (encoding || "").toLowerCase();
  try {
    if (encType === "base64") return decodeBytes(base64ToBytes(body), charset);
    if (encType === "quoted-printable") return decodeBytes(qpToBytes(body), charset);
  } catch {
    /* 解码失败就按原文返回 */
  }
  return body;
}

function htmlToText(htmlText) {
  return htmlText
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

// 递归提取正文：优先 text/plain，其次 text/html 转文本
function extractText(raw) {
  const { head, body } = splitHeadBody(raw);
  const headers = parseHeaders(head);
  const { type, params } = parseContentType(headers["content-type"]);

  if (type.startsWith("multipart/") && params.boundary) {
    const boundary = params.boundary;
    const segments = body.split("--" + boundary);
    let plain = "";
    let htmlText = "";
    for (const seg of segments.slice(1)) {
      if (seg.startsWith("--")) break;
      const part = seg.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      if (!part.trim()) continue;
      const partHead = parseHeaders(splitHeadBody(part).head);
      const partType = parseContentType(partHead["content-type"]).type;
      const text = extractText(part);
      if (partType === "text/plain" && !plain) plain = text;
      else if (partType === "text/html" && !htmlText) htmlText = text;
      else if (partType.startsWith("multipart/") && !plain) plain = text;
    }
    return plain || htmlText;
  }

  const decoded = decodePartBody(body, headers["content-transfer-encoding"], params.charset);
  if (type === "text/html") return htmlToText(decoded);
  return decoded.trim();
}

function parseEmail(raw) {
  const { head } = splitHeadBody(raw);
  const headers = parseHeaders(head);
  return {
    subject: decodeEncodedWords(headers.subject || ""),
    from: decodeEncodedWords(headers.from || ""),
    text: extractText(raw),
  };
}

/* ---------------- 验证码提取 ---------------- */

function extractCode(subject, body) {
  const text = `${subject}\n${body}`;
  // 1) 上下文含 code/验证码/OTP 等词附近的 4-8 位数字
  const keyword =
    /(?:verification\s*code|security\s*code|one[-\s]?time\s*(?:code|password)|otp|passcode|验证码|校验码|动态码|确认码|code|码)[^\dA-Za-z]{0,30}?(\d{4,8})(?!\d)/i;
  let m = text.match(keyword);
  if (m) return m[1];
  // 数字在关键词前面：123456 是您的验证码
  m = text.match(/(?<!\d)(\d{4,8})(?!\d)[^\d]{0,20}?(?:验证码|校验码|verification|otp|code)/i);
  if (m) return m[1];
  // 2) 独立的 6 位数字（最常见），其次 4/5/7/8 位
  for (const len of [6, 4, 5, 7, 8]) {
    m = text.match(new RegExp(`(?<!\\d)(\\d{${len}})(?!\\d)`));
    if (m) return m[1];
  }
  // 3) 字母数字混合码（上下文含 code/验证码）
  m = text.match(
    /(?:verification\s*code|otp|passcode|验证码|校验码|code)[^A-Za-z0-9]{0,30}?([A-Za-z0-9]{4,10})(?![A-Za-z0-9])/i
  );
  if (m && /\d/.test(m[1]) && /[A-Za-z]/.test(m[1])) return m[1];
  return null;
}

/* ---------------- 入口 ---------------- */

async function handleFetchInner(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/" ) {
    return new Response(null, { status: 302, headers: securityHeaders({ Location: "/code" }) });
  }
  if (path === "/code") return html(codePage());
  if (path === "/admin") return html(adminPage());

  if (path === "/api/code" && request.method === "GET") {
    await ensureSchema(env);
    return handleCodeApi(request, env);
  }

  if (path.startsWith("/admin/api/")) {
    // 登录不依赖数据库：D1 异常时也要能明确返回密码对错，而不是卡住/500。
    if (path === "/admin/api/login" && request.method === "POST") {
      return handleLogin(request, env);
    }
    if (!(await isAdmin(request, env))) return json({ error: "未登录" }, 401);
    if (path === "/admin/api/logout" && request.method === "POST") {
      return json({ ok: true }, 200, {
        "Set-Cookie": `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
      });
    }
    await ensureSchema(env);
    if (path === "/admin/api/generate" && request.method === "POST") {
      return handleGenerate(request, env);
    }
    if (path === "/admin/api/mailboxes" && request.method === "GET") {
      return handleList(request, env);
    }
    if (path === "/admin/api/mailboxes/batch" && request.method === "POST") {
      return handleBatchAction(request, env);
    }
    const m = path.match(/^\/admin\/api\/mailboxes\/(\d+)(?:\/(revoke|extend|reset))?$/);
    if (m) {
      const id = Number(m[1]);
      if (m[2] && request.method === "POST") return handleMailboxAction(request, env, id, m[2]);
      if (!m[2] && request.method === "DELETE") return handleMailboxAction(request, env, id, "delete");
    }
    return json({ error: "不存在" }, 404);
  }

  return json({ error: "不存在" }, 404);
}

async function handleFetch(request, env) {
  try {
    return await handleFetchInner(request, env);
  } catch (err) {
    // 接口异常也要返回 JSON，前端才能把原因显示出来，而不是无反应。
    const path = new URL(request.url).pathname;
    if (path.startsWith("/admin/api/") || path.startsWith("/api/")) {
      return json({ error: "服务端错误，请稍后重试" }, 500);
    }
    return html("<!doctype html><meta charset=\"utf-8\"><title>出错了</title><p>服务端错误，请稍后重试。</p>", 500);
  }
}

async function handleEmail(message, env) {
  await ensureSchema(env);
  const to = (message.to || "").trim().toLowerCase();
  const box = await env.DB.prepare("SELECT * FROM mailboxes WHERE address = ?").bind(to).first();
  if (!box || box.revoked || box.expires_at <= Date.now()) {
    message.setReject("Mailbox not found or expired");
    return;
  }

  let raw = "";
  if (typeof message.raw === "string") raw = message.raw;
  else if (message.raw) raw = await new Response(message.raw).text();

  const parsed = parseEmail(raw);
  const sender =
    parsed.from ||
    decodeEncodedWords((message.headers && message.headers.get("from")) || message.from || "");
  const subject =
    parsed.subject ||
    decodeEncodedWords((message.headers && message.headers.get("subject")) || "");
  const body = (parsed.text || "").slice(0, MAX_BODY_CHARS);
  const code = extractCode(subject, body);

  await env.DB.prepare(
    "INSERT INTO messages (mailbox_id, sender, subject, body, code, received_at) VALUES (?, ?, ?, ?, ?, ?)"
  )
    .bind(box.id, sender, subject, body, code, Date.now())
    .run();
}

async function handleScheduled(env) {
  await ensureSchema(env);
  const now = Date.now();
  await env.DB.prepare(
    "DELETE FROM messages WHERE mailbox_id IN (SELECT id FROM mailboxes WHERE expires_at < ?)"
  )
    .bind(now)
    .run();
  await env.DB.prepare("DELETE FROM mailboxes WHERE expires_at < ?").bind(now).run();
}

export default {
  fetch: handleFetch,
  email: handleEmail,
  scheduled: (event, env, ctx) => ctx.waitUntil(handleScheduled(env)),
};
