// web/src/utils/format.ts - 展示格式化的统一口径（纯函数，无依赖）
//
// 为什么收敛：同一批 token 数 / 耗时 / 时间戳在各页各写一份 toLocaleString，
// 阈值与位数各自漂移（compact 有 4 份：1e4/k、1e3/K、1e6/M(2)、1e6/M(1)；
// fmtMs 有 1 位与 2 位两种）——同一列数字跨页对不上，读者会怀疑显示坏了。
//
// 口径对齐现状中的多数派，迁移后各页显示以这里为准：
//   - compact：B/M 两位小数、K 一位（与 Dashboard/Keys 现状一致；
//     UsageView 的 B/M 一位小数升为两位，更精确）
//   - fmtMs：≥1s 显示两位小数的秒，否则毫秒（PointsView 的一位小数升为两位）
//   - 时间一律 24 小时制（控制台语境；AccountView/KeysView 的 dateText
//     原为 12 小时制，迁移后统一 24h）
//   - 千问积分 4 位小数（单次消耗 0.0025 级，2 位会全显示成 0）
//
// ReqLogsView 的 compact（阈值 1e4、小写 k）刻意**不迁移**：请求日志表
// 高频出现 4 位数 token 数，按 1e3 缩写会把 9876 显示成 9.9K——那是
// 该页的刻意行为，不是漂移。

/** 全量时间戳：zh-CN 24 小时制（yyyy/M/d hh:mm:ss）；空值如实 '—' */
export function fmtTime(ts: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—'
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}

/** 紧凑时间戳：yyyy-MM-dd HH:mm（补零、无秒）。表格窄列里秒位没有信息量时用——
 *  「上次登录/上次签到」只到分。与 fmtTime 的区别刻意保留，别互相替换 */
export function fmtTimeCompact(ts: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 短时间戳：月/日 时:分（列表里同一天的行占多数时用，省宽度）。24 小时制 */
export function fmtTimeShort(ts: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—'
  return new Date(ts).toLocaleString('zh-CN', {
    hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
}

/** 纯时钟：HH:mm:ss（「更新于 02:04:36」这类只关心时刻、不关心日期的位置） */
export function fmtClock(ts: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—'
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })
}

/** 纯日期：yyyy/M/d（只关心「哪天」，不要时分秒的位置——到期日、发放日）。
 *  空值如实 '—'。之前各页各写一份 `new Date(x).toLocaleDateString('zh-CN')`，
 *  统一到这里，口径与 fmtTime 一致（24h、空值 '—'）。 */
export function fmtDate(ts: number | null | undefined): string {
  if (ts == null || !Number.isFinite(ts)) return '—'
  return new Date(ts).toLocaleDateString('zh-CN', { hour12: false })
}

/** 耗时：秒/毫秒自动切换；空值如实 '—' */
export function fmtMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`
}

/**
 * 时间跨度（不是耗时）：分钟级会话用 s/m/h 三档，够读且不出现「3600s」。
 * 与 fmtMs 分工明确——那个量的是单次请求（毫秒有意义），这个量的是一串请求
 * 从首轮到末轮之间跨了多久（毫秒位没有信息量，写出来只会吵眼）。
 */
export function fmtDur(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
  const h = Math.floor(ms / 3_600_000)
  const m = Math.round((ms % 3_600_000) / 60_000)
  return m ? `${h}h${m}m` : `${h}h`
}

/** 文本版紧凑数：12.3K / 4.56M / 1.23B（轴上用的在 chartTheme.compactNum，别混用） */
export function compact(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  const abs = Math.abs(n)
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (abs >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(n)
}

/** 千问积分：4 位小数（实测单次消耗 0.0025，按 2 位显示会变成 0） */
export function fmtQw(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 4 })
}

/**
 * 一般数值的千分位格式：zh-CN、`digits` 位小数（默认 2）、空值 '—'。
 *
 * 为什么需要它：页面里此前散落 20 多处 `n.toLocaleString('zh-CN')`，各自带
 * 不同的 `maximumFractionDigits`（2 / 4 / 0 / 不传），同一列数字在不同页面
 * 显示精度不一致，读者会怀疑某处显示坏了。这里把「千分位 + 精度」收敛成单一
 * 口径，页面只需要表达「这个数要几位小数」，不用自己拼选项对象。
 *
 * - `digits` 传 0 是**整数口径**（token 数、请求数这类不会带小数的量）
 * - 需要千问积分精度的用 fmtQw，别用它传 4
 */
export function fmtNum(n: number | null | undefined, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return Number(n).toLocaleString('zh-CN', { maximumFractionDigits: digits })
}

/** 整数口径的千分位：token 数、请求数、账号数。空值 '—'（与 0 区分，不补 0） */
export function fmtInt(n: number | null | undefined): string {
  return fmtNum(n, 0)
}

/** 字节 → 人眼可读（B / KB 一位 / MB 与 GB 两位）。data/ 总量会过 1GB，必须有 GB 档。
 *  ReqLogsView 另有一份本地 fmtBytes 刻意不迁移：它的口径与后端
 *  image-budget.human 逐字对齐（KB 取整、无 B 档），前端单方面改就两处对不上。 */
export function fmtBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  const v = Math.max(0, n)
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(2)} MB`
  return `${(v / 1024 ** 3).toFixed(2)} GB`
}
