// web/src/mock/handlers/runtime.ts - 运行策略 / 自动化 / 模型规则 / 账号搬移的假数据
//
// 覆盖 Qoder 运行策略（/qoder-runtime*）、TRAE 运行策略（/trae-runtime*）、
// 自动签到与余额巡检（/auto-checkin/*）、WorkBuddy 模型规则 / 额度窗口 /
// 计费自检 / 签到 / 导入 / 连坐配置，以及账号搬移导出/导入。
// 形状按 web/src/api/*.ts 与对应后端路由对齐；内存态写操作即时生效。
import type { MockRoute, MockRequest } from '../types'
import { MockHttpError } from '../types'

const NOW = Date.now()
const HOUR = 60 * 60_000
const DAY = 24 * HOUR

// ---------------------------------------------------------------------------
// Qoder 运行期配置
// ---------------------------------------------------------------------------

function qoderDefaults() {
  return {
    timeouts: { firstByteMs: 60000, contentMs: 90000, readIdleMs: 120000, maxBodyMb: 29 },
    queue: { pollEnabled: true, pollBudgetMs: 60000, patienceMs: 6000, stepMs: 1500, pollIntervalMs: 0, cooldownMs: 5000 },
    limits: { throttleMaxMs: 600000, fefoDays: 3 },
    repair: { retry: 1, holdCap: 600 },
    concurrency: { inflightMax: 0, minIntervalMs: 0, pickStrategy: '', creditFloor: 0 },
    identityGuard: { enabled: false },
  }
}

let qoderConfig = qoderDefaults()
let qoderAuto = {
  enabled: false,
  hour: 10,
  minute: 15,
  jitter_minutes: 10,
  include_intl: false,
  per_account_delay_ms: 2500,
  retry_backoff_ms: 1800000,
  last_run_at: NOW - DAY,
  next_run_at: NOW + 20 * HOUR,
  running: false,
  last_result: {
    trigger: 'scheduled',
    started_at: NOW - DAY,
    duration_ms: 8400,
    aborted: false,
    region: 'cn',
    accounts: 2,
    claimed: 1,
    already: 1,
    skipped: 0,
    unknown: 0,
    backoff: 0,
    failed: 0,
    gained: 30,
    results: [
      { id: 301, name: '阿凱', region: 'cn', ok: true, action: 'claim', already: false, pending: 30, gained: 30, claimed: 1, error: '' },
      { id: 302, name: 'nolan', region: 'cn', ok: true, action: 'already', already: true, pending: 0, gained: 0, claimed: 0, error: '' },
    ],
  },
  rationale: [
    'Qoder 零额度时聊天会挂起而不是报错——漏签 = 通道不可用，所以有排程',
    '每日 10:15 + 0~10 分钟随机后延（只后延不提前）',
  ],
}

function qoderRuntimeSnapshot() {
  return {
    file: '/mock/data/qoder-runtime.json',
    fields: ['timeouts', 'queue', 'limits', 'repair', 'concurrency', 'identityGuard'],
    subfields: {
      timeouts: ['firstByteMs', 'contentMs', 'readIdleMs', 'maxBodyMb'],
      queue: ['pollEnabled', 'pollBudgetMs', 'patienceMs', 'stepMs', 'pollIntervalMs', 'cooldownMs'],
      limits: ['throttleMaxMs', 'fefoDays'],
      repair: ['retry', 'holdCap'],
      concurrency: ['pickStrategy', 'inflightMax', 'minIntervalMs', 'creditFloor'],
      identityGuard: ['enabled'],
    },
    config: JSON.parse(JSON.stringify(qoderConfig)),
    envDefaults: qoderDefaults(),
    effective: {
      timeouts: { ...qoderConfig.timeouts },
      concurrency: {
        inflightMax: qoderConfig.concurrency.inflightMax || 4,
        minIntervalMs: qoderConfig.concurrency.minIntervalMs,
        pickStrategy: qoderConfig.concurrency.pickStrategy || '',
        creditFloor: qoderConfig.concurrency.creditFloor,
      },
    },
    restartFields: [],
    note: '全部字段热生效：保存后网关下一次请求判定就读到新值，不需要重启。',
  }
}

function mergeDeep<T extends Record<string, any>>(base: T, patch: Partial<T>): T {
  const out: any = Array.isArray(base) ? [...base] : { ...base }
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = mergeDeep(out[k], v as any)
    } else if (v !== undefined) {
      out[k] = v
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// TRAE 运行期配置
// ---------------------------------------------------------------------------

function traeDefaults() {
  return {
    degrade: { enabled: false, fallbackModel: '', fallbackRegion: '', warnBelow: null, onQuota: true, onUpgrade: true },
    maxMode: { enabled: false, models: [] as string[] },
    pickStrategy: 'round-robin',
    accountGuard: { enabled: false, reserveCredits: null, reserveBelow: null, dailyTokens: null, dailyCredits: null, modelTokens: null },
    gatewayPaused: false,
    crossRegionFailover: { enabled: false, to: '' },
    defaultReasoning: {} as Record<string, string>,
  }
}

let traeConfig = traeDefaults()

function traeRuntimeSnapshot() {
  return {
    file: '/mock/data/traework-runtime.json',
    fields: ['degrade', 'maxMode', 'pickStrategy', 'accountGuard', 'gatewayPaused', 'crossRegionFailover', 'defaultReasoning'],
    config: JSON.parse(JSON.stringify(traeConfig)),
    accounts: { total: 3, enabled: 2, needRelogin: 1, exhausted: 0, pausedModel: 1, disabled: 1, cooling: 0, creditsUnknown: 1 },
    note: '所有开关默认关闭；保存后网关按 mtime 热读，不需要重启。',
  }
}

// ---------------------------------------------------------------------------
// WorkBuddy 模型规则 / 额度窗口 / 连坐配置 / 自动签到
// ---------------------------------------------------------------------------

let wbRules = [
  { id: 'rule-cheap-deny', name: '贵模型禁用', mode: 'deny', models: ['glm-5.3', 'deepseek-v4'], note: '开发期只留免费档', updatedAt: new Date(NOW - 2 * DAY).toISOString() },
  { id: 'rule-free-allow', name: '免费档白名单', mode: 'allow', models: ['hy4flash-free', 'global:hy4std'], note: '', updatedAt: new Date(NOW - 5 * DAY).toISOString() },
] as Array<{ id: string; name: string; mode: 'deny' | 'allow'; models: string[]; note: string; updatedAt: string }>

let wbAssignments: Record<string, string[]> = { '501': ['rule-cheap-deny'], '502': [], '601': ['rule-free-allow'] }

const wbRestrictionConfig = { waveMin: 2, waveWindowSec: 900, holdSeconds: 1800, restrictedRotateMax: 0 }

const wbWindows = [
  { accountId: 501, region: 'cn', model: 'glm-5.3', resetAt: NOW + 2 * HOUR, attempts: 2, detail: '{"code":6004,"model_cap":1}', registeredAt: NOW - 3 * HOUR, due: false, in_ms: 2 * HOUR },
  { accountId: 501, region: 'cn', model: 'deepseek-v4', resetAt: NOW - 5 * 60_000, attempts: 1, detail: '{"code":6004,"model_cap":1,"reset":"short"}', registeredAt: NOW - 4 * HOUR, due: true, in_ms: 0 },
]

function wbRulesView(req: MockRequest) {
  const counts: Record<string, number> = {}
  for (const r of wbRules) counts[r.id] = Object.values(wbAssignments).filter((ids) => ids.includes(r.id)).length
  const out: Record<string, unknown> = { ok: true, rules: wbRules.map((r) => ({ ...r })), counts, assignments: JSON.parse(JSON.stringify(wbAssignments)) }
  const accId = Number(req.query.get('account_id') || 0)
  if (accId) {
    out.account = {
      id: accId,
      nickname: `账号 ${accId}`,
      region: accId === 601 ? 'global' : 'cn',
      ruleIds: wbAssignments[String(accId)] || [],
    }
  }
  return out
}

// 自动签到/每日奖励配置（P47）：rewards 默认 false（只手动领取）
const autoCheckinState = {
  enabled: false,
  hour: 9,
  minute: 17,
  rewards: false,
  last_run_at: null as number | null,
  last_result: null as any,
  next_run_at: null as number | null,
  running: false,
  last_run_day: '',
  catchup_reason: '',
  note: '自动签到每日执行一次（幂等）。每日奖励默认只手动领取。',
}

const balanceRefreshState = {
  enabled: false,
  minutes: 10,
  last_run_at: NOW - 2 * HOUR,
  last_result: {
    ok_count: 2,
    accounts: 3,
    fail_count: 1,
    unfrozen_count: 0,
    workbuddy: { ok_count: 2, accounts: 2, entries: 1, error: '' },
  },
  running: false,
  interval_active: false,
  note: '低频余额刷新未启用——FEFO 与护栏快照只在管理端打开相关页面时更新',
}

// ---------------------------------------------------------------------------
// 账号搬移（导出 / 导入）
// ---------------------------------------------------------------------------

const ACCOUNT_ENVELOPE = {
  kind: 'dumate2api-accounts',
  version: 1,
  exported_at: new Date(NOW).toISOString(),
  channels: {
    dumate: { accounts: [{ name: '周小舟', uid: 'mock-uid-0001', enabled: true, cookie: 'BDUSS=mock' }] },
    qoder: { accounts: [{ uid: 'q_3007', nickname: '阿凱', region: 'cn', accessToken: 'mock-access', refreshToken: 'mock-refresh' }] },
  },
}

export default [
  // ================= Qoder 运行策略 =================
  { method: 'GET', path: '/qoder-runtime', handler: () => qoderRuntimeSnapshot() },
  {
    method: 'PUT',
    path: '/qoder-runtime',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as Record<string, any>
      if (b.concurrency?.pickStrategy && !['', 'least-inflight'].includes(b.concurrency.pickStrategy)) {
        throw new MockHttpError(400, { ok: false, error: "concurrency.pickStrategy 只接受 'least-inflight' 或空串" })
      }
      qoderConfig = mergeDeep(qoderConfig, b)
      return { ok: true, config: JSON.parse(JSON.stringify(qoderConfig)), changed: b, effective: qoderRuntimeSnapshot().effective, restartFields: [] }
    },
  },
  {
    method: 'DELETE',
    path: '/qoder-runtime',
    handler: () => {
      qoderConfig = qoderDefaults()
      return { ok: true, removed: true, config: JSON.parse(JSON.stringify(qoderConfig)), effective: qoderRuntimeSnapshot().effective, note: '已删除面板配置，全部字段回落到 env 默认值。' }
    },
  },
  {
    method: 'GET',
    path: '/qoder-runtime/autocheckin',
    handler: () => ({ ok: true, ...JSON.parse(JSON.stringify(qoderAuto)) }),
  },
  {
    method: 'PUT',
    path: '/qoder-runtime/autocheckin',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as Record<string, any>
      if (b.hour !== undefined && (Number(b.hour) < 0 || Number(b.hour) > 23)) throw new MockHttpError(400, { ok: false, error: 'hour 需为 0-23 的整数' })
      if (b.minute !== undefined && (Number(b.minute) < 0 || Number(b.minute) > 59)) throw new MockHttpError(400, { ok: false, error: 'minute 需为 0-59 的整数' })
      qoderAuto = { ...qoderAuto, ...b }
      return { ok: true, ...JSON.parse(JSON.stringify(qoderAuto)) }
    },
  },
  { method: 'POST', path: '/qoder-runtime/autocheckin/run', handler: () => ({ ok: true, started: true }) },

  // ================= TRAE 运行策略 =================
  { method: 'GET', path: '/trae-runtime', handler: () => traeRuntimeSnapshot() },
  {
    method: 'PUT',
    path: '/trae-runtime',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as Record<string, any>
      if (b.pickStrategy && !['round-robin', 'credits-desc'].includes(b.pickStrategy)) {
        throw new MockHttpError(400, { ok: false, error: 'pickStrategy 只能是 round-robin / credits-desc' })
      }
      traeConfig = mergeDeep(traeConfig, b)
      return { ok: true, config: JSON.parse(JSON.stringify(traeConfig)) }
    },
  },
  {
    method: 'GET',
    path: '/trae-runtime/max-mode/models',
    handler: (req: MockRequest) => ({
      region: req.query.get('region') || 'cn',
      ok: true,
      error: '',
      total: 3,
      models: [{ id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 131072 }],
      note: '只有上游 descriptor 显式声明 max_mode 且带输入/输出上限的模型才列出。',
    }),
  },
  {
    method: 'POST',
    path: '/trae-runtime/max-mode/apply',
    handler: (req: MockRequest) => {
      const region = req.query.get('region') || 'cn'
      const applied = ['glm-5.2']
      traeConfig.maxMode.models = applied
      return { ok: true, region, applied, config: JSON.parse(JSON.stringify(traeConfig)), error: '' }
    },
  },
  {
    method: 'GET',
    path: '/trae-runtime/usage',
    handler: () => ({
      ok: true,
      error: '',
      day: '2026-12-22',
      config: traeConfig.accountGuard,
      rows: [
        { id: 101, name: '夜航星', region: 'cn', tokens: 82000, requests: 18, credits: 6.4 },
        { id: 102, name: '陈默', region: 'cn', tokens: null, requests: 0, credits: null },
      ],
      totals: { tokens: 82000, credits: 6.4 },
      note: '口径与护栏判定同一函数（guard.usageOf）。',
    }),
  },

  // ================= 自动签到 / 余额巡检（/auto-checkin） =================
  // 每日奖励开关（2026-12-29 P47）：默认关；改它只影响定时任务是否顺手领奖励
  { method: 'GET', path: '/auto-checkin', handler: () => ({ ...autoCheckinState }) },
  {
    method: 'POST',
    path: '/auto-checkin',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { enabled?: boolean; rewards?: boolean; hour?: number; minute?: number }
      if (b.enabled !== undefined) autoCheckinState.enabled = !!b.enabled
      if (b.rewards !== undefined) autoCheckinState.rewards = !!b.rewards
      if (b.hour !== undefined) autoCheckinState.hour = Number(b.hour)
      if (b.minute !== undefined) autoCheckinState.minute = Number(b.minute)
      return { ok: true, ...autoCheckinState }
    },
  },
  { method: 'GET', path: '/auto-checkin/balance-refresh', handler: () => ({ ok: true, ...balanceRefreshState }) },
  {
    method: 'POST',
    path: '/auto-checkin/balance-refresh',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { enabled?: boolean; minutes?: number }
      if (b.enabled !== undefined) balanceRefreshState.enabled = !!b.enabled
      if (b.minutes !== undefined) {
        const m = Number(b.minutes)
        if (!Number.isInteger(m) || m < 0 || m > 1440) throw new MockHttpError(400, { ok: false, error: 'minutes 需为 0-1440 的整数' })
        balanceRefreshState.minutes = m
      }
      balanceRefreshState.interval_active = balanceRefreshState.enabled && balanceRefreshState.minutes > 0
      return { ok: true, ...balanceRefreshState }
    },
  },
  {
    method: 'POST',
    path: '/auto-checkin/balance-refresh/run-now',
    handler: () => {
      balanceRefreshState.last_run_at = Date.now()
      return { ok: true, ok_count: 2, accounts: 3, fail_count: 1, unfrozen_count: 0, workbuddy: { ok_count: 2, accounts: 2, entries: 1, error: '' } }
    },
  },

  // ================= WorkBuddy 模型规则 =================
  { method: 'GET', path: '/workbuddy/model-rules', handler: (req: MockRequest) => wbRulesView(req) },
  {
    method: 'POST',
    path: '/workbuddy/model-rules',
    handler: (req: MockRequest) => {
      const raw = ((req.body || {}) as any).rule || (req.body || {})
      const name = String(raw.name || '').trim()
      if (!name) throw new MockHttpError(400, { ok: false, error: '规则名不能为空' })
      const models = Array.isArray(raw.models) ? raw.models.map(String).filter(Boolean) : []
      if (!models.length) throw new MockHttpError(400, { ok: false, error: '至少要一个模型' })
      const mode: 'deny' | 'allow' = raw.mode === 'allow' ? 'allow' : 'deny'
      if (raw.id) {
        const hit = wbRules.find((r) => r.id === raw.id)
        if (!hit) throw new MockHttpError(404, { ok: false, error: '规则不存在' })
        Object.assign(hit, { name, mode, models, note: String(raw.note || ''), updatedAt: new Date().toISOString() })
        return { ok: true, rule: { ...hit } }
      }
      const id = `rule-${Date.now().toString(36)}`
      const rule = { id, name, mode, models, note: String(raw.note || ''), updatedAt: new Date().toISOString() }
      wbRules.push(rule)
      return { ok: true, rule: { ...rule } }
    },
  },
  {
    method: 'DELETE',
    path: /^\/workbuddy\/model-rules\/([^/]+)$/,
    handler: (req: MockRequest) => {
      const id = decodeURIComponent(req.match?.[1] || '')
      const idx = wbRules.findIndex((r) => r.id === id)
      if (idx < 0) throw new MockHttpError(404, { ok: false, error: `规则不存在: ${id}` })
      wbRules.splice(idx, 1)
      for (const k of Object.keys(wbAssignments)) wbAssignments[k] = wbAssignments[k].filter((x) => x !== id)
      return { ok: true }
    },
  },
  {
    method: 'POST',
    path: '/workbuddy/model-rules/assign',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { account_id?: number; ids?: string[] }
      const id = String(Number(b.account_id) || 0)
      const ids = Array.isArray(b.ids) ? b.ids.map(String) : []
      wbAssignments[id] = ids
      return { ok: true, ids }
    },
  },
  {
    method: 'POST',
    path: '/workbuddy/model-rules/apply',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { id?: string; account_ids?: number[]; assigned?: boolean }
      const ruleId = String(b.id || '')
      if (!wbRules.some((r) => r.id === ruleId)) throw new MockHttpError(404, { ok: false, error: `规则不存在: ${ruleId}` })
      let changed = 0
      for (const raw of b.account_ids || []) {
        const key = String(Number(raw) || 0)
        const cur = new Set(wbAssignments[key] || [])
        const had = cur.has(ruleId)
        if (b.assigned && !had) { cur.add(ruleId); changed++ }
        if (!b.assigned && had) { cur.delete(ruleId); changed++ }
        wbAssignments[key] = [...cur]
      }
      return { ok: true, changed }
    },
  },

  // ================= WorkBuddy 额度窗口 / 计费自检 / 签到 / 导入 / 连坐配置 =================
  {
    method: 'GET',
    path: '/workbuddy/windows',
    handler: () => ({
      ok: true,
      enabled: true,
      next_due_in_ms: wbWindows.some((w) => !w.due) ? 2 * HOUR : null,
      windows: wbWindows.map((w) => ({ ...w })),
    }),
  },
  {
    method: 'POST',
    path: '/workbuddy/windows/run',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { account_id?: number; model?: string }
      const due = wbWindows.filter((w) => w.due && (!b.account_id || w.accountId === Number(b.account_id)) && (!b.model || w.model === b.model))
      if (!due.length) return { ok: true, sent: 0, results: [], not_due: wbWindows.length, note: '没有到点的窗口（探针只在到点后才有意义）' }
      const results = due.map((w) => {
        w.due = false
        w.in_ms = 4 * HOUR
        w.resetAt = Date.now() + 4 * HOUR
        w.attempts += 1
        return { accountId: w.accountId, model: w.model, opened: true, limited: false, resetAt: w.resetAt, detail: '探针成功，已钉住新窗口起点（mock）' }
      })
      return { ok: true, sent: results.length, results }
    },
  },
  {
    method: 'GET',
    path: '/workbuddy/billing-check',
    handler: (req: MockRequest) => {
      const model = req.query.get('model') || 'glm-5.3'
      if ((req.query.get('region') || '') === 'global') {
        return { ok: false, unsupported: true, model, expected: null, error: '国际版没有 credits 额度接口（订阅制按请求数计），无法测扣费' }
      }
      return {
        ok: true, model, account: '小舟·国内主力', accountId: 501, expected: 1, billed: 1, ratio: 1,
        delta: 1, resolution: 0.25, tokens: { input: 2800, output: 420, total: 3220 },
        charged: [{ id: '501', delta: 1 }], singleAccount: true, free: false,
        elapsedMs: 2400, note: '假数据：实测倍率与标称一致。',
      }
    },
  },
  {
    method: 'POST',
    path: '/workbuddy/checkin',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { id?: number; group?: string; region?: string }
      if (b.region === 'intl') {
        return { ok: true, results: [{ id: 601, nickname: 'Zhou (Global)', region: 'global', group: '', ok: true, already: false, unsupported: true }] }
      }
      const list = b.id
        ? [{ id: Number(b.id), nickname: b.id === 501 ? '小舟·国内主力' : `账号 ${b.id}`, region: 'cn', group: '主力' }]
        : [{ id: 501, nickname: '小舟·国内主力', region: 'cn', group: '主力' }]
      return { ok: true, results: list.map((a) => ({ ...a, ok: true, already: false, gained: 10 })) }
    },
  },
  {
    method: 'POST',
    path: '/workbuddy/import-client',
    handler: () => ({ ok: true, account: { id: 598, uid: 'wb_598', nickname: '客户端导入号（mock）', region: 'cn' }, path: '/mock/WorkBuddy/auth.json' }),
  },
  {
    method: 'POST',
    path: '/workbuddy/import-token',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { region?: string; accessToken?: string; refreshToken?: string }
      if (!b.accessToken || !b.refreshToken) throw new MockHttpError(400, { ok: false, error: 'accessToken 与 refreshToken 必填' })
      return { ok: true, account: { id: 597, uid: 'wb_597', nickname: '手动粘贴号（mock）', region: b.region === 'intl' ? 'global' : 'cn' } }
    },
  },
  {
    method: 'GET',
    path: '/workbuddy/restriction/config',
    handler: () => ({
      ok: true,
      config: { ...wbRestrictionConfig },
      envDefaults: { waveMin: 2, waveWindowSec: 900, holdSeconds: 1800, restrictedRotateMax: 0 },
      file: '/mock/data/workbuddy-runtime.json',
      note: 'holdSeconds=0 彻底关闭连坐暂停（仍记「哪些号被限制」供观测）；改短时长会立即截断现有倒计时。',
    }),
  },
  {
    method: 'PUT',
    path: '/workbuddy/restriction/config',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as Record<string, any>
      const patch = b.restriction && typeof b.restriction === 'object' ? b.restriction : b
      for (const k of ['waveMin', 'waveWindowSec', 'holdSeconds', 'restrictedRotateMax'] as const) {
        if (patch[k] !== undefined) {
          const n = Number(patch[k])
          if (!Number.isFinite(n) || n < 0) throw new MockHttpError(400, { ok: false, error: `${k} 必须是非负数字` })
          wbRestrictionConfig[k] = n
        }
      }
      return { ok: true, config: { ...wbRestrictionConfig }, changed: patch }
    },
  },

  // ================= 账号搬移（导出 / 导入） =================
  {
    method: 'GET',
    path: '/account-transfer/export',
    handler: (req: MockRequest) => {
      const ch = req.query.get('channel') || ''
      const channels = ch
        ? { [ch]: (ACCOUNT_ENVELOPE.channels as Record<string, unknown>)[ch] || { accounts: [] } }
        : ACCOUNT_ENVELOPE.channels
      return { ...ACCOUNT_ENVELOPE, channels }
    },
  },
  {
    method: 'POST',
    path: '/account-transfer/import',
    handler: (req: MockRequest) => {
      const mode = req.query.get('mode') === 'overwrite' ? 'overwrite' : 'skip'
      const b = (req.body || {}) as { channels?: Record<string, { accounts?: unknown[] }> }
      const channels = Object.entries(b.channels || {}).map(([channel, v]) => {
        const rows = Array.isArray(v?.accounts) ? v.accounts : []
        return {
          channel,
          label: channel === 'dumate' ? '百度搭子' : channel === 'qoder' ? 'Qoder' : channel,
          mode,
          received: rows.length,
          created: mode === 'overwrite' ? 0 : rows.length,
          updated: mode === 'overwrite' ? rows.length : 0,
          skipped: 0,
          failed: 0,
          refreshExpired: 0,
          errors: [],
        }
      })
      const totals = channels.reduce(
        (t, c) => ({ received: t.received + c.received, created: t.created + c.created, updated: t.updated + c.updated, skipped: t.skipped + c.skipped, failed: t.failed + c.failed }),
        { received: 0, created: 0, updated: 0, skipped: 0, failed: 0 },
      )
      if (!channels.length) throw new MockHttpError(400, { ok: false, error: '文件里没有可识别的账号分区' })
      return { ok: true, mode, channels, totals, note: '导入后按账号池既有规则选号（mock）' }
    },
  },
] satisfies MockRoute[]
