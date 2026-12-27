// src/retry-after.js - 上游限流等待时长的单一解析点（2026-12-17，P0-1）
//
// 搭子真实上游（2026-12-06 / 12-15 社区真机实测）在 HTTP 429 时**只给自定义头**
// `guard-retry-after-ms`（毫秒，常见 1h~14h），没有标准 `retry-after`。标准
// `retry-after` 仍要认（秒数或 HTTP-date），三家可能混用。
//
// 解析优先级：guard-retry-after-ms（毫秒）> retry-after（秒或 HTTP-date）。
// 这里只负责「从响应头算出毫秒」与「按标准头输出」，夹取/封顶留给池层，
// 避免出现第二份封顶口径：
//   - 搭子（P34 起）：src/soft-429.js 的 computeDelay 夹到 [raMinMs, maxMs]
//     （默认 [10s, 5min]），并乘 0~10% 抖动；
//   - 直连四通道与显式时长兜底：pool.js 的 applySoftCooldown 夹到
//     [1s, softMaxMs]（默认 2h，DUMATE_DUMATE_RATE_MAX_MS 可改）。
// 传 `retryAfterMs` 的调用方（通道私有配额码）走后者。
'use strict';

/** 从 Node 响应头对象 / Fetch Headers / 普通对象里取一个头（大小写不敏感） */
function headerValue(headers, name) {
  if (!headers) return '';
  try {
    if (typeof headers.get === 'function') {
      const v = headers.get(name);
      return v == null ? '' : String(v);
    }
  } catch (e) { /* 退回普通对象遍历 */ }
  const want = String(name).toLowerCase();
  for (const k of Object.keys(headers)) {
    if (String(k).toLowerCase() !== want) continue;
    const v = headers[k];
    if (Array.isArray(v)) return v.length ? String(v[0]) : '';
    return v == null ? '' : String(v);
  }
  return '';
}

/**
 * 从响应头解析「多久后可以再试」（毫秒）。解析不出返回 0（不编默认值——
 * 默认退避仍由 pool.js 的 softBaseMs 负责）。
 * @param {object} headers Node res.headers / Headers / plain object
 * @param {number} [now] 注入时钟（HTTP-date 用）
 */
function parseRetryAfterMs(headers, now = Date.now()) {
  const guard = headerValue(headers, 'guard-retry-after-ms').trim();
  if (/^\d+$/.test(guard)) {
    const ms = Number(guard);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const ra = headerValue(headers, 'retry-after').trim();
  if (ra) {
    if (/^\d+$/.test(ra)) {
      const ms = Number(ra) * 1000;
      if (Number.isFinite(ms) && ms > 0) return ms;
    } else {
      const at = Date.parse(ra);
      if (Number.isFinite(at) && at > now) return at - now;
    }
  }
  return 0;
}

/** 毫秒 → 标准 Retry-After 头对象（秒，向上取整）；无有效值返回空对象 */
function retryAfterHeader(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return {};
  return { 'Retry-After': String(Math.ceil(n / 1000)) };
}

/**
 * 从「伪上游响应 / IncomingMessage」的 headers 生成写给客户端的重试头：
 * 优选上游原样给的 Retry-After，否则由 guard/date 换算；另带冷却毫秒便于观测。
 * 只输出小集合（不带 Cookie/凭证类头）。
 */
function retryHeadersFromResponse(upstreamRes) {
  const h = upstreamRes && upstreamRes.headers;
  if (!h) return {};
  const out = {};
  const ra = headerValue(h, 'retry-after').trim();
  const guardRaw = headerValue(h, 'guard-retry-after-ms').trim();
  if (ra) out['Retry-After'] = ra;
  else {
    const ms = parseRetryAfterMs(h);
    if (ms > 0) out['Retry-After'] = String(Math.ceil(ms / 1000));
  }
  const cd = headerValue(h, 'x-dumate-cooldown-ms').trim();
  if (cd) out['X-Dumate-Cooldown-Ms'] = cd;
  else if (/^\d+$/.test(guardRaw)) {
    const n = Number(guardRaw);
    if (Number.isFinite(n) && n > 0) out['X-Dumate-Cooldown-Ms'] = String(n);
  }
  return out;
}

module.exports = { headerValue, parseRetryAfterMs, retryAfterHeader, retryHeadersFromResponse };
