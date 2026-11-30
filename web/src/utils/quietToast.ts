// web/src/utils/quietToast.ts - 自动刷新路径的错误提示去重
//
// useAutoRefresh 挂着 load() 的页面（余额趋势 / 告警与指标），接口一坏
// 就会每个刷新周期弹一次 message.error——10s 档 = 每分钟 6 条同样的
// toast，把屏幕当告警灯刷，真正的新错误反而被淹没。
//
// 口径：同一个失败键**连续失败只弹第一次**，成功后复位（clearQuietError）
// ——连续失败期间静默，但恢复再坏的会重新弹。手动动作（按钮触发的
// observeNow / 导出等）不经过这里，保持即时反馈。
const failed = new Set<string>()

export function quietError(show: (msg: string) => void, key: string, msg: string): void {
  if (failed.has(key)) return
  failed.add(key)
  show(msg)
}

export function clearQuietError(key: string): void {
  failed.delete(key)
}
