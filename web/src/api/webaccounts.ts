export interface CookieSummary {
  has_bduss: boolean
  has_stoken: boolean
  has_ptoken: boolean
  bduss_tail: string
  baiduid: string
}

export interface WebAccount {
  id: number
  name: string
  created_at: number
  updated_at: number
  enabled: boolean
  uid: string
  nickname: string
  last_login_ok_at: number | null
  last_error: string
  /** 出站代理（脱敏形态：带 user:pass 的不出明文；'' = 未配置） */
  proxy: string
  checkin: {
    last_at: number | null
    last_result: string
    total_times: number | null
    sign_in_days: string[]
    month_points: number | null
    /** 双端签到（2026-12-29 P45）：网页端与 PC 端各自独立、每天各能领一次 */
    ends?: {
      web: EndCheckin
      pc: EndCheckin
    }
  }
  lottery: {
    remaining: number | null
    last_at: number | null
    last_result: string
    my_prizes: any[]
  }
  /** 每日奖励（2026-12-29 P47）：最近一次领取结果（分享广场 / 新手引导） */
  rewards?: {
    last_at: number
    last_result: 'ok' | 'failed'
    share: DailyRewardItem | null
    newbie: DailyRewardItem | null
  } | null
  points: { left: number; total: number; used: number } | null
  points_at: number | null
  cookie_len: number
  cookie_summary: CookieSummary
}

/**
 * 每日奖励单类结果（2026-12-29 P47：分享广场 / 新手引导）。
 *
 * `manual` 不是失败：新手引导还停在偏好选择阶段（需要用户自己在客户端选
 * 人设/风格/技能包），网关只领「已就绪」的奖励。`points` 为 null 表示
 * 上游确认了动作但 totalPoints 差额不可测，界面要显示「未知」而不是 0。
 */
export interface DailyRewardItem {
  kind: 'share' | 'newbie'
  state: 'claimed' | 'done' | 'manual' | 'failed'
  points: number | null
  points_confirmed?: boolean
  reward_count?: number | null
  stage_before?: string
  stage_after?: string
  points_before?: number | null
  points_after?: number | null
  error?: string
  error_code?: number | null
  note?: string
  already?: boolean
}

export interface DailyRewardsResult {
  id: number
  name: string
  ok: boolean
  error?: string
  share?: DailyRewardItem | null
  newbie?: DailyRewardItem | null
}

export interface DailyRewardsAllResult {
  results: DailyRewardsResult[]
  ok_count: number
  fail_count: number
  manual_count: number
}

/** 双端签到单端状态（搭子通道；其余通道无此结构） */
export interface EndCheckin {
  last_result: string
  last_at: number | null
  total_times: number | null
  sign_in_days: string[]
  month_points: number | null
}

export interface LoginUrlInfo {
  url: string
  steps: string[]
  note: string
}

export interface AccountStatus {
  id: number
  name: string
  expired: boolean
  checkin: {
    has_issued?: boolean
    total_times?: number | null
    sign_in_days?: string[]
    month_points?: number | null
    /** PC 端（console.bce.baidu.com）独立状态：双端各领一次 */
    pc?: {
      has_issued?: boolean
      total_times?: number | null
      sign_in_days?: string[]
      month_points?: number | null
      error?: string
    }
    error?: string
  }
  lottery: {
    remaining_draws?: number
    prizes?: any[]
    my_prizes?: any[]
    winning_records?: any[]
    error?: string
  }
  points: {
    left?: number
    total?: number
    used?: number
    subscribed?: boolean
    throttled?: boolean
    packages?: any[]
    error?: string
  }
  tasks: any[] | { error: string }
  /** 成长计划任务的自动/手动分类（单一来源 src/dumate-task-types.js） */
  task_kinds?: Array<{
    task_id: number
    title: string
    task_type: string
    kind: 'auto' | 'never' | 'manual'
    auto: boolean
    reason: string
  }>
  /** 每日奖励（今天已入账的 + 最近一次领取结果） */
  rewards?: {
    today: Array<{ kind: 'share' | 'newbie'; points: number | null; source: string; at: number }>
    last: WebAccount['rewards']
  }
}

/** 双端签到单端结果（2026-12-29 P45） */
export interface CheckinEndResult {
  state: 'claimed' | 'done' | 'failed'
  points: number | null
  error: string
}

export interface CheckinResult {
  id: number
  name: string
  ok: boolean
  already?: boolean
  error?: string
  expired?: boolean
  /** 双端各自结果：网页端与 PC 端各一行 */
  web?: CheckinEndResult
  pc?: CheckinEndResult
}

export interface PoolAccount {
  id: number
  name: string
  nickname: string
  enabled: boolean
  last_error: string
  points: number | null
  checkin_result: string
}

// 注：任务执行历史（TaskRunRow，来自 data/task-runs.jsonl）的类型已随
// 「任务记录」页并入「积分明细」而移除。那个接口（/web-accounts/tasks/runs）
// 后端仍在，但前端不再调用——积分明细读的是统一记录流（api/records.ts 的
// ActivityRecord），task-runs.jsonl 的内容是它的真子集。

export interface PoolData {
  gateway_port: number
  gateway_online: boolean
  health: {
    accounts_total: number
    accounts_ready: number
    accounts: Array<{
      name: string
      enabled: boolean
      cooling: boolean
      token_expires_in_s: number | null
    }>
  } | null
  accounts: PoolAccount[]
}

/** 上传 auth.json 导入（P48）：单个 profile 的结果，绝不带 cookie 值 */
export interface AuthUploadProfileRow {
  status: 'created' | 'updated' | 'unchanged' | 'failed'
  profile_id: string
  uid: string
  name: string
  cookie_count: number
  skipped_domains: number
  expired_skipped: number
  account?: WebAccount
  error?: string
}

export interface AuthUploadResult {
  ok: boolean
  total: number
  created: number
  updated: number
  unchanged: number
  failed: number
  profiles: AuthUploadProfileRow[]
  skipped_profiles: Array<{ profile_id: string; error: string }>
  code?: string
  error?: string
}

/** 桌面 auth.json 自动同步配置（P48，默认关） */
export interface DesktopSyncState {
  at: number
  mtimeMs: number
  dir: string
  updated: number
  unchanged: number
  not_imported: number
  failed: number
}

export interface DesktopSyncInfo {
  ok: boolean
  enabled: boolean
  dir: string
  effective_dir: string
  default_dir?: string
  intervalMs: number
  last: DesktopSyncState | null
  note?: string
}
