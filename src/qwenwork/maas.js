// src/qwenwork/maas.js - QwenWork MaaS 直连备选链路（2026-11-27，G1）
//
// 设计纪律：
//   1. 默认关。只有 `DUMATE_QWENWORK_MAAS=1` 才参与路由，避免凭证过期时影响主链路。
//   2. 凭证获取顺序（2026-12-30 P1-⑥ 起）：**账号 OAuth token 换票**（跨平台）
//      → 桌面端缓存（Windows/WSL2 走 Electron safeStorage OSCrypt / PowerShell
//      DPAPI）→ 应用链路。换票与文件读取都只读不写官方客户端文件。
//      Linux/macOS 现在有换票这条路，不再一律 available=false。
//   3. 凭证值绝不打印到日志/错误。只暴露前缀、过期时间等元数据。
//   4. MaaS 是标准 OpenAI 兼容端点，直接用 https 请求；流式用 StringDecoder 逐行解析，
//      非流式聚合 SSE 成 chat.completion。模型名用上游原生名（测试档 minimax-m3.1-flash）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const constants = require('./constants');
const sign = require('./cosy-sign');

const DEFAULT_BASE = process.env.DUMATE_QWENWORK_MAAS_BASE || 'https://api9.qwenwork.cn/v1';
// 换票的缺省 origin 与聊天网关同一个域（magpie-qwenwork 0.4.0 实证：国际版
// 是 gateway.qwenwork.ai；本项目是 CN 通道 → gateway.qwenwork.cn）。
const MINT_ORIGIN = process.env.DUMATE_QWENWORK_MAAS_MINT_ORIGIN || constants.GATEWAY;
const FREE_MODEL = 'minimax-m3.1-flash'; // minimax3.1flash（免费，测试专用）
const TIMEOUT_MS = 600000;

let cache = null;
// 失败负缓存 + 单飞：凭证缺失/被拒时不能每个请求都起一次 PowerShell + DPAPI。
// 30s 足够让官方客户端完成轮换，又不会让刚恢复的凭证长时间不可用。
const NEG_TTL_MS = 30000;
let negativeUntil = 0;
let loading = false;

// ---- 跨平台换票（2026-12-30，P60 P1-⑥）----
// 用账号自己的 OAuth device token POST /api/desktop-sessions 换 2 小时 sk-mm 票，
// 不需要 Windows DPAPI。协议已由 magpie-qwenwork 0.4.0 源码核实（constants.mjs /
// http.mjs / session.mjs / auth.mjs）：
//   POST {gateway}/api/desktop-sessions
//     headers: Authorization: Bearer <account accessToken> + X-QwenWork-* 桌面头
//     body: {}
//     → { access_token, base_url, ttl_ms, expires_at_ms, session_id }
// MaaS 的 API 基址是 `${base_url}/v1`。**CN 网关真机验证通过（2026-12-30，零
// 积分）**：回 HTTP 201（不是 200，判定用 2xx）、access_token 是 JWT、
// base_url=https://api9.qwenwork.cn。换票失败一律回落旧的 DPAPI 文件读取
// （Windows 上仍可用）。
const mintCache = new Map();     // accountId -> { accessKey, baseUrl, expiresAtMs, at }
const mintInflight = new Map();  // accountId -> Promise
let lastMintError = '';

function enabled() {
  return process.env.DUMATE_QWENWORK_MAAS === '1';
}

/** Windows / WSL: 用 PowerShell 读 DPAPI OSCrypt key + 缓存文件，base64 回传。
 *  不落临时明文文件；不打印任何凭证内容。 */
function readWindowsCredentialFile() {
  const isWin = process.platform === 'win32';
  const isWsl = !isWin && process.platform === 'linux' && (() => {
    try { return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8')); } catch (e) { return false; }
  })();
  if (!isWin && !isWsl) return null;
  try {
    const ps = path.join(os.tmpdir(), 'd2a-maas-read.ps1');
    const script = [
      'Add-Type -AssemblyName System.Security',
      "$ErrorActionPreference='Stop'",
      "$statePath = [IO.Path]::Combine($env:APPDATA, 'QwenWorkCN', 'Local State')",
      "$ls = Get-Content -Raw $statePath | ConvertFrom-Json",
      '$blob = [Convert]::FromBase64String($ls.os_crypt.encrypted_key)',
      '$key = [Security.Cryptography.ProtectedData]::Unprotect($blob[5..($blob.Length-1)], $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
      "$cred = if ($env:DUMATE_QWENWORK_MAAS_CRED_WIN) { $env:DUMATE_QWENWORK_MAAS_CRED_WIN } elseif ($env:DUMATE_QWENWORK_MAAS_CRED) { $env:DUMATE_QWENWORK_MAAS_CRED } else { [IO.Path]::Combine($env:USERPROFILE, '.qwenworkcn', 'engine-maas-key.dat') }",
      '$raw = [IO.File]::ReadAllBytes($cred)',
      "$obj = @{ key = [Convert]::ToBase64String($key); raw = [Convert]::ToBase64String($raw) } | ConvertTo-Json -Compress",
      '[Console]::Out.Write($obj)',
    ].join('\n');
    fs.writeFileSync(ps, script, { encoding: 'utf8', mode: 0o600 });
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps], {
      encoding: 'utf8', timeout: 20000,
    });
    fs.rmSync(ps, { force: true });
    const start = out.indexOf('{');
    if (start < 0) return null;
    const obj = JSON.parse(out.slice(start));
    const key = Buffer.from(obj.key, 'base64');
    const raw = Buffer.from(obj.raw, 'base64');
    if (raw.length < 16 || String(raw.slice(0, 3)) !== 'v10') return null;
    const iv = raw.subarray(3, 15);
    const ct = raw.subarray(15);
    const { createDecipheriv } = require('crypto');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch (e) {
    return null;
  }
}

function loadCredential(force = false) {
  const now = Date.now();
  const fresh = cache && (cache.expiresAtMs === 0 || now < cache.expiresAtMs - 60000);
  if (fresh && !force) return cache;
  if (!force && now < negativeUntil) return null;
  // execFileSync 是同步的；同一进程内的并发请求不会真的重叠，但 meta()/status
  // 与请求可能在同一 tick 连续调用，仍用一个门防止重复起 PowerShell。
  if (loading) return fresh ? cache : null;
  loading = true;
  try {
    const json = readWindowsCredentialFile();
    if (!json || json.schemaVersion !== 2 || !json.credentials || typeof json.credentials !== 'object') {
      negativeUntil = Date.now() + NEG_TTL_MS;
      return null;
    }
    const values = Object.values(json.credentials).filter((c) => c && typeof c.accessKey === 'string' && c.accessKey);
    const cred = values.find((c) => !c.expiresAtMs || c.expiresAtMs > Date.now());
    if (!cred) {
      negativeUntil = Date.now() + NEG_TTL_MS;
      return null;
    }
    negativeUntil = 0;
    cache = {
      accessKey: cred.accessKey,
      expiresAtMs: cred.expiresAtMs || 0,
      baseUrl: typeof cred.baseUrl === 'string' && cred.baseUrl ? cred.baseUrl : DEFAULT_BASE,
    };
    return cache;
  } finally {
    loading = false;
  }
}

/**
 * 账号的 OAuth token 来源。MaaS 换票只需要 accessToken；账号池由 authStore 持有。
 * 失败返回 null（没账号时退回文件读取，Windows 上仍可用）。
 */
function accountForMint(deps = {}) {
  if (deps.account) return deps.account;
  try {
    const store = deps.authStore || require('./auth');
    return (store.preferred && store.preferred()) || null;
  } catch (e) {
    return null;
  }
}

/** 桌面客户端身份头（magpie-qwenwork 的 desktopHeaders；token 可选） */
function desktopHeaders(token) {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': constants.USER_AGENT,
    'X-Request-Id': crypto.randomUUID(),
    ...sign.clientHeaders(),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/** 一次 JSON POST（换票用，不是 SSE）。deps.post 仅供测试注入。 */
function postJson(url, body, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
      timeout: timeoutMs,
    }, (res) => {
      const { StringDecoder } = require('string_decoder');
      const dec = new StringDecoder('utf8');
      let buf = '';
      res.on('data', (x) => { buf += dec.write(x); });
      res.on('end', () => { buf += dec.end(); resolve({ status: res.statusCode, raw: buf }); });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('MaaS mint timeout')));
    req.write(body);
    req.end();
  });
}

function trimSlash(s) {
  return String(s || '').trim().replace(/\/+$/, '');
}

/** 换一次票。成功返回 {accessKey, baseUrl, expiresAtMs}，失败返回 null（原因进 lastMintError）。 */
async function mintOnce(account, deps = {}) {
  const token = account && (account.accessToken || account.token);
  if (!token) { lastMintError = '账号没有 accessToken'; return null; }
  const post = deps.post || postJson;
  const origin = deps.origin || MINT_ORIGIN;
  const url = `${trimSlash(origin)}${constants.MAAS_MINT_PATH}`;
  let res;
  try {
    res = await post(url, '{}', desktopHeaders(token), Number(deps.timeoutMs) > 0 ? deps.timeoutMs : 20000);
  } catch (e) {
    lastMintError = `换票失败: ${(e && e.message) || e}`;
    return null;
  }
  // **CN 网关实测返回 201**（2026-12-30 真机）：magpie 的 fetchJson 用 res.ok
  // （2xx 全收），这里不能只认 200，否则换票永远判失败、白回落 DPAPI。
  if (!res || res.status < 200 || res.status >= 300) {
    lastMintError = `换票 HTTP ${res ? res.status : 0}`;
    return null;
  }
  let j = null;
  try { j = JSON.parse(res.raw); } catch (e) { j = null; }
  const accessKey = String((j && j.access_token) || '').trim();
  const baseUrl = trimSlash(j && j.base_url);
  if (!accessKey) { lastMintError = '换票响应缺少 access_token'; return null; }
  const ttl = Number(j && j.ttl_ms) > 0 ? Number(j.ttl_ms) : constants.MAAS_MINT_TTL_MS;
  const expiresAtMs = Number(j && j.expires_at_ms) > 0 ? Number(j.expires_at_ms) : Date.now() + ttl;
  lastMintError = '';
  return { accessKey, baseUrl, expiresAtMs };
}

function mintKeyOf(account) {
  if (!account) return '';
  return String(account.id != null ? account.id : (account.uid || account.username || 'default'));
}

/**
 * 取账号当前的换票结果（内存缓存，过期前 5 分钟提前换；同一账号单飞）。
 * @returns {Promise<{accessKey,baseUrl,expiresAtMs}|null>}
 */
async function resolveMint(account, opts = {}) {
  if (!account) return null;
  const key = mintKeyOf(account);
  const now = opts.deps && opts.deps.now ? opts.deps.now() : Date.now();
  const cached = mintCache.get(key);
  if (!opts.force && cached && now < cached.expiresAtMs - constants.MAAS_MINT_REFRESH_BEFORE_MS) return cached;
  if (mintInflight.has(key)) return mintInflight.get(key);
  const deps = opts.deps || {};
  const task = (async () => {
    const r = await mintOnce(account, deps);
    if (r) {
      const v = { ...r, at: now };
      mintCache.set(key, v);
      return v;
    }
    mintCache.delete(key);
    return null;
  })();
  mintInflight.set(key, task);
  try {
    return await task;
  } finally {
    if (mintInflight.get(key) === task) mintInflight.delete(key);
  }
}

/**
 * 取本次请求要用的 MaaS 凭证：换票优先，失败回落旧 DPAPI 文件。
 * @returns {Promise<{accessKey,baseUrl,expiresAtMs,source}|null>}
 */
async function resolveCredential(opts = {}) {
  // 关闭时绝不碰凭证（也不换票）：调用方即便误调，行为与未启用时一致
  if (!enabled()) return null;
  const deps = opts.deps || {};
  const account = opts.account || accountForMint(deps);
  if (account && (account.accessToken || account.token)) {
    const m = await resolveMint(account, opts);
    if (m) {
      return {
        accessKey: m.accessKey,
        baseUrl: m.baseUrl ? `${m.baseUrl}/v1` : DEFAULT_BASE,
        expiresAtMs: m.expiresAtMs,
        source: 'mint',
      };
    }
  }
  if (opts.force) invalidate();
  const f = deps.loadFile ? deps.loadFile() : loadCredential(!!opts.force);
  if (!f || !f.accessKey) return null;
  return { ...f, source: 'file' };
}

/** 是否可用（不泄露凭证内容）。 */
function available() {
  if (!enabled()) return false;
  const f = loadCredential();
  if (f && f.accessKey) return true;
  // 跨平台路径：有账号 OAuth token 就能在首次请求时换票（mint 失败会回落文件）
  const a = accountForMint();
  return !!(a && (a.accessToken || a.token));
}

function invalidate() {
  cache = null;
  negativeUntil = 0; // 401/403 后允许立刻重读桌面端缓存
  mintCache.clear();  // 换票失败/被拒：丢弃缓存，下次请求重新换
}

function meta(deps = {}) {
  // 默认关时**不要**碰凭证：管理端每次 /status 都调 meta()，若在这里解密，
  // 未启用 MaaS 的部署也会被拖进 PowerShell + DPAPI 调用。
  if (!enabled()) return { enabled: false, available: false };
  // 换票结果的元数据（不含凭证内容）：排障时要知道当前走的是 mint 还是文件。
  // **先看 mint 缓存再看文件**——换过票的部署不该为了 /status 再起一次 PowerShell。
  const account = deps.account || accountForMint(deps);
  const minted = account ? mintCache.get(mintKeyOf(account)) : null;
  if (minted) {
    return {
      enabled: true, available: true, source: 'mint',
      keyPrefix: minted.accessKey.slice(0, 3), keyLength: minted.accessKey.length,
      expiresAtMs: minted.expiresAtMs, baseUrl: `${minted.baseUrl}/v1`,
      lastMintError,
    };
  }
  const f = deps.loadFile ? deps.loadFile() : loadCredential();
  if (!f) {
    return {
      enabled: true, available: !!(account && (account.accessToken || account.token)),
      source: account ? 'mint-pending' : 'none',
      lastMintError,
    };
  }
  return {
    enabled: enabled(), available: true, source: 'file',
    keyPrefix: f.accessKey.slice(0, 3), keyLength: f.accessKey.length,
    expiresAtMs: f.expiresAtMs, baseUrl: f.baseUrl,
    lastMintError,
  };
}

function normalizeModel(model) {
  const { resolveModelKey } = require('./chat');
  const resolved = resolveModelKey(String(model || '').replace(/^qwen\//, ''));
  // MaaS 只收原生名；免费档两个别名指向同一上游键。
  if (resolved === 'minimax3.1flash' || /^minimax/i.test(resolved)) return FREE_MODEL;
  return resolved;
}

function headers(ak) {
  return { Authorization: `Bearer ${ak}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' };
}

/** 单次 https POST；复用 qwenwork/chat 的 StringDecoder 纪律。 */
function post(url, body, hdrs, onChunk) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: { ...hdrs, 'Content-Length': Buffer.byteLength(body) }, timeout: TIMEOUT_MS,
    }, (res) => {
      let buf = '';
      const dec = new (require('string_decoder').StringDecoder)('utf8');
      const flush = (line) => {
        const t = line.trim();
        if (!t.startsWith('data:')) return;
        const raw = t.slice(5).trim();
        if (raw === '[DONE]') { if (onChunk) onChunk('[DONE]'); return; }
        if (onChunk) onChunk(raw);
      };
      res.on('data', (c) => {
        buf += dec.write(c);
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { flush(buf.slice(0, i)); buf = buf.slice(i + 1); }
      });
      res.on('end', () => {
        buf += dec.end();
        if (buf) flush(buf);
        resolve({ status: res.statusCode, headers: res.headers, raw: buf });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('MaaS upstream timeout')));
    req.write(body);
    req.end();
  });
}

function aggregate(payloads, model) {
  let content = '';
  let reasoning = '';
  let finish = 'stop';
  let usage = null;
  const toolCalls = [];
  for (const p of payloads) {
    let j; try { j = JSON.parse(p); } catch (e) { continue; }
    if (j.usage) usage = j.usage;
    for (const ch of j.choices || []) {
      const d = ch.delta || ch.message || {};
      if (d.content) content += d.content;
      if (d.reasoning_content) reasoning += d.reasoning_content;
      if (ch.finish_reason) finish = ch.finish_reason;
      for (const tc of d.tool_calls || []) {
        const idx = Number(tc.index) || 0;
        toolCalls[idx] = toolCalls[idx] || { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) toolCalls[idx].id = tc.id;
        if (tc.type) toolCalls[idx].type = tc.type;
        if (tc.function && tc.function.name) toolCalls[idx].function.name += tc.function.name;
        if (tc.function && tc.function.arguments) toolCalls[idx].function.arguments += tc.function.arguments;
      }
    }
  }
  const message = { role: 'assistant', content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls.filter(Boolean);
  return {
    id: '', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, finish_reason: finish, message }],
    ...(usage ? { usage } : {}),
  };
}

function parseError(raw, status) {
  try {
    const j = JSON.parse(raw);
    const msg = (j.error && j.error.message) || j.message || '';
    const err = new Error(`qwenwork maas ${status}: ${msg || 'upstream error'}`);
    err.statusCode = status;
    return err;
  } catch (e) {
    const err = new Error(`qwenwork maas ${status}`);
    err.statusCode = status;
    return err;
  }
}

/** 发对话请求。payload 已是 OpenAI chat 形状；返回聚合 chat.completion 或流式回调。 */
async function send(payload, onChunk, opts = {}) {
  const deps = opts.deps || {};
  // 凭证来源：换票优先（跨平台），失败回落旧 DPAPI 文件（Windows）。
  let cred = await resolveCredential({ account: opts.account, deps });
  if (!cred) {
    // 两条路都拿不到票：**回落应用链路**（与改动前 available()=false 时同效）。
    // 区别只在判定时机——以前是路由层判「MaaS 不可用」直接不选它，现在
    // 手上没票时才在 send 里兜，避免「启用 MaaS 后没票就整条通道 503」。
    // index.send 不会回调 maas.send（status() 才用 meta），没有递归风险。
    return require('./index').send(payload, onChunk, opts);
  }
  const body = { ...payload, model: normalizeModel(payload && payload.model) };
  // mapped_model 埋点：MaaS 链路下客户端名可能被别名改写，不报就落空。
  if (opts && typeof opts.onModel === 'function') {
    try { opts.onModel(body.model); } catch (e) { /* 上报失败不影响请求 */ }
  }
  // link 字段：请求日志据此区分主链路与 MaaS 备选链路。
  if (opts && typeof opts.onLink === 'function') {
    try { opts.onLink('maas'); } catch (e) { /* 上报失败不影响请求 */ }
  }
  // MaaS 直连不需要、也不认识应用链路的 chat_context/business/chat_task。
  // 网关发来的是干净 OpenAI chat 形状；这里白名单化避免把私有字段带过去。
  const clean = {
    model: body.model,
    messages: body.messages,
    stream: body.stream,
    // 预算字段：server.js 直连通道已按 qwenwork 档位钳过 max_tokens，不能丢。
    ...(body.max_tokens != null ? { max_tokens: body.max_tokens } : {}),
    ...(body.max_completion_tokens != null ? { max_completion_tokens: body.max_completion_tokens } : {}),
    ...(body.temperature != null ? { temperature: body.temperature } : {}),
    ...(body.top_p != null ? { top_p: body.top_p } : {}),
    ...(body.tools ? { tools: body.tools } : {}),
    ...(body.tool_choice ? { tool_choice: body.tool_choice } : {}),
    ...(body.response_format ? { response_format: body.response_format } : {}),
    ...(body.stream_options ? { stream_options: body.stream_options } : {}),
  };
  const stream = !!(payload && payload.stream);
  const frames = [];
  const chatPost = deps.postStream || post;
  const doPost = (cr) => chatPost(
    `${trimSlash(cr.baseUrl)}/chat/completions`,
    JSON.stringify(clean),
    headers(cr.accessKey),
    stream ? (inner) => { frames.push(inner); if (onChunk) onChunk(inner); } : null,
  );
  let res = await doPost(cred);
  // 401/403（票过期/被拒）：**重换一次并重试一次**（P1-⑥）。
  // 只在还没往下游写过帧时重试——已经吐过内容再发一遍会让客户端看到两段。
  if ((res.status === 401 || res.status === 403) && frames.length === 0) {
    invalidate();
    const retry = await resolveCredential({ account: opts.account, deps, force: true });
    if (retry && retry.accessKey !== cred.accessKey) {
      cred = retry;
      res = await doPost(cred);
    }
  }
  if (res.status === 401 || res.status === 403) {
    invalidate(); // 凭证被拒：下次请求重读缓存，不再拿坏 key 连打
    throw parseError(res.raw, res.status);
  }
  if (res.status >= 400) throw parseError(res.raw, res.status);
  if (stream) {
    // server.js 的流式分支会自己补 [DONE]。MaaS 已经发了就不要重复。
    // post() 已把 MaaS 自己发的 [DONE] 回调给 onChunk，server.js 也会再补一个；
    // 重复 [DONE] 对 OpenAI 客户端无害，但不额外制造。
    return { status: res.status, headers: res.headers, frames };
  }
  // 实测 MaaS 即使 stream=false 也回 SSE（text/event-stream）。按同样规则聚合。
  const payloads = [];
  for (const line of String(res.raw || '').split('\n')) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const inner = t.slice(5).trim();
    if (inner && inner !== '[DONE]') payloads.push(inner);
  }
  if (payloads.length) {
    return aggregate(payloads, body.model);
  }
  // stream=false 实测回 application/json。server.js 的 OpenAI 分支直接把这个
  // 对象送回客户端，所以必须返回标准 chat.completion 形状，不能包 {raw}。
  try {
    return JSON.parse(res.raw);
  } catch (e) {
    throw parseError(res.raw, res.status);
  }
}

/** 仅测试：清换票缓存 */
function _resetMint() {
  mintCache.clear();
  mintInflight.clear();
  lastMintError = '';
  cache = null;
  negativeUntil = 0;
}

module.exports = {
  enabled, available, meta, normalizeModel, send, invalidate, FREE_MODEL,
  // P1-⑥：换票入口（单测直接打这几只，生产只经 send/available/meta）
  resolveCredential, resolveMint, mintOnce, _resetMint,
  MINT_ORIGIN,
};
