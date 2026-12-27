// 通道风控参数（P1-9）：管理端读写 livecfg.json 里的 throttle 表。
//
// 为什么单独一个 api 文件而不是塞进 system.ts：system.ts 装的是网关/上游
// 状态这类只读探测，这里是**写运行策略**（与 traeruntime.ts 同定位）。
import client from './client'

/** 单个旋钮：面板值 + 环境变量值 + 生效值与来源 */
export interface ThrottleKnob {
  /** 旋钮名（数组主形状里自带，前端按它渲染列，不再写死三键） */
  name?: string
  /** 该通道**是否有这个旋钮**。false = 后端没有消费点（如搭子无 retryMax：
   *  它的链路里没有播报修复），界面必须渲染成「—」而不是输入框——给一个能填
   *  却不生效的框，就是本仓最忌的「界面能填、后端不消费」。 */
  supported?: boolean
  /** 面板值（null = 未设，回落 env → 兜底） */
  panel: number | null
  /** 环境变量值（null = 未设） */
  envValue: number | null
  /** 该旋钮对应的环境变量名（界面要能告诉用户「改这个 env 也行」） */
  env: string
  /** 生效值来源（'unsupported' = 本通道无此旋钮，**不是**「没设」也不是「已关断」） */
  source: 'panel' | 'env' | 'default' | 'unsupported'
  /** 解析出的值；null = 交给兜底（此时看 fallback/effective） */
  value: number | null
  /** 兜底值（池默认 4 / 0 / repair 默认 1） */
  fallback: number
  /** 界面真正该显示的生效值；不支持时为 null（别显示兜底数字——那是假事实） */
  effective: number | null
}

export interface ThrottleChannel {
  channel: string
  label: string
  /** **数组主形状**：顺序即后端 throttle.KNOBS，前端照它渲染表头与单元格 */
  knobs: ThrottleKnob[]
  /** 同一批对象的按名映射（便捷取值用，不与数组漂移） */
  byName?: Record<string, ThrottleKnob>
  /** 该通道的特别说明（后端 knobHint 的行内副本，无则为空串） */
  hint?: string
}

/** 内联图片上限与压缩（P1-6）：字节上限 0 = 不限；maxEdge 是长边像素，0 = 不缩。 */
export interface ImageBudget {
  maxBytes: number
  maxTotalBytes: number
  maxEdge: number
  source: {
    maxBytes: 'panel' | 'env' | 'default'
    maxTotalBytes: 'panel' | 'env' | 'default'
    maxEdge: 'panel' | 'env' | 'default'
  }
  panel: { maxBytes: number; maxTotalBytes: number; maxEdge: number }
  env: { maxBytes: string; maxTotalBytes: string; maxEdge: string }
  /** 压缩结果缓存（键=原图指纹）。命中率低说明缓存没用，清掉即可 */
  cache: { entries: number; bytes: number; cap: number; hits: number; misses: number }
}

export interface ThrottleSnapshot {
  ok: boolean
  file: string
  throttleMaxMs: { value: number; source: 'panel' | 'env' | 'default'; panel: number; envValue: number | null }
  throttleMaxMsEnv: string
  fallback: { inflightMax: number; minIntervalMs: number; retryMax: number }
  /** 全部旋钮名与顺序（后端 throttle.KNOBS）——表头按每行 supported 取，不按它硬排 */
  knobs?: string[]
  /** 旋钮表头文案。**由后端下发**：文案与「后端到底消费不消费」是同一件事，
   *  写死在 Vue 里就会在通道增删旋钮时留下过时说法。前端只留兜底。 */
  knobLabels?: Record<string, string>
  /** 通道级说明（如搭子：间隔只约束新会话首轮、无短故障重试） */
  knobHint?: Record<string, string>
  channels: ThrottleChannel[]
  imageBudget: ImageBudget
}

/** patch 语义：{通道: {旋钮: 数值|null}}；null = 清该项；{通道: null} = 整条重置 */
export type ThrottlePatch = {
  throttle?: Record<string, Record<string, number | null> | null>
  throttleMaxMs?: number
  /** 字节；0 = 不限 */
  imageBudget?: { maxBytes?: number; maxTotalBytes?: number; maxEdge?: number }
}

export const throttleApi = {
  async get() {
    return client.get<ThrottleSnapshot>('/system/throttle')
  },
  async save(patch: ThrottlePatch) {
    return client.put('/system/config', patch)
  },
  /** 清图片压缩缓存（改了 maxEdge 之后必须清，否则旧结果仍按原图指纹命中） */
  async clearImageCache() {
    return client.post<{ ok: boolean; cleared: number }>('/system/image-cache/clear', {})
  },
  /**
   * 通道级人工恢复。uid 键位**两套**：直连通道是 `${channel}:${id}`，网页池
   * （搭子）账号是裸数字 id——后端对 dumate 按「非直连前缀」匹配，返回的 scope
   * 如实说明用了哪种匹配（'web-pool' / 'prefix:<ch>:' / 'all'）。
   */
  async revive(channel: string) {
    return client.post<{
      ok: boolean; channel: string; label: string; scope: string;
      revived: number; sick: number; total: number
    }>('/system/pool-revive', { channel })
  },
}

export default throttleApi
