// src/admin/routes/qwenwork.js - 千问办公通道：账号、积分、状态、模型
//
// 2026-09-25 改：这条通道的凭证不再来自官方客户端的 auth-v2.dat，而是
// 我们自己走 device flow 换来的、存在 data/qwenwork-accounts.json 里
// （见 src/qwenwork/auth.js 与 login.js）。所以账号从「单账号只读」变成
// 「多账号可增删」，与 TRAE Work 路由（traework.js）同构。
//
// **对外响应形状保持**：前端三个页面（登录态 / 账号管理 / 仪表盘）在按现有
// 字段渲染，这里只换取值来源，不换字段。
const { sendJSON } = require('../router');

// 千问测试纪律（2026-11-27 用户定案）：测试按钮只打免费模型，避免真实扣积分。
// 上游模型表没有免费字段，按显式白名单判定 minimax3.1flash。
const FREE_TEST_MODELS = new Set(['minimax-m3.1-flash', 'minimax3.1flash']);
function isFreeTestModel(key) {
  return FREE_TEST_MODELS.has(String(key || '').toLowerCase());
}
function filterTestableModels(keys) {
  return Array.isArray(keys) ? keys.filter(isFreeTestModel) : [];
}
const authStore = require('../../qwenwork/auth');
const login = require('../../qwenwork/login');
const credits = require('../../qwenwork/credits');
// 临期积分快照（FEFO 数据源）：写方在 /accounts，读方在 qwenwork/index.js
const expiringSnap = require('../../expiring');
const timeValue = require('../../time-value');
const { safeDecode } = require('../qs');

// 缓存：余额要打站点接口，仪表盘刷新不该每次都穿透。
// 按账号分桶——缓存里存的是「谁有多少」，混在一起会张冠李戴。
// 余额缓存：data 是 id→{ at, w }；inflight 是同一账号并发查询的 in-flight
// Promise（single-flight，审计 2026-12-28，admin-verified #44）。
const cache = { data: new Map() };
const inflight = new Map();
const CACHE_MS = 15000;
// 计费探针单飞（审计 2026-12-28，admin-verified #41）：探针真实扣费，
// 连点/脚本会反复烧额度——同一时刻只允许一个在跑。
let billingProbeInflight = false;

/** 月度额度的刷新时刻（active_wallet 的 valid_to，上游唯一给出的额度变更点） */
function resetAt(w) {
  if (w && w.refreshAt) return w.refreshAt;
  const list = (w && w.activeWallets) ? w.activeWallets : [];
  for (const x of list) if (x && x.valid_to) return x.valid_to;
  return null;
}

/** 主账号的余额（带 15s 缓存 + single-flight） */
async function walletsOf(account) {
  if (!account) return null;
  const key = String(account.id);
  const hit = cache.data.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.w;
  // single-flight：同一账号并发查询（/accounts 与 /credits 同时刷新）复用同一个
  // in-flight Promise，不再各自穿透打上游（审计 2026-12-28，#44）。
  const running = inflight.get(key);
  if (running) return running;
  const task = (async () => {
    // 查余额前先按需换票（判据与 chat.ensureAccount 相同）。
    //
    // 为什么必须在这里换：聊天链路的 runOnce 会 ensureAccount，管理端却直接拿
    // 存档里的 accessToken 去打 /user/wallets。备用账号不被使用，token 到期后
    // 永远没人续——于是余额读成 0、到期时间标红，界面看起来像「账号失效」，
    // 其实 refresh token 完全有效、额度也还在（2026-10-21 实测：账号 2 的
    // access token 18:04 过期后，wallets 全 0，而 account-context 报剩余 100）。
    //
    // 换票成功会落盘并清掉 lastError（exchange 返回 lastError:''）——备用号
    // 上一次的瞬时失败（如 5 天前的 402）也就顺手清掉了，不会一直挂在卡上。
    // 换票失败不阻断查询：用旧 token 试一次，结果如实上报（余额取不到显示 —）。
    let acc = account;
    if (authStore.needsRefresh(account)) {
      try {
        const r = await authStore.exchange(account);
        if (r && r.ok) {
          acc = authStore.patch(account.id, r.patch) || { ...account, ...r.patch };
        }
      } catch (e) { /* 换票异常就用旧凭证试，失败会体现在 w.ok 上 */ }
    }
    const w = await credits.fetchWallets({ account: acc });
    // **只缓存成功结果**（审计 2026-12-28，#44）：失败缓存 15s 会让界面在
    // 恢复后继续显示旧错误；失败下次立即重试。
    if (w && w.ok) cache.data.set(key, { at: Date.now(), w });
    else cache.data.delete(key);
    return w;
  })().finally(() => inflight.delete(key));
  inflight.set(key, task);
  return task;
}

/**
 * 余额全账号查询失败时，把「裸 HTTP 错误」换成账号记录里的根因。
 *
 * fetchWallets 只看得见上游的返回码（`HTTP 401`）——「为什么 401」在账号
 * 记录里：refresh token 被上游明确判废（refreshRetiredAt）、access token
 * 过期、以及换票失败的原文（`INVALID_REFRESH_TOKEN` 等）。不把它带出来，
 * 界面横幅只有一句 `积分数据取不到：HTTP 401`，用户不知道该重新登录还是
 * 该查网络（2026-12-07 实测踩到：access token 过期 6 小时后才被发现）。
 *
 * 返回 '' 表示记录里也没有更多信息——调用方保留原始错误，不编原因。
 */
function diagnoseAllFailed(a) {
  const raw = (a && authStore.get(a.id)) || {};
  const retired = !!raw.refreshRetiredAt;
  const atExp = Number(raw.expiresAt);
  const atExpired = Number.isFinite(atExp) && atExp > 0 && atExp <= Date.now();
  // 去掉存盘时加的固定前缀，以及当时写下的「访问令牌仍可用到…」——
  // 那句在写入时刻成立，之后必然过期；这里按**现在**的 expiresAt 重新判，
  // 两句并存会自相矛盾（2026-12-07 实测：lastError 说「仍可用到 21:11:30」
  // 而界面此刻报 401）
  const reason = String(raw.lastError || '')
    .replace(/^凭证失效（需重新登录）:\s*/, '')
    .replace(/；?访问令牌仍可用到[^；]*；?网关请求暂不受影响/, '')
    .replace(/^[；;]+|[；;]+$/g, '')
    // 「换票失败（X）」→ 取内层 X：外层在这一行已经有语境了，再套一层括号
    // 会变成「凭证已失效（换票失败（INVALID_REFRESH_TOKEN…））」这种读不顺的形态
    .replace(/^换票失败（(.*)）$/, '$1')
    .trim();
  if (retired) {
    const tail = atExpired
      ? '；访问令牌也已过期'
      : (Number.isFinite(atExp) && atExp > 0
        ? `；访问令牌可用到 ${new Date(atExp).toLocaleString('zh-CN', { hour12: false })}`
        : '');
    return `凭证已失效，需重新登录千问账号${reason ? `（${reason}）` : ''}${tail}`;
  }
  if (atExpired) {
    return `访问令牌已过期，且换票失败${reason ? `（${reason}）` : ''}，需重新登录千问账号`;
  }
  return reason ? `余额查询失败：${reason}` : '';
}

/**
 * 全账号合计的三池视图。
 *
 * 为什么是「合计」：三池是**账号级**的——每个账号各有一份自己的余额。
 * 池子卡回答的是「这条通道我总共还剩多少」，两个账号各 100 就该显示 200。
 *
 * 早先这里只读主账号（authStore.preferred()），于是两账号时池子卡显示 100，
 * 而同一页顶部「积分余额」卡读的是 /accounts 的 summary.pointsTotal，
 * **本来就是全账号合计** = 200——同页两个数字对不上，被读成「少算了一个账号」。
 *
 * 账号范围与 /accounts 保持一致（list() 全量，不只 usable）：两处口径必须同源，
 * 否则「顶部合计」与「池子合计」还是会差。查余额失败的账号不计入合计，
 * 但会在 failedAccounts 里如实报出——否则合计被读成全量。
 *
 * **2026-11-02 起不再有「每日上限」这一套**（上游不再发放每日免费额度，
 * 见 credits.js 顶部）。原来的 limit / peak / calibrated / freeUsed /
 * dailyCap 全部删除：它们的唯一数据来源是「观测到的每日峰值」，而 daily 恒 0
 * 时峰值恒 0，只会产出「上限=配置 100、已用推不出」这种无意义的组合。
 *
 * 每个账号的池子余额在**上游坏读**时是 null（未知），不是 0——合计里按
 * 跳过处理并在 misreadAccounts 里报出，让「部分和」这件事看得见。
 */
async function aggregateWallets() {
  const all = authStore.list();
  // 并发上限（审计 2026-12-28，#62）：全账号余额查询原先串行，账号多时整页很慢。
  const { mapLimit } = require('./bulk');
  const rows = await mapLimit(all, 4, async (a) => {
    let w = null;
    try { w = await walletsOf(authStore.get(a.id)); } catch (e) { w = null; }
    return { a, w };
  });
  const ok = rows.filter((r) => r.w && r.w.ok);
  if (!ok.length) {
    const bad = rows.find((r) => r.w && r.w.error);
    const baseErr = (bad && bad.w.error) || NO_ACCOUNT;
    // 根因优先：账号记录里有更具体的说明（凭证失效/需重新登录）就用它，
    // 裸「HTTP 401」对用户没有行动价值。多账号时取第一个能诊断出原因的
    // ——某个账号记录干净（刚换过票）不代表其它账号没有话说
    let hint = '';
    for (const r of rows) {
      hint = diagnoseAllFailed(r.a);
      if (hint) break;
    }
    return { ok: false, error: hint ? `${hint}（上游：${baseErr}）` : baseErr };
  }

  // 池子合计只累加**已知**的余额：坏读给 null，加法会把它当 0 加进去，
  // 那是把「不知道」写成「没有」。所以显式判空。
  //
  // **daily 池不再出现在对外响应里**：上游 2026-11-01 起已停止发放每日免费
  // 额度，实测两个账号都恒为 0。留着它只会在界面上多一张永远显示 0 的卡。
  // 归因账本里的 free 字段保留（历史数据是真值），但这里不再汇总 daily。
  let monthly = 0; let longterm = 0; let total = 0;
  let totalKnown = 0;
  let reset = null;
  let expiringSoon = { count: 0, total: 0, wallets: [] };
  let retriedCount = 0;
  let misreadCount = 0;
  const accounts = [];
  for (const { a, w } of ok) {
    // 重试过且仍是全 0（上游持续返回可疑响应）。合计照常算，
    // 但要标出来——否则用户看到一个「可能是真耗尽、也可能读失败」的 0 却不知情
    if (w.retried) retriedCount++;
    // 全 0 已被 account-context 校正过的账号：池子分配未知，但总数是权威的。
    // 这类账号的 0 已确认是 wallets 坏读，不是「额度用光」。
    if (w.misread) misreadCount++;
    const tKnown = typeof w.total === 'number' && Number.isFinite(w.total);
    if (typeof w.monthly === 'number' && Number.isFinite(w.monthly)) monthly += w.monthly;
    if (typeof w.longterm === 'number' && Number.isFinite(w.longterm)) longterm += w.longterm;
    if (tKnown) { total += w.total; totalKnown++; }
    if (!reset) reset = resetAt(w);
    if (w.expiringSoon && w.expiringSoon.count > 0) {
      expiringSoon = {
        count: expiringSoon.count + w.expiringSoon.count,
        total: expiringSoon.total + w.expiringSoon.total,
        wallets: expiringSoon.wallets.concat(w.expiringSoon.wallets || []),
      };
    }
    accounts.push({
      id: String(a.id),
      name: a.nickname || a.uid || `账号 ${a.id}`,
      // 三桶（P61 ⑧-a）：**放在 buckets 里**，不加顶层 `daily` 列——
      // 2026-11-02 的定案是「上游停发每日额度，界面上不要一张恒 0 的卡」，
      // 而 `verify-qwen-daily-aggregate.js` 至今锁着「明细不带 daily 字段」。
      // 保护判定与需要三桶的调用方读 buckets / *_ResetAt，两者不冲突。
      buckets: Array.isArray(w.buckets) ? w.buckets : null,
      monthly: typeof w.monthly === 'number' ? w.monthly : null,
      longterm: typeof w.longterm === 'number' ? w.longterm : null,
      total: tKnown ? w.total : null,
      refreshAt: resetAt(w),
      // 各桶到期/刷新时刻（推导口径见 src/qwenwork/wallet-buckets.js）
      dailyResetAt: w.dailyResetAt || null,
      monthlyResetAt: w.monthlyResetAt || null,
      longtermExpiresAt: w.longtermExpiresAt || null,
      // 该账号的余额是上游坏读、已用 account-context 的权威总数校正
      misread: !!w.misread,
      // 重试后仍是全 0（可能真耗尽，也可能上游持续异常）
      retried: !!w.retried,
    });
  }

  // 定点化：浮点累加会给出 199.99349999999998 这种噪声，接口不该外传它。
  // 4 位小数与归因记录（credits.capture）的口径一致。
  const r4 = (v) => Number(v.toFixed(4));
  // 有账号余额未知时合计是**部分和**，界面必须说明（failedAccounts +
  // misreadAccounts 两个来源都算）
  const partial = totalKnown < ok.length;
  return {
    ok: true,
    error: '',
    accountCount: ok.length,
    failedAccounts: rows.length - ok.length,
    // 上游重试后仍返回全 0 的账号数。这类账号的 0 可能是真·额度耗尽，
    // 也可能是上游持续异常——无法区分，界面要如实说明
    retriedAccounts: retriedCount,
    // 其中已被 account-context 校正过的账号数（池子分配未知，总数权威）。
    // 这些账号的 0 已确认是 wallets 坏读——界面要说「已校正」，不是「已用光」。
    misreadAccounts: misreadCount,
    accounts,
    monthly: r4(monthly),
    longterm: r4(longterm),
    total: totalKnown ? r4(total) : null,
    paid: r4(monthly + longterm),
    // 合计里有多少个账号的余额是已知的（其余是未知，不是 0）
    totalKnown,
    partial,
    resetAt: reset,
    expiringSoon,
    // 每日积分保护的状态（P61 ⑧-a）：开关与阈值都是 env 现读，界面据此显示
    // 「保护已开启（阈值 X）」；未生效时 enabled=false（不暗示有默认阈值）。
    dailyProtect: (() => {
      try {
        const p = require('../../qwenwork/protect');
        return { enabled: p.active(), switched: p.enabled(), threshold: p.threshold() };
      } catch (e) { return { enabled: false, switched: false, threshold: 0 }; }
    })(),
    // 主账号名保留：旧调用方/日志在按它渲染；注意它**不再代表全体**
    account: accounts[0].name,
  };
}

/**
 * 本地日期键。坏 ts 回 `null`（P67）——原先 `new Date(坏值)` 会拼出
 * `NaN-NaN-NaN`；按天聚合遇到 null 跳过，今日比较用 `!== today` 天然不命中。
 */
function dayKey(ts) {
  return timeValue.localDayKey(ts);
}

/**
 * 按天聚合归因历史。
 *
 * **不再拆 free / paid 两列**（2026-11-02）：上游已停止发放每日免费额度，
 * 现在的消耗全部落在付费池，free 恒 0。拆成两列会让图上永远有一条贴地的
 * 零线，读者还得自己判断它是不是「坏了」。历史行里的 free 仍然保留在账本
 * 里（那是当时的真数据），但对外只给合计。
 */
function dailyUsage(days) {
  const c = require('../../qwenwork/credits');
  const rows = c.readHistory();
  const since = Date.now() - days * 86400000;
  const byDay = new Map();
  for (const r of rows) {
    if (!r || r.ts < since) continue;
    // 坏 ts 不归任何一天（P67）：`new Date(坏值)` 不抛，但会拼出
    // `NaN-NaN-NaN` 日期键。归到某一天就是编数据（见文件头「宁可少算也不编」）。
    const key = dayKey(r.ts);
    if (!key) continue;
    const cur = byDay.get(key) || { day: key, total: 0, requests: 0, concurrent: 0 };
    cur.total += r.total || 0;
    cur.requests += 1;
    if (r.concurrent) cur.concurrent += 1;
    byDay.set(key, cur);
  }
  // 补齐没有请求的日期，否则折线图会把间隔压掉
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const cur = byDay.get(key) || { day: key, total: 0, requests: 0, concurrent: 0 };
    out.push({
      day: key,
      total: Number(cur.total.toFixed(4)),
      requests: cur.requests,
      concurrent: cur.concurrent,
    });
  }
  return out;
}

/** 今日经本网关的消耗。同样只给合计（见 dailyUsage 的注释） */
function todayUsage() {
  const c = require('../../qwenwork/credits');
  const rows = c.readHistory();
  const today = dayKey(Date.now());
  let total = 0; let n = 0;
  for (const r of rows) {
    if (!r) continue;
    // 坏 ts 的键是 null，`null !== today` 天然不命中 → 不进今日合计（P67）
    const key = dayKey(r.ts);
    if (key !== today) continue;
    total += r.total || 0;
    n += 1;
  }
  return { total: Number(total.toFixed(4)), requests: n };
}

const NO_ACCOUNT = '尚未添加千问账号，请到账号管理添加（走浏览器登录，不需要开千问客户端）';

/**
 * 主账号的登录态视图。
 *
 * 形状与以前的「读客户端 auth-v2.dat」版本一致（前端在按这些字段渲染），
 * 只是取值换成账号池里的主账号。file/fileStat 不再有意义——没有客户端文件
 * 这个概念了，如实给 null 而不是编一个路径。
 */
function loginDetail() {
  const out = {
    ok: false,
    error: '',
    // 凭证来源现在是账号池文件，顺手报出来，排查「文件被清了」时用得上
    file: null,
    fileStat: null,
    machineId: '',
    account: null,
    token: { accessExpiresAt: null, refreshExpiresAt: null, accessExpired: false, refreshExpired: false },
    ready: false,
    // 账号列表供「换指纹（首个账号）」使用。原先只回 account（主账号），
    // 前端读 qw.accounts 恒 undefined，按钮永久禁用。
    accounts: [],
    wasm: null,
  };
  try {
    const w = require('../../qwenwork/wasm-path').resolveDetailed();
    out.wasm = w ? w.version : null;
  } catch (e) { /* wasm 找不到不影响读账号 */ }

  const a = authStore.preferred();
  if (!a) {
    out.error = NO_ACCOUNT;
    return out;
  }
  try {
    const fs = require('fs');
    const p = authStore.filePath();
    out.file = p;
    try {
      const st = fs.statSync(p);
      out.fileStat = { size: st.size, mtime: st.mtimeMs };
    } catch (e) { /* 读不到就留 null */ }
  } catch (e) { /* 路径取不到不影响主流程 */ }

  out.account = {
    id: a.uid || String(a.id),
    name: a.nickname || '',
    username: a.username || '',
    email: a.email || '',
    tier: a.tier || '',
    planName: a.planName || '',
    planId: a.planId || '',
    planSubscriptionActive: false,
    planNextDueDate: null,
    isBiz: false,
    orgName: null,
    // 页面额度（pageQuota / monthRequests / monthTraffic）来自 account-context 的
    // page 段，账号池里没存——不给就留 null，界面显示 —，不编数字
    entitlements: null,
  };
  const parse = (s) => {
    const t = Date.parse(s || '');
    return Number.isFinite(t) ? t : null;
  };
  const aExp = a.expiresAt || null;
  const rExp = a.refreshExpiresAt || parse(a.refreshExpiresAt) || null;
  out.token = {
    accessExpiresAt: aExp,
    refreshExpiresAt: rExp,
    accessExpired: aExp !== null && Date.now() >= aExp,
    refreshExpired: rExp !== null && Date.now() >= rExp,
    // 临期预警（对齐 xrp-cosy 的 refresh token <24h 告警口径，2026-11-06）：
    // refresh token 服务端绝对过期，过期即必须重新 device flow——提前一天
    // 提示「明天要重登」，比过期后账号变不可用再排查强。无过期时刻不预警。
    refreshExpiringSoon: rExp !== null && rExp > Date.now() && rExp - Date.now() < 24 * 3600 * 1000,
  };
  out.machineId = a.machineId || '';
  try {
    out.accounts = authStore.list().map((x) => ({
      id: x.id,
      name: x.nickname || x.username || String(x.id),
    }));
  } catch (e) { /* 列表读不到不影响主账号信息 */ }
  out.ok = true;
  // ready 原先是硬编码 false：即使账号读到了，登录态卡也永远显示「通道未就绪」。
  // 这里只表示「凭证已加载」，token 是否过期由上面的 token 字段单列。
  out.ready = true;
  return out;
}

/** 积分逐笔明细：从归因历史读，按时间倒序 */
function creditRecords(limit) {
  const c = require('../../qwenwork/credits');
  const rows = c.readHistory();
  return rows
    .slice()
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .slice(0, limit)
    .map((r) => ({
      ts: r.ts,
      req_id: r.req_id || '',
      model: r.model || '',
      ms: r.ms ?? null,
      // free/paid 不再外传（见 dailyUsage 的注释）：上游停发每日额度后
      // free 恒 0，界面上那一列永远是 0，读者还得自己判断是不是坏了
      total: r.total || 0,
      concurrent: !!r.concurrent,
      balance: r.balance || null,
      account: r.account || null,
    }));
}

const routes = [
  // 回收站四路由（批次十六）：列表/清空/恢复/永久删除。放最前，防被参数路由截胡
  ...require('../trash').routesFor('qwenwork'),
  {
    method: 'GET',
    path: '/account',
    handler: async ({ req, res }) => {
      return sendJSON(res, 200, loginDetail());
    },
  },
  {
    method: 'GET',
    path: '/credits/records',
    handler: async ({ req, res }) => {
      const limit = Math.min(1000, Math.max(1, parseInt((req.url.match(/[?&]limit=(\d+)/) || [])[1] || '100', 10) || 100));
      const rows = creditRecords(limit);
      const sum = rows.reduce((s, r) => ({
        total: s.total + r.total,
      }), { total: 0 });
      return sendJSON(res, 200, {
        limit,
        rows,
        // 汇总只统计本次返回的窗口，界面要写清范围
        window: {
          total: Number(sum.total.toFixed(4)),
          requests: rows.length,
        },
      });
    },
  },
  {
    /**
     * 计费自检探针（千问版）：发一个小请求，报本次请求的三池余额差值。
     * 对齐 TRAE/Qoder 的同名端点，但**千问上游没有标称倍率**（模型表无
     * price_factor），所以没有 ratio——只回答「这一次实际扣了多少、折算
     * 每千 token 多少」。探针消耗真实额度（flash 一次约 0.002~0.01 credits）。
     */
    method: 'POST',
    path: '/billing-check',
    handler: async ({ req, res, body }) => {
      // 探针会**真实扣费**（审计 2026-12-28，admin-verified #41）：此前是 GET、
      // 任意 model 直接打上游，跨站顶层导航/浏览器预取都能反复触发烧积分。现在：
      //   · 改 POST（不再被 GET 预取/跨站导航触发）；
      //   · model 必须在模型表内（非 ACP 时），挡住拼错/随意名字；
      //   · 同时只允许一个探针在跑（409），连点/脚本刷不动额度。
      const rawModel = safeDecode(((req.url.match(/[?&]model=([^&]*)/) || [])[1] || ''))
        || String((body && body.model) || '');
      const model = String(rawModel).replace(/^qwen\//, '').trim();
      if (!model) return sendJSON(res, 400, { ok: false, error: '缺 model（请求体 {"model":"flash"}，或 ?model=flash）' });
      const isAcp = /^qwen-acp\//.test(model);
      if (!isAcp) {
        let allow = null;
        try {
          allow = new Set((await require('../../qwenwork').listModelEntries(true)).map((m) => m.key));
        } catch (e) { allow = null; /* 表不可用时放行：仍是 POST + admin 两重闸门 */ }
        if (allow && !allow.has(model)) {
          return sendJSON(res, 400, { ok: false, error: `模型 ${model} 不在模型表内，拒绝发起计费探针` });
        }
      }
      if (billingProbeInflight) {
        return sendJSON(res, 409, { ok: false, error: '已有计费探针在跑，请稍候再试' });
      }
      const billing = require('../../qwenwork/billing');
      const qw = require('../../qwenwork');

      const usable = authStore.findUsable();
      if (!usable.length) return sendJSON(res, 200, { ok: false, model, error: NO_ACCOUNT });

      // 三池快照。**force 读**：探针要看实时值，30s 缓存会把本次差值吞掉。
      // 只收「三个池子余额都已知」的账号——坏读（null）时差值无从计算，
      // 混进去会让 billed 变成一个凭空来的数。
      // 并发化（审计 2026-12-28，#62）：账号一多串行快照会让探针拖到十几秒。
      const snapshot = async () => {
        const m = new Map();
        const { mapLimit } = require('./bulk');
        const rows = await mapLimit(usable, 4, (raw) => credits.fetchWallets({ account: raw, force: true })
          .then((w) => ({ raw, w })).catch(() => ({ raw, w: null })));
        for (const { raw, w } of rows) {
          if (w && w.ok && typeof w.daily === 'number' && typeof w.monthly === 'number'
              && typeof w.longterm === 'number') {
            m.set(String(raw.id), { daily: w.daily, monthly: w.monthly, longterm: w.longterm });
          }
        }
        return m;
      };

      billingProbeInflight = true;
      try {
      const before = await snapshot();
      if (!before.size) {
        return sendJSON(res, 200, { ok: false, model, error: '三池余额全部读取失败（先到额度页确认账号可用）' });
      }
      const reqId = `billcheck_${Date.now().toString(36)}`;
      const startedAt = Date.now();
      let servedId = null;
      let servedName = '';
      let tokens = null;
      try {
        const sendPayload = {
          // 输出足够长才能让四位小数的余额差值远离量化误差（成本量级见 note）
          messages: [{ role: 'user', content: '请从 1 数到 400，每个数字之间用一个空格分隔，只输出数字本身，不要输出任何其他文字。' }],
          max_tokens: 4096,
        };
        const sendOpts = {
          reqId,
          // 探针不惩罚账号：撞限流/额度码时不给账号写冷却（hub v1.7.20 #134）
          probe: true,
          onAccount: (name, id) => { servedName = name || ''; if (id != null) servedId = id; },
        };
        // ACP 的 send 按「onChunk 存在 = 流式」分叉：不传才走非流式聚合，
        // 聚合出口带 usage:{}（全 0）——探针要的就是这个形状（ACP 帧无计量，
        // tokens 如实全 0、billed null）；传了函数反而返回 {streamed:true}。
        const agg = isAcp
          ? await require('../../qwenwork/acp').send({ model, ...sendPayload }, undefined, sendOpts)
          : await qw.send({ model: `qwen/${model}`, ...sendPayload }, undefined, sendOpts);
        const u = (agg && agg.usage) || null;
        if (u) tokens = { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, total: u.total_tokens || 0 };
      } catch (e) {
        return sendJSON(res, 200, { ok: false, model, error: e.message, elapsedMs: Date.now() - startedAt });
      }

      // 结算延迟：credits.capture 的实测余量是 1.5s；最多 3 轮（约 4 秒），
      // 仍没有就如实报 null——不把「没测到」编成 0。
      let last = null;
      for (let i = 0; i < 3; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, [1500, 2500][i - 1]));
        const after = await snapshot();
        last = billing.attributeWalletDelta(before, after, servedId);
        if (last.delta && last.delta.total > 0) break;
        // 别的账号先减（并发流量）也停——再等只会把对方的消耗卷进来
        if (last.charged.length) break;
      }
      const delta = last ? last.delta : null;
      const billed = billing.perKTokens(delta && delta.total, tokens && tokens.total);
      return sendJSON(res, 200, {
        ok: true,
        model,
        account: servedName || null,
        accountId: servedId,
        // 千问的 price_factor 是**相对倍率**（上游模型表），与三池 credits
        // 不是同一单位——直接算 ratio 会得到 0.02 这种没有意义的数。
        // 所以这里如实 null，倍率只在模型页展示，判读靠历史量级。
        expected: null,
        billed,
        ratio: null,
        cost: delta ? delta.total : null,
        pools: delta || null,
        tokens,
        charged: last ? last.charged.map((c) => ({ id: c.id, total: c.delta.total })) : [],
        singleAccount: last ? last.singleAccount : false,
        elapsedMs: Date.now() - startedAt,
        warning: !delta || delta.total == null
          ? '请求成功，但约 4 秒内未观测到三池余额减少（结算延迟，或本次未计费）'
          : '',
        note: '千问上游模型表有 price_factor（相对倍率，2026-10-31 起解析并在模型页展示），'
          + '但它与三池 credits 不是同一单位，所以这里不算 ratio；只报本次实测成本：'
          + 'cost 取三池余额差值（与逐笔归因同口径），billed 是折算的每千 token 成本。'
          + '实测量级 flash 约 0.002~0.01 credits / 千 token；余额 4 位小数，短请求的偏差主要来自精度。'
          + '注意 2026-11-01 起上游不再发放每日免费额度，daily 池恒为 0，'
          + '本探针的消耗全部落在 monthly（pools.daily 恒 0 是上游现状，不是测量失败）。'
          + 'ACP 链路（model 带 qwen-acp/ 前缀）的会话帧不带 token 计量，billed 恒 null，'
          + 'cost 仍是三池差值；2026-11-05 实测 ACP 一轮「数到 400」扣 0.1919 credits，全落 monthly。',
      });
      } finally {
        billingProbeInflight = false;
      }
    },
  },
  {
    // 账号列表。多账号：可增删、可停用、可指定主账号
    method: 'GET',
    path: '/accounts',
    handler: async ({ req, res }) => {
      const d = loginDetail();
      const accounts = [];
      // 余额查询失败的账号（FEFO 快照的 keepIds 用）
      const walletsUnknown = [];
      const all = authStore.list();
      for (const a of all) {
        let wallets = null;
        // 即将过期的积分（上游 expiring_soon 段）——**这才是真会作废的那部分**。
        let expiringSoon = { count: 0, total: 0, wallets: [] };
        // walletsKnown：本次查询成功。查询失败时 expiringSoon 停留在默认空值，
        // 分不清「没有临期」还是「没查到」——FEFO 写方要靠它保留旧条目
        let walletsKnown = false;
        try {
          const w = await walletsOf(authStore.get(a.id));
          if (w && w.ok) {
            walletsKnown = true;
            wallets = {
              // daily 池不再外传：上游已停发每日免费额度，恒 0
              monthly: w.monthly, longterm: w.longterm, total: w.total,
              // 上游 active_wallet 的到期时刻 = 月度额度刷新点（实测月初）
              refreshAt: resetAt(w),
              // 该账号余额是上游坏读、已用 account-context 的权威总数校正：
              // 池子分配未知（monthly/longterm 为 null），total 可信
              misread: !!w.misread,
            };
            if (w.expiringSoon) expiringSoon = w.expiringSoon;
          }
        } catch (e) { /* 余额取不到不影响账号信息 */ }
        if (!walletsKnown) walletsUnknown.push(String(a.id));
        accounts.push({
          id: String(a.id),
          name: a.nickname || a.uid || `账号 ${a.id}`,
          username: a.username || '',
          email: a.email || '',
          // 只给脱敏形式（157****1251）。完整号码是 PII，留在账号文件里
          phone: a.phoneMasked || '',
          tier: a.tier || '',
          planName: a.planName || '',
          // active = 主账号（前端用它标「当前在用」）
          active: !!a.preferred,
          // 用 list() 带出的布尔判定，不要碰 refreshToken 本身（它没被外传）
          usable: a.enabled !== false && a.hasRefresh && a.hasAccess && !a.refreshExpired,
          enabled: a.enabled !== false,
          // 仪表盘账号健康快照：账号存活天数 + 总积分
          daysAlive: a.daysAlive,
          // 读上面查到的 wallets，不是 a.wallets——a 是 list() 的脱敏视图，
          // 它没有余额字段，写成 a.wallets 会让这里恒为 null
          points: wallets ? wallets.total : null,
          expiringSoon,
          tokenExpiresAt: a.expiresAt || null,
          refreshExpiresAt: a.refreshExpiresAt || null,
          refreshExpired: !!(a.refreshExpiresAt && Date.now() >= a.refreshExpiresAt),
          // 临期预警（<24h）：refresh token 过期即必须重新 device flow，
          // 提前一天亮牌比过期后排查强（与上方 token 状态卡同口径）
          refreshExpiringSoon: !!(a.refreshExpiresAt && a.refreshExpiresAt > Date.now()
            && a.refreshExpiresAt - Date.now() < 24 * 3600 * 1000),
          machineId: a.machineId || '',
          lastError: a.lastError || '',
          // lastError 的写入时刻，界面显示「N 分钟前」用。没有它会把几小时前
          // 的瞬时错误误读成当前故障
          lastErrorAt: a.lastErrorAt || null,
          refreshTail: a.refreshTail || '',
          wallets,
        });
      }

      // 临期快照（FEFO 数据源）：千问的 expiring_soon 是上游点名「真会作废」
      // 的积分（`expiring_soon.wallets` 里那些按有效期消失的钱包）。这里本就
      // 在拉余额，顺手按账号落盘最早到期时刻（src/expiring.js）；快照陈旧
      // 则网关退回普通轮询，可用性不依赖这份数据。
      //
      // **不要把 active_wallets 的 valid_to 当成临期**：那是月度额度的刷新点
      // （实测 12-01，两个账号一致），不是「会作废」。拿它当临期会让 FEFO
      // 常驻开启、天天把流量钉在同几个账号上。
      // 余额查询失败的账号走 keepIds 保留旧条目——「查不到」不等于「无临期」
      expiringSnap.update('qwenwork',
        accounts.filter((a) => a.expiringSoon && a.expiringSoon.count > 0).map((a) => {
          const valids = (a.expiringSoon.wallets || [])
            .map((w) => Date.parse(w.valid_to || ''))
            .filter((n) => Number.isFinite(n) && n > Date.now());
          return { accountId: a.id, nearest: valids.length ? Math.min(...valids) : null };
        }),
        { keepIds: walletsUnknown });

      return sendJSON(res, 200, {
        mode: 'multi',
        modeNote: '千问办公的凭证由本项目自行 device flow 换取并保存（data/qwenwork-accounts.json），可多账号并存、可增删；换账号不需要打开千问客户端。',
        count: accounts.length,
        accounts,
        // 顶部指标卡用。口径与搭子那边对齐（账号总数 / 有效期内 / 即将过期 /
        // 积分余额），让切通道时读到的是一回事。
        summary: (() => {
          const enabled = accounts.filter((a) => a.enabled);
          // 「有效期内」= 凭证可用（enabled 且未 refreshExpired）。
          // 千问没有订阅到期日这个概念（免费版无 next_due_date），
          // 所以这里用凭证可用性而不是搭子的「会员剩余天数」。
          const valid = enabled.filter((a) => a.usable).length;
          const soon = accounts.filter((a) => (a.expiringSoon && a.expiringSoon.count > 0));
          return {
            total: accounts.length,
            enabled: enabled.length,
            disabled: accounts.length - enabled.length,
            valid,
            expiringSoon: soon.length,
            // 即将过期积分的**总量**（不是账号数）——用户关心的是「有多少积分
            // 会作废」，账号数只是它的来源分布
            expiringSoonPoints: Number(soon
              .reduce((s, a) => s + (a.expiringSoon.total || 0), 0).toFixed(4)),
            // 定点化：浮点累加会外传 90.11019999999999 这种噪声，与各池合计
            // 的 4 位小数口径保持一致
            pointsTotal: Number(accounts
              .reduce((s, a) => (a.points == null ? s : s + a.points), 0).toFixed(4)),
          };
        })(),
        error: accounts.length ? '' : (d.error || NO_ACCOUNT),
        // FEFO 快照的新鲜度（排障用：网关有没有在按临期优先选号）
        fefo: expiringSnap.info('qwenwork'),
      });
    },
  },
  {
    // 发起一次登录：返回给用户打开的授权地址
    method: 'POST',
    path: '/login/start',
    handler: async ({ req, res }) => {
      try {
        return sendJSON(res, 200, login.startFlow());
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message });
      }
    },
  },
  {
    // 轮询取票。只查一次就返回——等待由前端定时调，不把 HTTP 请求挂 5 分钟
    method: 'POST',
    path: '/login/poll',
    handler: async ({ res, body }) => {
      const nonce = body && body.nonce;
      if (!nonce) return sendJSON(res, 400, { error: '缺少 nonce（需先调 /login/start）' });
      const r = await login.pollFlow(nonce);
      // 审计（Q4）：poll 成功即凭据（refresh token）落盘的时刻；pending/error
      // 每秒轮询会来，只审成功避免刷屏
      if (r && r.status === 'ok') {
        try { require('../auth').audit('admin', 'qwenwork_login', (r.account && r.account.id) || '', '凭据落盘'); } catch (e) { /* 审计失败不影响结果 */ }
      }
      return sendJSON(res, 200, r);
    },
  },
  {
    method: 'POST',
    path: '/login/cancel',
    handler: async ({ res, body }) => {
      const nonce = body && body.nonce;
      if (!nonce) return sendJSON(res, 400, { error: '缺少 nonce' });
      login.cancelFlow(nonce);
      return sendJSON(res, 200, { ok: true });
    },
  },
  {
    // 回填手机号。加这个接口之前登录的账号没有 phone 字段，
    // 用这条补一次（对全部可用账号逐个问一次 identities）
    method: 'POST',
    path: '/accounts/refresh-phone',
    handler: async ({ res, body }) => {
      const id = body && body.id;
      const list = id ? [authStore.get(id)].filter(Boolean) : authStore.findUsable();
      if (!list.length) return sendJSON(res, 200, { ok: false, error: '没有可用账号' });
      const out = [];
      for (const a of list) {
        try {
          const p = await authStore.fetchPhone(a);
          if (p && p.phone) {
            authStore.patch(a.id, { phone: p.phone });
            out.push({ id: a.id, name: a.nickname || '', ok: true, phone: authStore.maskPhone(p.phone) });
          } else {
            out.push({ id: a.id, name: a.nickname || '', ok: false, error: '接口没返回手机号' });
          }
        } catch (e) {
          out.push({ id: a.id, name: a.nickname || '', ok: false, error: e.message });
        }
      }
      // 审计（Q4）：phone 字段落进凭据文件，改了什么留痕
      const filled = out.filter((r) => r.ok).length;
      try { require('../auth').audit('admin', 'qwenwork_phone_refresh', id || 'all', `${filled}/${out.length}`); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, { ok: true, results: out });
    },
  },
  // ---- A4（2026-11-27）：导入已有登录态 ----
  // 社区实现：POST /admin/api/import {access, refresh?, uid?} 直接灌入从
  // 客户端解出的 token，免去重新 device flow。与 device flow 并存。
  {
    method: 'POST',
    path: '/accounts/import',
    handler: async ({ res, body }) => {
      const access = body && String(body.access || body.accessToken || '').trim();
      if (!access) return sendJSON(res, 400, { error: '缺少 access token' });
      const fields = {
        accessToken: access,
        refreshToken: String(body.refresh || body.refreshToken || ''),
        uid: String(body.uid || ''),
        machineId: authStore.genMachineId(),
        lastError: '',
        lastErrorAt: null,
        enabled: body.enabled !== false,
      };
      // 有 uid 时拉一次用户信息补齐昵称/套餐（只读，失败不阻断导入）
      if (fields.uid) {
        try {
          const info = await authStore.fetchUserInfo({
            accessToken: fields.accessToken,
            uid: fields.uid,
            machineId: fields.machineId,
          });
          if (info) {
            fields.nickname = info.nickname || fields.nickname || '';
            fields.tier = info.tier || '';
            fields.planId = info.planId || '';
            fields.planName = info.planName || '';
            fields.username = info.username || '';
          }
        } catch (e) { /* 拉不到用户信息不影响导入，账号页会显示 uid */ }
      }
      const rec = authStore.upsert(fields);
      try { require('../auth').audit('admin', 'qwenwork_account_import', rec.id); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, { ok: true, account: authStore.list().find((x) => x.id === rec.id) });
    },
  },
  // ---- P66 ①（2026-12-31）：PAT（个人访问令牌）登录，免浏览器 ----
  // 端点/字段核实自 VVVVVVVILK/QwenWork2API（未真机）。与 device flow 并存：
  // 两条路最终都落到同一个 `login.finish`（拉用户信息 → 写账号池）。
  {
    method: 'POST',
    path: '/accounts/pat',
    handler: async ({ res, body }) => {
      const pat = body && String(body.personal_token || body.pat || body.token || '').trim();
      if (!pat) return sendJSON(res, 400, { error: '缺少 personal_token（PAT）' });
      let r;
      try {
        r = await login.exchangePat(pat);
      } catch (e) {
        // exchangePat 自己会把网络/上游错误收成 {status:'error'}；走到这里是
        // 未预期异常（落盘失败等）。**不回显 PAT**。
        r = { status: 'error', error: `PAT 登录失败：${e.message}` };
      }
      // 审计：能回答「这个账号是怎么进来的」，不记 PAT 本身
      if (r && r.status === 'ok') {
        try {
          require('../auth').audit('admin', 'qwenwork_login_pat', (r.account && r.account.id) || '', 'PAT 换票落盘');
        } catch (e) { /* 审计失败不影响结果 */ }
      }
      return sendJSON(res, 200, r);
    },
  },
  // ---- A5（2026-11-27）：单号换指纹 ----
  // 一号一 machineId（登录时生成），风控排查时换指纹重试，不换号、不换 token。
  {
    method: 'POST',
    path: '/accounts/:id/rotate-fingerprint',
    handler: async ({ res, params }) => {
      const a = authStore.get(params[0]);
      if (!a) return sendJSON(res, 404, { error: '账号不存在' });
      authStore.patch(params[0], { machineId: authStore.genMachineId(), lastError: '', lastErrorAt: null });
      try { require('../auth').audit('admin', 'qwenwork_fingerprint_rotate', params[0]); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, { ok: true, account: authStore.list().find((x) => x.id === a.id) });
    },
  },
  {
    method: 'DELETE',
    path: '/accounts/:id',
    handler: async ({ res, params }) => {
      const a = authStore.get(params[0]);
      // 批次十六：删除 = 移入回收站（30 天可恢复）；永久删除走 DELETE /trash/:key
      const r = require('../trash').trashAccount('qwenwork', params[0]);
      if (!r.ok) return sendJSON(res, 404, { error: r.error });
      // 基准/队列/缓存都按账号存着，删号后清掉，否则 Map 会一直涨
      try { require('../../qwenwork/credits').forget(a); } catch (e) { /* 清理失败不影响 */ }
      cache.data.delete(String(params[0]));
      try { require('../auth').audit('admin', 'qwenwork_account_delete', params[0]); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, { ok: true, trashed: true, name: r.name });    },
  },
  {
    // 停用/启用 + 指定主账号。preferred 是排他的（authStore.patch 内部会清掉其他）
    method: 'PATCH',
    path: '/accounts/:id',
    handler: async ({ res, params, body }) => {
      const fields = {};
      if (body && body.enabled !== undefined) fields.enabled = !!body.enabled;
      if (body && body.preferred !== undefined) fields.preferred = !!body.preferred;
      if (!Object.keys(fields).length) return sendJSON(res, 400, { error: '没有可更新的字段' });
      const a = authStore.patch(params[0], fields);
      if (!a) return sendJSON(res, 404, { error: '账号不存在' });
      try { require('../auth').audit('admin', 'qwenwork_account_patch', params[0], JSON.stringify(fields)); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, { ok: true, account: authStore.list().find((x) => x.id === a.id) });
    },
  },
  {
    method: 'GET',
    path: '/status',
    handler: async ({ req, res }) => {
      let st = { ready: false, error: '未加载', accounts: 0 };
      let acct = {};
      try {
        const qw = require('../../qwenwork');
        st = qw.status();
        const a = authStore.preferred();
        acct = a ? {
          account: a.nickname || a.uid || '',
          tier: a.tier || '',
          planId: a.planId || '',
          // P32：账号库是磁盘文件，可能被手改成坏串——`new Date('坏串')
          // .toISOString()` 抛 RangeError，会被下面的 catch 收成通道级 error。
          // 与 system.js 同口径：只认有限数值时间戳；仍保留原来的「falsy → null」
          // 语义（0 / 空串照旧回 null），只挡掉「非空但非法」的抛错。
          tokenExpiresAt: a.expiresAt && Number.isFinite(a.expiresAt) ? new Date(a.expiresAt).toISOString() : null,
          refreshExpiresAt: a.refreshExpiresAt && Number.isFinite(a.refreshExpiresAt) ? new Date(a.refreshExpiresAt).toISOString() : null,
          refreshExpired: !!(a.refreshExpiresAt && Date.now() >= a.refreshExpiresAt),
          // <24h 临期预警（与 /accounts 同口径）
          refreshExpiringSoon: !!(a.refreshExpiresAt && a.refreshExpiresAt > Date.now()
            && a.refreshExpiresAt - Date.now() < 24 * 3600 * 1000),
          tokenExpired: !!(a.expiresAt && Date.now() >= a.expiresAt),
        } : {};
      } catch (e) {
        st = { ready: false, error: e.message, accounts: 0 };
      }
      // token 绝不外传：只给到期时间与账号名
      return sendJSON(res, 200, {
        ready: st.ready,
        wasm: st.wasm ? st.wasm.version : null,
        loggedIn: !!st.loggedIn,
        error: st.error || '',
        accounts: st.accounts || 0,
        maas: st.maas || null,
        // 账号 × 模型可用矩阵（P66 ③）：池里当前生效的模型级负缓存/排队。
        // 空数组 = 没有「某号在某模型上被挡」的事实（不是「没查」）。
        // 只加字段、不新造页面：账号页的「模型矩阵」卡片读它。
        modelMatrix: st.modelMatrix || [],
        langfuse: (() => {
          try { return require('../../langfuse-export').meta(); } catch (e) { return { enabled: false, configured: false }; }
        })(),
        ...acct,
      });
    },
  },
  {
    method: 'GET',
    path: '/credits',
    handler: async ({ req, res }) => {
      try {
        const agg = await aggregateWallets();
        if (!agg.ok) return sendJSON(res, 200, { ok: false, error: agg.error || NO_ACCOUNT });
        return sendJSON(res, 200, {
          ok: true,
          error: '',
          // 两个池子**平级**上报，不做「订阅 vs 充值」的合并——
          // 月度来自订阅套餐、长期来自充值赠送，性质不同，界面要能分开看。
          // **余额是全账号合计**——与 /accounts 的 summary.pointsTotal 同源，
          // 同页两个数字必须对得上。
          //
          // **daily 池已移除**（2026-11-02）：上游不再发放每日免费额度，
          // 两个账号实测都恒为 0。留一张永远显示 0 的卡只会被读成「今天用光了」。
          //
          // `balance` 为 null 表示「该池余额未知」（上游坏读），**不是 0**。
          // 界面对 null 显示「—」，显示 0 会被读成「用完了」。
          wallets: [
            { id: 'monthly', label: '月度额度', kind: 'paid', balance: agg.monthly, resetAt: agg.resetAt },
            { id: 'longterm', label: '长期积分', kind: 'paid', balance: agg.longterm, resetAt: null },
          ],
          // 汇总：paid = monthly + longterm
          paid: agg.paid,
          monthly: agg.monthly,
          longterm: agg.longterm,
          total: agg.total,
          accountCount: agg.accountCount,
          // 余额没查到的账号数。>0 时合计是**部分和**，界面要说明，
          // 否则会被读成「账号都算进去了」
          failedAccounts: agg.failedAccounts,
          // 上游重试后仍返回全 0 的账号数（可能是真耗尽，也可能上游持续异常）
          retriedAccounts: agg.retriedAccounts,
          // 其中已由 account-context 的权威总数校正过的账号数（池子分配未知）。
          // 这类账号的 0 已确认是 wallets 坏读——界面要说「已校正」，不是「已用光」。
          misreadAccounts: agg.misreadAccounts,
          // 合计里余额**已知**的账号数。小于 accountCount 时合计是部分和，
          // 界面的数字后面必须带上这个说明（partial=true 就是这个意思）
          totalKnown: agg.totalKnown,
          partial: agg.partial,
          // 每账号明细：池子卡显示合计，这里给「合计由谁构成」
          accounts: agg.accounts,
          // 额度刷新时刻（上游 active_wallet 的 valid_to，实测月初）。
          // **这不是「每日重置」**：Free 号的月度额度按这个时刻刷新。
          resetAt: agg.resetAt,
          // 今日经本网关的消耗（**唯一有实测依据的消耗口径**，见 todayUsage）。
          // 2026-11-02 起不再提供「今日全部消耗（含客户端内对话）」——
          // 那需要「每日上限 − 余额」，而上游已不再发放每日额度，推不出来。
          today: { ...todayUsage(), scope: 'gateway' },
          // 上游自己给的即将过期列表（真会作废的那部分）
          expiringSoon: agg.expiringSoon,
          // 每日积分保护的状态（P61 ⑧-a）：开关与阈值 env 现读，未生效时
          // enabled=false（**不暗示有默认阈值**——阈值必须显式设 > 0 才生效）。
          dailyProtect: agg.dailyProtect || { enabled: false, switched: false, threshold: 0 },
          fetchedAt: Date.now(),
          // 主账号名（保留字段）。合计口径下它不再代表全体，改用 accountCount
          account: agg.account,
        });
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message });
      }
    },
  },
  {
    method: 'GET',
    path: '/credits/daily',
    handler: async ({ req, res }) => {
      const days = Math.min(90, Math.max(1, parseInt((req.url.match(/[?&]days=(\d+)/) || [])[1] || '14', 10) || 14));
      return sendJSON(res, 200, { days, rows: dailyUsage(days) });
    },
  },
  {
    method: 'GET',
    path: '/models',
    handler: async ({ req, res }) => {
      let models = [];
      let error = '';
      try {
        const qw = require('../../qwenwork');
        const entries = await qw.listModelEntries(true);
        // rate 来自上游模型表的 price_factor（标称倍率，相对值）。拉表失败时
        // 兜底条目没有该字段 → null（界面如实显示「—」，横幅说明原因）
        models = entries.map((m) => ({
          id: m.key,
          name: m.name || m.key,
          prefixed: `qwen/${m.key}`,
          free: m.free === true,
          rate: Number.isFinite(m.rate) ? m.rate : null,
          rateOriginal: Number.isFinite(m.rateOriginal) && m.rateOriginal > 0 ? m.rateOriginal : null,
          fallback: m.fallback === true,
        }));
      } catch (e) {
        error = e.message;
      }
      return sendJSON(res, 200, { models, error });
    },
  },
  // ---- A2（2026-11-27）：模型测试按钮 + 判定分档 ----
  // 见 docs/PLAN-QWENWORK-GITHUB-MERGE-ROUND2.md §A2。复用 qwen.send() 走
  // 完整链路（签名/选号/错误分类），不重复造轮子。max_tokens=8 最小请求，
  // 减少积分消耗；串行执行避免并发触发限流（社区实测纪律）。
  // **测试纪律（用户定案）**：只测免费模型。上游没有免费字段，按显式白名单
  // minimax3.1flash（上游键 minimax-m3.1-flash）判定；其它模型不给测，
  // 避免测试按钮真实扣积分。
  {
    method: 'POST',
    path: '/models/test',
    handler: async ({ res, body }) => {
      const qw = require('../../qwenwork');
      const { classifyTestResult } = require('../../qwenwork/test-probe');
      const requestedRaw = body && body.model ? String(body.model).replace(/^qwen\//, '') : '';
      const requested = requestedRaw ? (isFreeTestModel(requestedRaw) ? requestedRaw : '') : '';
      if (requestedRaw && !requested) {
        return sendJSON(res, 200, {
          ok: false,
          error: `模型 ${requestedRaw} 非免费模型，测试只支持 minimax3.1flash（不消耗积分）`,
          results: [],
        });
      }
      let keys;
      try {
        keys = requested ? [requested] : filterTestableModels(await qw.listModels());
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message });
      }
      if (!keys.length) return sendJSON(res, 200, {
        ok: false,
        error: '当前模型表没有免费模型，未发送任何测试请求（避免消耗积分）',
        results: [],
      });

      const results = [];
      for (const key of keys) {
        let hasContent = false;
        let status = 0;
        let message = '';
        const startedAt = Date.now();
        try {
          await qw.send(
            {
              model: key,
              messages: [{ role: 'user', content: 'hi' }],
              max_tokens: 8,
              stream: true,
            },
            (chunk) => {
              // 只看真实正文（choices[].delta.content），reasoning 不算内容
              try {
                const j = typeof chunk === 'string' && chunk.startsWith('data: ')
                  ? JSON.parse(chunk.slice(6)) : JSON.parse(chunk);
                if (j && j.choices && j.choices[0] && j.choices[0].delta
                  && j.choices[0].delta.content) hasContent = true;
              } catch (e) { /* 非 JSON 帧忽略 */ }
            },
          );
          status = 200;
        } catch (e) {
          status = Number(e.statusCode) || 0;
          message = e.message || '';
        }
        const verdict = classifyTestResult(status, message, hasContent);
        results.push({ model: key, ...verdict, status, message: message || undefined, latencyMs: Date.now() - startedAt });
      }
      return sendJSON(res, 200, { ok: true, results });
    },
  },
  // ---- A1（2026-11-27）：逐模型开关 + 三项能力覆盖层 ----
  // 见 docs/PLAN-QWENWORK-GITHUB-MERGE-ROUND2.md §A1。覆盖层是本机偏好，
  // 原子写 + mtime 热读，改完立即生效不重启。目录删模型由 fetchModelList 的
  // prune 自动清掉，不在此重复处理。
  {
    method: 'GET',
    path: '/model-overrides',
    handler: async ({ res }) => {
      const qw = require('../../qwenwork');
      const ov = require('../../qwenwork/model-overrides');
      try {
        const entries = await qw.listModelEntries(true);
        return sendJSON(res, 200, { entries: ov.mergedView(entries) });
      } catch (e) {
        return sendJSON(res, 200, { entries: [], error: e.message });
      }
    },
  },
  {
    method: 'POST',
    path: '/model-overrides',
    handler: async ({ res, body }) => {
      const ov = require('../../qwenwork/model-overrides');
      const model = body && body.model ? String(body.model).replace(/^qwen\//, '') : '';
      if (!model) return sendJSON(res, 400, { error: '缺少 model' });
      try {
        if (body.disabled != null) {
          ov.setDisabled(model, !!body.disabled);
        } else if (body.field) {
          ov.setOverride(model, body.field, body.value);
        } else {
          return sendJSON(res, 400, { error: '缺少 disabled 或 field' });
        }
        try { require('../auth').audit('admin', 'qwenwork_model_override', model, JSON.stringify({ disabled: body.disabled, field: body.field })); } catch (e) { /* 审计失败不影响结果 */ }
        return sendJSON(res, 200, { ok: true, state: ov.load() });
      } catch (e) {
        return sendJSON(res, 400, { error: e.message });
      }
    },
  },
  {
    method: 'DELETE',
    path: '/model-overrides/:model',
    handler: async ({ res, params }) => {
      const ov = require('../../qwenwork/model-overrides');
      const model = String((params && params[0]) || '').replace(/^qwen\//, '');
      if (!model) return sendJSON(res, 400, { error: '缺少 model' });
      ov.clearOverride(model);
      try { require('../auth').audit('admin', 'qwenwork_model_override_clear', model); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, { ok: true, state: ov.load() });
    },
  },
];

/**
 * 清空余额缓存。生产路径由 DELETE /accounts/:id 调用（删号后不清会留脏数据）；
 * 也供离线验证脚本在每个场景之间重置——否则第二个场景读到的是第一个的缓存。
 */
function resetCache() {
  cache.data.clear();
  inflight.clear();
}

// dayKey / dailyUsage / todayUsage 一并导出供单测直测（P67；无行为变化）
module.exports = { routes, resetCache, dayKey, dailyUsage, todayUsage };
