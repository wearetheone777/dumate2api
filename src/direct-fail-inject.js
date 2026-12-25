// src/direct-fail-inject.js - 直连通道失败的**仅测试**注入点（P16）
//
// 为什么需要它：直连通道的失败点分散在五个 provider 内部（wasm 缺失、账号冷却、
// COSY 签名、OAuth 过期、排队超时），每一个都要真凭证或真二进制才能触发。P15 因此
// 没能把「直连通道错误的协议封套」做成可复现的回归，只留了一条读码结论。
//
// 口径：
//   - 只在环境变量 `DUMATE_DIRECT_FAIL_INJECT` 存在时生效；**未设置时函数立即返回**，
//     生产路径只有一次 env 读取（Node 对 process.env 的读是对象属性访问）。
//   - 值的形状：`{"match":"子串","status":429,"message":"...","retryAfterMs":2500}`
//     或 `{"rules":[{...}]}`（多规则按顺序匹配 payload.model）。`match` 省略 = 命中任意模型。
//   - 抛出的错误带上 statusCode / retryAfterMs，与真上游错误同形，
//     因此走的是**既有**捕获接缝（handleDirectChannel 的 catch → dispatchDirect →
//     respondDirectError），不新增第二条错误通路。
'use strict';

let cachedRaw = null;
let cachedRules = null;

function parseRules(raw) {
  if (raw === cachedRaw) return cachedRules;
  cachedRaw = raw;
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch (e) { parsed = null; }
  let rules = [];
  if (Array.isArray(parsed)) rules = parsed;
  else if (parsed && Array.isArray(parsed.rules)) rules = parsed.rules;
  else if (parsed && typeof parsed === 'object') rules = [parsed];
  cachedRules = rules.filter((r) => r && typeof r === 'object');
  return cachedRules;
}

/**
 * 命中则抛出一次「上游失败」。未命中/未启用时什么都不做。
 * @param {object} route 路由结果（取 model 兜底匹配）
 * @param {object} payload 出站请求体（model 是客户端/映射后的模型名）
 */
function maybeThrow(route, payload) {
  const raw = process.env.DUMATE_DIRECT_FAIL_INJECT;
  if (!raw) return;
  const rules = parseRules(String(raw));
  if (!rules.length) return;
  const model = String((payload && payload.model) || (route && route.model) || '');
  for (const rule of rules) {
    if (rule.match && !model.includes(String(rule.match))) continue;
    const err = new Error(rule.message ? String(rule.message) : 'injected direct-channel failure');
    err.statusCode = Number(rule.status) > 0 ? Number(rule.status) : 502;
    if (Number(rule.retryAfterMs) > 0) err.retryAfterMs = Number(rule.retryAfterMs);
    err.injected = true;
    throw err;
  }
}

module.exports = { maybeThrow, parseRules };
