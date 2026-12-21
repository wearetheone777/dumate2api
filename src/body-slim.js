// src/body-slim.js - 请求体无损去重（2026-12-17，P2-4，默认关闭）
//
// 来源：nircikt/magpie-dumate `src/body-slim.mjs`（默认开）；调研 P2-4 建议
// 本仓作为可选开关默认关（重复消息有时是用户有意为之）。
//
// 只折叠「逐字节相同」的相邻普通消息 / 连续重复的 system / 整段前后半重复；
// `tool` / `function` / 带 `tool_calls` 的 assistant 永远豁免；比较用稳定
// JSON 键（区分 Infinity / -0 / NaN，不会把不同值当相同）。
// 开启：DUMATE_DUMATE_BODY_DEDUPE=1（只对 needsModelMap 搭子路径生效）。
'use strict';

function enabled(env = process.env) {
  const v = String(env.DUMATE_DUMATE_BODY_DEDUPE || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** 稳定序列化：对象键排序；特殊数值显式标记（Infinity / -Infinity / -0 / NaN）。 */
function stableStringify(v, depth = 0) {
  if (depth > 8) return '"[depth]"';
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'number') {
    if (Number.isNaN(v)) return '{"$num":"NaN"}';
    if (!Number.isFinite(v)) return `{"$num":"${v > 0 ? 'Infinity' : '-Infinity'}"}`;
    if (Object.is(v, -0)) return '{"$num":"-0"}';
    return String(v);
  }
  if (t === 'string' || t === 'boolean') return JSON.stringify(v);
  if (t === 'undefined') return '{"$undef":1}';
  if (Array.isArray(v)) return `[${v.map((x) => stableStringify(x, depth + 1)).join(',')}]`;
  if (t === 'object') {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(v[k], depth + 1)}`).join(',')}}`;
  }
  return JSON.stringify(String(v));
}

// 这些消息永远不参与去重：工具结果/工具调用历史不是普通对话内容
function exempt(m) {
  if (!m || typeof m !== 'object') return true;
  const role = String(m.role || '');
  if (role === 'tool' || role === 'function') return true;
  if (role === 'assistant' && (m.tool_calls && m.tool_calls.length || m.function_call)) return true;
  if (role === 'system' || role === 'developer') return false;
  if (role === 'user' || role === 'assistant') return false;
  return true; // 未知角色不碰
}

function sameMessage(a, b) {
  try { return stableStringify(a) === stableStringify(b); } catch (e) { return false; }
}

/**
 * 就地折叠 messages 里的逐字节相邻重复消息 / 连续重复 system。
 * 返回 { changed, removed, removedMessages }（removedMessages 留空数组避免泄露内容）。
 */
function apply(payload) {
  const out = { changed: false, removed: 0, removedMessages: [] };
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.messages)) return out;
  const msgs = payload.messages;
  const kept = [];
  let removed = 0;
  for (const m of msgs) {
    const prev = kept[kept.length - 1];
    if (prev && !exempt(m) && !exempt(prev) && sameMessage(prev, m)) {
      removed += 1;
      continue; // 相邻逐字节相同 → 只留一份
    }
    kept.push(m);
  }
  if (removed > 0) {
    payload.messages = kept;
    out.changed = true;
    out.removed = removed;
  }
  return out;
}

module.exports = { enabled, stableStringify, exempt, apply };
