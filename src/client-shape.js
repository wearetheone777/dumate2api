// src/client-shape.js - 搭子出站请求头形状（2026-12-17，P1-1 离线脚手架）
//
// 两套形状都在社区被真机跑通：
//   web（**默认**，本仓 2026-10 起长期 200）：
//     X-Dumate-Client-Type: web + X-Dumate-Account-Id: global
//   official（striver8 / MYCF711 / nircikt 三仓 2026-12 真机 200，本仓待 A/B 探针裁决）：
//     官方聊天 UA + per-account X-Dumate-Account-Id/X-Appbuilder-Dumate-Account-Id
//     + X-Dumate-Prd-Source: personal + 每次尝试新 X-Dumate-Request-Id
//     + Baggage + Traceparent + 设备头 X-Dumate-Device-Id（每账号虚拟设备）
//     + 可选 X-Dumate-Session-Id（进站客户端头优先，否则本仓 session_key）
//
// 开关 DUMATE_CLIENT_SHAPE=web|official，**2026-12-17 真机 A/B 探针后默认 official**：
//   · 同一账号 model-text 两种形状都 200（两个账号各验）；
//   · official 解锁 ernie-v55-flash-preview / doubao-seed-2-1-lite（web 形状
//     400 required headers invalid → official 200），minimax-m4/glm-54 从 400
//     变 403 model_access_denied（通过头校验、账号无权限）。
// 任何问题可设 DUMATE_CLIENT_SHAPE=web 一键退回旧形状。每次调用现读变量。
// 设备 ID：默认仍是每账号随机 GUID → HMAC-SHA256(key=GUID, msg="qianfan") →
// `1|windows.<64hex>`，首次生成后经 accounts.ensureDeviceId 落盘（0600 原子写），
// 账号之间互不共享，不用真实 MachineGuid（隐私/可移植，也不引入官方 addon）。
// 2026-12-30（P51 / G6）起可选真实来源（`DUMATE_DEVICE_ID` / 桌面
// `device_id.json`，见 src/dumate-device.js）：真实值**整机共享、不落账号库**，
// 未配置时本文件行为逐字不变。
'use strict';

const crypto = require('crypto');
const dumateDevice = require('./dumate-device');

const OFFICIAL_CHAT_UA = 'Go-http-client/1.1 ai-sdk/provider-utils/3.0.20 runtime/bun/1.3.14 DumateApp/1.0.100.585';
const DEVICE_HEADER = 'X-Dumate-Device-Id';
const DEVICE_ID_RE = /^1\|windows\.[0-9a-f]{64}$/;
// 允许直接进 header 的安全短键（本仓 session_key 形如 `m:<20 hex>`）
const SESSION_SAFE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** 当前生效的请求头形状：显式 'web' 才走旧 web 形状，未设/其余一律 official */
function clientShape(value) {
  const raw = value !== undefined ? value : process.env.DUMATE_CLIENT_SHAPE;
  return String(raw || '').trim().toLowerCase() === 'web' ? 'web' : 'official';
}

/** 纯算法：guid → `1|windows.<hex(HMAC-SHA256(key=guid, msg="qianfan"))>` */
function deriveDeviceIdFromGuid(guid) {
  const g = String(guid == null ? '' : guid).trim();
  if (!g) throw new Error('guid 不能为空');
  return `1|windows.${crypto.createHmac('sha256', g).update('qianfan').digest('hex')}`;
}

const memDevices = new Map();

/**
 * 取账号设备 ID。优先级：
 *   1. 真实来源（`DUMATE_DEVICE_ID` → `DUMATE_DEVICE_ID_FILE`，见 dumate-device.js）
 *      ——整机共享，直接返回、**不写 account.deviceId、不落账号库**；
 *   2. 账号记录上已持久化的虚拟 ID；
 *   3. 让 accounts 在文件锁内生成并落盘；
 *   4. 账号不在库里（合成对象/测试）退化为进程内缓存（同一对象键稳定复用）。
 */
function ensureDeviceId(account) {
  if (!account || typeof account !== 'object') return '';
  const real = dumateDevice.realDeviceId();
  if (real) return real;
  if (DEVICE_ID_RE.test(String(account.deviceId || ''))) return account.deviceId;
  if (account.id != null) {
    try {
      const accounts = require('./accounts');
      const id = accounts.ensureDeviceId(account.id);
      if (id && DEVICE_ID_RE.test(id)) { account.deviceId = id; return id; }
    } catch (e) { /* 持久化失败降级进程内缓存，不阻断请求 */ }
  }
  const key = account.id != null
    ? `id:${account.id}`
    : `obj:${account.uid || account.name || account.cookie || 'anon'}`;
  if (memDevices.has(key)) {
    account.deviceId = memDevices.get(key);
    return account.deviceId;
  }
  const id = deriveDeviceIdFromGuid(crypto.randomUUID());
  memDevices.set(key, id);
  account.deviceId = id;
  return id;
}

/**
 * 账号身份（官方 X-Dumate-Account-Id）：**cookie 的 bce-login-accountid 优先**
 * ——实测它与 user/info 的 bceAccountId 同值；记录上的旧 uid 可能是旧版
 * userInfo 从 userId 落下的 UUID（实测两个存量账号都不等），不能当官方账号 ID。
 */
function accountIdOf(account) {
  if (!account) return '';
  try {
    const c = require('./cookie').parseCookieMap(account.cookie || '');
    const cid = String(c['bce-login-accountid'] || '').trim();
    if (cid) return cid;
  } catch (e) { /* 退回 uid */ }
  return String(account.uid || '').trim();
}

/**
 * 会话归并 ID：进站客户端自带的 x-dumate-session-id 优先，其次本仓 session_key。
 * 只放安全短键/hash——本仓 session_key 本身是 sha1 短摘要；非法或过长再哈希截断，
 * 绝不把原始 system/user 文本送上游。
 */
function sessionIdOf(opts = {}) {
  const raw = String(opts.clientSessionId || opts.sessionKey || '').trim();
  if (!raw) return '';
  if (SESSION_SAFE_RE.test(raw)) return raw;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

/**
 * 唯一的搭子聊天出站头构造点（callModel 与 streamOnce 共用）。
 * 每次调用生成新的 request-id / traceparent（重试不复用——社区 0.3.12 实测复用
 * 会被上游当重复请求去重）；web 形状保持既有头不变。
 *
 * @param {object} account 账号记录（含 uid/cookie/deviceId 可选）
 * @param {{sessionKey?:string, clientSessionId?:string, shape?:string,
 *          requestId?:string, traceId?:string, spanId?:string, accountId?:string}} [opts]
 */
function dumateChatHeaders(account, opts = {}) {
  if (clientShape(opts.shape) !== 'official') {
    return {
      'X-Dumate-Client-Type': 'web',
      'X-Dumate-Account-Id': 'global',
    };
  }
  const accountId = String(opts.accountId || accountIdOf(account) || '').trim();
  const requestId = opts.requestId || crypto.randomUUID();
  const traceId = opts.traceId || crypto.randomBytes(16).toString('hex');
  const spanId = opts.spanId || crypto.randomBytes(8).toString('hex');
  const sessionId = sessionIdOf(opts);
  const deviceId = ensureDeviceId(account);
  const headers = {
    'User-Agent': OFFICIAL_CHAT_UA,
    'X-Dumate-Prd-Source': 'personal',
    'X-Dumate-Request-Id': requestId,
    Traceparent: `00-${traceId}-${spanId}-01`,
  };
  if (accountId) {
    headers['X-Dumate-Account-Id'] = accountId;
    headers['X-Appbuilder-Dumate-Account-Id'] = accountId;
  }
  if (deviceId) headers[DEVICE_HEADER] = deviceId;
  if (sessionId) headers['X-Dumate-Session-Id'] = sessionId;
  const baggage = [`dumate.request_id=${requestId}`];
  if (sessionId) baggage.push(`dumate.session_id=${sessionId}`);
  if (accountId) baggage.push(`dumate.uid=${accountId}`);
  headers.Baggage = baggage.join(',');
  return headers;
}

module.exports = {
  OFFICIAL_CHAT_UA,
  DEVICE_HEADER,
  DEVICE_ID_RE,
  clientShape,
  deriveDeviceIdFromGuid,
  ensureDeviceId,
  accountIdOf,
  sessionIdOf,
  dumateChatHeaders,
};
