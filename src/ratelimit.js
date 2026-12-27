// src/ratelimit.js - 上游限流余量响应头（x-ratelimit-*）的读取（P33，2026-12-27）
//
// **观测专用：只读不判。** 这四个头不参与任何限流判断——不据此降速、不排队、
// 不改 429 与冷却逻辑、不动 throttle。谁想拿它做「这个号还剩多少」的判据，
// 先读下面两条实测结论。
//
// P31 真机探针（docs/LANDING-2026-12-27-P31.md §3）确认：
//   1. **只在流式响应出现**，非流式一个都不带：
//        x-ratelimit-limit-requests / x-ratelimit-remaining-requests
//        x-ratelimit-limit-tokens   / x-ratelimit-remaining-tokens
//   2. 读数是**上游节点 / 共享桶**的余量，不是单账号配额：
//      两次相隔 8s 的流式请求 `remaining-requests` 掉了 347，而我们这两发加起来
//      最多消耗 ~32 token；同一账号一分钟内不同后端实例（realmodel -1017 / -1214）
//      给的上限差 10 倍（200060/1001M vs 20060/101M）。
//
// 落进埋点的口径（server.js 的 logRequest 展开 `req._upstreamRateLimit`）：
//   - **有则记、无则无**：头不存在就不产生字段，绝不造 0 / -1；
//   - **记原值、不解释**：非数字、负数、remaining > limit、空串一律原样落字符串，
//     埋点不纠偏——纠偏会把「上游给了奇怪的东西」这件事本身抹掉；
//   - 值一律字符串（不做 Number 转换）：`"018"`、`"abc"` 原样保留。
//
// 采集点（两处，都是「上游响应头到达」）：
//   - 网页凭证链路：fallback-web 的流式 onStatus → opts.onRateLimit
//   - 桌面链路：server.js forwardWithFallback 的转发回调（只认 text/event-stream）
const FIELDS = [
  ['x-ratelimit-limit-requests', 'up_ratelimit_limit_requests'],
  ['x-ratelimit-remaining-requests', 'up_ratelimit_remaining_requests'],
  ['x-ratelimit-limit-tokens', 'up_ratelimit_limit_tokens'],
  ['x-ratelimit-remaining-tokens', 'up_ratelimit_remaining_tokens'],
];

/**
 * 从上游响应头里挑出四个限流余量读数。
 *
 * @param {object} headers 响应头（Node 已小写化；这里仍按大小写不敏感读，桩/别处对象也认）
 * @returns {object|null} 只含**实际存在**的字段；一个都没有时返回 null。
 *   值原样为字符串（数组头按 HTTP 语义拼成 `a, b`）。
 */
function pick(headers) {
  if (!headers || typeof headers !== 'object') return null;
  // 大小写归一：Node 的 IncomingMessage.headers 已经小写，但测试桩 / 手工构造的
  // 对象未必。这里多做一次归一是纯字符串操作，成本可忽略，换来「不因大小写漏采」。
  const lower = {};
  for (const k of Object.keys(headers)) lower[String(k).toLowerCase()] = headers[k];
  const out = {};
  let any = false;
  for (const [header, field] of FIELDS) {
    const v = lower[header];
    if (v === undefined || v === null) continue; // 头不存在 → 字段不产生
    out[field] = Array.isArray(v) ? v.join(', ') : String(v);
    any = true;
  }
  return any ? out : null;
}

module.exports = { FIELDS, pick };
