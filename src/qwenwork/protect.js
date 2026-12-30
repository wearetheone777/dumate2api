// src/qwenwork/protect.js - 千问办公「每日积分保护」（2026-12-30，P61 ⑧-a）
//
// 目的：daily 额度耗尽后继续用号，消耗会落到 monthly、再落到**不可再生的**
// longterm 充值包上。保护的做法是——daily 余额低于阈值时，把该账号整体
// 暂不可用到**次日 00:00（Asia/Shanghai）**，期间客户端收到 429 + Retry-After
// （可重试，不是硬失败）。
//
// 口径来源（源码核实 2026-12-30）：thelazylancer/cpa-qwenwork 的
// `internal/qwenwork/quota.go` 的 `checkDailyCreditProtection` 与 `config.go`：
//   · 开关 `daily_credit_protection` 默认 **false**，阈值 `daily_credit_reserve`
//     默认 1.0 credits，可按账号覆盖；
//   · 判据：开关开 && 有 daily 桶 && 非企业号 && `dailyBalance <= reserve`；
//   · 处置：**整个账号**（所有模型，不豁免免费档——她的实现里没有模型维度）
//     在 `nextCSTDayStart` 之前不可用，HTTP 429 + Retry-After（最少 60 秒）。
//
// 与本仓的三处差异（都是「静默故障」防线，不是口味）：
//   1. **阈值必须显式设 > 0 才生效**（未设 = 关）。社区默认 1.0 会让「只开了
//      开关」的部署立刻按 1.0 判定，而我们没有任何 UI 提示阈值是多少。
//   2. **额外要求「确实有可保护的东西」**：`longterm > 0` 或真有 <36h 的每日
//      批次（`dailyWindowActive`）。社区只看 `daily <= reserve`——在「上游已停发
//      每日额度（daily 恒 0）+ longterm 为 0」的账号上（2026-12-30 真机现状：
//      daily 0 / monthly 777.87 / longterm 0），照抄会把**整条通道永久封到次日**
//      却什么也没保护。宁可少拦，也不让默认关也带着这个坑。
//   3. 只对**对话请求**生效（`index.send` 选号前 / MaaS 请求前），管理端探针
//      （`opts.probe`）与只读接口不受影响——保护和「账号能不能跑」是两件事。
//
// 开关（均现读 env，改完不用重启）：
//   DUMATE_QWENWORK_DAILY_PROTECT=1          启用
//   DUMATE_QWENWORK_DAILY_PROTECT_THRESHOLD  阈值（credits，必须 > 0）
//
// 判定是纯函数（`decide`），I/O 只在 `guard` 里，便于离线测。
const buckets = require('./wallet-buckets');

const DAYS = 86400000;
const MIN_RETRY_MS = 60000;

function envOn(name) {
  return /^(1|on|true|yes)$/i.test(String(process.env[name] || '').trim());
}

/** 开关打开了吗（只看开关，不看阈值） */
function enabled() {
  return envOn('DUMATE_QWENWORK_DAILY_PROTECT');
}

/** 阈值；0 / 未设 / 非法 = 0（表示不生效） */
function threshold() {
  const n = Number(String(process.env.DUMATE_QWENWORK_DAILY_PROTECT_THRESHOLD || '').trim());
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 实际生效 = 开关开 && 阈值 > 0 */
function active() {
  return enabled() && threshold() > 0;
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * 单个账号要不要拦（纯函数）。
 *
 * @param {object|null} wallet `credits.fetchWallets` 的结果（要有 ok / daily /
 *   longterm / dailyResetAt / dailyWindowActive）
 * @param {{threshold:number, nowMs?:number}} opts
 * @returns {{blocked:boolean, retryAfterMs?:number, resetAtMs?:number,
 *            reason?:string, skipped?:string}}
 */
function decide(wallet, opts = {}) {
  const th = Number(opts.threshold);
  if (!Number.isFinite(th) || th <= 0) return { blocked: false, skipped: 'no_threshold' };
  if (!wallet || wallet.ok !== true) return { blocked: false, skipped: 'no_wallet' };
  const daily = num(wallet.daily);
  // 坏读（null）时余额未知——不当成 0 拦人（同上「余额 null ≠ 0」纪律）
  if (daily == null) return { blocked: false, skipped: 'daily_unknown' };
  if (daily > th) return { blocked: false };
  const longterm = num(wallet.longterm);
  const eligible = wallet.dailyWindowActive === true || (longterm != null && longterm > 0);
  if (!eligible) return { blocked: false, skipped: 'nothing_to_protect' };
  const now = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  let resetAt = buckets.parseTime(wallet.dailyResetAt);
  if (resetAt == null || resetAt <= now) resetAt = buckets.nextCstMidnight(now);
  const retryAfterMs = Math.max(MIN_RETRY_MS, resetAt - now);
  const when = new Date(resetAt + buckets.CST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
  return {
    blocked: true,
    retryAfterMs,
    resetAtMs: resetAt,
    reason: `每日积分保护：该账号 daily 余额 ${daily} ≤ 阈值 ${th}`
      + `（保护 longterm ${longterm == null ? '未知' : longterm}），`
      + `暂停到北京时间 ${when}`,
  };
}

// 同一账号的告警节流：保护一旦触发，每个请求都会命中——不节流就是刷屏。
const lastLogAt = new Map();
const LOG_INTERVAL_MS = 10 * 60000;

function logBlock(key, reason, log) {
  const now = Date.now();
  const last = lastLogAt.get(key) || 0;
  if (now - last < LOG_INTERVAL_MS) return;
  lastLogAt.set(key, now);
  try { log(`[qwenwork] ${reason}`); } catch (e) { /* 日志失败不影响请求 */ }
}

/**
 * 过滤一批候选账号：返回被拦的账号（账号 id → {reason,retryAfterMs}）。
 *
 * 失败**不拦**（fail-open）：余额读不到时放行——保护是优化，不能因为它自己
 * 挂了让通道整体不可用（与「余额 null ≠ 0」同一取向）。
 *
 * @param {Array<object>} accounts authStore.findUsable() 的形状（要有 id）
 * @param {object} [deps] {fetchWallets, now, log} 仅测试注入
 * @returns {Promise<{active:boolean, blocked:Map<string,object>, checked:number,
 *                    errors:Array<{id:string,error:string}>}>}
 */
async function guard(accounts, deps = {}) {
  const out = { active: false, blocked: new Map(), checked: 0, errors: [] };
  if (!active()) return out;
  const list = Array.isArray(accounts) ? accounts.filter(Boolean) : [];
  if (!list.length) return out;
  out.active = true;
  const fetchWallets = deps.fetchWallets || require('./credits').fetchWallets;
  const nowMs = deps.now ? Number(deps.now()) : Date.now();
  const log = deps.log || ((m) => console.warn(m));
  const th = threshold();
  await Promise.all(list.map(async (a) => {
    let w = null;
    try {
      // 不 force：30s 缓存里的余额就够判（多打一次余额接口等于把每个请求放大）
      w = await fetchWallets({ account: a });
    } catch (e) {
      out.errors.push({ id: String(a.id), error: String((e && e.message) || e).slice(0, 120) });
      return;
    }
    out.checked++;
    const d = decide(w, { threshold: th, nowMs });
    if (!d.blocked) return;
    const key = String(a.id);
    out.blocked.set(key, { reason: d.reason, retryAfterMs: d.retryAfterMs, resetAtMs: d.resetAtMs });
    logBlock(key, d.reason, log);
  }));
  return out;
}

/** 全部候选都被拦时构造的 429（带 Retry-After，客户端会退避而不是放弃） */
function blockedError(blocked, opts = {}) {
  const entries = [...(blocked instanceof Map ? blocked.values() : [])];
  const wait = entries.reduce((m, x) => Math.max(m, Number(x && x.retryAfterMs) || 0), 0);
  const reason = (entries[0] && entries[0].reason) || '每日积分保护生效中';
  const err = new Error(`${reason}（所有可用账号都在保护期内，等额度重置后自动恢复）`);
  err.statusCode = 429;
  err.code = 'daily_protect';
  if (wait > 0) err.retryAfterMs = wait;
  // 保护是**网关挡的**（没出网），与上游限流区分开（issue #35 的 rateLimitSource 口径）
  err.rateLimitSource = 'gateway';
  return err;
}

/** 仅测试：清告警节流表 */
function _resetLogState() {
  lastLogAt.clear();
}

module.exports = {
  enabled,
  threshold,
  active,
  decide,
  guard,
  blockedError,
  _resetLogState,
  MIN_RETRY_MS,
  DAYS,
};
