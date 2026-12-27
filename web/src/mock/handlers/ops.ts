// web/src/mock/handlers/ops.ts - 运维观测（告警 / 运行日志 / 指标）的假数据
//
// 告警配置的键名来自 api/alerts.ts 的 ALERT_RULES / ALERT_TUNING（界面按它渲染）。
// 这里不逐字抄一份默认值表，而是以规则表里出现的字段为准补齐——字段一旦在
// 上游加了新规则，这里跟着自动含进去，不会漏一个键让 OpsAlertsView 保存时
// 把该键清掉。
import type { MockRoute, MockRequest } from '../types'
import { MockHttpError } from '../types'
import { ALERT_RULES, ALERT_TUNING } from '@/api/alerts'
import type { ServerLogChannel, ServerLogRow } from '@/api/traeruntime'

const NOW = Date.now()
const MIN = 60_000
const DAY = 24 * 60 * MIN

/** 告警配置默认值（与 src/admin/alerts.js 的 defaults 同口径） */
const ALERT_DEFAULTS: Record<string, number> = {
  minUsable: 1,
  taskFailStreak: 2,
  tokenWarnHours: 24,
  errorRate: 0.5,
  errorMinRequests: 5,
  keyBurst: 500,
  offHoursStart: 1,
  offHoursEnd: 6,
  budget: 1_000_000,
  qoderRejectedMin: 3,
  upstreamWindowMs: 300_000,
  upstreamTtfbMs: 8_000,
  upstreamTtfbRatio: 0.3,
  upstream5xxRatio: 0.1,
  upstreamMinRequests: 3,
  windowMs: 3_600_000,
  silenceMs: 3_600_000,
  hysteresis: 2,
}

// 界面渲染依赖的字段全覆盖：规则阈值里出现、但默认表没给的键按 1 补齐，
// 避免「键缺失 → 保存时被清空」。
const ruleFields = [...ALERT_RULES.flatMap((r) => r.fields), ...ALERT_TUNING.map((t) => ({ key: t.key }))]
for (const f of ruleFields) {
  if (!(f.key in ALERT_DEFAULTS)) ALERT_DEFAULTS[f.key] = f.key === 'errorRate' ? 0.5 : 1
}

let alertCfg: Record<string, number> = { ...ALERT_DEFAULTS }

const active = [
  {
    id: 'mock-alert-1',
    rule: 'pool_empty',
    object: 'qoder · cn',
    level: 'warn',
    message: 'Qoder 国内区可用账号低于阈值（当前 1 个，阈值 1）',
    at: NOW - 12 * MIN,
    notified_at: NOW - 12 * MIN,
  },
  {
    id: 'mock-alert-2',
    rule: 'token_expiring',
    object: 'traework · u_100241',
    level: 'crit',
    message: 'refresh token 剩余寿命不足（当前 36 小时以内）',
    at: NOW - 3 * MIN,
    notified_at: null,
  },
  {
    id: 'mock-hint-1',
    rule: 'off_hours',
    object: 'dumate',
    level: 'info',
    message: '非工作时段（01:00–06:00）有请求（2 条）',
    at: NOW - 2 * MIN,
    notified_at: null,
  },
]

// ---- 告警事件流水（GET /alerts 的 history，P29 / #32「事后能翻账」）----
// 假数据刻意放真实账本不会给的形态：一次倍率涨价的完整生命周期（触发→静默→恢复），
// 含 CJK 对象名与长文案，验证面板在真实形状下的渲染。
const alertHistory = [
  {
    ts: NOW - 26 * DAY,
    action: 'fired',
    id: 'rate_drift:qwen3.8-flash:pts/1k_out',
    rule: 'rate_drift',
    object: 'qwen3.8-flash:pts/1k_out',
    level: 'warn',
    message: 'qwen3.8-flash 实测倍率 0.106 积分/千out，较上次 0.0909 涨 16.61%（测于 13 天前）——疑似上游调价，建议去模型页核对；本模块无法阻止上游改价',
    trigger: 'auto',
  },
  {
    ts: NOW - 12 * DAY,
    action: 'silence',
    id: 'rate_drift:qwen3.8-flash:pts/1k_out',
    rule: 'rate_drift',
    object: 'qwen3.8-flash:pts/1k_out',
    level: 'warn',
    message: 'qwen3.8-flash 实测倍率 0.106 积分/千out，较上次 0.0909 涨 16.61%（测于 13 天前）——疑似上游调价，建议去模型页核对；本模块无法阻止上游改价',
    trigger: 'auto',
  },
  {
    ts: NOW - 20 * MIN,
    action: 'resolved',
    id: 'rate_drift:qwen3.8-flash:pts/1k_out',
    rule: 'rate_drift',
    object: 'qwen3.8-flash:pts/1k_out',
    trigger: 'manual',
  },
  {
    ts: NOW - 12 * MIN,
    action: 'fired',
    id: 'mock-alert-1',
    rule: 'pool_empty',
    object: 'qoder · cn',
    level: 'warn',
    message: 'Qoder 国内区可用账号低于阈值（当前 1 个，阈值 1）',
    trigger: 'auto',
  },
]

// ---- 运行日志（GET /logs）：与假 EventSource 同源的一批行 ----
const LOG_TEMPLATES: Array<{ ch: ServerLogChannel; level: ServerLogRow['level']; text: string }> = [
  { ch: 'chat', level: 'log', text: 'POST /v1/messages 200 1843ms model=claude-sonnet-4-5-20250929 account=搭子-主号' },
  { ch: 'chat', level: 'log', text: 'POST /v1/chat/completions 200 912ms model=glm-5 stream=true' },
  { ch: 'chat', level: 'warn', text: '上游 429：请求过于频繁，已切到备用账号 搭子-小号②（3/5）' },
  { ch: 'chat', level: 'error', text: '上游 502：网关 30.0s 内没有返回首帧，已 failover 到第二个账号' },
  { ch: 'task', level: 'log', text: '自动签到：账号「周小舟」签到成功，积分 +50，当前余额 12,345' },
  { ch: 'task', level: 'warn', text: '余额刷新跳过：账号处于冷却期（剩余 4 分 12 秒），下一次重试在 03:15' },
  { ch: 'task', level: 'log', text: '任务调度：balance-refresh 完成，成功 18 / 失败 2，耗时 8.4s' },
  { ch: 'sys', level: 'log', text: '服务器已启动：网关 9080，管理端 9081，通道 dumate（国内版）' },
  { ch: 'sys', level: 'log', text: '检测到 livecfg.json 被外部修改，已热加载 3 个字段' },
  { ch: 'sys', level: 'warn', text: '写入 requests.jsonl 失败：资源被占用，已进入重试队列（第 2 次）' },
]

const LOG_CAPACITY = 500
const logRows: ServerLogRow[] = (() => {
  const out: ServerLogRow[] = []
  for (let i = 0; i < 80; i++) {
    const t = LOG_TEMPLATES[i % LOG_TEMPLATES.length]
    out.push({
      ts: NOW - (80 - i) * 45_000,
      level: t.level,
      text: `[${new Date(NOW - (80 - i) * 45_000).toISOString()}] ${t.text}`,
      seq: 1000 + i,
      ch: t.ch,
    })
  }
  return out
})()

function listLogs(req: MockRequest) {
  const level = req.query.get('level') || ''
  const ch = req.query.get('channel') || ''
  const keyword = (req.query.get('keyword') || '').trim()
  let rows = logRows
  if (level) rows = rows.filter((r) => r.level === level)
  if (ch) rows = rows.filter((r) => r.ch === ch)
  if (keyword) rows = rows.filter((r) => r.text.includes(keyword))
  const limit = Math.max(1, Math.min(500, Number(req.query.get('limit')) || 500))
  rows = rows.slice(0, limit)
  const byChannel: Record<string, number> = {}
  for (const r of rows) byChannel[r.ch] = (byChannel[r.ch] || 0) + 1
  return { rows, total: rows.length, byChannel, capacity: LOG_CAPACITY }
}

const PROM_TEXT = [
  'dumate2api_requests_total{channel="dumate",model="glm-5",status="200"} 1284',
  'dumate2api_requests_total{channel="qoder",model="qoder/gfmodel",status="200"} 341',
  'dumate2api_requests_total{channel="traework",model="traework/glm-5.2",status="500"} 7',
  'dumate2api_tokens_total{channel="dumate",type="input"} 10483922',
  'dumate2api_tokens_total{channel="dumate",type="output"} 3107451',
  'dumate2api_request_duration_seconds{quantile="0.5"} 0.612',
  'dumate2api_request_duration_seconds{quantile="0.95"} 4.118',
  'dumate2api_first_token_seconds{quantile="0.9"} 1.904',
]

export default [
  {
    method: 'GET',
    path: '/alerts',
    handler: () => ({
      rules: ALERT_RULES.map((r) => r.rule),
      hint_rules: ['off_hours'],
      config: { ...alertCfg },
      active,
      actionable: active.filter((a) => a.level !== 'info'),
      hints: active.filter((a) => a.level === 'info'),
      history: alertHistory,
      notify_enabled: false,
      schedule_minutes: 0,
      schedule_active: false,
      note: '规则只读本地事实；余额/状态未知不猜 0。history 是告警事件流水（fired/silence/resolved），恢复后仍可回看。',
    }),
  },
  {
    method: 'PUT',
    path: '/alerts/config',
    handler: (req) => {
      const patch: Record<string, number> = {}
      for (const [k, v] of Object.entries((req.body || {}) as Record<string, unknown>)) {
        if (!(k in ALERT_DEFAULTS)) continue
        const n = Number(v)
        if (!Number.isFinite(n) || n < 0) throw new MockHttpError(400, { error: `${k} 必须是非负数字` })
        patch[k] = n
      }
      alertCfg = { ...alertCfg, ...patch }
      return { ok: true, config: { ...alertCfg } }
    },
  },
  {
    method: 'POST',
    path: '/alerts/evaluate',
    handler: () => ({
      notify: [],
      resolved: [],
      active: active.filter((a) => a.level !== 'info'),
      candidates: active.filter((a) => a.level !== 'info'),
      delivered: [],
    }),
  },
  {
    method: 'GET',
    path: '/logs',
    handler: (req) => listLogs(req),
  },
  {
    method: 'GET',
    path: '/metrics',
    // 走 axios 的 responseType text：handler 返回字符串，界面按原文预览
    handler: () => PROM_TEXT.join('\n'),
  },
] satisfies MockRoute[]
