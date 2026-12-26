// src/protocol-error.js - 协议错误封套的共享小工具（Google 状态映射 / 路径判据）
//
// P6-D 起 9080/9084 共用：413/502/上游失败/未知 Google 路径的 Google 错误封套
// 必须是 { error: { code, message, status } }，status 按 HTTP 状态码映射——
// Gemini SDK 按它决定重试（UNAVAILABLE / RESOURCE_EXHAUSTED 重试，INVALID_ARGUMENT 不重试）。
// 鉴权失败（401/403/429）在 Google 路径的既有 OpenAI 形状不在这里改（P5 回归锁住）。
'use strict';

const GOOGLE_ERROR_STATUS = {
  400: 'INVALID_ARGUMENT',
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  413: 'INVALID_ARGUMENT',
  429: 'RESOURCE_EXHAUSTED',
  503: 'UNAVAILABLE',
};

function googleErrorStatus(status) {
  const code = Number(status) || 500;
  return GOOGLE_ERROR_STATUS[code] || (code >= 500 ? 'UNAVAILABLE' : 'UNKNOWN');
}

function googleErrorBody(status, message, source) {
  const code = Number(status) || 500;
  const err = { code, message: String(message || '').slice(0, 500), status: googleErrorStatus(code) };
  // 429 的来源标记（issue #35）：Google 形状的 error 键集合被契约矩阵锁死
  // （code/message/status），来源**只**在 429 时追加，非 429 不引入新键。
  if (code === 429 && RATE_LIMIT_SOURCES.includes(source) && source) err.source = source;
  return { error: err };
}

function isGooglePath(url) {
  return /^\/v1beta(?::|\/|$)/.test(String(url || ''));
}

// P7-D：网关自身错误（鉴权失败 / 暂停 / 未命中 / 兜底 500）的协议封套判据。
// 9080 sendGatewayError 与 9084 sendProtocolError 共用这一份，避免各自漂移：
//   - Anthropic 路径（wantsAnthropicErrorShape）→ {type:'error',error:{type,message,...}}
//   - Google 路径且状态不是 401/403/429（P5 锁定的鉴权形状保持 OpenAI 不动）→ Google 封套
//   - 其余 → OpenAI 形状 {error:{message,type,...}}（oaiType 缺省规则与原实现一致）
const { anthErrorType, wantsAnthropicErrorShape } = require('./anthropic-error');

function gatewayErrorBody(req, url, status, opts = {}) {
  const code = Number(status) || 500;
  const message = opts.message;
  // 429 的来源标记（issue #35）：本网关闸门（Key 配额等）主动发的 429 标
  // 'gateway'，让客户端与日志能与「上游来的 429」区分开。
  const src = rateLimitSourceField(code, opts.source);
  if (wantsAnthropicErrorShape(req, url)) {
    return {
      status: code,
      body: {
        type: 'error',
        error: {
          type: anthErrorType(code, message),
          message,
          ...(opts.code ? { code: opts.code } : {}),
          ...src,
          ...(opts.extra || {}),
        },
      },
    };
  }
  if (isGooglePath(url) && code !== 401 && code !== 403 && code !== 429) {
    return { status: code, body: googleErrorBody(code, message) };
  }
  const oaiType = opts.oaiType
    || (code === 429 ? 'rate_limit_error' : (code === 401 || code === 403 ? 'authentication_error' : 'api_error'));
  return {
    status: code,
    body: {
      error: {
        message,
        type: oaiType,
        ...(opts.code ? { code: opts.code } : {}),
        ...src,
        ...(opts.extra || {}),
      },
    },
  };
}


// P9-A：路由组全成员不可用（resolveWithGroup 返回 errorStatus 503，暂时性故障）
// 的错误封套。复用 gatewayErrorBody 的服务端错误类型——OpenAI 5xx→api_error、
// Google 503→UNAVAILABLE、Anthropic→anthErrorType(503)（api_error），不再误用
// 客户端错误类型 invalid_request_error / INVALID_ARGUMENT（按 type/status 分流
// 的客户端会把暂时性不可用当成请求本身有问题）。
function routeGroupErrorBody(req, url, message) {
  const msg = String(message || '').slice(0, 500);
  if (wantsAnthropicErrorShape(req, url)) {
    // P19-1：Anthropic 分支补稳定 code（OpenAI 分支的 code 是历史契约里的数字 503，
    // 不改；Anthropic 侧没有数字 code，字符串 code 才是机器可判的那一位）。
    return { type: 'error', error: { type: anthErrorType(503, msg), message: msg, code: 'route_group_unavailable' } };
  }
  if (isGooglePath(url)) {
    return googleErrorBody(503, msg);
  }
  return { error: { message: msg, type: 'api_error', code: 503 } };
}


// P13-2：上游失败（429 限流 / 5xx / 上游业务失败）的跨入口统一封套。
// 同一类失败在 9080/9084、三协议下都要有稳定 code（rate_limit_exceeded /
// upstream_error）与可读 message；429 的 Retry-After 由 retryAfterHeaders 从
// 上游给的 retryAfterMs 换算，客户端才能按服务端说的时长退避。
function upstreamFailureCode(status) {
  const n = Number(status) || 0;
  if (n === 429) return 'rate_limit_exceeded';
  // P19-2：鉴权类失败必须有**独立**的 code。旧实现与真 5xx 一样回 upstream_error，
  // 客户端只能靠 HTTP 状态猜；而直连通道把「凭证被吊销」压在 401/403 上时，
  // 一个 code 就把「重试无用、要重新登录」和「上游抖一下、重试有效」混成同一件事。
  if (n === 401 || n === 403) return 'auth_error';
  return 'upstream_error';
}

// ---------------------------------------------------------------------------
// 429 的**来源**标记（2026-12-27，issue #35）。
//
// 用户报「dumate 只能发一条消息，然后就 429」。离线可复现的机制是：第一次
// 请求撞上游 429 → 账号进本地软冷却 → 第二次请求**根本没出网**，被本网关的
// 「全池软冷却短路」挡成 429。两次 429 的响应体形状完全相同（type/code 一致），
// 请求日志里也都记 `error:'upstream_error'`——用户和排障的人都分不清「是上游
// 限我」还是「是我自己拦的」。
//
// 判据只有两个值，语义固定：
//   'upstream' —— 429 的条件来自上游响应（HTTP 429、上游错误体、上游限流信封）。
//                 我们只是透传或翻译成协议封套。
//   'gateway'  —— 429 由本网关闸门生成，本次请求**没有**收到上游 429：
//                 全池软冷却短路、Key 每日配额超限、直连通道池选号失败。
//
// 只给 429 加这个字段（其它状态码不引入新字段，避免无谓扩大形状面）；
// 上游错误体**原样透传**的分支（P13-2 口径）不动体，来源改由响应头
// `X-Dumate-Rate-Limit-Source` 与埋点字段表达。
const RATE_LIMIT_SOURCES = ['upstream', 'gateway'];

/** 429 封套里要不要带 source 字段（非 429 恒 false，字段不出现） */
function rateLimitSourceField(status, source) {
  if (Number(status) !== 429) return {};
  return (RATE_LIMIT_SOURCES.includes(source) && source) ? { source } : {};
}

/** 429 响应头：来源标记（透传分支不改体，靠头表达来源） */
function rateLimitSourceHeaders(source) {
  return (RATE_LIMIT_SOURCES.includes(source) && source)
    ? { 'X-Dumate-Rate-Limit-Source': source } : {};
}

function retryAfterHeaders(retryAfterMs) {
  const ms = Number(retryAfterMs);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return { 'Retry-After': String(Math.max(1, Math.ceil(ms / 1000))) };
}

function upstreamErrorBody(req, url, status, message, opts = {}) {
  const code = Number(status) || 502;
  const msg = String(message == null ? 'Upstream error' : message).slice(0, 500);
  const errCode = upstreamFailureCode(code);
  const src = rateLimitSourceField(code, opts.source);
  if (wantsAnthropicErrorShape(req, url)) {
    return {
      status: code,
      body: { type: 'error', error: { type: anthErrorType(code, msg), message: msg, code: errCode, ...src } },
    };
  }
  if (isGooglePath(url)) {
    return { status: code, body: googleErrorBody(code, msg, src.source) };
  }
  return {
    status: code,
    body: { error: { message: msg, type: code === 429 ? 'rate_limit_error' : 'api_error', code: errCode, ...src } },
  };
}

module.exports = {
  googleErrorStatus, googleErrorBody, isGooglePath, gatewayErrorBody, routeGroupErrorBody,
  upstreamFailureCode, upstreamErrorBody, retryAfterHeaders,
  RATE_LIMIT_SOURCES, rateLimitSourceField, rateLimitSourceHeaders,
};
