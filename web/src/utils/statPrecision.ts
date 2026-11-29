// web/src/utils/statPrecision.ts - 统计卡精度的统一口径
//
// a-statistic 的 precision 是「固定位数」：precision=2 会把整数 0 渲染成
// 「0.00」、precision=4 会渲染成「3,074.0000」。同一张仪表盘里
// 搭子 13,229.43（2 位）、Qoder 3,074.0000（4 位）就是这么来的——
// 不是数据问题，是各卡片各自写死 precision 的漂移。
//
// 口径与 PointsView/WorkBuddy 卡已有的内联写法一致（2026-11-29 收敛成共享
// 工具）：整数不加小数尾巴，小数按该通道的位数保留。null/非数字返回
// undefined（a-statistic 对字符串值原样渲染，'—' 占位不受影响）。
export function smartPrecision(n: unknown, digits = 2): number | undefined {
  return typeof n === 'number' && !Number.isInteger(n) ? digits : undefined
}
