// src/qwenwork/wallet-buckets.js - 千问办公钱包的「三桶 + 到期时间」推导（纯函数）
//
// 背景（2026-12-30，P61 ⑧-a）：`/user/wallets` 只给三个总额（daily / monthly /
// longterm）与一份 `active_wallets.wallets[]`（余额 + `valid_to`）。**池子与到期
// 时刻的对应关系上游没有直说**，社区实现（thelazylancer/cpa-qwenwork 的
// `quota.go`，源码核实 2026-12-30）按 `valid_to - now` 的远近归类：
//
//   ≤ 36 小时 → daily（每日额度，次日 0 点刷新）
//   ≤ 35 天   → 30d（月度额度）
//   其余      → longterm（充值/赠送的长期包）
//
// 这是**推导**不是上游字段：同一口径只在这里实现一次，`credits.fetchWallets`
// 与管理端都读它。`valid_to` 缺失/非法时给 null，不编时间。
//
// 时区固定 Asia/Shanghai（CST，UTC+8，无夏令时）——daily 的「次日 0 点」是
// 用户眼里的 0 点，不是 UTC 0 点。用固定偏移而不是 Intl 数据库：本仓跑在
// WSL / Docker / 最小镜像上也必须同一个结果。
const CST_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const DAILY_WINDOW_MS = 36 * 3600 * 1000;
const MONTHLY_WINDOW_MS = 35 * DAY_MS;

/** 下一个北京时间 0 点（毫秒）。正好在 0 点时返回「下一个」0 点。 */
function nextCstMidnight(nowMs) {
  const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const local = t + CST_OFFSET_MS;
  const dayStart = Math.floor(local / DAY_MS) * DAY_MS;
  return dayStart + DAY_MS - CST_OFFSET_MS;
}

/** `valid_to` → 毫秒；认不出返回 null（不拿 NaN 参与比较） */
function parseTime(v) {
  if (v == null) return null;
  const n = Date.parse(String(v));
  return Number.isFinite(n) ? n : null;
}

/**
 * 把 `active_wallets.wallets[]` 归类成三个窗口的**最早**到期时刻。
 *
 * 取最早（而不是最近）与社区实现一致：某个池子里最先到期的那笔就是用户该
 * 关心的「什么时候会少钱」。都有多笔时，取 min 才是能触发提醒的那个。
 *
 * @param {Array<{balance?:number, valid_to?:string}>} wallets
 * @param {number} nowMs
 * @returns {{dailyResetAt:number|null, monthlyResetAt:number|null, longtermExpiresAt:number|null}}
 */
function classifyWindows(wallets, nowMs) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  let daily = null;
  let monthly = null;
  let longterm = null;
  for (const w of Array.isArray(wallets) ? wallets : []) {
    const t = parseTime(w && w.valid_to);
    if (t == null) continue;
    const until = t - now;
    if (until <= DAILY_WINDOW_MS) {
      if (daily == null || t < daily) daily = t;
    } else if (until <= MONTHLY_WINDOW_MS) {
      if (monthly == null || t < monthly) monthly = t;
    } else if (longterm == null || t < longterm) {
      longterm = t;
    }
  }
  return { dailyResetAt: daily, monthlyResetAt: monthly, longtermExpiresAt: longterm };
}

function isoOf(ms) {
  return ms == null ? null : new Date(ms).toISOString();
}

/**
 * 三桶视图（余额 + 到期）。**余额未知（null）保持 null**——坏读时 caller 传
 * null，这里绝不补 0（「不知道」与「用完了」是两件事）。
 *
 * @param {object} opts
 * @param {number|null} opts.daily
 * @param {number|null} opts.monthly
 * @param {number|null} opts.longterm
 * @param {Array<{balance?:number, valid_to?:string}>} [opts.wallets] active_wallets 原样
 * @param {number} [opts.nowMs]
 * @returns {{dailyResetAt:string|null, monthlyResetAt:string|null,
 *            longtermExpiresAt:string|null,
 *            buckets:Array<{window:string, balance:number|null, resetAt:string|null}>}}
 */
function bucketsOf(opts = {}) {
  const now = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const win = classifyWindows(opts.wallets, now);
  // daily 的到期时刻：先看有没有 36 小时内的钱包（真有每日批次时用它），
  // 否则按「次日 0 点重置」给一个**约定时刻**。上游今天不再发每日额度
  // （2026-11-01 起 daily_credits 恒 0），这个时刻只用于展示/保护判定，
  // 不代表「有一笔钱会在那时到账」。
  const dailyReset = win.dailyResetAt != null ? win.dailyResetAt : nextCstMidnight(now);
  const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    // 「真的有 <36h 的每日批次」——**不是** dailyResetAt 非空（那有次日 0 点兜底）。
    // 每日积分保护要用这个判据区分「上游给了每日额度」与「按约定时刻兜底」。
    dailyWindowActive: win.dailyResetAt != null,
    dailyResetAt: isoOf(dailyReset),
    monthlyResetAt: isoOf(win.monthlyResetAt),
    longtermExpiresAt: isoOf(win.longtermExpiresAt),
    buckets: [
      { window: 'daily', balance: numOrNull(opts.daily), resetAt: isoOf(dailyReset) },
      { window: '30d', balance: numOrNull(opts.monthly), resetAt: isoOf(win.monthlyResetAt) },
      { window: 'longterm', balance: numOrNull(opts.longterm), resetAt: isoOf(win.longtermExpiresAt) },
    ],
  };
}

module.exports = {
  CST_OFFSET_MS,
  DAILY_WINDOW_MS,
  MONTHLY_WINDOW_MS,
  nextCstMidnight,
  parseTime,
  classifyWindows,
  bucketsOf,
};
