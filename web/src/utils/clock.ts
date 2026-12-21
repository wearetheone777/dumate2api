// web/src/utils/clock.ts - 页面级「现在」的共享时钟
//
// 为什么需要：token 到期、lastError 新鲜度这类 computed 里调用了 Date.now()，
// 但 Vue 只追踪响应式依赖——props/rows 不变时 computed 会一直缓存旧结果。
// 一个 5 分钟后过期的 token 会整页停留期间都显示「有效」，只有刷新页面才变。
//
// 做法：一个 30 秒走一格的全局 ref。组件在 computed 里读 nowTick.value，
// 到期/陈旧判定就会跨过阈值时自动失效。30 秒足够（token 到期窗口以小时计），
// 且只有一个定时器，不按组件各起一份。
import { ref } from 'vue'

export const nowTick = ref(Date.now())

let timer: ReturnType<typeof setInterval> | null = null

/** 在 app.mount 前调用一次；重复调用无副作用 */
export function startClock(intervalMs = 30_000): void {
  if (timer) return
  timer = setInterval(() => { nowTick.value = Date.now() }, intervalMs)
}