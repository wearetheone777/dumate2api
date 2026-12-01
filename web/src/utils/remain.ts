/**
 * 积分/批次的剩余时间文案。
 *
 * 之前恒显示 ceil 后的整天数——最后一天会一直挂着「还剩 1 天」，
 * 看不出几小时后作废。规则：≥1 天显示「N 天 M 小时」（整小时为 0 时
 * 省掉小时——临期积分差半天就白扔，「还剩 2 天」读不出是 2 天 1 小时
 * 还是 2 天 23 小时），<1 天显示「N 小时」，<1 小时显示「N 分钟」。
 */
export function remainText(expiresAt: number | null | undefined): string {
  if (!expiresAt) return '—'
  const ms = expiresAt - Date.now()
  if (ms <= 0) return '已过期'
  const totalH = Math.floor(ms / 3600000)
  if (totalH >= 24) {
    const d = Math.floor(totalH / 24)
    const h = totalH % 24
    return h > 0 ? `还剩 ${d} 天 ${h} 小时` : `还剩 ${d} 天`
  }
  if (totalH >= 1) return `还剩 ${totalH} 小时`
  return `还剩 ${Math.max(1, Math.round(ms / 60000))} 分钟`
}

/** 剩余时间的警示色：不到 1 天红色（马上作废），7 天内橙色。 */
export function remainColor(expiresAt: number | null | undefined): string {
  if (!expiresAt) return 'default'
  const ms = expiresAt - Date.now()
  if (ms <= 0) return 'default'
  if (ms < 24 * 3600000) return 'red'
  if (ms < 7 * 24 * 3600000) return 'orange'
  return 'default'
}
