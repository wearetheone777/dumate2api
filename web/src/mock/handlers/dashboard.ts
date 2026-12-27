// web/src/mock/handlers/dashboard.ts - 仪表盘相关假数据
//
// 通道状态（/system/status）、统计、用量、月度账单、积分、临期、跨通道额度。
// 用量类接口共用同一份按天序列（dailyOf），所以 stats / overview 的数字互相对得上。
import type { MockRoute, MockRequest } from '../types'
import { MockHttpError, qint, seeded } from '../types'
import type { DailyRow, StatsSummary } from '@/api/stats'
import type { UsageByChannel, UsageOverview, UsageToday } from '@/api/usage'
import type { KeepaliveConfig, KeepaliveHealth, NotifyConfig } from '@/api/health'
import type { CheckinDetailData } from '@/api/checkin'
import type {
  Account as PoolAccount,
  AccountsData,
  BalanceEvent,
  DailyGrantRow,
  PointsData,
  PointsPackage,
  SourceRow,
} from '@/api/points'
import type { ChannelBalanceData, ChannelBalanceRow } from '@/api/channelbalance'
import type { ExpiringView } from '@/api/expiring'
import type { MonthlyBillingRow } from '@/api/traeruntime'

const NOW = Date.now()
const MIN = 60 * 1000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const WIN = 90

const pad = (n: number) => String(n).padStart(2, '0')
const round = (v: number, d = 0) => Math.round(v * 10 ** d) / 10 ** d
const iso = (ms: number) => new Date(ms).toISOString()

function hash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function dayStart(offset = 0): number {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d.getTime() - offset * DAY
}
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const dayStr = (offset = 0) => ymd(new Date(dayStart(offset)))

function regionOf(req: MockRequest): 'cn' | 'intl' | '' {
  const r = req.query.get('region')
  return r === 'cn' || r === 'intl' ? r : ''
}

const LONG_KEY =
  '一个名字特别特别特别长的 API Key 备注，用来测试表格列宽在极端情况下换行是否正常、显示会不会被截断、悬浮提示能不能完整展示 🚀🚀🚀 end-of-very-long-key-name'
const LONG_NAME =
  '这是一个名字特别特别长的网页账号备注用来测试账号卡片和表格在极端长度下会不会被撑破布局 🐋 whale-account-with-a-ridiculously-long-name'

// ---------------------------------------------------------------------------
// /system/status —— 全应用的通道/区域切换都依赖它，形状照搬 src/admin/routes/system.js
// ---------------------------------------------------------------------------

interface Caps {
  checkin: boolean
  credits: boolean
  growth: boolean
  media: boolean
  search: boolean
  regions: string[]
}

const CAPS: Record<string, Caps> = {
  dumate: { checkin: true, credits: true, growth: false, media: true, search: false, regions: [] },
  qwenwork: { checkin: false, credits: true, growth: false, media: false, search: true, regions: [] },
  traework: { checkin: true, credits: true, growth: false, media: false, search: false, regions: ['cn', 'intl'] },
  qoder: { checkin: true, credits: true, growth: false, media: false, search: false, regions: ['cn', 'intl'] },
  workbuddy: { checkin: true, credits: true, growth: true, media: false, search: false, regions: ['cn', 'intl'] },
}

/** 直连通道（TRAE / Qoder / WorkBuddy）的自持凭证账号 */
interface DirectAcct {
  uid: string
  nickname: string
  region: 'cn' | 'intl'
  enabled: boolean
  /** access token 到期（ms） */
  expiresAt: number
  refreshExpiresAt: number
  error?: string
}

const TRAE: DirectAcct[] = [
  { uid: 'u_100241', nickname: '夜航星', region: 'cn', enabled: true, expiresAt: NOW + 2 * HOUR + 14 * MIN, refreshExpiresAt: NOW + 9 * DAY },
  { uid: 'u_100587', nickname: '陈默ChenMo_前端组_长期维护', region: 'cn', enabled: true, expiresAt: NOW + 5 * HOUR, refreshExpiresAt: NOW + 21 * DAY },
  { uid: 'u_100912', nickname: '小呆🐟', region: 'cn', enabled: true, expiresAt: NOW + 40 * MIN, refreshExpiresAt: NOW + 26 * DAY },
  { uid: 'u_101204', nickname: 'linqiao_dev', region: 'cn', enabled: false, expiresAt: NOW + 6 * HOUR, refreshExpiresAt: NOW + 30 * DAY },
  {
    uid: 'u_101377', nickname: '备份号（余额告急，仅应急）', region: 'cn', enabled: true,
    expiresAt: NOW - 3 * HOUR, refreshExpiresAt: NOW + 4 * DAY, error: 'access token 已过期，等待自动刷新',
  },
  {
    uid: 'u_200018',
    nickname: 'Zhou Yang（International Workspace）· 这个昵称故意写得很长很长用来验证顶栏徽标和通道状态卡在极端长度下不会被撑破 🌏🚀',
    region: 'intl', enabled: true, expiresAt: NOW - 2 * DAY, refreshExpiresAt: NOW - 3 * DAY,
  },
  { uid: 'u_200133', nickname: 'overseas-backup', region: 'intl', enabled: true, expiresAt: NOW + 11 * DAY, refreshExpiresAt: NOW + 58 * DAY },
]

const QODER: DirectAcct[] = [
  { uid: 'q_3007', nickname: '阿凱', region: 'cn', enabled: true, expiresAt: NOW + 3 * HOUR, refreshExpiresAt: NOW + 20 * HOUR },
  {
    uid: 'q_3011',
    nickname: 'This is an intentionally very long account nickname with many spaces to test word wrapping in badges',
    region: 'cn', enabled: true, expiresAt: NOW + 26 * HOUR, refreshExpiresAt: NOW + 13 * DAY,
  },
  { uid: 'q_3029', nickname: 'qiuye.dev', region: 'cn', enabled: true, expiresAt: NOW + 9 * HOUR, refreshExpiresAt: NOW + 41 * DAY },
  { uid: 'q_3044', nickname: 'Nolan🎯 · 运维备用', region: 'cn', enabled: false, expiresAt: NOW + 4 * HOUR, refreshExpiresAt: NOW + 60 * DAY },
  { uid: 'q_4002', nickname: 'Zhou Yang (Global)', region: 'intl', enabled: true, expiresAt: NOW + 7 * HOUR, refreshExpiresAt: NOW + 44 * DAY },
]

const WORKBUDDY: DirectAcct[] = [
  { uid: 'wb_501', nickname: '主号（Zhou）', region: 'cn', enabled: true, expiresAt: NOW + 12 * HOUR, refreshExpiresAt: NOW + 70 * DAY },
  { uid: 'wb_517', nickname: '豆包味的猫🐱', region: 'cn', enabled: true, expiresAt: NOW + 30 * MIN, refreshExpiresAt: NOW + 12 * DAY },
  { uid: 'wb_533', nickname: 'xuyue', region: 'cn', enabled: true, expiresAt: NOW + 8 * HOUR, refreshExpiresAt: NOW + 33 * DAY },
  { uid: 'wb_602', nickname: 'Zhou Yang (Workspace-Global)', region: 'intl', enabled: true, expiresAt: NOW + 5 * HOUR, refreshExpiresAt: NOW + 50 * DAY },
  { uid: 'wb_644', nickname: 'intl-spare', region: 'intl', enabled: true, expiresAt: NOW + 20 * HOUR, refreshExpiresAt: NOW + 9 * DAY },
]

function directStatus(
  id: string,
  label: string,
  all: DirectAcct[],
  region: string,
  withToken: boolean,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const usable = all.filter((a) => a.enabled && !a.error && (!region || a.region === region))
  const has = usable.length > 0
  const exp = usable.map((a) => a.expiresAt)
  const ref = usable.map((a) => a.refreshExpiresAt)
  const token = exp.length ? Math.min(...exp) : Infinity
  const refresh = ref.length ? Math.min(...ref) : Infinity
  return {
    id,
    label,
    kind: 'direct',
    capabilities: CAPS[id],
    ready: has,
    loggedIn: has,
    accounts: usable.length,
    ...(region ? { region } : {}),
    account: usable[0] ? usable[0].nickname : '',
    ...(withToken
      ? {
          tokenExpiresAt: Number.isFinite(token) ? iso(token) : null,
          refreshExpiresAt: Number.isFinite(refresh) ? iso(refresh) : null,
          refreshExpired: refresh <= Date.now(),
        }
      : {}),
    error: region && !has ? (region === 'intl' ? '没有国际版账号' : '没有国内账号') : '',
    ...extra,
  }
}

/** 搭子网页凭证池（/points/accounts、/web-accounts/dashboard、用量积分段共用） */
interface WebAcct {
  id: number
  name: string
  nickname: string
  enabled: boolean
  state: PoolAccount['state']
  lastError: string
  checkin: string
  left: number | null
  total: number
  used: number
  subscribed: boolean
}

const WEB: WebAcct[] = [
  { id: 3, name: 'zhouyang_1024', nickname: '周扬', enabled: true, state: 'active', lastError: '', checkin: '今日已签到 +50 积分', left: 46180, total: 58800, used: 12620, subscribed: true },
  { id: 7, name: 'albee_backup', nickname: 'Albee🦋', enabled: true, state: 'active', lastError: '', checkin: '签到成功 +30 积分', left: 12650.5, total: 20000, used: 7349.5, subscribed: true },
  { id: 12, name: LONG_NAME, nickname: '橘子汽水', enabled: true, state: 'active', lastError: '', checkin: '今日已签到（连续 23 天）', left: 0, total: 5000, used: 5000, subscribed: false },
  {
    id: 15, name: 'test-lab', nickname: '—', enabled: false, state: 'no_credential',
    lastError: '登录态失效：HTTP 401 Unauthorized（refresh token 已过期，请重新扫码登录）',
    checkin: '未签到：凭证失效', left: 0, total: 0, used: 0, subscribed: false,
  },
  { id: 21, name: '备用号-02', nickname: '闲云', enabled: true, state: 'standby', lastError: '', checkin: '今日尚未签到', left: 9830, total: 10000, used: 170, subscribed: false },
  {
    id: 34, name: 'crow', nickname: '乌鸦哥', enabled: true, state: 'unknown',
    lastError: '上游限流 429 Too Many Requests（积分服务繁忙，请 10 分钟后再试）',
    checkin: '签到失败：上游返回错误码 -500', left: null, total: 0, used: 0, subscribed: false,
  },
  { id: 55, name: '小鹿🦌（测试）', nickname: '小鹿', enabled: true, state: 'active', lastError: '', checkin: '签到失败：活动已结束', left: 240, total: 5000, used: 4760, subscribed: true },
  { id: 88, name: 'new-guy', nickname: 'Newbie', enabled: true, state: 'active', lastError: '', checkin: '今日已签到 +10 积分', left: 123456789, total: 200000000, used: 76543211, subscribed: false },
]

function systemStatus(req: MockRequest): Record<string, unknown> {
  const region = regionOf(req)
  return {
    admin: { port: 9081, pid: 18342 },
    gateway: { port: 9080, online: true, paused: false, upstream_port: 8980, upstream_managed: true, source: 'gateway /health' },
    upstream: {
      port: 8980,
      managed: true,
      managed_port: 8980,
      discovery: [{ method: 'gateway /health', port: 8980, hit: true }],
    },
    install: { dir: 'C:\\Users\\zhou\\AppData\\Local\\Programs\\DuMate', exe_exists: true, config_exists: true },
    account: { name: 'zhouyang_1024', user_id: '188****2731' },
    versions: { node: 'v22.14.0', admin: 'module-2' },
    channels: {
      dumate: {
        id: 'dumate',
        label: '百度搭子',
        kind: 'http',
        capabilities: CAPS.dumate,
        port: 8980,
        ready: true,
        managed: true,
        fallback: { enabled: true, available: true },
        account: 'zhouyang_1024',
        accounts: WEB.filter((a) => a.enabled).length,
      },
      qwenwork: {
        id: 'qwenwork',
        label: '千问办公',
        kind: 'direct',
        capabilities: CAPS.qwenwork,
        ready: true,
        wasm: '0.9.27-beta.3',
        loggedIn: true,
        error: '',
        acpMode: 'max',
        account: '林晚晴',
        tier: 'Pro 会员',
        accounts: 3,
        tokenExpiresAt: iso(NOW + 42 * MIN),
        refreshExpiresAt: iso(NOW + 17 * HOUR + 20 * MIN),
        refreshExpired: false,
        refreshExpiringSoon: true,
      },
      traework: directStatus('traework', 'TRAE Work', TRAE, region, true, {}),
      qoder: directStatus('qoder', 'Qoder', QODER, region, true, { needsClient: false }),
      workbuddy: directStatus('workbuddy', 'WorkBuddy', WORKBUDDY, region, false, { needsClient: false }),
    },
  }
}

// ---------------------------------------------------------------------------
// 用量：按天序列（stats / usage overview / monthly billing 共用）
// ---------------------------------------------------------------------------

interface ChSpec {
  id: string
  label: string
  /** 日均请求量 [国内, 国际]（纯国内通道国际位无意义） */
  perDay: [number, number]
  /** 每请求输入 token 量级 */
  tok: number
  /** 输出 / 输入 */
  out: number
  /** 输入占 total 的比例 */
  in: number
  fail: number
  avgMs: number
  /** 首字延迟；null = 老日志没有首字字段 */
  ftMs: number | null
  models: Array<[string, number]>
}

const PLAIN = ['dumate', 'qwenwork']
const REGIONED = ['traework', 'qoder', 'workbuddy']
const ALL = [...PLAIN, ...REGIONED]

const SPECS: Record<string, ChSpec> = {
  dumate: {
    id: 'dumate', label: '百度搭子', perDay: [1284, 0], tok: 30000, out: 0.07, in: 0.9346, fail: 0.026, avgMs: 9347, ftMs: null,
    models: [
      ['ernie-4.5-turbo-128k', 0.31],
      ['deepseek-v3.2', 0.24],
      ['qwen3-235b-a22b', 0.18],
      ['doubao-seed-1-8-thinking-250915', 0.11],
      ['kimi-k2-thinking-turbowide-context-1m-preview-2026-11-rc3-with-tools-and-a-very-long-name', 0.07],
      ['glm-5.4-air', 0.05],
      ['ernie-x1/turbo:free', 0.02],
      ['tiny-model（窗口内只有 1 次请求）', 0.0002],
    ],
  },
  qwenwork: {
    id: 'qwenwork', label: '千问办公', perDay: [612, 0], tok: 28000, out: 0.08, in: 0.9259, fail: 0.015, avgMs: 21880, ftMs: 6720,
    models: [
      ['qwen3.5-plus', 0.42],
      ['qwen3-max-preview', 0.27],
      ['qwen3.5-coder-plus', 0.19],
      ['qvq-max-latest（视觉理解）', 0.07],
      ['qwen3-turbo', 0.05],
    ],
  },
  traework: {
    id: 'traework', label: 'TRAE Work', perDay: [741, 96], tok: 8258000, out: 0.035, in: 0.9662, fail: 0.055, avgMs: 15203, ftMs: 3120,
    models: [
      ['claude-sonnet-4-5-20250929', 0.36],
      ['claude-opus-4-1', 0.22],
      ['glm-4.6', 0.18],
      ['gpt-5-codex', 0.13],
      ['claude-3-7-sonnet-20250219（旧版兜底）', 0.08],
      ['doubao-seed-1-8', 0.03],
    ],
  },
  qoder: {
    id: 'qoder', label: 'Qoder', perDay: [407, 12], tok: 5490000, out: 0.06, in: 0.9434, fail: 0.066, avgMs: 12876, ftMs: 2210,
    models: [
      ['claude-sonnet-4-5', 0.44],
      ['gpt-5', 0.31],
      ['gemini-3-pro-preview', 0.15],
      ['qoder/gpt-5-codex:high', 0.1],
    ],
  },
  workbuddy: {
    id: 'workbuddy', label: 'WorkBuddy', perDay: [233, 0.6], tok: 4288000, out: 0.05, in: 0.9524, fail: 0.026, avgMs: 9870, ftMs: 1890,
    models: [
      ['codebuddy-claude-sonnet-4-5', 0.51],
      ['claude-opus-4-5', 0.28],
      ['deepseek-v3.2', 0.21],
    ],
  },
}

const KEYS: Array<[string, number]> = [
  ['Claude Code · 主力机', 0.34],
  ['Cherry Studio', 0.21],
  ['OpenCode-备用', 0.14],
  ['dify-prod', 0.11],
  ['Cline / Windsor 测试', 0.08],
  [LONG_KEY, 0.05],
  ['opencode-wsl（Ubuntu 24.04）', 0.04],
  ['老电脑-ThinkPad', 0.03],
]

interface DayRow {
  day: string
  requests: number
  failed: number
  input: number
  output: number
  msSum: number
  ftSum: number
  ftN: number
  streams: number
}

interface Agg {
  requests: number
  failed: number
  input: number
  output: number
  tokens: number
  msSum: number
  ftSum: number
  ftN: number
  streams: number
}

const SERIES = new Map<string, DayRow[]>()

function oneChannel(spec: ChSpec, reg: 'cn' | 'intl'): DayRow[] {
  const key = `${spec.id}:${reg}:${dayStr(0)}`
  const hit = SERIES.get(key)
  if (hit) return hit
  const rnd = seeded(hash(key))
  const perDay = reg === 'intl' ? spec.perDay[1] : spec.perDay[0]
  // 今天只过了半天：按已过时间比例缩放，否则「今日」卡片与折线最后一点对不上
  const elapsed = Math.min(1, Math.max(0.06, (Date.now() - dayStart(0)) / DAY))
  const ft = spec.ftMs
  const rows: DayRow[] = []
  for (let i = WIN - 1; i >= 0; i--) {
    const date = new Date(dayStart(i))
    const weekend = date.getDay() === 0 || date.getDay() === 6
    let scale = (weekend ? 0.38 : 1) * (0.7 + rnd() * 0.6)
    if (i === 83) scale = 4.6
    if (i === 77) scale = 0
    if (i === 71) scale = 0.5
    if (i === 62) scale = 0.002
    if (i === 0) scale *= elapsed
    const requests = Math.round(perDay * scale)
    const rate = i === 71 ? 0.62 : spec.fail * (0.4 + rnd() * 1.2)
    const failed = Math.min(requests, Math.round(requests * rate))
    const input = Math.round(requests * spec.tok * (0.75 + rnd() * 0.5))
    const output = Math.round(input * spec.out * (0.8 + rnd() * 0.4))
    const hasFt = requests > 0 && ft != null
    rows.push({
      day: ymd(date),
      requests,
      failed,
      input,
      output,
      msSum: requests * spec.avgMs * (0.7 + rnd() * 0.6),
      ftSum: hasFt ? requests * ft * (0.8 + rnd() * 0.4) : 0,
      ftN: hasFt ? requests : 0,
      streams: Math.round(requests * (0.52 + rnd() * 0.3)),
    })
  }
  SERIES.set(key, rows)
  return rows
}

function sumRows(parts: DayRow[][]): DayRow[] {
  const out: DayRow[] = []
  for (let i = 0; i < WIN; i++) {
    const r: DayRow = { day: parts[0][i].day, requests: 0, failed: 0, input: 0, output: 0, msSum: 0, ftSum: 0, ftN: 0, streams: 0 }
    for (const p of parts) {
      const x = p[i]
      r.requests += x.requests
      r.failed += x.failed
      r.input += x.input
      r.output += x.output
      r.msSum += x.msSum
      r.ftSum += x.ftSum
      r.ftN += x.ftN
      r.streams += x.streams
    }
    out.push(r)
  }
  return out
}

/** 某通道（'' = 全部）在某区域视图下（'' = 全量）的 90 天序列，最新一天在末尾 */
function dailyOf(ch: string, region: string): DayRow[] {
  if (ch) {
    const spec = SPECS[ch]
    if (!spec) return dailyOf('', region)
    return oneChannel(spec, REGIONED.includes(ch) ? (region === 'intl' ? 'intl' : 'cn') : 'cn')
  }
  if (region === 'intl') return sumRows(REGIONED.map((c) => oneChannel(SPECS[c], 'intl')))
  const parts = ALL.map((c) => oneChannel(SPECS[c], 'cn'))
  if (!region) parts.push(...REGIONED.map((c) => oneChannel(SPECS[c], 'intl')))
  return sumRows(parts)
}

function aggOf(rows: DayRow[]): Agg {
  const a: Agg = { requests: 0, failed: 0, input: 0, output: 0, tokens: 0, msSum: 0, ftSum: 0, ftN: 0, streams: 0 }
  for (const r of rows) {
    a.requests += r.requests
    a.failed += r.failed
    a.input += r.input
    a.output += r.output
    a.msSum += r.msSum
    a.ftSum += r.ftSum
    a.ftN += r.ftN
    a.streams += r.streams
  }
  a.tokens = a.input + a.output
  return a
}

const win = (ch: string, region: string, days: number) => aggOf(dailyOf(ch, region).slice(WIN - days))

/** 按权重把 total 拆成若干份（最后一份兜底，保证合计相等） */
function split(total: number, ws: number[]): number[] {
  const sum = ws.reduce((s, w) => s + w, 0) || 1
  let used = 0
  return ws.map((w, i) => {
    const v = i === ws.length - 1 ? total - used : Math.round((total * w) / sum)
    used += v
    return v
  })
}

interface Bucket {
  requests: number
  total_tokens: number
  input_tokens: number
  output_tokens: number
  failed: number
  avg_ms: number
  avg_first_token_ms: number | null
  first_token_samples: number
  // 用量页 2026-12-16 新列（真实接口恒有这些字段，mock 必须一起造，
  // 否则 dev:mock 下新列全空 = 布局问题看不出来）。分位数 mock 不求真值，
  // 按均值派生的确定性近似；形态覆盖要紧的是 无样本=null 与 图片=0
  ttfb_samples: number
  ttfb_p50: number | null
  ttfb_p90: number | null
  image_requests: number
  image_compressed: number
  image_cached: number
  image_bytes: number
  image_bytes_before: number
}

function buckets(a: Agg, ws: number[], inShare: number): Bucket[] {
  const req = split(a.requests, ws)
  const tok = split(a.tokens, ws)
  const fail = split(a.failed, ws)
  const ms = split(a.msSum, ws)
  const ft = split(a.ftSum, ws)
  const ftn = split(a.ftN, ws)
  return ws.map((_, i) => {
    const avgFt = ftn[i] ? round(ft[i] / ftn[i]) : null
    // 图片形态刻意做成「有的桶有、有的桶没有」：全零会让新列在 dev:mock 下
    // 永远显示「—」，看不出列宽/换行问题。按桶序号取模，确定性可复现
    const hasImg = req[i] > 0 && i % 3 === 0
    const imgReqs = hasImg ? Math.max(1, Math.round(req[i] * 0.12)) : 0
    const imgBytes = hasImg ? imgReqs * 420_000 : 0
    return {
      requests: req[i],
      total_tokens: tok[i],
      input_tokens: Math.round(tok[i] * inShare),
      output_tokens: tok[i] - Math.round(tok[i] * inShare),
      failed: fail[i],
      avg_ms: req[i] ? round(ms[i] / req[i], 1) : 0,
      avg_first_token_ms: avgFt,
      first_token_samples: ftn[i],
      ttfb_samples: ftn[i],
      ttfb_p50: avgFt == null ? null : round(avgFt * 0.9),
      ttfb_p90: avgFt == null ? null : round(avgFt * 1.8),
      image_requests: imgReqs,
      image_compressed: hasImg ? Math.round(imgReqs * 0.7) : 0,
      image_cached: hasImg ? Math.round(imgReqs * 0.2) : 0,
      image_bytes: hasImg ? Math.round(imgBytes * 0.18) : 0,
      image_bytes_before: imgBytes,
    }
  })
}

const jitter = (list: Array<[string, number]>, rnd: () => number) => list.map(([, w]) => w * (0.6 + rnd() * 0.8))

/** 多通道同名合并（全部通道视图）：均值按请求数加权，不能用平均数的平均 */
function merge<T extends Bucket>(parts: T[], keyOf: (r: T) => string, build: (b: Bucket, key: string) => T): T[] {
  const acc = new Map<string, { row: T; ms: number; ft: number }>()
  for (const r of parts) {
    const k = keyOf(r)
    const o = acc.get(k)
    if (!o) {
      acc.set(k, { row: r, ms: r.avg_ms * r.requests, ft: (r.avg_first_token_ms || 0) * r.first_token_samples })
      continue
    }
    o.ms += r.avg_ms * r.requests
    o.ft += (r.avg_first_token_ms || 0) * r.first_token_samples
    o.row.requests += r.requests
    o.row.total_tokens += r.total_tokens
    o.row.input_tokens += r.input_tokens
    o.row.output_tokens += r.output_tokens
    o.row.failed += r.failed
    o.row.first_token_samples += r.first_token_samples
    // 计数型字段直接相加（图片/首字样本），均值型走加权，分位数合并后重派生
    o.row.ttfb_samples += r.ttfb_samples
    o.row.image_requests += r.image_requests
    o.row.image_compressed += r.image_compressed
    o.row.image_cached += r.image_cached
    o.row.image_bytes += r.image_bytes
    o.row.image_bytes_before += r.image_bytes_before
  }
  const out: T[] = []
  for (const { row, ms, ft } of Array.from(acc.values())) {
    const avgFt = row.first_token_samples ? round(ft / row.first_token_samples) : null
    out.push(
      build(
        {
          requests: row.requests,
          total_tokens: row.total_tokens,
          input_tokens: row.input_tokens,
          output_tokens: row.output_tokens,
          failed: row.failed,
          avg_ms: row.requests ? round(ms / row.requests, 1) : 0,
          avg_first_token_ms: avgFt,
          first_token_samples: row.first_token_samples,
          ttfb_samples: row.ttfb_samples,
          ttfb_p50: avgFt == null ? null : round(avgFt * 0.9),
          ttfb_p90: avgFt == null ? null : round(avgFt * 1.8),
          image_requests: row.image_requests,
          image_compressed: row.image_compressed,
          image_cached: row.image_cached,
          image_bytes: row.image_bytes,
          image_bytes_before: row.image_bytes_before,
        },
        keyOf(row),
      ),
    )
  }
  return out
}

interface ModelRow extends Bucket {
  model: string
}
interface KeyRow extends Bucket {
  name: string
}
const byTokens = (a: Bucket, b: Bucket) => b.total_tokens - a.total_tokens

function modelRows(ch: string, region: string, days: number, rnd: () => number): ModelRow[] {
  if (ch) {
    const spec = SPECS[ch]
    return buckets(win(ch, region, days), jitter(spec.models, rnd), spec.in)
      .map((b, i) => ({ model: spec.models[i][0], ...b }))
      .filter((m) => m.requests > 0)
      .sort(byTokens)
  }
  const parts: ModelRow[] = []
  for (const c of ALL) {
    const spec = SPECS[c]
    parts.push(
      ...buckets(win(c, region, days), jitter(spec.models, rnd), spec.in).map((b, i) => ({ model: spec.models[i][0], ...b })),
    )
  }
  return merge(parts, (m) => m.model, (b, model) => ({ model, ...b }))
    .filter((m) => m.requests > 0)
    .sort(byTokens)
}

function keyRows(ch: string, region: string, days: number, rnd: () => number): KeyRow[] {
  const keys = region === 'intl' ? KEYS.slice(0, 4) : KEYS
  if (ch) {
    return buckets(win(ch, region, days), jitter(keys, rnd), SPECS[ch].in)
      .map((b, i) => ({ name: keys[i][0], ...b }))
      .filter((k) => k.requests > 0)
      .sort(byTokens)
  }
  const parts: KeyRow[] = []
  for (const c of ALL) {
    parts.push(...buckets(win(c, region, days), jitter(keys, rnd), SPECS[c].in).map((b, i) => ({ name: keys[i][0], ...b })))
  }
  return merge(parts, (k) => k.name, (b, name) => ({ name, ...b }))
    .filter((k) => k.requests > 0)
    .sort(byTokens)
}

/** 搭子各网页账号的积分账单（/usage/overview 的 points_by_account） */
const POINT_BY_ACCT: Array<{ id: number; name: string; ok: boolean; consumed_points?: number; count?: number; error?: string }> = [
  { id: 3, name: 'zhouyang_1024', ok: true, consumed_points: 1284.5, count: 312 },
  { id: 7, name: 'albee_backup', ok: true, consumed_points: 862, count: 201 },
  { id: 12, name: LONG_NAME, ok: true, consumed_points: 457.25, count: 96 },
  { id: 21, name: '备用号-02', ok: true, consumed_points: 0, count: 0 },
  { id: 55, name: '小鹿🦌（测试）', ok: true, consumed_points: 98321.75, count: 1402 },
  { id: 15, name: 'test-lab', ok: false, error: '登录态失效：HTTP 401 Unauthorized（refresh token 已过期，请重新扫码登录）' },
  { id: 34, name: 'crow', ok: false, error: '上游限流 429 Too Many Requests（积分服务繁忙，请稍后重试）' },
]

// 按账号（请求日志口径）的权重表。名字复用积分账单那批，但**刻意多一行
// (未知)**——真实日志里 channel/account 字段上线前的历史行就是这个形态，
// mock 不覆盖它，就看不出「未知」行把排序和列宽带偏的问题
const ACCT_LOG: Array<[string, number]> = [
  ['zhouyang_1024', 30],
  ['小鹿🦌（测试）', 24],
  ['albee_backup', 16],
  [LONG_NAME, 12],
  ['(未知)', 10],
  ['备用号-02', 5],
  ['crow', 3],
]

function accountRows(ch: string, region: string, days: number, rnd: () => number): KeyRow[] {
  if (ch) {
    return buckets(win(ch, region, days), jitter(ACCT_LOG, rnd), SPECS[ch].in)
      .map((b, i) => ({ name: ACCT_LOG[i][0], ...b }))
      .filter((a) => a.requests > 0)
      .sort(byTokens)
  }
  const parts: KeyRow[] = []
  for (const c of ALL) {
    parts.push(...buckets(win(c, region, days), jitter(ACCT_LOG, rnd), SPECS[c].in).map((b, i) => ({ name: ACCT_LOG[i][0], ...b })))
  }
  return merge(parts, (a) => a.name, (b, name) => ({ name, ...b }))
    .filter((a) => a.requests > 0)
    .sort(byTokens)
}

function todayCard(last: DayRow, models: ModelRow[], dumate: boolean): UsageToday {
  const top = models.slice(0, 5)
  const toks = split(last.input + last.output, top.map((m) => m.total_tokens))
  return {
    requests: last.requests,
    tokens: last.input + last.output,
    failed: last.failed,
    success_rate: last.requests ? round(((last.requests - last.failed) / last.requests) * 100, 1) : null,
    avg_ms: last.requests ? round(last.msSum / last.requests, 1) : null,
    avg_first_token_ms: last.ftN ? round(last.ftSum / last.ftN) : null,
    first_token_samples: last.ftN,
    input_tokens: last.input,
    output_tokens: last.output,
    stream_count: last.streams,
    models: top.map((m, i) => ({ model: m.model, tokens: toks[i] })),
    consumed_points: dumate ? 100925.5 : null,
    point_records: dumate ? 2011 : null,
  }
}

function usageOverview(req: MockRequest): UsageOverview {
  const days = Math.min(WIN, Math.max(1, qint(req.query, 'days', 14)))
  const region = regionOf(req)
  const raw = req.query.get('channel') || ''
  const ch = ALL.includes(raw) ? raw : ''
  const rows = dailyOf(ch, region).slice(WIN - days)
  const a = aggOf(rows)
  const rnd = seeded(hash(`${ch}:${region}:${days}:${dayStr(0)}`))
  const dumate = ch === '' || ch === 'dumate'
  const models = modelRows(ch, region, days, rnd)
  const keys = keyRows(ch, region, days, rnd)
  const accounts = accountRows(ch, region, days, rnd)
  const week = aggOf(rows.slice(-7))
  const consumed = POINT_BY_ACCT.reduce((s, p) => s + (p.consumed_points || 0), 0)

  const by_channel: UsageByChannel[] = []
  if (!ch) {
    for (const c of ALL) {
      const w = win(c, region, days)
      by_channel.push({
        id: c,
        label: SPECS[c].label,
        requests: w.requests,
        total_tokens: w.tokens,
        failed: w.failed,
        avg_ms: w.requests ? round(w.msSum / w.requests, 1) : 0,
        avg_first_token_ms: w.ftN ? round(w.ftSum / w.ftN) : null,
        first_token_samples: w.ftN,
      })
    }
    if (!region) {
      by_channel.push({
        id: 'untagged',
        label: '未标注',
        requests: Math.round(37 * (days / 14)),
        total_tokens: Math.round(1842277 * (days / 14)),
        failed: 2,
        avg_ms: 10456.8,
        avg_first_token_ms: null,
        first_token_samples: 0,
      })
    }
    by_channel.sort((x, y) => y.requests - x.requests)
  }

  const note = dumate
    ? '本地网关日志口径（只统计经本网关的请求）；积分账单来自搭子上游，约 60s 缓存，缓存中的数字会标「缓存于」。'
    : region
      ? `只统计${region === 'intl' ? '国际版' : '国内版'}账号经本网关的请求；直连通道用各自的积分池，没有搭子那套上游积分账单。`
      : '只统计经本网关的请求；该通道用直连积分池，consumed 系列为 0。'

  return {
    days,
    channel: ch,
    cards: {
      today: todayCard(rows[rows.length - 1], models, dumate),
      week: { requests: week.requests, tokens: week.tokens, failed: week.failed },
      consumed: dumate ? round(consumed, 2) : 0,
      consumed_records: dumate ? 2011 : 0,
      active_keys: keys.filter((k) => k.requests > 0).length,
      top_model: a.tokens > 0 && models[0] ? models[0].model : null,
    },
    daily: rows.map((r) => ({ day: r.day, requests: r.requests, total_tokens: r.input + r.output, failed: r.failed })),
    by_model: models,
    by_channel,
    by_key: keys,
    by_account: accounts,
    points_by_account: dumate ? POINT_BY_ACCT : [],
    points_cache: dumate ? { cached: true, cached_at: Date.now() - 4.5 * MIN } : null,
    note,
  }
}

// ---------------------------------------------------------------------------
// 积分（搭子）
// ---------------------------------------------------------------------------

const PACKAGES: PointsPackage[] = [
  {
    kind: 'subscription', package_type: 'professional_monthly', source: '专业版月度订阅',
    total: 50000, used: 10210, left: 39790, granted_at: NOW - 12 * DAY, expire_at: NOW + 18 * DAY, status: 'active',
  },
  {
    kind: 'incremental', package_type: 'checkin_bonus', source: '每日签到赠送',
    total: 2700, used: 1320, left: 1380, granted_at: NOW - 5 * DAY, expire_at: NOW + 25 * DAY, status: 'active',
  },
  {
    kind: 'incremental', package_type: 'activity_gift', source: '双十一活动礼包（限时）',
    total: 5000, used: 420, left: 4580, granted_at: NOW - 40 * DAY, expire_at: NOW + 36 * HOUR, status: 'expiring',
  },
  {
    kind: 'incremental', package_type: 'invite_reward', source: '邀请好友奖励',
    total: 800, used: 610, left: 190, granted_at: NOW - 27 * DAY, expire_at: NOW + 3 * DAY + 4 * HOUR, status: 'expiring',
  },
  {
    kind: 'incremental', package_type: 'newbie_trial', source: '新人体验包（已过期，未用完作废）',
    total: 2000, used: 200, left: 1800, granted_at: NOW - 95 * DAY, expire_at: NOW - 8 * DAY, status: 'expired',
  },
  {
    kind: 'incremental', package_type: 'team_shared_bonus_pool', source: '团队共享奖励池：这是一个特别特别长的来源名称，用来验证积分明细表格的列在极端长度下换行是否正常 🎁',
    total: 1000, used: 1000, left: 0, granted_at: null, expire_at: null, status: 'exhausted',
  },
]

const EXPIRED_UNUSED: PointsPackage[] = [
  {
    kind: 'incremental', package_type: 'flash_campaign', source: '周年庆闪赠（未使用已过期）',
    total: 1500, used: 0, left: 1500, granted_at: NOW - 60 * DAY, expire_at: NOW - 30 * DAY, status: 'expired',
  },
]

const SOURCES: SourceRow[] = [
  { source: 'professional_monthly', count: 1, total: 50000, used: 10210, left: 39790, first_at: NOW - 12 * DAY, last_at: NOW - 12 * DAY, active_days: 12, days_since_last: 0 },
  { source: 'checkin_bonus', count: 9, total: 2700, used: 1320, left: 1380, first_at: NOW - 8 * DAY, last_at: NOW - 5 * HOUR, active_days: 6, days_since_last: 0 },
  { source: 'activity_gift', count: 1, total: 5000, used: 420, left: 4580, first_at: NOW - 40 * DAY, last_at: NOW - 40 * DAY, active_days: 3, days_since_last: 3 },
  { source: 'invite_reward', count: 2, total: 800, used: 610, left: 190, first_at: NOW - 27 * DAY, last_at: NOW - 19 * DAY, active_days: 2, days_since_last: 6 },
  { source: 'newbie_trial（从未使用，所以没有最近使用时间）', count: 1, total: 2000, used: 0, left: 2000, first_at: NOW - 95 * DAY, last_at: null, active_days: 0, days_since_last: null },
]

function grants(): DailyGrantRow[] {
  const rnd = seeded(20261206)
  const out: DailyGrantRow[] = []
  for (let i = 29; i >= 0; i--) {
    const miss = i === 4 || i === 17
    out.push({
      day: dayStr(i),
      granted: miss ? 0 : Math.round(30 + rnd() * 40),
      used: miss ? 0 : Math.round(rnd() * 90),
      count: miss ? 0 : 1 + Math.round(rnd() * 2),
    })
  }
  return out
}

function pointsData(refresh: boolean): PointsData {
  const live = PACKAGES.filter((p) => p.status === 'active' || p.status === 'expiring')
  const sum = (k: 'total' | 'used' | 'left') => live.reduce((s, p) => s + p[k], 0)
  return {
    subscribed: true,
    total: sum('total'),
    used: sum('used'),
    left: sum('left'),
    has_remaining: true,
    throttled: false,
    throttle_reason: '',
    packages: PACKAGES,
    expiring: PACKAGES.filter((p) => p.status === 'expiring'),
    sources: SOURCES,
    daily_grant: grants(),
    expired_unused: EXPIRED_UNUSED,
    upstream_port: 8980,
    account_id: 'local',
    account_name: 'zhouyang_1024',
    via: 'desktop',
    fetched_at: Date.now(),
    cached: !refresh,
  }
}

function poolAccounts(): AccountsData {
  const accounts: PoolAccount[] = WEB.map((a, i) => ({
    name: a.name,
    user_id: `19${String(a.id).padStart(6, '0')}`,
    last_login: NOW - i * 37 * HOUR,
    age_days: i === 2 ? null : 12 + i * 43,
    state: a.state,
    has_credentials: a.state !== 'no_credential',
    active: a.enabled,
    points: { left: a.left || 0, total: a.total, used: a.used },
    points_note: a.lastError ? `查询失败：${a.lastError}` : a.state === 'standby' ? '备用号，不参与轮换' : '',
    web: {
      id: a.id,
      name: a.name,
      enabled: a.enabled,
      has_error: !!a.lastError,
      last_error: a.lastError,
      checkin_result: a.checkin,
      points: a.left,
    },
  }))
  const count = (s: PoolAccount['state']) => accounts.filter((a) => a.state === s).length
  return {
    accounts,
    total: accounts.length,
    active: count('active'),
    standby: count('standby'),
    no_credential: count('no_credential'),
    unknown: count('unknown'),
  }
}

// ---------------------------------------------------------------------------
// 月度账单
// ---------------------------------------------------------------------------

const BILL_SHARE: Record<string, number> = { dumate: 0.38, qwenwork: 0.19, traework: 0.24, qoder: 0.12, workbuddy: 0.07 }

function monthList(): string[] {
  const out: string[] = []
  const d = new Date()
  for (let i = 0; i < 6; i++) {
    out.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`)
    d.setMonth(d.getMonth() - 1)
  }
  return out
}

function billingRows(month: string, channel: string): MonthlyBillingRow[] {
  const rnd = seeded(hash(`bill:${month}:${channel}`))
  const elapsed = month === monthList()[0] ? Math.max(0.1, new Date().getDate() / 30) : 1
  const out: MonthlyBillingRow[] = []
  for (const c of ALL) {
    if (channel && c !== channel) continue
    const spec = SPECS[c]
    const total = Math.round(100000 * BILL_SHARE[c] * (0.8 + rnd() * 0.4) * elapsed)
    const toks = split(total, jitter(KEYS, rnd))
    KEYS.forEach(([name], i) => {
      if (toks[i] < 5) return
      const tpr = spec.tok * (1 + spec.out) * (0.8 + rnd() * 0.4)
      out.push({
        month,
        channel: c,
        key_id: name,
        requests: toks[i],
        input_tokens: Math.round(toks[i] * tpr * spec.in),
        output_tokens: Math.round(toks[i] * tpr * (1 - spec.in)),
        total_tokens: Math.round(toks[i] * tpr),
        failed: Math.round(toks[i] * spec.fail * (0.5 + rnd())),
      })
    })
  }
  return out.sort((a, b) => b.total_tokens - a.total_tokens)
}

// ---------------------------------------------------------------------------
// 保活 / 告警推送 / 余额流水 / 签到 / 对账 —— 写接口只改内存状态，刷新页面即复位
// ---------------------------------------------------------------------------

const keepConfig: KeepaliveConfig = {
  enabled: true,
  hour: 4,
  minute: 30,
  jitter_minutes: 20,
  warn_hours: 72,
  sem_cap: 2,
  per_account_delay_ms: 1500,
  balance_threshold: 1000,
  checkin: true,
}

const notifyConfig: NotifyConfig = {
  enabled: true,
  type: 'feishu',
  url: 'https://open.feishu.cn/open-apis/bot/v2/hook/7c1f3a9e-5b24-4d0e-9a61-2f8c6b4e1d30',
  chat_id: '',
}
const NOTIFY_TYPES = ['feishu', 'wecom', 'dingtalk', 'telegram', 'generic']

let runStartedAt = 0
let lastRunOk = false
let observeCalls = 0
let observedExtra: BalanceEvent[] = []

function pick(src: any, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of keys) if (src && src[k] !== undefined) out[k] = src[k]
  return out
}

function keepaliveHealth(): KeepaliveHealth {
  // 触发式保活：点「立即保活」后 15s 内轮询看到 running，之后看到结果（不用定时器）
  const running = Date.now() - runStartedAt < 15000
  const web = WEB.map((a, i) => {
    const cooling = a.id === 21
    return {
      id: a.id,
      name: a.name,
      enabled: a.enabled,
      state: !a.enabled ? 'disabled' : cooling ? 'cooling' : a.lastError ? 'error' : 'healthy',
      cooling,
      cool_remaining_s: cooling ? 5420 : 0,
      cooldown_reason: cooling ? '上游 429 限流，冷却 2 小时' : '',
      disabled: !a.enabled,
      disabled_reason: a.enabled ? '' : '凭证失效后自动停用',
      token_expires_in_s: a.enabled ? Math.round((3 * HOUR + i * 47 * MIN) / 1000) : null,
      ok_count: 26 - i * 3,
      fail_count: a.lastError ? 3 + i : 0,
      last_error: a.lastError,
    }
  })
  const one = (channel: string, uid: string, name: string, bad: string, skip: boolean, exp: number | null) => ({
    channel,
    uid,
    name,
    ok: !bad,
    skipped: skip,
    error: bad,
    expire_at: exp,
    expire_warn:
      exp != null && exp - Date.now() < keepConfig.warn_hours * HOUR
        ? { expire_at: exp, left_hours: round((exp - Date.now()) / HOUR, 1) }
        : null,
  })
  return {
    ok: true,
    summary: {
      crit: 2,
      warn: 2,
      accounts: web.length + TRAE.length + QODER.length + WORKBUDDY.length,
      enabled:
        web.filter((a) => a.enabled).length +
        [...TRAE, ...QODER, ...WORKBUDDY].filter((a) => a.enabled).length,
      healthy:
        web.filter((a) => a.state === 'healthy').length +
        [...TRAE, ...QODER, ...WORKBUDDY].filter((a) => a.enabled && !a.error).length,
    },
    alerts: [
      {
        level: 'crit',
        channel: 'dumate',
        account: 'test-lab',
        reason: 'refresh_expired',
        message: 'refresh token 已过期 3 天，需重新扫码登录',
      },
      {
        level: 'crit',
        channel: 'workbuddy',
        account: '主号（Zhou）',
        reason: 'exhausted',
        message: '余额为 0，已被冻结，等待签到解冻',
      },
      {
        level: 'warn',
        channel: 'dumate',
        account: '小鹿🦌（测试）',
        reason: 'low_balance',
        message: '剩余 240 积分，低于阈值 1000',
      },
      {
        level: 'warn',
        channel: 'traework',
        account: TRAE[5].nickname,
        reason: 'expiring',
        message: 'token 11 小时后到期，建议重新登录',
      },
    ],
    web,
    keepalive: {
      enabled: keepConfig.enabled,
      hour: keepConfig.hour,
      minute: keepConfig.minute,
      warn_hours: keepConfig.warn_hours,
      running,
      next_run_at: new Date(dayStart(-1) + keepConfig.hour * HOUR + keepConfig.minute * MIN).toISOString(),
      last_run_at: runStartedAt
        ? new Date(runStartedAt).toISOString()
        : new Date(NOW - 19 * HOUR - 40 * MIN).toISOString(),
      last_run_ok: lastRunOk,
      last_results: [
        ...TRAE.map((a) => one('traework', a.uid, a.nickname, a.error || '', !a.enabled, a.refreshExpiresAt)),
        ...QODER.slice(0, 3).map((a) => one('qoder', a.uid, a.nickname, '', false, a.refreshExpiresAt)),
        ...WORKBUDDY.slice(0, 2).map((a) => one('workbuddy', a.uid, a.nickname, '', false, a.refreshExpiresAt)),
        ...WEB.map((a) => one('dumate', String(a.id), a.name, a.lastError, !a.enabled, null)),
      ],
    },
  }
}

/** 余额流水：各账号 [通道, 账号, 基准余额] */
const BAL_ACCOUNTS: Array<[string, string, number]> = [
  ['dumate', 'zhouyang_1024', 58800],
  ['dumate', 'albee_backup', 20000],
  ['dumate', LONG_NAME, 5000],
  ['dumate', '小鹿🦌（测试）', 5000],
  ['qwenwork', '林晚晴', 2600],
  ['traework', '夜航星', 3200],
  ['traework', '陈默ChenMo_前端组_长期维护', 1500],
  ['qoder', '阿凱', 9200],
  ['workbuddy', '主号（Zhou）', 4100],
]

/** 全量流水（最新在前）。先全量生成再按 query 过滤，保证同一天每次给同一串数 */
function allEvents(): BalanceEvent[] {
  const rnd = seeded(hash(`bal:${dayStr(0)}`))
  const now = Date.now()
  const rows: BalanceEvent[] = []
  BAL_ACCOUNTS.forEach(([channel, account, base], k) => {
    let balance = base
    const n = 18 + k * 4
    for (let i = n; i >= 0; i--) {
      const ts = now - i * 5 * HOUR - k * 23 * MIN - Math.round(rnd() * HOUR)
      // 每个账号最早一条是基线行：delta=null，不算变动
      const baseline = i === n
      const grant = rnd() < 0.24
      const delta = baseline
        ? null
        : grant
          ? round(base * (0.02 + rnd() * 0.06), 2)
          : -round(base * (0.005 + rnd() * 0.03), 2)
      const before = baseline ? null : balance
      if (delta != null) balance = round(balance + delta, 2)
      rows.push({
        ts,
        account,
        channel,
        balance,
        delta,
        before,
        after: balance,
        source: baseline ? 'baseline' : grant ? (rnd() < 0.5 ? 'checkin' : 'grant') : 'request',
      })
    }
  })
  return [...rows, ...observedExtra].sort((a, b) => b.ts - a.ts)
}

interface CheckMember {
  id: number
  name: string
  /** 每天签到的概率：账号习惯不同（雷打不动 / 三天打鱼 / 几乎不签） */
  prob: number
  unsupported?: boolean
  region?: 'cn' | 'global'
}

function checkinDetail(req: MockRequest): CheckinDetailData {
  const channel = req.query.get('channel') || 'dumate'
  // 千问办公没有签到体系：后端对它 400，页面也不渲染这张卡片
  if (channel === 'qwenwork') throw new MockHttpError(400, { error: '千问办公没有签到体系，不提供签到明细' })
  const region = regionOf(req)
  const now = new Date()
  const year = qint(req.query, 'year', now.getFullYear())
  const month = Math.min(12, Math.max(1, qint(req.query, 'month', now.getMonth() + 1)))
  const dim = new Date(year, month, 0).getDate()
  const cur = year === now.getFullYear() && month === now.getMonth() + 1
  const past = year < now.getFullYear() || (year === now.getFullYear() && month < now.getMonth() + 1)
  const lastDay = cur ? now.getDate() : past ? dim : 0
  const inRegion = (r: string) => !region || r === region
  const directMembers = (all: DirectAcct[], base: number, prob: number): CheckMember[] =>
    all
      .filter((a) => a.enabled && inRegion(a.region))
      .map((a, i) => ({ id: base + i, name: a.nickname, prob: Math.max(0.15, prob - i * 0.14) }))
  let members: CheckMember[] = []
  if (channel === 'dumate') {
    members = WEB.filter((a) => a.enabled).map((a, i) => ({
      id: a.id,
      name: a.name,
      prob: [0.97, 0.9, 0.55, 0.38, 0.22, 0.75][i] ?? 0.6,
    }))
  } else if (channel === 'traework') {
    members = directMembers(TRAE, 100, 0.92)
  } else if (channel === 'qoder') {
    members = directMembers(QODER, 200, 0.88)
  } else {
    members = WORKBUDDY.filter((a) => a.enabled && inRegion(a.region)).map((a, i) => ({
      id: 300 + i,
      name: a.nickname,
      prob: 0.8,
      // WorkBuddy 国际版上游没有签到接口：账号照列，标出来
      unsupported: a.region === 'intl',
      region: a.region === 'intl' ? 'global' : 'cn',
    }))
  }
  const credits: Array<number | null> =
    channel === 'dumate' ? [50, 30, 100, 10, null] : channel === 'traework' ? [200, 350, 500] : [500, 1000, 1500]
  const source = channel === 'dumate' ? 'upstream' : channel === 'traework' ? 'claim' : 'grant'
  const todayKey = dayStr(0)

  const accounts = members.map((m) => {
    const rnd = seeded(hash(`${channel}:${year}:${month}:${m.id}`))
    // 键与 today 同格式（YYYY-MM-DD）：后端就是用 days[today] 判断今天签没签
    const days: Record<string, { source: string; credits: number | null; at: number | null }> = {}
    let last: number | null = null
    if (!m.unsupported) {
      for (let d = 1; d <= lastDay; d++) {
        if (rnd() > m.prob) continue
        const already = rnd() < 0.08
        const at =
          rnd() < 0.06 ? null : new Date(year, month - 1, d, 8 + Math.floor(rnd() * 15), Math.floor(rnd() * 60)).getTime()
        days[`${year}-${pad(month)}-${pad(d)}`] = {
          source: already ? 'already' : source,
          credits: already || rnd() < 0.1 ? null : (credits[Math.floor(rnd() * credits.length)] ?? 0),
          at,
        }
        if (at != null) last = at
      }
    }
    return {
      id: m.id,
      name: m.name,
      lastCheckin: last,
      days,
      daysInMonth: dim,
      checkedToday: !!days[todayKey],
      ...(m.unsupported ? { unsupportedCheckin: true } : {}),
      ...(m.region ? { region: m.region } : {}),
    }
  })

  const daySet = new Set<string>()
  let accountDays = 0
  for (const a of accounts) {
    for (const k of Object.keys(a.days)) {
      accountDays += 1
      daySet.add(k)
    }
  }
  const mr = seeded(hash(`ckm:${channel}:${year}`))
  const months = Array.from({ length: 12 }, (_, i) => {
    const m = i + 1
    const future = year > now.getFullYear() || (year === now.getFullYear() && m > now.getMonth() + 1)
    const isCur = m === month
    const daysN = isCur
      ? daySet.size
      : future
        ? 0
        : Math.round(new Date(year, m, 0).getDate() * (0.5 + mr() * 0.45))
    return {
      month: m,
      days: daysN,
      accountDays: isCur ? accountDays : Math.round(daysN * (0.6 + members.length * 0.7)),
      hasData: (isCur ? accountDays : daysN) > 0,
    }
  })

  return {
    channel,
    year,
    month,
    today: todayKey,
    accounts,
    months,
    coverage: { since: dayStr(280 + (hash(channel) % 120)), ledgerSince: dayStr(150) },
    upstream:
      channel === 'dumate'
        ? {
            ok: WEB.filter((a) => a.enabled).length - 1,
            failed: 1,
            errors: [{ id: 15, error: '登录态失效：HTTP 401 Unauthorized（refresh token 已过期，请重新扫码登录）' }],
          }
        : null,
    note:
      channel === 'dumate'
        ? '搭子上游当月的签到天数 + 本地操作流水合并而成；「已签」不重复计积分。'
        : '来自本地签到 / 积分领取账本，只能追到账本建立之后。',
  }
}

function reconcile(req: MockRequest) {
  const days = qint(req.query, 'days', 7)
  const scale = days > 0 ? Math.min(WIN, days) / 7 : 12
  const book = (channel: string, kind: string, note: string, models: string[], seed: number) => {
    const rnd = seeded(seed)
    const rows = models.map((model, i) => {
      // 最后一个模型在窗口内没被调用过：倍率字段全是 null（不是 0）
      const requests = i === models.length - 1 ? 0 : Math.max(1, Math.round((40 + rnd() * 1800) * scale))
      const min = i === 0 ? 0.1 : round(0.4 + rnd() * 0.8, 2)
      const median = round(min + 0.4 + rnd() * 1.5, 2)
      const inexact = Math.round(requests * rnd() * 0.3)
      return {
        model,
        requests,
        credits_total: round(requests * (1.2 + rnd() * 6), 2),
        cost_total: round(requests * (0.02 + rnd() * 0.9), 4),
        ...(channel === 'qoder'
          ? { rate_min: requests ? min : null, rate_median: requests ? median : null, rate_max: requests ? round(median + rnd() * (i === 0 ? 3 : 1.2), 2) : null, rate_samples: requests }
          : {}),
        discounted: Math.round(requests * 0.12),
        exact: requests - inexact,
        inexact,
      }
    })
    return { channel, kind, note, rows }
  }
  return {
    ok: true,
    days,
    channels: [
      book(
        'qoder',
        'credits',
        '实测倍率 = 实扣 credits / 千 token。同一模型倍率散得很开（如 min 0.1 / max 3.7）就该跑一次计费自检。',
        [...SPECS.qoder.models.map(([m]) => m), 'qoder/claude-sonnet-4-5-20250929-thinking-adaptive-high-reasoning-effort-with-a-very-long-name', 'gemini-3-flash-preview（窗口内未调用）'],
        1107,
      ),
      book(
        'traework',
        'credits',
        'TRAE 按请求扣 credits，没有按模型的公开倍率，所以这里只给实扣合计与口径（精确/折算）。',
        [...SPECS.traework.models.map(([m]) => m), 'glm-4.6-air:free（未计费，窗口内未调用）'],
        2203,
      ),
    ],
    excluded: [
      { channel: 'dumate', reason: '搭子按积分包扣减，没有逐请求的 credits 账本' },
      { channel: 'qwenwork', reason: '千问办公不按请求计费，无对账账本' },
      { channel: 'workbuddy', reason: 'WorkBuddy 账本尚未接入对账' },
    ],
    errors: {},
  }
}

// ---------------------------------------------------------------------------


// 监控卡的可变状态（PUT 写它、GET 读它），出厂值照后端 loadConfig 的默认
const monitor = {
  enabled: false,
  running: false,
  interval_days: 7,
  hour: 4,
  minute: 30,
  last_run_at: 0,
  last_run_day: '',
  next_run_at: null as number | null,
  next_due_at: 0,
  schedule_active: false,
  last_result: null as Record<string, unknown> | null,
  models: ['qwen38-flash'],
  max_models_per_round: 4,
  daily_per_account_cap: 2,
  caps: [{ id: 7, name: '主号', used: 1, remaining: 1, day: '2026-12-24' }],
}

function clamp(v: unknown, lo: number, hi: number) {
  const n = Math.round(Number(v))
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo
}

function rateMonitorMock() {
  const steps = [
    { key: 'probe', label: '自动重测（会消耗积分）', on: monitor.enabled },
    { key: 'evaluate', label: '告警自动评估', on: false, env: 'DUMATE_ALERTS_SCHEDULE_MINUTES' },
    { key: 'notify', label: '告警推送（webhook）', on: false },
  ]
  return {
    ok: true,
    enabled: monitor.enabled,
    running: monitor.running,
    interval_days: monitor.interval_days,
    hour: monitor.hour,
    minute: monitor.minute,
    last_run_at: monitor.last_run_at || null,
    last_run_day: monitor.last_run_day,
    next_run_at: monitor.next_run_at,
    next_due_at: monitor.schedule_active ? monitor.next_due_at : null,
    catchup_reason: '',
    schedule_active: monitor.schedule_active,
    last_result: monitor.last_result,
    models: [...monitor.models],
    max_models_per_round: monitor.max_models_per_round,
    daily_per_account_cap: monitor.daily_per_account_cap,
    per_model_delay_ms: 2000,
    config_file: 'dumate-rate-monitor.json',
    caps_file: 'dumate-rate-caps.json',
    caps: monitor.caps.map((c) => ({ ...c })),
    due: monitor.models.map((m, i) => ({
      model: m,
      due: i === 0,
      reason: i === 0 ? 'interval_elapsed' : 'fresh',
      ageDays: i === 0 ? 8 : 1,
    })),
    drift_alert: { enabled: true, threshold_pct: 15, lookback_days: 0, source: 'alerts-config' },
    alert_pipeline: {
      complete: false,
      missing: steps.filter((x) => !x.on).map((x) => x.key),
      steps,
      note: '②③ 开 + 缓存里有可比历史 = 会告警；① 只是让重测也自动化（要花钱）。',
    },
    note: '示例数据（开发者模式）。真实探针是计费请求，enabled 出厂 false 且无环境变量后门。',
    rationale: [
      `频率：每 ${monitor.interval_days} 天一轮`,
      `单轮上界：最多 ${monitor.max_models_per_round} 个模型；每账号每日最多 ${monitor.daily_per_account_cap} 次探针`,
      '注意：模型数超过「账号数 × 日上限」时一轮测不完（多出的记 capped，等下一轮）',
      '只重测「新鲜度超期」的模型——已新鲜的再测一遍是纯烧积分',
      '开启后首次不补跑：等下一个时点或手动触发',
    ],
  }
}

/** 账本 mock 数据（纯函数，形状与后端 ledger() 一致） */
function rateLedgerMock() {
  const mk = (at: number, value: number, tokens?: string) => ({ at, value, ...(tokens ? { tokens } : {}) })
  const ttlMs = 7 * DAY
  const rows = [
    {
      backend: 'qwen38-flash',
      aliases: ['qwen38-flash'],
      'pts/1k_out': {
        unit: 'pts/1k_out', unitText: '积分/千out', value: 0.106,
        measuredAt: NOW - 2 * DAY, ageDays: 2, fresh: true,
        sampleCount: 2, chartPoints: 2,
        firstValue: 0.0909, firstAt: NOW - 16 * DAY, vsFirstPct: 16.61,
        min: 0.0909, max: 0.106,
        chain: [{ at: NOW - 2 * DAY, value: 0.106, prev: 0.0909, prevAt: NOW - 16 * DAY, pct: 16.61 }],
        series: [mk(NOW - 16 * DAY, 0.0909, '67+20 / 82+790'), mk(NOW - 2 * DAY, 0.106, '67+28 / 82+783')],
      },
      primaryUnit: 'pts/1k_out', primaryValue: 0.106, primaryPct: 16.61,
      lastMeasuredAt: NOW - 2 * DAY,
    },
    {
      backend: 'kimi-k3',
      aliases: ['dm-auto-model/text.L1', 'dm-auto-model/mm.L1'],
      'pts/1k_out': {
        unit: 'pts/1k_out', unitText: '积分/千out', value: 18.4,
        measuredAt: NOW - 4 * DAY, ageDays: 4, fresh: true,
        sampleCount: 1, chartPoints: 1,
        firstValue: 18.4, firstAt: NOW - 4 * DAY, vsFirstPct: null,
        min: 18.4, max: 18.4,
        chain: [], series: [mk(NOW - 4 * DAY, 18.4, '92+24 / 107+800')],
      },
      primaryUnit: 'pts/1k_out', primaryValue: 18.4, primaryPct: null,
      lastMeasuredAt: NOW - 4 * DAY,
    },
    {
      backend: 'deepseek-v4.1-flash-low-latency',
      aliases: ['dm-auto-model/text.L0', 'model-text'],
      'pts/1k_out': {
        unit: 'pts/1k_out', unitText: '积分/千out', value: 2.0026,
        measuredAt: NOW - 18 * DAY, ageDays: 18, fresh: false,
        sampleCount: 4, chartPoints: 2,
        firstValue: 2.0026, firstAt: NOW - 40 * DAY, vsFirstPct: 0,
        min: 2.0026, max: 2.0026,
        chain: [
          { at: NOW - 33 * DAY, value: 2.0026, prev: 2.0026, prevAt: NOW - 40 * DAY, pct: 0 },
          { at: NOW - 25 * DAY, value: 2.0026, prev: 2.0026, prevAt: NOW - 33 * DAY, pct: 0 },
          { at: NOW - 18 * DAY, value: 2.0026, prev: 2.0026, prevAt: NOW - 25 * DAY, pct: 0 },
        ],
        // 四次同值 → 裁剪后只留首末两点，但 sampleCount 仍是 4：
        // 「价格一直没动」这条证据不能被裁剪抹掉
        series: [mk(NOW - 40 * DAY, 2.0026), mk(NOW - 18 * DAY, 2.0026)],
      },
      primaryUnit: 'pts/1k_out', primaryValue: 2.0026, primaryPct: 0,
      lastMeasuredAt: NOW - 18 * DAY,
    },
    {
      backend: 'qwen3.8-max',
      aliases: ['qwen3.8-max', 'dm-auto-model/text.L2'],
      'pts/1k_tok': {
        unit: 'pts/1k_tok', unitText: '积分/千tok', value: 0.42,
        measuredAt: NOW - 5 * DAY, ageDays: 5, fresh: true,
        sampleCount: 3, chartPoints: 3,
        firstValue: 0.36, firstAt: NOW - 20 * DAY, vsFirstPct: 16.67,
        min: 0.36, max: 0.42,
        chain: [
          { at: NOW - 12 * DAY, value: 0.39, prev: 0.36, prevAt: NOW - 20 * DAY, pct: 8.33 },
          { at: NOW - 5 * DAY, value: 0.42, prev: 0.39, prevAt: NOW - 12 * DAY, pct: 7.69 },
        ],
        series: [mk(NOW - 20 * DAY, 0.36), mk(NOW - 12 * DAY, 0.39), mk(NOW - 5 * DAY, 0.42)],
      },
      primaryUnit: 'pts/1k_tok', primaryValue: 0.42, primaryPct: 16.67,
      lastMeasuredAt: NOW - 5 * DAY,
    },
  ]
  return {
    rows,
    ttlMs,
    generated_at: NOW,
    note: '示例数据（开发者模式）。真实数字来自本地实测缓存 data/dumate-rate-cache.json，'
      + '该接口零上游调用、零积分消耗。两种口径单位不同不可互比。',
  }
}

export default [
  { method: 'GET', path: '/system/status', handler: systemStatus },

  {
    method: 'GET',
    path: '/stats/daily',
    // 仪表盘读 data.rows：补齐没有请求的日期，折线才不会把空档连成直线
    handler: (req) => {
      const days = Math.min(WIN, Math.max(1, qint(req.query, 'days', 14)))
      const rows: DailyRow[] = dailyOf('', '')
        .slice(WIN - days)
        .map((r) => ({ day: r.day, requests: r.requests, total_tokens: r.input + r.output, failed: r.failed }))
      return { days, rows }
    },
  },

  {
    method: 'GET',
    path: '/stats/summary',
    // 窗口与后端一致：默认 30 天，1–90 可调；累计 = 同一窗口的合计
    handler: (req): StatsSummary => {
      const days = Math.min(WIN, Math.max(1, qint(req.query, 'days', 30)))
      const a = aggOf(dailyOf('', '').slice(-days))
      const t = aggOf([dailyOf('', '')[WIN - 1]])
      return {
        today: {
          requests: t.requests,
          ok: t.requests - t.failed,
          failed: t.failed,
          input_tokens: t.input,
          output_tokens: t.output,
          total_tokens: t.tokens,
          avg_ms: Math.round(t.msSum / Math.max(1, t.requests)),
        },
        days,
        total: {
          requests: a.requests,
          ok: a.requests - a.failed,
          failed: a.failed,
          total_tokens: a.tokens,
          avg_ms: Math.round(a.msSum / Math.max(1, a.requests)),
        },
      }
    },
  },

  { method: 'GET', path: '/usage/overview', handler: usageOverview },

  {
    method: 'GET',
    path: '/usage/agg',
    // 形状见 UsageView 的 AggSnapshot：full_price（长提示词全价请求）+ totals（缓存命中 / 首字分位）
    handler: (req) => {
      const hours = Math.min(WIN * 24, Math.max(1, qint(req.query, 'hours', 336)))
      const raw = req.query.get('channel') || ''
      const ch = ALL.includes(raw) ? raw : ''
      const a = win(ch, '', Math.max(1, Math.ceil(hours / 24)))
      const rnd = seeded(hash(`agg:${ch}:${hours}`))
      // 各通道缓存命中率差别很大：搭子最低；缓存写入只有 Anthropic 系通道会报
      const hit = ch === 'dumate' ? 0.12 : ch === 'qwenwork' ? 0.61 : ch === 'traework' ? 0.43 : ch === 'qoder' ? 0.37 : 0.31
      const reportsCache = ch === '' || ch === 'traework' || ch === 'qoder'
      const denominator = Math.round(a.input * 0.9)
      const numerator = Math.round(a.input * hit)
      const n = a.ftN
      const point = (lo: number, hi: number | null) => ({ ms: hi == null ? lo : Math.round((lo + hi) / 2), lo, hi })
      return {
        full_price: {
          threshold: 32000,
          requests: Math.round(a.requests * 0.184),
          prompt_tokens: a.input,
          prompt_share: Number((0.07 + rnd() * 0.2).toFixed(4)),
        },
        totals: {
          requests: a.requests,
          input_noncached_tokens: denominator - numerator,
          cached_tokens: numerator,
          ...(reportsCache
            ? { cache_creation_tokens: Math.round(a.input * 0.04), cache_creation_reported: Math.round(a.requests * 0.62) }
            : {}),
          ttfb_avg_ms: n ? Math.round(a.ftSum / n) : null,
          ttfb_samples: n,
          ttfb_min_ms: n ? 180 : null,
          ttfb_max_ms: n ? 48210 : null,
          ttfb_slow: Math.round(n * 0.08),
          ttfb_p50: n ? point(1000, 2000) : null,
          ttfb_p90: n ? point(4000, 8000) : null,
          ttfb_p95: n ? point(8000, null) : null,
          cache_hit: {
            numerator,
            denominator,
            fresh_tokens: denominator - numerator,
            cache_write_tokens: reportsCache ? Math.round(a.input * 0.04) : 0,
            reported: Math.round(a.requests * (ch === 'dumate' ? 0.84 : 0.96)),
            rate: denominator ? Number((numerator / denominator).toFixed(4)) : null,
          },
        },
      }
    },
  },

  {
    method: 'GET',
    path: '/monthly-billing',
    handler: (req) => {
      const months = monthList()
      const want = req.query.get('month') || ''
      const month = months.includes(want) ? want : months[0]
      const raw = req.query.get('channel') || ''
      const channel = ALL.includes(raw) ? raw : ''
      const rows = billingRows(month, channel)
      const sum = (k: 'requests' | 'input_tokens' | 'output_tokens' | 'total_tokens' | 'failed') =>
        rows.reduce((s, r) => s + r[k], 0)
      return {
        rows,
        months,
        month,
        channel,
        totals: {
          requests: sum('requests'),
          input_tokens: sum('input_tokens'),
          output_tokens: sum('output_tokens'),
          total_tokens: sum('total_tokens'),
          failed: sum('failed'),
        },
        note: '只统计经本网关转发的请求，按自然月 × 通道 × Key 聚合；与上游积分账单口径不同，差额看「账单对账」卡片。',
      }
    },
  },

  {
    method: 'GET',
    path: '/points/points',
    handler: (req) => pointsData(req.query.get('refresh') === '1'),
  },

  { method: 'GET', path: '/points/accounts', handler: poolAccounts },

  {
    method: 'GET',
    path: '/web-accounts/dashboard',
    // 形状照搬 src/admin/routes/accounts.js 的 /dashboard（顶部卡片 + 临期积分明细 + 网关池状态）
    handler: () => {
      const accounts = WEB.map((a, i) => {
        const expireAt = a.subscribed ? NOW + (a.id === 3 ? 18 : a.id === 7 ? 5 : 2) * DAY + 6 * HOUR : null
        return {
          id: a.id,
          name: a.name,
          nickname: a.nickname,
          enabled: a.enabled,
          points: a.left,
          points_total: a.total || null,
          subscribed: a.subscribed,
          days_left: expireAt ? Math.ceil((expireAt - Date.now()) / DAY) : null,
          days_alive: i === 5 ? null : 9 + i * 47,
          expire_at: expireAt,
          checkin_result: a.checkin,
          last_error: a.lastError,
        }
      })
      const enabled = accounts.filter((a) => a.enabled)
      const withPoints = enabled.filter((a) => a.points !== null)
      const sum = (k: 'points' | 'points_total') => round(withPoints.reduce((s, a) => s + (a[k] || 0), 0), 2)
      const expiringRows = [
        {
          account: 'zhouyang_1024', accountId: 3, date: dayStr(1), points: 4580, count: 1,
          sources: ['双十一活动礼包（限时）'], daysLeft: 1, latest: NOW + 36 * HOUR,
        },
        {
          account: '小鹿🦌（测试）', accountId: 55, date: dayStr(2), points: 190.5, count: 2,
          sources: ['邀请好友奖励', '周末签到积分'], daysLeft: 2, latest: NOW + 2 * DAY + 4 * HOUR,
        },
        {
          account: LONG_NAME, accountId: 12, date: dayStr(6), points: 3000, count: 3,
          sources: ['新人体验包', '每日签到赠送', '这是一个特别特别长的积分包来源名称，用来验证明细表来源列在极端长度下换行是否正常 🎁'],
          daysLeft: 6, latest: NOW + 6 * DAY + 20 * HOUR,
        },
      ]
      return {
        summary: {
          total: accounts.length,
          enabled: enabled.length,
          disabled: accounts.length - enabled.length,
          valid: enabled.filter((a) => a.days_left === null || (a.days_left ?? 0) > 0).length,
          expiring_soon: enabled.filter((a) => a.days_left !== null && a.days_left <= 7).length,
          low_points: withPoints.filter((a) => (a.points ?? 0) < 200).length,
          points_left: sum('points'),
          points_total: sum('points_total'),
          expiring_points: round(expiringRows.reduce((s, x) => s + x.points, 0), 4),
          expiring_days: 30,
        },
        fefo: { at: NOW - 3 * HOUR, fresh: true, windowDays: 7, accounts: 2 },
        expiring_points_rows: expiringRows,
        upstream: { gateway_online: true, gateway_port: 9080, accounts_total: 8, accounts_ready: 6, cooling: 1 },
        accounts,
      }
    },
  },

  {
    method: 'GET',
    path: '/expiring',
    handler: (): ExpiringView => ({
      channels: {
        dumate: {
          at: NOW - 3 * HOUR,
          fresh: true,
          windowDays: 7,
          accounts: [
            { id: '3', nearest: NOW + 36 * HOUR, daysLeft: 1.5 },
            { id: '55', nearest: NOW + 2.2 * DAY, daysLeft: 2.2 },
            { id: '7', nearest: NOW + 6.9 * DAY, daysLeft: 6.9 },
          ],
        },
        traework: { at: NOW - 2 * HOUR, fresh: true, windowDays: 7, accounts: [{ id: 'u_101377', nearest: NOW + 2.4 * DAY, daysLeft: 2.4 }] },
        workbuddy: { at: null, fresh: false, windowDays: 7, accounts: [] },
      },
      generatedAt: NOW - 3 * HOUR,
    }),
  },

  {
    method: 'GET',
    path: '/channel-balance',
    handler: (req): ChannelBalanceData => {
      const rows: ChannelBalanceRow[] = [
        {
          id: 'dumate', label: '百度搭子', ok: true, remaining: 185900.5, unit: '积分', unlimited: false,
          accounts: { total: 8, ok: 7, fail: 1 },
          failed: [{ name: 'test-lab', error: '登录态失效：HTTP 401 Unauthorized（refresh token 已过期）' }],
          note: '网页凭证池各账号剩余积分合计（不含已用完与查询失败的账号）',
          error: null,
          expiring: { accounts: 2, nearest: NOW + 36 * HOUR },
        },
        {
          id: 'qwenwork', label: '千问办公', ok: true, remaining: 1280.5, unit: '积分', unlimited: false,
          accounts: { total: 3, ok: 3, fail: 0 },
          failed: [],
          note: '通用 / 高级 / 文件三个积分池的剩余合计',
          error: null,
          expiring: { accounts: 1, nearest: NOW + 5 * DAY },
        },
        {
          id: 'traework', label: 'TRAE Work', ok: true, remaining: 9840, unit: 'credits', unlimited: false,
          accounts: { total: 7, ok: 5, fail: 2 },
          failed: [
            { name: 'linqiao_dev', error: '账号已停用' },
            { name: '备份号（余额告急，仅应急）', error: 'HTTP 429 Too Many Requests（上游限流，稍后重试）' },
          ],
          note: '国内 + 国际账号 credits 合计；不区分区域时为全量',
          error: null,
          expiring: { accounts: 1, nearest: NOW + 2.4 * DAY },
        },
        {
          id: 'qoder', label: 'Qoder', ok: true, remaining: 23150, unit: 'credits', unlimited: true,
          accounts: { total: 5, ok: 4, fail: 1 },
          failed: [{ name: 'Nolan🎯 · 运维备用', error: '账号已停用（手动禁用）' }],
          note: '个人 credits 合计；另有不限量的团队共享额度（cap=-1）',
          error: null,
          expiring: { accounts: 1, nearest: NOW + 20 * HOUR },
        },
        {
          id: 'workbuddy', label: 'WorkBuddy', ok: false, remaining: null, unit: 'credits', unlimited: false,
          accounts: { total: 5, ok: 0, fail: 5 },
          failed: [
            { name: '主号（Zhou）', error: 'HTTP 500 Internal Server Error（积分服务暂不可用）' },
            { name: '豆包味的猫🐱', error: 'HTTP 500 Internal Server Error（积分服务暂不可用）' },
          ],
          note: '各账号 credits 合计；取不到时显示为「—」而不是 0',
          error: '全部账号查询失败（上游积分服务 5xx），30s 后重试',
          expiring: null,
        },
      ]
      return {
        ok: true,
        at: Date.now() - (req.query.get('force') ? 0 : 90 * 1000),
        cached: req.query.get('force') !== '1',
        channels: rows,
        ttlMs: 300000,
      }
    },
  },

  {
    method: 'GET',
    path: '/points/balance-timeline',
    handler: (req): { ok: boolean; rows: BalanceEvent[]; hasMore: boolean } => {
      const want = req.query.get('account') || ''
      const from = Number(req.query.get('from')) || 0
      const to = Number(req.query.get('to')) || Infinity
      const limit = qint(req.query, 'limit', 0)
      const all = allEvents().filter((r) => (!want || r.account === want) && r.ts >= from && r.ts <= to)
      return { ok: true, rows: limit > 0 ? all.slice(0, limit) : all, hasMore: limit > 0 && all.length > limit }
    },
  },

  // 倍率自动重测监控（P1-2）。三个端点里只有 GET 不花钱——mock 必须保持
  // 这个差别：`run` 若随便返回成功，开发者模式下就看不出「点保存会不会跑一轮」
  // 与「run 是显式计费入口」这两条语义。
  {
    method: 'GET',
    path: '/dumate-rate-monitor',
    handler: () => rateMonitorMock(),
  },
  {
    method: 'PUT',
    path: '/dumate-rate-monitor/config',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as Record<string, unknown>
      if (b.enabled !== undefined) monitor.enabled = b.enabled === true
      if (b.intervalDays != null) monitor.interval_days = clamp(b.intervalDays, 1, 90)
      if (b.hour != null) monitor.hour = clamp(b.hour, 0, 23)
      if (b.minute != null) monitor.minute = clamp(b.minute, 0, 59)
      if (b.dailyPerAccountCap != null) monitor.daily_per_account_cap = clamp(b.dailyPerAccountCap, 1, 20)
      if (b.maxModelsPerRound != null) monitor.max_models_per_round = clamp(b.maxModelsPerRound, 1, 20)
      if (Array.isArray(b.models)) monitor.models = (b.models as unknown[]).map(String)
      // 与后端一致：保存不立刻跑一轮，也不改 last_run_at
      monitor.next_due_at = NOW + monitor.interval_days * DAY
      return rateMonitorMock()
    },
  },
  {
    method: 'POST',
    path: '/dumate-rate-monitor/run',
    handler: () => {
      if (monitor.running) return { ok: false, skipped: 'already_running' }
      monitor.last_run_at = NOW
      monitor.last_result = {
        trigger: 'manual', at: NOW, attempted: 1, measured: 1, skipped: 0, capped: 0, errors: 0,
        note: '示例数据（开发者模式）。真实一轮会发计费请求。',
        results: [{
          model: 'qwen38-flash', mapped: 'qwen3.8-flash', ok: true, state: 'ok',
          billed: 0.106, cost: 0.2, tokens: 120, unit: 'pts/1k_tok', unitText: '积分/千tok',
          account: '主号', error: '', elapsedMs: 1840,
          drift: { prev: 0.0909, prevAt: NOW - 16 * DAY, deltaPct: 16.61 },
        }],
      }
      monitor.caps = monitor.caps.map((c) => ({ ...c, used: c.used + 1, remaining: Math.max(0, c.remaining - 1) }))
      return { ok: true, attempted: 1, measured: 1, skipped: 0, capped: 0, errors: 0, results: monitor.last_result.results }
    },
  },

  // 倍率账本（P1 成本可视化 / issue #32）。形状严格照后端
  // `src/dumate-rate-ledger.js` 的 ledger()：单位分列、sampleCount 与
  // chartPoints 分开、单点样本 vsFirstPct=null。四条数据各覆盖一个渲染分支：
  // 涨（16.61%，与 issue 里给用户报的真机数字一致）、只有一次实测、
  // 已过期、只有 pts/1k_tok（无 pts/1k_out 时的兜底）。
  {
    method: 'GET',
    path: '/points/rate-ledger',
    handler: () => rateLedgerMock(),
  },

  {
    method: 'POST',
    path: '/points/balance-observe',
    handler: () => {
      // 单飞：连点会撞上一轮——每第 3 次调用模拟撞上
      observeCalls += 1
      if (observeCalls % 3 === 0) return { ok: false, error: '上一轮观测仍在进行（单飞），请稍后再试' }
      const now = Date.now()
      const done = BAL_ACCOUNTS.filter(([, account]) => account !== '小鹿🦌（测试）')
      const fresh: BalanceEvent[] = done.map(([channel, account], i) => {
        const latest = allEvents().find((r) => r.account === account)?.balance ?? 0
        return { ts: now - i * 1000, account, channel, balance: latest, delta: 0, before: latest, after: latest, source: 'observe' }
      })
      observedExtra = [...observedExtra, ...fresh]
      return {
        ok: true,
        observed: done.length,
        total: BAL_ACCOUNTS.length,
        failed: [{ channel: 'dumate', name: '小鹿🦌（测试）', error: 'HTTP 500 Internal Server Error（积分服务暂不可用）' }],
      }
    },
  },

  { method: 'GET', path: '/checkin/detail', handler: checkinDetail },

  { method: 'GET', path: '/keepalive/health', handler: keepaliveHealth },

  { method: 'GET', path: '/keepalive/config', handler: () => ({ ok: true, config: { ...keepConfig } }) },

  {
    method: 'PUT',
    path: '/keepalive/config',
    handler: (req) => {
      const patch = pick(req.body, Object.keys(keepConfig))
      const hour = patch.hour ?? keepConfig.hour
      const minute = patch.minute ?? keepConfig.minute
      if (!Number.isInteger(hour) || Number(hour) < 0 || Number(hour) > 23 || !Number.isInteger(minute) || Number(minute) > 59) {
        throw new MockHttpError(400, { ok: false, error: '保活时间必须是 0–23 点、0–59 分的整数' })
      }
      Object.assign(keepConfig, patch)
      return { ok: true, config: { ...keepConfig } }
    },
  },

  {
    method: 'POST',
    path: '/keepalive/run',
    handler: () => {
      if (Date.now() - runStartedAt < 15000) return { ok: false, started: false, error: '已有一轮保活在跑，等它结束再点' }
      runStartedAt = Date.now()
      lastRunOk = true
      return { ok: true, started: true }
    },
  },

  { method: 'GET', path: '/keepalive/notify', handler: () => ({ ok: true, types: NOTIFY_TYPES, config: { ...notifyConfig } }) },

  {
    method: 'PUT',
    path: '/keepalive/notify',
    handler: (req) => {
      const type = req.body?.type
      if (type && !NOTIFY_TYPES.includes(type)) {
        throw new MockHttpError(400, { ok: false, error: `不支持的推送类型：${type}（可用：${NOTIFY_TYPES.join(' / ')}）` })
      }
      Object.assign(notifyConfig, pick(req.body, ['enabled', 'type', 'url', 'chat_id']))
      return { ok: true, config: { ...notifyConfig } }
    },
  },

  {
    method: 'POST',
    path: '/keepalive/notify/test',
    handler: () => {
      // token / 签名错误只有真发时暴露：空地址与缺 chat_id 模拟这两种
      if (!notifyConfig.url) return { ok: false, error: 'Webhook 地址为空，先保存配置再测试' }
      if (notifyConfig.type === 'telegram' && !notifyConfig.chat_id) return { ok: false, error: 'Telegram 需要填 chat_id' }
      return { ok: true, message: `测试消息已发往 ${notifyConfig.type}（1 条 crit、2 条 warn）` }
    },
  },

  { method: 'GET', path: '/billing/reconcile', handler: reconcile },
] satisfies MockRoute[]
