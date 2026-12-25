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

function googleErrorBody(status, message) {
  const code = Number(status) || 500;
  return { error: { code, message: String(message || '').slice(0, 500), status: googleErrorStatus(code) } };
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
  if (wantsAnthropicErrorShape(req, url)) {
    return {
      status: code,
      body: {
        type: 'error',
        error: {
          type: anthErrorType(code, message),
          message,
          ...(opts.code ? { code: opts.code } : {}),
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

function retryAfterHeaders(retryAfterMs) {
  const ms = Number(retryAfterMs);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return { 'Retry-After': String(Math.max(1, Math.ceil(ms / 1000))) };
}

function upstreamErrorBody(req, url, status, message) {
  const code = Number(status) || 502;
  const msg = String(message == null ? 'Upstream error' : message).slice(0, 500);
  const errCode = upstreamFailureCode(code);
  if (wantsAnthropicErrorShape(req, url)) {
    return {
      status: code,
      body: { type: 'error', error: { type: anthErrorType(code, msg), message: msg, code: errCode } },
    };
  }
  if (isGooglePath(url)) {
    return { status: code, body: googleErrorBody(code, msg) };
  }
  return {
    status: code,
    body: { error: { message: msg, type: code === 429 ? 'rate_limit_error' : 'api_error', code: errCode } },
  };
}

module.exports = { googleErrorStatus, googleErrorBody, isGooglePath, gatewayErrorBody, routeGroupErrorBody, upstreamFailureCode, upstreamErrorBody, retryAfterHeaders };
