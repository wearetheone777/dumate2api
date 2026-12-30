// src/qwenwork/login.js - 千问办公独立登录（OAuth Device Flow + PKCE）
//
// 这是「不再依赖官方客户端」的关键：客户端自己就是这么登录的（它的
// startDeviceFlow / pollDeviceToken，函数名在打包后未混淆），而我们能复现
// 整个流程——**取票端点不需要 Authorization**，持有 nonce + verifier 即可拿票。
//
// 流程：
//   1. 本地生成 PKCE（verifier + S256 challenge）与 nonce、machineId
//   2. 浏览器打开
//        https://gateway.qwenwork.cn/device/selectAccounts
//          ?challenge=<S256>&challenge_method=S256&nonce=<uuid>
//          &machine_id=<uuid>&client_id=<固定>&redirect_uri=qwenwork-cn://
//      → 302 到 https://qwenwork.cn/oauth2/auth（标准授权页），未登录再跳 /biz/signin
//   3. 授权结果由**服务端**记在 device flow 状态里，回调落
//      gateway.qwenwork.cn/oauth/callback —— 本机不需要监听端口
//   4. 轮询
//        https://gateway.qwenwork.cn/api/v1/deviceToken/poll
//          ?nonce=<uuid>&verifier=<pkce>&challenge_method=S256
//      pending → 404 {}；成功 → { device_token, refresh_token, expires_at, ... }
//
// 与 TRAE 的差别：TRAE 是「用户把回调地址粘回来」，这里是**服务端侧轮询**，
// 用户只需要完成浏览器里的登录，不必复制任何东西。
const crypto = require('crypto');
const https = require('https');
const { StringDecoder } = require('string_decoder');
const c = require('./constants');
const authStore = require('./auth');

// 进行中的登录。key 是 nonce。
//
// **只放进程内**：登录窗口只有 5 分钟，而发起 start 与轮询的必然是同一个
// 前端会话（管理端那一个进程）。落盘反而要处理跨进程清理与残留。
const pending = new Map();

const TICK_MS = 60000;

function sweep() {
  const now = Date.now();
  for (const [k, v] of pending) {
    if (now - v.at > c.DEVICE_FLOW_TIMEOUT_MS) pending.delete(k);
  }
}
const sweeper = setInterval(sweep, TICK_MS);
if (sweeper.unref) sweeper.unref(); // 不该拖住进程退出

/**
 * 客户端同款 PKCE：43~128 个 unreserved 字符，S256 后 base64url 去 padding。
 * 长度与字符集都要对——服务端会校验 challenge，不匹配直接 400。
 */
function generatePKCE() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const len = 43 + Math.floor(Math.random() * 86);
  const bytes = crypto.randomBytes(len);
  let verifier = '';
  for (let i = 0; i < len; i++) verifier += alphabet[bytes[i] % alphabet.length];
  const challenge = crypto.createHash('sha256').update(verifier).digest()
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { verifier, challenge };
}

/** 开一次登录：返回给用户打开的授权地址 */
function startFlow() {
  sweep();
  const { verifier, challenge } = generatePKCE();
  const nonce = crypto.randomUUID();
  // 每个账号一份机器码：它与 token 配套进 wasm 签名，共用会让服务端
  // 把两个账号关联到同一台设备（TRAE 那边就是按设备限流的）
  const machineId = authStore.genMachineId();

  const q = new URLSearchParams({
    challenge,
    challenge_method: 'S256',
    nonce,
    machine_id: machineId,
    client_id: c.OAUTH_CLIENT_ID,
    redirect_uri: c.OAUTH_REDIRECT_URI,
  });

  pending.set(nonce, { verifier, challenge, machineId, at: Date.now() });
  return {
    ok: true,
    url: `${c.GATEWAY}${c.DEVICE_SELECT_PATH}?${q.toString()}`,
    nonce,
    machineId,
    hint: '在浏览器里打开上面的地址并登录目标账号。登录完成后浏览器会跳到 qwenwork-cn://（打不开是正常的），凭证由服务端保存，这里点「完成」即可。',
  };
}

/** 查一次取票端点。取票时还没有账号，走全局默认代理（E 包收口补点） */
function fetchPoll(nonce, verifier) {
  return new Promise((resolve) => {
    let agent;
    try { agent = require('../proxy-agent').getAgentFor(null); } catch (e) {
      return resolve({ status: 0, data: null, raw: e.message });
    }
    const q = new URLSearchParams({ nonce, verifier, challenge_method: 'S256' });
    const req = https.request({
      hostname: new URL(c.GATEWAY).hostname,
      path: `${c.DEVICE_POLL_PATH}?${q.toString()}`,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': c.USER_AGENT,
        'X-Request-Id': crypto.randomUUID(),
      },
      timeout: 20000,
      ...(agent ? { agent } : {}),
    }, (res) => {
      let buf = '';
      const dec = new StringDecoder('utf8');
      res.on('data', (x) => { buf += dec.write(x); });
      res.on('end', () => {
        buf += dec.end();
        let data = null;
        try { data = JSON.parse(buf); } catch (e) { /* 非 JSON */ }
        resolve({ status: res.statusCode, data, raw: buf });
      });
    });
    req.on('error', (e) => resolve({ status: 0, data: null, raw: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, data: null, raw: 'timeout' }); });
    req.end();
  });
}

/**
 * 轮询一次。返回 { status: 'pending' | 'ok' | 'error', ... }。
 *
 * 只查一次、不做等待——等待交给调用方（前端定时轮询 / 命令行自己 sleep），
 * 这样管理端接口能在 1 秒内返回，而不是把 HTTP 请求挂 5 分钟。
 */
async function pollFlow(nonce) {
  const st = pending.get(String(nonce || ''));
  if (!st) return { status: 'error', error: '登录已失效或不存在，请重新发起' };
  if (Date.now() - st.at > c.DEVICE_FLOW_TIMEOUT_MS) {
    pending.delete(nonce);
    return { status: 'error', error: '登录超时（5 分钟），请重新发起' };
  }

  const r = await fetchPoll(nonce, st.verifier);
  if (r.status === 404) return { status: 'pending', waited: Date.now() - st.at };
  if (r.status !== 200) {
    return { status: 'error', error: `取票失败 HTTP ${r.status} ${String(r.raw || '').slice(0, 160)}` };
  }
  const d = r.data || {};
  const token = d.token || d.device_token;
  if (!token) return { status: 'pending', waited: Date.now() - st.at };

  // 服务端会回显 nonce / challenge。确实回显了才比对——字段缺失时硬判
  // 不等会把一次正常登录报成失败（本版本回不回显不确定）
  if (d.nonce !== undefined && d.nonce !== nonce) {
    return { status: 'error', error: 'device flow 绑定校验失败（nonce 不一致）' };
  }
  if (d.code_challenge !== undefined && d.code_challenge !== st.challenge) {
    return { status: 'error', error: 'device flow 绑定校验失败（challenge 不一致）' };
  }
  if (!d.refresh_token) {
    return { status: 'error', error: '取票响应里没有 refresh_token，该账号后续无法续期' };
  }

  pending.delete(nonce);
  return finish({
    accessToken: token,
    refreshToken: d.refresh_token,
    expiresAt: authStore.jwtExp(token) || (d.expires_at ? Date.parse(d.expires_at) : null),
    refreshExpiresAt: d.refresh_token_expires_at ? Date.parse(d.refresh_token_expires_at) : null,
    machineId: st.machineId,
  });
}

/** 落盘一个新账号（补用户信息后写进账号池） */
async function finish(rec) {
  const info = await authStore.fetchUserInfo({ accessToken: rec.accessToken }) || {};
  // 手机号单独问一次 identities（account-context 里只有占位邮箱）。
  // 失败不阻断——没有手机号只是认号麻烦点，账号本身照样能用。
  let phone = null;
  try { phone = await authStore.fetchPhone({ accessToken: rec.accessToken }); } catch (e) { /* 忽略 */ }
  const saved = authStore.upsert({
    ...rec,
    uid: info.uid || rec.uid || '',
    nickname: info.nickname || '',
    username: info.username || '',
    email: info.email || '',
    tier: info.tier || '',
    planId: info.planId || '',
    planName: info.planName || '',
    phone: (phone && phone.phone) || '',
    lastError: '',
    lastErrorAt: null,
  });
  if (!saved.uid) {
    // uid 是 wasm 签名的必需输入。没有它就发不出请求，存下来也是个废账号——
    // 不如现在就说清楚，而不是等第一次请求失败才暴露
    return {
      status: 'error',
      error: '取到了 token 但读不到账号信息（account-context 失败），无法建立可用账号',
    };
  }
  return { status: 'ok', account: authStore.list().find((a) => a.id === saved.id) };
}

/** 取消一次进行中的登录 */
function cancelFlow(nonce) {
  return pending.delete(String(nonce || ''));
}

// ---------------------------------------------------------------------------
// PAT（个人访问令牌）换票（P66 ①，2026-12-31）
//
// 价值：device flow 要求能在本机浏览器里完成授权；PAT 只要一段字符串——
// 适合无人值守部署、CI、以及「浏览器登录环境被风控」的场景。
//
// **端点与字段来源（已核实源码，未真机）**：VVVVVVVILK/QwenWork2API 的
// `internal/protocol/auth.go` → `ExchangePersonalAccessToken`：
//   POST {gateway}/api/v1/jobToken/exchange
//   Content-Type: application/json   body {"personal_token": "<PAT>"}
//   → 200 { token|access_token, refresh_token, user_id, expires_in, ... }
// 该实现用的是官方桌面客户端的整套 `X-QwenWork-*` 身份头；这里复用本仓
// **已被真机验证过**的登录头组合（UA + Login-Version + 客户端身份六件套），
// 若真机 403/400，第一嫌疑是这套头与它对不上（见 docs 的排查清单）。
// ---------------------------------------------------------------------------

/** PAT 登录用的请求头。PAT 本身**只在 body 里**，绝不进 URL/日志。 */
function patHeaders() {
  let client = {};
  try { client = require('./cosy-sign').clientHeaders(); } catch (e) { client = {}; }
  return {
    ...client,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': c.USER_AGENT,
    'X-Request-Id': crypto.randomUUID(),
    'Login-Version': c.LOGIN_VERSION,
  };
}

/** 错误文案脱敏：PAT 等同密码，任何路径下都不许出现在错误里（错误会进日志） */
function redact(text, secret) {
  const s = String(text == null ? '' : text);
  const pat = String(secret || '');
  return pat ? s.split(pat).join('***') : s;
}

/** 从响应体里取人类可读的原因（上游可能是 {code,message} 或 {error:{...}}） */
function reasonOf(data) {
  if (!data || typeof data !== 'object') return '';
  const pick = (v) => (v && typeof v === 'object' ? String(v.message || v.code || '') : String(v || ''));
  return String(pick(data.message) || pick(data.error) || pick(data.msg) || '').trim().slice(0, 160);
}

/**
 * 用 PAT 换一份可续期凭证并落盘（复用 device flow 的 `finish`：拉用户信息、
 * 补手机号、写账号池——登录后处理只此一份）。
 *
 * @param {string} personalToken 用户粘贴的 PAT
 * @param {object} [deps] 仅测试注入：{ request, finish, genMachineId, jwtExp, now }
 * @returns {Promise<{status:'ok', account:object} | {status:'error', error:string}>}
 */
async function exchangePat(personalToken, deps = {}) {
  const pat = String(personalToken == null ? '' : personalToken).trim();
  if (!pat) return { status: 'error', error: 'Personal Access Token（PAT）不能为空' };

  const requestJson = deps.request || authStore.requestJson;
  let agent = null;
  try { agent = require('../proxy-agent').getAgentFor(null); } catch (e) { /* 代理配置坏：按直连 */ }

  let r;
  try {
    r = await requestJson(
      c.PAT_EXCHANGE_PATH, 'POST', { personal_token: pat }, patHeaders(), 20000,
      agent ? { agent } : undefined,
    );
  } catch (e) {
    return { status: 'error', error: redact(`PAT 换取失败（网络异常）: ${e.message}`, pat) };
  }
  const status = Number(r && r.status) || 0;
  const data = r && r.data;
  if (!(status >= 200 && status < 300)) {
    if (status === 0) {
      return { status: 'error', error: redact(`PAT 换取失败（网络异常）: ${String((r && r.raw) || '')}`, pat) };
    }
    const why = reasonOf(data)
      || String((r && r.raw) || '').trim().slice(0, 160);
    return {
      status: 'error',
      error: redact(`PAT 换取失败 HTTP ${status}${why ? `：${why}` : ''}`, pat),
    };
  }
  if (!data || typeof data !== 'object') {
    return {
      status: 'error',
      error: redact(`PAT 响应不是合法 JSON：${String((r && r.raw) || '').trim().slice(0, 120)}`, pat),
    };
  }
  // 信封：有的实现把字段包一层 `data`
  const body = (data.data && typeof data.data === 'object') ? data.data : data;
  const token = String(body.token || body.access_token || body.device_token || '').trim();
  if (!token) {
    const why = reasonOf(body) || reasonOf(data);
    return {
      status: 'error',
      error: redact(`PAT 响应缺少有效的访问令牌${why ? `（${why}）` : ''}`, pat),
    };
  }
  // refresh_token 是**必需**的：`authStore.findUsable` 要求 access+refresh 双全，
  // 缺了它落盘就是一个永远选不中的废号（比现在说清楚更糟）。
  const refreshToken = String(body.refresh_token || body.refreshToken || '').trim();
  if (!refreshToken) {
    return {
      status: 'error',
      error: '换到了访问令牌，但响应里没有 refresh_token——该账号无法续期，未落盘',
    };
  }

  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  const jwtExp = deps.jwtExp || authStore.jwtExp;
  const expiresInMs = Number.isFinite(Number(body.expires_in)) && Number(body.expires_in) > 0
    ? Number(body.expires_in) * 1000 : null;
  const expAt = body.expires_at || body.expiresAt;
  const expMs = (typeof jwtExp === 'function' ? jwtExp(token) : null)
    || (expAt ? Date.parse(expAt) : null)
    || (expiresInMs ? now + expiresInMs : null);
  const refreshExpAt = body.refresh_token_expires_at || body.refreshTokenExpiresAt;
  const refreshExpMs = refreshExpAt ? Date.parse(refreshExpAt) : null;

  const genMachineId = deps.genMachineId
    || (typeof authStore.genMachineId === 'function' ? authStore.genMachineId : () => crypto.randomUUID());
  const finishFn = deps.finish || finish;
  const out = await finishFn({
    accessToken: token,
    refreshToken,
    machineId: genMachineId(),
    // 登录方式：排障时能回答「这个号是 PAT 来的还是浏览器授权来的」
    loginMethod: 'pat',
    ...(Number.isFinite(expMs) ? { expiresAt: expMs } : {}),
    ...(Number.isFinite(refreshExpMs) ? { refreshExpiresAt: refreshExpMs } : {}),
  });
  if (out && out.status === 'error') {
    return { ...out, error: redact(out.error, pat) };
  }
  return out;
}

module.exports = {
  startFlow, pollFlow, finish, cancelFlow, generatePKCE, pending,
  exchangePat, patHeaders,
};
