/**
 * web/src/utils/debounce.ts — 高频触发的防抖 / 节流（与页面生命周期配套）
 *
 * 两个函数都不自动绑 onUnmounted——工具函数不知道调用方是组件还是普通模块，
 * 组件里必须显式 `onBeforeUnmount(cancel)`（本仓库的纪律：谁注册谁清理）。
 *
 * debounce：连续输入收敛成停手后一次调用（UsersView 的审计操作人，
 * 避免每敲一键打一次 500 行全量查询）。
 * throttle：resize / scroll 这类连续事件限制频率，保证最后一帧也会执行。
 */

export interface Debounced<T extends (...args: any[]) => any> {
  (...args: Parameters<T>): void
  /** 丢弃尚未执行的调用（组件卸载时必调） */
  cancel(): void
}

export function debounce<T extends (...args: any[]) => any>(fn: T, wait = 400): Debounced<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const run = (...args: Parameters<T>) => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      fn(...args)
    }, wait)
  }
  run.cancel = () => {
    if (timer) clearTimeout(timer)
    timer = null
  }
  return run
}

/** 节流：最多每 wait ms 执行一次，尾调用保证最终状态正确。 */
export function throttle<T extends (...args: any[]) => any>(fn: T, wait = 100): Debounced<T> {
  let last = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastArgs: Parameters<T> | null = null
  const invoke = (args: Parameters<T>) => {
    last = Date.now()
    fn(...args)
  }
  const run = (...args: Parameters<T>) => {
    const now = Date.now()
    lastArgs = args
    if (now - last >= wait) {
      if (timer) { clearTimeout(timer); timer = null }
      invoke(args)
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null
        if (lastArgs) invoke(lastArgs)
      }, wait - (now - last))
    }
  }
  run.cancel = () => {
    if (timer) clearTimeout(timer)
    timer = null
    lastArgs = null
    last = 0
  }
  return run
}
