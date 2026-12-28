// src/admin/routes/traework.js - TRAE Work 通道的管理接口
//
// 与千问路由（qwenwork.js）的关键差异：
//   千问是「单账号、只读客户端登录态」——账号不能增删，界面只能展示。
//   TRAE Work 的凭证是**我们自己持有的**，所以这里支持增删与手动登录。
//
// 三个接口组：账号管理、签到、登录。
const { sendJSON } = require('../router');
const authStore = require('../../traework/auth');
const checkin = require('../../traework/checkin');
const login = require('../../traework/login');
const models = require('../../traework/models');
const credits = require('../../traework/credits');
const tw = require('../../traework');
// 临期积分快照（FEFO 数据源）：写方在 /credits，读方在 traework/index.js
const expiringSnap = require('../../expiring');
// 调研融合批次（2026-11-08）：运行态配置、批量运维编排、额度预警
const runtime = require('../../trae-runtime');
const batch = require('../../traework/batch');
const oauthCallback = require('../../traework/oauth-callback');
const makeup = require('../../traework/makeup');
const checkinLedger = require('../../checkin-ledger');

// 回环登录的会话表（进程内，10 分钟到期；没有持久化价值）
const loginBroker = oauthCallback.createBroker();

/**
 * 回环/粘贴两条路共用的换票回调：解析回调 → exchangeAndSave。
 * 与 `/login/callback` 同一套逻辑（那边手写了一遍，这里抽出来给会话用）。
 */
async function exchangeFromBroker(url, session) {
  const ctx = (session && session.context) || {};
  const parsed = login.parseCallback(url);
  if (!parsed.refreshToken) {
    return { ok: false, error: '回调里没有 refreshToken，检查是否被浏览器/客户端截断' };
  }
  const r = await login.exchangeAndSave({
    refreshToken: parsed.refreshToken,
    deviceId: ctx.deviceId,
    machineId: ctx.machineId,
    uid: parsed.uid,
    nickname: parsed.nickname,
    // 回调自带的账号域主机（国际版实测 api-sg-central.trae.ai）——不能猜
    host: parsed.host,
    region: ctx.region === 'intl' ? 'intl' : 'cn',
  });
  if (r.ok) {
    try {
      require('../auth').audit('admin', 'traework_login', (r.account && r.account.id) || '', '凭据落盘（回环回调）');
    } catch (e) { /* 审计失败不影响结果 */ }
  }
  return r;
}
const degrade = require('../../traework/degrade');
const { safeDecode } = require('../qs');

// 区域过滤（2026-11-03 页面按区域整体切换）：'cn' / 'intl'。账号列表按
// 区域出——国内/国际是两个独立视图，不是一页里混排打标签
function regionFilter(rows, url) {
  const raw = safeDecode(((url.match(/[?&]region=([^&]*)/) || [])[1] || '')).toLowerCase();
  if (raw !== 'cn' && raw !== 'intl') return { region: '', rows };
  return { region: raw, rows: rows.filter((r) => (r.region || 'cn') === raw) };
}

const routes = [
  // 回收站四路由（批次十六）：列表/清空/恢复/永久删除。放最前，防被参数路由截胡
  ...require('../trash').routesFor('traework'),
  {
    // 链路状态（2026-11-06）：TRAE 对话请求现在有三条链路（utils_chat / Remote /
    // SOLO raw），开关全部由环境变量控制——前端模型卡要显示「请求实际走哪条
    // 链」就得有这个数据源。只读，不在这里改开关（改 env 要重启才有意义）。
    method: 'GET',
    path: '/links',
    handler: async ({ res }) => {
      const remote = String(process.env.DUMATE_TRAEWORK_REMOTE || '');
      return sendJSON(res, 200, {
        // 链路开关现状
        remote: remote === '1' ? 'auto-only' : remote === '2' ? 'auto+manual' : 'off',
        solo: process.env.DUMATE_TRAEWORK_SOLO === '1',
        // 逐轮精确账单（credits enrichment）开关——关了明细页就没有「精确」标记
        sessionBilling: process.env.DUMATE_TRAEWORK_SESSION_BILLING !== '0',
        // 1M Max 全局开关（env 与运行期配置并联，任一开启即生效）
        remoteMaxMode: process.env.DUMATE_TRAEWORK_REMOTE_MAX_MODE === '1'
          || runtime.Load().maxMode.enabled === true,
        // 运行期开关（管理端可热改，不需要重启）
        runtime: {
          maxMode: runtime.Load().maxMode,
          degradeEnabled: runtime.Load().degrade.enabled === true,
          pickStrategy: runtime.Load().pickStrategy,
        },
        // 链路优先级说明（前端展示用）
        priority: 'REMOTE=2 manual > SOLO raw（纯文本）> utils_chat（默认主力）',
        // 各链路的能力边界（与 CLAUDE.md「TRAE 融合批次」节一致）
        capabilities: {
          utilsChat: { tools: true, effort: false, billing: 'session_usage' },
          remote: { tools: false, effort: 'manual 策略', maxMode: true, billing: 'session_usage' },
          solo: { tools: false, effort: '协议就绪待证据', billing: 'session_usage', region: 'cn-only' },
        },
      });
    },
  },
  {
    // 通道状态 + 账号列表（脱敏：refreshToken 只给尾部 6 位）
    method: 'GET',
    path: '/status',
    handler: async ({ res, req }) => {
      let st = { ready: false, error: '' };
      try { st = tw.status(); } catch (e) { st = { ready: false, error: e.message }; }
      const all = authStore.list();
      const { region, rows } = regionFilter(all, req.url || '');
      // 区域视图下 ready / 计数按该区域重算——「国内版」页面上的「通道不可用」
      // 不该被国际账号的存在掩盖，反之亦然
      let ready = st.ready;
      let error = st.error || '';
      if (region) {
        ready = rows.some((r) => r.enabled);
        if (!rows.length) error = region === 'intl' ? '没有国际版账号（先到账号管理 → 国际版添加）' : '没有国内账号';
      }
      return sendJSON(res, 200, {
        ready,
        error,
        accounts: rows.length,
        // 全量计数（切换器徽标用）；rows 是当前区域过滤后的列表
        cnAccounts: st.cnAccounts || 0,
        intlAccounts: st.intlAccounts || 0,
        region: region || undefined,
        // 明确告诉前端这条通道的结构：可增删，与千问的 single 模式不同
        mode: 'multi',
        modeNote: 'TRAE Work 的凭证由本项目自行 OAuth 换取并保存，可多账号并存、可增删。国内（trae.cn）与国际（trae.ai）账号不通用。',
        // 侧栏角标（调研 P1-10）：跨页汇总，不用逐页点开才知道有几个号要处理。
        // 区域视图下必须按 rows 算——否则国内/国际切换后角标完全相同，
        // 看起来「切了区域但问题号没变」
        alerts: (() => {
          const scope = region ? rows : all;
          return {
            needRelogin: scope.filter((a) => a.refreshExpiresAt && Date.now() >= a.refreshExpiresAt).length,
            exhausted: scope.filter((a) => a.credits != null && a.credits <= 0).length,
            modelPaused: scope.filter((a) => a.modelEnabled === false).length,
            disabled: scope.filter((a) => a.enabled === false).length,
            creditsUnknown: scope.filter((a) => a.credits == null).length,
          };
        })(),
        rows,
      });
    },
  },
  {
    // 模型表（只读，上游下发）。带消耗倍率、上下文窗口、会员折扣。
    // ?visible=1 只看客户端可见的模型（默认全部返回，隐藏的多是内部模型，
    // 排查「为什么某个名字调不通」时需要看到它们）。
    method: 'GET',
    path: '/models',
    handler: async ({ res, req }) => {
      const onlyVisible = /[?&]visible=1/.test(req.url || '');
      const force = /[?&]refresh=1/.test(req.url || '');
      // 区域（2026-11-03 国际版）：cn（缺省）/ intl——两区模型表不同，分开看
      const regionRaw = safeDecode(((req.url.match(/[?&]region=([^&]*)/) || [])[1] || '')).toLowerCase();
      const region = regionRaw === 'intl' ? 'intl' : 'cn';
      // 账号级取数（2026-11-16 P0-1）：模型表里倍率/档位/max_mode/multimodal 都按
      // 账号下发。不传 accountId 时沿用「该区最新一份」，并在响应里把作用域写出来
      // ——「这张表是谁取的」必须可回答，否则能力判断错了又查不出来。
      const accountId = safeDecode(((req.url.match(/[?&]accountId=([^&]*)/) || [])[1] || ''));
      let out = { ok: false, error: '', models: [], fetchedAt: 0 };
      try {
        out = await models.fetchModels({ force, region, accountId });
      } catch (e) {
        out = { ok: false, error: e.message, models: [], fetchedAt: 0 };
      }
      let list = out.models || [];
      if (onlyVisible) list = list.filter((m) => m.visible);
      return sendJSON(res, 200, {
        models: list,
        total: (out.models || []).length,
        region,
        // 本次数据的作用域（账号/function/客户端版本 + 短指纹）；命中缓存时 cached=true
        scope: out.scope || null,
        cacheScope: out.cacheScope || '',
        cached: out.cached === true,
        // 该区当前缓存里的全部作用域：账号多了以后「谁的表现在被用」一眼可见
        scopes: models.cacheScopes(region),
        // 取不到时如实报错，前端显示错误而不是一张空表
        error: out.error || '',
        fetchedAt: out.fetchedAt || 0,
        // 倍率的单位与来源写清楚：接口给的是相对倍率，不是积分绝对值
        rateNote: '倍率是相对值（接口字段 consumption_rate.rate），实际扣费 = 倍率 × 用量；折扣未命中时按原价扣。',
      });
    },
  },
  {
    // 模型表缓存的作用域清单与命中统计（只读）。用途：排查「为什么又打了一次上游」
    // 与「这个账号的能力表到底取到没有」。默认关的调试面，不含凭证。
    method: 'GET',
    path: '/models/cache',
    handler: async ({ res, req }) => {
      const regionRaw = ((req.url.match(/[?&]region=([^&]*)/) || [])[1] || '').toLowerCase();
      const region = regionRaw === 'intl' ? 'intl' : (regionRaw === 'cn' ? 'cn' : '');
      return sendJSON(res, 200, {
        region: region || 'all',
        scopes: models.cacheScopes(region),
        stats: models.cacheStats(),
        cacheMs: models.CACHE_MS,
        scopeCap: models.SCOPE_CAP,
      });
    },
  },
  {
    // 清缓存（写操作，admin）。下次 fetch 必打上游——「换了会员等级 / 加了账号」后
    // 强制重取用；不清的话最长等一个 CACHE_MS 周期。
    method: 'POST',
    path: '/models/cache/clear',
    handler: async ({ res, body }) => {
      const region = String((body && body.region) || '').toLowerCase();
      const out = models.clearModelCache(region === 'intl' || region === 'cn' ? region : '');
      return sendJSON(res, 200, { ...out, stats: models.cacheStats() });
    },
  },
  {
    // 全部账号的签到状态与额度。不落盘——只读快照，避免刷新动作本身触发签到
    method: 'GET',
    path: '/credits',
    handler: async ({ res, req }) => {
      // 区域过滤（2026-11-03）：国内/国际两个独立视图。**FEFO 快照仍按全量
      // 账号更新**——快照是网关选号的数据源，不分区域；区域视图只过滤
      // 返回的行，不缩窄快照的写入范围（否则国内视图会把国际账号的临期
      // 条目忘干净，反之亦然）
      const { region } = regionFilter([], req.url || '');
      // 并发闸 + 每条超时 + 整体 30s 截止（审计 2026-12-28，#58/#62）：原先
      // 串行遍历全账号、单账号抛错会整页 500、单条上游挂起则整页无限期转圈。
      const { mapLimit, deadline } = require('./bulk');
      const dl = deadline(30000);
      const baseErrorRow = (raw, err) => ({
        id: raw.id,
        nickname: raw.nickname || '',
        uid: raw.uid || '',
        region: raw.region === 'intl' ? 'intl' : 'cn',
        credits: raw.credits == null ? null : raw.credits,
        checkedIn: null, remain: null, limit: null, consumed: null,
        checkinCredits: null, checkinExtra: null,
        payIdentity: null, isFreshman: null, capabilities: null, claimableActivities: [],
        lastCheckin: raw.lastCheckin || null,
        packs: [], packsKnown: false, intlPlan: null,
        error: err,
      });
      const rows = await mapLimit(authStore.findUsable(), 4, async (raw) => {
        const r = await dl.bounded(async () => {
          // 额度/签到状态接口直接用账号里存的 accessToken——先续期一次，
          // 否则 token 过期后本页恒报 "not able to authenticate"（与 /checkin 同根因）
          const a = await checkin.withFreshToken(raw);
          const st = await checkin.status(a);
          const u = await checkin.usage(a);
          // 付费状态 / 套餐身份 / 活动资格（2026-10-31）。**失败不阻断这一行**：
          // 拿不到就如实 null，界面显示「—」而不是编一个 Free。
          const ps = await checkin.payStatus(a).catch(() => ({ ok: false }));
          return {
            id: a.id,
            nickname: a.nickname || '',
            uid: a.uid || '',
            region: a.region === 'intl' ? 'intl' : 'cn',
            credits: a.credits == null ? null : a.credits,
            checkedIn: st.ok ? st.checkedIn : null,
            // 额度接口的实时值。remain/limit 取不到时给 null——
            // 补 0 会被读成「额度用完了」，而真相是没解析到
            remain: u.ok ? u.remain : null,
            limit: u.ok ? u.limit : null,
            consumed: u.ok ? u.consumed : null,
            // 签到可得的额度（不是余额），来自 status 接口
            checkinCredits: st.ok ? st.credits : null,
            checkinExtra: st.ok ? st.extraCredits : null,
            // 套餐档位与能力位（pay_status）。null = 上游没给/查询失败
            payIdentity: ps.ok ? ps.payIdentity : null,
            isFreshman: ps.ok ? ps.isFreshman : null,
            capabilities: ps.ok ? ps.capabilities : null,
            // 活动资格表（只透出 eligible/grantable 的，其余是噪音）。
            // 实测 send_message_reward 带 general_credits=500 且 eligible=true。
            claimableActivities: ps.ok
              ? (ps.activities || []).filter((x) => x.eligible === true || x.grantable === true)
              : [],
            lastCheckin: a.lastCheckin || null,
            // 额度包明细（含各自到期时间）。仪表盘据此回答「哪些积分快过期了」
            // ——签到奖励是一批批到期的，只给总额答不出这个问题。
            packs: u.ok ? (u.packs || []) : [],
            // usage（额度包）查询是否成功。status 成功但 usage 失败时 error
            // 是空的，FEFO 快照要单独识别这种「拿不到包明细」的行
            packsKnown: u.ok,
            // 国际版订阅形态（Free plan 等）：额度是请求数限额，积分口径的
            // remain/limit 恒 null——界面据此显示「按请求数计」而不是 0
            intlPlan: u.ok ? (u.intlPlan || null) : null,
            // error 只表示「这次状态查询失败」。国际版没有签到接口（status
            // 必失败），但 usage 能查到时这不算行级错误——不然国际账号的
            // 卡片永远挂着一块「查询失败」，把「额度已查到」这个事实盖掉
            error: st.ok ? '' : (u.ok ? '' : st.error),
          };
        });
        if (r.ok) return r.value;
        return baseErrorRow(raw, r.timedOut ? '查询超时' : ((r.error && r.error.message) || '查询失败'));
      });
      // 顶部指标卡用。**在这里算而不是 /dashboard**：到期数据要打上游才有，
      // 而 /dashboard 刻意不打（见它的注释），所以汇总跟着 /credits 走。
      const nowMs = Date.now();
      const SOON_MS = 7 * 86400000;
      const expiring = [];
      for (const r of rows) {
        for (const p of (r.packs || [])) {
          // 只算「还有剩余」且「7 天内到期」的包——已用完的包到期不构成损失，
          // 报出来只会制造噪音
          if (!p.expireAt || !(p.remain > 0)) continue;
          if (p.expireAt - nowMs > SOON_MS) continue;
          expiring.push({
            account: r.nickname || r.uid || `账号 ${r.id}`,
            accountId: r.id,
            name: p.name,
            remain: p.remain,
            limit: p.limit,
            expireAt: p.expireAt,
            daysLeft: Math.max(0, Math.ceil((p.expireAt - nowMs) / 86400000)),
          });
        }
      }
      expiring.sort((a, b) => a.expireAt - b.expireAt);
      // 临期快照（FEFO 数据源）：这里本就在构建 7 天窗口的过期明细，顺手
      // 按账号落盘最早到期时刻（src/expiring.js）；快照陈旧则网关退回普通轮询
      const fefoMin = new Map();
      for (const x of expiring) {
        const p = fefoMin.get(x.accountId);
        if (p == null || x.expireAt < p) fefoMin.set(x.accountId, x.expireAt);
      }
      // 额度包查询失败的账号：保留旧条目而不是当成「无临期」——「查不到」
      // 与「查到了且没有临期」是两回事，写空会让 FEFO 在一次网络抖动后
      // 把临期账号忘干净（2026-11-01 设计时定下的口径）
      expiringSnap.update('traework',
        [...fefoMin].map(([accountId, nearest]) => ({ accountId, nearest })),
        { keepIds: rows.filter((r) => !r.packsKnown).map((r) => r.id) });
      // 额度取不到的账号单独计数：它既不算「有效」也不该被当成 0 额度。
      // 国际版订阅账号没有积分口径（remain/limit 恒 null 但 intlPlan 有值）
      // ——算「已知」，不然每次进仪表盘都多一块「查询失败」的假警报
      const known = rows.filter((r) => r.remain !== null || r.limit !== null || r.intlPlan);
      // 区域视图：返回的行 / 汇总 / 临期明细都按该区域收窄（快照已按全量更新）
      const shown = region ? rows.filter((r) => r.region === region) : rows;
      const shownIds = new Set(shown.map((r) => r.id));
      const shownKnown = shown.filter((r) => r.remain !== null || r.limit !== null || r.intlPlan);
      const shownExpiring = region ? expiring.filter((x) => shownIds.has(x.accountId)) : expiring;
      // 积分口径的合计只对**真有 remain 的行**求和：纯订阅视图（国际）没有
      // 积分口径，合计给 null（显示 —）——0.00 会被读成「额度用完了」
      const shownRemainRows = shown.filter((r) => r.remain !== null);
      const shownLimitRows = shown.filter((r) => r.limit !== null);
      return sendJSON(res, 200, {
        count: shown.length,
        region: region || undefined,
        rows: shown,
        summary: {
          total: shown.length,
          // 凭证可用性口径与千问一致（rows 都来自 findUsable，所以这里
          // 等价于「查询没报错」）。留字段是为了两边形状一致。
          valid: shown.filter((r) => !r.error).length,
          checkedIn: shown.filter((r) => r.checkedIn).length,
          unknown: shown.length - shownKnown.length,
          remainTotal: shownRemainRows.length
            ? Number(shownRemainRows.reduce((s, r) => s + (r.remain || 0), 0).toFixed(2))
            : null,
          limitTotal: shownLimitRows.length
            ? Number(shownLimitRows.reduce((s, r) => s + (r.limit || 0), 0).toFixed(2))
            : null,
        },
        // 7 天内到期且还有剩余的额度包。空数组 = 无风险，界面据此显示「暂无」
        expiring: shownExpiring,
        expiringPoints: Number(shownExpiring.reduce((s, x) => s + x.remain, 0).toFixed(4)),
        // FEFO 快照的新鲜度（排障用：网关有没有在按临期优先选号）
        fefo: expiringSnap.info('traework'),
        // 额度预警（调研 P0-3）：只读本轮已查到的 remain，余额未知不参与比较
        warnings: degrade.warningsOf(runtime.Load().degrade, shown),
      });
    },
  },
  {
    /**
     * 账号健康快照 + 今日用量（仪表盘用）。
     *
     * 与 /credits 的分工：/credits 打上游取实时额度（慢，每账号两次请求），
     * 这里是**本地数据**——账号文件 + 归因历史，不打上游。仪表盘每进一次
     * 都要拉，若每次都去上游问一遍，既慢又平白增加被风控的概率。
     * 所以这里给的是「上次落盘的状态 + 本地归因」，界面标清数据来源。
     */
    method: 'GET',
    path: '/dashboard',
    handler: async ({ res, req }) => {
      const { region } = regionFilter([], req.url || '');
      const all = authStore.list().filter((a) => !region || ((a.region || 'cn') === region));
      const now = Date.now();
      const accounts = all.map((a) => {
        // 存活天数：从 createdAt 算到今天。与搭子的「会员剩余天数」语义
        // 不同——这里衡量的是「这个号用了多久」，不是「还能用多久」。
        const daysAlive = a.createdAt
          ? Math.floor((now - a.createdAt) / 86400000) : null;
        return {
          id: a.id,
          name: a.nickname || a.uid || `账号 ${a.id}`,
          uid: a.uid || '',
          region: a.region || 'cn',
          phone: a.phone || '',
          phoneSource: a.phoneSource || '',
          enabled: a.enabled !== false,
          credits: a.credits == null ? null : a.credits,
          daysAlive,
          // 凭证到期（access token 到期能自动续，所以这不是故障信号）
          expiresAt: a.expiresAt || null,
          refreshExpiresAt: a.refreshExpiresAt || null,
          refreshExpired: !!(a.refreshExpiresAt && now >= a.refreshExpiresAt),
          lastCheckin: a.lastCheckin || null,
          checkedInToday: a.lastCheckin
            ? credits.dayKey(a.lastCheckin) === credits.dayKey(now) : false,
          lastError: a.lastError || '',
          refreshTail: a.refreshTail || '',
        };
      });
      const today = credits.todayUsage();
      return sendJSON(res, 200, {
        accounts,
        region: region || undefined,
        summary: {
          total: accounts.length,
          enabled: accounts.filter((a) => a.enabled).length,
          checkedInToday: accounts.filter((a) => a.checkedInToday).length,
          refreshExpired: accounts.filter((a) => a.refreshExpired).length,
          errored: accounts.filter((a) => a.lastError).length,
          creditsTotal: accounts.reduce((s, a) => (a.credits == null ? s : s + a.credits), 0),
        },
        today,
        // 额度上限要打上游才知道，仪表盘不打。这里只报本地能算的消耗，
        // 剩余额度由 /credits 那侧给——两个来源不要混在一张卡里。
        note: '账号状态为本地落盘快照；剩余额度需查「额度」页（会打上游接口）。',
      });
    },
  },
  {
    /**
     * 按天聚合的消耗（仪表盘趋势图）。
     *
     * **成本取相邻 consumed 的差值**，不是 consumed 本身——后者是累计值，
     * 直接按天求和等于把历史总量重复计入每一天。
     */
    method: 'GET',
    path: '/credits/daily',
    handler: async ({ req, res }) => {
      const days = Math.min(90, Math.max(1,
        parseInt((req.url.match(/[?&]days=(\d+)/) || [])[1] || '14', 10) || 14));
      // 区域过滤（2026-11-03）：国内/国际视图各自的趋势曲线
      const raw = safeDecode(((req.url.match(/[?&]region=([^&]*)/) || [])[1] || '')).toLowerCase();
      const region = raw === 'cn' || raw === 'intl' ? raw : '';
      return sendJSON(res, 200, { days, region: region || undefined, rows: credits.dailyUsage(days, region) });
    },
  },
  {
    /** 逐笔消耗明细（按时间倒序），供仪表盘表格 */
    method: 'GET',
    path: '/credits/records',
    handler: async ({ req, res }) => {
      const limit = Math.min(1000, Math.max(1,
        parseInt((req.url.match(/[?&]limit=(\d+)/) || [])[1] || '100', 10) || 100));
      // 区域过滤（2026-11-03）：行自带 region（creditRecords 已按账号回查）
      const raw = safeDecode(((req.url.match(/[?&]region=([^&]*)/) || [])[1] || '')).toLowerCase();
      const region = raw === 'cn' || raw === 'intl' ? raw : '';
      let rows = credits.creditRecords(limit);
      // 「国内」视图包含 region 缺失的历史行（国际版上线前只有国内账号）；
      // 「国际」视图只看明确 intl 的行
      if (region === 'intl') rows = rows.filter((r) => r.region === 'intl');
      else if (region === 'cn') rows = rows.filter((r) => r.region !== 'intl');
      // 汇总只统计本次返回的窗口，且只累加算得出的成本——首条无参照点
      // （cost=null）不计入，界面要写清范围
      const sum = rows.reduce((s, r) => s + (r.cost || 0), 0);
      return sendJSON(res, 200, {
        limit,
        region: region || undefined,
        rows,
        window: {
          cost: Number(sum.toFixed(4)),
          requests: rows.length,
          exact: rows.filter((r) => r.exact).length,
        },
      });
    },
  },
  {
    /**
     * 计费自检探针：按模型发一个小请求，把「实测倍率」与模型表标称值并排
     * 返回——上游静默改路由/倍率的可见性（对齐 Qoder 的同名端点
     * /api/admin/qoder/billing-check）。
     *
     * 数据源与 Qoder 不同：Qoder 的 usage.credits 是上游直给的单请求扣费；
     * TRAE 没有逐笔账单，只能读 usage_summary.consumed_amount 的前后差值。
     * 所以这里快照所有可用账号的 consumed，发探针请求，再轮询差值。
     * 探针消耗真实积分（低倍率模型一次约 0.2~1 credits），由人工触发。
     */
    method: 'GET',
    path: '/billing-check',
    handler: async ({ req, res }) => {
      const model = safeDecode(((req.url.match(/[?&]model=([^&]*)/) || [])[1] || ''))
        .replace(/^traework\//, '').trim();
      if (!model) return sendJSON(res, 400, { ok: false, error: '缺 model 参数（如 ?model=glm-5.2）' });
      // 区域（2026-11-03 国际版）：intl 时选号与标称倍率都按国际模型表走
      const regionRaw = safeDecode(((req.url.match(/[?&]region=([^&]*)/) || [])[1] || '')).toLowerCase();
      const region = regionRaw === 'intl' ? 'intl' : '';
      const billing = require('../../traework/billing');

      // 标称倍率：模型表可用的就取归一化行；取不到如实 null，探针仍然跑
      let expected = null;
      try {
        const r = await models.fetchModels({ region: region || 'cn' });
        const meta = (r.models || []).find((m) => m.id === model) || null;
        expected = billing.expectedRate(meta);
      } catch (e) { /* 表不可用按 null */ }

      const usable = authStore.findUsable();
      if (!usable.length) return sendJSON(res, 200, { ok: false, model, expected, error: '没有可用账号' });

      // 快照所有可用账号：选号交给池，探针事先不知道会用哪个号。
      // 取不到 consumed 的账号不进 map——后面按缺失跳过，不补 0。
      // 并发快照（审计 2026-12-28，#62）：账号多时串行快照会把探针拖到十几秒
      const snapshot = async () => {
        const consumed = new Map();
        const { mapLimit } = require('./bulk');
        const rows = await mapLimit(usable, 4, async (raw) => {
          try {
            const a = await checkin.withFreshToken(raw);
            const u = await checkin.usage(a);
            return (u.ok && u.consumed != null) ? [String(a.id), u.consumed] : null;
          } catch (e) { return null; }
        });
        for (const pair of rows) if (pair) consumed.set(pair[0], pair[1]);
        return consumed;
      };

      const before = await snapshot();
      const reqId = `billcheck_${Date.now().toString(36)}`;
      const startedAt = Date.now();
      let servedId = null;
      let servedName = '';
      let servedAuth = null;
      let turnId = null;
      let tokens = null;
      try {
        const agg = await tw.send({
          model: `traework/${model}`,
          // 让输出足够长：consumed 只有两位小数，几百 token 的输出才能把
          // 量化误差压到可判读的范围内（rate≈0.2 的模型一次约 0.1 积分）
          messages: [{ role: 'user', content: '请从 1 数到 400，每个数字之间用一个空格分隔，只输出数字本身，不要输出任何其他文字。' }],
          max_tokens: 4096,
        }, null, {
          reqId,
          region,
          onAccount: (name, id) => { servedName = name || ''; if (id != null) servedId = id; },
          // 逐轮账单的 turn id（非流式路径在聚合出口上报）
          onTurnId: (tid, auth) => { turnId = tid; servedAuth = auth; },
        });
        const u = (agg && agg.usage) || null;
        if (u) tokens = { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, total: u.total_tokens || 0 };
      } catch (e) {
        return sendJSON(res, 200, { ok: false, model, expected, error: e.message, elapsedMs: Date.now() - startedAt });
      }

      // **优先用逐轮账单**（get_session_usage）：单请求精确扣费，不用等结算，
      // 也不受同账号并发流量干扰。拿不到才退回 consumed 前后差值——
      // 后者是推断口径（量化 + 结算延迟 + 并发都会串账）。
      let source = 'consumed_delta';
      let delta = null;
      let charged = [];
      let singleAccount = false;
      let sessionUsageError = '';
      let last = null;
      if (turnId && servedAuth) {
        const su = await billing.fetchSessionUsage(servedAuth, turnId);
        if (su.ok && su.credits != null) {
          delta = su.credits;
          source = 'session_usage';
        } else {
          sessionUsageError = su.error || '逐轮账单未返回 credits';
        }
      }
      if (source !== 'session_usage') {
        // 结算延迟：consumed 不会在响应返回的瞬间更新。轮询到增量出现为止
        // （4 次尝试共约 8 秒）；仍没有就如实报 null——不把「没测到」编成 0。
        for (let i = 0; i < 4; i++) {
          if (i > 0) await new Promise((r) => setTimeout(r, [1500, 2500, 4000][i - 1]));
          const after = await snapshot();
          last = billing.attributeDelta(before, after, servedId);
          if (last.delta != null && last.delta > 0) break;
          // 别的账号先涨（并发流量）也停——再等只会把对方的消耗卷进来
          if (last.charged.length) break;
        }
        delta = last ? last.delta : null;
        charged = last ? last.charged : [];
        singleAccount = last ? last.singleAccount : false;
      }
      const billed = billing.billedRate(delta, tokens && tokens.total);
      const ratio = billing.ratioOf(billed, expected);
      return sendJSON(res, 200, {
        ok: true,
        model,
        account: servedName || null,
        accountId: servedId,
        expected,
        billed,
        ratio,
        delta,
        tokens,
        // 数据来源：session_usage = 上游单请求账单（精确）；consumed_delta = 前后快照差值（推断）
        source,
        exact: source === 'session_usage',
        turnId,
        charged,
        singleAccount,
        elapsedMs: Date.now() - startedAt,
        warning: delta == null
          ? '请求成功，但未取到本次扣费（逐轮账单无 credits 且 8 秒内未观测到 consumed 增量）；可稍后在逐笔明细里复核'
          : (sessionUsageError ? `逐轮账单不可用（${sessionUsageError}），已退回过 consumed 差值口径` : ''),
        note: 'source=session_usage 时 delta 是上游单请求扣费（get_session_usage），exact=true；'
          + 'source=consumed_delta 时是前后快照差值（推断口径，受结算延迟/并发影响）。'
          + '倍率 = delta ÷ (total_tokens/1000)，标称取模型表 consumption_rate（命中会员折扣取折后价）。'
          + '偏差可能来自：量化、并发请求，或上游静默改路由——结合模型页标称值人工判读。',
      });
    },
  },
  {
    // 手动签到：幂等，已签的自动跳过
    method: 'POST',
    path: '/checkin',
    handler: async ({ res, body }) => {
      const id = body && body.id;
      // 批量签到按区域：国内/国际两套账号不通用，不能跨区签
      const regionRaw = String((body && body.region) || '').toLowerCase();
      const region = regionRaw === 'cn' || regionRaw === 'intl' ? regionRaw : '';
      const { regionOfAccount } = require('../../account-region');
      const list = id
        ? [authStore.get(id)].filter(Boolean)
        : authStore.findUsable().filter((a) => !region || regionOfAccount('traework', a) === region);
      if (!list.length) return sendJSON(res, 200, { ok: false, error: '没有可用账号' });
      // 并发闸 + 逐条兜底（审计 2026-12-28，#59/#62）：原先串行、单条抛错会中断
      // 整批。现在每号独立 try/catch，失败行如实带 error，其余照签。
      const { mapLimit, deadline } = require('./bulk');
      const dl = deadline(60000);
      const out = await mapLimit(list, 4, async (a) => {
        const r = await dl.bounded(() => checkin.checkinAndSave(a, authStore));
        if (r.ok) return { id: a.id, nickname: a.nickname || a.uid || '', ...r.value };
        return { id: a.id, nickname: a.nickname || a.uid || '', ok: false, error: r.timedOut ? '签到超时' : ((r.error && r.error.message) || '签到失败') };
      });
      // 审计（Q4）：签到是真实获取积分的动作，成败都留痕
      const okCount = out.filter((r) => r.ok).length;
      try { require('../auth').audit('admin', 'traework_checkin', id || 'all', `${okCount}/${out.length}`); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, { ok: true, results: out });
    },
  },
  {
    // 手动领活动/权益（commercial activities）。与签到同形：幂等、可重跑——
    // 已领过的活动上游回 granted=true + grantable=false，「现在领不到」的
    // （9069/9090/9070）如实标 pending 不算失败，所以这个端点可以随便点。
    // 结果明细在 notes 里逐条给出（claimed/granted/pending/error）。
    method: 'POST',
    path: '/claim-activities',
    handler: async ({ res, body }) => {
      const id = body && body.id;
      const list = id ? [authStore.get(id)].filter(Boolean) : authStore.findUsable();
      if (!list.length) return sendJSON(res, 200, { ok: false, error: '没有可用账号' });
      const out = [];
      for (const a of list) {
        const r = await checkin.claimActivitiesAndSave(a, authStore);
        out.push({ id: a.id, nickname: a.nickname || a.uid || '', ...r });
      }
      const okCount = out.filter((r) => r.ok).length;
      try { require('../auth').audit('admin', 'traework_claim_activities', id || 'all', `${okCount}/${out.length}`); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, { ok: true, results: out });
    },
  },
  {
    // 9074 诊断：查上游认为本账号绑定的设备与登录态（不打对话/签到）。
    // deviceMatch=false 时 rotateDevice 大概率能修；true 时 9074 另有原因，
    // 别再瞎轮换设备。DeviceBindStatus 语义未公开，原样透出。
    method: 'POST',
    path: '/check-login',
    handler: async ({ res, body }) => {
      const a = authStore.get((body && body.id) || '');
      if (!a) return sendJSON(res, 200, { ok: false, error: '账号不存在' });
      const b = await checkin.withFreshToken(a);
      const auth = require('../../traework/auth');
      const r = await auth.checkLogin(b);
      try { require('../auth').audit('admin', 'traework_check_login', a.id, r.ok ? JSON.stringify({ isLogin: r.isLogin, deviceMatch: r.deviceMatch }) : String(r.error).slice(0, 80)); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, r);
    },
  },
  {
    // 生成一次登录所需的设备标识 + 授权链接。
    // 前端拿到后开浏览器；用户把回调地址粘回来，再调 /login/callback。
    //
    // **重登已有账号时必须复用它的旧指纹**（body.accountId）。设备标识一旦
    // 参与登录就与账号绑定，换成新的等于「换设备」——TRAE 按设备限流，
    // 而且新指纹的 deviceId 未必是 15 位派生数字（`ensureDevice` 事后会改，
    // 那是补救不是正途）。2026-10-29 实测：账号 1 的 deviceId 是
    // `684948195320048`（15 位），而 `newDeviceIds()` 产的是 32 位 hex。
    method: 'POST',
    path: '/login/url',
    handler: async ({ res, body }) => {
      const wantId = body && body.accountId;
      const region = (body && body.region === 'intl') ? 'intl' : 'cn';
      const existing = wantId ? authStore.get(wantId) : null;
      let ids;
      let reused = false;
      if (existing && existing.deviceId && existing.machineId) {
        ids = { deviceId: existing.deviceId, machineId: existing.machineId };
        reused = true;
      } else {
        ids = login.newDeviceIds();
      }
      return sendJSON(res, 200, {
        ok: true,
        // 国际版走 www.trae.ai 的授权页（2026-11-03），账号与国内不通用
        region,
        url: login.buildAuthUrl(ids, region),
        deviceId: ids.deviceId,
        machineId: ids.machineId,
        // 复用旧指纹时前端要提示「这是重登，不会换设备」
        reuseDevice: reused,
        accountId: existing ? existing.id : null,
        hint: '浏览器登录后跳到 127.0.0.1:18080（打不开是正常的），复制地址栏完整 URL。',
      });
    },
  },
  {
    method: 'POST',
    path: '/login/callback',
    handler: async ({ res, body }) => {
      const cb = body && body.callback;
      const deviceId = body && body.deviceId;
      const machineId = body && body.machineId;
      if (!cb) return sendJSON(res, 400, { error: '缺少 callback' });
      if (!deviceId || !machineId) {
        return sendJSON(res, 400, { error: '缺少 deviceId / machineId（需先调 /login/url 拿到）' });
      }
      const parsed = login.parseCallback(cb);
      if (!parsed.refreshToken) {
        return sendJSON(res, 400, { error: '回调里没有 refreshToken，检查是否粘了完整地址' });
      }
      // host 白名单（审计 2026-12-28，admin-verified #54）：回调自带 host 会被
      // 当作换票目标、往里 POST refreshToken——域外主机直接 400，不回退猜测。
      // exchangeAndSave 内部还有一道同样的校验（纵深防御）。
      const cleanHost = require('../../traework/constants').sanitizeOAuthHost(parsed.host);
      if (cleanHost === null) {
        return sendJSON(res, 400, { error: '回调 host 不在允许的 TRAE 域白名单内，请检查粘贴的回调地址' });
      }
      const r = await login.exchangeAndSave({
        refreshToken: parsed.refreshToken,
        deviceId, machineId,
        uid: parsed.uid, nickname: parsed.nickname,
        // 回调自带的账号域主机（国际版实测 api-sg-central.trae.ai，按账号
        // 落点给）——换票与后续续期都必须打它，不能猜
        host: cleanHost,
        // 区域与 /login/url 同源：回调本身不携带区域信息，必须由调用方显式给
        region: (body && body.region === 'intl') ? 'intl' : 'cn',
      });
      if (!r.ok) return sendJSON(res, 200, { ok: false, error: r.error });
      // 审计（Q4）：callback 成功即凭据（refresh token）落盘的时刻
      try { require('../auth').audit('admin', 'traework_login', (r.account && r.account.id) || '', '凭据落盘'); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, { ok: true, account: r.account });
    },
  },
  {
    /**
     * 发起「回环登录」会话（2026-11-16 调研 P0-2a）。
     *
     * 与 `/login/url` 的区别：这条会在 127.0.0.1 起一个临时监听，官方授权页
     * 自己跳回来，回调直接接住并换票入库——用户不用再抄那条长 URL。
     * 浏览器与网关不在同一台机器 / 网关在容器里时用 `/login/complete` 粘贴。
     * `/login/url` + `/login/callback` 的老路径**原样保留**（同一条换票逻辑）。
     */
    method: 'POST',
    path: '/login/start',
    handler: async ({ res, body }) => {
      const region = (body && body.region === 'intl') ? 'intl' : 'cn';
      const wantId = body && body.accountId;
      const existing = wantId ? authStore.get(wantId) : null;
      let ids;
      let reused = false;
      if (existing && existing.deviceId && existing.machineId) {
        ids = { deviceId: existing.deviceId, machineId: existing.machineId };
        reused = true;
      } else {
        ids = login.newDeviceIds();
      }
      let sess;
      try {
        sess = await loginBroker.start({
          context: { region, deviceId: ids.deviceId, machineId: ids.machineId, accountId: existing ? existing.id : null },
          onCallback: exchangeFromBroker,
        });
      } catch (e) {
        // 端口占用等：如实报错并给出可执行的办法，**不静默退回**手动粘贴——
        // 前端会把这个 message 显示出来（用户可自己选择继续用手动路径）
        return sendJSON(res, 503, { ok: false, error: e.message, fallback: '/login/url' });
      }
      return sendJSON(res, 200, {
        ok: true,
        region,
        sessionId: sess.sessionId,
        // 授权页 + 本次 state（= 上游 login_trace_id）+ 回环地址，三者必须成套
        url: login.buildAuthUrl(ids, region, { trace: sess.state, redirect: sess.redirect }),
        redirect: sess.redirect,
        expiresAt: sess.expiresAt,
        intervalMs: 1500,
        deviceId: ids.deviceId,
        machineId: ids.machineId,
        reuseDevice: reused,
        accountId: existing ? existing.id : null,
        hint: '在浏览器里完成登录，回调会被本机接住；若浏览器与网关不在同一台机器，请改用「粘贴回调」。',
      });
    },
  },
  {
    // 回环登录的状态（只读，给前端轮询）。**不返回任何凭证**。
    method: 'GET',
    path: '/login/status',
    handler: async ({ res, req }) => {
      const sid = safeDecode(((req.url.match(/[?&]sessionId=([^&]*)/) || [])[1] || ''));
      if (!sid) return sendJSON(res, 400, { error: '缺少 sessionId' });
      return sendJSON(res, 200, loginBroker.status(sid));
    },
  },
  {
    // 取消回环登录（关掉监听，会话作废）
    method: 'POST',
    path: '/login/cancel',
    handler: async ({ res, body }) => {
      const sid = body && body.sessionId;
      const out = loginBroker.cancel(sid);
      return sendJSON(res, out.ok ? 200 : 404, out);
    },
  },
  {
    /**
     * 手动粘贴回调（浏览器与网关不同机 / 容器部署 / 回环端口起不来时的退路）。
     * 与 `/login/callback` 的区别：会话里已经带着 deviceId/machineId/region，
     * 前端不必再自己记住它们；且走同一条单次消费 + state 校验。
     */
    method: 'POST',
    path: '/login/complete',
    handler: async ({ res, body }) => {
      const sid = body && body.sessionId;
      const cb = body && body.callback;
      if (!sid) return sendJSON(res, 400, { error: '缺少 sessionId（需先调 /login/start）' });
      const out = await loginBroker.complete(sid, cb, exchangeFromBroker);
      if (!out.ok) {
        // 403/409/410 是**状态码**语义（state 不匹配 / 已用过 / 已过期），透传
        return sendJSON(res, out.status && out.status >= 400 ? out.status : 200, { ok: false, error: out.error });
      }
      return sendJSON(res, 200, { ok: true, account: out.account });
    },
  },
  {
    /**
     * 今日补签（2026-11-16 调研 P1-8）。
     *
     * 为什么不复用 `/checkin`：那条是「现在就给这些账号签一次」，**不回答
     * 『今天还差谁』**。这里先用账本 + `lastCheckin` 算出真实的缺口，再只对
     * 缺口账号跑既有幂等签到——既省上游请求，也让界面能显示「为什么它被跳过」。
     *
     * `dryRun: true` 只预览不动手（默认预览，因为这是会在上游产生动作的接口）。
     */
    method: 'POST',
    path: '/checkin/makeup',
    handler: async ({ res, body }) => {
      const dryRun = !(body && body.dryRun === false);   // 缺省预览
      const ids = Array.isArray(body && body.ids) ? body.ids.map(Number).filter(Number.isFinite) : [];
      let rows = [];
      try { rows = checkinLedger.rowsInRange({ channel: 'traework' }); } catch (e) { rows = []; }
      // 补签按区域视图：国际版没有签到接口，国内视图点补签时不能把 intl
      // 账号一起算进来（会出现「待补 N 个」但名单里全是看不见的国际号）。
      const regionRaw = String((body && body.region) || '').toLowerCase();
      const region = regionRaw === 'cn' || regionRaw === 'intl' ? regionRaw : '';
      const { regionOfAccount } = require('../../account-region');
      const accts = authStore.list().filter((a) => !region || regionOfAccount('traework', a) === region);
      // 点名补签的 ids 也只收当前区域内的账号（防旧弹窗/手搓请求跨区）
      const allow = new Set(accts.map((a) => a.id));
      const scopedIds = ids.filter((id) => allow.has(id));
      const p = makeup.plan({ accounts: accts, rows, ids: scopedIds });
      if (dryRun || !p.due.length) {
        return sendJSON(res, 200, { ok: true, dryRun, ...p, ran: [] });
      }
      const ran = [];
      for (let i = 0; i < p.due.length; i += 1) {
        const d = p.due[i];
        const a = authStore.get(d.id);
        if (!a) { ran.push({ id: d.id, name: d.name, ok: false, error: '账号不存在' }); continue; }
        try {
          const r = await checkin.checkinAndSave(a, authStore, { respectBackoff: true });
          ran.push({
            id: d.id, name: d.name, ok: !!r.ok, already: !!r.already,
            gained: r.gained == null ? null : r.gained, error: r.error || '',
          });
        } catch (e) {
          ran.push({ id: d.id, name: d.name, ok: false, error: e.message });
        }
        // 与 task-scheduler 同口径的账号间隔：并发打同一个上游更容易被识别
        if (i < p.due.length - 1) await new Promise((r2) => setTimeout(r2, 2000));
      }
      return sendJSON(res, 200, {
        ok: true, dryRun: false, ...p, ran,
        summary: {
          due: p.due.length,
          ok: ran.filter((x) => x.ok).length,
          already: ran.filter((x) => x.already).length,
          failed: ran.filter((x) => !x.ok).length,
        },
      });
    },
  },
  {
    // 回填手机号。
    //
    // TRAE 的 GetUserInfo 已 401，拿不到官方身份字段，昵称是唯一线索。
    // 但「昵称 = 用户 + 手机号」这个假设**实测不成立**（本机这个号是
    // 「用户23062830688」，以 2 开头，不是手机号），所以这里只在昵称
    // 严格匹配标准手机号时才填，抽不到就不给——不猜、不凑。
    //
    // 这条**不发任何网络请求**，只重扫一遍已有的 nickname。
    method: 'POST',
    path: '/accounts/refresh-phone',
    handler: async ({ res, body }) => {
      const id = body && body.id;
      const list = id ? [authStore.get(id)].filter(Boolean) : authStore.findUsable();
      if (!list.length) return sendJSON(res, 200, { ok: false, error: '没有可用账号' });
      const out = [];
      for (const a of list) {
        const p = authStore.phoneFromNickname(a.nickname);
        if (p) {
          authStore.patch(a.id, { phone: p, phoneSource: 'inferred-nickname' });
          out.push({ id: a.id, name: a.nickname || '', ok: true, phone: authStore.maskPhone(p) });
        } else {
          out.push({
            id: a.id, name: a.nickname || '', ok: false,
            error: '昵称不是「用户+手机号」格式，无法推断',
          });
        }
      }
      // 审计（Q4）：phone 字段落进凭据文件，改了什么留痕
      const filled = out.filter((r) => r.ok).length;
      try { require('../auth').audit('admin', 'traework_phone_refresh', id || 'all', `${filled}/${out.length}`); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, {
        ok: true, results: out,
        // 如实说明：TRAE 侧拿不到官方手机号，能填上纯属昵称恰好合格式
        note: 'TRAE Work 无官方手机号接口（GetUserInfo 已 401）。仅当昵称形如「用户13800138000」时才能取到，否则显示「手机号未知」。',
      });
    },
  },
  {
    // 批量凭证运维（调研 P2-14）：多选 → 批量签到 / 探活 / 暂停 / 恢复 / 导出。
    // 逐条隔离，单条失败不影响其余；「恢复」默认保留上游冷却，force 才清。
    // **路由必须先于 /accounts/:id 类动态段注册**——router.find 按顺序匹配，
    // 动态段会把 '/accounts/batch' 当成一个账号 id 吞掉。
    method: 'POST',
    path: '/accounts/batch',
    handler: async ({ res, body, user }) => {
      const payload = body || {};
      const out = await batch.runBatch({
        ids: payload.ids, action: payload.action, options: payload.options || {},
        io: {
          get: (id) => authStore.get(id),
          patch: (id, fields) => authStore.patch(id, fields),
          revive: (id) => require('../../pool').pool.revive(require('../../channel-pool').uidOf('traework', id)),
          probe: async (a) => {
            const fresh = await checkin.withFreshToken(a);
            const st = await authStore.checkLogin(fresh);
            return { ok: !!st.ok, error: st.error || (st.isLogin ? '' : '上游未确认登录态'), detail: st.ok ? { isLogin: st.isLogin, deviceMatch: st.deviceMatch } : null };
          },
          checkin: async (a) => checkin.checkinAndSave(a, authStore),
        },
      });
      try { require('../auth').audit(user && user.username, 'traework_accounts_batch', payload.action || '', `${out.succeeded || 0}/${out.total || 0}`); }
      catch (e) { /* 审计失败不影响批量结果 */ }
      return sendJSON(res, out.ok ? 200 : 400, out);
    },
  },
  {
    // 单账号人工恢复（2026-11-16 P0-3）。清冷却 / 熔断 / 401 防误杀计数 / 禁用标记，
    // 并清掉账号上挂的 lastError。
    //
    // 与批量 `resume` 的区别（刻意不同语义，别合并）：
    //   · 批量恢复**默认保留**上游冷却（force 才清）——防手滑把刚被上游拒掉的号
    //     整批放出来，那是「一次点击制造一次冲击」；
    //   · 这条**总是**清——人工逐个点下去的语义就是「我确认这个号现在可用」。
    method: 'POST',
    path: '/accounts/:id/recover',
    handler: async ({ res, params }) => {
      const id = Number(params[0]);
      const a = Number.isFinite(id) ? authStore.get(id) : null;
      if (!a) return sendJSON(res, 404, { error: '账号不存在' });
      const channelPool = require('../../channel-pool');
      const uid = channelPool.uidOf('traework', id);
      // 恢复前的可用性快照：让「恢复到底解掉了什么」可核对（冷却剩余/熔断/禁用）
      let before = null;
      try { before = channelPool.availability('traework', [a], {}); } catch (e) { before = null; }
      const revived = require('../../pool').pool.revive(uid);
      let clearedLastError = false;
      try {
        if (a.lastError) { authStore.patch(id, { lastError: '' }); clearedLastError = true; }
      } catch (e) { /* 清标记失败不影响恢复结果 */ }
      return sendJSON(res, 200, { ok: true, id, revived: !!revived, clearedLastError, before });
    },
  },
  {
    method: 'DELETE',
    path: '/accounts/:id',
    handler: async ({ res, params }) => {
      // 批次十六：删除 = 移入回收站（30 天可恢复）；永久删除走 DELETE /trash/:key
      const r = require('../trash').trashAccount('traework', params[0]);
      if (!r.ok) return sendJSON(res, 404, { error: r.error });
      try { require('../auth').audit('admin', 'traework_account_delete', params[0]); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, { ok: true, trashed: true, name: r.name });
    },
  },
  {
    method: 'PATCH',
    path: '/accounts/:id',
    handler: async ({ res, params, body }) => {
      const fields = {};
      if (body && body.enabled !== undefined) fields.enabled = !!body.enabled;
      // 模型请求开关（调研 P0-4）：只拦新对话，签到/额度/状态刷新照常
      if (body && body.modelEnabled !== undefined) fields.modelEnabled = !!body.modelEnabled;
      // 手动改昵称：上游 `GetUserInfo` 需要登录会话票据（我们只存了 access
      // token，实测恒返回 20310「未登录」），所以平台上的新名字**取不到**。
      // 重登时回调里的 ScreenName 才是唯一来源，但它可能是注册默认名。
      // 因此留一个手动入口，让用户自己把显示名改对。
      if (body && body.nickname !== undefined) {
        const n = String(body.nickname || '').trim();
        if (!n) return sendJSON(res, 400, { error: 'nickname 不能为空' });
        fields.nickname = n;
      }
      const a = authStore.patch(params[0], fields);
      if (!a) return sendJSON(res, 404, { error: '账号不存在' });
      try { require('../auth').audit('admin', 'traework_account_patch', params[0], JSON.stringify(fields)); } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, 200, { ok: true, account: authStore.list().find((x) => x.id === a.id) });
    },
  },
  {
    // 从上游同步昵称（重登之后的兜底）。上游取不到时如实返回 ok:false，
    // **不会把已有昵称清空**——见 auth.syncNickname 的注释。
    method: 'POST',
    path: '/accounts/:id/sync-nickname',
    handler: async ({ res, params }) => {
      const a = authStore.get(params[0]);
      if (!a) return sendJSON(res, 404, { error: '账号不存在' });
      const r = await authStore.syncNickname(a);
      if (r.changed) {
        try { require('../auth').audit('admin', 'traework_nickname_sync', params[0], r.nickname); } catch (e) { /* 忽略 */ }
      }
      return sendJSON(res, 200, { ok: r.ok, changed: r.changed, nickname: r.nickname, error: r.error, account: authStore.list().find((x) => x.id === a.id) });
    },
  },
];

module.exports = { routes };
