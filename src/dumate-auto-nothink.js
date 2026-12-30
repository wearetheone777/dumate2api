// src/dumate-auto-nothink.js - 自动路由模型默认关思考（G11，2026-12-30）
//
// 依据：开源 Rob227 0.6.0 提到，自动路由（`model-text` / `dm-auto-model/*`
// 没有显式档位时）主动下发 `thinking: {type:'disabled'}` + `enable_thinking:false`
// 可以省积分、降延迟，并避开「思考吃光 max_tokens、正文为空」。**效果待权衡、
// 会改变用户预期**（同样的模型突然不想了），所以：
//
//   - **默认关**：`DUMATE_DUMATE_AUTO_NO_THINKING=1`（或 on/true/yes）才生效；
//     未开时 apply() 立即返回 false，请求体逐字不变。
//   - 只对**自动路由模型**生效：映射后的名字是 `model-text` 或
//     `dm-auto-model/...`（含 L0/L1/L2 与 mm.*，大小写不敏感、剥 [1M]）。
//   - **客户端显式给了档位就不动**：body 里出现 `reasoning_effort` /
//     `thinking` / `enable_thinking` 任一个即视为显式（值为 null/undefined 不算）。
//     所以本模块必须在 dumate-reasoning.apply **之前**调用——翻译路径会剥掉
//     不认识的 reasoning_effort，剥完再看就分不清「客户端没给」与「给了但被剥」。
//   - 下发的组合与 dumate-reasoning 的 `none` 档**逐字同口径**：
//     只写 `thinking:{type:'disabled'}` + `enable_thinking:false`，不写
//     reasoning_effort。
//
// 只由搭子（needsModelMap）路径调用，见 src/dumate-outbound-options.js。
// 上游对 L1/L2（kimi-k3 / qwen3.8-max）是否认这组开关**未验证**——它们是自动
// 路由但不在 dumate-reasoning 的同后端白名单里；本开关默认关，开了属显式试错。
//
// 已知边界：Anthropic 客户端发 `thinking:{type:'adaptive'}` 但没给 effort /
// budget 时，翻译层不落 reasoning_effort，这里会当成「没给档位」补 disabled。
// 本批按任务口径只看 body 三个键；真机若确认误伤，再让 Anthropic 入口透传
// 「原始 thinking 存在」这个信号（见 docs/LANDING-2026-12-30-P59.md §6.5）。
//
// 离线验证：node --test test/unit/p59-outbound-options.test.js
'use strict';

const AUTO_PREFIX = 'dm-auto-model/';

/** 入站写法归一：剥 [1M] 标记、去空白、小写（与 dumate-reasoning 同口径） */
function normModel(name) {
  return String(name || '')
    .replace(/\[1M\]$/i, '')
    .trim()
    .toLowerCase();
}

/** 该（映射后的）模型是否自动路由：model-text 或 dm-auto-model/* */
function isAutoRoute(model) {
  const m = normModel(model);
  return m === 'model-text' || m.startsWith(AUTO_PREFIX);
}

/** 客户端是否显式给了思考档位（三个键任一存在且非 null/undefined） */
function hasExplicitLevel(body) {
  if (!body || typeof body !== 'object') return false;
  for (const k of ['reasoning_effort', 'thinking', 'enable_thinking']) {
    if (body[k] !== undefined && body[k] !== null) return true;
  }
  return false;
}

/** 开关是否打开（每次调用现读） */
function enabled(env) {
  const s = String(((env || process.env).DUMATE_DUMATE_AUTO_NO_THINKING) || '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'on' || s === 'yes';
}

/**
 * 按需给自动路由请求体补「关思考」开关（原地修改）。
 * @param {object} body 已 mapModel 的 OpenAI 请求体
 * @param {object} [opts] { mappedModel, env }（mappedModel 缺省取 body.model）
 * @returns {boolean} true = 写入了 thinking/enable_thinking；false = 未命中
 */
function apply(body, opts) {
  const o = opts || {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (!enabled(o.env)) return false;
  const mapped = o.mappedModel != null ? o.mappedModel : body.model;
  if (!isAutoRoute(mapped)) return false;
  if (hasExplicitLevel(body)) return false;
  body.thinking = Object.assign({}, body.thinking, { type: 'disabled' });
  body.enable_thinking = false;
  return true;
}

module.exports = { apply, enabled, isAutoRoute, hasExplicitLevel, normModel };
