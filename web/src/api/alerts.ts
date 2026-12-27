import client from './client'

/** 运维告警（/api/admin/alerts）。规则评估只读本地事实，余额/状态未知不猜 0。 */
/**
 * 规则名以后端 `src/admin/alerts.js` 的 `RULES` 为准（同一事实两处写迟早漏一条，
 * 但前端 union 的价值是让「新增规则忘了配文案」在编译期就撞上）。
 * 补齐说明：`qoder_rejected` / `upstream_degraded` / `catalog_changed` 三条是
 * 后端先落地、前端这张表一直没收（活动告警列表会回落显示原始规则名，
 * 阈值也没有编辑入口），本次一并补上。
 */
export type AlertRule =
  | 'pool_empty' | 'task_failed' | 'token_expiring' | 'error_rate'
  | 'key_burst' | 'off_hours' | 'budget'
  | 'qoder_rejected' | 'upstream_degraded' | 'catalog_changed'
  | 'rate_drift'

export interface AlertConfig {
  /** pool_empty：可用账号少于该值 */
  minUsable: number
  /** task_failed：连续失败轮数 */
  taskFailStreak: number
  /** token_expiring：refresh token 剩余寿命（小时） */
  tokenWarnHours: number
  /** error_rate：窗口内失败占比阈值 */
  errorRate: number
  /** error_rate：样本不足不判 */
  errorMinRequests: number
  /** key_burst：单 Key 窗口请求数 */
  keyBurst: number
  offHoursStart: number
  offHoursEnd: number
  /** budget：窗口 token 预算（0 = 关） */
  budget: number
  /** qoder_rejected：回看窗内上游拒绝次数阈值 */
  qoderRejectedMin: number
  /** upstream_degraded：TTFB 阈值（ms） */
  upstreamTtfbMs: number
  /** upstream_degraded：TTFB 超阈请求的占比（0–1） */
  upstreamTtfbRatio: number
  /** upstream_degraded：5xx 占比（0–1） */
  upstream5xxRatio: number
  /** upstream_degraded：回看窗（ms，劣化是短时停摆，别用 1h 窗被均值淹没） */
  upstreamWindowMs: number
  /** upstream_degraded：样本不足不判 */
  upstreamMinRequests: number
  /** rate_drift：实测倍率涨幅阈值（%），0 = 关 */
  rateDriftPct: number
  /** rate_drift：只回看 N 天内的旧值（0 = 不限） */
  rateDriftLookbackDays: number
  /** rate_drift：开关（1 = 开）。默认开——门槛是数据存在性而非用户意图 */
  rateDriftEnabled: number
  windowMs: number
  silenceMs: number
  hysteresis: number
}

export interface ActiveAlert {
  id: string
  rule: AlertRule
  object: string
  level: 'crit' | 'warn' | 'info'
  message: string
  at: number
  notified_at?: number
  clear_streak?: number
}

/**
 * 告警事件流水（P29 / #32「事后能翻账」）。alerts-state.json 只存活跃快照，
 * 恢复后即删除；这份只追加的历史让「那次倍率涨价什么时候触发、什么时候
 * 推送、什么时候恢复」事后可回看。action 语义见后端 src/admin/alerts.js。
 */
export interface AlertEvent {
  ts: number
  /** fired=命中进活跃（可推送）；silence=命中但在静默窗内本轮不推；resolved=恢复 */
  action: 'fired' | 'silence' | 'resolved'
  id: string
  rule: AlertRule
  object: string
  level?: 'crit' | 'warn' | 'info'
  message?: string
  /** 触发来源：自动排程为 'auto'，界面「立即评估」为 'manual' */
  trigger?: 'auto' | 'manual'
}

export type AlertConfigField = keyof AlertConfig

export const alertsApi = {
  get: () => client.get<{
    rules: AlertRule[]
    hint_rules: AlertRule[]
    config: AlertConfig
    active: ActiveAlert[]
    /** 需要人处理的（warn/crit）；侧栏角标只该数这个 */
    actionable: ActiveAlert[]
    /** 仅提示（info），如非工作时段请求；不计入待办、不推送 */
    hints: ActiveAlert[]
    /** 告警事件历史（倒序，最新在前），恢复后仍可回看 */
    history: AlertEvent[]
    notify_enabled: boolean
    schedule_minutes: number
    schedule_active: boolean
    note: string
  }>('/alerts'),

  saveConfig: (patch: Partial<AlertConfig>) => client.put('/alerts/config', patch),

  /** 立即评估一轮；notify=true 才真的打 webhook（推送内容含账号名，注意渠道） */
  evaluate: (notify = false) =>
    client.post<{
      notify: ActiveAlert[]
      resolved: Array<{ id: string; rule: AlertRule; object: string; resolved_at: number }>
      active: ActiveAlert[]
      candidates: ActiveAlert[]
      delivered: Array<{ id: string; ok: boolean; error: string }>
    }>('/alerts/evaluate', { notify }),
}

/** 每个规则的说明与阈值字段（界面按这张表渲染，避免字段名与文案两处漂移） */
export const ALERT_RULES: Array<{
  rule: AlertRule
  label: string
  desc: string
  fields: Array<{ key: AlertConfigField; label: string; unit?: string; step?: number; hint?: string }>
}> = [
  {
    rule: 'pool_empty',
    label: '账号池见底',
    desc: '某通道可用账号数低于阈值。全部账号冷却/禁用时它会先响，早于用户报故障。',
    fields: [{ key: 'minUsable', label: '可用账号下限', unit: '个' }],
  },
  {
    rule: 'task_failed',
    label: '任务连续失败',
    desc: '签到/任务轮询连续失败。单轮抖动不算，靠迟滞累计。',
    fields: [{ key: 'taskFailStreak', label: '连续失败轮数', unit: '轮' }],
  },
  {
    rule: 'token_expiring',
    label: 'Token 即将到期',
    desc: 'refresh token 剩余寿命低于阈值——到期后必须重新登录，自动续期救不了。',
    fields: [{ key: 'tokenWarnHours', label: '提前预警', unit: '小时' }],
  },
  {
    rule: 'error_rate',
    label: '错误率过高',
    desc: '窗口内失败请求占比超过阈值。样本不足时不下结论，避免一两条失败就报警。',
    fields: [
      // 0–1 的比例（0.5 = 50%）：填 50 会被后端正常保存、规则从此永不触发，
      // 这是最静默的失效形态——提示必须写明量纲
      { key: 'errorRate', label: '失败占比', step: 0.05, hint: '0–1 的比例，0.5 = 50%' },
      { key: 'errorMinRequests', label: '最少样本', unit: '条' },
    ],
  },
  {
    rule: 'key_burst',
    label: 'Key 用量暴涨',
    desc: '单把 API Key 窗口内请求数异常——泄露后被盗刷的典型信号。',
    fields: [{ key: 'keyBurst', label: '请求数阈值', unit: '次' }],
  },
  {
    rule: 'off_hours',
    label: '非工作时段请求',
    desc: '低优先级提示。个人自用时多半是自己在熬夜，保留但不建议推送。',
    fields: [
      { key: 'offHoursStart', label: '起', unit: '点', hint: '0–23' },
      { key: 'offHoursEnd', label: '止', unit: '点', hint: '0–23' },
    ],
  },
  {
    rule: 'budget',
    label: 'Token 预算',
    desc: '窗口内 token 用量达到预算。0 = 不启用这条规则。',
    fields: [{ key: 'budget', label: 'token 预算', step: 1000 }],
  },
  {
    rule: 'qoder_rejected',
    label: 'Qoder 上游拒绝',
    desc: '窗口内 Qoder 被上游拒绝且无成功。仅观测，不换号/不熔断（10605 可能是排队）。',
    fields: [{ key: 'qoderRejectedMin', label: '拒绝次数', unit: '次' }],
  },
  {
    rule: 'upstream_degraded',
    label: '上游劣化',
    desc: '「全 200 但每个请求 20 秒」那种停摆——error_rate 只数失败，看不见它。两个维度任一越界报一条。',
    fields: [
      { key: 'upstreamTtfbMs', label: 'TTFB 阈值', unit: 'ms', step: 1000, hint: '思考重的流量首字含思考时间，该调高' },
      { key: 'upstreamTtfbRatio', label: '慢请求占比', step: 0.05, hint: '0–1 的比例，0.3 = 30%' },
      { key: 'upstream5xxRatio', label: '5xx 占比', step: 0.05, hint: '0–1 的比例，0.1 = 10%' },
      { key: 'upstreamWindowMs', label: '回看窗', unit: 'ms', step: 60000, hint: '劣化是短时停摆，窗太长会被均值淹没' },
      { key: 'upstreamMinRequests', label: '最少样本', unit: '条' },
    ],
  },
  {
    rule: 'catalog_changed',
    label: '模型目录改版',
    desc: 'WorkBuddy 目录指纹变化（复用已有拉取，零新增上游调用）。首次建档不报——没有基线谈不上改版。无阈值可调。',
    fields: [],
  },
  {
    rule: 'rate_drift',
    label: '搭子实测倍率上涨',
    desc: '百度暗改积分倍率、单向无通知（issue #32）。本模块无法阻止上游改价，只能**早点发现**——'
      + '涨幅由实测缓存算出（手点计费自检 / probe-dumate-rates.js / 自动重测都会喂它）。'
      + '阈值默认 15%：要落在一次调价之内（真机那次是 +16.61%），又要高于探针噪声带（余额两位小数）。',
    fields: [
      { key: 'rateDriftPct', label: '涨幅阈值', unit: '%', hint: '0 = 关；15 = 真机调价幅度能命中而抖动不误触' },
      { key: 'rateDriftLookbackDays', label: '旧值回看', unit: '天', hint: '0 = 不限；设了就不拿太早的测量当基准' },
      { key: 'rateDriftEnabled', label: '开关', hint: '1 = 开（默认）。没跑过探针时缓存为空，开着也不会凭空造告警' },
    ],
  },
]

export const ALERT_TUNING: Array<{ key: AlertConfigField; label: string; desc: string; unit?: string }> = [
  { key: 'silenceMs', label: '静默窗', desc: '同一规则+对象在这段时间内只推一次', unit: 'ms' },
  { key: 'hysteresis', label: '迟滞轮数', desc: '连续 N 轮命中才告警，连续 N 轮正常才报恢复', unit: '轮' },
  { key: 'windowMs', label: '评估窗口', desc: '错误率/用量类规则回看的时间范围', unit: 'ms' },
]

/** Prometheus 抓取地址（可选 token；脱敏展示用） */
export const metricsPaths = {
  root: '/metrics',
  /** 浏览器地址（展示/直接抓取用） */
  admin: '/api/admin/metrics',
  /**
   * 走共享 axios 实例时的相对路径。client 的 baseURL 已经是 `/api/admin`，
   * 再传 `/api/admin/metrics` 会拼成 `/api/admin/api/admin/metrics`（404）。
   */
  adminRelative: '/metrics',
}
