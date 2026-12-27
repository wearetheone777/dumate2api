// src/admin/routes/points.js - 积分与账号概览
//
// 数据源是 DuMate 后端的 /api/dumate/points/quota_overview，它把套餐订阅
// 与一堆增量包（登录奖励、活动奖励）分开返回，两个数组各自带 usedPoints，
// 界面需要的是「还剩多少」，所以在这里统一算好再吐给前端。
const http = require('http');
const fs = require('fs');
const path = require('path');
const discovery = require('../../discovery');
const pointsAgg = require('../../points-agg');
// 余额变动流水（施工包 C / GAP F4）：时间线/曲线/速率三个只读视图
const balanceHist = require('../../balance-hist');
const { sendJSON } = require('../router');
const { safeDecode } = require('../qs');

const CACHE_TTL_MS = 60 * 1000;
let cache = { at: 0, data: null };
// single-flight（审计 2026-12-28，admin-verified #89）：仪表盘会同时请求
// /points 与 /accounts，两边都要积分；无单飞时缓存未命中各自打一次上游。
let inflightPoints = null;

function upstreamJSON(port, urlPath, timeout = 8000) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method: 'GET', timeout },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try { resolve({ ok: true, status: res.statusCode, data: JSON.parse(data) }); }
          catch (e) { resolve({ ok: false, error: 'invalid json' }); }
        });
      }
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.end();
  });
}

// 账号列表来自客户端的 auth.json。cookie 是加密的，这里只取身份与登录时间，
// 不碰也不回传任何凭证字段。
//
// 同时合并「网页凭证」状态：同一个百度账号可能在桌面端已失效、却在网页端
// 有效（反之亦然）。两套凭证服务于不同的能力——桌面端跑模型对话，网页端
// 跑签到/抽奖/积分——只看一边会得出与实际能力不符的结论，所以并列展示。
function listAccounts() {
  const file = path.join(process.env.APPDATA || '', 'qianfan-desktop-app', 'auth.json');
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
  const profiles = j.accountProfiles || [];
  const now = Date.now();

  // 网页凭证按 bceAccountId 建索引。网页 cookie 里的 bce-login-accountid
  // 与桌面 auth.json 的 bceAccountId 是同一个值，可据此关联两套。
  const webAccounts = require('../../accounts');
  const webByAccountId = new Map();
  for (const w of webAccounts.load().accounts) {
    const sum = webAccounts.cookieSummary(w.cookie);
    const id = sum.account_id || w.uid || '';
    if (id) webByAccountId.set(id, w);
  }

  return profiles.map((p) => {
    const lastLogin = p.lastLogin || 0;
    const ageDays = lastLogin ? Math.floor((now - lastLogin) / 86400000) : null;
    const active = p.profileId === j.activeProfileId;
    // 桌面端同一时刻只有一份登录态（存在顶层 cookies，归属当前活跃账号），
    // 非活跃账号只有自己带 encryptedCookies 才算还能用。
    //
    // 注意这**不等于账号失效**：切到别的账号后，前一个账号在桌面端不可用，
    // 但它的网页凭证（签到/抽奖/积分）通常仍然有效。原先一律标成「失效」，
    // 会被读成「账号坏了」，而实际只是「当前没在用它的桌面凭证」。
    const hasCredentials = !!p.encryptedCookies || active;
    let state;
    if (active) state = 'active';
    else if (hasCredentials) state = ageDays === null ? 'unknown' : 'standby';
    else state = 'no_credential';

    const web = webByAccountId.get(p.bceAccountId || p.bceUserId || '') || null;

    return {
      name: p.displayName || '(未命名)',
      user_id: p.bceUserId || '',
      last_login: lastLogin,
      age_days: ageDays,
      state,
      has_credentials: hasCredentials,
      active,
      // 网页端凭证状态。null 表示没在账号管理里添加过这个账号。
      web: web ? {
        id: web.id,
        name: webAccounts.displayName(web),
        enabled: web.enabled,
        has_error: !!web.last_error,
        last_error: web.last_error || '',
        checkin_result: (web.checkin && web.checkin.last_result) || '',
        points: web.points ? web.points.left : null,
      } : null,
    };
  });
}

async function fetchPoints(opts = {}) {
  // 缓存：积分接口一次往返约 200-800ms，而仪表盘会同时请求 /points 与
  // /accounts，两边都要积分。不缓存就是同一份数据打上游两次。
  const { force = false } = opts;
  if (!force && cache.data && Date.now() - cache.at < CACHE_TTL_MS) {
    return { ok: true, data: cache.data };
  }

  const port = await discovery.discoverPort();

  // 桌面后端（8980）不可用时回落到网页凭证池。
  //
  // 为什么必须有这条：DUMATE_DUMATE_SOURCE=web（默认）的部署根本不跑桌面后端，
  // 但积分数据照样能从网页账号拿到——仪表盘的「积分余额」卡走的就是这条路。
  // 原先这里只认桌面链路，于是在纯网页部署下模型页恒显示「取不到搭子积分」，
  // 而同一份数据在仪表盘上却是好的。
  let overview;
  let remaining = { ok: false, data: null };
  let viaWeb = false;
  let webAccount = null;
  if (port) {
    [overview, remaining] = await Promise.all([
      upstreamJSON(port, '/api/dumate/points/quota_overview'),
      upstreamJSON(port, '/api/dumate/points/remaining'),
    ]);
  } else {
    const web = require('../../dumate-web');
    const accounts = require('../../accounts');
    const list = (accounts.load().accounts || []).filter((a) => a.enabled !== false && a.cookie);
    // 优先用有余额快照的那个；否则第一个。单账号即可代表「这份额度」——
    // 多账号的合计口径在 /web-accounts/dashboard 的 summary 里，那是另一回事。
    webAccount = list.slice().sort((a, b) => ((b.points && b.points.left) || 0) - ((a.points && a.points.left) || 0))[0] || null;
    if (!webAccount) return { ok: false, error: 'upstream not found（无桌面后端，也没有网页账号）' };
    let agent;
    try { agent = web.agentFor(webAccount); } catch (e) { agent = undefined; }
    const r = await web.api.quotaOverview(webAccount.cookie, agent ? { agent } : {});
    if (!r.ok) return { ok: false, error: r.error || 'web upstream error' };
    // **网页接口返回的是已解析好的结构**（total / used / left / packages 直接
    // 在顶层，字段名与桌面链路的 totalPoints/usedPoints 不同），不是
    // {success, result} 信封。所以这里直接构造最终形状，不走下面的
    // 「信封 → packages 解析」分支。
    const { packages: pkgs, expiring: exp, sources: srcs, daily_grant: daily, expired_unused: expUnused } =
      pointsAgg.aggregate((r.packages || []).map((p) => ({ ...p, kind: p.kind || 'incremental' })));
    const webResult = {
      ok: true,
      data: {
        subscribed: !!r.subscribed,
        total: r.total,
        used: r.used,
        left: r.left,
        has_remaining: r.left > 0,
        throttled: !!r.throttled,
        throttle_reason: '',
        packages: pkgs,
        expiring: exp,
        sources: srcs,
        daily_grant: daily,
        expired_unused: expUnused,
        upstream_port: null,
        account_id: String(webAccount.id),
        account_name: `${require('../../accounts').displayName(webAccount)}（网页凭证）`,
        via: 'web',
        fetched_at: Date.now(),
      },
    };
    cache = { at: Date.now(), data: webResult.data };
    return webResult;
  }

  if (!overview.ok || !overview.data || !overview.data.success) {
    return { ok: false, error: (overview.data && overview.data.message) || overview.error || 'upstream error' };
  }

  const r = overview.data.result || {};
  const total = Number(r.totalPoints || 0);
  const used = Number(r.usedPoints || 0);

  const packages = []
    .concat((r.subscription || []).map((p) => ({ ...p, kind: 'subscription' })))
    .concat((r.incremental || []).map((p) => ({ ...p, kind: 'incremental' })))
    .map((p) => {
      const t = Number(p.totalPoints || 0);
      const u = Number(p.usedPoints || 0);
      return {
        kind: p.kind,
        package_type: p.packageType || '',
        source: p.source || '',
        total: t,
        used: u,
        left: Math.max(0, t - u),
        // 发放时间：分析「每日奖励是否还在发」必须用它，而不是到期时间
        granted_at: p.startDate ? p.startDate * 1000 : null,
        expire_at: p.expireDate ? p.expireDate * 1000 : null,
        status: p.status || '',
      };
    });

  // 派生视图（按来源 / 按发放日 / 临期 / 已过期未用完）与网页账号走同一份
  // 聚合实现，保证两条链路口径一致
  const { packages: pkgs, expiring: exp, sources: srcs, daily_grant: daily, expired_unused: expUnused } =
    pointsAgg.aggregate(packages);

  const result = {
    ok: true,
    data: {
      subscribed: !!r.isSubscribed,
      total,
      used,
      left: Math.max(0, total - used),
      has_remaining: remaining.ok && remaining.data ? !!remaining.data.hasRemainingPoints : null,
      throttled: !!(r.modelThrottleInfo && r.modelThrottleInfo.throttled),
      throttle_reason: (r.modelThrottleInfo && r.modelThrottleInfo.reason) || '',
      packages: pkgs,
      expiring: exp,
      sources: srcs,
      daily_grant: daily,
      // 已过期但还有余额的包：这部分额度实际已经用不上了，单独列出来
      // 说明「总额度」里有多少是已经失效的
      expired_unused: expUnused,
      upstream_port: port,
      // 前端用账号 ID 做切换，网页账号用数字 id，这里给个不会撞的字符串
      account_id: viaWeb ? String(webAccount.id) : 'local',
      account_name: viaWeb
        ? `${require('../../accounts').displayName(webAccount)}（网页凭证）`
        : '本地后端（桌面凭证）',
      // 数据来源：桌面后端 / 网页凭证。界面据此显示，避免把网页数据
      // 误认为桌面链路的读数
      via: viaWeb ? 'web' : 'desktop',
      fetched_at: Date.now(),
    },
  };
  cache = { at: Date.now(), data: result.data };
  return result;
}

// 立即观测一轮的全局单飞：观测是逐账号限速的慢动作（每个账号一次真实
// 上游查询），并发两轮除了加倍上游压力没有任何收益。
let observeInFlight = false;

/** 余额查询单飞：并发调用复用同一个 in-flight 请求（审计 2026-12-28，#89）。 */
function getPoints(force = false) {
  if (inflightPoints) return inflightPoints;
  const p = fetchPoints({ force }).finally(() => { inflightPoints = null; });
  inflightPoints = p;
  return p;
}

const routes = [
  {
    method: 'GET',
    path: '/points',
    handler: async ({ res, req }) => {
      const force = /[?&]refresh=1/.test(req.url || '');
      if (!force && cache.data && Date.now() - cache.at < CACHE_TTL_MS) {
        return sendJSON(res, 200, { ...cache.data, cached: true });
      }
      // force 必须透传给 fetchPoints：否则 refresh=1 只跳过本层早退，fetchPoints
      // 仍会命中同一个缓存，然后 cache.at 被刷新成现在——点刷新拿到旧数还延长了 TTL
      const out = await getPoints(force);
      if (!out.ok) return sendJSON(res, 502, { error: out.error });
      cache = { at: Date.now(), data: out.data };
      return sendJSON(res, 200, { ...out.data, cached: false });
    },
  },
  {
    method: 'GET',
    path: '/accounts',
    handler: async ({ res }) => {
      const accounts = listAccounts();
      if (accounts === null) return sendJSON(res, 502, { error: 'auth.json not readable' });

      // 积分只能查到「当前登录的那个账号」：上游的 quota_overview 是按后端
      // 进程内注入的登录态算的，实测传任意 Cookie 头都不影响返回值，
      // 也没有 userId 参数。所以这里只给活跃账号挂积分，其余如实标为不可查，
      // 不拿活跃账号的数字去填别人。
      let activePoints = null;
      let pointsError = null;
      try {
        const out = await getPoints();
        if (out.ok) activePoints = { left: out.data.left, total: out.data.total, used: out.data.used };
        else pointsError = out.error;
      } catch (e) {
        pointsError = e.message;
      }

      const withPoints = accounts.map((a) => ({
        ...a,
        points: a.active ? activePoints : null,
        points_note: a.active
          ? (activePoints ? '' : (pointsError || '积分查询失败'))
          : '仅当前登录账号可查',
      }));

      return sendJSON(res, 200, {
        accounts: withPoints,
        total: withPoints.length,
        // 统计口径按新状态名：桌面端只有一个是「当前使用中」，
        // 其余有凭证的是「备用」，没有凭证的才是「无凭证」。
        // 不再叫 stale——那会被读成账号失效，而多数情况下网页端仍可用。
        active: withPoints.filter((a) => a.state === 'active').length,
        standby: withPoints.filter((a) => a.state === 'standby').length,
        no_credential: withPoints.filter((a) => a.state === 'no_credential').length,
        unknown: withPoints.filter((a) => a.state === 'unknown').length,
      });
    },
  },
  {
    // 余额时间线（施工包 C / GAP F6d）：流水行最新在前。参数：account
    // （池 uid：web 裸 id，其余 channel:id）/ source / from / to / limit。
    method: 'GET',
    path: '/balance-timeline',
    handler: ({ res, req }) => {
      const q = (k) => safeDecode((req.url.match(new RegExp(`[?&]${k}=([^&]*)`)) || [])[1] || '');
      // limit<=0 在 balance-hist 里的语义是「不限」，但 `parseInt('0') || 200`
      // 会把它改成 200：余额趋势页请求整窗（limit=0）时只拿到最新 200 行，
      // 图与窗口消耗都少算。只有参数**缺省**才用 200，显式 0 原样透传。
      const limitRaw = q('limit');
      const limit = limitRaw === '' ? 200 : (Number.isFinite(parseInt(limitRaw, 10)) ? parseInt(limitRaw, 10) : 200);
      const r = balanceHist.timeline({
        account: q('account') || null,
        source: q('source') || null,
        from: Number(q('from')) || 0,
        to: Number(q('to')) || 0,
        limit,
      });
      require('../auth').audit('admin', 'balance_timeline_read', q('account') || 'all', `${r.rows.length} 行`);
      return sendJSON(res, 200, { ok: true, ...r });
    },
  },
  {
    // 余额曲线：升序采样点，超点数等步长降采样（画图用）。
    method: 'GET',
    path: '/balance-curve',
    handler: ({ res, req }) => {
      const q = (k) => safeDecode((req.url.match(new RegExp(`[?&]${k}=([^&]*)`)) || [])[1] || '');
      // 上限钳制（审计 2026-12-28，admin-verified #90）：maxPoints 原先无上限，
      // 传 1e9 会让降采样内存爆掉；钳到 [1, 2000]。
      const mpRaw = parseInt(q('maxPoints'), 10);
      const maxPoints = Number.isFinite(mpRaw) && mpRaw > 0 ? Math.min(mpRaw, 2000) : 400;
      const r = balanceHist.curve({
        account: q('account') || null,
        from: Number(q('from')) || 0,
        to: Number(q('to')) || 0,
        maxPoints,
      });
      require('../auth').audit('admin', 'balance_curve_read', q('account') || 'all', `${r.total} 点`);
      return sendJSON(res, 200, { ok: true, ...r });
    },
  },
  {
    // 消耗速率：窗口内带符号 Delta 汇总（consumed / gained / 每小时）。
    method: 'GET',
    path: '/balance-rate',
    handler: ({ res, req }) => {
      const q = (k) => safeDecode((req.url.match(new RegExp(`[?&]${k}=([^&]*)`)) || [])[1] || '');
      const hours = parseInt(q('hours'), 10) || 0;
      // windowMs 钳制（审计 2026-12-28，admin-verified #90）：允许负值/超大值会让
      // 速率计算窗口无界；限定 (0, 7 天]，非法回落 1 天。
      const wmRaw = hours > 0 ? hours * 3600000 : Number(q('windowMs'));
      const windowMs = Number.isFinite(wmRaw) && wmRaw > 0 ? Math.min(wmRaw, 7 * 86400000) : 86400000;
      const r = balanceHist.rate({
        account: q('account') || null,
        windowMs,
      });
      require('../auth').audit('admin', 'balance_rate_read', q('account') || 'all', `窗口 ${Math.round(r.window_ms / 3600000)}h`);
      return sendJSON(res, 200, { ok: true, ...r });
    },
  },
  {
    // 立即观测一轮全账号余额（2026-11-29）：只跑 keepalive 的余额相位——
    // 复用五通道的 balance() 适配器与限速装配，不做 token 刷新、不做签到。
    // 背景：趋势页画的是观测流水（balance-hist 账本），观测只在保活/签到/
    // 手动刷新时写入；保活排程未开、又没人手动刷新时账本是空的，页面只能
    // 如实显示「窗口内没有余额观测」。这个端点给一个不依赖排程的观测入口，
    // 把「当前余额」变成第一行流水（首见写 delta=null 基线），曲线从此有起点。
    // 查余额是只读动作：不打模型、不消耗积分。
    method: 'POST',
    path: '/balance-observe',
    handler: async ({ res }) => {
      if (observeInFlight) return sendJSON(res, 429, { error: 'observe_in_progress' });
      observeInFlight = true;
      try {
        const ka = require('../../keepalive').internals;
        const units = [];
        for (const ad of ka.builtinAdapters()) {
          let list;
          try { list = ad.list() || []; } catch (e) { continue; }   // 单通道读失败不影响其余
          for (const a of list) units.push({ ad, a, uid: ad.uid(a), name: ad.name(a) });
        }
        const rows = units.length
          ? await ka.balancePhase(units, { sem_cap: 2, per_account_delay_ms: 400 }, ka.makeToken())
          : [];
        const observed = rows.filter((r) => r && r.ok).length;
        require('../auth').audit('admin', 'balance_observe', 'all', `${observed}/${rows.length} 账号`);
        return sendJSON(res, 200, {
          ok: true,
          observed,
          total: rows.length,
          // 失败账号如实逐个报出（channel/name/error），不让部分失败被总数掩盖
          failed: rows.filter((r) => r && !r.ok).map((r) => ({ channel: r.channel, name: r.name, error: r.error || '' })),
        });
      } catch (e) {
        return sendJSON(res, 500, { error: e.message });
      } finally {
        observeInFlight = false;
      }
    },
  },
  {
    // 实测倍率账本（2026-12-24，P1 成本可视化 / issue #32）：
    // 「从哪天开始变贵、涨了多少、哪个后端最贵」的时间序列视图。
    //
    // 为什么挂在积分页而不是模型页：模型页给的是**当前值**（一格 tooltip），
    // 而 issue #32 的诉求是「大概十一月初的时候 2w5 积分还是有 8 亿 token」
    // 这种**跨周对比**——那需要一条序列，不是一格数字。
    //
    // 只读本地缓存，零上游调用、零积分消耗（与 /balance-* 三个视图同一纪律）。
    method: 'GET',
    path: '/rate-ledger',
    handler: ({ res, req }) => {
      const backend = safeDecode((req.url.match(/[?&]backend=([^&]*)/) || [])[1] || '');
      const ledger = require('../../dumate-rate-ledger').ledger();
      if (!backend) return sendJSON(res, 200, ledger);
      const row = ledger.rows.find((r) => r.backend === backend || (r.aliases || []).includes(backend));
      return sendJSON(res, row ? 200 : 404, row ? { ok: true, ...row } : { ok: false, error: `账本里没有「${backend}」的实测记录`, count: ledger.rows.length });
    },
  },
];

module.exports = { routes };

