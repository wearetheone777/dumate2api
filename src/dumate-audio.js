// src/dumate-audio.js - 搭子 ASR（语音转写）协议模块（2026-12-17，P1-4 离线部分）
//
// 协议来源（调研 docs/GITHUB-DUMATE-RESEARCH-2026-12-17.md §4.8，来自
// 177911-juling/Juling-Router 与 beyondChang/Coffee-CLI 的 dumate_voice.rs，
// 同源实现交叉印证；**本仓尚未真机探针确认**）：
//
//   1. 会话票据  GET https://www.dumate.cn/api/dumate/system/sessionToken
//                （桌面 console 头：X-Dumate-Client-Type: desktop、dumate-version、
//                  X-Requested-With: XMLHttpRequest、桌面 UA、csrftoken）
//                → { bosSession: { accessKeyId, secretAccessKey, sessionToken,
//                                   endpoint, bucket, sessionUniqId } }
//   2. 上传 BOS  PUT https://{bucket}.{endpoint}/<sessionUniqId>/voice-<uuid>.wav
//                （BCE 风格 HMAC-SHA256 签名头：host / content-length /
//                  content-type / x-bce-date / x-bce-security-token + authorization）
//   3. 预签名 GET URL：同路径加 /v1/<key>，带 x-bce-security-token 与 authorization
//                查询参数 → 作为 speech_url
//   4. 识别      POST https://dumate-svc.baidu.com/gateway/rest/2.0/speech/
//                     publiccloudspeech/v1/asr/topspeed
//                headers: Authorization: Bearer <gateway token>、
//                         X-Dumate-Account-Id: global、
//                         X-Appbuilder-Dumate-Account-Id: bceAccountId
//                body: { speech_url, rate:16000, dev_pid:200001, cuid }
//                → { result: string | string[], error_code }
//   5. 输入约束：仅 audio/wav | audio/x-wav，16 kHz 单声道 PCM16，≤60 秒。
//
// 设计边界：
//   - 纯模块 + 可注入 `http` 传输，离线单测用固定向量锁定签名与 WAV 校验；
//   - **真机探针未做**：sessionToken 是否认现有网页 cookie 未验证，所以本模块
//     不在默认路径里启动无谓探测；只有显式调用 `transcribe()` 或管理端/测试
//     才会发出请求。
//   - 账号轮转 / 取 token / 喂池复用 web-pool（与 media.js 同口径），不另建
//     token 缓存。
'use strict';

const crypto = require('crypto');

const WEB_BASE = () => String(process.env.DUMATE_WEB_BASE || 'https://www.dumate.cn').replace(/\/+$/, '');
const GATEWAY_HOST = () => String(process.env.DUMATE_GATEWAY_HOST || 'dumate-svc.baidu.com');
const ASR_PATH = '/gateway/rest/2.0/speech/publiccloudspeech/v1/asr/topspeed';
const SESSION_TOKEN_PATH = '/api/dumate/system/sessionToken';
const DUMATE_VERSION = String(process.env.DUMATE_DESKTOP_VERSION || '1.0.100');
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) qianfan-desktop-app/1.0.100 Chrome/150.0.7871.114 Electron/43.1.1 Safari/537.36';
const MAX_WAV_BYTES = 60 * 32_000; // 16k * 2B * 60s（调研给的业务上限）
const MAX_WAV_DURATION_S = 60;
const DEFAULT_RATE = 16000;
const DEFAULT_DEV_PID = 200001;

// ---------------------------------------------------------------------------
// WAV 头校验（纯函数）
// ---------------------------------------------------------------------------

/**
 * 解析 WAV 头（PCM16 / 单声道 / 16kHz / ≤60s）。
 * 返回 { ok:true, sampleRate, channels, bitsPerSample, durationSec, dataBytes }
 * 或 { ok:false, code, error }（code 稳定，供调用方映射 415/400）。
 */
function validateWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) {
    return { ok: false, code: 'wav_too_short', error: '音频不是合法 WAV（长度不足 44 字节头）' };
  }
  if (buf.slice(0, 4).toString('ascii') !== 'RIFF' || buf.slice(8, 12).toString('ascii') !== 'WAVE') {
    return { ok: false, code: 'wav_bad_header', error: '仅支持 WAV（RIFF/WAVE 头缺失）' };
  }
  // 找 fmt 块与 data 块（块顺序按规范不应依赖，扫一遍块头）
  let pos = 12;
  let fmt = null;
  let dataBytes = null;
  while (pos + 8 <= buf.length) {
    const id = buf.slice(pos, pos + 4).toString('ascii');
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ' && body + 16 <= buf.length) {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      // data 块可能被截断：取实际可读字节
      dataBytes = Math.min(size, Math.max(0, buf.length - body));
      break;
    }
    pos = body + size + (size % 2);
    if (size === 0xffffffff) break; // 流式 WAV 的占位大小，后面没有下一块
  }
  if (!fmt) return { ok: false, code: 'wav_no_fmt', error: 'WAV 缺少 fmt 块' };
  if (fmt.audioFormat !== 1) {
    return { ok: false, code: 'wav_not_pcm', error: `仅支持 PCM WAV（audioFormat=${fmt.audioFormat}）` };
  }
  if (fmt.channels !== 1) {
    return { ok: false, code: 'wav_not_mono', error: `仅支持单声道（channels=${fmt.channels}），请转成 16k 单声道 PCM16 WAV` };
  }
  if (fmt.bitsPerSample !== 16) {
    return { ok: false, code: 'wav_not_pcm16', error: `仅支持 PCM16（bits=${fmt.bitsPerSample}）` };
  }
  if (fmt.sampleRate !== 16000) {
    return { ok: false, code: 'wav_bad_rate', error: `仅支持 16 kHz（sampleRate=${fmt.sampleRate}），请先重采样` };
  }
  if (!dataBytes || dataBytes < 2) {
    return { ok: false, code: 'wav_empty', error: 'WAV 没有音频数据（data 块为空）' };
  }
  const durationSec = dataBytes / (fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8));
  if (durationSec > MAX_WAV_DURATION_S + 0.05) {
    return { ok: false, code: 'wav_too_long', error: `音频 ${durationSec.toFixed(1)}s 超过 60 秒上限` };
  }
  if (dataBytes > MAX_WAV_BYTES) {
    return { ok: false, code: 'wav_too_large', error: `音频数据 ${dataBytes} 字节超过 60s 上限（${MAX_WAV_BYTES}B）` };
  }
  return {
    ok: true,
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitsPerSample: fmt.bitsPerSample,
    durationSec: Number(durationSec.toFixed(3)),
    dataBytes,
  };
}

// ---------------------------------------------------------------------------
// BCE 风格签名（纯函数，锁固定向量）
// ---------------------------------------------------------------------------

/** BCE date: UTC `YYYY-MM-DDTHH:mm:ssZ`（可注入 epoch，便于单测固定向量） */
function bceDate(now = Date.now()) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
}

/** 规范化请求头：小写键名前加 `bce-auth-` 前缀，按字典序用 `;` 连接签名字段 */
function canonicalSigningKey(fields) {
  return [...fields].map((f) => `bce-auth-${String(f).toLowerCase()}`).sort().join(';');
}

/**
 * BCE V1 风格 authorization（v1/{accessKey}/{timestamp}/{expiration:1800}/{signedHeaders}/{signature}）：
 *   authStringPrefix = "bce-auth-v1/{ak}/{timestamp}/{expiration}"
 *   signingKey       = HMAC-SHA256(secretKey, authStringPrefix)
 *   signature        = HMAC-SHA256(signingKey, canonicalRequest) 的 hex
 *   canonicalRequest = method + "\n" + canonicalURI + "\n" + canonicalQuery + "\n" + canonicalHeaders
 *   canonicalHeaders = 每个签名头 `lowercase(name):trim(urlEncode(value))` 按字典序用 `\n` 连接
 * 这是百度云 BCE 鉴权的公开算法（纯公开文档，不依赖社区逆向）；具体签哪些头由调用方传入。
 */
function bceAuthorization(params) {
  const {
    accessKeyId, secretAccessKey, method, path, query = '', headers = {},
    signedHeaders = [], timestamp = bceDate(), expirationSeconds = 1800,
    securityToken = '',
  } = params || {};
  if (!accessKeyId || !secretAccessKey) throw new Error('缺 accessKeyId / secretAccessKey');
  const m = String(method || 'GET').toUpperCase();
  const enc = (s) => encodeURIComponent(String(s));
  const normHeaders = {};
  for (const h of signedHeaders) {
    const lower = String(h).toLowerCase();
    const val = headers[lower] !== undefined ? headers[lower] : headers[h];
    if (val === undefined || val === null) continue;
    normHeaders[lower] = String(val).trim();
  }
  const host = normHeaders.host || '';
  const headersStr = Object.keys(normHeaders).sort()
    .map((k) => `${k}:${enc(normHeaders[k])}`).join('\n');
  const canonicalRequest = `${m}\n${path}\n${query || ''}\n${headersStr}`;
  const authPrefix = `bce-auth-v1/${accessKeyId}/${timestamp}/${expirationSeconds}`;
  const signingKey = crypto.createHmac('sha256', secretAccessKey).update(authPrefix).digest('hex');
  const signature = crypto.createHmac('sha256', signingKey).update(canonicalRequest).digest('hex');
  const signedKey = Object.keys(normHeaders).sort().join(';');
  const auth = `${authPrefix}/${signedKey}/${signature}`;
  return { authorization: auth, authorizationHeader: auth, signedKey, signature, timestamp, host };
}

/** 生成预签名 GET URL 的查询串：x-bce-date + x-bce-security-token + authorization */
function presignedGetQuery(params) {
  const auth = params.authorization || '';
  const q = [];
  if (params.timestamp) q.push(`x-bce-date=${encodeURIComponent(params.timestamp)}`);
  if (params.securityToken) q.push(`x-bce-security-token=${encodeURIComponent(params.securityToken)}`);
  if (auth) q.push(`authorization=${encodeURIComponent(auth)}`);
  return q.join('&');
}

// ---------------------------------------------------------------------------
// 解响应 / 传输（可注入，便于离线）
// ---------------------------------------------------------------------------

function defaultHttp(opts) {
  const https = require('https');
  const http = require('http');
  const lib = (opts.protocol === 'http:' ? http : https);
  return new Promise((resolve) => {
    const req = lib.request({
      hostname: opts.hostname, port: opts.port || undefined, path: opts.path, method: opts.method || 'GET',
      headers: opts.headers || {}, timeout: opts.timeout || 20000,
      ...(opts.agent ? { agent: opts.agent } : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers || {}, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: Buffer.from(e.message) }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, headers: {}, body: Buffer.from('timeout') }); });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** 从 sessionToken 响应里取 bosSession（包装层可能是 result/data/顶层），取不到返回 null */
function pickBosSession(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const looksLikeBos = (o) => !!(o && typeof o === 'object' && o.accessKeyId && o.secretAccessKey && o.sessionToken && o.endpoint && o.bucket);
  const tryObj = (o) => {
    if (!o || typeof o !== 'object') return null;
    // 2026-12-17 真机实测：返回是 `{code:0, success:true, result:{bucket, accessKeyId,
    // secretAccessKey, sessionToken, createTime, expiration, sessionUniqId, endpoint}}`
    // ——**没有 bosSession 包层**（调研里的 bosSession 是推测）。两种形状都认。
    if (looksLikeBos(o)) return o;
    const bs = o.bosSession || o.BosSession || o.bos_session;
    if (bs && typeof bs === 'object') return bs;
    return null;
  };
  return tryObj(payload)
    || tryObj(payload.result)
    || tryObj(payload.data)
    || null;
}

function pickGatewayResult(payload) {
  if (!payload || typeof payload !== 'object') return { errorCode: -1, message: '响应不是 JSON' };
  const inner = payload.result && typeof payload.result === 'object' ? payload.result : payload;
  const errorCode = Number(inner.error_code ?? payload.error_code ?? payload.err_no ?? 0);
  let result = inner.result !== undefined ? inner.result : payload.result;
  if (Array.isArray(result)) result = result.map((x) => String(x || '')).join('');
  if (typeof result !== 'string' && result && typeof result === 'object') {
    // 可能嵌套 {result:{result:"..."}} 或 {text}
    result = result.text !== undefined ? String(result.text) : '';
  }
  const message = String(inner.error_message || inner.message || payload.message || '').trim();
  return { errorCode: Number.isFinite(errorCode) ? errorCode : 0, text: String(result || ''), message };
}

function parseJsonBody(buf) {
  try { return JSON.parse(String(buf || '')); } catch (e) { return null; }
}

function pickDesktopHeaders(cookie, csrfToken, deviceId) {
  const h = {
    Cookie: cookie,
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Referer: `${WEB_BASE()}/`,
    Origin: WEB_BASE(),
    'User-Agent': DESKTOP_UA,
    'X-Dumate-Client-Type': 'desktop',
    'dumate-version': DUMATE_VERSION,
  };
  if (csrfToken) h.csrftoken = csrfToken;
  if (deviceId) h['X-Dumate-Device-Id'] = deviceId;
  return h;
}

function aesHeaderCookie(cookie, csrfToken, deviceId) {
  // 会话票据端点是否需要桌面头未实测——先按调研给的同款头集合发，调用方可覆盖
  return pickDesktopHeaders(cookie, csrfToken, deviceId);
}

/**
 * 取 BOS 会话票据。返回 { ok, bosSession, status, error }。
 * 只读 GET，不消耗对话额度。
 */
async function fetchSessionToken({ cookie, csrfToken = '', deviceId = '', agent = null, http = defaultHttp, timeout = 15000 } = {}) {
  if (!cookie) return { ok: false, error: '缺少账号 Cookie', status: 0 };
  let u;
  try { u = new URL(WEB_BASE() + SESSION_TOKEN_PATH); } catch (e) {
    return { ok: false, error: `sessionToken URL 非法: ${e.message}`, status: 0 };
  }
  const res = await http({
    hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search,
    method: 'GET', headers: aesHeaderCookie(cookie, csrfToken, deviceId),
    timeout, agent,
  });
  const payload = parseJsonBody(res.body);
  if (res.status !== 200) {
    const msg = (payload && (payload.message || payload.msg || payload.error)) || String(res.body || '').slice(0, 200);
    return { ok: false, status: res.status, error: `sessionToken 失败（HTTP ${res.status}）：${msg}` };
  }
  if (!payload) return { ok: false, status: res.status, error: 'sessionToken 响应不是 JSON' };
  // 业务信封码（如有）
  if (payload.code !== undefined && Number(payload.code) !== 0) {
    return { ok: false, status: res.status, code: Number(payload.code), error: payload.message || payload.msg || `sessionToken 业务错误 ${payload.code}` };
  }
  const bosSession = pickBosSession(payload);
  if (!bosSession || !bosSession.accessKeyId || !bosSession.secretAccessKey || !bosSession.sessionToken
    || !bosSession.endpoint || !bosSession.bucket) {
    return { ok: false, status: res.status, error: 'sessionToken 响应缺少 bosSession（accessKeyId/secretAccessKey/sessionToken/endpoint/bucket）' };
  }
  return { ok: true, bosSession, status: res.status };
}

/**
 * 上传 WAV 到 BOS。
 * 路径：`https://{bucket}.{endpoint}/{sessionUniqId}/voice-{uuid}.wav`（调研：prefix=sessionUniqId）。
 */
async function uploadToBos({ bosSession, wav, http = defaultHttp, agent = null, timeout = 30000, now = Date.now() }) {
  if (!bosSession) return { ok: false, error: '缺少 bosSession' };
  if (!Buffer.isBuffer(wav) || !wav.length) return { ok: false, error: '音频不能为空' };
  const endpoint = String(bosSession.endpoint || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const bucket = String(bosSession.bucket || '').replace(/^https?:\/\//, '').replace(/\.+$/, '');
  if (!endpoint || !bucket) return { ok: false, error: 'bosSession 缺少 endpoint 或 bucket' };
  const host = `${bucket}.${endpoint}`;
  const prefix = String(bosSession.sessionUniqId || 'voice').replace(/^\/+|\/+$/g, '');
  const key = `${prefix}/voice-${crypto.randomUUID()}.wav`;
  const path = `/${key}`;
  const timestamp = bceDate(now);
  const headers = {
    host,
    'content-type': 'audio/wav',
    'content-length': String(wav.length),
    'x-bce-date': timestamp,
    'x-bce-security-token': String(bosSession.sessionToken || ''),
  };
  const signed = bceAuthorization({
    accessKeyId: bosSession.accessKeyId,
    secretAccessKey: bosSession.secretAccessKey,
    method: 'PUT',
    path,
    query: '',
    headers,
    signedHeaders: ['host', 'content-type', 'content-length', 'x-bce-date', 'x-bce-security-token'],
    timestamp,
    securityToken: bosSession.sessionToken,
  });
  const sendHeaders = {
    Host: host,
    'Content-Type': 'audio/wav',
    'Content-Length': String(wav.length),
    'x-bce-date': timestamp,
    'x-bce-security-token': String(bosSession.sessionToken || ''),
    Authorization: signed.authorization,
  };
  const res = await http({
    hostname: host, path, method: 'PUT', headers: sendHeaders, body: wav, timeout, agent,
  });
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, status: res.status, error: `BOS 上传失败（HTTP ${res.status}）：${String(res.body || '').slice(0, 200)}` };
  }
  return { ok: true, host, key, path, etag: (res.headers && res.headers.etag) || '' };
}

/** 生成预签名 GET URL：同路径加 `/v1/<key>`（调研："different PUT and presigned GET paths"） */
function buildPresignedGetUrl({ bosSession, key, now = Date.now(), expires = 1800 }) {
  const endpoint = String(bosSession.endpoint || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const bucket = String(bosSession.bucket || '').replace(/^https?:\/\//, '').replace(/\.+$/, '');
  const host = `${bucket}.${endpoint}`;
  const timestamp = bceDate(now);
  const path = `/v1/${key}`;
  // 2026-12-17 真机实测（BOS 预签名 GET）：**只签 host**（规范头循环只含
  // host），查询串里带 x-bce-date + x-bce-security-token（并参与规范查询串）。
  // 把这两个当规范头一起签会 403 SignatureDoesNotMatch。
  const canonicalQuery = `x-bce-date=${encodeURIComponent(timestamp)}&x-bce-security-token=${encodeURIComponent(String(bosSession.sessionToken || ''))}`;
  const signed = bceAuthorization({
    accessKeyId: bosSession.accessKeyId,
    secretAccessKey: bosSession.secretAccessKey,
    method: 'GET',
    path,
    query: canonicalQuery,
    headers: { host },
    signedHeaders: ['host'],
    timestamp,
    expirationSeconds: expires,
    securityToken: bosSession.sessionToken,
  });
  const q = presignedGetQuery({
    timestamp,
    securityToken: bosSession.sessionToken,
    authorization: signed.authorization,
  });
  return `https://${host}${path}?${q}`;
}

/**
 * 调 topspeed ASR。body：{ speech_url, rate, dev_pid, cuid }。
 * headers：Bearer gateway token + X-Dumate-Account-Id: global +
 *          X-Appbuilder-Dumate-Account-Id: bceAccountId。
 */
async function recognize({ gatewayToken, speechUrl, accountId = '', rate = DEFAULT_RATE, devPid = DEFAULT_DEV_PID,
  cuid = crypto.randomUUID(), http = defaultHttp, agent = null, timeout = 60000 } = {}) {
  if (!gatewayToken) return { ok: false, error: '缺少 gateway token' };
  if (!speechUrl) return { ok: false, error: '缺少 speech_url' };
  const headers = {
    Authorization: `Bearer ${gatewayToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Dumate-Account-Id': 'global',
    ...(accountId ? { 'X-Appbuilder-Dumate-Account-Id': String(accountId) } : {}),
  };
  const payload = JSON.stringify({ speech_url: speechUrl, rate, dev_pid: devPid, cuid });
  const res = await http({
    hostname: GATEWAY_HOST(), path: ASR_PATH, method: 'POST', headers,
    body: Buffer.from(payload), timeout, agent,
  });
  const j = parseJsonBody(res.body);
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, status: res.status, error: `ASR 失败（HTTP ${res.status}）：${String(res.body || '').slice(0, 200)}` };
  }
  const parsed = pickGatewayResult(j);
  if (parsed.errorCode !== 0) {
    return { ok: false, status: res.status, errorCode: parsed.errorCode, error: parsed.message || `ASR error_code=${parsed.errorCode}` };
  }
  return { ok: true, text: parsed.text, status: res.status };
}

/**
 * 端到端：sessionToken → BOS 上传 → 预签名 URL → topspeed 识别。
 * 传输与 token 获取均可注入，供离线单测 / 真机探针复用。
 * @param {{cookie:string, gatewayToken?:string, accountId?:string, wav:Buffer,
 *          csrfToken?:string, deviceId?:string, agent?:object, http?:Function}} p
 */
async function transcribe(p = {}) {
  const http = p.http || defaultHttp;
  const wav = p.wav;
  const v = validateWav(wav);
  if (!v.ok) return { ok: false, statusCode: 415, code: v.code, error: v.error };
  const startedAt = Date.now();
  const sess = await fetchSessionToken({
    cookie: p.cookie, csrfToken: p.csrfToken || '', deviceId: p.deviceId || '',
    agent: p.agent, http,
  });
  if (!sess.ok) return { ok: false, statusCode: sess.status === 401 ? 401 : 502, error: sess.error };
  const up = await uploadToBos({
    bosSession: sess.bosSession, wav, http, agent: p.agent, now: p.now,
  });
  if (!up.ok) return { ok: false, statusCode: 502, error: up.error };
  const speechUrl = buildPresignedGetUrl({ bosSession: sess.bosSession, key: up.key, now: p.now });
  let gatewayToken = p.gatewayToken || '';
  if (!gatewayToken) {
    try {
      const webPool = require('./web-pool');
      const t = await webPool.getToken({ id: p.accountId ? Number(p.accountId) : 0, cookie: p.cookie }, false, p.agent || null);
      if (!t || !t.ok) return { ok: false, statusCode: 401, error: (t && t.error) || '取 gateway token 失败' };
      gatewayToken = t.token;
    } catch (e) {
      return { ok: false, statusCode: 502, error: `取 gateway token 异常: ${e.message}` };
    }
  }
  const rec = await recognize({
    gatewayToken, speechUrl, accountId: p.accountId || '',
    http, agent: p.agent,
    cuid: p.cuid || crypto.randomUUID(),
  });
  if (!rec.ok) return { ok: false, statusCode: rec.status === 401 ? 401 : 502, error: rec.error, errorCode: rec.errorCode };
  return {
    ok: true,
    text: rec.text,
    durationSec: v.durationSec,
    ms: Date.now() - startedAt,
    bos: { host: up.host, key: up.key },
  };
}

module.exports = {
  WEB_BASE,
  GATEWAY_HOST,
  ASR_PATH,
  SESSION_TOKEN_PATH,
  DESKTOP_UA,
  DUMATE_VERSION,
  MAX_WAV_BYTES,
  MAX_WAV_DURATION_S,
  DEFAULT_RATE,
  DEFAULT_DEV_PID,
  validateWav,
  bceDate,
  canonicalSigningKey,
  bceAuthorization,
  presignedGetQuery,
  pickBosSession,
  pickGatewayResult,
  fetchSessionToken,
  uploadToBos,
  buildPresignedGetUrl,
  recognize,
  transcribe,
  defaultHttp,
};
