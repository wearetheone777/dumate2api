// src/dumate-extra-params.js - 搭子出站聊天请求体的 extra_parameters 抬头（G9，2026-12-30）
//
// 依据：两个开源实现（magpie-dumate-enterprise-neumate / magpie-dumate-plus）
// 称上游 chat 请求体里有 `extra_parameters: { request_source, user_domain_id }`
// 对象。**字段存在是确证的，但必要性是推测**——个人号是否接受、忽略还是因此
// 400，都没有本仓真机证据（本轮零真实请求）。所以：
//
//   - **默认关**：未开时 apply() 立即返回 false，请求体一个字都不改；
//   - 值全部由配置给（`DUMATE_DUMATE_REQUEST_SOURCE` /
//     `DUMATE_DUMATE_USER_DOMAIN_ID`），**缺省不写该键**；
//   - 两个值都没配 = 什么都不加（空对象不是「有抬头」，只是把脏键带上线）；
//   - 只增 `extra_parameters` 一个顶层键；body 里若已有同名对象则合并，
//     配置值优先（客户端自带的其它键原样保留）。
//
// 位置按开源样例放在 **body 顶层**（不在 messages/options 里）——样例是唯一
// 的形状依据。只由搭子（needsModelMap）路径调用，见
// src/dumate-outbound-options.js；直连四通道不经过这里。
//
// 离线验证：node --test test/unit/p59-outbound-options.test.js
'use strict';

/** 配置键 → 环境变量名（顺序即写进 extra_parameters 的顺序） */
const FIELDS = [
  ['request_source', 'DUMATE_DUMATE_REQUEST_SOURCE'],
  ['user_domain_id', 'DUMATE_DUMATE_USER_DOMAIN_ID'],
];

/** 开关白名单：显式 `1/on/true/yes` 才开，其余（含未设）一律关（fail-safe） */
function flagOn(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'on' || s === 'yes';
}

/** 总开关是否打开（每次调用现读，改 env 不必重启） */
function enabled(env) {
  return flagOn((env || process.env).DUMATE_DUMATE_EXTRA_PARAMS);
}

/** 取配置里给了非空字符串的值；没给的键不出现 */
function values(env) {
  const e = env || process.env;
  const out = {};
  for (const [key, name] of FIELDS) {
    const v = e[name];
    if (typeof v === 'string' && v.trim()) out[key] = v.trim();
  }
  return out;
}

/**
 * 把一个**已映射**的搭子请求体加上 extra_parameters（原地修改）。
 * @param {object} body 已 mapModel 的 OpenAI 请求体
 * @param {object} [env] 环境变量表（测试注入用，默认 process.env）
 * @returns {boolean} true = 写入/合并了 extra_parameters；false = 未开或无值可写
 */
function apply(body, env) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (!enabled(env)) return false;
  const vals = values(env);
  if (!Object.keys(vals).length) return false;
  const cur = body.extra_parameters;
  body.extra_parameters = (cur && typeof cur === 'object' && !Array.isArray(cur))
    ? { ...cur, ...vals }
    : vals;
  return true;
}

module.exports = { apply, enabled, values, FIELDS };
