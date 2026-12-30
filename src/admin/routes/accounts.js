// src/admin/routes/accounts.js - 网页端账号管理（多账号签到 / 抽奖 / 积分）
const crypto = require('crypto');
const accounts = require('../../accounts');
const web = require('../../dumate-web');
const loginBrowser = require('../../login-browser');
const webPool = require('../../web-pool');
const accountPool = require('../../pool').pool;
const taskRunner = require('../../task-runner');
const taskScheduler = require('../../task-scheduler');
const rewards = require('../../dumate-rewards');
const rewardLedger = require('../../reward-ledger');
const records = require('../../records');
const taskCaps = require('../../task-caps');
const ledger = require('../../checkin-ledger');
const pointsAgg = require('../../points-agg');
// 临期积分快照（FEFO 数据源）：写方在 /web-accounts，读方在 web-pool.js
const expiringSnap = require('../../expiring');
// 余额变动流水（施工包 C）：签到与手动刷新查到的余额都在这里留痕
const balanceHist = require('../../balance-hist');
const timeValue = require('../../time-value');
const { sendJSON } = require('../router');
const { safeDecode } = require('../qs');

// 登录链接。百度 SSO 的登录页，登录后 cookie 落在 .baidu.com 域，
// 正是调 console/dumate 接口需要的。
const LOGIN_URL = 'https://login.bce.baidu.com/?redirect=' +
  encodeURIComponent('https://www.dumate.cn/app');

// 逐账号的完整明细只放在内存里缓存：额度包常有上百个，写回
// web-accounts.json 会让账号文件无谓膨胀，而它每次账号操作都要读写。
// 磁盘上仍只落 left/total/used 摘要（accounts.js 自己管）。
const DETAIL_CACHE_TTL_MS = 60 * 1000;
const detailCache = new Map();

/**
 * 从上游补回账号的真实昵称与 uid（**幂等，已有昵称时不打上游**）。
 *
 * 为什么需要它：`nickname` 早先只在**浏览器登录**那条路径（`/login/poll`）回填，
 * 而手动粘贴 cookie 添加的账号走 `POST /web-accounts`，那条路径从不写 nickname
 * ——于是这些账号的显示名永久停在 `create()` 生成的占位名「账号 N」，
 * 即使上游明明返回了「张三」。界面上就是「为什么显示账号 1 而不是用户名」。
 *
 * 修法是**自愈而不是一次性迁移**：任何一次触达上游的路径顺手补一次，
 * 已经补过的直接返回，不打上游。这样不用写迁移脚本，老账号也会在
 * 下次签到/刷新状态时自动补上。
 *
 * 只补 `nickname` 与 `uid` 两个**上游权威字段**，不动用户自己填的 `name`
 * ——`name` 是用户可见可改的标签，覆盖它等于替用户做决定。
 *
 * 三层保护，缺一不可（都针对「这是个读路径，不能拖慢主流程」）：
 *   1. **负缓存**：取不到昵称的账号在 TTL 内不重试。桌面凭证失效的账号
 *      永远取不到昵称，没有这层的话每次进仪表盘都要为它白等一次超时。
 *   2. **并发去重**：同一账号的并发请求只打一次上游（仪表盘 + 积分明细
 *      可能同时开火）。
 *   3. **显式超时**：`userInfo` 自身超时 20s，而前端 axios 是 30s——几个
 *      失效账号叠加就能把整页拖垮。这里压到 8s，失败即走负缓存。
 *
 * @returns {Promise<string>} 补到的昵称；取不到时返回已有的（可能为 ''）
 */
const NICK_FAIL_TTL_MS = 10 * 60 * 1000;
const NICK_TIMEOUT_MS = 8000;
// 最近一次补昵称失败的时刻（按账号 id）。TTL 内不重试
const nickFailAt = new Map();
// 正在飞的补昵称请求（按账号 id），并发去重
const nickInflight = new Map();
// 正在飞的签到请求（按账号 id）：点击/一键/自动任务可能并发，只发一次
// POST /points/loginBonus，其余调用复用同一个 Promise（2026-12-17 P0-5）。
const checkinInflight = new Map();
// 正在飞的每日奖励领取（按账号 + 奖励种类）：单号点击/一键领取并发时共享
// 一次上游调用——否则两次并发领取会各打一次 claim，靠上游幂等兜底是拿
// 用户账号试错（与签到 checkinInflight 同一条纪律，2026-12-29 P47）。
const rewardsInflight = new Map();

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

/**
 * 给 /health 补上 accounts_ready / accounts_total。
 *
 * 主网关（9080）的 /health 只报通道级 ready，不报账号数——那是已废弃的
 * 9084（web-gateway.js）专有字段。但界面要显示「可用 N / 共 M」，所以这里
 * 用本地池状态补齐。网关没响应（health 为 null）时也要给，否则界面会显示
 * 「0 / 0」而不是「网关未启动」。
 */
function withPoolCounts(health, poolState) {
  const entries = (poolState && poolState.entries) || [];
  const counts = {
    accounts_total: entries.length,
    // 「可用」= 参与轮询且不在冷却（与 web-gateway.js 的 /health 同口径）
    accounts_ready: entries.filter((a) => a.enabled !== false && !a.cooling && a.state !== 'disabled' && a.state !== 'paused').length,
  };
  return Object.assign({}, health || {}, counts);
}

async function backfillNickname(account) {
  if (!account) return '';
  if (account.nickname) return account.nickname;
  const id = account.id;
  const failedAt = nickFailAt.get(id);
  if (failedAt && Date.now() - failedAt < NICK_FAIL_TTL_MS) return account.nickname || '';
  const flying = nickInflight.get(id);
  if (flying) return flying;

  const task = (async () => {
    try {
      // 出站代理（E 包收口补点）：与对话同出口；失败走 catch 不影响主流程
      const agent = web.agentFor(account);
      const info = await withTimeout(web.api.userInfo(account.cookie, { agent }), NICK_TIMEOUT_MS);
      if (!info || !info.ok || !info.nickname) {
        nickFailAt.set(id, Date.now());
        return account.nickname || '';
      }
      // 防串号（2026-12-17 P1-2）：user/info 返回的 bceAccountId 与账号记录
      // 已有 uid 不一致时，说明这份 cookie 属于另一个账号——不覆盖昵称/uid，
      // 如实记一笔错误供排查（下次触发再判）。
      // 存量记录的 uid 可能是旧版 userInfo 的 userId（UUID）而非 bceAccountId：
      // 以 cookie 的 bce-login-accountid（与 user/info.bceAccountId 同值）为准，
      // 不一致时把 uid 迁移成权威值；只有 cookie 身份也对不上才判串号。
      const cookieUid = accounts.cookieSummary(account.cookie).account_id;
      const knownUid = cookieUid || account.uid;
      const mismatch = knownUid && info.uid && String(knownUid) !== String(info.uid);
      if (mismatch) {
        nickFailAt.set(id, Date.now());
        try {
          accounts.patchInternal(id, {
            last_error: `cookie 身份不一致（记录 uid=${account.uid}，user/info=${info.uid}）`,
          });
        } catch (e) { /* 标记失败不影响主流程 */ }
        return account.nickname || '';
      }
      // 302 + Set-Cookie 轮换（P1-2）：user/info 合并出新 cookie 时写回账号
      // 记录（update 内的身份校验仍生效：uid 不一致会被拒）。
      if (info.cookie && info.cookie !== account.cookie) {
        try { accounts.update(id, { cookie: info.cookie }); } catch (e) { /* 轮换写回失败不影响补昵称 */ }
      }
      accounts.patchInternal(id, {
        nickname: info.nickname,
        ...(info.uid ? { uid: info.uid } : {}),
      });
      nickFailAt.delete(id);
      return info.nickname;
    } catch (e) {
      // 补昵称失败绝不能影响主流程（签到、查积分都不该因此中断）
      nickFailAt.set(id, Date.now());
      return account.nickname || '';
    } finally {
      nickInflight.delete(id);
    }
  })();
  nickInflight.set(id, task);
  return task;
}

/**
 * 批量补昵称，**只对启用且昵称为空的账号**打上游。
 *
 * 抽出来是因为挂载点不止一处（仪表盘、账号详情、积分明细），
 * 各写一遍必然漏掉某个保护。禁用账号不必补——它不参与任何操作。
 */
async function backfillAll(list) {
  const need = (list || []).filter((a) => a && a.enabled !== false && !a.nickname);
  if (!need.length) return;
  // 并发上限（审计 2026-12-28，#38）：补昵称也打上游，账号多时全量并发会触发风控。
  const { mapLimit } = require('./bulk');
  await mapLimit(need, 4, (a) => backfillNickname(a).catch(() => null));
}

// 服务端自动发放的登录奖励，补记到操作流里。
//
// 为什么需要它：实测 login_bonus 的 granted_at 是当天 00:00:00，服务端按天
// 自动发，不依赖任何签到调用。于是每次点签到都命中 already，「签到成功 +500」
// 这条记录永远不出现——但 500 是真到账了，只是没进操作记录，于是看起来像
// 「签到从来没给过分」。
//
// 数据取自 quota_overview 的额度包本身（真实发放记录），不是估算，
// 也不冒充签到结果：type 记 'grant'、result 记 'auto_login_bonus'，
// 与「本系统主动做的动作」区分开。
async function recordAutoGrant(account, beforeSnapshot) {
  try {
    // 出站代理（E 包收口补点）：配置非法走 catch 返 null（少记一笔，不直连）
    const agent = web.agentFor(account);
    const r = await web.api.quotaOverview(account.cookie, { agent });
    if (!r.ok) return null;

    // 只认今天发的登录奖励：历史包也在 packages 里，全取会把过去每天
    // 都补一遍，造成重复记录
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const today = dayStart.getTime();
    const pkg = (r.packages || []).find(
      (p) => p.source === 'login_bonus' && p.granted_at && p.granted_at >= today,
    );
    if (!pkg || !(pkg.total > 0)) return null;

    // 先探测再写：同一天可能被点很多次签到（实测一天点过 4 次），
    // 每次都补会刷出一堆重复行，看不出「这天就发了一次」
    if (alreadyRecordedGrant(account.id, pkg.granted_at)) return null;

    const amount = pkg.total;
    const before = beforeSnapshot ? beforeSnapshot.left : null;
    // 发放前余额推不出来（发放发生在我们第一次观测之前），所以只给
    // 发放后的真实余额和金额，不反推 before——编一个 before 出来
    // 就是伪造数据。
    const after = r.left;

    records.append({
      type: 'grant',
      account_id: account.id,
      account: accounts.displayName(account),
      ok: true,
      result: 'auto_login_bonus',
      source: pkg.source,
      // 发放时刻用包自己的 granted_at，不是「我们查到的时刻」：
      // 记录要反映真实发生时间，否则会显示成「点签到才发的」
      granted_at: pkg.granted_at,
      points_delta: amount,
      points_before: null,
      points_after: after,
      note: '服务端自动发放，非本系统触发',
    });
    return { amount, granted_at: pkg.granted_at };
  } catch (e) {
    // 补记录失败不影响签到本身
    return null;
  }
}

// 同一天只补一次：签到可能被点很多次（实测一天点过 4 次），
// 每次都补会刷出一堆重复行，看不出「这天就发了一次」。
function alreadyRecordedGrant(accountId, grantedAt) {
  const { rows } = records.read({ limit: 0, type: 'grant' });
  return rows.some(
    (r) => Number(r.account_id) === Number(accountId) && r.granted_at === grantedAt,
  );
}

// 签到结果写回账号记录。抽出来单独一个函数是因为「一键签到」和
// 「单账号签到」两条路径都要用，且都要在失败时记下原因。
//
// 2026-12-17 P0-5：同一账号的并发签到（手点/一键/自动任务）共享一次调用——
// 两次 loginBonusInfo(false) 同时通过后各发一次 POST 是拿用户账号试错。
function doCheckin(account) {
  const id = account && account.id;
  if (id == null) return doCheckinOnce(account);
  if (checkinInflight.has(id)) return checkinInflight.get(id);
  const task = doCheckinOnce(account).finally(() => {
    if (checkinInflight.get(id) === task) checkinInflight.delete(id);
  });
  checkinInflight.set(id, task);
  return task;
}

/**
 * 双端签到的单端流程（2026-12-29 P45）。
 *
 * 搭子签到现在**两端各出结果**：网页端（dumate.baidu.com，社区口径约 200 分）
 * 与 PC 端（console.bce.baidu.com，约 300 分）；一端失败不连累另一端
 * （两端各自 GET → POST → GET，互不影响）。社区口径两端独立各领一次，
 * 本仓真机观察（2026-12-29）是服务端 00:00 自动发 500、两端 has_issued 同为 true
 * （详见 docs/LANDING-2026-12-29-P45.md）——实现按两端分开尝试，幂等无害。
 *
 * 单端流程：GET loginBonusInfo → 已领（has_issued）则 done、不打发放接口；
 * 未领则 POST claim → **严格回读**（hasIssued=true 且 totalPoints 有正差额）
 * 才算 claimed。积分按 **totalPoints 差额**记实际所得——双端共享同一份
 * totalPoints，窗口只包住本端 claim，差额即本端所得。网页端保留原有余额
 * 快照口径（活动记录的 points_delta/before/after 与 balance-hist 观测），
 * PC 端只按 totalPoints 记账。
 *
 * 410105 版本闸门（issue #30/#34）两端同口径：业务码与可操作提示一并带出。
 */
async function checkinEnd(account, end, agent) {
  const isWeb = end === 'web';
  const info = isWeb
    ? await web.api.loginBonusInfo(account.cookie, { agent })
    : await web.api.pcLoginBonusInfo(account.cookie, { agent, account });
  if (!info.ok) {
    return { end, state: 'failed', points: null, error: info.error, error_code: null, info: null };
  }

  // 已领就不再打上游：签到接口本身幂等，但重复调用没有意义，
  // 而且会让「今天是否签到成功」这件事难以判断
  if (info.has_issued) {
    // 已签到的分支：这端没触发任何发放，所以不放 delta=0。
    // 0 会被读成「测过了、这次没给分」，而真相是「压根没打发放接口、无从测量」——
    // 与 pointsDelta 的约定一致（测不到返回 null，不返回 0）。
    //
    // 网页端保留历史行为：补一条服务端自动发放的记录 + 余额观测。
    // 今日的额度通常已经由服务端在 00:00 自动发过（实测 login_bonus 的
    // granted_at 是当天 00:00:00），那份属于「当天早些时候的发放」，
    // 不是这次调用带来的，记到这次头上会把两件事混成一件事。
    if (isWeb) {
      const cur = account._pointsBefore ? account._pointsBefore.left : null;
      const grant = await recordAutoGrant(account, account._pointsBefore);
      if (Number.isFinite(cur)) {
        try { balanceHist.observe({ account: String(account.id), channel: 'web', balance: cur, source: 'checkin' }); } catch (e) { /* 记账失败不影响签到 */ }
      }
      return { end, state: 'done', points: null, error: '', error_code: null, info, auto_grant: grant || null, points_before: cur };
    }
    return { end, state: 'done', points: null, error: '', error_code: null, info };
  }

  // 传 account 以便带该账号的 X-Dumate-Device-Id（issue #30：签到必须用桌面形状头）
  const claim = isWeb
    ? await web.api.claimLoginBonus(account.cookie, { agent, account })
    : await web.api.pcClaimLoginBonus(account.cookie, { agent, account });
  if (!claim.ok) {
    // 业务码单独留存（issue #34）：只把 message 拼进字符串时，「版本闸门
    // 410105」与「网络超时」在活动记录里长得一样，事后无法按码筛选/告警。
    // 已知码的可操作提示在 dumate-web 的 CHECKIN_ERROR_HINTS。
    let error = claim.error || '签到失败';
    const code = claim.code == null ? null : claim.code;
    if (code != null) error += `；上游业务码 ${code}`;
    if (claim.hint) error += `；${claim.hint}`;
    return { end, state: 'failed', points: null, error, error_code: code, info };
  }

  // 严格回读（L0NE-6/DuMate-Daily 2026-12-14 v1.1.0 同口径）：claim 只回
  // HTTP 200/信封 code:0 不代表积分真发了——必须再读 loginBonusInfo，
  // 同时满足 hasIssued=true 且 totalPoints 有正差额才算 claimed；
  // 读不到/没翻转一律 failed 并保留原因，不写账本。
  const verify = isWeb
    ? await web.api.loginBonusInfo(account.cookie, { agent })
    : await web.api.pcLoginBonusInfo(account.cookie, { agent, account });
  if (!verify.ok) {
    return { end, state: 'failed', points: null, error: `签到回读失败，无法确认是否到账：${verify.error || '上游错误'}`, error_code: null, info };
  }
  if (verify.has_issued !== true) {
    return { end, state: 'failed', points: null, error: '签到未生效（回读 hasIssued=false）', error_code: null, info: verify };
  }
  const bonusDelta = (verify.total_points != null && info.total_points != null)
    ? Number(verify.total_points) - Number(info.total_points)
    : null;
  if (!(Number.isFinite(bonusDelta) && bonusDelta > 0)) {
    return { end, state: 'failed', points: null, error: '签到回读已签但积分变化未确认（差额不可测或不为正）', error_code: null, info: verify };
  }

  // 网页端：签到后再取一次余额快照，差值就是这次签到发了多少（历史口径，
  // 活动记录与 balance-hist 用）。PC 端不取余额——积分按 totalPoints 差额记。
  let pd = null;
  if (isWeb) {
    const afterPoints = await records.pointsSnapshot(account.cookie, account);
    pd = records.pointsDelta(account._pointsBefore, afterPoints);
  }
  return { end, state: 'claimed', points: bonusDelta, error: '', error_code: null, info: verify, pd };
}

async function doCheckinOnce(account) {
  // 出站代理（E 包收口补点）：签到全链路与对话同出口。配置非法直接失败，
  // 绝不静默回退直连（否则代理配置形同虚设）。
  let agent;
  try { agent = web.agentFor(account); } catch (e) {
    return { ok: false, error: e.message };
  }
  // 动作前的积分快照（网页端口径）：已签到的分支不需要它，但多取一次的成本
  // 远低于「有的分支有差值、有的没有」造成的记录不一致。
  account._pointsBefore = await records.pointsSnapshot(account.cookie, account);

  // 双端各签各的、失败互不连累：先网页端、再 PC 端（同一份账号 cookie，
  // 两端独立判「已领/未领」，各自 GET → POST → GET）。
  const webEnd = await checkinEnd(account, 'web', agent);
  const pcEnd = await checkinEnd(account, 'pc', agent);

  const ok = webEnd.state !== 'failed' && pcEnd.state !== 'failed';
  const already = webEnd.state === 'done' && pcEnd.state === 'done';
  const failedEnd = webEnd.state === 'failed' ? webEnd : (pcEnd.state === 'failed' ? pcEnd : null);
  const error = failedEnd ? failedEnd.error : '';
  const errorCode = failedEnd ? failedEnd.error_code : null;
  const stateOf = (e) => (e.state === 'claimed' ? 'claimed' : e.state === 'done' ? 'already' : 'failed');
  const webInfo = webEnd.info;
  const pcInfo = pcEnd.info;

  accounts.patchInternal(account.id, {
    last_error: ok ? '' : error,
    last_login_ok_at: ok ? Date.now() : account.last_login_ok_at,
    checkin: {
      ...account.checkin,
      last_at: ok ? Date.now() : account.checkin.last_at,
      // 顶层字段沿用网页端口径（历史消费方不变），双端各自状态在 ends 里
      last_result: stateOf(webEnd),
      total_times: webInfo ? webInfo.total_times : account.checkin.total_times,
      sign_in_days: webInfo ? webInfo.sign_in_days : account.checkin.sign_in_days,
      month_points: webInfo ? webInfo.month_points : account.checkin.month_points,
      // 双端各自最近一次结果（2026-12-29 P45）：管理端账号卡/活动记录显示两端
      ends: {
        web: {
          last_result: stateOf(webEnd),
          last_at: webEnd.state === 'failed' ? (account.checkin.ends?.web?.last_at ?? null) : Date.now(),
          total_times: webInfo ? webInfo.total_times : null,
          sign_in_days: webInfo ? webInfo.sign_in_days : (account.checkin.ends?.web?.sign_in_days ?? []),
          month_points: webInfo ? webInfo.month_points : null,
        },
        pc: {
          last_result: stateOf(pcEnd),
          last_at: pcEnd.state === 'failed' ? (account.checkin.ends?.pc?.last_at ?? null) : Date.now(),
          total_times: pcInfo ? pcInfo.total_times : null,
          sign_in_days: pcInfo ? pcInfo.sign_in_days : (account.checkin.ends?.pc?.sign_in_days ?? []),
          month_points: pcInfo ? pcInfo.month_points : null,
        },
      },
    },
  });
  records.append({
    type: 'checkin', account_id: account.id, account: accounts.displayName(account),
    ok, result: stateOf(webEnd),
    total_times: webInfo ? webInfo.total_times : null,
    total_points: webInfo ? webInfo.total_points : null,
    points_delta: webEnd.pd ? webEnd.pd.delta : null,
    points_before: webEnd.pd ? webEnd.pd.before : (account._pointsBefore ? account._pointsBefore.left : null),
    points_after: webEnd.pd ? webEnd.pd.after : (account._pointsBefore ? account._pointsBefore.left : null),
    error: error || '',
    error_code: errorCode,
    // 双端各自结果（活动记录显示两端两行）
    web: { result: webEnd.state, points: webEnd.points, error: webEnd.error },
    pc: { result: pcEnd.state, points: pcEnd.points, error: pcEnd.error },
  });
  // 签到账本：某天某账号**某端**签到了（按端 + 天幂等，见 checkin-ledger）。
  // 与 activity.jsonl 不同，这里只记「签成了」；claimed 记积分差额、already 不记金额。
  for (const e of [webEnd, pcEnd]) {
    if (e.state === 'claimed' || e.state === 'done') {
      ledger.append({
        channel: 'dumate', account_id: account.id, account: accounts.displayName(account),
        at: Date.now(),
        credits: e.state === 'claimed' ? e.points : null,
        source: e.state === 'claimed' ? 'claim' : 'already',
        end: e.end,
      });
    }
  }
  // 余额流水观测（web 键位 = 裸 String(id)）：网页端签到后的真实余额
  if (webEnd.state === 'claimed' && webEnd.pd && Number.isFinite(webEnd.pd.after)) {
    try { balanceHist.observe({ account: String(account.id), channel: 'web', balance: webEnd.pd.after, source: 'checkin' }); } catch (e) { /* 记账失败不影响签到 */ }
  }
  return {
    id: account.id, name: accounts.displayName(account), ok, already,
    web: webEnd, pc: pcEnd,
    error, error_code: errorCode,
    info: webInfo,
    points_delta: webEnd.pd ? webEnd.pd.delta : null,
    points_before: webEnd.pd ? webEnd.pd.before : (account._pointsBefore ? account._pointsBefore.left : null),
    points_after: webEnd.pd ? webEnd.pd.after : (account._pointsBefore ? account._pointsBefore.left : null),
  };
}

/**
 * 每日奖励领取（2026-12-29 P47）：分享广场 + 新手引导。
 *
 * 单飞键带 `kinds`：只领分享和两个都领是两件事，不能互相复用结果；
 * 同一组合的并发调用共享一次 Promise。
 *
 * 结果写回账号记录（`rewards`），列表页无需再打上游就能显示「今天领过没」；
 * 真正入账的明细在 `daily-rewards.jsonl`（按天 + 种类幂等）与 activity.jsonl。
 */
function doRewards(account, kinds) {
  const id = account && account.id;
  const want = (Array.isArray(kinds) && kinds.length ? kinds : rewards.KINDS).filter((k) => rewards.KINDS.includes(k));
  const key = `${id}|${want.join(',')}`;
  if (id != null && rewardsInflight.has(key)) return rewardsInflight.get(key);
  const task = rewards.runForAccount(account, { kinds: want }).then((r) => {
    try {
      accounts.patchInternal(id, {
        rewards: {
          last_at: Date.now(),
          last_result: r.ok ? 'ok' : 'failed',
          share: r.share || null,
          newbie: r.newbie || null,
        },
      });
    } catch (e) { /* 状态写回失败不影响领取本身 */ }
    return r;
  }).finally(() => {
    if (rewardsInflight.get(key) === task) rewardsInflight.delete(key);
  });
  if (id != null) rewardsInflight.set(key, task);
  return task;
}

/**
 * 一键签到所有启用账号（HTTP `/checkin-all` 与 MCP `checkin_all` 共用一处逻辑）。
 *
 * 并发上限 4 + 逐条兜底（审计 2026-12-28 #38/#108）：单号 reject 不拖垮整批。
 * `deps.doCheckin` 只给离线测试注入（生产调用方不传，用模块内的 doCheckin）。
 * @returns {Promise<{results:Array, ok_count:number, fail_count:number}>}
 */
async function doCheckinAll(deps = {}) {
  const run = deps.doCheckin || doCheckin;
  const targets = accounts.load().accounts.filter((a) => a.enabled);
  if (!targets.length) return { results: [], ok_count: 0, fail_count: 0 };
  // 签到记录里要写账号名，先补昵称——否则 activity.jsonl 会冻结占位名
  await backfillAll(targets);
  const { mapLimit } = require('./bulk');
  const results = await mapLimit(targets, 4, (a) => run(a)
    .catch((e) => ({ id: a.id, ok: false, error: e.message })));
  const ok = results.filter((r) => r.ok).length;
  return { results, ok_count: ok, fail_count: results.length - ok };
}

/**
 * 一键领取所有启用账号的每日奖励（HTTP `/rewards-all` 与 MCP `checkin_all` 共用）。
 * 「新手引导需手动」不是失败：单独计数，调用方据此区分「没得领」与「领失败」。
 * @returns {Promise<{results:Array, ok_count:number, fail_count:number, manual_count:number}>}
 */
async function doRewardsAll(deps = {}) {
  const run = deps.doRewards || doRewards;
  const targets = accounts.load().accounts.filter((a) => a.enabled);
  if (!targets.length) return { results: [], ok_count: 0, fail_count: 0, manual_count: 0 };
  await backfillAll(targets);
  const { mapLimit } = require('./bulk');
  const results = await mapLimit(targets, 4, (a) => run(a)
    .catch((e) => ({ id: a.id, name: accounts.displayName(a), ok: false, error: e.message })));
  const ok = results.filter((r) => r.ok).length;
  const manual = results.filter((r) => r.newbie && r.newbie.state === 'manual').length;
  return { results, ok_count: ok, fail_count: results.length - ok, manual_count: manual };
}

/** 今天各账号已领到的奖励（本地账本，只读） */
function todayRewards() {
  const day = rewardLedger.dayOf();
  const rows = rewardLedger.rowsInRange({ channel: 'dumate', fromDay: day, toDay: day });
  return rows.map((r) => {
    // 账本里的 account 是写入当时冻结的名字；显示名是账号属性，读取时按
    // account_id 重解析一次（与活动流水 /records 同口径），账号已删除才回落冻结值
    const raw = accounts.getRaw(r.account_id);
    return {
      account_id: r.account_id,
      account: raw ? accounts.displayName(raw) : r.account,
      kind: r.kind,
      points: r.credits,
      source: r.source,
      at: r.at,
    };
  });
}

/**
 * 把积分包按到期日聚合成「哪天会损失多少」。
 *
 * 为什么按天而不是逐包：
 *   实测单账号 105 个包、其中 32 个同一天到期。逐包列出来是一屏噪音，
 *   而用户真正要回答的问题是「我哪天会损失多少积分」——按天合并就是那个答案。
 *
 * 窗口取 30 天而不是 7 天：搭子的包**最早也要 25 天后才到期**（实测 47 个包
 * 全落在 15-30 天区间，7 天内一个都没有），照抄 TRAE 的 7 天窗口这里会恒为空。
 * 两个通道的到期节奏不同（TRAE 是签到奖励天天有、搭子是月度包批量发），
 * 窗口必须按各自的分布取，不能共用。
 *
 * 只算 left > 0 的包：已用完的包到期不构成损失，报出来只是噪音。
 *
 * @returns {Array<{date:string, points:number, count:number, sources:string[]}>}
 *   按到期日升序。date 是本地日期 YYYY-MM-DD。
 */
function aggregateExpiring(packages, accountId, days = 30) {
  const now = Date.now();
  const limit = now + days * 86400000;
  const byDay = new Map();
  for (const p of (packages || [])) {
    if (!p || !p.expire_at || !(p.left > 0)) continue;
    // 坏 expire_at（上游偶尔给出非时间值）：原先拼出 `NaN-NaN-NaN` 日期键，
    // `latest` 比较也恒 false。与「没有到期时刻」同处置——跳过，不进到期表
    // （P65；正常数值逐字不变）。
    const at = timeValue.finiteMs(p.expire_at);
    if (at === null || at > limit) continue;
    const key = timeValue.localDayKey(at);
    const cur = byDay.get(key) || { date: key, points: 0, count: 0, sources: new Set(), latest: 0 };
    cur.points += p.left;
    cur.count += 1;
    // 记下这一天的**最晚**到期时刻，用它算「还剩几天」——按当天末尾算会
    // 出现「30 天窗口里显示还剩 31 天」这种自相矛盾的行。
    if (at > cur.latest) cur.latest = at;
    // 来源名保留原样（login_bonus / growth_plan_2026_bonus 等）——它是判断
    // 「这笔是签到送的还是成长计划发的」的唯一线索
    cur.sources.add(String(p.source || p.package_type || ''));
    byDay.set(key, cur);
  }
  return [...byDay.values()]
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .map((x) => ({
      date: x.date,
      points: Number(x.points.toFixed(4)),
      count: x.count,
      sources: [...x.sources].filter(Boolean),
      daysLeft: Math.max(0, Math.ceil((x.latest - now) / 86400000)),
      // 该日**最晚**到期时刻（毫秒）——前端「≤1 天显示小时」用它，
      // 只有 ceil 后的天数看不出最后一天还剩几小时
      latest: x.latest,
    }));
}

const routes = [
  // 回收站四路由（批次十六）：列表/清空/恢复/永久删除。放最前——
  // 字面 /trash 必须先于下方 PATCH/DELETE '/:id' 这类参数路由被匹配到
  ...require('../trash').routesFor('dumate'),
  {
    // 桌面端登录态直读导入（2026-11-07 清单项 6 尾巴；2026-12-17 P1-2 多 profile）：
    // 解密本机 auth.json（排布实测见 src/auth-import.js 头注释）的全部个人版
    // profile，免去 DevTools 复制 Cookie 的手工步骤。默认仍只导入当前激活
    // profile（旧前端兼容）；传 `all: true` 导入全部 profile，或 `profileId`
    // 指定一个。判重与防串号走 accounts 的统一身份口径（uid 优先，退 BDUSS 尾）。
    method: 'POST',
    path: '/import-desktop',
    handler: ({ res, body }) => {
      const importer = require('../../auth-import');
      const r = importer.importDesktopAuthProfiles({ dir: body && body.dir });
      if (!r.ok) return sendJSON(res, 400, r);
      const wantAll = !!(body && body.all);
      const wantProfile = body && body.profileId != null && body.profileId !== ''
        ? String(body.profileId) : '';
      let targets;
      if (wantAll) {
        targets = r.profiles;
      } else if (wantProfile) {
        const hit = r.profiles.find((p) => p.profileId === wantProfile);
        if (!hit) return sendJSON(res, 404, { ok: false, error: `未找到指定的桌面账号配置（profileId=${wantProfile}）` });
        targets = [hit];
      } else {
        const p = r.profiles.find((x) => x.active)
          || r.profiles.slice().sort((a, b) => (b.last_login || 0) - (a.last_login || 0))[0]
          || r.profiles[0];
        targets = p ? [p] : [];
      }
      if (!targets.length) return sendJSON(res, 400, { ok: false, error: '没有可导入的桌面端账号 profile' });

      const results = [];
      for (const p of targets) {
        const uid = p.uid || '';
        const nm = (targets.length === 1 && body && body.name ? String(body.name).trim() : '') || p.name_hint || '';
        try {
          const created = accounts.create({ cookie: p.cookie, name: nm, uid });
          // 把桌面 profile 的身份/昵称落进账号记录（旧实现只塞进响应，
          // 下次读库又变回空——昵称与 uid 永远停在占位值）
          const patch = {};
          if (uid && !created.uid) patch.uid = uid;
          if (p.name_hint && !created.nickname) patch.nickname = p.name_hint;
          if (Object.keys(patch).length) accounts.patchInternal(created.id, patch);
          require('../../admin/auth').audit('admin', 'web_account_create', accounts.displayName(created), `via desktop auth.json（${p.cookie_count} 条 cookie）`);
          const fresh = accounts.getRaw(created.id) || created;
          results.push({
            ok: true, status: 'created', profile_id: p.profileId, uid,
            cookie_count: p.cookie_count, skipped_domains: p.skipped_domains,
            account: accounts.toPublic(fresh),
          });
        } catch (e) {
          const isDup = /已存在/.test(e.message);
          results.push({
            ok: false, status: isDup ? 'exists' : 'failed',
            profile_id: p.profileId, uid, name: p.name_hint || '', error: e.message,
          });
        }
      }

      if (!wantAll) {
        const one = results[0];
        if (!one.ok) {
          // 已存在同账号等：409 如实报，不吞（旧前端兼容）
          return sendJSON(res, one.status === 'exists' ? 409 : 400, { ok: false, error: one.error });
        }
        return sendJSON(res, 200, {
          ok: true,
          cookie_count: one.cookie_count,
          skipped_domains: one.skipped_domains,
          account: one.account,
          profile_id: one.profile_id,
          profiles_count: r.profiles.length,
        });
      }
      const createdList = results.filter((x) => x.ok);
      const existsList = results.filter((x) => x.status === 'exists');
      const failedList = results.filter((x) => x.status === 'failed');
      return sendJSON(res, 200, {
        ok: true,
        all: true,
        total: targets.length,
        created_count: createdList.length,
        exists_count: existsList.length,
        failed_count: failedList.length,
        accounts: createdList.map((x) => x.account),
        results,
      });
    },
  },
  {
    // 登录器：打开一个受控浏览器窗口，登录后自动抓 cookie。
    // 这是「不依赖用户浏览器状态」的唯一自动路径——搭子没有登录票据接口，
    // 而系统浏览器的 cookie 库在运行时被独占锁定。
    method: 'POST',
    path: '/login/start',
    handler: async ({ res, body }) => {
      const r = await loginBrowser.start({ name: (body && body.name) || '' });
      if (!r.ok) return sendJSON(res, 400, r);
      require('../../admin/auth').audit('admin', 'web_login_start', '', r.browser_path || '');
      return sendJSON(res, 200, r);
    },
  },
  {
    // 轮询登录状态。成功时把 cookie 落库并清空暂存——同一份凭证不能入库两次。
    method: 'GET',
    path: '/login/poll',
    handler: async ({ res, req }) => {
      const s = loginBrowser.snapshot();
      if (s.status === 'success' && s.has_cookie) {
        const cookie = loginBrowser.takeCookie();
        const wantName = (req.url.match(/[?&]name=([^&]*)/) || [])[1];
        try {
          // 先问上游这个 cookie 是谁：昵称和 uid 是列表页展示要用的，
          // 拿不到就退回「账号 N」，不要让入库因为一次查询失败而中断
          let info = null;
          // 出站代理（E 包收口补点）：登录时还没有账号，走全局默认代理；
          // 配置非法按查不到信息处理（入库流程不中断）
          try { info = await web.api.userInfo(cookie, { agent: web.agentFor(null) }); } catch (e) { info = null; }
          const name = (wantName ? safeDecode(wantName) : '') ||
            (info && info.nickname) || '';

          const created = accounts.create({ cookie, name });
          if (info && info.ok) {
            accounts.patchInternal(created.id, {
              uid: info.uid || '',
              nickname: info.nickname || '',
              last_login_ok_at: Date.now(),
              last_error: '',
            });
          }
          require('../../admin/auth').audit('admin', 'web_account_create', accounts.displayName(created), 'via browser');
          // 回包用**对外形状**：created 是 create() 的返回值，其中的 name
          // 已是显示名；但 uid/nickname 是这次刚拿到的，要合进去再序列化，
          // 否则新账号的回包会漏掉昵称（下一个接口才补上）。
          const fresh = accounts.getRaw(created.id) || created;
          return sendJSON(res, 200, {
            ...s, status: 'saved', has_cookie: false,
            account: accounts.toPublic({
              ...fresh, uid: info?.uid || '', nickname: info?.nickname || '',
            }),
          });
        } catch (e) {
          // 已存在同账号等：如实报错，但不把 cookie 丢掉——用户可改用粘贴方式
          return sendJSON(res, 409, { ...s, status: 'failed', message: e.message });
        }
      }
      return sendJSON(res, 200, s);
    },
  },
  {
    method: 'POST',
    path: '/login/cancel',
    handler: ({ res }) => sendJSON(res, 200, loginBrowser.cancel()),
  },
  {
    // 手动粘贴入口（保留）：浏览器登录器不可用时（无 Edge/Chrome）的兜底
    method: 'GET',
    path: '/login-url',
    handler: ({ res }) => sendJSON(res, 200, {
      url: LOGIN_URL,
      steps: [
        '点击链接，在打开的页面登录百度账号',
        '登录成功后，在页面按 F12 打开开发者工具',
        '切到 Network（网络）标签，刷新页面，点任意 api/dumate 请求',
        '在 Request Headers 里找到 Cookie 那一行，整行复制（BDUSS 是 HttpOnly，只能这样拿）',
        '粘贴到下面的输入框',
      ],
      note: '百度登录态位于 baidu.com 域，网页无法直接读取浏览器 cookie，所以需要手动复制一次',
      // 两个条件缺一不可：有可执行文件，且服务端有图形界面。
      // 无头部署（服务器/容器）能找到 chromium 也开不出窗口——前端据此
      // 直接切到「手动粘贴」，而不是让用户对着点不动的按钮。
      browser_available: !!(loginBrowser.findBrowser() && loginBrowser.hasDisplay()),
    }),
  },
  {
    method: 'GET',
    path: '',
    handler: ({ res }) => sendJSON(res, 200, {
      accounts: accounts.list(),
      login_url: LOGIN_URL,
      file: accounts.filePath(),
    }),
  },
  {
    method: 'POST',
    path: '',
    handler: ({ res, body }) => {
      try {
        const created = accounts.create(body || {});
        require('../../admin/auth').audit('admin', 'web_account_create', accounts.displayName(created));
        return sendJSON(res, 200, created);
      } catch (e) {
        return sendJSON(res, 400, { error: e.message });
      }
    },
  },
  {
    // 验证 cookie 是否可用：调用 user/info，顺便把昵称回填到账号记录
    method: 'POST',
    path: '/verify',
    handler: async ({ res, body }) => {
      const cookie = accounts.normalizeCookie(body && body.cookie);
      if (!cookie) return sendJSON(res, 400, { error: 'cookie 不能为空' });
      // 出站代理（E 包收口补点）：验证时还没有账号，走全局默认代理；
      // 配置非法如实报错，不回退直连
      let r;
      try { r = await web.api.userInfo(cookie, { agent: web.agentFor(null) }); } catch (e) {
        return sendJSON(res, 502, { ok: false, error: e.message });
      }
      // 401 是管理端会话失效的专用信号（前端拦截器据此跳登录页）。这里校验
      // 的是「提交的搭子 Cookie」这一业务凭据，无效时是请求内容问题而不是
      // 管理员未登录——回 400 并把 error/expired 交给弹窗就地展示。
      return sendJSON(res, r.ok ? 200 : 400, r.ok
        ? { ok: true, uid: r.uid, nickname: r.nickname }
        : { ok: false, error: r.error, expired: !!r.expired });
    },
  },
  {
    method: 'PATCH',
    path: '/:id',
    handler: ({ res, body, params }) => {
      try {
        const updated = accounts.update(params[0], body || {});
        if (!updated) return sendJSON(res, 404, { error: '账号不存在' });
        return sendJSON(res, 200, updated);
      } catch (e) {
        return sendJSON(res, 400, { error: e.message });
      }
    },
  },
  {
    method: 'DELETE',
    path: '/:id',
    handler: ({ res, params }) => {
      // 批次十六：删除 = 移入回收站（30 天可恢复）；永久删除走 DELETE /trash/:key
      const r = require('../trash').trashAccount('dumate', params[0]);
      if (!r.ok) return sendJSON(res, 404, { error: r.error });
      require('../../admin/auth').audit('admin', 'web_account_delete', params[0]);
      return sendJSON(res, 200, { ok: true, trashed: true, name: r.name });
    },
  },
  {
    // 单账号签到
    method: 'POST',
    path: '/:id/checkin',
    handler: async ({ res, params }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      const result = await doCheckin(acc);
      require('../../admin/auth').audit('admin', 'web_checkin', accounts.displayName(acc), result.ok ? 'ok' : result.error);
      return sendJSON(res, result.ok ? 200 : 502, result);
    },
  },
  {
    // 一键签到：并发跑所有启用账号，单个失败不影响其余
    method: 'POST',
    path: '/checkin-all',
    handler: async ({ res }) => {
      const out = await doCheckinAll();
      // 空库不写审计（与改造前逐字一致：原实现 targets 为空时提前返回）
      if (!out.results.length) return sendJSON(res, 200, out);
      require('../../admin/auth').audit('admin', 'web_checkin_all', '',
        `${out.ok_count}/${out.results.length}`);
      return sendJSON(res, 200, out);
    },
  },
  {
    // 每日奖励：分享广场（可自动）+ 新手引导（仅 start_task 阶段可领）
    method: 'POST',
    path: '/:id/rewards',
    handler: async ({ res, params, body }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      const kinds = body && Array.isArray(body.kinds) ? body.kinds : null;
      if (kinds && kinds.some((k) => !rewards.KINDS.includes(k))) {
        return sendJSON(res, 400, { error: `kinds 只支持 ${rewards.KINDS.join(' / ')}` });
      }
      const result = await doRewards(acc, kinds || undefined);
      require('../../admin/auth').audit('admin', 'web_daily_rewards',
        accounts.displayName(acc), `${result.ok ? 'ok' : result.error}`);
      return sendJSON(res, result.ok ? 200 : 502, result);
    },
  },
  {
    // 一键领取每日奖励：并发跑所有启用账号，单个失败不影响其余
    method: 'POST',
    path: '/rewards-all',
    handler: async ({ res }) => {
      const out = await doRewardsAll();
      if (!out.results.length) return sendJSON(res, 200, out);
      require('../../admin/auth').audit('admin', 'web_daily_rewards_all', '',
        `${out.ok_count}/${out.results.length}，需手动 ${out.manual_count}`);
      return sendJSON(res, 200, out);
    },
  },
  {
    // 今天已领到的每日奖励（本地账本；只读，不打上游）
    method: 'GET',
    path: '/rewards',
    handler: ({ res }) => sendJSON(res, 200, {
      today: rewardLedger.dayOf(),
      kinds: rewards.KINDS,
      rows: todayRewards(),
      note: '只列本系统成功领取并入账的奖励；在客户端里直接领过的不在这里。'
        + '新手引导的偏好选择属于用户操作，网关只领「已就绪」的奖励。',
    }),
  },
  {
    // 账号详情：签到信息 + 抽奖状态 + 积分，并发取
    method: 'GET',
    path: '/:id/status',
    handler: async ({ res, params }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });

      const [bonus, pcBonus, draw, points, tasks] = await Promise.all([
        web.api.loginBonusInfo(account.cookie, { agent: web.agentFor(acc) }),
        web.api.pcLoginBonusInfo(account.cookie, { agent: web.agentFor(acc), account: acc }),
        web.api.drawStatus(account.cookie, { agent: web.agentFor(acc) }),
        web.api.quotaOverview(account.cookie, { agent: web.agentFor(acc) }),
        web.api.tasks(account.cookie, { agent: web.agentFor(acc) }),
      ]);

      // 登录态失效是最需要立刻知道的状态，单独置顶（双端任一失效都算）
      const expired = [bonus, pcBonus, draw, points].some((r) => r.expired);

      // 顺手回填缓存，列表页不必再单独请求
      accounts.patchInternal(acc.id, {
        last_error: expired ? '登录态已失效' : '',
        checkin: bonus.ok ? {
          ...acc.checkin,
          last_result: bonus.has_issued ? 'already' : acc.checkin.last_result,
          total_times: bonus.total_times,
          sign_in_days: bonus.sign_in_days,
          month_points: bonus.month_points,
          // 双端各自状态（2026-12-29 P45）：网页端字段在上、PC 端在 ends.pc
          ends: {
            ...(acc.checkin.ends || {}),
            web: {
              ...(acc.checkin.ends && acc.checkin.ends.web) || {},
              last_result: bonus.has_issued ? 'already' : (acc.checkin.ends?.web?.last_result || acc.checkin.last_result),
              total_times: bonus.total_times,
              sign_in_days: bonus.sign_in_days,
              month_points: bonus.month_points,
            },
            pc: pcBonus.ok ? {
              ...(acc.checkin.ends && acc.checkin.ends.pc) || {},
              last_result: pcBonus.has_issued ? 'already' : (acc.checkin.ends?.pc?.last_result || ''),
              total_times: pcBonus.total_times,
              sign_in_days: pcBonus.sign_in_days,
              month_points: pcBonus.month_points,
            } : (acc.checkin.ends?.pc || {}),
          },
        } : acc.checkin,
        lottery: draw.ok ? {
          ...acc.lottery,
          remaining: draw.remaining_draws,
          my_prizes: draw.my_prizes,
        } : acc.lottery,
        points: points.ok ? { left: points.left, total: points.total, used: points.used } : acc.points,
        points_at: points.ok ? Date.now() : acc.points_at,
      });

      return sendJSON(res, 200, {
        id: acc.id,
        name: accounts.displayName(acc),
        expired,
        checkin: bonus.ok ? {
          has_issued: bonus.has_issued,
          total_times: bonus.total_times,
          sign_in_days: bonus.sign_in_days,
          month_points: bonus.month_points,
          // PC 端（console.bce.baidu.com）独立状态：双端各领一次
          pc: pcBonus.ok ? {
            has_issued: pcBonus.has_issued,
            total_times: pcBonus.total_times,
            sign_in_days: pcBonus.sign_in_days,
            month_points: pcBonus.month_points,
          } : { error: pcBonus.error },
        } : { error: bonus.error },
        lottery: draw.ok ? {
          remaining_draws: draw.remaining_draws,
          prizes: draw.prizes,
          my_prizes: draw.my_prizes,
          winning_records: draw.winning_records,
        } : { error: draw.error },
        points: points.ok ? {
          left: points.left, total: points.total, used: points.used,
          subscribed: points.subscribed, throttled: points.throttled,
          packages: points.packages,
        } : { error: points.error },
        tasks: tasks.ok ? tasks.tasks : { error: tasks.error },
        // 任务「能自动 / 需手动」的诚实分类（单一来源 src/dumate-task-types.js）：
        // 界面把不能自动的理由直接展示，避免「为什么这几个没做」被当成漏跑。
        task_kinds: tasks.ok
          ? tasks.tasks.map((t) => ({ task_id: t.task_id, title: t.title, task_type: t.task_type, ...taskRunner.classifyTaskKind(t) }))
          : [],
        // 每日奖励：今天已入账的（本地账本）+ 最近一次领取结果（账号记录）
        rewards: {
          today: todayRewards().filter((r) => Number(r.account_id) === Number(acc.id)),
          last: acc.rewards || null,
        },
      });
    },
  },
  {
    // 抽奖。次数由服务端扣减，这里只负责发起并把结果写回。
    method: 'POST',
    path: '/:id/draw',
    handler: async ({ res, params, body }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      const times = Math.max(1, Math.min(10, parseInt((body && body.times) || 1, 10)));

      const results = [];
      for (let i = 0; i < times; i++) {
        // 幂等键必须每次不同：复用会让服务端把后续请求当成重复提交
        const rid = crypto.randomUUID();
        const r = await web.api.draw(acc.cookie, rid, { agent: web.agentFor(acc) });
        results.push(r);
        if (!r.ok) break;
        if (r.remaining_draws !== null && r.remaining_draws <= 0) break;
      }

      const last = results[results.length - 1] || {};
      accounts.patchInternal(acc.id, {
        lottery: {
          ...acc.lottery,
          remaining: last.remaining_draws !== undefined ? last.remaining_draws : acc.lottery.remaining,
          last_at: Date.now(),
          last_result: results.every((r) => r.ok) ? 'ok' : 'failed',
        },
      });
      require('../../admin/auth').audit('admin', 'web_draw', accounts.displayName(acc), `${results.length} 次`);
      return sendJSON(res, 200, {
        results,
        ok_count: results.filter((r) => r.ok).length,
        remaining_draws: last.remaining_draws,
      });
    },
  },
  {
    // 领奖
    method: 'POST',
    path: '/:id/claim-prize',
    handler: async ({ res, params, body }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      const prizeId = body && body.prize_id;
      if (!prizeId) return sendJSON(res, 400, { error: '缺少 prize_id' });
      const r = await web.api.claimPrize(acc.cookie, prizeId, undefined, { agent: web.agentFor(acc) });
      return sendJSON(res, r.ok ? 200 : 502, r);
    },
  },
  {
    method: 'GET',
    path: '/:id/points',
    handler: async ({ res, params }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      const [points, charge, usage] = await Promise.all([
        web.api.quotaOverview(acc.cookie, { agent: web.agentFor(acc) }),
        web.api.chargeRecords(acc.cookie, { agent: web.agentFor(acc) }),
        web.api.usageRecords(acc.cookie, { agent: web.agentFor(acc) }),
      ]);
      if (!points.ok) return sendJSON(res, 502, { error: points.error, expired: !!points.expired });
      return sendJSON(res, 200, {
        ...points,
        charge_records: charge.ok ? charge.records : null,
        usage_records: usage.ok ? usage.records : null,
      });
    },
  },
  {
    // 所有账号的积分明细（并发拉取）。
    // 积分明细页原先只看本地后端那一个账号，但账号管理里可以有多份网页凭证，
    // 每份都能独立查积分——只看一个会漏掉其余账号。
    //
    // 每个账号除余额外还要带完整的派生视图（按来源 / 每日发放 / 临期 /
    // 逐笔），这样前端切换账号时不必再逐账号打一次上游。
    method: 'GET',
    path: '/points-all',
    handler: async ({ res, req }) => {
      const force = /[?&]refresh=1/.test(req.url || '');
      const list = accounts.load().accounts.filter((a) => a.enabled);

      // 回包要带显示名，先补昵称——这条路径也触达上游，没理由不顺手补
      await backfillAll(list);

      // 并发上限 + 逐条兜底（审计 2026-12-28，#38）：原先 Promise.all 全量并发。
      const { mapLimit } = require('./bulk');
      const results = await mapLimit(list, 4, async (a) => {
      try {
        // name 给**解析后的显示名**（占位名会被真实昵称顶掉），
        // nickname 保持原义（上游真实昵称，可能为空）——两个都留着，
        // 前端与操作记录各自按需取用
        const base = { id: a.id, name: accounts.displayName(a), nickname: a.nickname || '' };
        // 明细只缓存在内存里：额度包可能有上百个，写回 web-accounts.json
        // 会让账号文件无谓膨胀。磁盘上仍然只留 left/total/used 摘要。
        const hit = detailCache.get(a.id);
        if (!force && hit && Date.now() - hit.at < DETAIL_CACHE_TTL_MS) {
          // **base 后展开**：缓存里冻着入缓存那一刻的 name，而 base 是本次
          // 刚解析的显示名。反过来写会让 60s 内改好的昵称被旧名盖回去——
          // 仪表盘显示「张三」、积分明细显示「账号 1」。
          return { ...hit.data, ...base, cached: true };
        }

        // 出站代理（E 包收口补点）：配置非法该账号出错误行，其余账号照常
        let agent;
        try { agent = web.agentFor(a); } catch (e) {
          return { ...base, ok: false, error: e.message, expired: false };
        }
        const r = await web.api.quotaOverview(a.cookie, { agent });
        if (!r.ok) {
          accounts.patchInternal(a.id, { last_error: r.error });
          return { ...base, ok: false, error: r.error, expired: !!r.expired };
        }

        const data = {
          ...base,
          ok: true,
          left: r.left,
          total: r.total,
          used: r.used,
          subscribed: r.subscribed,
          throttled: r.throttled,
          // 与本地后端共用同一份聚合，两边口径才不会分叉
          ...pointsAgg.aggregate(r.packages),
        };
        detailCache.set(a.id, { at: Date.now(), data });
        accounts.patchInternal(a.id, {
          points: { left: r.left, total: r.total, used: r.used },
          points_at: Date.now(),
          last_error: '',
        });
        return { ...data, cached: false };
      } catch (e) {
        return { id: a.id, name: accounts.displayName(a), nickname: a.nickname || '', ok: false, error: e.message };
      }
      });

      const ok = results.filter((r) => r.ok);
      // 汇总口径：失败账号不进合计；**查询成功但读数未知（null）的也不进**，
      // 但要在 partial / unknown_accounts 里如实标出——部分和不能冒充全量
      // （余额 null ≠ 0，review #10）。
      const sumOf = (key) => {
        const vals = ok.map((r) => r[key]).filter((v) => Number.isFinite(v));
        return { sum: vals.reduce((s, v) => s + v, 0), known: vals.length };
      };
      const left = sumOf('left');
      const total = sumOf('total');
      const used = sumOf('used');
      return sendJSON(res, 200, {
        accounts: results,
        totals: {
          accounts: results.length,
          ok_accounts: ok.length,
          left: left.sum,
          total: total.sum,
          used: used.sum,
          // 有余额读数的账号数；少于 ok_accounts 时说明合计是部分和
          known_accounts: left.known,
          unknown_accounts: ok.length - left.known,
          partial: left.known !== ok.length,
        },
      });
    },
  },
  {
    // 任务状态（只读）。列出每个账号的任务与完成情况，不执行任何动作。
    method: 'GET',
    path: '/tasks',
    handler: async ({ res }) => {
      const list = await taskRunner.listTasks();
      return sendJSON(res, 200, {
        accounts: list,
        auto_types: [...taskRunner.AUTO_TYPES],
        // 说明自动化边界，避免「为什么这几个没做」被当成漏跑
        not_automatable: {
          PC_PUSH: '网页端不支持，需在桌面端或移动端完成',
          INVITATION: '需要真人注册',
          INVITED: '需要他人的邀请码',
        },
        runs: taskRunner.recentRuns(50),
      });
    },
  },
  {
    // 任务执行历史（常驻列表用）。与 /tasks 里的 runs 同源，
    // 但独立成一个接口，便于列表单独刷新而不必重算各账号的任务状态。
    method: 'GET',
    path: '/tasks/runs',
    handler: async ({ res, req }) => {
      const limit = Math.min(500, Math.max(1, parseInt((req.url.match(/[?&]limit=(\d+)/) || [])[1] || '100', 10) || 100));
      return sendJSON(res, 200, { limit, rows: taskRunner.recentRuns(limit) });
    },
  },
  {
    // 跑任务：把各账号可自动完成的任务做完（QUERY_INPUT / USE_SKILL）
    method: 'POST',
    path: '/tasks/run',
    handler: async ({ res, body }) => {
      const only = body && body.account_id ? Number(body.account_id) : null;
      let results;
      if (only) {
        const acc = accounts.getRaw(only);
        if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
        results = [await taskRunner.runForAccount(acc)];
      } else {
        results = await taskRunner.runAll();
      }
      const done = results.reduce((s, r) => s + (r.done_count || 0), 0);
      const fail = results.reduce((s, r) => s + (r.fail_count || 0), 0);
      // 账号级异常（如执行器抛错）要透传给界面：runAll 把异常吞进
      // { ok:false, error } 里，不透传的话界面只会显示「没有可自动完成的任务」，
      // 真实原因（代码炸了）被静默吞掉
      const errors = results.filter((r) => r.error && !r.ok).map((r) => `${r.name || r.account_id}: ${r.error}`);
      require('../../admin/auth').audit('admin', 'task_run', '', `完成 ${done}，失败 ${fail}${errors.length ? '，异常 ' + errors.length : ''}`);
      return sendJSON(res, 200, { results, done_count: done, fail_count: fail, errors });
    },
  },
  {
    // 一键抽奖：把所有账号的可用次数抽完（可选自动领奖）
    method: 'POST',
    path: '/draw-all',
    handler: async ({ res, body }) => {
      const autoClaim = !body || body.claim !== false;
      const list = accounts.load().accounts.filter((a) => a.enabled);
      const out = [];

      // 逐号独立 try/catch（审计 2026-12-28，#38）：此前单号抛错会中断整批，
      // 其余账号一次都抽不到。抽奖本身跨号串行（并发=1，不会打爆上游）。
      for (const a of list) {
      try {
        // 出站代理（E 包收口补点）：配置非法该账号出错误行，其余账号照常
        let agent;
        try { agent = web.agentFor(a); } catch (e) {
          out.push({ id: a.id, name: accounts.displayName(a), ok: false, error: e.message });
          continue;
        }
        // 活动页闸（P1-6）：显式关闭/不在时间窗直接跳过；状态查不到如实报错
        const page = await web.api.pageStatus(a.cookie, { agent });
        if (!page || !page.ok) {
          out.push({
            id: a.id, name: accounts.displayName(a), ok: false,
            error: `查询活动状态失败：${(page && page.error) || '未知错误'}`,
            expired: !!(page && page.expired),
          });
          continue;
        }
        if (web.pageOpen(page) === false) {
          out.push({
            id: a.id, name: accounts.displayName(a), ok: true, skipped: true, activity_closed: true,
            reason: '活动未开启/不在时间窗', drawn: 0, results: [], claimed: [], won: [], points_delta: null,
          });
          continue;
        }
        const st = await web.api.drawStatus(a.cookie, { agent });
        if (!st.ok) { out.push({ id: a.id, name: accounts.displayName(a), ok: false, error: st.error }); continue; }

        // 抽奖前后的积分快照：抽到积分类奖品会让总量上涨，
        // 差值就是这一轮实际到手的积分。
        const beforePoints = await records.pointsSnapshot(a.cookie, a);

        // 双重闸门（P1-6）：服务端 remaining_draws + 本地每日上限（北京日界，
        // 默认 3 次/账号）。remaining_draws 为 null（上游没报）时只靠本地日上限
        // 兜底，不再把 null 当成 0 提前停抽。上限 20 次防服务端计数异常无限循环。
        const dailyLeft = taskCaps.remaining(a.id, 'draw');
        const beforeRemaining = st.remaining_draws;
        let remaining = st.remaining_draws;
        const draws = [];
        for (let i = 0; i < Math.min(dailyLeft, 20); i++) {
          if (remaining !== null && remaining <= 0) break;
          const r = await web.api.draw(a.cookie, crypto.randomUUID(), { agent });
          draws.push(r);
          if (r.ok) { try { taskCaps.consume(a.id, 'draw'); } catch (e) { /* 计数失败不阻断 */ } }
          if (!r.ok) break;
          if (r.remaining_draws !== null) remaining = r.remaining_draws;
          else if (remaining !== null) remaining = Math.max(0, remaining - 1);
        }

        // 领奖：只有「非 SUCCESS 且需要联系方式」的奖品才需要领。
        // 实测所有积分/会员奖品抽到即 status=SUCCESS，自动到账，无需领取；
        // 之前按 claimed 字段判断（该字段不存在）导致把已完成的当成待领，
        // 逐个去领反而报「参数错误:DrawRecordID」。
        // P1-6：实物/月卡类奖品需要用户本人的联系方式——**只在请求显式给了
        // contact 时才领**，绝不自动填/伪造；没给就标 skipped 如实报告。
        let claimed = [];
        if (autoClaim) {
          const contact = String((body && body.contact) || '').trim();
          const after = await web.api.drawStatus(a.cookie, { agent });
          const pending = (after.ok ? after.my_prizes : []).filter(
            (p) => p.status && p.status !== 'SUCCESS' && p.draw_record_id,
          );
          for (const p of pending.slice(0, 10)) {
            const ptype = String(p.prize_type || '').trim().toUpperCase();
            const needsContact = p.need_contact === true || p.needContact === true
              || (ptype && ptype !== 'POINTS') || /实物/.test(String(p.prize_name || ''));
            if (needsContact && !contact) {
              claimed.push({
                prize: p.prize_name, ok: false, skipped: true,
                error: '实物/权益奖需要联系方式领取（请在请求里传 contact）',
              });
              continue;
            }
            const c = await web.api.claimPrize(a.cookie, p.draw_record_id, needsContact ? contact : undefined, { agent });
            claimed.push({ prize: p.prize_name, ok: c.ok, error: c.error || '' });
          }
        }

        // 抽到的奖品按类型汇总，让界面能直接说「抽到了什么」
        const finalStatus = await web.api.drawStatus(a.cookie, { agent });
        const wonPrizes = [];
        if (finalStatus.ok) {
          const before = new Set((st.my_prizes || []).map((p) => p.draw_record_id));
          for (const p of (finalStatus.my_prizes || [])) {
            if (!before.has(p.draw_record_id)) {
              wonPrizes.push({ name: p.prize_name, type: p.prize_type, value: p.prize_value, status: p.status });
            }
          }
        }

        // 一次抽奖可能连抽多次，按「每次抽到的奖品」逐条记录，
        // 这样记录页能列出具体中了什么而不是只写「抽了 N 次」。
        // 积分变化记在第一条上（整轮的总变化），避免每条都重复同一个数。
        const dp = records.pointsDelta(beforePoints, await records.pointsSnapshot(a.cookie, a));
        for (let i = 0; i < wonPrizes.length; i++) {
          const w = wonPrizes[i];
          records.append({
            type: 'draw', account_id: a.id, account: accounts.displayName(a),
            ok: true, prize: w.name, prize_type: w.type, prize_value: w.value,
            points_delta: i === 0 ? dp.delta : null,
            points_before: i === 0 ? dp.before : null,
            points_after: i === 0 ? dp.after : null,
          });
        }
        if (!wonPrizes.length && draws.length) {
          records.append({
            type: 'draw', account_id: a.id, account: accounts.displayName(a),
            ok: draws.some((d) => d.ok), count: draws.filter((d) => d.ok).length,
            points_delta: dp.delta, points_before: dp.before, points_after: dp.after,
          });
        }

        out.push({
          id: a.id, name: accounts.displayName(a), ok: true,
          before: beforeRemaining,
          drawn: draws.filter((d) => d.ok).length,
          remaining_after: draws.length ? draws[draws.length - 1].remaining_draws : beforeRemaining,
          cap_limited: dailyLeft <= 0 && beforeRemaining !== 0,
          results: draws,
          claimed,
          won: wonPrizes,
          points_delta: dp.delta,
        });
      } catch (e) {
        out.push({ id: a.id, name: accounts.displayName(a), ok: false, error: e.message });
      }
      }

      const total = out.reduce((s, r) => s + (r.drawn || 0), 0);
      require('../../admin/auth').audit('admin', 'draw_all', '', `抽奖 ${total} 次`);
      return sendJSON(res, 200, { results: out, drawn_count: total });
    },
  },
  {
    // 任务轮询开关与状态。间隔的定法（含抖动）写在 rationale 里一并返回，
    // 界面直接展示，避免「这个间隔是怎么来的」只能靠猜。
    method: 'GET',
    path: '/tasks/schedule',
    handler: ({ res }) => sendJSON(res, 200, taskScheduler.snapshot()),
  },
  {
    method: 'POST',
    path: '/tasks/schedule',
    handler: ({ res, body }) => {
      try {
        const r = taskScheduler.configure(body || {});
        require('../../admin/auth').audit('admin', 'task_schedule_config',
          r.enabled ? 'on' : 'off', `${r.minutes} 分钟`);
        return sendJSON(res, 200, r);
      } catch (e) {
        return sendJSON(res, 400, { error: e.message });
      }
    },
  },
  {
    // 立即跑一轮（不等定时器），用于验证配置
    method: 'POST',
    path: '/tasks/poll-now',
    handler: async ({ res }) => {
      const r = await taskScheduler.runOnce('manual');
      return sendJSON(res, 200, r);
    },
  },
  {
    // 操作记录：签到 / 任务 / 抽奖，按时间倒序。
    // 支持按账号、类型、天数过滤，前端用同一份数据出列表和日历两种视图。
    method: 'GET',
    path: '/records',
    handler: ({ res, req }) => {
      const q = (k) => (req.url.match(new RegExp(`[?&]${k}=([^&]*)`)) || [])[1];
      const limit = Math.min(1000, parseInt(q('limit') || '200', 10) || 200);
      const accountId = q('account_id') ? Number(safeDecode(q('account_id'))) : null;
      const type = q('type') ? safeDecode(q('type')) : null;
      const days = Math.min(180, Math.max(1, parseInt(q('days') || '30', 10) || 30));
      const since = Date.now() - days * 86400000;

      const { rows, total } = records.read({ limit, account_id: accountId, type, since });
      const daily = records.dailySummary(days);
      // 历史记录里的 account 是**写入当时冻结的字符串**：改昵称前写的那些行
      // 会永远停在占位名「账号 N」，而签到日历（实时解析）已经显示「张三」
      // ——同一页两个名字。记录本身是既成事实不该改写，但**显示名是账号的
      // 属性**，所以读取时按 account_id 重解析一次。账号已删除时回落到
      // 冻结值（那时它确实只剩这个名字了）。
      const nameOf = (id, fallback) => {
        const raw = accounts.getRaw(id);
        return raw ? accounts.displayName(raw) : (fallback || '');
      };
      for (const r of rows) r.account = nameOf(r.account_id, r.account);
      for (const d of daily) d.account = nameOf(d.account_id, d.account);
      return sendJSON(res, 200, {
        rows,
        total,
        days,
        // 日历视图要的按天聚合
        daily,
        // 记录类型与含义，前端据此渲染标签，避免各处自己硬编码
        types: {
          checkin: '签到',
          task: '任务',
          draw: '抽奖',
          // 每日奖励（分享广场 / 新手引导，2026-12-29 P47）
          reward: '每日奖励',
          // 服务端自动发放，不是本系统触发的动作，单独一类
          grant: '自动发放',
        },
      });
    },
  },
  {
    // 各账号的签到日历（直接取上游的 sign_in_days，不受本地记录起点限制）
    method: 'GET',
    path: '/checkin-calendar',
    handler: async ({ res, req }) => {
      const months = Math.min(6, Math.max(1, parseInt((req.url.match(/[?&]months=(\d+)/) || [])[1] || '1', 10)));
      const list = accounts.load().accounts.filter((a) => a.enabled);
      const out = [];

      for (const a of list) {
        // 出站代理（E 包收口补点）：配置非法该账号出错误行，其余账号照常
        let agent;
        try { agent = web.agentFor(a); } catch (e) {
          out.push({ account_id: a.id, name: accounts.displayName(a), ok: false, error: e.message });
          continue;
        }
        const info = await web.api.loginBonusInfo(a.cookie, { agent });
        out.push({
          account_id: a.id,
          name: accounts.displayName(a),
          nickname: a.nickname || '',
          ok: info.ok,
          error: info.ok ? '' : info.error,
          has_issued_today: info.ok ? info.has_issued : null,
          total_times: info.ok ? info.total_times : null,
          // 上游返回的是「哪些天签过」，这是权威数据；
          // 本地记录只能回答「我什么时候去点的」，两者互补
          sign_in_days: info.ok ? (info.sign_in_days || []) : [],
        });
      }
      return sendJSON(res, 200, { accounts: out, months });
    },
  },
  {
    // 仪表盘聚合：一次给全所有账号的关键指标，避免前端为每个账号发多次请求。
    //
    // 只聚合我们真实拥有的数据。参考实现里的「连败降权」「Redis 模式」
    // 在这套系统里没有对应机制（池是轮询 + 冷却，没有降权，也不用 Redis），
    // 所以不编造这两个字段——界面上缺一个格子好过填一个假数字。
    method: 'GET',
    path: '/dashboard',
    handler: async ({ res }) => {
      const list = accounts.load().accounts;
      // 与 /pool 同口径：探主网关（默认 9080），不是已废弃的 9084
      const gatewayPort = parseInt(
        process.env.DUMATE_ADMIN_GATEWAY_PORT || process.env.DUMATE2API_PORT || '9080', 10,
      );

      // 先补昵称再算指标：下面各处（健康快照、即将过期明细）都要用显示名，
      // 补完这一轮后续全部拿到真实昵称。**只对启用且昵称为空的账号**打上游，
      // 失败走负缓存——见 backfillAll 的注释。
      await backfillAll(list);

      // 网关的实时池状态（token 缓存、冷却）只在网关进程里，能读到就用，
      // 读不到也不影响其余指标
      const gw = await new Promise((resolve) => {
        const req = require('http').request(
          { host: '127.0.0.1', port: gatewayPort, path: '/health', method: 'GET', timeout: 3000 },
          (r) => {
            let d = '';
            r.setEncoding('utf8');
            r.on('data', (c) => { d += c; });
            r.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { resolve(null); } });
          },
        );
        req.on('error', () => resolve(null));
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.end();
      });

      // 每个账号的积分与订阅到期，用于健康快照。
      // 用缓存优先：仪表盘是高频页面，不必每次都为每个账号打一次上游。
      //
      // 顺路把**积分包的到期分布**算出来（顶部「即将过期」卡与明细表要用）。
      // 上游 packages 里每个包都带 left 与 expire_at，但原实现只挑了
      // subscription 的到期日，包维度整个丢了——于是答不出「哪些积分快作废」。
      //
      // **按天聚合而不是逐包列**：实测搭子单账号有 105 个包、其中 32 个同一天
      // 到期，逐包列出来是一屏噪音；按天合并后是几行，一眼看得出「哪天要损失多少」。
      // 并发上限（审计 2026-12-28，#38）：原先全量 Promise.all 打上游。
      const { mapLimit } = require('./bulk');
      const detail = await mapLimit(list, 4, async (a) => {
        const cachedFresh = a.points && a.points_at && Date.now() - a.points_at < 60_000;
        if (cachedFresh && a.points.expire_at) {
          return {
            id: a.id, points: a.points, expire_at: a.points.expire_at,
            expiring: a.points.expiring || [], cached: true,
          };
        }
        // 出站代理（E 包收口补点）：配置非法该账号出错误行，其余账号照常
        let agent;
        try { agent = web.agentFor(a); } catch (e) {
          return {
            id: a.id, points: a.points || null,
            expire_at: a.points ? a.points.expire_at : null,
            expiring: (a.points && a.points.expiring) || [],
            error: e.message,
          };
        }
        const r = await web.api.quotaOverview(a.cookie, { agent });
        if (!r.ok) {
          return {
            id: a.id, points: a.points || null,
            expire_at: a.points ? a.points.expire_at : null,
            expiring: (a.points && a.points.expiring) || [],
            error: r.error,
          };
        }
        const sub = (r.packages || []).find((p) => p.kind === 'subscription' && p.expire_at);
        const summary = {
          left: r.left, total: r.total, used: r.used,
          expire_at: sub ? sub.expire_at : null,
          subscribed: r.subscribed,
          expiring: aggregateExpiring(r.packages, a.id),
        };
        accounts.patchInternal(a.id, { points: summary, points_at: Date.now(), last_error: '' });
        return { id: a.id, points: summary, expire_at: summary.expire_at, expiring: summary.expiring };
      });

      const byId = new Map(detail.map((d) => [d.id, d]));
      const now = Date.now();

      const enriched = list.map((a) => {
        const d = byId.get(a.id) || {};
        const p = d.points || {};
        const daysLeft = d.expire_at ? Math.ceil((d.expire_at - now) / 86400000) : null;
        return {
          id: a.id,
          name: accounts.displayName(a),
          nickname: a.nickname || '',
          enabled: a.enabled,
          points: p.left !== undefined ? p.left : null,
          points_total: p.total !== undefined ? p.total : null,
          subscribed: !!p.subscribed,
          // 会员剩余天数：参考图的健康条用它当「寿命」
          days_left: daysLeft,
          // 账号存活天数（从 created_at 算到今天）。与 days_left 是两回事——
          // 那个是订阅有效期，这是账号用了多久。没有 created_at 就 null
          days_alive: a.created_at ? Math.floor((now - a.created_at) / 86400000) : null,
          expire_at: d.expire_at || null,
          checkin_result: (a.checkin && a.checkin.last_result) || '',
          last_error: a.last_error || '',
        };
      });

      const enabled = enriched.filter((a) => a.enabled);
      const withPoints = enabled.filter((a) => a.points !== null);
      // 低余额阈值：低于 200 视为需要注意（与参考图口径一致）
      const lowPoints = withPoints.filter((a) => a.points < 200).length;
      const expiringSoon = enabled.filter((a) => a.days_left !== null && a.days_left <= 7).length;

      // 即将过期的积分（按账号 × 到期日摊平，供仪表盘明细表）。
      // 与上面的 expiring_soon 不是一回事：那个数的是**账号订阅**快到期，
      // 这个是**积分包**快作废。两者都叫「即将过期」但含义不同，
      // 界面上要分开写，否则会把「订阅要续费」误读成「积分要没了」。
      const expiringPoints = [];
      for (const a of enriched) {
        const d = byId.get(a.id) || {};
        for (const x of (d.expiring || [])) {
          expiringPoints.push({
            account: accounts.displayName(a),
            accountId: a.id,
            date: x.date,
            points: x.points,
            count: x.count,
            sources: x.sources,
            daysLeft: x.daysLeft,
            // 最晚到期时刻（前端 ≤1 天显示小时用它）——这里是**重新映射**
            // 字段，不加 latest 前端就拿不到（2026-11-01）
            latest: x.latest,
          });
        }
      }
      expiringPoints.sort((x, y) => (x.date < y.date ? -1 : 1));

      // 临期快照（FEFO 数据源）：网关选号读它优先消耗临期积分。这里本就在
      // 拉额度概览，顺手落盘；快照陈旧时网关自动退回普通轮询，可用性
      // 不依赖这份数据（src/expiring.js）。按账号取最早到期日（latest）。
      // 概览失败的账号走 keepIds 保留旧条目——「查不到」不等于「无临期」
      const fefoMin = new Map();
      for (const x of expiringPoints) {
        const p = fefoMin.get(x.accountId);
        if (p == null || x.latest < p) fefoMin.set(x.accountId, x.latest);
      }
      expiringSnap.update('dumate',
        [...fefoMin].map(([accountId, nearest]) => ({ accountId, nearest })),
        { keepIds: [...byId.values()].filter((d) => d.error).map((d) => d.id) });

      return sendJSON(res, 200, {
        // 顶部卡片
        summary: {
          total: enriched.length,
          enabled: enabled.length,
          disabled: enriched.length - enabled.length,
          // 「有效期内」= 有凭证且订阅未过期
          valid: enabled.filter((a) => a.days_left === null || a.days_left > 0).length,
          expiring_soon: expiringSoon,
          low_points: lowPoints,
          // 已知余额的账号数：全部查不到时 points_left 只是空和 0，不能当「余额为零」显示
          points_known: withPoints.length,
          points_unknown: enabled.length - withPoints.length,
          points_left: withPoints.reduce((s, a) => s + (a.points || 0), 0),
          points_total: withPoints.reduce((s, a) => s + (a.points_total || 0), 0),
          // 30 天内会作废的积分合计（与 expiring_soon 的账号数分开报）
          expiring_points: Number(expiringPoints.reduce((s, x) => s + x.points, 0).toFixed(4)),
          expiring_days: 30,
        },
        // FEFO 快照的新鲜度（排障用：网关有没有在按临期优先选号）
        fefo: expiringSnap.info('dumate'),
        // 即将过期的积分明细（账号 × 到期日）。空数组 = 30 天内无损失
        expiring_points_rows: expiringPoints,
        // 上游/池状态
        upstream: (() => {
          // 主网关（9080）的 /health 不报账号数，用本地池状态补；
          // 网关未启动时这些数字没有意义，如实标 null 而不是填 0。
          const ps = (() => { try { accountPool.reloadIfChanged(); return { entries: list.map((a) => ({ id: a.id, enabled: a.enabled, ...accountPool.status(a.id) })) }; } catch (e) { return { entries: [] }; } })();
          const h = withPoolCounts(gw, ps);
          return {
            gateway_online: !!gw,
            gateway_port: gatewayPort,
            accounts_total: gw ? h.accounts_total : null,
            accounts_ready: gw ? h.accounts_ready : null,
            cooling: gw ? (ps.entries || []).filter((x) => x.cooling).length : null,
          };
        })(),
        accounts: enriched,
      });
    },
  },
  {
    // 账号池运维端点（GAP F6a,随施工包 A）。惩罚态落在 data/pool-state.json
    // （src/pool.js,跨进程共享）:这里的动作立即写盘,网关进程 5s 防抖落盘前会
    // 按记录级 rev（锁内单调版本号）吸纳本进程的更新,不会被覆盖。
    //
    // 动作语义:
    //   freeze  冻结（hard 冷却,余额恢复可解冻）
    //   revive  复活:清禁用+暂停+全部冷却+熔断+防误杀计数
    //   pause   暂停选号（不动惩罚域,保活/签到照常）
    //   resume  解除暂停
    //   balance 手动余额刷新:快照写入 + 余额>0 解冻硬冷却（签到→解冻闭环的
    //           手动等价,B 包把这条链路自动化）
    method: 'POST',
    path: '/pool/:id/freeze',
    handler: ({ res, params, body }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      const b = body || {};
      const ms = Number(b.ms != null ? b.ms : (Number(b.minutes) || 0) * 60000);
      if (!Number.isFinite(ms) || ms <= 0) return sendJSON(res, 400, { error: '缺少冻结时长（ms 或 minutes）' });
      accountPool.freeze(acc.id, ms, String(b.reason || '人工冻结'));
      require('../../admin/auth').audit('admin', 'pool_freeze', accounts.displayName(acc),
        `${Math.round(ms / 60000)} 分钟 ${b.reason || ''}`);
      return sendJSON(res, 200, { ok: true, state: accountPool.status(acc.id) });
    },
  },
  {
    method: 'POST',
    path: '/pool/:id/revive',
    handler: ({ res, params }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      accountPool.revive(acc.id);
      require('../../admin/auth').audit('admin', 'pool_revive', accounts.displayName(acc));
      return sendJSON(res, 200, { ok: true, state: accountPool.status(acc.id) });
    },
  },
  {
    method: 'POST',
    path: '/pool/:id/pause',
    handler: ({ res, params }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      accountPool.pause(acc.id);
      require('../../admin/auth').audit('admin', 'pool_pause', accounts.displayName(acc));
      return sendJSON(res, 200, { ok: true, state: accountPool.status(acc.id) });
    },
  },
  {
    method: 'POST',
    path: '/pool/:id/resume',
    handler: ({ res, params }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      accountPool.resume(acc.id);
      require('../../admin/auth').audit('admin', 'pool_resume', accounts.displayName(acc));
      return sendJSON(res, 200, { ok: true, state: accountPool.status(acc.id) });
    },
  },
  {
    method: 'POST',
    path: '/pool/:id/balance',
    handler: async ({ res, params }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      // 出站代理（E 包收口补点）：手动余额刷新与对话同出口，配置非法如实报 502
      let agent;
      try { agent = web.agentFor(acc); } catch (e) {
        return sendJSON(res, 502, { ok: false, error: e.message });
      }
      const r = await web.api.quotaOverview(acc.cookie, { agent });
      if (!r.ok) return sendJSON(res, 502, { ok: false, error: r.error, expired: !!r.expired });
      accountPool.setCredits(acc.id, r.left, r.total);
      const { unfrozen } = accountPool.reenableIfCredits(acc.id, r.left, r.total);
      // 余额流水观测（C 包挂钩）：手动刷新点，web 键位 = 裸 String(id)
      try { balanceHist.observe({ account: String(acc.id), channel: 'web', balance: r.left, source: 'manual' }); } catch (e) { /* 记账失败不影响刷新 */ }
      // 余额顺手回写账号记录（仪表盘复用现有缓存口径）
      accounts.patchInternal(acc.id, {
        points: { left: r.left, total: r.total, used: r.used },
        points_at: Date.now(),
        last_error: '',
      });
      require('../../admin/auth').audit('admin', 'pool_balance_refresh',
        accounts.displayName(acc), `left=${r.left}${unfrozen ? ',已解冻' : ''}`);
      return sendJSON(res, 200, {
        ok: true, left: r.left, total: r.total, unfrozen,
        state: accountPool.status(acc.id),
      });
    },
  },
  {
    method: 'GET',
    path: '/pool',
    handler: ({ res }) => {
      // 账号池的运行态（token 缓存、成功/失败计数、冷却）只存在于网关进程内，
      // 管理端是另一个进程读不到。这里返回「配置 + 最近一次探测结果」，
      // 需要实时运行态就查网关的 /health。
      //
      // 惩罚态（冷却/熔断/禁用/余额快照）已随施工包 A 落盘到 pool-state.json,
      // 管理端能直接读——先吸纳网关 5s 防抖内新写的内容再出视图。
      //
      // 探活对象是**主网关**（DUMATE_ADMIN_GATEWAY_PORT，默认 9080），不是 9084：
      // 9080 的 DUMATE_DUMATE_SOURCE=web（默认）就直接用这份网页凭证池跑模型，
      // 而 9084（web-gateway.js）是已废弃的独立入口。原先探 9084 会让界面恒显示
      // 「网关未启动」，与实际可用状态相反。
      const gatewayPort = parseInt(
        process.env.DUMATE_ADMIN_GATEWAY_PORT || process.env.DUMATE2API_PORT || '9080', 10,
      );
      accountPool.reloadIfChanged();
      const poolState = {
        counts: accountPool.counts(),
        entries: accounts.load().accounts.map((a) => ({
          id: a.id,
          name: accounts.displayName(a),
          ...accountPool.status(a.id),
        })),
      };
      const list = accounts.load().accounts.map((a) => ({
        id: a.id,
        name: accounts.displayName(a),
        nickname: a.nickname || '',
        enabled: a.enabled,
        last_error: a.last_error || '',
        points: a.points ? a.points.left : null,
        checkin_result: (a.checkin && a.checkin.last_result) || '',
      }));

      // 顺带探一下网关是否在跑，界面据此提示「先启动 9084」
      const req = require('http').request(
        { host: '127.0.0.1', port: gatewayPort, path: '/health', method: 'GET', timeout: 3000 },
        (r) => {
          let d = '';
          r.setEncoding('utf8');
          r.on('data', (c) => { d += c; });
          r.on('end', () => {
            let health = null;
            try { health = JSON.parse(d); } catch (e) { health = null; }
            sendJSON(res, 200, {
              gateway_port: gatewayPort,
              gateway_online: true,
              // 主网关（9080）的 /health 不报账号数（那是已废弃 9084 的字段），
              // 用本地池状态补齐，前端就能照旧显示「可用 N / 共 M」
              health: withPoolCounts(health, poolState),
              accounts: list,
              pool_state: poolState,
            });
          });
        },
      );
      req.on('error', () => sendJSON(res, 200, {
        gateway_port: gatewayPort,
        gateway_online: false,
        health: withPoolCounts(null, poolState),
        accounts: list,
        pool_state: poolState,
      }));
      req.on('timeout', () => { req.destroy(); });
      req.end();
    },
  },
  {
    // 只读限流诊断（2026-12-17 P2-4）：查上游 modelThrottleInfo（模型降级），
    // 不是用户级交互窗口（user_rate_limit_exceeded）——返回体 note 写明。
    // 不喂池、不改账号状态、不消耗积分（只读 GET）。
    method: 'GET',
    path: '/:id/rate-limit',
    handler: async ({ res, params }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      let agent;
      try { agent = web.agentFor(acc); } catch (e) {
        return sendJSON(res, 502, { ok: false, error: e.message });
      }
      const r = await web.api.rateLimitCheck(acc.cookie, { agent });
      if (!r.ok) return sendJSON(res, 502, { ok: false, error: r.error, expired: !!r.expired });
      const poolSt = accountPool.status(acc.id);
      return sendJSON(res, 200, {
        ok: true,
        id: acc.id,
        name: accounts.displayName(acc),
        throttled: r.throttled,
        model_throttle_info: r.model_throttle_info,
        // 本仓池状态（429 软冷却才是真正的用户级限流观测）
        cooling: !!(poolSt && poolSt.cooling),
        cool_kind: (poolSt && poolSt.cool_kind) || '',
        cool_remaining_s: (poolSt && poolSt.cool_remaining_s) || 0,
        note: '上游 rate_limit/check 只回答模型降级（modelThrottleInfo.throttled），不是用户级交互窗口；用户级限流看本仓池的软冷却',
      });
    },
  },
  {
    // 探测某账号能否跑模型（走一次真实的 1-token 调用）
    method: 'POST',
    path: '/:id/probe-model',
    handler: async ({ res, params }) => {
      const acc = accounts.getRaw(params[0]);
      if (!acc) return sendJSON(res, 404, { error: '账号不存在' });
      const r = await webPool.probe(acc.id);
      return sendJSON(res, r.ok ? 200 : 502, r);
    },
  },
];

module.exports = { routes, LOGIN_URL, doCheckin, doRewards, doCheckinAll, doRewardsAll, aggregateExpiring };
