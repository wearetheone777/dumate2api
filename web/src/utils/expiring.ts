// web/src/utils/expiring.ts - 「即将过期的积分」行的统一形状与聚合
//
// 五个通道（搭子/千问/TRAE/Qoder/WorkBuddy）的临期数据形状各不相同：
// 搭子按「账号×到期日」由后端聚合好，TRAE/WorkBuddy 逐额度包，千问逐钱包，
// Qoder 逐批次。此前每家用自己的一套列和渲染（同一个仪表盘上出现两张不同
// 的到期表），2026-12-07 统一成同一张表：账号 → 到期日 → 将作废 → 来源 → 剩余。
//
// 聚合口径：按「账号 × 到期日（本地时区）」分组，与搭子后端的聚合方式一致。
// 金额未知（null）**不参与求和**——组里只要有一笔未知，整组显示 —，
// 不补 0（未知 ≠ 没有，项目既定口径）。

export interface ExpiringRow {
  key: string
  account: string
  /** 到期日 yyyy-MM-dd（本地时区） */
  date: string
  /** 该日将作废的积分/credits。null = 有金额未知，如实 — 不补 0 */
  points: number | null
  /** 该日包含几个额度包/批次。null = 数据源不是按包的（千问按钱包） */
  count: number | null
  /** 来源标签（中文）。空数组显示 — */
  sources: string[]
  /** 该日最晚的到期时刻——「剩余」列用最晚的（整日结束前最后期限） */
  latest: number | null
}

export interface RawExpiringItem {
  account: string
  /** 到期时刻（ms） */
  at: number
  /** 金额。null = 未知 */
  amount: number | null
  /** 来源标签（可选，会去重） */
  source?: string
}

/** 本地时区的 yyyy-MM-dd。不要用 toISOString()（UTC 会把东八区的凌晨
 *  归到前一天，到期日整体错一天） */
export function dateKeyOf(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 把逐包/逐批/逐钱包的临期条目聚合成「账号 × 到期日」行。
 * @param countLabel 是否显示「（N 个包）」。千问的条目是钱包不是包，
 *   传 false —— 钱包数不是一个有意义的口径，显示「1 个包」会误导。
 */
export function groupExpiringRows(
  items: RawExpiringItem[],
  opts: { countLabel?: boolean } = {},
): ExpiringRow[] {
  const countLabel = opts.countLabel !== false
  const map = new Map<string, ExpiringRow & { amountUnknown: boolean }>()
  for (const it of items) {
    if (!Number.isFinite(it.at)) continue
    const date = dateKeyOf(it.at)
    const key = `${it.account}\u0000${date}`
    const g = map.get(key)
    if (!g) {
      map.set(key, {
        key,
        account: it.account,
        date,
        points: it.amount,
        count: countLabel ? 1 : null,
        sources: it.source ? [it.source] : [],
        latest: it.at,
        amountUnknown: it.amount == null,
      })
    } else {
      if (countLabel) g.count = (g.count ?? 0) + 1
      g.latest = Math.max(g.latest ?? 0, it.at)
      if (it.amount == null) g.amountUnknown = true
      else g.points = (g.points ?? 0) + it.amount
      if (it.source && !g.sources.includes(it.source)) g.sources.push(it.source)
    }
  }
  return [...map.values()]
    .map((g) => ({
      key: g.key,
      account: g.account,
      date: g.date,
      points: g.amountUnknown ? null : g.points,
      count: g.count,
      sources: g.sources,
      latest: g.latest,
    }))
    .sort((a, b) => (a.latest ?? 0) - (b.latest ?? 0))
}

/** 行合计（表头「合计 X」用）。空表或有未知金额时为 null —— 界面上显示 —
 *  而不是把已知部分当成全量 */
export function totalOf(rows: ExpiringRow[]): number | null {
  if (!rows.length) return null
  if (rows.some((r) => r.points == null)) return null
  return rows.reduce((s, r) => s + (r.points || 0), 0)
}
