// 请求日志（网关逐条转发的原始记录）
export interface ReqLogRow {
  /** 前端生成的行键：ts 只到毫秒，并发请求会同毫秒，直接拿 ts 当 key 会撞 */
  rowKey?: string
  ts: number
  ms: number
  first_token_ms: number | null
  path: string
  model: string
  mapped_model?: string
  /**
   * 上游真实模型的**指纹**（P1-3，Qoder 的 system_fingerprint）。
   * 响应 model 恒为 auto，只有它能区分真实后端。是哈希不是名字，
   * 界面写「指纹」。上游没给就缺省（旧行都没有）。
   */
  upstream_fingerprint?: string
  /** 上游真实执行的模型（搭子云端 X-Dumate-Gw-Realmodel 回显；桌面链路为空） */
  real_model?: string
  /**
   * 上游限流余量（P33，2026-12-27）：流式响应头 `x-ratelimit-*` 的**原值字符串**。
   * 上游只在流式响应上带这四个头，非流式没有 → 字段缺省（**不是 0 / -1**）。
   * 读数是上游节点/共享桶的余量、与单账号用量不成比例（P31 实测），
   * 只作展示，任何限流判断都不该读它。
   */
  up_ratelimit_limit_requests?: string
  up_ratelimit_remaining_requests?: string
  up_ratelimit_limit_tokens?: string
  up_ratelimit_remaining_tokens?: string
  // 上游通道。**历史记录没有这个字段**（分通道之前产生的），
  // 所以是可选的——界面遇到 undefined 显示「—」而不是默认成搭子。
  channel?: 'dumate' | 'qwenwork' | 'traework' | 'qoder' | 'workbuddy'
  stream: boolean
  messages: number
  status: number
  input_tokens: number
  output_tokens: number
  total_tokens: number
  ip: string
  ua?: string
  key_id: number
  key: string
  error?: string
  upstream?: string
  // 这条请求实际用了哪个上游账号。
  // **权威来源是 provider 上报**（多账号轮询下只有它知道选中的是哪一个），
  // 没有则按通道读当前凭证兜底。两者都拿不到时缺省——界面显示「—」。
  account?: string
  /**
   * 尝试链（2026-11-16 P1-5）：`picked`/`skip`/`error`/`ok`/`failover` 的时间轴。
   * **只有判据**（谁、什么时候、为什么、结果），不含请求体/响应体。
   * 历史行没有这个字段；超过 8 条会截断并置 `attempts_truncated`。
   */
  attempts?: Array<{
    accountId: number | null
    account: string
    outcome: 'picked' | 'ok' | 'error' | 'skip' | 'failover' | string
    reason: string
    at: number
    ms?: number
    /** 失败阶段（P1-3）：auth / throttle / quota / network / model / http */
    stage?: string
    /** 上游业务码（字符串，可能 > 10000，如 Qoder 10605） */
    upstreamCode?: string
    /** 上游请求 ID（上游没给就缺省——不拿本地 id 冒充） */
    upstreamRequestId?: string
  }>
  attempts_truncated?: boolean
  /**
   * 内联图片体量（2026-11-16 P1-6）：四张数分别回答「几张图 / 其中几张是内联 /
   * 内联总字节 / 单张最大」。外链图只进 `image_count` 不进 `image_bytes`——
   * 大小在上游手里，量不出来就不假装量得出来。
   * 旧行没有这几个字段（缺省 0），不要读成「确认没图」以外的含义。
   */
  image_count?: number
  image_inline?: number
  image_bytes?: number
  image_max_bytes?: number
  /** 最大那张的 MIME（如 image/png）；没有内联图时为空 */
  image_format?: string
  /**
   * 路由组（P1-7）：命中的组名与成员序号，如 `fast 3/3`；空 = 没走组。
   * 与响应头 `X-Route-Group` 同值。
   */
  route_group?: string
  /**
   * 会话粘性键（P2-11）：同一条会话的所有请求共享这个值，换号时前后行能对上。
   * 空 = 这条请求不粘（取不到首条 user / 调用方显式未给），
   * **或者是 2026-12-16 之前的历史行**——那时搭子路径还不写这个字段。
   * 只在本地用，不会发给上游。
   */
  session_key?: string
  // 区域（2026-11-03 国际版）：traework/qoder 随实际服务账号记录。
  // 旧行与纯国内通道（搭子/千问）没有这个字段——空缺不读成国内
  region?: 'cn' | 'intl' | ''
  // 计量口径（2026-11-06）：wallet-delta = 上游会话帧不带 token 计量（ACP 链路），
  // tokens 恒 0 是「没数」不是「没花钱」——界面显示「无计量」而不是 0。
  metering?: '' | 'wallet-delta'
  // 实际扣费：由「请求后余额 - 上一条请求后余额」实测得出，非估算。
  // points_exact=false 表示这条与相邻请求并发，差值里可能混了别人的消耗。
  points_delta?: number
  points_exact?: boolean
  // ---- 千问办公通道的积分明细（与上面的搭子游标是两套账）----
  // 按 req_id 与归因记录精确配对；归因要等结算，所以刚发出的请求可能还没有
  // 这些字段，界面遇到缺省显示「—」而不是补 0。
  //
  // **只有 qw_total**：不再带 qw_free / qw_paid / qw_pool（2026-11-02）——
  // 上游已停止发放每日免费额度，新记录 free 恒 0、pool 恒 paid，那三列
  // 只会显示一排零和同一个标签。历史行里的字段仍在账本里，只是不再透出。
  qw_total?: number
  /**
   * 消耗口径（2026-12-30，P61）：`turn` = 上游逐轮账单明细
   * （`/user/billings/sessions/{sid}/turns/{tid}/details`，仅 MaaS 链路，精确）；
   * null/缺省 = 余额差值（应用链路）。与 TRAE 的 tw_source 同思路。
   */
  qw_source?: 'turn' | null
  /** 上游账单原值（带符号、0.0001 精度），只有 turn 口径有 */
  qw_turn_amount?: number | null
  /** true = 与相邻请求并发，差值可能含别人消耗 */
  qw_concurrent?: boolean
  qw_balance?: { daily: number; monthly: number; longterm: number } | null
  /** 消耗的是哪个千问账号（单账号直连，但留接口以便以后多账号扩展） */
  qw_account?: { id: string; name: string; tier: string; planId: string } | null
  // ---- TRAE Work 通道的积分明细（第三套账，与上面两套都不同）----
  // TRAE 是多账号自持凭证，所以这里带的是**本次实际使用**的账号，
  // 而不是「池里的第一个」——多账号下两者不是一回事。
  /** 本次实际使用的账号（昵称，取不到则 uid 或「账号 N」） */
  tw_account?: string
  /** 这条请求的真实消耗 = 同账号上一条与本条的累计消耗之差 */
  tw_cost?: number
  /** 成本口径（2026-11-06）：session_usage=上游单请求账单（精确）；consumed_delta=差值推断 */
  tw_source?: 'session_usage' | 'consumed_delta'
  /** 对话链路（traework 三条）：utils_chat / remote / solo。其他通道空串 */
  link?: 'utils_chat' | 'remote' | 'solo' | ''
  /** false = 与同账号相邻请求并发，差值可能含对方的消耗 */
  tw_exact?: boolean
  /** 请求后的累计已消耗 / 剩余 / 额度上限 */
  tw_consumed?: number | null
  tw_remain?: number | null
  tw_limit?: number | null
  // ---- Qoder 通道的积分明细（第四套账）----
  // 与千问/TRAE 都不同的地方：**上游 usage 直给本条 credits**
  // （倍率 × tokens/1000），不做相邻差值——所以首条就有值，并发也不串账。
  /** 本次实际使用的账号（昵称，取不到则 uid） */
  qoder_account?: string
  /** 这条请求消耗的真实 credits，上游直给 */
  qoder_cost?: number
  // ---- Qoder 的三段积分拆分（hub v1.7.22 融合，2026-11-04）----
  // 按 token 折算「非缓存输入 / 缓存输入 / 输出」。缓存段 null = 上游没回报
  // 缓存字段（不是零命中）；sum 缺缓存段时也是 null——少一段不假装完整。
  credit_split?: {
    input: number
    cached: number | null
    output: number
    sum: number | null
    tokens: { noncached_input: number; cached: number; output: number }
    coef: [number, number, number]
  }
}

export interface ReqLogsData {
  rows: ReqLogRow[]
  total: number
  limit: number
  offset: number
  /** 服务端实际应用的通道筛选（'' = 全部通道） */
  channel?: string
  /** 服务端实际应用的会话筛选（未筛则缺省） */
  session?: string
  note?: string
}

/**
 * 会话分组行（GET /reqlogs/sessions，2026-12-16）。
 * 一行 = 一个 session_key 的全部轮次，回答「这条会话跑了几轮、换过几次号」。
 */
export interface SessionGroup {
  session_key: string
  turns: number
  failed: number
  tokens: number
  /** 这条会话用到过的不同账号数 */
  account_count: number
  /**
   * 按时间顺序统计相邻轮次实际账号变化；如果有轮次缺少账号归因则为 null，
   * 因为完整切换次数无法确认。
   */
  switches: number | null
  accounts: string[]
  models: string[]
  channels: string[]
  first_ts: number
  last_ts: number
  duration_ms: number
  avg_ms: number | null
}

export interface SessionsData {
  days: number
  channel: string
  sessions: SessionGroup[]
  total: number
  /**
   * 键覆盖率。session_key 是 2026-12-16 才补齐到搭子路径的，更早的历史行
   * 恒空、不参与分组。界面必须把它显示出来——否则「只有 5 个会话」会被
   * 读成「你只用了 5 次对话」，而实际是 1674 条请求里只有 12 条带键。
   */
  coverage: { total_rows: number; keyed_rows: number; share: number }
  note?: string
}

// 上游计费记录（网页端「积分消费记录」同源）。
// 与网关日志不是一一对应：一次转发可能拆成多笔扣费。
export interface PointsRecord {
  account_id: number
  account: string
  ts: number
  points: number
  conversation: string
  package_id: string
  rowKey?: string
}

export interface PointsAccountSummary {
  id: number
  name: string
  nickname: string
  ok: boolean
  error?: string
  total_count?: number
  consumed_points?: number
}

export interface PointsRecordsData {
  rows: PointsRecord[]
  total: number
  consumed_points: number
  page: number
  limit: number
  days: number
  accounts: PointsAccountSummary[]
  note?: string
}
