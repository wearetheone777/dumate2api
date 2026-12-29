// web/src/utils/dailyRewards.ts - 每日奖励展示口径（分享广场 / 新手引导）
//
// 两个页面（账号管理、积分明细）都要说「这批奖励成了没有」，文案口径必须
// 一致。最容易写错的是 `claimed + points === null`：那是「上游确认了动作、
// 但 totalPoints 差额不可测」，必须显示「积分未知」，不能写 +0（0 会被读成
// 这次没给分，与没测到是两件事——CLAUDE.md：余额 null ≠ 0）。
import type { DailyRewardItem } from '@/api/webaccounts'

/** 卡片上的二字/短形态 */
export function rewardShort(r: DailyRewardItem): string {
  if (r.state === 'claimed') return r.points == null ? '已领（积分未知）' : `+${r.points}`
  if (r.state === 'done') return r.already ? '今日已领' : '今日无'
  if (r.state === 'manual') return '需手动'
  return '失败'
}

export function rewardColor(r: DailyRewardItem): string {
  if (r.state === 'claimed') return 'green'
  if (r.state === 'manual') return 'blue'
  if (r.state === 'failed') return 'red'
  return 'default'
}

/** toast / 明细行的一句话形态 */
export function rewardLine(label: string, r?: DailyRewardItem | null): string {
  if (!r) return `${label}：未执行`
  if (r.state === 'claimed') {
    return `${label}：已领${r.points == null ? '（积分差额未观测到）' : ` +${r.points}`}`
  }
  if (r.state === 'done') return `${label}：${r.already ? '今日已领' : '今日无可领'}`
  if (r.state === 'manual') return `${label}：需手动——${r.error || '需在客户端完成偏好选择'}`
  return `${label}：失败——${r.error || '未说明原因'}`
}
