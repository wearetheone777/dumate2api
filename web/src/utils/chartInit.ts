// web/src/utils/chartInit.ts - ECharts 实例创建与模块注册（**唯一**的运行时 echarts 入口）
//
// 为什么单独一个文件（第二轮性能复查的核心结论）：
//
// `utils/chartTheme.ts` 里除了 `ensureChart` 之外全是纯常量与纯函数
// （SERIES / INK / TOOLTIP_BASE / applyChartDark / axisStyle / …），
// **一个 echarts 运行时对象都不碰**。但它顶部写的是
// `import * as echarts from 'echarts/core'` —— 于是一张静态 import 的网
// 把 echarts 拖进了**首屏关键路径**：
//
//   main.ts → stores/theme.ts → utils/chartTheme.ts → echarts/core
//
// 而 stores/theme.ts 只要 `applyChartDark`（切深色时改一批常量），
// theme.ts 却被整条 echarts 依赖链绑架。后果是实测的：构建产物的
// index.html 里 echarts（572.62 kB / gzip 194.44 kB）排在 modulepreload
// 名单里 —— **每个页面首屏都要下这 572 kB**，包括根本没有任何图表的
// 登录页 / 密钥页 / 聊天测试台 / 媒体页。
//
// 拆开之后：chartTheme.ts 变成纯模块（零 echarts 依赖），
// echarts 的运行时 import 只留在**真正画图的四个页面**里，而那四页
// 本来就是路由级懒加载的——不进它们的页面就完全不用下 echarts。
//
// 顺带收敛了四处重复的 `echarts.use([...])`：四个页面各注册自己那套
// 模块（折线/柱状/网格/tooltip/图例/缩放），漏注册一个就渲染不出对应
// 图表。这里一次性注册**全部**用到的模块，四个页面共用同一份。
// 体积不变——vite.config.ts 的 manualChunks 已把 echarts/zrender 整个
// 归到同一个 chunk，各页注册什么不影响块大小。

import * as echarts from 'echarts/core'
import { LineChart, BarChart } from 'echarts/charts'
import {
  GridComponent, TooltipComponent, LegendComponent, DataZoomComponent,
} from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { ECharts } from 'echarts/core'

// 全项目用到的 ECharts 模块，取四个图表页的并集：
//   UsageView      柱状：BarChart + Grid + Tooltip + Canvas
//   BalanceTrend   折线：LineChart + Grid + Tooltip + Legend + Canvas
//   PointsView     柱状：BarChart + Grid + Tooltip + Legend + Canvas
//   DashboardView  折线：LineChart + Grid + Tooltip + Legend + DataZoom + Canvas
echarts.use([
  LineChart, BarChart,
  GridComponent, TooltipComponent, LegendComponent, DataZoomComponent,
  CanvasRenderer,
])

/**
 * 确保实例挂在**当前** DOM 上。仪表盘的图表容器在 `v-if`（按通道分支）里，
 * 切通道销毁重建 DOM 后，模块变量仍指向旧实例——`setOption` 画在已脱离
 * DOM 的旧 canvas 上，新画布永远空白（确定性复现）。init 前判 DOM 归属，
 * 失联就 dispose 旧的并重建。
 */
export function ensureChart(inst: ECharts | null, el: HTMLElement): ECharts {
  if (inst && inst.getDom() === el) return inst
  inst?.dispose()
  return echarts.init(el)
}

export type { ECharts }
