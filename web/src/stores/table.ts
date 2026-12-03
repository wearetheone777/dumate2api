// web/src/stores/table.ts - 表格的跨页共享显示设置
//
// 为什么收敛：长表（请求日志、积分明细、模型表、账号表）此前一律写死
// `size="small"`，行高没有用户可控的入口。同一台机器上，一个想在一屏里
// 看 50 行的运维和一个想看清单元格里两行小字的排查者，面对的是同一副
// 密度——只能整体放大页面缩放，连带把侧栏、卡片、图表一起放大。
//
// 与 stores/ui.ts 的「阅读模式」分工：阅读模式改的是**排版尺度**（侧栏、
// 字号、数字），是全站性的；这里只改 **a-table 的行高档位**（紧凑/默认），
// 是表格这一个控件的。两者互不干扰，各存各的 localStorage 键。
//
// 持久化口径与 ui.ts 一致：隐私模式 localStorage 抛错时回落默认值，
// 不影响本次会话。

import { ref, watch } from 'vue'

export type TableDensity = 'compact' | 'default'

const LS_DENSITY = 'dumate.table.density'

function readDensity(): TableDensity {
  try {
    const raw = localStorage.getItem(LS_DENSITY)
    // 只认两个已知值；存了别的（旧版本、手改）一律回落默认档
    return raw === 'compact' ? 'compact' : 'default'
  } catch (e) {
    return 'default' // 隐私模式/禁用存储：按默认档走，不报错
  }
}

function writeDensity(v: TableDensity) {
  try { localStorage.setItem(LS_DENSITY, v) } catch (e) { /* 存不了不影响本次会话 */ }
}

/** a-table 的 size 取值：compact → 'small'，default → ''（AntD 默认行高）。
 *  直接透出给 `:size`，不在组件里再做一次映射——映射写两处迟早漂移。 */
export const tableDensity = ref<TableDensity>(readDensity())

/** 给 `<a-table :size="...">` 用：返回 'small' 或 ''（空串即 AntD 默认档）。 */
export function tableSize(): string {
  return tableDensity.value === 'compact' ? 'small' : ''
}

watch(tableDensity, (v) => { writeDensity(v) })

export const DENSITY_OPTIONS: Array<{ label: string; value: TableDensity; title: string }> = [
  { label: '紧凑', value: 'compact', title: '行高更密，一屏多看行（等同 a-table 的 small 档）' },
  { label: '默认', value: 'default', title: 'AntD 默认行高，单元格内容留更多呼吸' },
]
