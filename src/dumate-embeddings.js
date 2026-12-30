// src/dumate-embeddings.js - 搭子 OpenVINO 兼容嵌入（P50-G8，2026-12-29 真机探针定案）
//
// 上游：POST https://dumate-svc.baidu.com/gateway/apis/v1/embeddings
//   Authorization: Bearer <webPool 换来的 app token>
//   body { model: 'qwen3-embedding-4b', input: '...' }
//   响应 OpenAI embeddings 形状：{ object, model, id, data:[{embedding:[...]}], usage }
//
// 依据：2026-12-29 真机探针（probe-dumate-embed.js，4 次请求硬预算）——
//   GET /models 200；POST /embeddings 200；POST /rerank 200；
//   POST /chat/completions（model=qianfan-ocr + data URI 图片）200。
//   三个能力都在上游可用；本模块只接 embeddings，rerank/OCR 见
//   docs/LANDING-2026-12-30-P50.md（未接路由，不猜协议）。
//
// P64（2026-12-31）真机补证（2 次请求，probe-dumate-embed.js --probes=embeddings）：
//   向量维度 **2560**（单条与批量一致）；`input: string[]` 批量可用——3 条输入
//   返回 data 3 条、index 0..2 与输入顺序一致、各 2560 维；usage 按 tokenizer
//   计（单条 6 / 三条 26 prompt_tokens）；余额两位小数两次都未见变化（单次低于
//   0.005 积分精度，**不能**据此外推「免费」）。
//
// 与 WorkBuddy 的 bge-m3 是**两套嵌入注册表**：`/v1/embeddings` 的既有语义
// 默认归 WorkBuddy，只有命中本模块的搭子模型名才切到搭子。不要反过来让
// bge-m3 落进搭子兜底——那会把一条能用的嵌入链路静默打坏。
//
// 凭证/选号/冷却全部复用 webPool（callWithFailover）：与本仓其他搭子调用
// 同一套账号池、同一份额度、同一套熔断。**不要**在这里另建 token 缓存。
const webPool = require('./web-pool');

// 实测可用的搭子嵌入模型（探针 200）。嵌入与对话是两套注册表：
// /v1/models 的对话清单里不会出现它们，别拿那份清单判可用性。
const KNOWN_MODELS = new Set(['qwen3-embedding-4b']);
const DEFAULT_MODEL = 'qwen3-embedding-4b';

/**
 * 归一化搭子嵌入模型名：接受裸名、`dumate/` 与 `dumate:` 前缀。
 * 命中已知模型才返回名字，否则 null（= 不是搭子嵌入，交给既有通道）。
 */
function normalizeDumateEmbeddingModel(name) {
  const raw = String(name == null ? '' : name).trim().replace(/^dumate[/:]/i, '');
  if (!raw) return null;
  const hit = [...KNOWN_MODELS].find((k) => k.toLowerCase() === raw.toLowerCase());
  return hit || null;
}

/** 该模型名是否归搭子嵌入（/v1/embeddings 的路由判据，与鉴权段同源） */
function isDumateEmbeddingModel(name) {
  return normalizeDumateEmbeddingModel(name) !== null;
}

/** 输入归一化：string → 原样；数组必须全是字符串。返回 { input, count } 或 null。 */
function normalizeInput(input) {
  if (typeof input === 'string') return input.trim() ? { input, count: 1 } : null;
  if (Array.isArray(input) && input.length) {
    const list = input.map((x) => (typeof x === 'string' ? x : null));
    if (list.every((x) => x != null && x.trim())) return { input: list, count: list.length };
  }
  return null;
}

function upstreamMessage(r) {
  const j = r && r.json;
  const m = j && (
    (typeof j.message === 'string' && j.message)
    || (j.error && typeof j.error === 'object' && j.error.message)
    || (typeof j.error === 'string' && j.error)
    || (typeof j.msg === 'string' && j.msg)
  );
  return String(m || (r && r.error) || (r && r.raw) || `HTTP ${r && r.status}`).slice(0, 400);
}

/**
 * 生成嵌入（OpenAI 形状）。
 * @param {{input:string|string[], model?:string}} p
 * @param {{key?:object, timeout?:number}} [opts]
 * @returns {Promise<{object:'list', data:Array, model:string, usage:object|null}>}
 */
async function sendEmbeddings(p, opts = {}) {
  const rawModel = p && p.model != null ? String(p.model).trim() : '';
  const model = rawModel ? normalizeDumateEmbeddingModel(rawModel) : DEFAULT_MODEL;
  // 显式给了不认识的名字 → 400，不静默换成默认模型（那会让调用方以为
  // 自己跑的是另一个模型；与 CLAUDE.md「静默吞模型」同一条纪律）。
  if (!model) {
    const err = new Error(`未知的搭子嵌入模型：${rawModel}（实测可用：${[...KNOWN_MODELS].join('、')}）`);
    err.statusCode = 400;
    throw err;
  }
  const norm = normalizeInput(p && p.input);
  if (!norm) {
    const err = new Error('input 必须是非空字符串或非空字符串数组');
    err.statusCode = 400;
    throw err;
  }

  const r = await webPool.callWithFailover('/embeddings', 'POST', { model, input: norm.input }, {
    model,
    key: opts.key || null,
    timeout: opts.timeout || 120000,
  });
  if (!r || !r.ok) {
    const e = new Error(upstreamMessage(r));
    const st = Number(r && r.status);
    e.statusCode = st >= 400 && st < 600 ? st : 502;
    if (r && r.rateLimitSource) e.rateLimitSource = r.rateLimitSource;
    throw e;
  }
  const j = r.json || {};
  if (!Array.isArray(j.data)) {
    const e = new Error('嵌入响应缺少 data 数组');
    e.statusCode = 502;
    throw e;
  }
  // 嵌入按请求位置配对：缺一条/多条都是静默错位，宁可不返回。
  if (j.data.length !== norm.count) {
    const e = new Error(`嵌入条数不符：请求 ${norm.count} 条，上游返回 ${j.data.length} 条（宁可不返回，不静默错位）`);
    e.statusCode = 502;
    throw e;
  }
  return {
    object: 'list',
    data: j.data,
    model: String(j.model || model),
    usage: j.usage && typeof j.usage === 'object' ? j.usage : null,
  };
}

module.exports = {
  KNOWN_MODELS,
  DEFAULT_MODEL,
  normalizeDumateEmbeddingModel,
  isDumateEmbeddingModel,
  normalizeInput,
  sendEmbeddings,
};
