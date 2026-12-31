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
const http = require('http');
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

/**
 * 池选号开关（2026-12-30，P62 ①，**默认关**）。
 *
 * 开启后 MaaS 不再只用 `authStore.preferred()`，而是与 `index.send` 共用同一套
 * `filterCandidatesByKey` + `pickCandidate` + 池的冷却/熔断/故障转移——补上 P61
 * 登记的「Key 的 `account_allowlist` 在 MaaS 上不生效」缺口。关闭时行为与 P61
 * 逐字一致（只用一个 preferred 账号，连 `findUsable` 都不读）。
 */
function poolSelectionEnabled() {
  return /^(1|on|true|yes)$/i.test(String(process.env.DUMATE_QWENWORK_MAAS_POOL || '').trim());
}

/** 传输层按 URL 协议选（默认仍是 https；http 只用于本地桩/测试注入）。 */
function transportFor(u) {
  return u.protocol === 'http:' ? http : https;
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
    const req = transportFor(u).request({
      hostname: u.hostname,
      ...(u.port ? { port: u.port } : {}),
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

/**
 * 换一次票。成功返回 {accessKey, baseUrl, expiresAtMs, sessionId}，失败返回 null
 * （原因进 lastMintError）。
 *
 * **body 必须带 session_id**（2026-12-30，P61 ⑧-b）：它是「桌面会话」的标识，
 * 逐轮账单接口 `GET /user/billings/sessions/{session_id}/turns/{turn_id}/details`
 * 靠它定位。CN 真机实测：响应把请求里的 `session_id` **原样回显**（aiboujiang 的
 * `MaasSessionBroker.mint` 与 dd-luka 的 `maas.ts` 都这么用；后者甚至把
 * 「回显不一致」当错误）。不带也能换票（P60 就是这样），但账单就无从归属。
 */
async function mintOnce(account, deps = {}) {
  const token = account && (account.accessToken || account.token);
  if (!token) { lastMintError = '账号没有 accessToken'; return null; }
  const post = deps.post || postJson;
  const origin = deps.origin || MINT_ORIGIN;
  const url = `${trimSlash(origin)}${constants.MAAS_MINT_PATH}`;
  const requestedSessionId = String(deps.sessionId || '').trim() || crypto.randomUUID();
  let res;
  try {
    res = await post(url, JSON.stringify({ session_id: requestedSessionId }), desktopHeaders(token),
      Number(deps.timeoutMs) > 0 ? deps.timeoutMs : 20000);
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
  // 会话 id 以响应为准（实测回显；万一上游改写成别的 id，账单要按它查）
  const sessionId = String((j && j.session_id) || '').trim() || requestedSessionId;
  lastMintError = '';
  return { accessKey, baseUrl, expiresAtMs, sessionId };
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
        // 桌面会话 id：只有换票这条来源有，逐轮账单归因需要它
        sessionId: m.sessionId || '',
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

function deviceTypeOf(p = process.platform) {
  if (p === 'win32') return 'windows';
  if (p === 'darwin') return 'macos';
  if (p === 'linux') return 'linux';
  return 'unknown';
}

/**
 * MaaS 推理请求头。除 Authorization 外的四个 `x-mm-*` 头**不是装饰**：
 * 桌面端就是这么发的（aiboujiang 的 `buildMaasHeaders` / dd-luka 的 `maasHeaders`
 * 逐字段一致），其中 `x-mm-client-request-id` 就是逐轮账单里的 **turn_id**
 * ——不发它，`.../turns/{turn_id}/details` 无从来查那一轮的明细。
 */
function headers(cred, requestId) {
  const h = {
    Authorization: `Bearer ${cred.accessKey}`,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'x-mm-client-request-id': requestId,
    'x-mm-client-trace-id': crypto.randomUUID().replace(/-/g, ''),
    'x-mm-client-request-source': 'qwenwork_desktop',
    'x-mm-device-type': deviceTypeOf(),
  };
  if (cred.sessionId) h['x-session-id'] = cred.sessionId;
  return h;
}

// 透传字段（2026-12-30，P61 ⑦，对齐 aiboujiang 的 DIRECT_FORWARD_FIELDS）：
// 原先只放行 model/messages/stream/max_tokens/temperature/top_p/tools/tool_choice/
// response_format/stream_options——`reasoning_effort` 被静默吞掉，于是
// `qwen/pro@high` 在 MaaS 链路上永远是上游默认档；`stop` / 采样惩罚 / `seed` /
// `parallel_tool_calls` 同理。这里只**放行**，不改值。
const FORWARD_FIELDS = [
  'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'stop',
  'presence_penalty', 'frequency_penalty', 'seed', 'response_format',
  'parallel_tool_calls',
];

/** 图像归一 + 上限校验（P60 的 vision.js）：**必须在选号/请求之前**，超限 400 */
function prepareMessages(payload) {
  const vision = require('./vision');
  const norm = vision.normalize((payload && payload.messages) || []);
  vision.assertWithinLimits(norm.imageUrls);
  return norm.messages;
}

/**
 * 组装发往 MaaS 的请求体（纯函数，单测直接打）。
 *
 * 与 P60 的非法白名单相比补了四件事：
 *   1. `developer` 角色 → `system`（千问不认 developer，aiboujiang 同款改写）；
 *   2. 图像已由 `prepareMessages` 归一成 `image_url` part，这里原样带；
 *   3. `reasoning_effort`（含 `模型@档位` 后缀）；
 *   4. 流式时补 `stream_options: {include_usage:true}`——MaaS 只在显式要求时
 *      才在流尾给 usage，缺了它四条协议入口的 token 全是 0。
 */
function buildOutboundPayload(payload, opts = {}) {
  const src = payload || {};
  const messages = (Array.isArray(opts.messages) ? opts.messages : (src.messages || []))
    .map((m) => (m && m.role === 'developer' ? { ...m, role: 'system' } : m));
  const stream = !!src.stream;
  const out = { model: opts.model, messages, stream };
  for (const k of FORWARD_FIELDS) {
    if (src[k] != null) out[k] = src[k];
  }
  if (src.tools) out.tools = src.tools;
  if (src.tool_choice) out.tool_choice = src.tool_choice;
  // 档位：显式后缀优先（`模型@high`），其次 body 的 reasoning_effort
  const effort = opts.effort || src.reasoning_effort;
  if (effort) out.reasoning_effort = String(effort);
  if (stream) out.stream_options = src.stream_options || { include_usage: true };
  else if (src.stream_options) out.stream_options = src.stream_options;
  return out;
}

/** 单次 https POST；复用 qwenwork/chat 的 StringDecoder 纪律。 */
function post(url, body, hdrs, onChunk) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = transportFor(u).request({
      hostname: u.hostname, ...(u.port ? { port: u.port } : {}),
      path: u.pathname + u.search, method: 'POST',
      headers: { ...hdrs, 'Content-Length': Buffer.byteLength(body) }, timeout: TIMEOUT_MS,
    }, (res) => {
      let buf = '';
      // 非流式（onChunk=null）要拿到**整段原文**去聚合：流式逐行解析会把
      // `buf` 消费掉，若上游对 stream=false 仍回 SSE（实测有这种形态），
      // 结束时 buf 只剩尾巴、聚合直接失败（表现为「qwenwork maas 200」）。
      // 流式路径不保留全文——长流会把内存吃掉。
      const keepRaw = !onChunk;
      let rawAll = '';
      const dec = new (require('string_decoder').StringDecoder)('utf8');
      const flush = (line) => {
        const t = line.trim();
        if (!t.startsWith('data:')) return;
        const raw = t.slice(5).trim();
        if (raw === '[DONE]') { if (onChunk) onChunk('[DONE]'); return; }
        if (onChunk) onChunk(raw);
      };
      res.on('data', (c) => {
        const s = dec.write(c);
        buf += s;
        if (keepRaw) rawAll += s;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { flush(buf.slice(0, i)); buf = buf.slice(i + 1); }
      });
      res.on('end', () => {
        const tail = dec.end();
        buf += tail;
        if (keepRaw) rawAll += tail;
        if (buf) flush(buf);
        resolve({ status: res.statusCode, headers: res.headers, raw: keepRaw ? rawAll : buf });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('MaaS upstream timeout')));
    req.write(body);
    req.end();
  });
}

/**
 * 把 MaaS 的 SSE 帧聚合成一个 chat.completion（非流式出口）。
 *
 * tool_calls 的合并有三个必须处理好的形状（2026-12-30，P61 ⑦）：
 *   1. 流式增量：首帧 `index` + `id` + `name`，后续帧只有 `index` + 参数片段；
 *   2. 多工具：不同 `index` 是不同调用（旧实现按 `Number(tc.index) || 0`，
 *      **没有 index 的整轮 message 形状会被全部压进 index 0**，多工具并成一个）；
 *   3. 整包 message（上游偶尔在 SSE 里直接回完整 `tool_calls`，无 index）：
 *      按 `id` 归并，新 id 就开新槽。
 */
function aggregate(payloads, model) {
  let content = '';
  let reasoning = '';
  let finish = 'stop';
  let usage = null;
  let id = '';
  const calls = new Map(); // key: `i<n>`（有 index）/ `id<id>` / `n<m>`（兜底）
  const slotById = (tcId) => {
    for (const v of calls.values()) if (v.id === tcId) return v;
    return null;
  };
  for (const p of payloads) {
    let j; try { j = JSON.parse(p); } catch (e) { continue; }
    if (j.id) id = String(j.id);
    if (j.usage) usage = j.usage;
    for (const ch of j.choices || []) {
      const d = ch.delta || ch.message || {};
      if (d.content) content += d.content;
      if (d.reasoning_content) reasoning += d.reasoning_content;
      if (ch.finish_reason) finish = ch.finish_reason;
      for (const tc of d.tool_calls || []) {
        const hasIndex = tc.index != null && Number.isFinite(Number(tc.index));
        let key = '';
        let slot = null;
        if (hasIndex) {
          key = `i${Number(tc.index)}`;
          slot = calls.get(key) || null;
        } else if (tc.id) {
          slot = slotById(tc.id);
          key = slot ? null : `id${tc.id}`;
        }
        if (!slot) {
          if (!key) key = `n${calls.size}`;
          slot = { id: '', type: 'function', function: { name: '', arguments: '' } };
          calls.set(key, slot);
        }
        if (tc.id) slot.id = tc.id;
        if (tc.type) slot.type = tc.type;
        if (tc.function && tc.function.name) slot.function.name += tc.function.name;
        if (tc.function && tc.function.arguments) slot.function.arguments += tc.function.arguments;
      }
    }
  }
  const message = { role: 'assistant', content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (calls.size) message.tool_calls = [...calls.values()];
  return {
    id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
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

// 「这个账号拿不到票」的哨兵：单账号路径据此回落应用链路，池路径据此换号。
const NO_CRED = Symbol('maas-no-cred');
// 池选号每次请求最多试几个账号（与 index.send 的 MAX_ATTEMPTS 同值同源：
// 每次重试都要重新换票 + 发上游，无上限会把事件循环与额度一起拖垮）。
const POOL_MAX_ATTEMPTS = 3;

/**
 * 用**指定账号**跑一次完整请求（换票 → 请求 → 401 重换 → 出口形状）。
 *
 * 抽出来是为了让「单账号」（默认）与「池选号」（`DUMATE_QWENWORK_MAAS_POOL=1`）
 * 两条路径共用同一段请求执行，只有选号方式不同——避免两份实现漂移。
 * 拿不到票时返回 `NO_CRED`（而不是直接回落），由调用方决定是回落应用链路还是换号。
 */
async function sendWithAccount(account, ctx) {
  const { payload, onChunk, opts, deps, messages, model, spec } = ctx;
  // 凭证来源：换票优先（跨平台），失败回落旧 DPAPI 文件（Windows）。
  let cred = await resolveCredential({ account, deps });
  if (!cred) return NO_CRED;
  // 请求日志的账号列：**必须上报**——否则埋点里这条请求不知道花的谁的钱
  // （P61 顺带补上；池选号时这里报的是**本次实际选中**的账号）。
  if (account && opts && typeof opts.onAccount === 'function') {
    const name = account.nickname || account.uid || `账号 ${account.id}`;
    try { opts.onAccount(name, account.id); } catch (e) { /* 上报失败不影响请求 */ }
  }
  // mapped_model 埋点：MaaS 链路下客户端名可能被别名改写，不报就落空。
  if (opts && typeof opts.onModel === 'function') {
    try { opts.onModel(model); } catch (e) { /* 上报失败不影响请求 */ }
  }
  // link 字段：请求日志据此区分主链路与 MaaS 备选链路。
  if (opts && typeof opts.onLink === 'function') {
    try { opts.onLink('maas'); } catch (e) { /* 上报失败不影响请求 */ }
  }
  const outbound = buildOutboundPayload(payload, { model, effort: spec.effort, messages });
  const stream = !!outbound.stream;
  // turn_id：逐轮账单按它查明细（同一个 id 也发给上游做请求关联）
  const requestId = crypto.randomUUID();
  const frames = [];
  const chatPost = deps.postStream || post;
  // 下游是否已收到过帧：流式里上游中途断开时不能再换号重来（客户端会看到
  // 两段内容）。与 index.runOnce 的 `e.sent` 同语义，池选号靠它决定收不收手。
  let delivered = false;
  const doPost = (cr) => chatPost(
    `${trimSlash(cr.baseUrl)}/chat/completions`,
    JSON.stringify(outbound),
    headers(cr, requestId),
    stream ? (inner) => { frames.push(inner); delivered = true; if (onChunk) onChunk(inner); } : null,
  );
  // 逐轮账单归因（P61 ⑧-b）：异步、不阻塞响应、失败静默。只在换票来源
  // （有桌面会话 id）且不是免费档时做——免费档上游根本不出账单行。
  const scheduleBilling = (usedCred) => {
    try {
      if (!opts.reqId || !usedCred || usedCred.source !== 'mint' || !usedCred.sessionId) return;
      if (!account || !(account.accessToken || account.token)) return;
      if (model === FREE_MODEL || /minimax/i.test(model)) return;
      const turnBilling = require('./turn-billing');
      if (!turnBilling.enabled()) return;
      turnBilling.attributeTurn({
        account,
        reqId: opts.reqId,
        sessionId: usedCred.sessionId,
        turnId: requestId,
        model,
        startedAt: opts.startedAt,
        // 请求耗时在响应结束这一刻定下来（归因是几秒后的事，别让它去算）
        durationMs: opts.startedAt ? Date.now() - opts.startedAt : null,
        deps: deps.billing,
      }).catch(() => { /* 旁路观测：失败绝不冒到主请求 */ });
    } catch (e) { /* 旁路观测同上 */ }
  };
  let res;
  try {
    res = await doPost(cred);
  } catch (e) {
    if (delivered) e.sent = true;
    throw e;
  }
  // 401/403（票过期/被拒）：**重换一次并重试一次**（P1-⑥）。
  // 只在还没往下游写过帧时重试——已经吐过内容再发一遍会让客户端看到两段。
  if ((res.status === 401 || res.status === 403) && frames.length === 0) {
    invalidate();
    const retry = await resolveCredential({ account, deps, force: true });
    if (retry && retry.accessKey !== cred.accessKey) {
      cred = retry;
      try {
        res = await doPost(cred);
      } catch (e) {
        if (delivered) e.sent = true;
        throw e;
      }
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
    scheduleBilling(cred);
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
    scheduleBilling(cred);
    return aggregate(payloads, model);
  }
  // stream=false 实测回 application/json。server.js 的 OpenAI 分支直接把这个
  // 对象送回客户端，所以必须返回标准 chat.completion 形状，不能包 {raw}。
  try {
    const out = JSON.parse(res.raw);
    scheduleBilling(cred);
    return out;
  } catch (e) {
    throw parseError(res.raw, res.status);
  }
}

/**
 * 默认路径：只用 preferred / 显式指定的一个账号，但在换票前补两道只读闸门（P68）：
 *   1. Key 的 `account_allowlist` 不放行（含显式 `opts.account`）→ 回落应用链路；
 *   2. 非显式账号的默认 preferred 路径：账号在池里不可用（冷却/熔断/模型负缓存/
 *      凭证失效/禁用暂停/在途满）→ 回落应用链路，由应用链路按同一池状态选号。
 * 通过后仍只打这一个账号（不换号、不扩面）；结果按 sendPooled 同口径反馈池。
 */
async function sendSingle(ctx) {
  const { payload, onChunk, opts, deps, model } = ctx;
  const account = opts.account || accountForMint(deps);
  // 显式给了账号（单测/探针）：不进池选号、不受池冷却拦截（与 send 的分流取舍
  // 一致），但白名单仍约束——不能拿一个被 Key 排除的号去换票。
  const explicit = !!(opts.account || deps.account);
  const channelPool = require('../channel-pool');
  const fallbackToApp = () => require('./index').send(payload, onChunk, opts);
  if (account) {
    if (channelPool.hasAccountAllowlist(opts.key)
      && !channelPool.filterCandidatesByKey('qwenwork', [account], opts.key).length) {
      return fallbackToApp();
    }
    // 只读可用性判定：availability 不 acquire / 不 markPicked / 不写 sticky，
    // 探针也不会写型改池状态；判据与 pickCandidate 同源（白名单 + 冷却/熔断/
    // 模型负缓存/凭证失效/禁用暂停/在途帽）。
    if (!explicit
      && !channelPool.availability('qwenwork', [account], { model, key: opts.key }).usable) {
      return fallbackToApp();
    }
  }
  // 每日积分保护（默认关）：MaaS 只用账号池的 preferred，保护时同样要拦。
  // **被拦时回落应用链路**而不是直接 429——应用链路会在**全部**账号都被拦时
  // 才回 429，且它能换到别的号；MaaS 只是加速链路，不该比主链路更早放弃。
  if (!opts.probe && account) {
    const protect = require('./protect');
    if (protect.active()) {
      const g = await protect.guard([account], deps.protect || {});
      if (g.blocked.size) return fallbackToApp();
    }
  }
  let r;
  try {
    r = await sendWithAccount(account, ctx);
  } catch (e) {
    // 反馈池（P68）：与 sendPooled 同口径。只对**真实上游 HTTP 错误**（code > 0）
    // 喂池，探针不写型惩罚；换票失败/网络层（code 0）是 MaaS 链路自己的事，
    // 不连坐同池的主链路。显式账号不进池也不喂池。
    if (!explicit && account) {
      const code = Number(e.statusCode) || 0;
      if (!opts.probe && code > 0) {
        channelPool.noteError('qwenwork', account.id, { status: code, message: e.message, model });
        try {
          const { normalizeError } = require('../errtext');
          const store = deps.authStore || require('./auth');
          store.patch(account.id, { lastError: normalizeError(e.message) });
        } catch (e2) { /* 记不下不影响主流程 */ }
      }
    }
    throw e;
  }
  if (r === NO_CRED) {
    // 两条路都拿不到票：**回落应用链路**（与改动前 available()=false 时同效）。
    // 区别只在判定时机——以前是路由层判「MaaS 不可用」直接不选它，现在
    // 手上没票时才在 send 里兜，避免「启用 MaaS 后没票就整条通道 503」。
    // index.send 不会回调 maas.send（status() 才用 meta），没有递归风险。
    return fallbackToApp();
  }
  if (!explicit && account) {
    // 成功喂池：清熔断/软退避/防误杀计数，并清掉上次的 lastError 标记（同 sendPooled）
    channelPool.noteSuccess('qwenwork', account.id);
    if (account.lastError) {
      try {
        const store = deps.authStore || require('./auth');
        store.patch(account.id, { lastError: '' });
      } catch (e) { /* 清标记失败不影响请求结果 */ }
    }
  }
  return r;
}

/**
 * 池选号路径（`DUMATE_QWENWORK_MAAS_POOL=1`，默认关）。
 *
 * 选号**完全复用** `index.send` 的那一套（`filterCandidatesByKey` /
 * `pickCandidate` / `noteSuccess` / `noteError` / `release` / `sessionKeyFor` /
 * FEFO），不另写一份：白名单、冷却、熔断、粘性、在途帽因此自动与主链路一致。
 * 差别只在「用哪个号换票、发请求」——这里对每个候选调 `sendWithAccount`。
 */
async function sendPooled(ctx) {
  const { payload, onChunk, opts, deps, model } = ctx;
  const channelPool = require('../channel-pool');
  const cooldown = require('./cooldown');
  const index = require('./index');
  const { isThrottle } = require('../upstream-errors');
  const { normalizeError } = require('../errtext');
  const CHANNEL = 'qwenwork';
  const authStore = deps.authStore || require('./auth');

  const tried = new Set();
  const errors = [];
  let noAccountAv = null;
  let usable = channelPool.filterCandidatesByKey(CHANNEL, authStore.findUsable(), opts.key);
  if (!usable.length) {
    // 与 index.send 同口径：白名单挡空 → 403 权限约束；否则「没有账号」503。
    if (channelPool.hasAccountAllowlist(opts.key)) throw channelPool.accountAllowlistError(CHANNEL, opts.key);
    throw new Error('千问办公没有可用账号，请先添加一个');
  }
  // 每日积分保护：与 index.send 一样在选号前剔出被保护账号（`opts.probe` 跳过）。
  if (!opts.probe) {
    const protect = require('./protect');
    if (protect.active()) {
      const g = await protect.guard(usable, deps.protect || {});
      if (g.blocked.size) {
        usable = usable.filter((a) => !g.blocked.has(String(a.id)));
        if (!usable.length) {
          const e = protect.blockedError(g.blocked);
          e.noAccountDetails = [...g.blocked.entries()].map(([id, v]) => ({
            accountId: id, reason: v.reason, resetAtMs: v.resetAtMs,
          }));
          throw e;
        }
      }
    }
  }

  const sessionKey = channelPool.sessionKeyFor(payload, opts);
  const fefo = index.fefoUidSet();
  const pick = () => channelPool.pickCandidate(CHANNEL, usable, {
    exclude: tried, sessionKey, model, expiring: fefo, key: opts.key,
  });
  let sel = pick();
  if (!sel) {
    throw cooldown.attributeNoAccount(
      channelPool.availability(CHANNEL, usable, { model, key: opts.key }),
      usable.length,
    );
  }

  let noCredOnly = true;
  for (let i = 0; i < POOL_MAX_ATTEMPTS; i++) {
    const account = sel.account;
    const uid = sel.uid; // 本次尝试占用的池记录；finally 只放它
    tried.add(account.id);
    try {
      const r = await sendWithAccount(account, ctx);
      if (r === NO_CRED) {
        const e = new Error('MaaS 换票不可用（该账号拿不到票）');
        e.statusCode = 0;
        e.maasNoCred = true;
        throw e;
      }
      // 成功喂池：清熔断/软退避/防误杀计数（与 index.send 同口径）
      channelPool.noteSuccess(CHANNEL, account.id);
      if (account.lastError) {
        try { authStore.patch(account.id, { lastError: '' }); }
        catch (e) { /* 清标记失败不影响请求结果 */ }
      }
      return r;
    } catch (e) {
      const code = Number(e.statusCode) || 0;
      if (!e.maasNoCred) noCredOnly = false;
      // 探针（opts.probe）跳过写型惩罚——billing-check 是观测动作。
      // **只对真正的上游 HTTP 错误喂池**：换票失败 / 网络层错误（code 0）
      // 是 MaaS 这条链路自己的事，把它记到账号上会把**同池的应用链路**
      // 一起冷却（MaaS 只是加速链路，不该比主链路更早放弃）。
      if (!opts.probe && code > 0) {
        channelPool.noteError(CHANNEL, account.id, { status: code, message: e.message, model });
        try { authStore.patch(account.id, { lastError: normalizeError(e.message) }); }
        catch (e2) { /* 记不下不影响主流程 */ }
      }
      errors.push({
        account: account.nickname || account.uid || account.id,
        status: code || '-',
        error: e.message,
        throttled: isThrottle(e.message),
        quotaOrModel: index.isQuotaOrModel(code, e.message),
        noCred: !!e.maasNoCred,
      });
      // 流式已经吐过帧：再换号会让客户端输出两遍，立即收手。
      if (e.sent) throw e;
      if (!index.retryable(code, e.message)) throw e;
      sel = pick();
      if (!sel) {
        noAccountAv = channelPool.availability(CHANNEL, usable, { model, key: opts.key });
        break;
      }
    } finally {
      channelPool.release(uid);
    }
  }

  // 全部账号都只是「拿不到票」：与单账号路径同口径，回落应用链路
  // （应用链路自己会换票/refresh，不该让 MaaS 的票据问题把整条通道打死）。
  if (noCredOnly && errors.length) {
    return require('./index').send(payload, onChunk, opts);
  }
  throw index.summarizeAccountErrors(errors, usable, { model, key: opts.key }, noAccountAv);
}

/** 发对话请求。payload 已是 OpenAI chat 形状；返回聚合 chat.completion 或流式回调。 */
async function send(payload, onChunk, opts = {}) {
  const deps = opts.deps || {};
  // 图像归一 + 上限校验放最前：超限 400，**不碰凭证、不发上游**（P60 的
  // `vision.assertWithinLimits` 口径；P61 起 MaaS 链路也走这条校验）。
  const messages = prepareMessages(payload);
  // `模型@档位` 后缀：应用链路由 index.runOnce 剥，MaaS 链路要自己剥——
  // 否则档位在 MaaS 上永远是默认值（P0-3 的「四个协议一致生效」在这里断链）。
  const spec = require('./chat').resolveModelSpec(payload && payload.model);
  const model = normalizeModel(spec.model);
  const ctx = { payload, onChunk, opts, deps, messages, model, spec };
  // 池选号默认关；显式给了账号（单测/探针）时也不进池——保持单账号语义。
  if (poolSelectionEnabled() && !opts.account && !deps.account) return sendPooled(ctx);
  return sendSingle(ctx);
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
  enabled, poolSelectionEnabled, available, meta, normalizeModel, send, invalidate, FREE_MODEL,
  // P1-⑥：换票入口（单测直接打这几只，生产只经 send/available/meta）
  resolveCredential, resolveMint, mintOnce, _resetMint,
  // P61 ⑦：出站组装与聚合（纯函数，单测直接打；生产只经 send）
  prepareMessages, buildOutboundPayload, aggregate, headers, deviceTypeOf,
  MINT_ORIGIN,
};
