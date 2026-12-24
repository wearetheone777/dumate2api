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

module.exports = { googleErrorStatus, googleErrorBody, isGooglePath };
