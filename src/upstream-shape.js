// src/upstream-shape.js - 上游 2xx 的 JSON 是否**真的带了回答**（P17 条目③）
//
// 为什么要：两个入口的「可用性」判据都只到「HTTP 2xx + 合法 JSON 对象」
// （web-gateway.hasUsableUpstreamJson / fallback-web 的 r.json 非空）。上游回空对象
// （中间层清空 body、上游换字段名、空信封）时，两端都把「一个字都没给」当成**正常
// 空回答**——OpenAI 客户端收到没有 choices 的对象、Anthropic 收到空 content、
// Google 收到空候选。用户看到「模型什么都没说」，埋点却记一条成功。
//
// 判据刻意**窄**，只判**内容载体字段在不在**，不判内容是否非空：
//   - choices/content/candidates 为空数组仍按**可用**——那是上游明确的回答，
//     网关不该替上游解释成失败（否则工具调用、思考块、安全拒答这些
//     「content 为空但语义完整」的合法响应会被误杀）；
//   - 带 error 的 200 体走既有的 statusFromBodyError 判据（另一条已闭路径）；
//   - 只认普通对象：数组/null/标量都不算（与 hasUsableUpstreamJson 同口径）。
//
// 为什么不分协议：**两个入口的上游都只会吐 OpenAI chat 形状**——9084 三个 handler
// 都先 translate 成 OpenAI 请求、回来再翻成各自协议；9080 的 fallback-web 直接把
// OpenAI SSE/JSON 交给四个协议处理器复用。按入站协议分别判会判错（P17 首版就是
// 这么写的，9084 的 Anthropic handler 拿到的 json 其实是 choices 形状）。
'use strict';

// 内容载体字段（任一存在即认为上游给了回答）。新增上游形状时只改这里。
const CARRIERS = ['choices', 'output', 'output_text', 'content', 'completion', 'candidates'];
const MISSING_FIELDS_MESSAGE = 'Upstream response missing required fields';

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function hasCarrier(json) {
  for (const key of CARRIERS) {
    const v = json[key];
    if (v == null) continue;
    if (Array.isArray(v)) return true;
    if (typeof v === 'string') { if (v.length > 0) return true; continue; }
    if (typeof v === 'object') return true;
  }
  return false;
}

/**
 * 上游 2xx 的 JSON 是否带回答内容。
 * @param {*} json 上游 JSON（池交回来的 r.json）
 * @returns {boolean} false = 只有元数据/空对象/错误信封 → 必须按上游失败处理
 */
function usable(json) {
  return isPlainObject(json) && hasCarrier(json);
}

module.exports = { usable, CARRIERS, MISSING_FIELDS_MESSAGE };