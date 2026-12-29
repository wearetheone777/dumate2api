// src/qwenwork/chat-modes.js - 动态模型目录（2026-12-30，P60 P1-⑤）
//
// `GET {gateway}/api/desktop/chat-modes` 返回上游当前可见的档位目录，带
// `is_vl` / `max_input_tokens` / `price_factor` / `format`（openai/chat-completions
// 或 anthropic/messages）等元数据。`/api/v2/model/list` 是应用链路的模型表，
// 这份是**桌面/MaaS 侧**的目录——两者都有时以 chat-modes 的能力位为准
// （它带协议归属，决定 MaaS 链路走 chat 还是 messages）。
//
// 证据来源（已核实，非猜测）：magpie-qwenwork 0.4.0 的
// `src/constants.mjs`（CATALOG_PATH）、`src/http.mjs`（desktopHeaders）、
// `src/catalog.mjs`（normalizeCatalog 的字段名）。CN 网关上的可用性**未真机
// 验证**（社区快照跑的是 qwenwork.ai 国际版），所以失败一律静默回落静态表；
// 开关 `DUMATE_QWENWORK_DYNAMIC_CATALOG` 默认开，置 0 可关。
//
// 三条纪律：
//   1. **绝不阻塞请求路径**：`maybeRefresh()` 只在后台发一次 GET（TTL 10 分钟），
//      超时 5 秒，失败 60 秒内不再重试。`buildBody` 只同步读缓存。
//   2. **静态表永远兜底**：目录拉不到 / 解析空 / 条目未知 → 原样保留静态元数据。
//      不往 /v1/models 里新增目录独有的模型（无计划权限的档位会 403）。
//   3. 缓存只存**能力位**，不存凭证；错误信息不带 token。
const https = require('https');
const crypto = require('crypto');
const constants = require('./constants');
const sign = require('./cosy-sign');

const FORMAT_ANTHROPIC = 'anthropic/messages';
const FORMAT_OPENAI = 'openai/chat-completions';

/** 本地缓存：{ at, map: Map<key, entry>, lastError, count } */
let cache = { at: 0, map: null, lastError: '', count: 0 };
let inflight = null;
let lastAttemptAt = 0;
const FAIL_BACKOFF_MS = 60000;

// 现读环境变量：改开关不需要重启进程（与 model-overrides 的 mtime 热读同精神）。
function enabled() {
  const v = String(process.env.DUMATE_QWENWORK_DYNAMIC_CATALOG || '').trim().toLowerCase();
  if (['0', 'off', 'false', 'no'].includes(v)) return false;
  if (['1', 'on', 'true', 'yes'].includes(v)) return true;
  return constants.DYNAMIC_CATALOG;
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** format → 本项目协议词（与 index.resolveProtocol 的产物一致） */
function protocolOf(format) {
  const f = String(format || '').trim().toLowerCase();
  if (!f) return '';
  if (f === FORMAT_ANTHROPIC || f.includes('anthropic')) return 'messages';
  if (f.includes('responses')) return 'responses';
  if (f.includes('chat')) return 'chat';
  return '';
}

/** 归一化一条目录项（纯函数，便于离线验证） */
function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const key = String(raw.key || raw.model_key || raw.model || '').trim();
  if (!key) return null;
  const i18n = raw.i18n && typeof raw.i18n === 'object' ? raw.i18n : {};
  const en = i18n.display_name || i18n.displayName || {};
  const name = String(en.en || raw.display_name || raw.displayName || raw.name || key).trim() || key;
  // 能力位用 null 表示「目录没说」，避免把未知当成 false 覆盖静态值
  const isVl = raw.is_vl === undefined ? null : raw.is_vl === true;
  const reasoning = raw.is_reasoning === undefined ? null : raw.is_reasoning === true;
  const contextWindow = numOrNull(raw.max_input_tokens ?? raw.maxInputTokens ?? raw.context_window ?? raw.contextWindow);
  // max_output_tokens 在 magpie 的归一化里没有，但上游若给了就收（字段名未实测）
  const maxOutputTokens = numOrNull(raw.max_output_tokens ?? raw.maxOutputTokens ?? raw.max_tokens ?? raw.maxTokens);
  const rate = numOrNull(raw.price_factor ?? raw.priceFactor);
  const protocol = protocolOf(raw.format);
  return {
    key,
    name,
    isVl,
    reasoning,
    contextWindow,
    maxOutputTokens,
    rate,
    protocol,
    provider: String(raw.provider || ''),
    enabled: raw.enable !== false,
  };
}

/** 解析目录响应（纯函数）：认 `catalog` 与 `modes` 两种外壳；同 key 取第一条 */
function parseCatalog(payload) {
  const raw = Array.isArray(payload && payload.catalog)
    ? payload.catalog
    : Array.isArray(payload && payload.modes)
      ? payload.modes
      : [];
  const map = new Map();
  for (const item of raw) {
    const e = normalizeEntry(item);
    if (!e || !e.enabled) continue;
    if (map.has(e.key)) continue; // 目录会按档位重复同一 key（standard + frontier），取第一条
    map.set(e.key, e);
  }
  return map;
}

/** 把缓存的能力位合并到静态模型行上（未知字段保持原值） */
function applyTo(entries) {
  if (!Array.isArray(entries)) return entries;
  const map = cache.map;
  if (!map || !map.size) return entries;
  return entries.map((e) => {
    const c = map.get(e && e.key);
    if (!c) return e;
    return {
      ...e,
      name: c.name || e.name,
      multimodal: c.isVl == null ? e.multimodal : c.isVl,
      reasoning: c.reasoning == null ? e.reasoning : c.reasoning,
      contextWindow: c.contextWindow != null ? c.contextWindow : e.contextWindow,
      maxOutputTokens: c.maxOutputTokens != null ? c.maxOutputTokens : e.maxOutputTokens,
      rate: c.rate != null ? c.rate : e.rate,
      protocol: c.protocol || e.protocol,
      // 界面据此显示「能力位来自桌面目录」
      catalogSource: 'desktop-chat-modes',
    };
  });
}

/** 同步读某项的 max_output_tokens（chat.buildBody 用；无则 null） */
function maxOutputOf(key) {
  if (!cache.map) return null;
  const e = cache.map.get(String(key || ''));
  return e && Number.isFinite(e.maxOutputTokens) && e.maxOutputTokens > 0 ? e.maxOutputTokens : null;
}

/** 同步读某项的 is_vl（目录优先，未收录返回 null） */
function isVlOf(key) {
  if (!cache.map) return null;
  const e = cache.map.get(String(key || ''));
  return e && typeof e.isVl === 'boolean' ? e.isVl : null;
}

function fresh(now = Date.now()) {
  return !!(cache.map && cache.map.size && now - cache.at < constants.CHAT_MODES_TTL_MS);
}

/** 一次 GET。deps.get 仅供测试注入（返回 {status, raw}） */
function defaultGet(url, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'GET',
      headers,
      timeout: timeoutMs,
    }, (res) => {
      const { StringDecoder } = require('string_decoder');
      const dec = new StringDecoder('utf8');
      let buf = '';
      res.on('data', (c) => { buf += dec.write(c); });
      res.on('end', () => { buf += dec.end(); resolve({ status: res.statusCode, raw: buf }); });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('chat-modes timeout')));
    req.end();
  });
}

function headersFor(account) {
  return {
    Accept: 'application/json',
    'User-Agent': constants.USER_AGENT,
    'X-Request-Id': crypto.randomUUID(),
    ...sign.clientHeaders(),
    Authorization: `Bearer ${account.accessToken}`,
  };
}

/**
 * 强制/按需拉一次目录。失败只记 lastError，不抛（调用方从不依赖它成功）。
 * @param {object} account 账号记录（要有 accessToken）
 */
async function refresh(account, opts = {}) {
  if (!enabled()) return { ok: false, skipped: 'disabled' };
  if (!account || !account.accessToken) return { ok: false, skipped: 'no_account' };
  if (inflight && !opts.force) return inflight;
  const deps = opts.deps || {};
  const get = deps.get || defaultGet;
  const now = deps.now ? deps.now() : Date.now();
  lastAttemptAt = now;
  const url = `${constants.GATEWAY}${constants.CHAT_MODES_PATH}`;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : constants.CHAT_MODES_TIMEOUT_MS;
  inflight = (async () => {
    try {
      const res = await get(url, headersFor(account), timeoutMs);
      if (!res || res.status !== 200) {
        cache = { ...cache, lastError: `桌面目录 HTTP ${res ? res.status : 0}` };
        return { ok: false, error: cache.lastError };
      }
      let payload = null;
      try { payload = JSON.parse(res.raw); } catch (e) { payload = null; }
      const map = payload ? parseCatalog(payload) : new Map();
      if (!map.size) {
        cache = { ...cache, lastError: '桌面目录响应无可用条目' };
        return { ok: false, error: cache.lastError };
      }
      cache = { at: deps.now ? deps.now() : Date.now(), map, lastError: '', count: map.size };
      return { ok: true, count: map.size };
    } catch (e) {
      cache = { ...cache, lastError: String((e && e.message) || e).slice(0, 200) };
      return { ok: false, error: cache.lastError };
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/**
 * stale-while-revalidate：缓存新鲜就什么都不做；过期则**后台**拉一次。
 * 调用方不 await（对话路径不能被目录拖慢）。失败后 60 秒内不再试。
 */
function maybeRefresh(account, opts = {}) {
  if (!enabled()) return null;
  if (!account || !account.accessToken) return null;
  const now = opts.now ? opts.now() : Date.now();
  if (fresh(now)) return null;
  if (inflight) return inflight;
  if (lastAttemptAt && now - lastAttemptAt < FAIL_BACKOFF_MS && cache.lastError) return null;
  const p = refresh(account, opts);
  if (p && typeof p.catch === 'function') p.catch(() => { /* refresh 内部已吞 */ });
  return p;
}

/** 状态（管理端/排障用）：不含凭证 */
function status() {
  return {
    enabled: enabled(),
    fresh: fresh(),
    count: cache.count || 0,
    at: cache.at || 0,
    lastError: cache.lastError || '',
  };
}

/** 仅测试：重置模块级缓存 */
function _reset() {
  cache = { at: 0, map: null, lastError: '', count: 0 };
  inflight = null;
  lastAttemptAt = 0;
}

module.exports = {
  enabled,
  normalizeEntry,
  parseCatalog,
  applyTo,
  maxOutputOf,
  isVlOf,
  refresh,
  maybeRefresh,
  status,
  _reset,
  FORMAT_ANTHROPIC,
  FORMAT_OPENAI,
};
