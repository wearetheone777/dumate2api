// src/keepalive.js - 凭证保活与余额联动调度（施工包 B / GAP F2）
//
// 为什么要有这个模块：凭证刷新目前全是被动的——登录、管理端换票、401 才刷。
// 长期不活跃的账号 token 过期了没人知道，等真要用时才发现；签到跑完也不看
// 余额，冷却账号余额回正后永远不会被解冻；余额快照无人定期采集，F1 的
// 保底判据（余额低于阈值拦收费模型）没有数据源。
//
// 本模块每日低峰跑一轮闭环（对齐 workbuddy2api internal/scheduler 的
// RunCheckinNow 语义「签到成功 → 重新查余额 → 余额>0 的冷却账号自动解冻」）：
//
//   1. 保活刷新（刷新前探）：余量低于 warn_hours 窗口的 token 主动续期，
//      续不上的进「过期预警」（结果行 expire_warn），不惩罚账号——
//      惩罚（熔断/冷却）是 pool 与错误路径的事，保活只观测和报告。
//   2. 签到（仅 web 通道，幂等）：解冻闭环的「签到」环节，冷却账号也参与
//      ——签到就是为了解冻它们。TRAE 签到由任务轮询（task-scheduler）自带，
//      qoder 签到带领取副作用，保持手动，不在这里自动跑。
//   3. 查余额：并发上限 sem_cap（默认 3，对齐 codebuddy 的 sem cap=3），
//      worker 起跑错开，不做同一瞬间的并发请求。
//   4. 解冻闭环：余额 > balance_threshold（默认 0，即 GAP 的「余额>0」）
//      且在冷却中的账号调 pool.revive。余额查不到（null）的不动——
//      不猜 0 也不猜有，宁可漏解冻不可误解冻。
//
// 风控纪律沿 task-scheduler：每日时点 + 0..jitter_minutes 随机抖动（只后延
// 不提前，留在低峰窗口内）、账号间串行间隔、余额阶段 worker 错峰起跑。
// ctx 可取消对齐参照实现的 sleepCtx：stop() 立即唤醒所有等待中的 sleep，
// 本轮尽快收尾，不等限速睡满。
//
// 【A 包接口对接（已在工作区对 src/pool.js 校准；合入后以此为准）】
// pool 模块导出 { createPool, pool, ... }，B 用默认单例 pool。用到的冷路径 API
// （pool.js 内注释即「运维 / B 包调度」组）：
//   pool.snapshot() → [{ id, state, cooling, cooldown_kind, cooldown_until, ... }]
//                                     惩罚态行（id 为 String；cooling/cooldown_until
//                                     由 pool 现算）。旧的 entries()/list() 形态仍兼容探测。
//   pool.noteSuccess(id)             成功喂入（= GAP F2 的「pool 记健康」）。
//   pool.reenableIfCredits(id, credits) → { unfrozen }
//                                     余额恢复解冻（B 包签到闭环入口，A 专为 B 预留）：
//                                     余额>0 且未禁用时只解**硬冷却**——软冷却/模型级
//                                     台账/熔断是限流与通道健康的保护，余额恢复证明
//                                     不了它们已解除，故保留（A 注释明示）。
//   pool.revive(id)                  一键复活（无 reason 参）。仅作 reenableIfCredits
//                                     缺失时的兜底，正常闭环不走它。
//   pool.freeze(id, ms, reason)      冻结。B 不调用（保活非破坏性，只观测解冻）。
// uid 键位（与 pool 的喂入方对账）：
//   web 通道 = 裸 String(a.id)——A 的 web-pool 已用裸 id 喂 pool（noteSuccess(a.id) 等）；
//   qwenwork/traework/qoder = `${channel}:${id}`——三通道 id 是各自文件里的自增数字，
//   裸用会在同一份 pool-state.json 里撞号；若后续集成统一键位，改各 adapter 的 uid。
// A 未合入或接口不可探测时降级 no-op stub（mode:'stub'，见 snapshot().pool_mode）。
//
// 环境变量：
//   DUMATE_KEEPALIVE_HOUR / DUMATE_KEEPALIVE_MINUTE  每日低峰时点，默认 22:30
//   DUMATE_ADMIN_DATA                                数据目录（store 读取）
const { readJSON, writeJSON } = require('./admin/store');
const accounts = require('./accounts');
// 余额变动流水（施工包 C）：保活查到的每个余额都过一遍 observe——
// 变动留痕、首见建基线，面板余额时间线/曲线的数据源就在这里。
const balanceHist = require('./balance-hist');
const timeValue = require('./time-value');

const CONFIG_FILE = 'keepalive.json';
const DEFAULT_HOUR = parseInt(process.env.DUMATE_KEEPALIVE_HOUR || '22', 10);
const DEFAULT_MINUTE = parseInt(process.env.DUMATE_KEEPALIVE_MINUTE || '30', 10);
const DEFAULT_JITTER_MINUTES = 30;      // 每日在 [时点, 时点+jitter] 内随机取触发时刻
const DEFAULT_WARN_HOURS = 24;          // token 余量低于此窗口 → 本轮续期；续不上 → 预警
const DEFAULT_SEM_CAP = 3;              // 余额阶段并发上限（对齐 codebuddy sem cap=3）
const DEFAULT_PER_ACCOUNT_DELAY_MS = 2000;   // 同 task-scheduler：账号间不同一瞬间打上游
const DEFAULT_BALANCE_THRESHOLD = 0;    // 余额 > 阈值才解冻（GAP：余额>0）

const DEFAULTS = {
  enabled: false,   // 新排程不悄悄自启，管理端显式打开（同 autotask 的纪律）
  hour: DEFAULT_HOUR,
  minute: DEFAULT_MINUTE,
  jitter_minutes: DEFAULT_JITTER_MINUTES,
  warn_hours: DEFAULT_WARN_HOURS,
  sem_cap: DEFAULT_SEM_CAP,
  per_account_delay_ms: DEFAULT_PER_ACCOUNT_DELAY_MS,
  balance_threshold: DEFAULT_BALANCE_THRESHOLD,
  checkin: true,
};

function loadConfig() {
  const saved = readJSON(CONFIG_FILE, null) || {};
  const cfg = { ...DEFAULTS };
  if (Number.isInteger(saved.hour)) cfg.hour = saved.hour;
  if (Number.isInteger(saved.minute)) cfg.minute = saved.minute;
  if (Number.isInteger(saved.jitter_minutes)) cfg.jitter_minutes = saved.jitter_minutes;
  if (Number.isFinite(saved.warn_hours) && saved.warn_hours >= 0) cfg.warn_hours = saved.warn_hours;
  if (Number.isInteger(saved.sem_cap) && saved.sem_cap >= 1) cfg.sem_cap = saved.sem_cap;
  if (Number.isInteger(saved.per_account_delay_ms) && saved.per_account_delay_ms >= 0) {
    cfg.per_account_delay_ms = saved.per_account_delay_ms;
  }
  if (Number.isFinite(saved.balance_threshold) && saved.balance_threshold >= 0) {
    cfg.balance_threshold = saved.balance_threshold;
  }
  if (typeof saved.checkin === 'boolean') cfg.checkin = saved.checkin;
  cfg.enabled = !!saved.enabled;
  return cfg;
}

// 落盘字段的**唯一**形状（configure / writeConfigFile 共用，别各写一份）
function fileShape(cfg) {
  return {
    enabled: cfg.enabled,
    hour: cfg.hour,
    minute: cfg.minute,
    jitter_minutes: cfg.jitter_minutes,
    warn_hours: cfg.warn_hours,
    sem_cap: cfg.sem_cap,
    per_account_delay_ms: cfg.per_account_delay_ms,
    balance_threshold: cfg.balance_threshold,
    checkin: cfg.checkin,
    updated_at: Date.now(),
  };
}

function saveConfig(cfg = state) {
  writeJSON(CONFIG_FILE, fileShape(cfg));
}

const state = {
  ...loadConfig(),
  last_run_at: null,
  last_result: null,
  next_run_at: null,
  running: false,
};

let timer = null;

// ── 可取消等待（对齐参照实现 sleepCtx：取消立即返回 false，等满返回 true）──

function makeToken() {
  const listeners = [];
  return {
    aborted: false,
    on(fn) { listeners.push(fn); },
    off(fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    abort() {
      if (this.aborted) return;
      this.aborted = true;
      const all = listeners.splice(0, listeners.length);
      for (const fn of all) { try { fn(); } catch (e) { /* 唤醒失败不影响其余 */ } }
    },
  };
}

const activeRuns = new Set();

function sleepCtx(ms, token) {
  if (token.aborted) return Promise.resolve(false);
  if (!(ms > 0)) return Promise.resolve(true);
  return new Promise((resolve) => {
    // **不能 unref**：等待期间调用方在 await 它，unref 的定时器不阻止进程
    // 退出——事件循环一空（CLI、node --test 子进程）进程直接退，promise
    // 永不 settle（Node 22 实测）。中断路径由 token 的 abort 负责，不靠
    // 定时器 unref 收尾。
    const t = setTimeout(() => done(true), ms);
    const onAbort = () => done(false);
    token.on(onAbort);
    function finished() { token.off(onAbort); clearTimeout(t); }
    function done(v) { if (!finished.done) { finished.done = true; finished(); resolve(v); } }
  });
}

// 下一次触发时刻 = 每日时点 + [0, jitter] 随机后延。
// 抖动只往后加不往前减：低峰窗口是从时点开始的一段，提前会爬回高峰。
// rng 注入是为了测试可复现。
function computeNextRunAt(now, cfg, rng = Math.random) {
  const base = new Date(now);
  base.setHours(cfg.hour, cfg.minute, 0, 0);
  let at = base.getTime();
  if (at <= now) at += 24 * 60 * 60 * 1000;
  const jitterMs = Math.max(0, cfg.jitter_minutes || 0) * 60 * 1000;
  if (jitterMs > 0) at += Math.floor(rng() * jitterMs);
  return at;
}

function armAt(atMs) {
  state.next_run_at = atMs;
  timer = setTimeout(async () => {
    try { await runOnce('scheduled'); } catch (e) { /* 一轮失败不终止排程 */ }
    schedule();
  }, Math.max(250, atMs - Date.now()));
  if (timer.unref) timer.unref();
}

function schedule() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!state.enabled) { state.next_run_at = null; return; }
  armAt(computeNextRunAt(Date.now(), state));
  // 重启补跑（2026-11-06）：进程没在跑时今天的时点照样会过去——重启后若
  // 今天时点已过且 last_run_at 不是今天，立即后台补一轮。幂等由签到接口
  // already / grants 去重 / running 互斥三层兜底，跑过了就是空转一轮。
  if (shouldCatchup(Date.now(), state, state.last_run_at)) {
    runOnce('catchup').catch(() => { /* 补跑失败明天照常 */ });
  }
}

// 补跑判据（纯函数，schedule() 接线、测试直测）：今天时点已过 && 今天没跑过。
// 「恰好等于时点」要补——computeNextRunAt 的 at <= now 分支会把排程翻到明天。
function shouldCatchup(now, cfg, lastRunAt) {
  if (!cfg || !cfg.enabled) return false;
  const point = new Date(now);
  point.setHours(cfg.hour, cfg.minute, 0, 0);
  if (point.getTime() > now) return false;
  if (lastRunAt) {
    // 坏 last_run_at（状态文件被改坏/外部写入）：`new Date(坏值).getFullYear()`
    // 全是 NaN，日期比较恒 false → 修前会**多补跑一轮**，而且每次重启都再补一次。
    // P65 口径：无法证伪「今天跑过」就按**未知**处置，不补跑——`last_run_at`
    // 只由 `Date.now()` 写入，非有限值意味着文件坏了，不是「没跑过」；
    // 「没跑过」是 null/0，走的是 `if (lastRunAt)` 为假的那条既有分支。
    // 漏一次补跑只等下一个时点，多一轮补跑会真打上游（三通道同判据）。
    const lastMs = timeValue.finiteMs(lastRunAt);
    if (lastMs === null) return false;
    const last = new Date(lastMs);
    if (last.getFullYear() === point.getFullYear()
      && last.getMonth() === point.getMonth()
      && last.getDate() === point.getDate()) return false;
  }
  return true;
}

// 取消排程 + 立即中断进行中的一轮（sleepCtx 全部提前返回，阶段边界快速收尾）
function stop() {
  if (timer) { clearTimeout(timer); timer = null; }
  state.next_run_at = null;
  for (const t of activeRuns) { try { t.abort(); } catch (e) { /* 忽略 */ } }
}

// ── pool 接口对接层（真名/假设名双探测，见文件头【A 包接口对接】）──

function normalizePool(p) {
  const api = p && typeof p === 'object' ? p : null;
  const has = (f) => !!api && typeof api[f] === 'function';
  // 惩罚态列表：A 真名 snapshot()（status 行）；假设形态 entries()/list() 兼容
  const entriesLike = has('snapshot') ? () => api.snapshot()
    : has('entries') ? () => api.entries()
      : has('list') ? () => api.list() : null;
  // 记健康：A 真名 noteSuccess(id)；假设名 noteHealthy 兼容
  const noteHealthyLike = has('noteSuccess') ? (id) => api.noteSuccess(id)
    : has('noteHealthy') ? (id) => api.noteHealthy(id) : null;
  // 余额恢复解冻：A 真名 reenableIfCredits(id, credits) → { unfrozen }
  const reenable = has('reenableIfCredits') ? (id, credits) => api.reenableIfCredits(id, credits) : null;
  const reviveLike = has('revive') ? (id, reason) => api.revive(id, reason) : null;
  // 三个关键口一个都没有 → 接口不可探测，按 stub 降级
  if (!api || (!entriesLike && !reviveLike && !reenable)) {
    return {
      mode: 'stub',
      revive() {}, freeze() {}, noteHealthy() {}, reenableIfCredits: null,
      entries() { return []; },
    };
  }
  return {
    mode: 'pool',
    entries: entriesLike || (() => []),
    noteHealthy: noteHealthyLike || (() => {}),
    reenableIfCredits: reenable,
    revive: reviveLike || (() => {}),
    freeze: has('freeze') ? (id, ms, reason) => api.freeze(id, ms, reason) : () => {},
  };
}

let poolResolution = null;
function resolvePool() {
  if (poolResolution) return poolResolution;
  let api = null;
  try {
    const m = require('./pool');   // A 包文件存在才加载；并行开发期通常不存在
    // 工厂型模块（{ createPool, pool }）用默认单例；裸对象模块直接用
    const cand = m && typeof m === 'object' ? (m.pool || (typeof m.createPool === 'function' ? null : m)) : null;
    if (cand && typeof cand === 'object'
      && (typeof cand.revive === 'function' || typeof cand.snapshot === 'function' || typeof cand.reenableIfCredits === 'function')) {
      api = cand;
    }
  } catch (e) { /* A 包未合入 */ }
  poolResolution = api ? { mode: 'pool', api } : { mode: 'stub', api: null };
  return poolResolution;
}

// ── 通道 adapter：把四类账号存取收敛成统一的最小接口 ──
// 全部走惰性 require：管理端/网关哪个进程引用本模块都不会在加载期拖起
// 不需要的通道包；单通道故障也不影响其余通道的保活。

function builtinAdapters() {
  return [
    {
      // web（百度搭子网页凭证）：token 约 1 小时有效期、按 cookie 随取随换，
      // 保活价值在「每天真打一次 token 接口验证 cookie 还活着」+ 余额快照。
      channel: 'web',
      list() { return accounts.load().accounts.filter((a) => a.enabled); },
      // 裸 String(id)：对齐 A 包 web-pool 喂入 pool 的键位（noteSuccess(a.id) 等）
      uid(a) { return String(a.id); },
      name(a) { return accounts.displayName(a); },
      async refresh(a) {
        const webPool = require('./web-pool');
        const t = await webPool.getToken(a, true);   // 主动预热，不等到转发时才刷
        const st = webPool.stateOf(a.id);
        return { ok: !!t.ok, error: t.error || '', expired: !!t.expired, expire_at: t.ok ? (st.token_expire_at || null) : null };
      },
      async balance(a) {
        const web = require('./dumate-web');
        // 出站代理（E 包收口补点）：余额查询与对话同出口，配置非法按查询失败处理
        let agent = null;
        try { agent = web.agentFor(a); } catch (e) {
          return { ok: false, error: e.message, remain: null };
        }
        const r = await web.api.quotaOverview(a.cookie, { agent });
        return { ok: !!r.ok, remain: r.ok && Number.isFinite(r.left) ? r.left : null, error: r.error || '' };
      },
      async checkin(a) {
        let doCheckin;
        try { ({ doCheckin } = require('./admin/routes/accounts')); } catch (e) {
          return { ok: false, error: `签到模块不可用: ${e.message}` };
        }
        const r = await doCheckin(a);
        return { ok: !!r.ok, already: !!(r && (r.already || r.result === 'already')), error: (r && r.error) || '' };
      },
    },
    {
      // qwenwork：refreshToken 轮换制，exchange 成功后由调用方落盘（patch）。
      channel: 'qwenwork',
      list() { return require('./qwenwork/auth').findUsable(); },
      uid(a) { return `qwenwork:${a.id}`; },
      name(a) { return a.nickname || a.uid || `账号 ${a.id}`; },
      async refresh(a) {
        const authStore = require('./qwenwork/auth');
        const cur = authStore.get(a.id) || a;
        if (!authStore.needsRefresh(cur, state.warn_hours * 3600 * 1000)) {
          return { ok: true, skipped: true, expire_at: cur.expiresAt || null };
        }
        const r = await authStore.exchange(cur);
        if (r.ok && r.patch) { try { authStore.patch(a.id, r.patch); } catch (e) { /* 落盘失败下轮重试 */ } }
        const merged = { ...cur, ...(r.patch || {}) };
        return { ok: !!r.ok, error: r.error || '', expired: !!r.expired, expire_at: merged.expiresAt || null };
      },
      async balance(a) {
        const { fetchWallets } = require('./qwenwork/credits');
        const r = await fetchWallets({ account: a, force: true });
        // 合计以 total 为准：它是三池之和（上游坏读时已用 account-context 的
        // 权威值校正过）。**不要自己把三池加起来**——坏读时池子是 null，
        // 当成 0 相加会得出「余额 0」，保活会把它当「额度耗尽」报出去。
        const t = r.ok && typeof r.total === 'number' && Number.isFinite(r.total) ? r.total : null;
        return { ok: !!r.ok && t != null, remain: t, error: r.error || '' };
      },
    },
    {
      // traework：同为 refreshToken 轮换制。
      channel: 'traework',
      list() { return require('./traework/auth').findUsable(); },
      uid(a) { return `traework:${a.id}`; },
      name(a) { return a.nickname || a.uid || `账号 ${a.id}`; },
      async refresh(a) {
        const authStore = require('./traework/auth');
        const cur = authStore.get(a.id) || a;
        if (!authStore.needsRefresh(cur, state.warn_hours * 3600 * 1000)) {
          return { ok: true, skipped: true, expire_at: cur.expiresAt || null };
        }
        const r = await authStore.exchange(cur);
        if (r.ok && r.patch) { try { authStore.patch(a.id, r.patch); } catch (e) { /* 同上 */ } }
        const merged = { ...cur, ...(r.patch || {}) };
        return { ok: !!r.ok, error: r.error || '', expired: !!r.expired, expire_at: merged.expiresAt || null };
      },
      async balance(a) {
        const { usage } = require('./traework/checkin');
        const r = await usage(a);
        return { ok: !!r.ok, remain: r.ok && typeof r.remain === 'number' ? r.remain : null, error: r.error || '' };
      },
    },
    {
      // qoder：ensureAccount 内部完成 needsRefresh → exchange → patch 落盘，
      // 换票失败抛 401（凭证失效该重登，不是网络问题）。
      channel: 'qoder',
      list() { return require('./qoder/auth').findUsable(); },
      uid(a) { return `qoder:${a.id}`; },
      name(a) { return a.nickname || a.uid || `账号 ${a.id}`; },
      async refresh(a) {
        const authStore = require('./qoder/auth');
        const session = require('./qoder/session');
        try {
          const cur = authStore.get(a.id) || a;
          if (!authStore.needsRefresh(cur, state.warn_hours * 3600 * 1000)) {
            return { ok: true, skipped: true, expire_at: cur.expiresAt || null };
          }
          const updated = await session.ensureAccount(authStore, cur);
          return { ok: true, expire_at: (updated && updated.expiresAt) || null };
        } catch (e) {
          return { ok: false, error: e.message, expired: e.statusCode === 401 };
        }
      },
      async balance(a) {
        const authStore = require('./qoder/auth');
        const session = require('./qoder/session');
        const cur = authStore.get(a.id) || a;
        // 出站代理（E 包收口补点）：余额查询与对话同出口，配置非法按查询失败处理
        let agent = null;
        try { agent = require('./proxy-agent').getAgentFor(cur); } catch (e) {
          return { ok: false, error: e.message, remain: null };
        }
        const r = await session.fetchQuota(cur.accessToken, cur.region, { agent });
        if (!r.ok) return { ok: false, error: r.error || '', remain: null };
        // 管理端口径：userQuota 与 addOnQuota 分开报不相加。解冻判据看主套餐，
        // 主套餐取不到再看加量包；都取不到就是 null（不猜 0）。
        const remain = r.userQuota && Number.isFinite(r.userQuota.remaining) ? r.userQuota.remaining
          : (r.addOnQuota && Number.isFinite(r.addOnQuota.remaining) ? r.addOnQuota.remaining : null);
        return { ok: true, remain, error: '' };
      },
    },
    {
      // WorkBuddy（2026-11-08 补齐：CHANNEL-WORKBUDDY.md 早就写了这个 adapter，
      // 代码里一直没有——文档与实现漂移，补的就是这一处）。
      //
      // **故意不实现 checkin**：签到已有专职排程（`src/workbuddy/autocheckin.js`
      // 每日 00:00 + 抖动，带「先查状态、未知不签」的判据）。两边都签虽然幂等，
      // 但会把上游请求翻倍，且 keepalive 的时点（22:30）签当天太早——
      // 那天之后的活跃就不计入连登。签到归 autocheckin，保活只管续期与余额。
      channel: 'workbuddy',
      list() { return require('./workbuddy/auth').findUsable(); },
      uid(a) { return `workbuddy:${a.id}`; },
      name(a) { return a.nickname || a.uid || `账号 ${a.id}`; },
      async refresh(a) {
        const authStore = require('./workbuddy/auth');
        const cur = authStore.get(a.id) || a;
        // P1-3（misakano #296）：上游会**提前**清 refresh session（生态实测
        // ~12 天死亡，expiresAt 还远）。等 warn 窗口才刷，等于在 AT 还有几天
        // 寿命时才第一次换票——失败即退场，观测与抢救都晚了。改**每轮必刷**
        // （720h 窗口恒真，等价于无条件；warn_hours 是各通道共享配置，对
        // workbuddy 的换票语义不适用），代价只是 refresh 轮换变频。
        // 最小间隔 1h：防手动连点 runOnce 把换票端点打成机器特征。
        if (cur.refreshRetiredAt) {
          // 已判退场：换票端点对它只会回同一份拒绝，不再白撞。
          // access 未过期时账号仍可用（判废是双条件，见 channel-pool.credentialDead）
          return { ok: true, skipped: true, retired: true, expire_at: cur.expiresAt || null };
        }
        if (cur.lastRefreshAt && Date.now() - cur.lastRefreshAt < 3600000) {
          return { ok: true, skipped: true, expire_at: cur.expiresAt || null };
        }
        // auth.exchange 内部已有 refreshGuard（跨进程轮换竞态）+ 单飞，
        // 这里不重复实现；成功后必须落盘（新 refreshToken 只此一份）
        const r = await authStore.exchange(cur);
        if (r.ok && r.patch) {
          try { authStore.patch(a.id, { ...r.patch, lastRefreshAt: Date.now() }); } catch (e) { /* 落盘失败下轮重试 */ }
        }
        const merged = { ...cur, ...(r.patch || {}) };
        const out = { ok: !!r.ok, error: r.error || '', expired: !!r.expired, expire_at: merged.expiresAt || null };
        // **AT 倒计时**（P1-3）：行里直接带剩余天数（1 位小数），预警与界面
        // 不必再从 expire_at 换算。取不到（expiresAt 缺失）如实 null。
        const exp = Number(merged.expiresAt);
        out.at_days_left = Number.isFinite(exp) && exp > 0 ? Math.round(((exp - Date.now()) / 86400000) * 10) / 10 : null;
        if (!r.ok) {
          // **keepalive 路径的判废**（P1-3）：换票被上游**明确拒绝**才标退场
          // ——send 层的判废只在对话请求路径上跑，账号不接流量就永远标不上。
          // 判据与 send 层同源（isRefreshRejected），认不出措辞不标。
          if (authStore.isRefreshRejected(r.error || '')) {
            try {
              authStore.patch(a.id, {
                refreshRetiredAt: Date.now(),
                lastError: `凭证失效（需重新登录）: ${String(r.error || '').slice(0, 260)}`,
              });
            } catch (e) { /* 标记失败不影响本轮结果 */ }
            out.retired = true;
            // **早死观测**（misakano #296）：AT 还远没到期（> 7 天）却换不动票
            // = 上游提前清了 refresh session。error 文案如实带出，预警能看见
            // 「早死」而不是只看到一句通用失败。
            if (Number.isFinite(exp) && exp > Date.now() + 7 * 86400000) {
              out.refresh_died_early = true;
              out.error = `refresh 早死：AT 还有 ${Math.round((exp - Date.now()) / 86400000)} 天寿命却换不动票（上游提前清 session？）：${r.error}`;
            }
          }
        }
        return out;
      },
      async balance(a) {
        const billing = require('./workbuddy/billing');
        const region = require('./workbuddy/constants').normalizeRegion(a.region);
        const q = await billing.fetchCredits(region, a);
        // **国际版如实 null**：那边没有 credits 接口（订阅按请求数计），
        // 报 0 会让解冻闭环把「查不到」当成「用完了」
        if (!q.ok) return { ok: false, error: q.error || (q.unsupported ? '该区域没有额度接口' : ''), remain: null };
        const remain = q.totalPrecise != null ? q.totalPrecise : q.total;
        // 精确剩余与最近到期一并带出：snapshot() 要用它们写两份快照。
        // 取不到如实 null（不是 0）——0 会被读成「用完了」。
        let expireNearest = null;
        for (const p of (q.packages || [])) {
          // 月度刷新池（renewable）的「到期」是刷新点不是作废点；已用完的包
          // 到期也不构成损失——两者都算进 FEFO 只会把流量钉在省不下任何
          // 东西的账号上（与 /credits 的 FEFO 快照同一判据）
          if (p && (p.renewable || !(p.remain > 0))) continue;
          const at = Number(p && p.expireAt);
          if (Number.isFinite(at) && at > 0 && (expireNearest == null || at < expireNearest)) expireNearest = at;
        }
        return {
          ok: Number.isFinite(remain),
          remain: Number.isFinite(remain) ? remain : null,
          precise: q.totalPrecise != null && Number.isFinite(q.totalPrecise) ? q.totalPrecise : null,
          expireNearest,
          error: '',
        };
      },
      /**
       * 把本轮余额结果落进两份快照：FEFO 临期（`expiring.js`）与额度护栏
       * （`workbuddy/credits-snapshot.js`）。
       *
       * **为什么必须在这里写**（2026-11-08 补的真实缺口）：这两份快照原本
       * 只有管理端 `/credits` 会写——运维不点开 WorkBuddy 的账号页/积分页，
       * 快照就停在上次打开的时刻，6 小时后 FEFO 静默退回普通轮询、护栏自动
       * 失效（都是「安全方向」但等于白做）。而 keepalive 每天本来就打一次
       * `fetchCredits`（每号一次上游），**到期时间与精确剩余已经到手，却只留
       * 了余额**——白扔掉的那部分正是快照要的。这里不再多发一次上游请求。
       *
       * 口径与 `/credits` 严格一致（同一个 expiring.update / credits-snapshot.update）：
       *   - 查询失败的账号走 keepIds / 不写入 → 旧条目保留，不当成「无临期/剩 0」
       *   - 有账号失败时 expiring 的 at 不推进（「部分数据是旧的」不能让快照
       *     看起来同样新鲜）——代价是长期有号失败时 FEFO 会按 TTL 退回普通轮询
       *   - 到期时刻只用**未过期且在窗口内**的（已过期的包上游已废止）
       */
      persistSnapshots(rows) {
        const now = Date.now();
        const expiringSnap = require('./expiring');
        const creditsSnap = require('./workbuddy/credits-snapshot');
        const winMs = expiringSnap.windowDays('workbuddy') * 86400000;
        const okRows = rows.filter((r) => r && r.ok);
        const failIds = rows.filter((r) => r && !r.ok).map((r) => r.accountId).filter((x) => x != null);
        const entries = [];
        for (const r of okRows) {
          if (r.accountId == null) continue;
          const at = Number(r.expireNearest);
          if (Number.isFinite(at) && at > now && at <= now + winMs) {
            entries.push({ accountId: r.accountId, nearest: at });
          }
        }
        const fefoWrote = expiringSnap.update('workbuddy', entries, { keepIds: failIds });
        // 护栏快照：本轮是整通道全量扫（keepalive 的 list() 就是全量），
        // 所以 scope='all'——失败的号由 update 内部按「不写、保留旧条目」处理
        const guardWrote = creditsSnap.update(
          okRows.map((r) => ({ id: r.accountId, remain: r.remain, precise: r.precise })),
          { scope: 'all', now },
        );
        // 余额写进池（2026-11-08 融合批）：这是 `pool.creditFloor` 保底线的
        // **唯一数据源**。补它之前 `channel-pool` 从没暴露 `setCredits`，
        // 所以直连通道的余额从未进池，`floor_blocked` 恒为 false、
        // 保底线对 WorkBuddy 完全无效（机制有、接线没接的又一例）。
        // 精确值优先（整数 remain 是 floor，会把「还差一点」判成「已到线」）。
        let creditsWrote = 0;
        try {
          const channelPool = require('./channel-pool');
          for (const r of okRows) {
            if (r.accountId == null) continue;
            const val = r.precise != null ? r.precise : r.remain;
            if (channelPool.noteCredits('workbuddy', r.accountId, val, r.remain)) creditsWrote++;
          }
        } catch (e) { /* 池写入失败不影响快照 */ }
        return { fefoWrote, guardWrote, creditsWrote, entries: entries.length, failed: failIds.length };
      },
    },
  ];
}

// 测试/集成注入：设置后 scheduled 触发也走这套 adapter / pool（runOnce 手动
// 调用仍可用 opts.adapters / opts.pool 临时覆盖）。setAdapters(null) / setPool(undefined)
// 还原自动探测。
let injectedAdapters = null;
function setAdapters(list) { injectedAdapters = list; }
let injectedPool;   // undefined = 自动探测；null = 强制 stub
function setPool(p) { injectedPool = p; }

// 过期预警：续期没成功（失败或被跳过）且到期时刻已知、余量落在预警窗口内。
// 续期成功的不预警——能续上就说明活着，预警只留给「要过期又续不上」的号。
function expireWarn(r, warnHours) {
  const at = r && Number(r.expire_at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const leftMs = at - Date.now();
  if (leftMs > warnHours * 3600 * 1000) return null;
  return { expire_at: at, left_hours: Math.max(0, Math.round((leftMs / 3600000) * 10) / 10) };
}

// ── 健康预警判据（2026-11-06 清单项「登录态健康预警 UI」的数据面）──
//
// 纯函数，输入两个**内存快照**（管理端 /keepalive/health 端点喂入）：
//   ka          keepalive.snapshot() 的裁剪版（enabled / last_result.results）
//   webAccounts web-pool.snapshot() 的账号行（搭子网页凭证）
// 分级：crit（红）= 登录态已死或账号不可用；warn（黄）= 要留意；绿 = alerts 为空。
// 判读纪律：字段查不到就跳过该条，不编成因（与 grants 推算同一口径）。
// 注意 results 行的 expire_warn 只覆盖「到期时刻已知」的号——cookie 死
// （401）的行 expire_at 未知、expire_warn 恒 null，crit 从 error 串判。
function healthAlerts({ ka, webAccounts } = {}) {
  const alerts = [];
  const errKind = (s) => (/401|expired|login|cookie/i.test(String(s || '')) ? 'auth' : 'network');

  // ── 搭子网页账号（web-pool 状态机视图）──
  for (const a of Array.isArray(webAccounts) ? webAccounts : []) {
    if (!a || !a.enabled) continue;                 // 未启用的账号不进健康面
    if (a.disabled) {
      alerts.push({
        level: 'crit', channel: 'dumate', account: a.name, reason: 'disabled',
        message: a.disabled_reason || '账号已被禁用（连续 401 达阈）',
      });
      continue;
    }
    const err = String(a.last_error || '');
    if (errKind(err) === 'auth') {
      alerts.push({
        level: 'crit', channel: 'dumate', account: a.name, reason: 'cookie_dead',
        message: `登录态失效（${err.slice(0, 80)}）——需重新登录`,
      });
      continue;                                     // 登录态都死了，冷却没有意义
    }
    // token 票（约 1h 有效）余量 < 10 分钟：下次请求会自动续期，纯提示
    if (Number.isFinite(a.token_expires_in_s) && a.token_expires_in_s > 0 && a.token_expires_in_s < 600) {
      alerts.push({
        level: 'warn', channel: 'dumate', account: a.name, reason: 'token_low',
        message: `token 余量仅 ${Math.max(1, Math.round(a.token_expires_in_s / 60))} 分钟（下次请求自动续期）`,
      });
    }
    if (a.cooling) {
      alerts.push({
        level: 'warn', channel: 'dumate', account: a.name, reason: 'cooling',
        message: `冷却中${Number.isFinite(a.cool_remaining_s) && a.cool_remaining_s > 0
          ? `（${Math.round(a.cool_remaining_s / 60)} 分钟后可重试）` : ''}` +
          (a.cooldown_reason ? `：${a.cooldown_reason}` : ''),
      });
    }
  }

  // ── 保活轮结果（含直连通道账号——它们的健康信息只在这里有）──
  const last = ka && ka.last_result;
  if (last && Array.isArray(last.results)) {
    for (const r of last.results) {
      if (!r || r.ok || r.skipped) continue;
      const kind = errKind(r.error);
      alerts.push({
        level: kind === 'auth' ? 'crit' : 'warn',
        channel: r.channel || '', account: r.name || r.uid || '',
        reason: kind === 'auth' ? 'refresh_auth_fail' : 'refresh_fail',
        message: (kind === 'auth' ? '保活续期失败（登录态疑失效）：' : '保活续期失败：') +
          String(r.error || '未知原因').slice(0, 80),
      });
    }
    if (last.aborted) {
      alerts.push({
        level: 'warn', channel: 'keepalive', account: '', reason: 'keepalive_aborted',
        message: '最近一轮保活被中断（结果不完整）',
      });
    }
  }

  // ── 排程面（提示性）──
  if (ka && !ka.enabled) {
    alerts.push({
      level: 'warn', channel: 'keepalive', account: '', reason: 'keepalive_off',
      message: '每日保活排程未启用——过期只在请求时被动发现',
    });
  }

  // 红的排前面：界面横幅只看计数，明细列表红在上更符合阅读顺序
  return alerts.sort((x, y) => (x.level === 'crit' ? 0 : 1) - (y.level === 'crit' ? 0 : 1));
}

// 解冻闭环（纯函数）：冷却中的账号 ∩ 余额查到的账号 ∩ 余额 > 阈值 → 解冻。
// 优先走 A 包真名 reenableIfCredits（只解硬冷却，软冷却/熔断由它的语义保留）；
// 该接口缺失的假设形态走 revive 全清兜底。余额查不到的账号不动：
// 解冻的依据是观测到的余额，不是「应该有余额」。
function reconcile(poolApi, balanceRows, cfg, now = Date.now()) {
  const okByUid = new Map();
  for (const b of balanceRows) {
    if (b && b.ok && typeof b.remain === 'number' && Number.isFinite(b.remain)) okByUid.set(b.uid, b.remain);
  }
  let cooling;
  try {
    cooling = (poolApi.entries() || []).filter((e) => {
      if (!e) return false;
      // A 包 status 行：cooling 布尔 + cooldown_until/until 现算字段；
      // 假设接口行：cooldown:{ until }
      if (typeof e.cooling === 'boolean') {
        return e.cooling && Number(e.cooldown_until || e.until || 0) > now;
      }
      return !!(e.cooldown && Number(e.cooldown.until) > now);
    });
  } catch (e) { cooling = []; }
  const unfrozen = [];
  const failed = [];
  const skipped = [];
  for (const e of cooling) {
    const uid = e.id !== undefined ? String(e.id) : e.uid;
    const remain = okByUid.get(uid);
    if (remain === undefined) continue;            // 查不到余额的不动——不猜
    if (!(remain > cfg.balance_threshold)) { skipped.push({ uid, remain }); continue; }
    try {
      if (poolApi.reenableIfCredits) {
        const r = poolApi.reenableIfCredits(uid, remain);
        if (r && r.unfrozen) unfrozen.push({ uid, remain });
        else skipped.push({ uid, remain });        // 无硬冷却可解（软冷却/熔断保留是 A 的语义）
      } else {
        poolApi.revive(uid, `keepalive: 余额 ${remain} > ${cfg.balance_threshold}，自动解冻`);
        unfrozen.push({ uid, remain });
      }
    } catch (err) { failed.push({ uid, error: err.message }); }
  }
  return { cooling_count: cooling.length, with_balance: okByUid.size, unfrozen, revive_failed: failed, below_threshold: skipped };
}

// 余额阶段：worker 池（并发上限 cap）。不用「每账号一个 Promise」的写法——
// 那样账号一多同一瞬间就是几十个请求，正是要避免的机器特征。
// worker 起跑按 per_account_delay_ms 的一半错开：cap 个并发不等于同一瞬间
// cap 个请求；worker 内部每处理完一个账号也隔一个账号间隔。
async function balancePhase(units, cfg, token) {
  const rows = new Array(units.length).fill(null);
  if (!units.length) return [];
  const cap = Math.max(1, Math.min(cfg.sem_cap || 1, units.length));
  const staggerBase = Math.max(1, Math.floor(cfg.per_account_delay_ms / 2));
  let idx = 0;
  const worker = async (w) => {
    if (w > 0) await sleepCtx(w * staggerBase + Math.floor(Math.random() * staggerBase), token);
    while (!token.aborted) {
      const i = idx++;
      if (i >= units.length) return;
      const u = units[i];
      let b;
      try { b = await u.ad.balance(u.a); } catch (e) { b = { ok: false, error: e.message }; }
      const remain = b && typeof b.remain === 'number' && Number.isFinite(b.remain) ? b.remain : null;
      // 余额流水观测（C 包挂钩）：查到了就记，变动与否由 balance-hist 的
      // 基线比对决定；uid 已是统一键位（web 裸 id，其余 channel:id）
      if (b && b.ok && remain != null) {
        try { balanceHist.observe({ account: u.uid, channel: u.ad.channel, balance: remain, source: 'keepalive' }); } catch (e) { /* 记账失败不影响保活 */ }
      }
      rows[i] = {
        channel: u.ad.channel, uid: u.uid, name: u.name,
        // accountId：通道内的裸账号 id。回落快照（adapter.snapshot）需要它，
        // 而从 uid（'workbuddy:1'）反解是隐式约定——uid 前缀由各通道自定义，
        // 反解必然漂。null 表示该 adapter 没提供（多数通道用不到）。
        accountId: u.a && u.a.id != null ? u.a.id : null,
        ok: !!(b && b.ok),
        remain,
        // adapter 可以一并带回「精确剩余 / 最近到期」（WorkBuddy 的 fetchCredits
        // 本来就给了），供 channel.snapshot 写 FEFO / 护栏快照用；没有就 null
        precise: b && Number.isFinite(b.precise) ? b.precise : null,
        expireNearest: b && Number.isFinite(b.expireNearest) ? b.expireNearest : null,
        error: (b && b.error) || '',
      };
      if (!(await sleepCtx(cfg.per_account_delay_ms, token))) return;
    }
  };
  await Promise.all(Array.from({ length: cap }, (_, w) => worker(w).catch(() => {})));
  return rows.filter(Boolean);
}

// 跑一轮完整闭环：保活刷新 → 签到（可选）→ 查余额 → 解冻。
// opts（全部可选，测试/手动用）：adapters、pool、per_account_delay_ms、
// sem_cap、checkin。scheduled 触发不带 opts，走注入或内置 adapter。
async function runOnce(trigger = 'manual', opts = {}) {
  if (state.running) return { skipped: 'already_running' };
  const token = makeToken();
  activeRuns.add(token);
  state.running = true;
  const startedAt = Date.now();
  try {
    const cfg = {
      warn_hours: state.warn_hours,
      per_account_delay_ms: opts.per_account_delay_ms !== undefined ? opts.per_account_delay_ms : state.per_account_delay_ms,
      sem_cap: opts.sem_cap !== undefined ? opts.sem_cap : state.sem_cap,
      balance_threshold: state.balance_threshold,
      checkin: opts.checkin !== undefined ? opts.checkin : state.checkin,
    };
    const poolApi = normalizePool(opts.pool !== undefined
      ? opts.pool
      : (injectedPool !== undefined ? injectedPool : resolvePool().api));
    const adapters = opts.adapters || injectedAdapters || builtinAdapters();

    const units = [];
    for (const ad of adapters) {
      let list;
      try { list = ad.list() || []; } catch (e) { continue; }   // 单通道读失败不影响其余
      for (const a of list) units.push({ ad, a, uid: ad.uid(a), name: ad.name(a) });
    }

    // 阶段 1：保活刷新。串行 + 账号间隔——刷新请求对上游是低频敏感动作，
    // 与余额查询不同，没必要也没有理由并发。
    const results = [];
    for (let i = 0; i < units.length; i++) {
      if (token.aborted) break;
      if (i > 0) { if (!(await sleepCtx(cfg.per_account_delay_ms, token))) break; }
      const u = units[i];
      let r;
      try { r = await u.ad.refresh(u.a); } catch (e) { r = { ok: false, error: e.message }; }
      const ok = !!(r && r.ok);
      if (ok) { try { poolApi.noteHealthy(u.uid); } catch (e) { /* 假设接口缺失时静默 */ } }
      results.push({
        channel: u.ad.channel, uid: u.uid, name: u.name,
        ok, skipped: !!(r && r.skipped), error: (r && r.error) || '',
        expire_at: (r && r.expire_at) || null,
        // AT 倒计时（P1-3）：adapter 算好带来的剩余天数（WorkBuddy 有，其余 null）
        at_days_left: (r && Number.isFinite(r.at_days_left)) ? r.at_days_left : null,
        // refresh 早死观测（P1-3）：AT 还远却换不动票（misakano #296）
        refresh_died_early: !!(r && r.refresh_died_early),
        retired: !!(r && r.retired),
        // 预警只留给「没续上」的号（见 expireWarn 注释）
        expire_warn: ok ? null : expireWarn(r, cfg.warn_hours),
      });
    }

    // 阶段 2：签到（幂等，仅声明了 checkin 的通道；冷却账号也参与——签到就是为了解冻它们）
    let checkinResults = null;
    if (cfg.checkin && !token.aborted) {
      checkinResults = [];
      const targets = units.filter((u) => typeof u.ad.checkin === 'function');
      for (let i = 0; i < targets.length; i++) {
        if (token.aborted) break;
        if (i > 0) { if (!(await sleepCtx(cfg.per_account_delay_ms, token))) break; }
        const u = targets[i];
        let r;
        try { r = await u.ad.checkin(u.a); } catch (e) { r = { ok: false, error: e.message }; }
        checkinResults.push({ channel: u.ad.channel, uid: u.uid, name: u.name, ok: !!(r && r.ok), already: !!(r && r.already), error: (r && r.error) || '' });
      }
    }

    // 阶段 3：查余额（并发上限）；阶段 4：解冻闭环
    const balanceRows = token.aborted ? [] : await balancePhase(units, cfg, token);
    const rec = token.aborted
      ? { cooling_count: 0, with_balance: 0, unfrozen: [], revive_failed: [] }
      : reconcile(poolApi, balanceRows, cfg);

    // 阶段 4.5：把本轮余额落进通道自己的快照（当前只有 WorkBuddy 需要）。
    // **必须在这里、不能只在 reconcile 之后**：reconcile 只关心「要不要解冻」，
    // 而 FEFO / 护栏要的是「到期时刻与精确剩余」——同一批数据，两种用途。
    // 失败不影响本轮结果（快照是加分项，不是保活的目的）。
    let snapshots = null;
    if (!token.aborted && balanceRows.length) {
      snapshots = {};
      for (const ad of adapters) {
        if (typeof ad.persistSnapshots !== 'function') continue;
        const mine = balanceRows.filter((r) => r.channel === ad.channel);
        if (!mine.length) continue;
        try { snapshots[ad.channel] = ad.persistSnapshots(mine); } catch (e) {
          snapshots[ad.channel] = { error: e.message };
        }
      }
    }

    state.last_run_at = Date.now();
    state.last_result = {
      trigger,
      started_at: startedAt,
      duration_ms: state.last_run_at - startedAt,
      aborted: token.aborted,
      accounts: units.length,
      checkin_ran: !!checkinResults,
      balance_ok: balanceRows.filter((b) => b.ok).length,
      unfrozen_count: rec.unfrozen.length,
      results,
      checkin_results: checkinResults,
      balance_results: balanceRows,
      unfrozen: rec.unfrozen,
      revive_failed: rec.revive_failed,
      snapshots,
      pool_mode: poolApi.mode,
    };
    try {
      require('./admin/auth').audit('system', 'keepalive', '',
        `${trigger}: ${units.length} 号，解冻 ${rec.unfrozen.length}${token.aborted ? '（中断）' : ''}`);
    } catch (e) { /* 审计不可用不阻塞结果 */ }
    // 阶段 4.7（批次二十「统计预热」）：搭子积分账单预热——/overview 的
    // 逐账号上游查询挪到保活空闲时段，页面命中缓存时不再等上游往返。
    // fire-and-forget：预热失败只留 stderr，不影响本轮结果（/overview 未
    // 命中缓存时本来就会现算并自己暖）。
    if (!token.aborted) {
      setImmediate(() => {
        try { require('./points-usage-cache').warm(30); } catch (e) { /* 预热不致命 */ }
      });
    }
    // crit 告警推送（2026-11-06 清单项 4）：轮次结束时判一次健康面，crit>0
    // 才推——warn 是「要留意」，推消息会养成狼来了。fire-and-forget：推送
    // 挂了不阻塞本轮返回（notify.sendNotify 内部已兜错，这里再兜一层）。
    // web 账号行惰性 require web-pool（同进程标准快照；无循环依赖——
    // web-pool 不依赖 keepalive）。
    setImmediate(() => {
      try {
        const notify = require('./notify');
        if (!notify.loadConfig().enabled) return;
        const webPool = require('./web-pool');
        const crits = healthAlerts({ ka: { enabled: state.enabled, last_result: state.last_result }, webAccounts: webPool.snapshot() })
          .filter((a) => a.level === 'crit');
        if (!crits.length) return;
        const lines = crits.map((a) => `[${a.channel}] ${a.account || '—'}: ${a.message}`);
        notify.sendNotify(`【dumate2api 健康告警】${crits.length} 个危险项\n${lines.join('\n')}`)
          .then((r) => { if (!r.ok) console.warn('[keepalive] 告警推送失败:', r.error); })
          .catch(() => { /* 通知挂了不拖挂保活 */ });
      } catch (e) { /* 通知面任何异常都不影响保活轮 */ }
    });
    return state.last_result;
  } finally {
    activeRuns.delete(token);
    state.running = false;
  }
}

function snapshot() {
  return {
    enabled: state.enabled,
    hour: state.hour,
    minute: state.minute,
    jitter_minutes: state.jitter_minutes,
    warn_hours: state.warn_hours,
    sem_cap: state.sem_cap,
    per_account_delay_ms: state.per_account_delay_ms,
    balance_threshold: state.balance_threshold,
    checkin: state.checkin,
    last_run_at: state.last_run_at,
    last_result: state.last_result,
    next_run_at: state.next_run_at,
    running: state.running,
    // A 包 pool 接入状态：stub = 接口假设尚未校准（见文件头），pool = 已切真
    pool_mode: resolvePool().mode,
    rationale: [
      'token 只被动刷新的问题：长期不活跃账号过期才发现——本轮把余量低于 warn_hours 的都主动续期',
      '解冻闭环对齐 workbuddy2api：签到 → 重新查余额 → 余额>0 且在冷却 → pool.revive',
      `余额阶段并发上限 ${state.sem_cap}、worker 起跑错开；刷新阶段串行、账号间 ${state.per_account_delay_ms}ms`,
      `每日 ${state.hour}:${String(state.minute).padStart(2, '0')} + 0~${state.jitter_minutes} 分钟随机后延（只后延不提前，留在低峰窗口）`,
    ],
  };
}

function intIn(patch, key, min, max) {
  const v = parseInt(patch[key], 10);
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${key} 需为 ${min}-${max} 的整数`);
  return v;
}

/**
 * 把 patch 校验成一份完整配置（纯函数，不改 state；非法值抛错）。
 *
 * configure（管理端进程：改内存 + 重排 + 落盘）与 writeConfigFile（MCP 进程：
 * 只落盘、不排程）共用这一份校验——校验规则写两份必然漂移，而错一个范围就是
 * 「保存成功但排程时刻非法」。**先全量校验再应用**（all-or-nothing）：原实现边
 * 校验边写 state，一个非法字段会让前面的字段留在内存里却没落盘。
 */
function previewConfig(patch = {}, base = state) {
  const next = {
    enabled: base.enabled === true,
    hour: base.hour,
    minute: base.minute,
    jitter_minutes: base.jitter_minutes,
    warn_hours: base.warn_hours,
    sem_cap: base.sem_cap,
    per_account_delay_ms: base.per_account_delay_ms,
    balance_threshold: base.balance_threshold,
    checkin: base.checkin,
  };
  const p = patch || {};
  if (p.enabled !== undefined) next.enabled = !!p.enabled;
  if (p.checkin !== undefined) next.checkin = !!p.checkin;
  if (p.hour !== undefined) next.hour = intIn(p, 'hour', 0, 23);
  if (p.minute !== undefined) next.minute = intIn(p, 'minute', 0, 59);
  if (p.jitter_minutes !== undefined) next.jitter_minutes = intIn(p, 'jitter_minutes', 0, 120);
  if (p.sem_cap !== undefined) next.sem_cap = intIn(p, 'sem_cap', 1, 8);
  if (p.per_account_delay_ms !== undefined) {
    const v = parseInt(p.per_account_delay_ms, 10);
    if (!Number.isInteger(v) || v < 0) throw new Error('per_account_delay_ms 需为不小于 0 的整数');
    next.per_account_delay_ms = v;
  }
  if (p.warn_hours !== undefined) {
    const v = Number(p.warn_hours);
    if (!Number.isFinite(v) || v < 0) throw new Error('warn_hours 需为不小于 0 的数字');
    next.warn_hours = v;
  }
  if (p.balance_threshold !== undefined) {
    const v = Number(p.balance_threshold);
    if (!Number.isFinite(v) || v < 0) throw new Error('balance_threshold 需为不小于 0 的数字');
    next.balance_threshold = v;
  }
  return next;
}

function configure(patch = {}) {
  const next = previewConfig(patch, state);   // 先全量校验，再整体应用
  Object.assign(state, next);
  schedule();
  saveConfig();
  return snapshot();
}

/** 只读**落盘**配置（MCP 进程看不到管理端的内存运行态，快照必须读文件）。 */
function config() { return loadConfig(); }

/**
 * 只写配置文件、**不排程**（MCP `set_schedule` 用）。
 *
 * MCP server 是独立 stdio 进程，排程只由管理端进程持有（见 src/boot.js 头注释）。
 * 在 MCP 里调 configure() 会在这条进程里凭空架一个定时器、开启时还可能立刻补跑
 * 一轮（schedule() 的 catch-up），这不是「改排程配置」该有的副作用。写盘后由
 * 管理端在下次启动/重排时采用（跨进程没有 IPC，详见 docs/LANDING-2026-12-30-P58.md）。
 */
function writeConfigFile(patch = {}) {
  const next = previewConfig(patch, loadConfig());
  writeJSON(CONFIG_FILE, fileShape(next));
  return next;
}

module.exports = {
  schedule, stop, runOnce, snapshot, configure, state, setAdapters, setPool,
  // 配置的读写拆两路（MCP 用）：config 读落盘、previewConfig 纯校验、
  // writeConfigFile 只落盘不排程；configure 仍是管理端进程的「改内存+重排+落盘」。
  config, previewConfig, writeConfigFile,
  // 测试/集成专用：排程纯函数、pool 对接层、可取消原语
  // builtinAdapters 一并导出：adapter.snapshot 这类「可选能力」如果拿不到
  // 真实实现，单测只能自己抄一份假的——抄的那份永远与实现同步，等于没测。
  internals: { computeNextRunAt, normalizePool, makeToken, sleepCtx, expireWarn, reconcile, balancePhase, armAt, shouldCatchup, healthAlerts, builtinAdapters },
};
