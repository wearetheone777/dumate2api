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
