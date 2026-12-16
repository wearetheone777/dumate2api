// src/dumate-models.js - 搭子云端模型目录（网页凭据）
//
// 2026-12-13 实测：`GET https://dumate-svc.baidu.com/gateway/apis/v1/models`
// 用网页 cookie 换来的 app token 直接返回 200，响应形状：
//   { object: "list", data: [{ id, object, limit:{input,output},
//                              modalities:{input,...}, thinking:{mode}, ... }] }
//
// 这条链路不依赖桌面客户端：网页账号池里任意可用账号都能拉。拉到的结果
// 走 dumate-catalog.importModels 的同一套过滤规则（排除 model-* / OCR /
// embedding / reranker / 生图等非对话入口），再写成 data/dumate-catalog.json。
// 网关的 /v1/models 与管理端模型页都读这份快照，因此一次刷新能让两个进程
// 同时看到新目录（跨进程靠文件 mtime，不需要重启网关）。
//
// 设计边界：
//   1. **只读模型元数据**。token / cookie / endpoint 不进入快照，也不返回给
//      管理端；落盘复用 dumate-catalog 的过滤与快照格式。
//   2. 上游目录接口偶尔抖动时**不覆盖旧快照**：失败只返回错误，保留上一次
//      成功结果，避免刷新把可用列表清空。
//   3. 缓存 60 秒（`DUMATE_DUMATE_MODELS_CACHE_MS` 可覆盖）。管理端刷新传
//      force，跳过缓存；普通页面加载走缓存，避免每次渲染都打上游。
const https = require('https');
const dumateCatalog = require('./dumate-catalog');

// 与 web-pool.callModel 同一约定：这里是相对 GATEWAY_PREFIX 的路径
const MODELS_PATH = '/models';
const _CACHE_MS = parseInt(process.env.DUMATE_DUMATE_MODELS_CACHE_MS || '60000', 10);
// 非法/负数一律回落到默认 60s；显式 0 表示不缓存（每次都打上游）。
// 直接拿 parseInt 的 NaN 去比较会让缓存判断恒 false（等于每次都打上游），
// 把「配错了」变成「静默不缓存」，所以这里显式收敛。
const CACHE_MS = Number.isFinite(_CACHE_MS) && _CACHE_MS >= 0 ? _CACHE_MS : 60000;
// 单次刷新（整池账号挨个试）的总时间预算：账号多、个别账号网络慢时不让刷新被
// 拖到 N×timeout。超预算即返回错误、走本地降级，管理端不会长时间卡住。
const _BUDGET_MS = parseInt(process.env.DUMATE_DUMATE_MODELS_BUDGET_MS || '20000', 10);
const BUDGET_MS = Number.isFinite(_BUDGET_MS) && _BUDGET_MS > 0 ? _BUDGET_MS : 20000;
let cache = { at: 0, data: null };

/** 云端模型行 → dumate-catalog.importModels 认识的配置形状 */
function toProviderConfig(list) {
  const models = Object.create(null);
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || typeof m.id !== 'string' || !m.id.trim()) continue;
    const id = m.id.trim();
    models[id] = {
      id,
      limit: {
        context: m.limit && m.limit.input,
        output: m.limit && m.limit.output,
      },
      modalities: {
        input: (m.modalities && Array.isArray(m.modalities.input))
          ? m.modalities.input
          : ['text'],
      },
      tool_call: m.tool_call !== false,
      // thinking.mode === 'never' 表示该入口不思考；其余（auto/always/…）
      // 先按可思考处理，具体档位仍由 dumate-reasoning 的运行时白名单收敛。
      reasoning: !!(m.thinking && m.thinking.mode && m.thinking.mode !== 'never')
        || m.reasoning === true,
    };
  }
  return { provider: { QianfanPersonalQuota: { models } } };
}

/** 解析云端响应；抛错由 fetchModels 统一转成 {ok:false,error} */
function parseModels(payload) {
  const list = payload && Array.isArray(payload.data) ? payload.data : null;
  if (!list) throw new Error('云端模型列表响应缺少 data 数组');
  const imported = dumateCatalog.importModels(toProviderConfig(list));
  return { imported, rawCount: list.length };
}

function requestModels(token, agent, timeout, gatewayHost, gatewayPrefix) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: gatewayHost,
        path: gatewayPrefix + MODELS_PATH,
        method: 'GET',
        timeout,
        ...(agent ? { agent } : {}),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'X-Dumate-Client-Type': 'web',
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch (e) { /* 非 JSON */ }
          resolve({ status: res.statusCode, json, raw: raw.slice(0, 300) });
        });
      },
    );
    req.on('error', (e) => resolve({ status: 0, json: null, raw: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null, raw: 'timeout' }); });
    req.end();
  });
}

/**
 * 拉取云端模型目录。
 * @returns {Promise<{ok:boolean, models?:object, excluded?:number, rawCount?:number,
 *                    fetchedAt?:number, account?:string, error?:string, cached?:boolean,
 *                    timedOut?:boolean}>}
 */
async function fetchModels({ force = false, timeout = 20000, budgetMs = BUDGET_MS } = {}) {
  if (!force && cache.data && Date.now() - cache.at < CACHE_MS) {
    return { ...cache.data, cached: true };
  }

  // 延迟 require：parseModels 是纯函数，单元测试不应初始化账号池。
  const accounts = require('./accounts');
  const webPool = require('./web-pool');
  const proxyAgent = require('./proxy-agent');
  const tried = new Set();
  const total = accounts.list().filter((a) => a.enabled !== false).length;
  const budget = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : BUDGET_MS;
  const deadline = Date.now() + budget;
  let lastError = '';
  let timedOut = false;
  for (let i = 0; i < total; i++) {
    // 每轮先看总预算：用尽就不再试后面的账号（否则账号越多刷新越慢）。
    if (Date.now() >= deadline) { timedOut = true; break; }
    const picked = webPool.pick(tried);
    if (!picked) break;
    const account = picked.account;
    tried.add(account.id);

    let agent = null;
    try {
      agent = proxyAgent.getAgentFor(account);
    } catch (e) {
      lastError = e.message;
      continue;
    }

    const token = await webPool.getToken(account, true, agent);
    if (!token.ok || !token.token) {
      lastError = token.error || '取 token 失败';
      // 只有真 401（cookie 过期，getToken 置 expired=true）才按 session_dead 罚；
      // 网络/5xx 等 token.expired=false 的失败用 status 0（breaker，可自愈）——
      // 一律标 401 会把一次网络抖动误判成「凭证失效」，把健康账号下线。
      webPool.markFailure(account.id, { status: token.expired ? 401 : 0, message: lastError });
      continue;
    }

    // 单次请求超时也按剩余预算收敛（至少留 1s），避免一个慢账号吃光整个预算。
    const remaining = Math.max(1000, deadline - Date.now());
    const r = await requestModels(token.token, agent, Math.min(timeout, remaining), webPool.GATEWAY_HOST, webPool.GATEWAY_PREFIX);
    if (r.status === 200 && r.json) {
      try {
        const { imported, rawCount } = parseModels(r.json);
        const out = {
          ok: true,
          models: imported.models,
          excluded: imported.excluded,
          rawCount,
          fetchedAt: Date.now(),
          account: accounts.displayName(account),
        };
        cache = { at: Date.now(), data: out };
        webPool.markSuccess(account.id);
        return out;
      } catch (e) {
        lastError = `解析模型列表失败：${e.message}`;
        break; // 响应形状错误换账号也不会变好
      }
    }

    lastError = `HTTP ${r.status} ${String(r.raw || '').slice(0, 160)}`;
    if (r.status === 401 || r.status === 403) {
      webPool.markFailure(account.id, { status: r.status, message: lastError });
    }
  }

  const suffix = timedOut ? '（刷新超预算，已停止重试）' : '';
  return { ok: false, error: (lastError || '没有可用的网页账号') + suffix, timedOut };
}

/**
 * 拉取并写入 data/dumate-catalog.json（source='server'）。
 * 失败时不写盘，保留上一次成功的快照。
 */
async function sync({ force = true, timeout = 20000, budgetMs } = {}) {
  const r = await fetchModels({ force, timeout, budgetMs });
  if (!r.ok) return r;
  try {
    const saved = dumateCatalog.saveCatalog(
      { models: r.models, excluded: r.excluded, schema: 1 },
      { source: 'server', fetchedAt: r.fetchedAt },
    );
    // 不回传完整 models：这是管理端刷新接口的响应，几十个模型的元数据
    // 会让响应膨胀；调用方读快照即可。
    return {
      ok: true,
      count: Object.keys(r.models).length,
      rawCount: r.rawCount,
      excluded: r.excluded,
      fetchedAt: r.fetchedAt,
      account: r.account,
      saved,
    };
  } catch (e) {
    return { ok: false, error: `写入模型快照失败：${e.message}` };
  }
}

module.exports = { fetchModels, sync, parseModels, toProviderConfig, MODELS_PATH, CACHE_MS, BUDGET_MS };
