// web/src/utils/tableScope.ts - 给 AntD 表格的表头补 scope="col"
//
// AntD 的 a-table 不给 <th> 输出 scope 属性（查 vc-table/Cell：表头单元格
// 只渲染文本与排序图标，没有 scope）。HTML 规范里 <th> 的 scope 默认是
// "auto"，浏览器与多数屏幕阅读器能靠表格结构推断列关联，但在长表、
// 复杂表头（多级表头/固定列/展开行）下推断不可靠，朗读会变成
// 「时间 2026/12/2 路径 /v1/messages …」这种没有列名的流水账。
//
// AntD 不提供 column 级自定义 th 属性的官方入口，逐表改 125 处不现实，
// 故在这里做一次全局后处理：表格渲染完成后把 thead 里的 th 补上 scope。
// 只读 DOM 属性、不改结构，不影响样式与交互。
//
// 用 MutationObserver 而不是轮询：AntD 表格会在数据变化/切 tab/展开行时
// 重建表头 DOM，observer 能在节点插入的瞬间补上；轮询会漏且费 CPU。

let observer: MutationObserver | null = null
let scheduled = false

/** 给一个 thead 内的表头单元格补 scope=col */
function scopeThead(thead: HTMLElement) {
  for (const th of Array.from(thead.querySelectorAll('th'))) {
    if (!th.getAttribute('scope')) th.setAttribute('scope', 'col')
  }
}

/** 给一个表格容器内的表头单元格补 scope */
function scopeTable(table: HTMLElement) {
  const thead = table.querySelector('thead')
  if (!thead) return
  scopeThead(thead)
}

function scopeAll(root: ParentNode = document) {
  // AntD 的 <table> 本身没有类名（ant-table 在外层 wrapper 上），
  // 所以按「有 thead 且 th 是列头」来认，不靠类名
  for (const table of Array.from(root.querySelectorAll('table'))) {
    if (!table.querySelector('thead')) continue
    scopeTable(table as HTMLElement)
  }
}

/**
 * 启动表头 scope 后处理。
 * @param root 观察根节点（默认 document.body）
 */
export function installTableScope(root: ParentNode = document.body) {
  if (typeof MutationObserver === 'undefined') return
  if (!observer) {
    observer = new MutationObserver((records) => {
      // 一次 DOM 变更可能带来很多节点，合并到一帧处理
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        // 只处理本次新增的表头，不全量重扫：表格多时全量遍历是白费力气
        for (const rec of records) {
          for (const node of Array.from(rec.addedNodes)) {
            if (!(node instanceof HTMLElement)) continue
            if (node.tagName === 'TABLE') { scopeTable(node); continue }
            // 新增节点可能在已有的 thead 里追加 th（AntD 固定列/行号列是
            // 这样加的），此时要把该 thead 下的表头整体补一遍
            const thead = node.closest('thead')
            if (thead) { scopeThead(thead); continue }
            for (const th of Array.from(node.querySelectorAll?.('th') || [])) {
              if (!th.getAttribute('scope')) th.setAttribute('scope', 'col')
            }
          }
        }
      })
    })
  }
  observer.disconnect()
  observer.observe(root, { childList: true, subtree: true })
  scopeAll()
}

/** 停止后处理（测试与卸载用） */
export function uninstallTableScope() {
  observer?.disconnect()
  observer = null
}
