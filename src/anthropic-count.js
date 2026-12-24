// src/anthropic-count.js - Anthropic count_tokens 本地估算（9080 / 9084 共用）
//
// 只做本地估算（字符数/4），零上游调用、零计费——给客户端做上下文预算参考。
// 公式（P6 从 server.js 原样抽出，改这里必须同步 test/unit/web-gateway-count-tokens.test.js）：
//   - String.length 是 UTF-16 码元数，不是字节数；一个汉字算 1、UTF-8 占 3 字节
//   - system 按 estimateTokens
//   - 每条 message 的 content 按 estimateTokens + 4（轮次开销）
//   - tools 每个：description + JSON.stringify(input_schema)
'use strict';

function estimateTokens(value) {
  if (value == null) return 0;
  if (typeof value === 'string') return Math.ceil(value.length / 4);
  if (Array.isArray(value)) {
    return value.reduce((acc, b) => {
      if (typeof b === 'string') return acc + Math.ceil(b.length / 4);
      if (b && typeof b === 'object') {
        const t = typeof b.text === 'string' ? b.text : JSON.stringify(b.input || b.content || '');
        return acc + Math.ceil(t.length / 4);
      }
      return acc;
    }, 0);
  }
  return Math.ceil(String(value).length / 4);
}

function estimateAnthropicTokens(body) {
  if (!body || typeof body !== 'object') return 0;
  let total = estimateTokens(body.system);
  for (const m of (body.messages || [])) total += estimateTokens(m && m.content) + 4;
  for (const t of (body.tools || [])) {
    if (!t || typeof t !== 'object') continue;
    total += estimateTokens(t.description || '') + estimateTokens(JSON.stringify(t.input_schema || {}));
  }
  return total;
}

module.exports = { estimateTokens, estimateAnthropicTokens };
