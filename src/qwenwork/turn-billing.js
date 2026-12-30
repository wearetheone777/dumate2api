// src/qwenwork/turn-billing.js - 千问办公「逐轮账单归因」（2026-12-30，P61 ⑧-b）
//
// 目标：把**单次请求**的真实扣费读出来，而不是靠余额差值猜。上游有一份按轮
// 落账的明细接口：
//
//   GET https://qwenwork.cn/user/billings/sessions/{session_id}/turns/{turn_id}/details
//
// 协议来源（源码核实 2026-12-30）：
//   · aiboujiang/dsh-connect-qwenwork 的 `src/maas.js`（`fetchTurnCredit` /
//     `buildBillingHeaders`）：host 是站点 `qwenwork.cn`（**不是** gateway 也不是
//     MaaS 分片），`sessionId` = `POST /api/desktop-sessions` 里我们传的
//     `session_id`，`turnId` = 那轮 chat 请求的 `x-mm-client-request-id`；
//     响应 `{data:{transaction_amount, details:[{amount:负数}]}}`。
//   · dd-luka/pi-qwenwork-connect 的 `src/billing.ts`：`transaction_amount` 为
//     **带符号**数值，负数且非零 = 已结算；404 / 0 / 正数 = 还没算完（不能当免费）。
//
// 结算时序（两家一致）：流结束后先 404 / `details: []`，通常 3~5 秒后才有明细。
// 所以这里**异步轮询**（不在响应路径上等）：默认 2s / 5s / 10s 三次，最长约
// 10 秒；取不到就静默放弃（只记一行 debug），绝不影响主请求。
//
// 精度：`transaction_amount` 以 0.0001 为单位（上游原值），这里**原样保留**
// （`transaction_amount` 字段），另给 `total` = |amount|（与本仓归因账本的
// `total` 同口径）。不做四舍五入到 2 位——那会把小额请求抹成 0。
//
// 开关：`DUMATE_QWENWORK_TURN_BILLING=0` / `off` 关闭（默认开，仅 MaaS 链路使用）。
const https = require('https');
const constants = require('./constants');
const sign = require('./cosy-sign');

const SITE_ORIGIN = 'https://qwenwork.cn';
const BILLINGS_PREFIX = '/user/billings/sessions';
// 默认轮询时刻（相对发起时刻，ms）。三次 GET 封顶：归因是锦上添花，
// 不值得为一个数字在后台打十几枪（aiboujiang 是 600ms × 15 次）。
const DEFAULT_OFFSETS = [2000, 5000, 10000];
const DEFAULT_TIMEOUT_MS = 6000;

function enabled() {
  const v = String(process.env.DUMATE_QWENWORK_TURN_BILLING || '').trim().toLowerCase();
  return !(v === '0' || v === 'off' || v === 'false' || v === 'no');
}

/**
 * 应用链路（`index.runOnce`，`gateway.qwenwork.cn` 的 chat）是否也用逐轮账单
 * **替代**余额差值归因（2026-12-30，P62 ③）。
 *
 * **默认关**，独立开关 `DUMATE_QWENWORK_TURN_BILLING_APP=1`（主开关仍要开着）。
 * 默认关的两个理由：
 *   1. 它会**替换**现有余额差值口径（不是叠加：同一 req_id 两条账会重复计数），
 *      属于归因口径变更，先让用户显式选择；
 *   2. 每个请求多出最多 3 次只读 GET（在响应之外异步跑，不影响延迟）。
 *
 * 真机已核实应用链路的 `session_id`（`chat.buildBody` 自造 uuid）**能被账单接口
 * 命中**（2026-12-30，`qwen3.8-flash` 0.0011 credits，见 LANDING-P62）。
 */
function enabledForApp() {
  const v = String(process.env.DUMATE_QWENWORK_TURN_BILLING_APP || '').trim().toLowerCase();
  const on = ['1', 'on', 'true', 'yes'].includes(v);
  return on && enabled();
}

/**
 * 这条请求用哪种归因来源（纯函数，便于离线锁默认口径）。
 *
 * @returns {'turn'|'capture'} turn = 逐轮明细；capture = 余额差值（既有口径）
 */
function planSource(opts = {}) {
  const turn = !!(opts.appEnabled && opts.reqId && opts.turnId && !opts.probe);
  return turn ? 'turn' : 'capture';
}

/** 明细接口 URL（纯函数；两个 id 都必须做编码——turn 来自我们，但仍是外部输入） */
function detailsUrl(sessionId, turnId, origin = SITE_ORIGIN) {
  return `${String(origin || SITE_ORIGIN).replace(/\/+$/, '')}${BILLINGS_PREFIX}`
    + `/${encodeURIComponent(String(sessionId || ''))}`
    + `/turns/${encodeURIComponent(String(turnId || ''))}/details`;
}

function platformTitle(p = process.platform) {
  if (p === 'win32') return 'Windows';
  if (p === 'darwin') return 'macOS';
  return p.charAt(0).toUpperCase() + p.slice(1);
}

/**
 * 账单接口的请求头。与桌面端一致（社区核实）：
 * 网关身份头 + UA 带平台段 + `x-client-source: desktop` + `x-mule-language: zh-CN`。
 * Authorization 用**账号自己的 OAuth token**（不是 MaaS 的 T2 票）。
 */
function billingHeaders(token) {
  const h = {
    ...sign.clientHeaders(),
    Accept: 'application/json',
    'User-Agent': `QwenWork/${constants.IDE_VERSION} (${platformTitle()}; ${process.arch})`,
    'x-client-source': 'desktop',
    'x-mule-language': 'zh-CN',
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function defaultGet(url, headers, timeoutMs) {
  return new Promise((resolve) => {
    let req;
    try {
      const u = new URL(url);
      req = https.request({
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
        res.on('end', () => { buf += dec.end(); resolve({ status: res.statusCode, body: buf }); });
        res.on('error', (e) => resolve({ status: 0, error: String((e && e.message) || e) }));
      });
      req.on('error', (e) => resolve({ status: 0, error: String((e && e.message) || e) }));
      req.on('timeout', () => { try { req.destroy(); } catch (e) { /* 已结束 */ } resolve({ status: 0, error: 'timeout' }); });
      req.end();
    } catch (e) {
      resolve({ status: 0, error: String((e && e.message) || e) });
    }
  });
}

/** 解析一次详情响应。已结算 → {settled:true, credits, amount}；否则 settled:false */
function parseDetails(res) {
  const status = Number(res && res.status) || 0;
  if (status === 404) return { settled: false, status, pending: true };
  if (status !== 200) return { settled: false, status, error: (res && res.error) || `HTTP ${status}` };
  let j = null;
  try { j = JSON.parse(String(res.body || '')); } catch (e) { j = null; }
  if (!j) return { settled: false, status, error: 'bad json' };
  const data = j.data && typeof j.data === 'object' ? j.data : j;
  const raw = data && data.transaction_amount;
  const amount = typeof raw === 'number' && Number.isFinite(raw)
    ? raw
    : (typeof raw === 'string' && /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN);
  const details = Array.isArray(data && data.details) ? data.details : [];
  if (!Number.isFinite(amount)) return { settled: false, status, pending: true };
  if (details.length === 0) return { settled: false, status, pending: true };
  // 负数是实扣；0 且已有明细行 = 本轮确实没扣（免费/额度抵扣），**是真值**
  if (amount > 0) return { settled: false, status, pending: true };
  return {
    settled: true,
    status,
    amount,
    credits: Math.abs(amount),
    details: details.length,
  };
}

/**
 * 轮询一轮账单，直到结算或超出预算。
 *
 * @param {object} opts
 * @param {string} opts.token 账号 OAuth token（**必填**）
 * @param {string} opts.sessionId 桌面会话 id
 * @param {string} opts.turnId 本轮 x-mm-client-request-id
 * @param {object} [opts.deps] 测试注入：{get, now, sleep, offsets, timeoutMs, origin}
 */
async function fetchTurnDetails(opts = {}) {
  const { token, sessionId, turnId } = opts;
  if (!token || !sessionId || !turnId) {
    return { ok: false, settled: false, error: 'missing credential/sessionId/turnId' };
  }
  const deps = opts.deps || {};
  const get = deps.get || defaultGet;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now || (() => Date.now());
  const offsets = Array.isArray(deps.offsets) && deps.offsets.length ? deps.offsets : DEFAULT_OFFSETS;
  const timeoutMs = Number(deps.timeoutMs) > 0 ? Number(deps.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const url = detailsUrl(sessionId, turnId, deps.origin);
  const headers = billingHeaders(token);
  const started = now();
  let last = { settled: false, error: 'not attempted' };
  for (const off of offsets) {
    const wait = started + off - now();
    if (wait > 0) await sleep(wait);
    last = parseDetails(await get(url, headers, timeoutMs));
    if (last.settled) return { ok: true, url, ...last };
    // 明确的鉴权/服务端错误不重试（重试也还是同一个答案）
    if (last.status === 401 || last.status === 403) {
      return { ok: false, url, settled: false, status: last.status, error: 'unauthorized' };
    }
  }
  return { ok: false, url, settled: false, status: last.status, error: last.error || 'not settled' };
}

/**
 * 把一轮的账单写进归因账本（`data/qwenwork-credits.jsonl`），由请求日志按
 * `req_id` 配对（`credits.indexByReqId`）。**失败一路静默**：这里是旁路
 * 观测，任何异常都不该冒到主请求上。
 *
 * @returns {Promise<object|null>} 落账的 entry（未结算/失败返回 null）
 */
async function attributeTurn(opts = {}) {
  const { account, reqId, sessionId, turnId, model } = opts;
  if (!enabled()) return null;
  if (!reqId) return null; // 没有关联键就写不进去（请求日志按它配对）
  const token = account && (account.accessToken || account.token);
  const r = await fetchTurnDetails({ token, sessionId, turnId, deps: opts.deps });
  if (!r || !r.settled) {
    if (opts.deps && typeof opts.deps.debug === 'function') {
      opts.deps.debug(`[qwenwork] turn billing 未结算 (${r && r.error ? r.error : 'pending'}) ${turnId}`);
    }
    return null;
  }
  const credits = require('./credits');
  const entry = {
    ts: Date.now(),
    req_id: String(reqId),
    model: String(model || ''),
    // 请求本身的耗时（由调用方在响应结束时传进来）。**不要在这里用
    // Date.now()-startedAt**：归因发生在 2~5 秒后的轮询里，那样记下来的是
    // 「归因时刻 - 开始」，与余额差值的 ms 口径（请求耗时）不是一回事。
    ms: Number.isFinite(Number(opts.durationMs)) ? Number(opts.durationMs) : null,
    // 与余额差值归因同口径的字段（界面/聚合只认 total）
    total: r.credits,
    // 来源标记：turn = 上游逐轮明细；缺省（旧行）= 余额差值
    source: 'turn',
    // 上游原值：**带符号**，0.0001 精度，原样保存
    transaction_amount: r.amount,
    turn_id: String(turnId),
    session_id: String(sessionId),
    account_id: account && account.id != null ? account.id : null,
    account: {
      id: String(account && account.id != null ? account.id : ''),
      name: (account && (account.nickname || account.username)) || '',
      tier: (account && account.tier) || '',
      planId: (account && account.planId) || '',
    },
  };
  try {
    credits.record(entry);
  } catch (e) {
    return null; // 落盘失败不影响主请求
  }
  return entry;
}

/** 仅测试：默认轮询时刻 */
function defaultOffsets() {
  return DEFAULT_OFFSETS.slice();
}

module.exports = {
  enabled,
  enabledForApp,
  planSource,
  detailsUrl,
  billingHeaders,
  parseDetails,
  fetchTurnDetails,
  attributeTurn,
  defaultOffsets,
  SITE_ORIGIN,
  BILLINGS_PREFIX,
};
