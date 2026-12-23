// web/src/api/modelinfo.ts - 三条通道的模型信息（统一形状）
import client from '@/api/client'

/** 字段来源：决定这个数字能不能信 */
// 'desktop' = 来自搭子桌面客户端的模型清单（dumate-catalog）。
// 与 'measured' 严格区分：清单是客户端**声明**的值，本仓没有实测过。
export type ModelFieldSource = 'upstream' | 'measured' | 'config' | 'desktop' | 'server'

export interface ModelInfoRow {
  id: string
  name: string
  /** 调用时用的全名（带通道前缀） */
  prefixed: string
  channel: 'dumate' | 'qwenwork' | 'traework' | 'qoder'
  /** 上游原生名字（非别名） */
  native: boolean
  /** 别名指向的目标 */
  target: string
  /** 消耗倍率。**只有 TRAE 与 Qoder 的上游给**，其余通道为 null（显示 —，不补 0） */
  rate: number | null
  rateSource: ModelFieldSource | null
  /** 倍率单位：pts/1k_out（双点解斜率，纯 output）或 pts/1k_tok（单次前后差，综合） */
  rateUnit?: string | null
  rateUnitText?: string | null
  /** 上次实测时刻（新鲜或过期都有；无缓存为 null） */
  rateMeasuredAt?: number | null
  /** 距上次实测过了多少天 */
  rateAgeDays?: number | null
  /** 实测倍率已过 7 天 TTL：rate 为 null，上次值在 rateStale* 里（只能标「已过期」，不能当权威） */
  rateStale?: boolean
  rateStaleValue?: number | null
  rateStaleUnit?: string | null
  rateStaleUnitText?: string | null
  /** 较上一次不同测量值的变化率（%）：正=变贵、负=变便宜；没得比时为 null */
  ratePrev?: number | null
  ratePrevAt?: number | null
  rateDriftPct?: number | null
  /** 同后端的其他模型名（后端已合并成一行，这里列出来别丢信息） */
  alsoKnownAs?: string[]
  /** 实际落到的后端（合并与倍率取数的键） */
  backend?: string
  /** 该名字是否在本仓实测集合里（桌面清单条目用；其他通道不填） */
  verified?: boolean
  /**
   * P1-3 模型可用性探针结论（2026-12-17，只有搭子有；没有/过期 = null）。
   * ok 200 / dead 404 / required_headers 400 / denied 403 / error 其他；
   * dead/required_headers/denied 会从 /v1/models 隐藏（7 天 TTL）。
   */
  availability?: {
    status: 'ok' | 'dead' | 'required_headers' | 'denied' | 'error'
    http: number | null
    message: string
    checked_at: number
  } | null
  /** 搭子思考档位（清单里只有 deepseek-v41-flash 带 variants） */
  reasoningEfforts?: string[] | null
  /**
   * 原价倍率（Qoder 的 original_price_factor）。
   * 错峰/免费模型的 rate 会是 0，只显示 rate 会被读成「不扣费」。
   */
  rateOriginal?: number | null
  rateDiscounted?: number | null
  memberDiscount?: number | null
  discountMatched?: boolean
  /** 上下文窗口（上游声明，实际是**客户端压缩阈值**）。拿不到为 null */
  contextWindow: number | null
  /**
   * 服务端实测硬限。null = 该模型没测过——不要用 contextWindow 顶替，
   * 两者在很多模型上差 5 倍（声明 200K / 实测 1M）
   */
  contextWindowHard?: number | null
  contextHardSource?: ModelFieldSource | null
  /** 实测下限（搭子：32K 通过 / 128K 超时，所以给区间而非单值） */
  contextWindowMin: number | null
  contextSource: ModelFieldSource | null
  contextNote?: string
  /** 输出上限 */
  maxTokens: number | null
  maxTokensSource: ModelFieldSource | null
  capability: string
  multimodal: boolean
  visible?: boolean
  usage?: string
  isDefault?: boolean
  isNew?: boolean
  isBeta?: boolean
  /** 免费档（Qoder 的 is_free）。与 TRAE 的会员折扣不是一回事 */
  isFree?: boolean
  note?: string
  /**
   * 模型状态（P0-2）：
   * - `disabled`：上游模型表声明 enable=false，客户端列表不给，管理端灰显
   * - `retired_candidate`：第三方清单称已下线、本项目未真机复核。
   *   **条目保留**，只是默认不在 /v1/models 列出；显式调用仍透传。
   */
  status?: 'active' | 'disabled' | 'retired_candidate'
  disabledReason?: string
  retiredCandidate?: boolean
  /** 模型表来源：upstream / disk-cache / client-cache / snapshot（Qoder） */
  catalogSource?: string
}

export const modelInfoApi = {
  list: (opts: { channel?: string; refresh?: boolean; all?: boolean; region?: string } = {}) => {
    const q: string[] = []
    if (opts.channel) q.push(`channel=${opts.channel}`)
    if (opts.refresh) q.push('refresh=1')
    // all=1 看 TRAE 上游表全量（subagent / custom_model 占位 / summary）；
    // 默认只返回可用对话模型（与 /v1/models 的 usableIds 同口径）
    if (opts.all) q.push('all=1')
    // 区域（2026-11-03 国际版）：qoder → cn|global，traework → cn|intl；
    // 只有这两条通道有区域概念，其余通道忽略该参数
    if (opts.region) q.push(`region=${opts.region}`)
    const qs = q.length ? '?' + q.join('&') : ''
    return client.get<{
      channel: string
      rows: ModelInfoRow[]
      error?: string
      errors?: Record<string, string>
      /** 搭子刷新时云端目录同步结果（仅 channel=dumate 且 refresh 时可能有） */
      sync?: {
        ok: boolean
        error?: string
        count?: number
        rawCount?: number
        excluded?: number
        account?: string
        cached?: boolean
      } | null
    }>(`/models/info${qs}`)
  },
}
