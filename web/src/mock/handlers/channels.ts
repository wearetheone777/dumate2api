// web/src/mock/handlers/channels.ts - 四条直连通道（Qoder / TRAE / 千问 / WorkBuddy）的假数据
//
// 覆盖各通道账号组件、登录态、模型页与仪表盘用的读接口，以及登录/增删改等
// 写接口的最小闭环（写操作改内存表，下一次读能看到结果）。字段形状按
// web/src/api/ 里对应接口的 TypeScript 类型写，改类型时这里跟着改。
//
// 刻意保留几个「负例」：disable 的账号、查不到的额度（null）、无免费档的模型表，
// 让页面的空态/失败态在假数据下也能验证。
import type { MockRoute, MockRequest } from '../types'
import { MockHttpError } from '../types'

const NOW = Date.now()
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

function iso(ts: number) { return new Date(ts).toISOString() }

function regionOf(req: MockRequest): string {
  const r = req.query.get('region')
  return r || ''
}

/** 按区域过滤的账号表（qoder 用 cn/global，其余 cn/intl） */
function rowsByRegion<T extends { region: string }>(rows: readonly T[], region: string): T[] {
  return region ? rows.filter((r) => r.region === region) : [...rows]
}

/** Qoder 账号里的区域术语是 cn/global，而前端顶栏传的是 cn/intl */
function qoderRegion(req: MockRequest): string {
  const r = regionOf(req)
  return r === 'intl' ? 'global' : r
}

// ---------------------------------------------------------------------------
// Qoder
// ---------------------------------------------------------------------------

const QODER_ACCOUNTS = [
  {
    id: 301, uid: 'q_3007', nickname: '阿凱', username: 'akai@qoder.cn', email: 'akai@example.com',
    phoneMasked: '', hasPhone: false, region: 'cn', userType: 'free', planName: 'Free',
    enabled: true, preferred: true, expiresAt: NOW + 3 * HOUR, refreshExpiresAt: NOW + 13 * DAY,
    tokenRefresh: null, machineId: 'mock-qoder-3007', lastError: '', lastErrorAt: null,
    createdAt: NOW - 40 * DAY, daysAlive: 40, hasRefresh: true, hasAccess: true,
    tokenFamily: 'device', refreshTail: 'a1b2c3',
  },
  {
    id: 302, uid: 'q_3011', nickname: 'This is an intentionally very long account nickname with many spaces to test word wrapping in badges',
    username: 'nolan@qoder.cn', email: 'nolan@example.com', phoneMasked: '138****8000', hasPhone: true,
    region: 'cn', userType: 'pro', planName: 'Pro', enabled: true, preferred: false,
    expiresAt: NOW + 26 * HOUR, refreshExpiresAt: NOW + 14 * DAY, tokenRefresh: null,
    machineId: 'mock-qoder-3011', lastError: '上游 429：请求过于频繁', lastErrorAt: NOW - 25 * MIN,
    createdAt: NOW - 28 * DAY, daysAlive: 28, hasRefresh: true, hasAccess: true,
    tokenFamily: 'job', refreshTail: 'd4e5f6',
  },
  {
    id: 402, uid: 'q_4002', nickname: 'Zhou Yang (Global)', username: 'zy@qoder.sh', email: 'zy@example.com',
    phoneMasked: '', hasPhone: false, region: 'global', userType: 'free', planName: 'Free',
    enabled: false, preferred: false, expiresAt: NOW + 7 * HOUR, refreshExpiresAt: NOW + 44 * DAY,
    tokenRefresh: null, machineId: 'mock-qoder-4002', lastError: '', lastErrorAt: null,
    createdAt: NOW - 12 * DAY, daysAlive: 12, hasRefresh: true, hasAccess: true,
    tokenFamily: 'device', refreshTail: '0a9b8c',
  },
] as const

const QODER_MODELS = [
  { key: 'gfmodel', name: 'GfModel', prefixed: 'qoder/gfmodel', rate: 0.1, rateOriginal: 0.1, contextWindow: 131072, isDefault: false, isFree: false, isNew: false, isReasoning: false, promotion: null, cheap: true, status: 'active' },
  { key: 'gmodel', name: 'GModel', prefixed: 'qoder/gmodel', rate: 1, rateOriginal: 1, contextWindow: 131072, isDefault: true, isFree: false, isNew: false, isReasoning: true, promotion: { discountFactor: 0.5, windowStart: '22:00', windowEnd: '08:00' }, cheap: false, status: 'active' },
  { key: 'free-model', name: '免费档', prefixed: 'qoder/free', rate: 0, rateOriginal: 0.1, contextWindow: 8192, isDefault: false, isFree: true, isNew: true, isReasoning: false, promotion: null, cheap: true, status: 'active' },
] as const

function qoderQuota(total: number, used: number) {
  const remaining = Math.max(0, total - used)
  return { total, used, remaining, percentage: total ? Math.round((remaining / total) * 100) : 0, unit: '积分' }
}

function qoderCredits() {
  const rows = QODER_ACCOUNTS.map((a) => ({
    id: a.id,
    nickname: a.nickname,
    region: a.region,
    planName: a.planName,
    userQuota: qoderQuota(1000, 620),
    addOnQuota: qoderQuota(500, 300),
    orgResourcePackage: null,
    isQuotaExceeded: false,
    error: '',
    checkinError: '',
    checkedIn: a.id !== 302,
    checkinPending: a.id === 302 ? 3 : 0,
    checkinNextAt: NOW + 24 * HOUR,
    lastCheckin: NOW - 1 * DAY,
    expiringCount: a.id === 301 ? 2 : 0,
    expiringAmount: a.id === 301 ? 80 : 0,
    expiringNearest: a.id === 301 ? NOW + 3 * DAY : null,
    expiringEstimated: true,
  }))
  return {
    count: rows.length,
    region: '',
    rows,
    summary: {
      total: rows.length,
      valid: rows.length,
      unknown: 0,
      checkedIn: rows.filter((r) => r.checkedIn).length,
      addOnTotal: rows.reduce((s, r) => s + (r.addOnQuota?.remaining || 0), 0),
      userTotal: rows.reduce((s, r) => s + (r.userQuota?.remaining || 0), 0),
      exceeded: 0,
      expiringCount: rows.reduce((s, r) => s + (r.expiringCount || 0), 0),
      expiringAmount: rows.reduce((s, r) => s + (r.expiringAmount || 0), 0),
      expiringEstimated: true,
      expiringGrantedAmount: 160,
    },
    note: '假数据',
  }
}

const QODER_LOCK_ROWS = [
  { model: 'qoder/gmodel', label: '32K ⚠ 钳制 4×', verdict: 'clamped', stale: false },
  { model: 'qoder/free', label: '8K ✓', verdict: 'at_least', stale: false },
]

// ---------------------------------------------------------------------------
// TRAE Work
// ---------------------------------------------------------------------------

const TRAE_ACCOUNTS = [
  {
    id: 101, uid: 'u_100241', nickname: '夜航星', email: 'yehang@example.com', region: 'cn',
    enabled: true, modelEnabled: true, expiresAt: NOW + 2 * HOUR + 14 * MIN, refreshExpiresAt: NOW + 9 * DAY,
    credits: 1280.5, lastCheckin: NOW - 5 * HOUR, lastError: '', lastErrorAt: null,
    deviceId: 'mock-tw-101', refreshTail: '11aa22', phone: '', phoneSource: '',
  },
  {
    id: 102, uid: 'u_100587', nickname: '陈默ChenMo_前端组_长期维护', email: 'chenmo@example.com', region: 'cn',
    enabled: true, modelEnabled: false, expiresAt: NOW + 5 * HOUR, refreshExpiresAt: NOW + 21 * DAY,
    credits: 512, lastCheckin: NOW - 1 * DAY, lastError: '', lastErrorAt: null,
    deviceId: 'mock-tw-102', refreshTail: '33bb44', phone: '139****0002', phoneSource: 'nickname',
  },
  {
    id: 201, uid: 'u_200018', nickname: 'Zhou Yang（International Workspace）· 长昵称压测项', email: 'zy@trae.ai', region: 'intl',
    enabled: true, modelEnabled: true, expiresAt: NOW - 2 * DAY, refreshExpiresAt: NOW - 3 * DAY,
    credits: null, lastCheckin: null, lastError: '', lastErrorAt: null,
    deviceId: 'mock-tw-201', refreshTail: '55cc66', phone: '', phoneSource: '',
  },
] as const

const TRAE_MODELS = [
  { id: 'glm-5.2', name: 'GLM-5.2', prefixed: 'traework/glm-5.2', rate: 1, rateOriginal: 1, rateDiscounted: null, memberDiscount: null, discountMatched: false, contextWindow: 131072, maxTokens: 131072, promptMaxTokens: 131072, capability: 'chat', multimodal: false, isBeta: false, isNew: false, isDefault: true, visible: true, usage: '' },
  { id: 'deepseek-flash', name: 'DeepSeek Flash', prefixed: 'traework/deepseek-flash', rate: 0.2, rateOriginal: 0.2, rateDiscounted: null, memberDiscount: null, discountMatched: false, contextWindow: 65536, maxTokens: 65536, promptMaxTokens: 65536, capability: 'chat', multimodal: false, isBeta: false, isNew: true, isDefault: false, visible: true, usage: '' },
  { id: 'internal-subagent', name: '子代理（内部）', prefixed: 'traework/internal', rate: null, rateOriginal: null, rateDiscounted: null, memberDiscount: null, discountMatched: false, contextWindow: null, maxTokens: null, promptMaxTokens: null, capability: '', multimodal: false, isBeta: false, isNew: false, isDefault: false, visible: false, usage: '' },
] as const

// ---------------------------------------------------------------------------
// 千问办公
// ---------------------------------------------------------------------------

const QW_ACCOUNTS = [
  {
    id: 'qw_1', name: '周小舟', username: 'zhou@qwenwork.cn', email: 'zhou@example.com',
    tier: 'pro', planId: 'plan-pro', tokenExpiresAt: null, refreshExpiresAt: null,
    refreshExpired: false, refreshExpiringSoon: false, acpMode: null,
  },
  {
    id: 'qw_2', name: '备用号', username: 'backup@qwenwork.cn', email: 'backup@example.com',
    tier: 'free', planId: 'plan-free', tokenExpiresAt: null, refreshExpiresAt: null,
    refreshExpired: false, refreshExpiringSoon: true, acpMode: 'auto',
  },
] as const

const QW_MODELS = [
  { id: 'pro', name: 'Pro', prefixed: 'qwen/pro', free: false, rate: 1 },
  { id: 'flash', name: 'Flash', prefixed: 'qwen/flash', free: true, rate: 0.1 },
  { id: 'auto', name: 'Auto', prefixed: 'qwen/auto', free: false, rate: null },
] as const

// ---------------------------------------------------------------------------
// WorkBuddy
// ---------------------------------------------------------------------------

const WB_ACCOUNTS = [
  {
    id: 501, uid: 'wb_501', nickname: '小舟·国内主力', region: 'cn', enterpriseName: '个人', domain: 'cop.example',
    enabled: true, createdAt: NOW - 30 * DAY, expiresAt: NOW + 5 * DAY, refreshExpiresAt: NOW + 10 * DAY,
    source: 'client-import', lastError: '', lastErrorAt: null, hasRefresh: true, hasAccess: true,
    refreshTail: 'aa11', lastCheckin: NOW - 6 * HOUR, proxy: null, group: '主力',
  },
  {
    id: 502, uid: 'wb_502', nickname: '备用号②', region: 'cn', enterpriseName: '个人', domain: 'cop.example',
    enabled: false, createdAt: NOW - 12 * DAY, expiresAt: NOW + 18 * DAY, refreshExpiresAt: NOW + 40 * DAY,
    source: 'manual', lastError: '', lastErrorAt: null, hasRefresh: true, hasAccess: true,
    refreshTail: 'bb22', lastCheckin: null, proxy: 'http://user:***@proxy.local:8080', group: '',
  },
  {
    id: 601, uid: 'wb_601', nickname: 'Zhou (Global)', region: 'global', enterpriseName: '', domain: 'workbuddy.ai',
    enabled: true, createdAt: NOW - 8 * DAY, expiresAt: null, refreshExpiresAt: null,
    source: 'client-import', lastError: '', lastErrorAt: null, hasRefresh: true, hasAccess: true,
    refreshTail: 'cc33', lastCheckin: null, proxy: null, group: '',
  },
] as const

const WB_MODELS = [
  { id: 'hy4flash-free', name: 'HY4 Flash（免费）', contextWindow: 32768, contextWindowDefault: 16384, maxTokens: 8192, multimodal: true, credits: null, rate: 0, free: true, badges: ['免费'], reasoning: { efforts: ['none', 'low'], defaultEffort: 'low', canDisableThinking: true } },
  { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 131072, contextWindowDefault: null, maxTokens: 131072, multimodal: true, credits: '1.0', rate: 1, free: false, badges: [], reasoning: { efforts: ['none', 'low', 'high'], defaultEffort: 'low', canDisableThinking: true } },
  { id: 'deepseek-v4', name: 'DeepSeek V4', contextWindow: 65536, contextWindowDefault: null, maxTokens: 65536, multimodal: false, credits: '0.5', rate: 0.5, free: false, badges: ['新'], reasoning: { efforts: ['none', 'low', 'high', 'max'], defaultEffort: null, canDisableThinking: false } },
] as const

function wbCredits() {
  return WB_ACCOUNTS.map((a) => ({
    id: a.id,
    nickname: a.nickname,
    uid: a.uid,
    region: a.region,
    checkedIn: a.region === 'cn' ? a.id === 501 : null,
    unsupportedCheckin: a.region !== 'cn',
    dailyCredit: a.region === 'cn' ? 10 : null,
    streakDays: a.region === 'cn' ? 6 : null,
    tier: a.region === 'cn' ? { paid: true, package: '月度套餐', at: NOW - 2 * DAY } : null,
    total: a.region === 'cn' ? 820 : null,
    totalPrecise: a.region === 'cn' ? 820.5 : null,
    packages: a.region === 'cn' ? [
      { name: '月度套餐', remain: 820, size: 1000, expireAt: NOW + 5 * DAY, remainPrecise: 820.5 },
      { name: '平台奖励', remain: 40, size: 40, expireAt: NOW + 30 * DAY, remainPrecise: 40 },
    ] : [],
    lastCheckin: a.lastCheckin,
    error: '',
  }))
}

function wbGrowth() {
  return {
    ok: true,
    region: 'cn',
    accountId: 501,
    accountName: '小舟·国内主力',
    streak: { days: 6, monthTotal: 1200, nextTier: '黄金', nextTierRemaining: 800, makeupCards: { balance: 3, max: 5 } },
    redeemable: [1, 2, 5],
    tiers: [{ tier: 1, count: 5, status: 'current' }, { tier: 2, count: null, status: 'locked' }],
    heatmap: { lit: 180, total: 365, today: '2026-12-18', todayScore: 12, recent: [{ date: '2026-12-17', score: 9 }, { date: '2026-12-16', score: 11 }] },
    tasks: {
      total: 8, claimed: 4, claimable: 2, creditTotal: 300, creditClaimed: 120,
      pending: [
        { code: 'daily', title: '每日任务', desc: '完成一次对话', type: 'daily', auto: true, acceptStatus: 'pending', credit: 30, energy: 10, progress: { current: 1, target: 1 }, locked: false, hasReward: true, expired: false },
        { code: 'makeup', title: '补领奖励', desc: '连登 3 天可补领', type: 'makeup', auto: false, acceptStatus: 'pending', credit: 50, energy: 0, progress: { current: 2, target: 3 }, locked: false, hasReward: true, expired: false },
      ],
    },
    energy: { balance: 120, earned: 300, consumed: 180 },
    buddyQuota: { affordable: 3, balance: 5, costPerOpen: 2, maxOpenCount: 10 },
    errors: {},
    note: '假数据',
  }
}

// ---------------------------------------------------------------------------
// 登录会话（device flow / OAuth）：内存态，poll 从 pending 走到 ok
// ---------------------------------------------------------------------------

const loginSessions = new Map<string, { status: 'pending' | 'ok'; region: string; account: any }>()

function nextNonce(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`
}

export default [
  // ================= Qoder =================
  {
    method: 'GET',
    path: '/qoder/status',
    handler: (req: MockRequest) => {
      const rows = rowsByRegion(QODER_ACCOUNTS, qoderRegion(req))
      return {
        ready: true,
        error: '',
        accounts: rows.length,
        needsClient: false,
        mode: 'multi',
        modeNote: 'Qoder 签名纯本地，不需要客户端',
        rows,
      }
    },
  },
  {
    method: 'GET',
    path: '/qoder/credits',
    handler: () => qoderCredits(),
  },
  {
    method: 'GET',
    path: '/qoder/dashboard',
    handler: (req: MockRequest) => {
      const rows = rowsByRegion(QODER_ACCOUNTS, qoderRegion(req)).map((a) => ({
        id: a.id, name: a.nickname, uid: a.uid, region: a.region, planName: a.planName,
        enabled: a.enabled, daysAlive: Math.round((NOW - (a.createdAt as number)) / DAY),
        expiresAt: a.expiresAt, refreshExpiresAt: a.refreshExpiresAt,
        refreshExpired: (a.refreshExpiresAt as number) < NOW, lastError: a.lastError,
        lastErrorAt: a.lastErrorAt, refreshTail: a.refreshTail,
      }))
      return {
        accounts: rows,
        region: '',
        summary: { total: rows.length, enabled: rows.filter((r) => r.enabled).length, refreshExpired: rows.filter((r) => r.refreshExpired).length, errored: rows.filter((r) => r.lastError).length },
        note: '假数据',
      }
    },
  },
  {
    method: 'GET',
    path: '/qoder/grants',
    handler: (req: MockRequest) => {
      const days = Number(req.query.get('days')) || 30
      const rows = [
        { grantId: 'g1', accountId: 301, accountName: '阿凱', campaignKey: 'daily', amount: 30, estimatedRemaining: 18.5, grantedAt: NOW - 12 * DAY, expiresAt: NOW + 18 * DAY, validityDays: 30, modelScope: null, daysLeft: 18, expired: false, verification: 'claimed', verified: true, samePerson: false, verifyNote: '' },
        { grantId: 'g2', accountId: 301, accountName: '阿凱', campaignKey: 'weekly', amount: 100, estimatedRemaining: 40, grantedAt: NOW - 5 * DAY, expiresAt: NOW + 25 * DAY, validityDays: 30, modelScope: null, daysLeft: 25, expired: false, verification: 'claimed', verified: true, samePerson: false, verifyNote: '' },
      ]
      return {
        windowDays: days,
        rows,
        expired: [],
        total: rows.length,
        since: rows[0].grantedAt,
        expiringAmount: rows.reduce((s, r) => s + (r.estimatedRemaining || 0), 0),
        expiringGrantedAmount: rows.reduce((s, r) => s + (r.amount || 0), 0),
        estimated: true,
        distribution: [{ date: '2026-12-26', grantCount: 1, amounts: 30, remaining: 18.5, accounts: [301], accountCount: 1, daysLeft: 8, dailyNeed: 2.31, warn: 'watch' }],
        note: '假数据',
      }
    },
  },
  {
    method: 'GET',
    path: '/qoder/pro-eligibility',
    handler: () => ({
      rows: QODER_ACCOUNTS.map((a) => ({ id: a.id, nickname: a.nickname, region: a.region, eligible: a.id !== 302, gone: false, error: '' })),
      note: '假数据',
    }),
  },
  {
    method: 'POST',
    path: '/qoder/pro-claim',
    handler: () => ({
      ok: true,
      results: [{ id: 301, nickname: '阿凱', ok: true, skipped: false, already: false, gained: 1800, reason: '', error: '' }],
    }),
  },
  {
    method: 'GET',
    path: '/qoder/models',
    handler: () => ({ models: QODER_MODELS, total: QODER_MODELS.length, region: 'cn', error: '', fetchedAt: NOW, rateNote: '假数据' }),
  },
  {
    method: 'POST',
    path: '/qoder/checkin',
    handler: () => ({ ok: true, results: [{ id: 301, name: '阿凱', ok: true, already: false }] }),
  },
  {
    method: 'POST',
    path: '/qoder/login/start',
    handler: (req: MockRequest) => {
      const region = ((req.body || {}).region as 'cn' | 'global') || 'cn'
      const nonce = nextNonce('qd')
      loginSessions.set(nonce, { status: 'pending', region, account: null })
      return { ok: true, url: `https://qoder.example/oauth?nonce=${nonce}`, nonce, region, hint: '假数据：点「完成」即可。' }
    },
  },
  {
    method: 'POST',
    path: '/qoder/login/poll',
    handler: (req: MockRequest) => {
      const nonce = (req.body || {}).nonce as string
      const s = loginSessions.get(nonce)
      if (!s) return { status: 'error', error: '会话不存在' }
      s.status = 'ok'
      s.account = { ...QODER_ACCOUNTS[0], expiresAt: NOW + 6 * HOUR, refreshExpiresAt: NOW + 20 * DAY }
      return { status: 'ok', account: s.account }
    },
  },
  {
    method: 'POST',
    path: '/qoder/login/cancel',
    handler: (req: MockRequest) => {
      const nonce = (req.body || {}).nonce as string
      loginSessions.delete(nonce)
      return { ok: true }
    },
  },
  {
    method: 'PATCH',
    path: /^\/qoder\/accounts\/(\d+)$/,
    handler: (req: MockRequest) => {
      const id = Number(req.match?.[1])
      const row = QODER_ACCOUNTS.find((a) => a.id === id)
      if (!row) throw new MockHttpError(404, { error: '账号不存在' })
      const b = (req.body || {}) as Record<string, unknown>
      return { ok: true, account: { ...(row as object), enabled: b.enabled !== false, preferred: b.preferred !== undefined ? !!b.preferred : (row as any).preferred } }
    },
  },
  {
    method: 'DELETE',
    path: /^\/qoder\/accounts\/(\d+)$/,
    handler: () => ({ ok: true }),
  },
  {
    method: 'GET',
    path: '/qoder/model-locks',
    handler: () => ({
      region: 'cn',
      models: [
        {
          model: 'qoder/gmodel',
          accounts: ['301'],
          accountCount: 1,
          earliestUntil: NOW + 4 * MIN,
          earliestInMs: 4 * MIN,
          allClearUntil: NOW + 4 * MIN,
          allClearInMs: 4 * MIN,
          maxHits: 2,
          reason: '10605 isQueued queueType:"p4" queueCount:1 serviceAvailable:true',
          reasons: [{ text: '10605 isQueued queueType:"p4" queueCount:1 serviceAvailable:true', count: 2 }],
          kind: 'queue',
          queueKind: 'real',
        },
        {
          model: 'qoder/free',
          accounts: ['301'],
          accountCount: 1,
          earliestUntil: NOW + 25 * MIN,
          earliestInMs: 25 * MIN,
          allClearUntil: NOW + 25 * MIN,
          allClearInMs: 25 * MIN,
          maxHits: 1,
          reason: 'Billing daily quota exhausted',
          reasons: [{ text: 'Billing daily quota exhausted', count: 1 }],
          kind: 'quota',
          queueKind: '',
        },
      ],
      cleared: false,
      totalAccounts: 2,
      lockedAccounts: 1,
      available: 1,
      note: '假数据：模拟模型级冷却（排队 + 配额各一条）。',
    }),
  },
  {
    method: 'GET',
    path: '/qoder/output-probes',
    handler: () => ({
      region: 'cn',
      count: QODER_LOCK_ROWS.length,
      rows: QODER_LOCK_ROWS.map((r) => ({ model: r.model, region: 'cn', verdict: r.verdict, claimed: null, actual: r.verdict === 'clamped' ? 32768 : null, label: r.label, ts: NOW - 2 * DAY, stale: false })),
      note: '假数据',
    }),
  },
  {
    method: 'POST',
    path: '/qoder/output-probe',
    handler: () => ({ ok: true, started: true, status: { running: true, model: 'qoder/gmodel', region: 'cn', startedAt: NOW, finishedAt: null, elapsedMs: 0, last: null } }),
  },
  {
    method: 'GET',
    path: '/qoder/output-probe/status',
    handler: () => ({
      ok: true,
      running: false,
      model: 'qoder/gmodel',
      region: 'cn',
      startedAt: NOW - 4 * MIN,
      finishedAt: NOW - 2 * MIN,
      elapsedMs: 120000,
      last: { model: 'qoder/gmodel', region: 'cn', verdict: 'clamped', clamped: 32768, atLeast: null, unbounded: null, modelMaxTokens: null, steps: [], elapsedMs: 120000, ts: NOW - 2 * MIN, error: '' },
    }),
  },
  {
    method: 'GET',
    path: '/qoder/billing-check',
    handler: () => ({
      ok: true, model: 'qoder/gfmodel', account: '阿凱', expected: 0.1, billed: 0.1, ratio: 1, credits: 0.32,
      elapsedMs: 4800, error: '', note: '假数据：实测倍率与标称一致。',
    }),
  },
  {
    method: 'GET',
    path: '/qoder/credits/records',
    handler: () => ({
      limit: 100, rows: [
        { ts: NOW - 30 * MIN, req_id: 'req-mock-1', account: '阿凱', account_id: 301, model: 'qoder/gfmodel', ms: 2100, cost: 0.21, exact: true },
        { ts: NOW - 2 * HOUR, req_id: 'req-mock-2', account: '阿凱', account_id: 301, model: 'qoder/gmodel', ms: 8400, cost: 1.2, exact: true },
      ],
      window: { cost: 1.41, requests: 2, exact: 2 },
      since: NOW - 30 * MIN,
      recorded: 2,
    }),
  },
  {
    method: 'GET',
    path: '/qoder/usage',
    handler: () => ({
      days: 30, rows: [],
      totals: { requests: 128, ok: 120, failed: 8, inputTokens: 820000, outputTokens: 240000, totalTokens: 1060000, credits: 42.5, avgMs: 2100, avgFirstTokenMs: 620, avgTokPerSec: 48 },
      byAccount: [{ key: '301', name: '阿凱', requests: 96, inputTokens: 620000, outputTokens: 180000, totalTokens: 800000, credits: 31, ok: 90, failed: 6 }],
      byModel: [{ key: 'qoder/gfmodel', name: 'GfModel', requests: 64, inputTokens: 400000, outputTokens: 120000, totalTokens: 520000, credits: 18.5, ok: 60, failed: 4 }],
      daily: [{ day: '2026-12-18', requests: 24, tokens: 180000, credits: 7.2, credited: 7.2 }],
      period: { bounded: false, cost: 42.5, billedRequests: 128, perAccount: [] },
      note: '假数据',
    }),
  },

  // ================= TRAE Work =================
  {
    method: 'GET',
    path: '/traework/status',
    handler: (req: MockRequest) => {
      const rows = rowsByRegion(TRAE_ACCOUNTS, regionOf(req))
      return {
        ready: true,
        error: '',
        accounts: rows.length,
        cnAccounts: TRAE_ACCOUNTS.filter((a) => a.region === 'cn').length,
        intlAccounts: TRAE_ACCOUNTS.filter((a) => a.region === 'intl').length,
        mode: 'multi',
        modeNote: 'TRAE 凭证自持，多账号可增删',
        rows,
      }
    },
  },
  {
    method: 'GET',
    path: '/traework/credits',
    handler: (req: MockRequest) => {
      const region = regionOf(req)
      const rows = TRAE_ACCOUNTS
        .filter((a) => !region || a.region === region)
        .map((a) => ({
          id: a.id,
          nickname: a.nickname,
          uid: a.uid,
          region: a.region,
          credits: a.credits,
          checkedIn: a.lastCheckin != null,
          remain: a.credits,
          limit: 2000,
          consumed: a.credits != null ? 2000 - a.credits : null,
          checkinCredits: 100,
          checkinExtra: 20,
          lastCheckin: a.lastCheckin,
          packs: [
            { name: '签到包', limit: 200, used: 120, remain: 80, expireAt: NOW + 3 * DAY, status: 1 },
            { name: '月度包', limit: 1000, used: 600, remain: 400, expireAt: NOW + 25 * DAY, status: 1 },
          ],
          intlPlan: a.region === 'intl' ? { name: 'Free', premiumFast: 50, premiumSlow: 100, advanced: 20, autoCompletion: 10, soloParallel: 5, endAt: NOW + 30 * DAY } : null,
          error: '',
        }))
      const valid = rows.filter((r) => r.credits != null).length
      return {
        count: rows.length,
        region: '',
        rows,
        summary: {
          total: rows.length,
          valid,
          checkedIn: rows.filter((r) => r.checkedIn === true).length,
          unknown: rows.length - valid,
          remainTotal: rows.reduce((s, r) => s + (r.remain || 0), 0),
          limitTotal: rows.reduce((s, r) => s + (r.limit || 0), 0),
        },
        expiring: [{ account: '夜航星', accountId: 101, name: '签到包', remain: 80, limit: 200, expireAt: NOW + 3 * DAY, daysLeft: 3 }],
        expiringPoints: 80,
        note: '假数据',
      }
    },
  },
  {
    method: 'GET',
    path: '/traework/dashboard',
    handler: (req: MockRequest) => {
      const region = regionOf(req)
      const rows = TRAE_ACCOUNTS
        .filter((a) => !region || a.region === region)
        .map((a) => ({
          id: a.id, name: a.nickname, uid: a.uid, region: a.region, phone: a.phone, phoneSource: a.phoneSource,
          enabled: a.enabled, credits: a.credits,
          daysAlive: Math.round((NOW - (NOW - 40 * DAY)) / DAY),
          expiresAt: a.expiresAt, refreshExpiresAt: a.refreshExpiresAt,
          refreshExpired: (a.refreshExpiresAt as number) < NOW,
          lastCheckin: a.lastCheckin, checkedInToday: a.lastCheckin != null && Date.now() - a.lastCheckin < DAY,
          lastError: a.lastError, lastErrorAt: a.lastErrorAt, refreshTail: a.refreshTail,
        }))
      return {
        accounts: rows,
        summary: {
          total: rows.length, enabled: rows.filter((r) => r.enabled).length,
          checkedInToday: rows.filter((r) => r.checkedInToday).length,
          refreshExpired: rows.filter((r) => r.refreshExpired).length,
          errored: rows.filter((r) => r.lastError).length,
          creditsTotal: rows.reduce((s, r) => s + (r.credits || 0), 0),
        },
        today: { cost: 6.2, requests: 38, concurrent: 3 },
        note: '假数据',
      }
    },
  },
  {
    method: 'GET',
    path: '/traework/models',
    handler: () => ({
      models: TRAE_MODELS,
      total: TRAE_MODELS.length,
      error: '',
      fetchedAt: NOW,
      rateNote: '假数据：倍率来自上游模型表。',
    }),
  },
  {
    method: 'GET',
    path: '/traework/links',
    handler: () => ({
      remote: 'auto+manual',
      solo: false,
      sessionBilling: true,
      remoteMaxMode: false,
      runtime: { maxMode: { enabled: false, models: [] }, degradeEnabled: false, pickStrategy: 'round-robin' },
      priority: 'remote',
      capabilities: {
        utilsChat: { tools: true, effort: true, billing: 'session' },
        remote: { tools: true, effort: 'light', maxMode: false, billing: 'session' },
        solo: { tools: true, effort: 'high', billing: 'session', region: 'cn' },
      },
    }),
  },
  {
    method: 'POST',
    path: '/traework/checkin',
    handler: () => ({ ok: true, results: [{ id: 101, name: '夜航星', ok: true, already: false, gained: 120 }] }),
  },
  {
    method: 'GET',
    path: '/traework/credits/records',
    handler: () => ({
      limit: 100, rows: [
        { ts: NOW - 45 * MIN, req_id: 'tw-mock-1', account: '夜航星', account_id: 101, region: 'cn', model: 'traework/glm-5.2', ms: 1200, cost: 0.9, exact: true, consumed: 300, remain: 980.5, limit: 2000, turn_id: 'turn-1', cache_read: null, cache_write: null },
        { ts: NOW - 2 * HOUR, req_id: 'tw-mock-2', account: '夜航星', account_id: 101, region: 'cn', model: 'traework/deepseek-flash', ms: 600, cost: 0.12, exact: true, consumed: 290, remain: 990.5, limit: 2000, turn_id: 'turn-2' },
      ],
      window: { cost: 1.02, requests: 2, exact: 2 },
      since: NOW - 2 * HOUR,
      recorded: 2,
    }),
  },
  {
    method: 'GET',
    path: '/traework/credits/daily',
    handler: () => ({
      days: 14, rows: [
        { day: '2026-12-17', cost: 12.4, requests: 40, concurrent: 3 },
        { day: '2026-12-16', cost: 9.8, requests: 32, concurrent: 2 },
        { day: '2026-12-15', cost: 15.1, requests: 52, concurrent: 4 },
      ],
    }),
  },
  {
    method: 'GET',
    path: '/traework/billing-check',
    handler: () => ({
      ok: true, model: 'traework/glm-5.2', account: '夜航星', accountId: 101, expected: 1, billed: 1, ratio: 1,
      delta: 0.9, source: 'session_usage', exact: true, turnId: 'turn-1',
      tokens: { input: 3000, output: 900, total: 3900 }, charged: [{ id: '101', delta: 0.9 }],
      singleAccount: true, elapsedMs: 2400, error: '', note: '假数据',
    }),
  },
  {
    method: 'POST',
    path: '/traework/login/url',
    handler: (req: MockRequest) => ({
      ok: true, region: (req.body || {})?.region || 'cn', url: 'https://trae.example/oauth?mock=1',
      deviceId: 'mock-tw-device', machineId: 'mock-tw-machine', hint: '假数据：点「完成」即可。',
    }),
  },
  {
    method: 'POST',
    path: '/traework/login/start',
    handler: (req: MockRequest) => {
      const region = ((req.body || {})?.region as 'cn' | 'intl') || 'cn'
      const sessionId = nextNonce('tw')
      loginSessions.set(sessionId, { status: 'pending', region, account: null })
      return { ok: true, sessionId, region, status: 'pending', error: '' }
    },
  },
  {
    method: 'GET',
    path: /^\/traework\/login\/status\/([^/]+)$/,
    handler: (req: MockRequest) => {
      const s = loginSessions.get(req.match?.[1] as string)
      return { status: s?.status || 'error', error: '' }
    },
  },
  {
    method: 'POST',
    path: '/traework/login/callback',
    handler: (req: MockRequest) => {
      const region = ((req.body || {})?.region as 'cn' | 'intl') || 'cn'
      const account = TRAE_ACCOUNTS.find((a) => a.region === region) || TRAE_ACCOUNTS[0]
      const nonce = `${req.match?.[1] || 'tw'}-${Math.random().toString(36).slice(2, 6)}`
      loginSessions.set(nonce, { status: 'ok', region, account })
      return { ok: true, account }
    },
  },
  {
    method: 'POST',
    path: '/traework/login/complete',
    handler: (req: MockRequest) => {
      const sessionId = (req.body || {}).sessionId as string
      const s = loginSessions.get(sessionId)
      const account = s?.account || TRAE_ACCOUNTS[0]
      loginSessions.delete(sessionId)
      return { ok: true, account }
    },
  },
  {
    method: 'POST',
    path: '/traework/login/cancel',
    handler: (req: MockRequest) => {
      loginSessions.delete((req.body || {}).sessionId as string)
      return { ok: true, status: 'cancelled' }
    },
  },
  {
    method: 'POST',
    path: '/traework/accounts/batch',
    handler: () => ({ ok: true, results: [{ id: 101, ok: true, action: 'checkin', error: '' }] }),
  },
  {
    method: 'POST',
    path: /^\/traework\/accounts\/(\d+)\/recover$/,
    handler: (req: MockRequest) => ({ ok: true, id: Number(req.match?.[1]), revived: true, clearedLastError: true, before: { lastError: '' } }),
  },
  {
    method: 'POST',
    path: '/traework/checkin/makeup',
    handler: (req: MockRequest) => ({ ok: true, dryRun: (req.body || {}).dryRun !== false, results: [{ id: 102, name: '陈默', ok: true, gained: 140 }] }),
  },
  {
    method: 'GET',
    path: '/traework/model-cache',
    handler: () => ({ ok: true, region: 'cn', scopes: [{ id: 'scope-cn', merged: false, cached: true, note: '假数据' }], stats: { fetchedAt: NOW, scopes: 1, rows: 3 } }),
  },
  {
    method: 'POST',
    path: '/traework/model-cache/clear',
    handler: () => ({ ok: true, region: 'cn', scopes: [], stats: { scopes: 0 } }),
  },
  {
    method: 'POST',
    path: '/traework/accounts/refresh-phone',
    handler: () => ({ ok: true, results: [{ id: 102, name: '陈默', ok: true, phone: '139****0002' }] }),
  },
  {
    method: 'PATCH',
    path: /^\/traework\/accounts\/(\d+)$/,
    handler: (req: MockRequest) => ({ ok: true, account: { ...TRAE_ACCOUNTS[0], id: Number(req.match?.[1]) } }),
  },
  {
    method: 'DELETE',
    path: /^\/traework\/accounts\/(\d+)$/,
    handler: () => ({ ok: true }),
  },

  // ================= 千问办公 =================
  {
    method: 'GET',
    path: '/qwenwork/models',
    handler: () => ({ models: QW_MODELS, error: '' }),
  },
  {
    method: 'GET',
    path: '/qwenwork/status',
    handler: () => ({
      ready: true, loggedIn: true, error: '', wasm: null,
      account: '周小舟', tier: 'pro', planId: 'plan-pro',
      tokenExpiresAt: iso(NOW + 2 * HOUR), refreshExpiresAt: iso(NOW + 8 * DAY),
      refreshExpired: false, refreshExpiringSoon: false, tokenExpired: false, acpMode: 'auto',
    }),
  },
  {
    method: 'GET',
    path: '/qwenwork/credits',
    handler: () => ({
      ok: true,
      error: '',
      wallets: [
        { id: 'monthly', label: '月度额度', kind: 'paid', balance: 120.5, resetAt: iso(NOW + 14 * DAY) },
        { id: 'longterm', label: '长期积分', kind: 'paid', balance: 36.25, resetAt: null },
      ],
      paid: 156.75, monthly: 120.5, longterm: 36.25, total: 156.75,
      accountCount: 2, failedAccounts: 0, retriedAccounts: 0, misreadAccounts: 0, totalKnown: 2, partial: false,
      accounts: QW_ACCOUNTS.map((a) => ({
        id: a.id, name: a.name, monthly: 120.5, longterm: 36.25, total: 156.75,
        refreshAt: iso(NOW + 14 * DAY), misread: false, retried: false,
      })),
      resetAt: iso(NOW + 14 * DAY),
      expiringSoon: { count: 1, total: 120.5, wallets: [{ balance: 120.5, valid_to: iso(NOW + 3 * DAY) }] },
      fetchedAt: NOW,
      today: { total: 0.31, requests: 128, scope: 'gateway' },
      account: '周小舟',
    }),
  },
  {
    method: 'GET',
    path: '/qwenwork/credits/daily',
    handler: (req: MockRequest) => {
      const days = Number(req.query.get('days')) || 14
      const out = []
      for (let i = 1; i <= Math.min(days, 14); i++) {
        out.push({ day: new Date(NOW - i * DAY).toISOString().slice(0, 10), total: 2 + i, requests: 40 + i * 2, concurrent: 2 })
      }
      return { days, rows: out }
    },
  },
  {
    method: 'GET',
    path: '/qwenwork/credits/records',
    handler: (req: MockRequest) => {
      const limit = Number(req.query.get('limit')) || 100
      const rows = [
        { ts: NOW - 35 * MIN, req_id: 'qw-mock-1', account: '周小舟', account_id: 'qw_1', model: 'qwen/pro', ms: 2200, cost: 0.0025, exact: true },
        { ts: NOW - 2 * HOUR, req_id: 'qw-mock-2', account: '备用号', account_id: 'qw_2', model: 'qwen/flash', ms: 900, cost: 0, exact: true },
      ].slice(0, limit)
      return { limit, rows, window: { total: 0.0025, requests: rows.length } }
    },
  },
  {
    method: 'GET',
    path: '/qwenwork/model-overrides',
    handler: () => ({
      entries: QW_MODELS.map((m) => ({
        key: m.id, name: m.name, rate: m.rate, contextWindow: 131072, multimodal: false, enabled: true,
        provider: 'qwenwork', protocol: 'openai', reasoning: false, toolCall: true, disabled: false,
        contextOverride: null, visionOverride: null, reasoningOverride: null,
        effectiveContext: 131072, effectiveVision: false, effectiveReasoning: false, dirty: false,
      })),
      error: '',
    }),
  },
  {
    method: 'POST',
    path: '/qwenwork/model-overrides',
    handler: () => ({ ok: true }),
  },
  {
    method: 'DELETE',
    path: /^\/qwenwork\/model-overrides\/(.+)$/,
    handler: () => ({ ok: true }),
  },
  {
    method: 'POST',
    path: '/qwenwork/models/test',
    handler: (req: MockRequest) => ({
      ok: true,
      results: [{ model: (req.body || {})?.model || 'flash', tier: 'flash', label: 'Flash 可用', status: 200, message: 'ok', latencyMs: 420 }],
      error: '',
    }),
  },
  {
    method: 'POST',
    path: '/qwenwork/billing-check',
    handler: () => ({
      ok: true, model: 'qwen/pro', account: '周小舟', accountId: 'qw_1', expected: 1, billed: 1, ratio: 1,
      cost: 0.0025, pools: 'paid', tokens: { input: 1000, output: 500, total: 1500 },
      charged: [{ id: 'qw_1', delta: 0.0025 }], singleAccount: true, elapsedMs: 3100, error: '', note: '假数据',
    }),
  },
  {
    method: 'GET',
    path: '/qwenwork/account',
    handler: () => ({
      ok: true, error: '', file: '/mock/qwenwork/auth-v2.dat', fileStat: { size: 2048, mtime: NOW - 3 * DAY },
      machineId: 'mock-qw-machine',
      account: {
        id: 'qw_1', name: '周小舟', username: 'zhou@qwenwork.cn', email: 'zhou@example.com',
        tier: 'pro', planName: 'Pro 会员', planId: 'plan-pro', planSubscriptionActive: true, planNextDueDate: '2027-01-18',
        isBiz: false, orgName: null,
        entitlements: { pageQuota: 5000, monthRequests: 1000000, monthTraffic: '10 GB' },
      },
      token: {
        accessExpiresAt: NOW + 2 * HOUR, refreshExpiresAt: NOW + 8 * DAY,
        accessExpired: false, refreshExpired: false, refreshExpiringSoon: false,
      },
      ready: true,
      wasm: null,
    }),
  },
  {
    method: 'GET',
    path: '/qwenwork/accounts',
    handler: () => ({
      mode: 'multi',
      modeNote: '千问多账号池（自持凭证）',
      count: QW_ACCOUNTS.length,
      accounts: QW_ACCOUNTS.map((a) => ({
        id: a.id, name: a.name, username: a.username, email: a.email, tier: a.tier, planId: a.planId,
        expiresAt: NOW + 8 * DAY, refreshExpiresAt: NOW + 8 * DAY, refreshExpired: a.refreshExpired,
        refreshExpiringSoon: a.refreshExpiringSoon, acpMode: a.acpMode,
        enabled: true, preferred: a.id === 'qw_1', lastError: '', lastErrorAt: null,
        createdAt: NOW - 60 * DAY, daysAlive: 60, tokenRefresh: null, tokenFamily: 'job', refreshTail: '0123',
      })),
      summary: {
        total: QW_ACCOUNTS.length,
        active: QW_ACCOUNTS.length,
        expiringSoon: 1,
        totalCredits: 156.75,
        totalErrors: 0,
      },
      fefo: { at: NOW - 2 * MIN, fresh: true, accounts: QW_ACCOUNTS.length, windowDays: 30 },
      error: '',
    }),
  },
  {
    method: 'POST',
    path: '/qwenwork/login/start',
    handler: () => {
      const nonce = nextNonce('qw')
      loginSessions.set(nonce, { status: 'pending', region: 'cn', account: null })
      return { ok: true, url: `https://qwenwork.example/oauth?nonce=${nonce}`, nonce, region: 'cn', hint: '假数据' }
    },
  },
  {
    method: 'POST',
    path: '/qwenwork/login/poll',
    handler: (req: MockRequest) => {
      const nonce = (req.body || {}).nonce as string
      const s = loginSessions.get(nonce)
      if (!s) return { status: 'error', error: '会话不存在' }
      s.status = 'ok'
      return { status: 'ok', account: { ...QW_ACCOUNTS[0], expiresAt: NOW + 8 * DAY } }
    },
  },
  {
    method: 'POST',
    path: '/qwenwork/login/cancel',
    handler: (req: MockRequest) => {
      loginSessions.delete((req.body || {}).nonce as string)
      return { ok: true }
    },
  },
  {
    method: 'POST',
    path: '/qwenwork/accounts/import',
    handler: () => ({ ok: true, account: { ...QW_ACCOUNTS[0], id: `qw_${Date.now()}` } }),
  },
  {
    method: 'POST',
    path: /^\/qwenwork\/accounts\/([^/]+)\/rotate-fingerprint$/,
    handler: (req: MockRequest) => ({ ok: true, account: { ...QW_ACCOUNTS[0], id: req.match?.[1] } }),
  },
  {
    method: 'POST',
    path: '/qwenwork/accounts/refresh-phone',
    handler: () => ({ ok: true, results: [{ id: 'qw_1', name: '周小舟', ok: true, phone: '137****0001' }] }),
  },
  {
    method: 'PATCH',
    path: /^\/qwenwork\/accounts\/([^/]+)$/,
    handler: (req: MockRequest) => ({ ok: true, account: { ...QW_ACCOUNTS[0], id: req.match?.[1] } }),
  },
  {
    method: 'DELETE',
    path: /^\/qwenwork\/accounts\/([^/]+)$/,
    handler: () => ({ ok: true }),
  },

  // ================= WorkBuddy =================
  {
    method: 'GET',
    path: '/workbuddy/status',
    handler: (req: MockRequest) => {
      const rawRegion = regionOf(req)
      const region = rawRegion === 'intl' || rawRegion === 'global' ? 'global' : rawRegion === 'cn' ? 'cn' : ''
      const rows = rowsByRegion(WB_ACCOUNTS, region)
      return {
        ready: true,
        error: '',
        accounts: rows.length,
        region: '',
        mode: 'multi',
        modeNote: 'WorkBuddy 双区域（cn/global）',
        rows,
      }
    },
  },
  {
    method: 'GET',
    path: '/workbuddy/credits',
    handler: (req: MockRequest) => {
      const region = regionOf(req) === 'global' ? 'global' : regionOf(req) === 'intl' ? 'global' : ''
      const rows = wbCredits().filter((r) => !region || r.region === region)
      return {
        count: rows.length,
        region: '',
        rows,
        fefo: { at: NOW - 2 * MIN, fresh: true, accounts: rows.length, windowDays: 7 },
        error: '',
      }
    },
  },
  {
    method: 'GET',
    path: '/workbuddy/dashboard',
    handler: (req: MockRequest) => {
      const region = regionOf(req) === 'global' ? 'global' : regionOf(req) === 'intl' ? 'global' : ''
      const rows = WB_ACCOUNTS
        .filter((a) => !region || a.region === region)
        .map((a) => ({
          id: a.id, name: a.nickname, uid: a.uid, region: a.region, enabled: a.enabled,
          daysAlive: Math.round((NOW - (a.createdAt as number)) / DAY),
          expiresAt: a.expiresAt, refreshExpiresAt: a.refreshExpiresAt,
          refreshExpired: (a.refreshExpiresAt as number) < NOW,
          lastError: a.lastError, refreshTail: a.refreshTail,
        }))
      return {
        accounts: rows,
        summary: {
          total: rows.length,
          enabled: rows.filter((r) => r.enabled).length,
          errored: rows.filter((r) => r.lastError).length,
        },
        note: '假数据',
      }
    },
  },
  {
    method: 'GET',
    path: '/workbuddy/models',
    handler: (req: MockRequest) => {
      const region = regionOf(req) === 'global' ? 'global' : 'cn'
      return {
        models: WB_MODELS,
        total: WB_MODELS.length,
        region,
        error: '',
        fetchedAt: NOW,
        rateNote: '假数据',
      }
    },
  },
  {
    method: 'GET',
    path: '/workbuddy/busy',
    handler: (req: MockRequest) => {
      const region = regionOf(req) === 'global' ? 'global' : 'cn'
      return {
        ok: region === 'cn',
        region: region as 'cn' | 'global',
        models: WB_MODELS.map((m) => m.id),
        levels: { 'hy4flash-free': 'normal', 'glm-5.3': 'normal', 'deepseek-v4': 'congested' },
        crowded: ['deepseek-v4'],
        unsupported: region === 'global',
        guardEnabled: false,
        error: '',
        note: region === 'global' ? '国际版上游没有该接口（404），这是「查不到」不是故障。' : '假数据',
        at: NOW,
      }
    },
  },
  {
    method: 'GET',
    path: '/workbuddy/growth',
    handler: () => wbGrowth(),
  },
  {
    method: 'GET',
    path: '/workbuddy/usage-official',
    handler: () => ({
      ok: true,
      window_hours: 24,
      start: iso(NOW - 24 * HOUR),
      end: iso(NOW),
      totals: { requests: 180, credits: 12.4, creditsUnknown: 6, accounts: 1, active: 1, truncated: false },
      by_account: [{ id: 501, name: '小舟·国内主力', region: 'cn', requests: 180, creditsKnown: 12.4, creditsUnknown: 6, truncated: false }],
      by_model: [{ model: 'glm-5.3', requests: 96, credits: 9.6, creditsUnknown: 3 }],
      series: [{ day: '2026-12-18', requests: 180, credits: 12.4 }],
      errors: [],
      note: '假数据',
    }),
  },
  {
    method: 'GET',
    path: '/workbuddy/guard',
    handler: () => ({
      config: { enabled: false, threshold: 0.1, creditFloor: 0 },
      snapshot: { at: NOW - 30 * MIN, fresh: true, accounts: 3, ttlMs: 3600000 },
      poolFloor: 0,
      note: '假数据',
    }),
  },
  {
    method: 'PUT',
    path: '/workbuddy/guard',
    handler: (req: MockRequest) => ({
      ok: true,
      config: { enabled: (req.body || {})?.enabled !== false, threshold: (req.body || {})?.threshold || 0.1, creditFloor: (req.body || {})?.creditFloor ?? 0 },
    }),
  },
  {
    method: 'GET',
    path: '/workbuddy/restriction',
    handler: () => ({
      ok: true,
      at: NOW - 6 * HOUR,
      source: 'snapshot',
      config: { waveMin: 2, waveWindowMs: 60000, holdMs: 1800000, restrictedRotateMax: 3 },
      regions: { cn: { until: NOW + 2 * HOUR, remainingMs: 2 * HOUR } },
      events: { cn: [{ uid: 'wb_502', at: NOW - 6 * HOUR, agoMs: 6 * HOUR }] },
    }),
  },
  {
    method: 'PUT',
    path: '/workbuddy/restriction',
    handler: (req: MockRequest) => ({
      ok: true,
      config: {
        waveMin: (req.body || {})?.waveMin || 2,
        waveWindowSec: (req.body || {})?.waveWindowSec || 60,
        holdSeconds: (req.body || {})?.holdSeconds || 1800,
        restrictedRotateMax: (req.body || {})?.restrictedRotateMax || 3,
      },
    }),
  },
  {
    method: 'POST',
    path: '/workbuddy/restriction/clear',
    handler: () => ({ ok: true, region: 'cn', error: '' }),
  },
  {
    method: 'GET',
    path: '/workbuddy/autocheckin',
    handler: () => ({
      enabled: false,
      hour: 9,
      minute: 17,
      jitter_minutes: 5,
      include_intl: false,
      last: null,
    }),
  },
  {
    method: 'PUT',
    path: '/workbuddy/autocheckin',
    handler: (req: MockRequest) => ({
      ok: true,
      enabled: (req.body || {})?.enabled !== false,
      hour: (req.body || {})?.hour ?? 9,
      minute: (req.body || {})?.minute ?? 17,
      jitter_minutes: (req.body || {})?.jitter_minutes ?? 5,
      include_intl: (req.body || {})?.include_intl ?? false,
      last: null,
    }),
  },
  {
    method: 'POST',
    path: '/workbuddy/autocheckin/run',
    handler: () => ({ ok: true, started: true }),
  },
  {
    method: 'GET',
    path: '/workbuddy/balance-refresh',
    handler: () => ({
      enabled: false,
      hour: 2,
      minute: 30,
      interval_minutes: 60,
      last: null,
    }),
  },
  {
    method: 'PUT',
    path: '/workbuddy/balance-refresh',
    handler: (req: MockRequest) => ({
      ok: true,
      enabled: (req.body || {})?.enabled !== false,
      hour: (req.body || {})?.hour ?? 2,
      minute: (req.body || {})?.minute ?? 30,
      interval_minutes: (req.body || {})?.interval_minutes ?? 60,
      last: null,
    }),
  },
  {
    method: 'POST',
    path: '/workbuddy/balance-refresh/run',
    handler: () => ({ ok: true, started: true }),
  },
  {
    method: 'POST',
    path: '/workbuddy/tasks/sweep',
    handler: () => ({ ok: true, results: [{ ok: true, count: 3 }] }),
  },
  {
    method: 'POST',
    path: '/workbuddy/login/url',
    handler: (req: MockRequest) => ({
      ok: true,
      region: ((req.body || {})?.region as string) || 'cn',
      state: 'mock-wb-state',
      authUrl: 'https://workbuddy.example/oauth?mock=1',
    }),
  },
  {
    method: 'POST',
    path: '/workbuddy/login/poll',
    handler: (req: MockRequest) => {
      const s = loginSessions.get((req.body || {}).nonce as string)
      if (!s) return { status: 'pending' }
      s.status = 'ok'
      s.account = { ...WB_ACCOUNTS[0], expiresAt: NOW + 5 * DAY, refreshExpiresAt: NOW + 15 * DAY }
      return { status: 'ok', account: s.account }
    },
  },
  {
    method: 'POST',
    path: '/workbuddy/accounts/import',
    handler: () => ({ ok: true, account: { ...WB_ACCOUNTS[0], id: 599 } }),
  },
  {
    method: 'POST',
    path: '/workbuddy/accounts/import-client',
    handler: () => ({ ok: true, account: { ...WB_ACCOUNTS[0], id: 598 } }),
  },
  {
    method: 'PATCH',
    path: /^\/workbuddy\/accounts\/(\d+)$/,
    handler: (req: MockRequest) => ({ ok: true, account: { ...WB_ACCOUNTS[0], id: Number(req.match?.[1]), group: (req.body || {}).group || '' } }),
  },
  {
    method: 'DELETE',
    path: /^\/workbuddy\/accounts\/(\d+)$/,
    handler: () => ({ ok: true }),
  },
] satisfies MockRoute[]
