// src/dumate-outbound-options.js - 搭子出站请求体的两个可选抬头（G9 + G11，2026-12-30）
//
// 两个开关都**默认关**、都只对搭子（`route.target.needsModelMap`）生效：
//   - G9  extra_parameters（src/dumate-extra-params.js）
//   - G11 自动路由模型默认关思考（src/dumate-auto-nothink.js）
//
// 为什么收成一个入口：四个协议处理器（OpenAI / Responses / Anthropic / Google）
// 各有自己的 needsModelMap 分支，逐处调用两个模块等于把「只对搭子生效」这条
// 判据抄四遍——正是「同一事实写两份迟早不一致」的坑。这里判一次，调用方只调
// 一个函数。
//
// **调用时机（硬要求）**：必须在 `dumateReasoning.apply` **之前**。G11 要看
// 客户端有没有显式给档位，而 dumate-reasoning 在翻译路径会把不认识的
// `reasoning_effort` 剥掉——剥完再判就分不清「客户端没给」与「给了但被剥」。
//
// 非搭子通道（含 `qianfan/` 原生透传，needsModelMap=false）不经过这里，
// 两个开关都不会污染直连四通道的请求体。
//
// 离线验证：node --test test/unit/p59-outbound-options.test.js
'use strict';

const autoNoThinking = require('./dumate-auto-nothink');
const extraParams = require('./dumate-extra-params');

/**
 * 按 route 给搭子请求体套可选抬头（原地修改）。
 * @param {object} payload 已 mapModel 的 OpenAI 请求体
 * @param {object} route   router.resolve 的结果（读 target.needsModelMap）
 * @param {object} [env]   环境变量表（测试注入用，默认 process.env）
 * @returns {boolean} true = 至少改了一项；false = 非搭子路径或两个开关都没命中
 */
function apply(payload, route, env) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (!route || !route.target || !route.target.needsModelMap) return false;
  const e = env || process.env;
  const a = autoNoThinking.apply(payload, { mappedModel: payload.model, env: e });
  const b = extraParams.apply(payload, e);
  return a || b;
}

module.exports = { apply };
