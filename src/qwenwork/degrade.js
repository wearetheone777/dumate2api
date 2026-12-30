// src/qwenwork/degrade.js - 千问「模型降级链」（P66 ③，2026-12-31，默认关）
//
// 问题：请求模型对**所有候选账号**都不可用（上游 403
// `Model is not available for this user` —— 套餐/权限不含这个档位）时，
// 今天的处置是回 403/429 让客户端自己想办法。上游没有跨档降级的接口，
// 所以「换下一个模型再试」只能由网关来编排。
//
// 参照实现（2026-12-30 调研 #11，**已核实源码**）：
//   - thelazylancer/cpa-qwenwork `internal/qwenwork/config.go` 的
//     `fallback_models` + `executor.go` 的 `Candidates`（主模型排第一，
//     命中降级条件才逐个往后试）；
//   - finaldemo/qwenworktoapi `lib/fallback.mjs`（链展开/去重/防环/长度上限，
//     纯函数）+ `chat-handlers` 的 `X-Gateway-Fallback` 响应头与
//     `chat_fallback` 日志。
//
// **为什么默认关**：打开后客户端拿到的回答可能来自另一个模型（它请求的是 A，
// 实际答的是 B）。这是使用者必须显式选择的取舍——能力档位/计费倍率/上下文
// 窗口都可能不同，静默换模型等于替调用方改语义。关闭时 `table()` 回 null，
// `index.send` 一步都不多做（与改动前逐字一致）。
//
// 本模块只做纯逻辑（配置归一 / 链展开 / 降级资格），不碰网络、账号与错误对象；
// 编排在 `src/qwenwork/index.js` 的 `send`。
const MAX_CHAIN = 5;   // 含请求模型自身：防坏配置把一次请求拖成无休止重试
const ENV_ON = 'DUMATE_QWENWORK_MODEL_DEGRADE';
const ENV_CHAIN = 'DUMATE_QWENWORK_MODEL_DEGRADE_CHAIN';

// 模型键的合法形状：上游档位键是 `pro` / `flash` / `qwen3.8-max-preview` 这类。
// 分隔符（: , ; > ）与空白一律不合法——它们是配置语法，混进模型名只会让
// 上游 400，不如在归一这一步就丢掉。
const MODEL_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isOn(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return ['1', 'on', 'true', 'yes'].includes(s);
}

function clean(value) {
  const s = String(value == null ? '' : value).trim();
  return MODEL_TOKEN.test(s) ? s : '';
}

/**
 * 把配置归一成边表 `{ from: [to...] }`。
 *
 * 两种写法：
 *   - 字符串（env 用）：`"pro:flash,flash:lite"`，也接受 `>` 作分隔符；
 *   - 对象（测试/将来的面板用）：`{ pro: ['flash'], flash: 'lite' }`。
 *
 * 脏值一律丢：非字符串、空串、非法模型名；`from == to` 的自环也丢（它对链
 * 展开没有意义）。整条链为空时连 key 一起丢——等价于「没配」。
 */
function normalize(raw) {
  const out = {};
  const add = (from, to) => {
    const k = clean(from);
    const v = clean(to);
    if (!k || !v || k === v) return;
    const list = out[k] || (out[k] = []);
    if (!list.includes(v)) list.push(v);
  };
  if (typeof raw === 'string') {
    for (const seg of raw.split(/[,;\n]/)) {
      const m = /^([^:>]+)[:>](.+)$/.exec(seg.trim());
      if (m) add(m[1], m[2]);
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [from, value] of Object.entries(raw)) {
      const list = Array.isArray(value) ? value : [value];
      // 只认字符串：数字 42 会被 String() 归一成合法模型名「42」，
      // 那是把一个坏配置悄悄变成一条真链
      for (const to of list) if (typeof to === 'string') add(from, to);
    }
  }
  return out;
}

/**
 * 从 model 开始的降级顺序（含自身）。
 *
 * 深度优先：先走完第一个备选的下游，再走第二个——与配置里书写的顺序一致
 * （finaldemo 同款）。`seen` 同时承担去重与防环（a→b→a 只是提前收尾）。
 */
function resolveChain(model, table, opts = {}) {
  const start = String(model == null ? '' : model).trim();
  if (!start) return [];
  const rawDepth = Number(opts.maxDepth);
  const limit = Number.isFinite(rawDepth) && rawDepth >= 0 ? Math.floor(rawDepth) : MAX_CHAIN;
  if (!limit) return [];
  const t = table && typeof table === 'object' ? table : {};
  const chain = [];
  const seen = new Set();
  const walk = (name) => {
    if (chain.length >= limit || seen.has(name)) return;
    seen.add(name);
    chain.push(name);
    const next = Array.isArray(t[name]) ? t[name] : [];
    for (const child of next) {
      const target = String(child || '').trim();
      if (target) walk(target);
    }
  };
  walk(start);
  return chain;
}

/**
 * 生效的边表。**每次现读 env**（与仓库里其它开关同口径：改完不必重启网关）。
 *
 * 开关关 / 链没配 / 链不合法 → null。返回 null 时调用方一步都不多做。
 */
function table() {
  if (!isOn(process.env[ENV_ON])) return null;
  const raw = String(process.env[ENV_CHAIN] || '').trim().replace(/^['"]|['"]$/g, '');
  if (!raw) return null;
  let parsed = raw;
  if (raw.startsWith('{')) {
    try { parsed = JSON.parse(raw); } catch (e) { return null; } // 坏 JSON = 不生效，不抛
  }
  const t = normalize(parsed);
  return Object.keys(t).length ? t : null;
}

/**
 * 本请求的完整候选模型链（含请求模型自身）。
 *
 * `resolve` 是别名解析（index 传 `chat.resolveModelKey`）：让配置可以写对外名
 * （`qwenwork-advanced`），链上每一项都换成真正发给上游的键后再去重。
 * `isDisabled` 让管理端禁用的模型不进链——把流量导向一个**明知被禁用**的档位
 * 等于绕过运营开关（请求模型自身不在此列：它被禁用时 `send` 原有的 403
 * 会先拦住，语义不变）。
 *
 * 返回长度 < 2 时调用方不做降级。
 */
function chainFor(model, opts = {}) {
  const t = opts.table === undefined ? table() : opts.table;
  if (!t) return [];
  const resolve = typeof opts.resolve === 'function' ? opts.resolve : (m) => m;
  const start = String(resolve(model) || '').trim();
  if (!start) return [];
  const tableResolved = {};
  for (const [from, list] of Object.entries(t)) {
    const k = String(resolve(from) || '').trim();
    if (!k) continue;
    const arr = tableResolved[k] || (tableResolved[k] = []);
    for (const to of list) {
      const v = String(resolve(to) || '').trim();
      if (v && !arr.includes(v)) arr.push(v);
    }
  }
  const chain = resolveChain(start, tableResolved, { maxDepth: opts.maxDepth });
  const isDisabled = typeof opts.isDisabled === 'function' ? opts.isDisabled : null;
  return chain.filter((m, i) => i === 0 || !isDisabled || !isDisabled(m));
}

/**
 * 这条错误该不该触发降级。
 *
 * 两个条件缺一不可：
 *   1. `modelUnavailable`——**所有**候选账号都是「这个模型不可用」类拒绝
 *      （`index.summarizeAccountErrors` / `cooldown.attributeNoAccount` 打标）。
 *      额度类（402）不在此列：换模型不该绕过额度语义，而且别的模型一样要花额度；
 *   2. `!sent`——一帧都没写进下游。已经吐过内容的请求再换模型，客户端会看到
 *      两个模型的两段话（与「直连通道失败必须让翻译器收尾」同一条纪律）。
 */
function eligible(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.sent) return false;
  return err.modelUnavailable === true;
}

/** 展示用的一行链：`pro -> flash -> lite`（纯日志/响应头，不参与判断） */
function describe(chain) {
  return (Array.isArray(chain) ? chain : []).map((m) => String(m || '').trim()).filter(Boolean).join(' -> ');
}

module.exports = {
  MAX_CHAIN, ENV_ON, ENV_CHAIN,
  normalize, resolveChain, table, chainFor, eligible, describe,
};
