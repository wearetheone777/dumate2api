// src/dumate-rate-probe.js - 搭子实测倍率的探针核心与低频自动重测（2026-12-24，P1-2 / #32）
//
// ## ⚠ 这一整个模块干的是**计费请求**
//
// 本仓没有免费模型：`measureOnce` 每跑一次就是一次真对话调用（数数请求 + 512
// 输出预算，单次实测在分毫积分级），百度那边**单向暗改倍率、不发通知**（issue #32）。
// 所以三条硬纪律，改代码前先读：
//
//   1. **默认关闭**（`enabled: false` 出厂）。没有任何「首次启动自动打开」的路径——
//      连环境变量都没有：这里刻意不提供 `DUMATE_RATE_MONITOR=1` 这类强制开启项
//      （balance-refresh 有，但那条是纯读接口，这条是花钱的）。开启只能走管理端
//      `PUT /api/admin/dumate-rate-monitor/config`，且落审计。
//   2. **每账号每日上限固定**（默认 2 次）+ **单轮模型数有上界**（默认 4 个）。
//      成本账（按出厂值）：30 天 ÷ 7 天 ≈ 4.3 轮 × ≤4 模型 = **最坏约 17 次调用/月**，
//      单次实测在「零点几分积分」级 → 月成本 <2 积分。够早发现 #32 那种
//      +16.6% 的调价，又不会让监控本身变成一个新的消耗源。
//   3. **只重测「新鲜度超期」的模型**。已新鲜的数据再测一遍是纯烧积分。
//
// ## 单位与口径（不可互比）
//
//   * `pts/1k_tok`（`billed`）——本模块自动重测写的口径：单次小请求 + 余额前后差。
//   * `pts/1k_out`（`pointsPerKOut`）——双点解斜率，更准，**只有** `test/probe-dumate-rates.js`
//     手写。自动路径**没有**实现它（那需要两次不同长度调用 = 双倍计费，且算法与
//     脚本必须同源；照抄一份必然漂移）。要 out 口径就手跑那个脚本。
//   两种口径各有各的 history 与 drift，跨单位比较在本仓是反复踩过的坑，禁止。
//
// ## 与告警面的分工
//
// 本模块**不**负责告警，只负责把数字测出来落进 `dumate-rate-cache.json`。
// 漂移超阈的判定在 `src/admin/alerts.js` 的 `rate_drift` 规则里（只读本地缓存，
// 零上游调用）。所以「只开告警、不开自动重测」是合法组合：用户自己手点计费自检，
// 或由别人写缓存，告警照样能命中——这一步不花积分。
const { readJSON, writeJSON } = require('./admin/store');
const { beijingDay } = require('./task-caps');

const CONFIG_FILE = 'dumate-rate-monitor.json';
const CAPS_FILE = 'dumate-rate-caps.json';
const DAY_MS = 86400000;
// 探针串行间隔（同 task-scheduler 的 PER_ACCOUNT_DELAY_MS 思路）：
// 同一瞬间把所有账号打满是最明显的机器特征
const PER_MODEL_DELAY_MS = 2000;
// 抖动比例：只在 0 ~ interval×10% 之间**延后**（7 天 → 0~16.8h）。
// 刻意不做 ±：往前抖会把下次时刻推到过去，被兜底 clamp 成「1 分钟后就跑」——
// 用户刚保存配置就凭空挨一次计费请求。打散固定节奏只需要每次落在不同偏移上。
const JITTER_RATIO = 0.1;
const JITTER_CAP_MS = 12 * 3600000;   // 再长的间隔也不抖过 12 小时，否则排程失去意义
const MIN_DELAY_MS = 60000;           // 兜底：不允许「立刻重排」造成忙循环

const DEFAULT_MODELS = ['qwen38-flash'];
const DEFAULT_INTERVAL_DAYS = Math.min(90, Math.max(1,
  parseInt(process.env.DUMATE_RATE_MONITOR_INTERVAL_DAYS || '7', 10) || 7));
const DEFAULT_HOUR = clampInt(process.env.DUMATE_RATE_MONITOR_HOUR, 0, 23, 4);
const DEFAULT_MINUTE = clampInt(process.env.DUMATE_RATE_MONITOR_MINUTE, 0, 59, 30);
const DEFAULT_DAILY_CAP = Math.min(20, Math.max(1,
  parseInt(process.env.DUMATE_RATE_MONITOR_DAILY_CAP || '2', 10) || 2));
const DEFAULT_MAX_PER_ROUND = Math.min(20, Math.max(1,
  parseInt(process.env.DUMATE_RATE_MONITOR_MAX_PER_ROUND || '4', 10) || 4));

function clampInt(raw, min, max, fallback) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

/** 自动重测的默认模型清单（逗号分隔，只影响默认值，界面配置优先） */
function defaultModels() {
  const raw = String(process.env.DUMATE_RATE_MONITOR_MODELS || '').trim();
  if (!raw) return [...DEFAULT_MODELS];
  return raw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, DEFAULT_MAX_PER_ROUND);
}

/** 计费自检探针的口径说明（原在 routes/dumate.js，移到这里做单一来源） */
const BILLING_NOTE = '搭子没有标称倍率（上游不吐 price_factor），billed 是实测「每千 token 积分成本」，'
  + '与其他通道的倍率数字不可互比。cost=null 表示没测到（并发流量混入 / 结算延迟），不补 0。';

// ---------------------------------------------------------------------------
// 依赖注入
//
// 探针要碰的东西全在这里收口：默认实现**全部惰性 require**，理由是两件事——
//   1. 关闭态（出厂默认）不该因为 require 一个观测模块就把 web-pool / chatlab
//      整条上游链路拉进进程（`test/unit/dumate-rate-probe.test.js` 断言这一点）；
//   2. 单测要把每个外呼换成 spy，断言「未授权时零外呼」是验收硬条件。
// ---------------------------------------------------------------------------
function defaultDeps() {
  return {
    snapshotBalances: () => require('./admin/routes/chatlab').snapshotBalances(),
    costOf: (id, before, after) => require('./admin/routes/chatlab').costOf(id, before, after),
    call: (reqPath, method, body, opts) => require('./web-pool').callWithFailover(reqPath, method, body, opts),
    mapModel: (name) => require('./modelmap').mapModel(name, { catalog: true }),
    pickUsage: (usage) => require('./reqlog').pickUsage(usage),
    saveRateEntry: (model, entry) => require('./dumate-billing').saveRateEntry(model, entry),
    rateSnapshot: (model, now) => require('./dumate-billing').rateSnapshotForTarget(model, now),
    listAccounts: () => (require('./accounts').load().accounts || []).filter((a) => a.enabled !== false),
    now: () => Date.now(),
  };
}

// ---------------------------------------------------------------------------
// 配置与运行态（落盘 data/dumate-rate-monitor.json）
//
// 与 autotask.js 同族：定时器只活在进程内，重启后靠这份文件知道开没开、上次
// 什么时候真跑过。这里**必须**持久化 `last_run_at`——autotask 只需记「哪天跑过」
// （签到幂等、多跑无害），而探针多跑一次就是真金白银：只存日期的话，每天重启
// 一次就会每天补跑一次，7 天的节奏形同虚设。
// ---------------------------------------------------------------------------
function loadConfig() {
  const saved = readJSON(CONFIG_FILE, null) || {};
  // 落盘用 snake_case（本仓配置文件一贯口径），读取两种写法都认——
  // 只认一种的话「保存后再重启」会静默退回默认值（7 天/关），比报错更坏
  const get = (camel, snake) => (saved[camel] !== undefined ? saved[camel] : saved[snake]);
  const models = Array.isArray(get('models', 'models'))
    ? get('models', 'models').map((m) => String(m || '').trim()).filter(Boolean).slice(0, 20)
    : defaultModels();
  return {
    // 出厂即关。只有 PUT config 显式传 enabled 才会打开（并落审计）。
    enabled: saved.enabled === true,
    intervalDays: Number(get('intervalDays', 'interval_days')) >= 1 && Number(get('intervalDays', 'interval_days')) <= 90
      ? Math.round(Number(get('intervalDays', 'interval_days'))) : DEFAULT_INTERVAL_DAYS,
    hour: Number.isInteger(saved.hour) ? clampInt(saved.hour, 0, 23, DEFAULT_HOUR) : DEFAULT_HOUR,
    minute: Number.isInteger(saved.minute) ? clampInt(saved.minute, 0, 59, DEFAULT_MINUTE) : DEFAULT_MINUTE,
    dailyPerAccountCap: inRange(get('dailyPerAccountCap', 'daily_per_account_cap'), 1, 20, DEFAULT_DAILY_CAP),
    maxModelsPerRound: inRange(get('maxModelsPerRound', 'max_models_per_round'), 1, 20, DEFAULT_MAX_PER_ROUND),
    models,
    // 上次**真正发起过一轮**的时刻（含失败——失败也算跑过，否则一坏到底地重试会连烧积分）
    lastRunTs: Number(get('lastRunTs', 'last_run_at')) || 0,
    lastRunDay: typeof get('lastRunDay', 'last_run_day') === 'string' ? get('lastRunDay', 'last_run_day') : '',
  };
}

function inRange(raw, min, max, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback;
}

function saveConfig() {
  writeJSON(CONFIG_FILE, {
    enabled: state.enabled,
    interval_days: state.intervalDays,
    hour: state.hour,
    minute: state.minute,
    daily_per_account_cap: state.dailyPerAccountCap,
    max_models_per_round: state.maxModelsPerRound,
    models: state.models,
    last_run_at: state.lastRunTs || null,
    last_run_day: state.lastRunDay || '',
    updated_at: Date.now(),
  });
}

const state = {
  ...loadConfig(),
  last_result: null,
  next_run_at: null,
  running: false,
  catchup_reason: '',
};

// ---------------------------------------------------------------------------
// 每账号每日探针次数（独立计数文件，不塞进 task-caps 的 KINDS）
//
// 为什么另开一份：`task-caps.js` 的 KINDS 是「任务/提问/抽奖」专用枚举，
// `assertKind` 会拒绝未知类型；往里加探针类型等于把两类完全不同的资源
// （交互次数 vs 计费调用）绑进同一份上限语义，将来谁改限额都会互相踩。
// 日界口径复用 `beijingDay`——那一处是共用的，不复制。
// ---------------------------------------------------------------------------
function capsRead() {
  const j = readJSON(CAPS_FILE, null);
  return j && typeof j === 'object' && j.accounts && typeof j.accounts === 'object' ? j : { accounts: {} };
}

function capUsed(accountId, now) {
  const cur = capsRead().accounts[String(accountId)];
  if (!cur || cur.day !== beijingDay(now)) return 0;
  const n = Number(cur.probes);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function capRemaining(accountId, now, cap) {
  return Math.max(0, cap - capUsed(accountId, now));
}

/** 计数在动作发起**后**消耗，但失败也计（防「上游一直报错就无限重试」） */
function capConsume(accountId, now) {
  const target = capsRead();
  const day = beijingDay(now);
  const key = String(accountId == null || accountId === '' ? 'unknown' : accountId);
  const prevOf = (k) => {
    const v = target.accounts[k];
    if (!v || v.day !== day) return 0;
    const n = Number(v.probes);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const accounts = {};
  // 只保留当天条目，文件有界（与 task-caps 同处理）
  for (const k of Object.keys(target.accounts)) {
    if (k !== key && prevOf(k) > 0) accounts[k] = { day, probes: prevOf(k) };
  }
  accounts[key] = { day, probes: prevOf(key) + 1 };
  writeJSON(CAPS_FILE, { accounts, updated_at: now });
  return accounts[key].probes;
}

/** 所有启用账号都到顶了才停轮——号之间可以互相让位（探针失败不惩罚账号） */
function capsExhausted(list, now, cap) {
  if (!Array.isArray(list) || !list.length) return false;   // 没有账号清单时不拦（由调用方的 call 自己失败）
  return list.every((a) => capRemaining(a.id, now, cap) <= 0);
}

// ---------------------------------------------------------------------------
// A. 单次探针（从 routes/dumate.js 的 billing-check 搬来，逻辑逐行等价）
// ---------------------------------------------------------------------------

/**
 * @param {object} p
 * @param {string} [p.model] 用户传的名字（可带 dumate/ 前缀）；空 = model-text
 * @param {object} [p.deps] 注入点，见 defaultDeps
 * @param {number} [p.timeout] 单次调用超时
 * @returns {Promise<object>} 与旧端点**完全同形状**：
 *   成功 `{ ok:true, model, mapped, account, expected:null, cost, costState, tokens, billed, elapsedMs, note }`
 *   失败 `{ ok:false, model, mapped, error, elapsedMs }`
 */
async function measureOnce(p = {}) {
  const deps = { ...defaultDeps(), ...(p.deps || {}) };
  const now = () => (deps.now ? deps.now() : Date.now());
  const raw = String(p.model == null ? '' : p.model).replace(/^dumate\//, '').trim();
  // mapModel 兜底是网关的真实行为——探针沿用并把映射结果透出（传错名测到
  // fallback 至少看得见，比静默好）。探针走网页池 = 云端链路，清单路由名必须
  // 直传，否则测的是 model-text 却把倍率记在请求名上（review #7）。
  const mapped = deps.mapModel(raw || 'model-text');
  const startedAt = now();
  const before = await deps.snapshotBalances();
  const payload = {
    model: mapped,
    messages: [{ role: 'user', content: 'Count from 1 to 200, digits separated by spaces only, no other text.' }],
    max_tokens: 512,
    stream: false,
  };
  let r;
  try {
    // probe: 探针失败不惩罚网页池账号（观测动作不伤号，hub v1.7.20 #134）
    r = await deps.call('/chat/completions', 'POST', payload, { timeout: p.timeout || 120000, probe: true });
  } catch (e) {
    return { ok: false, model: raw || 'model-text', mapped, error: e.message, elapsedMs: now() - startedAt };
  }
  if (!r || !r.ok) {
    // 错误串与老路由逐字一致（前端/文档依赖）：取不到 error 就报状态码
    return {
      ok: false, model: raw || 'model-text', mapped,
      error: (r && r.error) || `HTTP ${(r && r.status) || 0}`,
      elapsedMs: now() - startedAt,
    };
  }
  const billing = require('./dumate-billing');
  const u = deps.pickUsage((r.json || {}).usage);
  const after = await deps.snapshotBalances();
  const acct = r.account || null;
  const cost = deps.costOf(acct && acct.id, before, after);
  const total = u.total || 0;
  const v = billing.verdictOf(cost);
  // 实测值落缓存：模型页「消耗倍率」列与 rate_drift 告警都读这一份（7 天 TTL）。
  // 只在测到正数时写——unmeasured/zero/negative 都不能当倍率展示。
  const billed = billing.billedRate(cost, total);
  if (billed != null && billed > 0) {
    deps.saveRateEntry(mapped, {
      billed, cost, tokens: total,
      account: acct ? (acct.nickname || acct.name || acct.id) : null,
    });
  }
  return {
    ok: true,
    model: raw || 'model-text',
    mapped,
    account: acct ? (acct.nickname || acct.name || acct.id) : null,
    accountId: acct && acct.id != null ? acct.id : null,
    expected: null, // 搭子无标称倍率，恒 null（不编）
    cost,
    costState: v.state,
    tokens: total,
    billed,
    elapsedMs: now() - startedAt,
    note: BILLING_NOTE,
  };
}

// ---------------------------------------------------------------------------
// B. 一轮自动重测
// ---------------------------------------------------------------------------

/**
 * 该模型这次要不要测：没有记录 / 已过期 / 超过 interval → 要；新鲜 → 跳过（省积分）。
 *
 * `ageDays == null` 单独成一条：快照里 null 表示「没有测量时刻」，
 * 而 `Number(null)` 是 0（有限值），不先挡住就会被当成「今天刚测过」永远不重测。
 */
function recheckDue(model, cfg, deps, now) {
  let snap = null;
  try { snap = deps.rateSnapshot(model, now); } catch (e) { snap = null; }
  if (!snap) return { due: true, reason: 'never_measured', ageDays: null, snap: null };
  const ageDays = snap.ageDays == null ? null : Number(snap.ageDays);
  if (snap.stale) return { due: true, reason: 'stale', ageDays, snap };
  if (ageDays == null || !Number.isFinite(ageDays)) return { due: true, reason: 'no_timestamp', ageDays: null, snap };
  if (ageDays > (Number(cfg.intervalDays) || DEFAULT_INTERVAL_DAYS)) return { due: true, reason: 'interval_elapsed', ageDays, snap };
  return { due: false, reason: 'fresh', ageDays, snap };
}

/**
 * 跑一轮自动重测（串行）。opts 全可注入，供离线断言。
 * @param {object} [opts] { config, deps, models, force, now, sleep, onResult }
 * @returns {Promise<{attempted,measured,skipped,capped,errors,results,note}>}
 */
async function runScheduled(opts = {}) {
  const cfg = { ...state, ...(opts.config || {}) };
  const deps = { ...defaultDeps(), ...(opts.deps || {}) };
  const now = Number(opts.now) || Date.now();
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const out = { attempted: 0, measured: 0, skipped: 0, capped: 0, errors: 0, results: [], gate: '' };

  // 闸门在最前面：关闭态连「读账号清单」都不做，保证零外呼
  if (!cfg.enabled && opts.force !== true) {
    out.gate = 'disabled';
    out.note = '自动重测未开启（默认关闭：探针是计费请求）。要跑就显式开 enabled 或调 POST /run。';
    return out;
  }

  // 显式传了 models 就照它（**空数组也是显式**：表示「这轮什么都不测」）。
  // 不能写成 `opts.models.length ? ... : cfg.models`——那样路由传空清单会
  // 悄悄回落到配置里的模型，把「没授权」变成「真发一次计费探针」。
  const wanted = (opts.models !== undefined ? opts.models : cfg.models || [])
    .map((m) => String(m || '').trim()).filter(Boolean);
  const maxN = Math.max(1, Number(cfg.maxModelsPerRound) || DEFAULT_MAX_PER_ROUND);
  const picked = wanted.slice(0, maxN);
  if (wanted.length > picked.length) out.truncated = wanted.length - picked.length;
  if (!picked.length) {
    out.gate = 'no_models';
    out.note = '待测清单为空';
    return out;
  }

  let accountList = [];
  try { accountList = deps.listAccounts() || []; } catch (e) { accountList = []; }

  for (let i = 0; i < picked.length; i++) {
    const model = String(picked[i]).trim();
    const judged = recheckDue(model, cfg, deps, now);
    if (!judged.due) {
      out.skipped++;
      out.results.push({ model, ok: null, skipped: judged.reason, ageDays: judged.ageDays });
      continue;
    }
    // 日上限闸门：所有启用账号都到顶就收轮（换号让位的机会已经没有了）
    if (capsExhausted(accountList, now, cfg.dailyPerAccountCap)) {
      // 本条与**其后所有**模型都记成 capped：界面要说清「有 N 个没测是因为触顶」，
      // 而不是把它们悄悄吞掉（吞掉看起来像「都测过了」）
      for (const m of picked.slice(i)) {
        out.capped++;
        out.results.push({ model: m, ok: null, skipped: 'daily_cap', cap: cfg.dailyPerAccountCap });
      }
      break;
    }
    if (i > 0 && out.attempted > 0) await sleep(Number(cfg.delayMs ?? PER_MODEL_DELAY_MS));
    out.attempted++;
    let r;
    try {
      r = await measureOnce({ model, deps });
    } catch (e) {
      // measureOnce 内部已兜住网络异常；走到这里说明是依赖本身抛错（如账号池空）
      out.errors++;
      out.results.push({ model, ok: false, error: e.message });
      capConsume('unknown', now);
      continue;
    }
    capConsume(r && r.accountId != null ? r.accountId : 'unknown', now);
    if (!r.ok) out.errors++;
    else out.measured++;
    let drift = null;
    if (r.ok && r.billed != null) {
      try {
        const after = deps.rateSnapshot(model, Date.now());
        drift = (after && after.drift) || null;
      } catch (e) { drift = null; }
    }
    out.results.push({
      model,
      mapped: r.mapped,
      ok: r.ok,
      state: r.costState || null,
      billed: r.billed == null ? null : r.billed,
      cost: r.cost == null ? null : r.cost,
      tokens: r.tokens == null ? null : r.tokens,
      unit: r.billed != null ? 'pts/1k_tok' : null,
      unitText: r.billed != null ? '积分/千tok' : null,
      account: r.account || null,
      error: r.error || '',
      elapsedMs: r.elapsedMs,
      drift,
    });
    if (opts.onResult) { try { opts.onResult(out.results[out.results.length - 1]); } catch (e) { /* 回调不拖挂本轮 */ } }
  }
  out.note = `本轮最多 ${maxN} 个模型、每账号每日上限 ${cfg.dailyPerAccountCap} 次；`
    + `自动重测写 pts/1k_tok 口径（双点解斜率的 pts/1k_out 仍需手跑 test/probe-dumate-rates.js）。`;
  return out;
}

// ---------------------------------------------------------------------------
// 排程
// ---------------------------------------------------------------------------
let timer = null;

/** 下一个「时刻点」（今天/明天的 hour:minute，本地时区，同 autotask.js） */
function atTimePoint(now) {
  const t = new Date(now);
  t.setHours(state.hour, state.minute, 0, 0);
  if (t.getTime() <= now) t.setDate(t.getDate() + 1);
  return t.getTime();
}

/** 无抖动的应跑时刻：判过期与界面展示都以它为准 */
function nextRunAt(now = Date.now()) {
  if (!state.enabled) return null;
  const interval = Math.max(1, state.intervalDays) * DAY_MS;
  const last = Number(state.lastRunTs) || 0;
  if (!last) {
    // 从未跑过：等下一个时点，**不立刻补跑**（见 schedule 里的注释）
    return atTimePoint(now);
  }
  return last + interval;
}

/**
 * 抖动**只延后、不提前**（0 ~ span，span = interval × 10%，上限 12h）。
 * 提前是错的：把下次时刻推到过去会被 clamp 成「1 分钟后就跑」，用户刚保存配置
 * 就凭空一次计费请求。打散固定节奏只需要让每次落在不同偏移上，往哪边偏都行。
 */
function jitterMs() {
  const base = Math.max(1, state.intervalDays) * DAY_MS * JITTER_RATIO;
  const span = Math.min(JITTER_CAP_MS, base);
  return Math.round(span * Math.random());
}

/**
 * 排下一次。`opts.catchup === false` 时**不补跑**——`configure()`（用户在界面上
 * 打开开关）走这条路：刚点下「开启」就立刻发一次计费请求，是用户没预期的花钱。
 * 只有重启后发现自己**已经错过**一个周期（lastRunTs + interval 已过、且今天没跑过）
 * 才补跑，那正是 keepalive/autotask 补跑要救的场景（机器睡眠 / 进程晚启动）。
 */
function schedule(opts = {}) {
  stop();
  if (!state.enabled) { state.next_run_at = null; return; }
  const now = Date.now();
  const interval = Math.max(1, state.intervalDays) * DAY_MS;
  const last = Number(state.lastRunTs) || 0;
  const due = last ? last + interval : null;   // null = 从未跑过，等下一个时点
  if (due != null && due <= now) {
    const today = beijingDay(now);
    const allowCatchup = opts.catchup !== false
      && Number(state.lastRunTs) > 0        // 从未跑过 → 不补，等下一个时点
      && state.lastRunDay !== today;        // 每天最多补一次（重启风暴不会连烧积分）
    if (allowCatchup) {
      state.catchup_reason = '上次实测已超过 interval，且今天还没跑过（进程晚启动或机器睡眠）→ 立即补跑一轮';
      state.next_run_at = null;
      // **先记账再跑**：补跑的那一轮可能因清单为空等原因立刻返回（没真测任何东西）。
      // 不先把 last_run_day 写死的话，schedule → runOnce → finally schedule 会
      // 在同一瞬间无限递归——排程 bug 烧的是积分，这条不留。
      state.lastRunDay = today;
      try { saveConfig(); } catch (e) { /* 落盘失败仍继续补跑，本轮结束会再写 */ }
      Promise.resolve()
        .then(() => runOnce('catchup'))
        .catch(() => null)
        .finally(() => { try { schedule(); } catch (e) { /* 重排失败等下次重启 */ } });
      return;
    }
    // 补跑被抑制（今天已跑过 / 刚保存配置 / 从未跑过）：等下一个时点，
    // **不立刻跑**——保存配置不等于「授权我现在就花一次积分」。
    state.next_run_at = Math.max(atTimePoint(now), now + MIN_DELAY_MS);
  } else {
    state.next_run_at = (due != null ? due : atTimePoint(now)) + jitterMs();
    if (state.next_run_at <= now) state.next_run_at = now + MIN_DELAY_MS;
  }
  const delay = Math.max(MIN_DELAY_MS, state.next_run_at - now);
  state.next_run_at = now + delay;
  timer = setTimeout(async () => {
    await runOnce('scheduled');
    schedule();
  }, delay);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) { clearTimeout(timer); timer = null; }
}

/**
 * 一轮排程入口。
 * `manual` 视为用户显式点击 → 即使 enabled=false 也照跑（这正是「显式」的语义，
 * 与 GET /billing-check 手点探针同级）；`scheduled`/`catchup` 受开关约束。
 */
async function runOnce(trigger = 'manual', opts = {}) {
  // 防重入（autotask 同款）：补跑那一轮还在串行测模型时，用户又点了 /run，
  // 两轮并发 = 同一个号在极短时间内挨两次计费探针，且日上限计数会互相漏看。
  // 返回体补齐计数字段：界面读的是 attempted/measured，缺键会显示成 undefined。
  if (state.running) {
    return { skipped: 'already_running', trigger, attempted: 0, measured: 0, capped: 0, errors: 0, results: [] };
  }
  state.running = true;
  try {
    return await runOnceInner(trigger, opts);
  } finally {
    state.running = false;
  }
}

async function runOnceInner(trigger, opts) {
  const now = Number(opts.now) || Date.now();
  const force = trigger === 'manual' || trigger === 'admin';
  const r = await runScheduled({ ...opts, force, now, config: { ...state, ...(opts.config || {}) } });
  if (r.gate === 'disabled') {
    r.trigger = trigger;
    r.at = now;
    return r;
  }
  const worked = (r.attempted || 0) > 0 || (r.skipped || 0) > 0 || (r.capped || 0) > 0;
  if (!worked) {
    // 空轮（清单为空）不动运行态：既不写 last_result（会盖掉上一次真结果），
    // 也不推 lastRunTs（会把下次时刻顺推一个周期，看着像监控在跑实际是空的）
    r.trigger = trigger;
    r.at = now;
    return r;
  }
  state.last_result = { trigger, at: now, ...r };
  state.lastRunTs = now;
  state.lastRunDay = beijingDay(now);
  state.catchup_reason = '';
  try { saveConfig(); } catch (e) { /* 落盘失败不影响本次结果 */ }
  try {
    require('./admin/auth').audit('system', 'dumate_rate_probe_run', '',
      `${trigger}: 测 ${r.measured}/${r.attempted}，跳过 ${r.skipped}，触顶 ${r.capped}`);
  } catch (e) { /* 审计不可用不阻塞 */ }
  return state.last_result;
}

/** 本轮**会**测哪几个（供界面显示「下次重测清单」；纯本地读，零外呼） */
function dueList(now = Date.now(), deps = defaultDeps()) {
  const cfg = state;
  const out = [];
  const picked = (cfg.models || []).slice(0, Math.max(1, cfg.maxModelsPerRound));
  for (const m of picked) {
    try {
      const j = recheckDue(m, cfg, deps, now);
      out.push({ model: m, due: j.due, reason: j.reason, ageDays: j.ageDays });
    } catch (e) { out.push({ model: m, due: null, reason: 'read_failed', error: e.message }); }
  }
  return out;
}

function capsSnapshot(now = Date.now()) {
  let list = [];
  try { list = require('./accounts').load().accounts.filter((a) => a.enabled !== false); } catch (e) { return []; }
  let displayName;
  try { displayName = require('./accounts').displayName; } catch (e) { displayName = null; }
  return list.map((a) => ({
    id: a.id,
    // 显示名单一来源（账号别名/脱敏名都在那里），别在这里再拼一份
    name: displayName ? displayName(a) : (a.nickname || a.name || `账号 ${a.id}`),
    used: capUsed(a.id, now),
    remaining: capRemaining(a.id, now, state.dailyPerAccountCap),
    day: beijingDay(now),
  }));
}

/** 排程与运行态（定时器/开关/上次结果）。不含配置项之外的派生数据。 */
function status(now = Date.now()) {
  return {
    enabled: state.enabled,
    running: state.running,
    interval_days: state.intervalDays,
    hour: state.hour,
    minute: state.minute,
    last_run_at: state.lastRunTs || null,
    last_run_day: state.lastRunDay || '',
    next_run_at: state.next_run_at,
    next_due_at: nextRunAt(now),
    catchup_reason: state.catchup_reason || '',
    last_result: state.last_result,
    schedule_active: !!timer,
  };
}

/** 告警阈值的**单一来源**是 alerts 配置（不在本模块重复一份数字）。 */
function driftAlertView() {
  try {
    const alerts = require('./admin/alerts');
    const saved = readJSON('alerts-config.json', {}) || {};
    const cfg = { ...alerts.defaults(), ...saved };
    return {
      enabled: Number(cfg.rateDriftEnabled) > 0,
      threshold_pct: cfg.rateDriftPct,
      lookback_days: cfg.rateDriftLookbackDays,
      source: 'alerts-config',
    };
  } catch (e) {
    return { enabled: null, threshold_pct: null, lookback_days: null, source: 'unavailable' };
  }
}

/**
 * 告警链路的三把开关（**全都要开，「提前告警」才成立**）。
 * 少任何一把，症状都是「看着配好了，其实一条通知都不会来」——这类静默失效
 * 是本仓反复踩的坑，所以在这里算好交出去，让界面能直接说「你还差第几步」。
 *   ① 本模块 enabled：会不会自动重测（不测就没有新数据，#32 靠手点也能发现）
 *   ② 告警排程 DUMATE_ALERTS_SCHEDULE_MINUTES>0：会不会**自动评估**规则
 *      （关着时 rate_drift 只在用户点开告警页手动评估时才命中）
 *   ③ notify.enabled：命中后会不会**推出去**（关着时只有界面横幅）
 */
function alertPipeline() {
  const steps = [];
  steps.push({ key: 'probe', label: '自动重测（会消耗积分）', on: !!state.enabled });
  let evalOn = false;
  let notifyOn = false;
  try {
    const minutes = Number(process.env.DUMATE_ALERTS_SCHEDULE_MINUTES) || 0;
    evalOn = minutes > 0;
    notifyOn = !!require('./notify').loadConfig().enabled;
  } catch (e) { /* 取不到就如实 false，不猜 */ }
  steps.push({ key: 'evaluate', label: '告警自动评估', on: evalOn, env: 'DUMATE_ALERTS_SCHEDULE_MINUTES' });
  steps.push({ key: 'notify', label: '告警推送（webhook）', on: notifyOn });
  const missing = steps.filter((s) => !s.on).map((s) => s.key);
  return {
    complete: missing.length === 0,
    missing,
    steps,
    // 即使 ① 关着，用户手点计费自检（或跑 probe-dumate-rates.js）也会写缓存，
    // rate_drift 照样能命中——所以 ②③ 才是「自动」的关键，界面别把 ① 说成前提。
    note: '②③ 开 + 缓存里有可比历史 = 会告警；① 只是让重测也自动化（要花钱）。',
  };
}

/** 界面用的完整快照（卡片 + 横幅都照这个形状取数） */
function snapshot(now = Date.now(), opts = {}) {
  const deps = opts.deps || defaultDeps();
  const st = status(now);
  return {
    ok: true,
    ...st,
    models: [...(state.models || [])],
    max_models_per_round: state.maxModelsPerRound,
    daily_per_account_cap: state.dailyPerAccountCap,
    per_model_delay_ms: PER_MODEL_DELAY_MS,
    config_file: CONFIG_FILE,
    caps_file: CAPS_FILE,
    caps: capsSnapshot(now),
    due: dueList(now, deps),
    drift_alert: driftAlertView(),
    alert_pipeline: alertPipeline(),
    note: '自动重测**默认关闭**：探针是计费请求（本仓无免费模型）。开关只在管理端显式打开，'
      + '没有环境变量/首启动自动开启的路径。告警阈值不在本模块存数字，读 alerts 配置。',
    rationale: [
      `频率：每 ${state.intervalDays} 天一轮（#32 的涨价是「一次调价 +16.6%」量级，7 天足够早发现）`,
      `单轮上界：最多 ${state.maxModelsPerRound} 个模型；每账号每日最多 ${state.dailyPerAccountCap} 次探针`,
      // 两个上界会**互相作用**，界面必须说清，否则用户加了模型却发现一直「触顶」：
      // 只有 1 个号时，一轮最多测 dailyPerAccountCap 个模型，其余记 capped 等下一轮
      `注意：模型数超过「账号数 × ${state.dailyPerAccountCap}」时，一轮测不完（多出的记 capped，等下一轮）——加模型请同时加号或调高日上限`,
      '只重测「新鲜度超期」的模型——已新鲜的再测一遍是纯烧积分',
      `串行 + 每模型间隔 ${PER_MODEL_DELAY_MS / 1000}s + 排程抖动（只延后 0~${JITTER_RATIO * 100}%，上限 ${JITTER_CAP_MS / 3600000}h），避免固定整点节奏；抖动不提前——提前会让「刚保存配置」立刻撞上计费探针`,
      '开启后首次不补跑：等下一个时点或手动 /run，避免「刚点开启就花一次钱」',
      '自动口径是 pts/1k_tok（余额前后差）；pts/1k_out（双点解斜率）仍要手跑 test/probe-dumate-rates.js',
    ],
  };
}

/**
 * 配置写入（管理端 PUT /config 用）。抛错由路由转 400。
 * `enabled` 是唯一能打开自动重测的入口，且一定落审计（在路由里做）。
 *
 * **先全量校验、再整体应用**（all-or-nothing）：逐字段边验边写的话，
 * 「开着监控 + 一个非法 intervalDays」会在校验抛错前就把 enabled 写进去——
 * 一次失败的保存反而悄悄打开了计费排程。这是本模块最不能犯的错。
 */
function configure(patch = {}) {
  const p = patch || {};
  const next = {};
  if (p.enabled !== undefined) {
    if (typeof p.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
    next.enabled = p.enabled;
  }
  if (p.intervalDays !== undefined) {
    const n = parseInt(p.intervalDays, 10);
    if (!Number.isInteger(n) || n < 1 || n > 90) throw new Error('intervalDays 需为 1-90 的整数（低于 1 天太密，高于 90 天失去早发现的意义）');
    next.intervalDays = n;
  }
  if (p.hour !== undefined) {
    const n = parseInt(p.hour, 10);
    if (!Number.isInteger(n) || n < 0 || n > 23) throw new Error('hour 需为 0-23');
    next.hour = n;
  }
  if (p.minute !== undefined) {
    const n = parseInt(p.minute, 10);
    if (!Number.isInteger(n) || n < 0 || n > 59) throw new Error('minute 需为 0-59');
    next.minute = n;
  }
  if (p.dailyPerAccountCap !== undefined) {
    const n = parseInt(p.dailyPerAccountCap, 10);
    if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error('dailyPerAccountCap 需为 1-20');
    next.dailyPerAccountCap = n;
  }
  if (p.maxModelsPerRound !== undefined) {
    const n = parseInt(p.maxModelsPerRound, 10);
    if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error('maxModelsPerRound 需为 1-20');
    next.maxModelsPerRound = n;
  }
  if (p.models !== undefined) {
    if (!Array.isArray(p.models)) throw new Error('models 需为数组');
    const list = p.models.map((m) => String(m || '').trim()).filter(Boolean);
    if (list.length > 20) throw new Error('models 最多 20 个（单轮还会再按 maxModelsPerRound 截断）');
    next.models = list;
  }
  // 校验全过才落地（见函数头的 all-or-nothing 说明）
  Object.assign(state, next);
  saveConfig();
  // 改完立刻按新配置重排；catchup:false ——保存配置不是「授权我现在就花钱」
  schedule({ catchup: false });
  return snapshot();
}

module.exports = {
  CONFIG_FILE, CAPS_FILE, BILLING_NOTE, PER_MODEL_DELAY_MS, DEFAULT_MODELS,
  measureOnce, runScheduled, runOnce, schedule, stop, status, snapshot, configure,
  loadConfig, saveConfig,
  recheckDue, nextRunAt, dueList, capsSnapshot, alertPipeline, capUsed, capRemaining, capConsume, capsExhausted,
  defaultDeps, state,
};
