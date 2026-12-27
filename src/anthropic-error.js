// src/anthropic-error.js - Anthropic 错误封套的共用判据与类型映射
//
// 9080（src/server.js）与 9084 遗留入口（src/web-gateway.js）都要用这份口径：
// 客户端（Anthropic SDK / Claude Code）按 `error.type` 决定是否退避重试——
// `rate_limit_error` / `overloaded_error` 会重试，`invalid_request_error` 不会。
// 各写一份必然漂移，所以抽在这里做单一来源。
//
// 判据（P4 批 C 项定案，本文件沿用，不得放宽）：
//   - `/messages` / `/v1/messages` / `/api/v1/messages`（含 count_tokens 等子路径）→ 是
//   - `/v1/models*` → 仅当带 `anthropic-version` 头（与 Anthropic Models 形状同一判据）
//   - 其余（OpenAI / Google）→ 否，保持原 OpenAI 形状（逐字段回归在单测里锁住）

/**
 * Anthropic 错误类型。`rate_limit_error` / `overloaded_error` 客户端会退避重试，
 * `invalid_request_error` 不会。
 */
function anthErrorType(status, message) {
  const n = Number(status) || 0;
  if (n === 429) return 'rate_limit_error';
  if (n === 401) return 'authentication_error';
  if (n === 403) return 'permission_error';
  if (n === 404) return 'not_found_error';
  if (n === 400 || n === 413 || n === 422) return 'invalid_request_error';
  if (n === 529) return 'overloaded_error';
  // 上游排队挂起（自造的串）也是「稍后再来」，按过载处理让客户端重试
  if (/queued|read idle|timeout/i.test(String(message || ''))) return 'overloaded_error';
  return 'api_error';
}

/** 这个请求该用 Anthropic 的错误封套吗？（见文件头判据） */
function wantsAnthropicErrorShape(req, url) {
  const path = String(url || '');
  if (/^(?:\/api\/v1|\/v1)?\/messages(?:\/|$)/.test(path)) return true;
  if (/^\/v1\/models(?:\/|$)/.test(path)) {
    return !!(req && req.headers && req.headers['anthropic-version']);
  }
  return false;
}

module.exports = { anthErrorType, wantsAnthropicErrorShape };
