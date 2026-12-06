// web/src/utils/exportCsv.ts - 表格行导出 CSV 的统一实现
//
// 为什么收敛：此前只有 UsageView 有一份客户端 CSV 生成（月度账单走后端，
// 用量聚合表走前端），其它长表（请求日志、积分明细、账号列表、审计日志）
// 都没有导出。要导出就得各页抄一份 csvCell + Blob + 下载，复制粘贴必然
// 在公式注入防护、BOM、文件名这几处漂移。
//
// 口径与 UsageView 已有的 `csvCellOf` 完全一致（公式注入防护 + 引号转义 +
// UTF-8 BOM），这里只是把它提成共享函数，让各页直接传「表头 + 行数据」。
// 行数据由调用方给「把一行变成单元格数组」的函数，组件不猜字段——
// 各页的列是自定义渲染的（模型名带 tag、积分带颜色），导出取原始值，
// 不在导出时重新格式化（避免导出值与界面显示对不上）。

/** 单元格 → CSV 文本：公式注入防护（前导 = + - @ 加单引号）+ 引号转义。
 *  与月度账单（后端 monthly-billing.js csvCell）同款口径，前后端两处一致。 */
export function csvCell(v: unknown): string {
  let s = String(v == null ? '' : v)
  if (/^\s*[=+\-@]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** 用 BOM + CRLF 拼成完整 CSV 文本（BOM 让 Excel 正确认 UTF-8，CRLF 与
 *  月度账单一致，跨平台打开不串行）。 */
export function buildCsv(head: string[], rows: string[][]): string {
  return '﻿' + [head.join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n')
}

/** 触发浏览器下载一个 CSV 文件。纯 DOM 操作，无副作用、无网络。 */
export function downloadCsv(filename: string, csv: string): void {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

/** 一步导出：拼装 + 下载。head 是表头文字数组，rowOf 把一行原始数据
 *  变成单元格数组。返回生成的文件名，便于调用方在 toast 里复述。
 *  泛型保留行类型，调用方拿到的是它自己的行类型，不用先断言成 unknown。 */
export function exportRowsCsv<T>(
  filename: string,
  head: string[],
  rows: T[],
  rowOf: (row: T) => (string | number)[],
): string {
  const data = rows.map((r) => rowOf(r).map((v) => (v == null ? '' : String(v))))
  downloadCsv(filename, buildCsv(head, data))
  return filename
}
