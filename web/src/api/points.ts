import client from '@/api/client'

export interface PointsPackage {
  kind: 'subscription' | 'incremental'
  package_type: string
  source: string
  total: number
  used: number
  left: number
  granted_at: number | null
  expire_at: number | null
  status: string
}

export interface SourceRow {
  source: string
  count: number
  total: number
  used: number
  left: number
  first_at: number | null
  last_at: number | null
  active_days: number
  days_since_last: number | null
}

export interface DailyGrantRow {
  day: string
  granted: number
  used: number
  count: number
}

export interface PointsData {
  subscribed: boolean
  total: number
  used: number
  left: number
  has_remaining: boolean | null
  throttled: boolean
  throttle_reason: string
  packages: PointsPackage[]
  expiring: PointsPackage[]
  sources: SourceRow[]
  daily_grant: DailyGrantRow[]
  expired_unused: PointsPackage[]
  upstream_port: number
  // 账号身份。本地后端固定为 'local'，用来区分于网页账号的数字 id。
  account_id?: string
  account_name?: string
  // 数据来源：desktop=本地后端（桌面凭证），web=网页凭证。
  // 网页链路下这是**单账号**口径，多账号合计在 /web-accounts/dashboard 的 summary。
  via?: 'desktop' | 'web'
  fetched_at: number
  cached?: boolean
}

export interface Account {
  name: string
  user_id: string
  last_login: number
  age_days: number | null
  state: 'active' | 'standby' | 'no_credential' | 'unknown'
  has_credentials: boolean
  active: boolean
  points: { left: number; total: number; used: number } | null
  points_note: string
  // 网页端凭证（签到/抽奖/积分用）。null = 未在账号管理里添加。
  web: {
    id: number
    name: string
    enabled: boolean
    has_error: boolean
    last_error: string
    checkin_result: string
    points: number | null
  } | null
}

export interface AccountsData {
  accounts: Account[]
  total: number
  active: number
  standby: number
  no_credential: number
  unknown: number
}

// 多账号积分（网页凭证，各自独立）。
// 每个账号除余额外还带完整的派生视图，前端切换账号时不必再打上游。
export interface AccountPoints {
  id: number
  name: string
  nickname: string
  ok: boolean
  cached?: boolean
  left?: number
  total?: number
  used?: number
  subscribed?: boolean
  throttled?: boolean
  packages?: PointsPackage[]
  expiring?: PointsPackage[]
  expired_unused?: PointsPackage[]
  sources?: SourceRow[]
  daily_grant?: DailyGrantRow[]
  error?: string
  expired?: boolean
}

export interface AllPointsData {
  accounts: AccountPoints[]
  totals: {
    accounts: number
    ok_accounts: number
    /** 真正有余额读数的账号数；ok_accounts 里可能有 ok:true 但余额 null 的 */
    known_accounts: number
    unknown_accounts: number
    partial: boolean
    left: number
    total: number
    used: number
  }
}

// ---- 余额趋势（批次十九，后端 src/balance-hist.js + routes/points.js）----

/** 余额流水行：delta=null 是基线行（首见建基线，不算变动）；变动行 delta 带符号双向 */
export interface BalanceEvent {
  ts: number
  account: string
  channel: string
  balance: number
  delta: number | null
  before: number | null
  after: number
  source: string
}

export const balanceApi = {
  /** 流水时间线（最新在前）。limit<=0 = 不限（配合 from/to 仍然早停有界） */
  timeline: (params: { account?: string; from?: number; to?: number; limit?: number } = {}) => {
    const q = new URLSearchParams()
    if (params.account) q.set('account', params.account)
    if (params.from) q.set('from', String(params.from))
    if (params.to) q.set('to', String(params.to))
    if (params.limit !== undefined) q.set('limit', String(params.limit))
    return client.get<{ ok: boolean; rows: BalanceEvent[]; hasMore: boolean }>(`/points/balance-timeline?${q}`)
  },

  /** 立即观测一轮全账号余额：只查余额写流水（只读，不消耗积分），不做刷新/签到。
   *  逐账号限速的慢动作，账号多时明显超过 axios 默认 30s，单独放宽超时。
   *  失败路径（429 单飞 / 500 异常）回 { ok:false, error } */
  observe: () =>
    client.post<{ ok: boolean; observed: number; total: number; failed: { channel: string; name: string; error: string }[]; error?: string }>(
      '/points/balance-observe', null, { timeout: 120000 },
    ),
}

// ---- 搭子实测倍率账本（P1 成本可视化，issue #32）----
// 后端 src/dumate-rate-ledger.js + routes/points.js 的 GET /points/rate-ledger。
// **只读本地缓存，零上游调用、零积分消耗**——与余额趋势三个视图同一纪律。

/** 单个口径的样本点（tokens 是探针用的 token 组合，双点解斜率的口径依据） */
export interface RateSample {
  at: number
  value: number
  tokens?: string
}

/** 一次环比：value vs prev，pct 为变化百分比 */
export interface RateStep {
  at: number
  value: number
  prev: number
  prevAt: number
  pct: number | null
}

/**
 * 一个口径的时间序列视图。
 *
 * `sampleCount` 是真实测量次数，`chartPoints` 是裁剪同值后的画图点数
 * （连续同值只留首末）——两者分开是有意的：把「连着四次都是 1.0」说成
 * 「测了两次」就等于抹掉了「价格一直没动」这条证据。
 */
export interface RateUnitView {
  unit: 'pts/1k_out' | 'pts/1k_tok'
  unitText: string
  value: number
  measuredAt: number
  ageDays: number | null
  fresh: boolean
  sampleCount: number
  chartPoints: number
  firstValue: number
  firstAt: number
  /** 相对**第一次**测量的涨幅。只有一个点时 null（无从比较，不编 0） */
  vsFirstPct: number | null
  max: number
  min: number
  chain: RateStep[]
  series: RateSample[]
}

export interface RateLedgerRow {
  backend: string
  aliases: string[]
  'pts/1k_out'?: RateUnitView
  'pts/1k_tok'?: RateUnitView
  primaryUnit: string
  primaryValue: number
  primaryPct: number | null
  lastMeasuredAt: number | null
}

export interface RateLedger {
  rows: RateLedgerRow[]
  ttlMs: number
  generated_at: number
  /** 口径说明由后端给，界面直接贴——写两份迟早和后端不一致 */
  note: string
}

export const rateLedgerApi = {
  /** 全量账本（按积分/千out 降序，最贵在前） */
  get: () => client.get<RateLedger>('/points/rate-ledger'),
}

// ---- 倍率自动重测监控（P1-2，后端 src/dumate-rate-probe.js + routes/dumate-rate.js）----
//
// ⚠ **探针是计费请求**（本仓没有免费模型）。`enabled` 出厂 false，唯一开启入口
// 是这个 PUT 端点，没有环境变量后门。所以界面上：
//   - 保存配置**不会**跑一轮（点保存 ≠ 授权我现在就花钱）；
//   - 「立即重测」是单独按钮 + 显式确认，且明确告知会消耗积分。

export interface RateMonitorStep {
  key: 'probe' | 'evaluate' | 'notify'
  label: string
  on: boolean
  env?: string
}

export interface RateMonitorSnapshot {
  ok: boolean
  enabled: boolean
  running: boolean
  interval_days: number
  hour: number
  minute: number
  last_run_at: number | null
  last_run_day: string
  next_run_at: number | null
  next_due_at: number | null
  catchup_reason: string
  schedule_active: boolean
  last_result: {
    trigger: string
    at: number
    attempted: number
    measured: number
    skipped: number
    capped: number
    errors: number
    gate?: string
    note?: string
    results: Array<{
      model: string
      mapped: string
      ok: boolean
      state: string
      billed: number | null
      cost: number | null
      tokens: number | null
      unit?: string
      unitText?: string
      account?: string | null
      error?: string
      elapsedMs?: number
      drift?: { prev: number; prevAt: number; deltaPct: number } | null
    }>
  } | null
  models: string[]
  max_models_per_round: number
  daily_per_account_cap: number
  per_model_delay_ms: number
  config_file: string
  caps_file: string
  /** 每账号当日探针余量（日上限按北京日界归零） */
  caps: Array<{ id: number; name: string; used: number; remaining: number; day: string }>
  /** 本轮会测哪些 / 为什么跳过 */
  due: Array<{ model: string; due: boolean | null; reason: string; ageDays: number | null; error?: string }>
  drift_alert: { enabled: boolean | null; threshold_pct: number | null; lookback_days: number | null; source: string }
  /** 三把开关：缺哪一步界面就能直接说「你还差第几步」 */
  alert_pipeline: { complete: boolean; missing: string[]; steps: RateMonitorStep[]; note: string }
  note: string
  /** 出厂参数的依据（含「模型数 > 账号数 × 日上限 → 一轮测不完」这条相互作用） */
  rationale: string[]
}

export interface RateMonitorConfig {
  enabled?: boolean
  intervalDays?: number
  hour?: number
  minute?: number
  dailyPerAccountCap?: number
  maxModelsPerRound?: number
  models?: string[]
}

export const rateMonitorApi = {
  /** 只读：零上游调用、零积分消耗，可放心轮询 */
  get: () => client.get<RateMonitorSnapshot>('/dumate-rate-monitor'),
  /** 写配置（保存不会立刻跑一轮） */
  save: (patch: RateMonitorConfig) =>
    client.put<RateMonitorSnapshot>('/dumate-rate-monitor/config', patch),
  /** 显式触发一轮 —— 会发计费请求，调用方必须二次确认 */
  run: (models?: string[]) =>
    client.post<Record<string, unknown>>('/dumate-rate-monitor/run', models ? { models } : {}, { timeout: 600000 }),
}
