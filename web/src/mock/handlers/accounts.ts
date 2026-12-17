// web/src/mock/handlers/accounts.ts - 搭子网页账号管理（WebAccountsView）+ 回收站 + 账号搬移
//
// 覆盖账号列表 / 池状态 / 任务 / 登录 / 签到抽奖 / 单号状态与回收站等
// 读写接口的最小闭环：内存表在会话内保持，增删改后列表刷新能看到结果。
import type { MockRoute, MockRequest } from '../types'

const NOW = Date.now()
const DAY = 86400000
const HOUR = 60 * 60_000

function cookieSummary(seed: string) {
  return { has_bduss: true, has_stoken: true, has_ptoken: true, bduss_tail: seed.slice(-6), baiduid: 'mock-' + seed.slice(0, 8) }
}

const LONG_NAME = '一个名字特别特别长的网页账号昵称，用来压测小计签、账号筛选下拉与表格账号列在窄屏下的换行和截断'

// 内存账号表：字段形状按 api/webaccounts.ts 的 WebAccount 对齐；null 表示「没有这个读数」
const ACCOUNTS: any[] = [
  {
    id: 1, name: '周小舟', created_at: NOW - 60 * DAY, updated_at: NOW - 3 * HOUR, enabled: true,
    uid: 'mock-uid-0001', nickname: '小舟', last_login_ok_at: NOW - 2 * DAY, last_error: '', proxy: '',
    checkin: { last_at: NOW - 5 * HOUR, last_result: 'success', total_times: 32, sign_in_days: ['2026-12-17', '2026-12-16', '2026-12-15'], month_points: 150 },
    lottery: { remaining: 3, last_at: NOW - 6 * HOUR, last_result: 'none', my_prizes: [] },
    points: { left: 1234.56, total: 2000, used: 765.44 }, points_at: NOW - 3 * HOUR,
    cookie_len: 2048, cookie_summary: cookieSummary('0001'),
  },
  {
    id: 2, name: 'iMac-备用号', created_at: NOW - 45 * DAY, updated_at: NOW - 8 * HOUR, enabled: true,
    uid: 'mock-uid-0002', nickname: '阿舟', last_login_ok_at: NOW - 4 * DAY, last_error: '上游 429：请求过于频繁',
    proxy: '',
    checkin: { last_at: NOW - 6 * HOUR, last_result: 'success', total_times: 24, sign_in_days: ['2026-12-16'], month_points: 100 },
    lottery: { remaining: 0, last_at: null, last_result: 'none', my_prizes: [] },
    points: { left: 0, total: 800, used: 800 }, points_at: NOW - 8 * HOUR,
    cookie_len: 1980, cookie_summary: cookieSummary('0002'),
  },
  {
    id: 3, name: LONG_NAME, created_at: NOW - 20 * DAY, updated_at: NOW - 30 * 60_000, enabled: false,
    uid: 'mock-uid-0003', nickname: '超长昵称', last_login_ok_at: NOW - 9 * DAY, last_error: '', proxy: '',
    checkin: { last_at: NOW - 10 * DAY, last_result: 'error', total_times: 8, sign_in_days: [], month_points: 20 },
    lottery: { remaining: 1, last_at: null, last_result: 'none', my_prizes: [] },
    points: { left: 42, total: 60, used: 18 }, points_at: NOW - 10 * DAY,
    cookie_len: 1872, cookie_summary: cookieSummary('0003'),
  },
]

let trashEntries = [
  { key: '2026-12-13-deleted-99', id: 99, name: '已删除测试号', deletedAt: NOW - 5 * DAY, expiresAt: NOW + 25 * DAY, expiresInDays: 25 },
]

function find(id: number) {
  return ACCOUNTS.find((a) => a.id === id)
}

function statusOf(a: { id: number; name: string; enabled: boolean; checkin: any; lottery: any; points: any }) {
  return {
    id: a.id,
    name: a.name,
    expired: false,
    checkin: { has_issued: true, total_times: a.checkin.total_times, sign_in_days: a.checkin.sign_in_days, month_points: a.checkin.month_points },
    lottery: { remaining_draws: a.lottery.remaining, prizes: [], my_prizes: a.lottery.my_prizes, winning_records: [] },
    points: { left: a.points?.left, total: a.points?.total, used: a.points?.used, subscribed: false, throttled: false, packages: [] },
    tasks: [{ task_type: 'checkin', status: 'ok', detail: '今日已签到' }],
  }
}

export default [
  // ===== 账号列表 / 增删改 =====
  {
    method: 'GET',
    path: '/web-accounts',
    handler: () => ({
      accounts: ACCOUNTS.map((a) => ({ ...a })),
      login_url: 'https://dumate.example/login?mock=1',
      tasks: [{ task_type: 'checkin', name: '自动签到' }, { task_type: 'balance', name: '余额刷新' }],
    }),
  },
  {
    method: 'POST',
    path: '/web-accounts',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as Record<string, unknown>
      const id = (ACCOUNTS.reduce((m, a) => Math.max(m, a.id), 0) + 1)
      const acc = {
        id,
        name: String(b.name || `账号 ${id}`),
        created_at: Date.now(), updated_at: Date.now(),
        enabled: true, uid: `mock-uid-${String(id).padStart(4, '0')}`, nickname: '',
        last_login_ok_at: null, last_error: '', proxy: '',
        checkin: { last_at: null, last_result: '', total_times: 0, sign_in_days: [], month_points: null },
        lottery: { remaining: 3, last_at: null, last_result: '', my_prizes: [] },
        points: null, points_at: null,
        cookie_len: 0, cookie_summary: cookieSummary(String(id)),
      }
      ACCOUNTS.push(acc)
      return { ok: true, account: acc }
    },
  },
  {
    method: 'PATCH',
    path: /^\/web-accounts\/(\d+)$/,
    handler: (req: MockRequest) => {
      const a = find(Number(req.match?.[1]))
      if (!a) return { ok: false, error: '账号不存在' }
      const b = (req.body || {}) as Record<string, unknown>
      if (b.enabled !== undefined) a.enabled = b.enabled !== false
      if (b.proxy !== undefined) a.proxy = String(b.proxy || '')
      a.updated_at = Date.now()
      return { ok: true, account: a }
    },
  },
  {
    method: 'DELETE',
    path: /^\/web-accounts\/(\d+)$/,
    handler: (req: MockRequest) => {
      const id = Number(req.match?.[1])
      const idx = ACCOUNTS.findIndex((a) => a.id === id)
      if (idx < 0) return { ok: false, error: '账号不存在' }
      trashEntries.unshift({ key: `${new Date().toISOString().slice(0, 10)}-deleted-${id}`, id, name: ACCOUNTS[idx].name, deletedAt: Date.now(), expiresAt: Date.now() + 30 * DAY, expiresInDays: 30 })
      ACCOUNTS.splice(idx, 1)
      return { ok: true }
    },
  },
  {
    method: 'GET',
    path: /^\/web-accounts\/(\d+)\/status$/,
    handler: (req: MockRequest) => {
      const a = find(Number(req.match?.[1]))
      return a ? statusOf(a) : { ok: false, error: '账号不存在' }
    },
  },
  {
    method: 'POST',
    path: /^\/web-accounts\/(\d+)\/checkin$/,
    handler: (req: MockRequest) => {
      const a = find(Number(req.match?.[1]))
      const gained = a?.points ? 50 : 50
      return { id: a?.id ?? 0, name: a?.name ?? '', ok: true, already: false, gained }
    },
  },
  {
    method: 'POST',
    path: '/web-accounts/checkin-all',
    handler: () => ({ ok: true, results: ACCOUNTS.filter((a) => a.enabled).map((a) => ({ id: a.id, name: a.name, ok: true, already: false, gained: 50 })), total: ACCOUNTS.length, okCount: ACCOUNTS.filter((a) => a.enabled).length }),
  },
  {
    method: 'POST',
    path: /^\/web-accounts\/(\d+)\/draw$/,
    handler: (req: MockRequest) => {
      const a = find(Number(req.match?.[1]))
      const prize = ['谢谢参与', '50 积分', '200 积分'][Math.floor(Math.random() * 3)]
      return { id: a?.id ?? 0, name: a?.name ?? '', ok: true, prize, remaining: Math.max(0, (a?.lottery.remaining ?? 0) - 1) }
    },
  },
  {
    method: 'POST',
    path: '/web-accounts/draw-all',
    handler: () => ({ ok: true, results: ACCOUNTS.filter((a) => a.enabled && a.lottery.remaining > 0).map((a) => ({ id: a.id, name: a.name, ok: true, prize: '谢谢参与' })), total: 0, okCount: 0 }),
  },
  {
    method: 'GET',
    path: '/web-accounts/pool',
    handler: () => ({
      gateway_port: 9080,
      gateway_online: true,
      health: {
        accounts_total: ACCOUNTS.filter((a) => a.enabled).length,
        accounts_ready: ACCOUNTS.filter((a) => a.enabled).length,
        accounts: ACCOUNTS.map((a) => ({ name: a.name, enabled: a.enabled, cooling: false, token_expires_in_s: a.enabled ? 7200 : null })),
      },
      accounts: ACCOUNTS.map((a) => ({ id: a.id, name: a.name, nickname: a.nickname, enabled: a.enabled, last_error: a.last_error, points: a.points?.left ?? null, checkin_result: a.checkin.last_result })),
    }),
  },
  {
    method: 'GET',
    path: '/web-accounts/tasks',
    handler: () => ({
      accounts: ACCOUNTS.map((a) => ({ id: a.id, name: a.name, enabled: a.enabled })),
      auto_types: ['checkin', 'balance'],
      not_automatable: { 'probe': '需人工确认' },
    }),
  },
  {
    method: 'GET',
    path: '/web-accounts/tasks/schedule',
    handler: () => ({ enabled: false, minutes: 10, hour: 9, minute: 17 }),
  },
  {
    method: 'POST',
    path: '/web-accounts/tasks/schedule',
    handler: (req: MockRequest) => ({
      ...(req.body || {}),
      minutes: (req.body || {})?.minutes ?? 10,
    }),
  },
  {
    method: 'POST',
    path: '/web-accounts/tasks/run',
    handler: () => ({ ok: true, tasks: [{ type: 'checkin', status: 'ok' }] }),
  },
  {
    method: 'GET',
    path: '/web-accounts/login-url',
    handler: () => ({ url: 'https://dumate.example/login?mock=1', steps: ['打开链接', '登录百度账号', '回填 cookie'], note: '假数据：点「完成」即可。' }),
  },
  {
    method: 'POST',
    path: '/web-accounts/login/start',
    handler: () => ({ ok: true, session: `mock-${Date.now()}`, status: 'waiting', url: 'https://dumate.example/login?mock=1', steps: ['打开链接', '登录'], note: '假数据' }),
  },
  {
    method: 'GET',
    path: '/web-accounts/login/poll',
    handler: () => ({ status: 'ok', account: { ...ACCOUNTS[0], id: Date.now() % 100000 , last_login_ok_at: Date.now() } }),
  },
  {
    method: 'POST',
    path: '/web-accounts/login/cancel',
    handler: () => ({ ok: true }),
  },
  {
    method: 'POST',
    path: '/web-accounts/verify',
    handler: () => ({ ok: true, summary: { cookie_len: 2048, has_bduss: true, has_stoken: true, has_ptoken: true } }),
  },
  {
    method: 'POST',
    path: '/web-accounts/import-desktop',
    handler: () => ({ ok: true, imported: 1, skipped: 0, account: { ...ACCOUNTS[0], id: Date.now() % 100000 } }),
  },
  {
    method: 'GET',
    path: /^\/web-accounts\/(\d+)\/rate-limit$/,
    handler: () => ({
      ok: true,
      rate: { '9080/v1/chat/completions': { limit: 60, remaining: 42, reset_at: Date.now() + 60_000 } },
      note: '假数据',
    }),
  },
  {
    method: 'POST',
    path: /^\/web-accounts\/(\d+)\/probe-model$/,
    handler: () => ({ ok: true, results: [{ model: 'model-text', ok: true, status: 200, error: '' }] }),
  },

  // ===== 回收站（通道 dumate，挂载点与账号路由一致） =====
  {
    method: 'GET',
    path: '/web-accounts/trash',
    handler: () => ({ ok: true, corrupt: false, retentionDays: 30, maxEntries: 200, entries: trashEntries.map((e) => ({ ...e })) }),
  },
  {
    method: 'POST',
    path: /^\/web-accounts\/trash\/(.+)\/restore$/,
    handler: (req: MockRequest) => {
      const idx = trashEntries.findIndex((e) => e.key === req.match?.[1])
      if (idx < 0) return { ok: false, error: '回收站里没有这条记录' }
      trashEntries.splice(idx, 1)
      return { ok: true, name: '已恢复的账号' }
    },
  },
  {
    method: 'DELETE',
    path: /^\/web-accounts\/trash\/(.+)$/,
    handler: (req: MockRequest) => {
      trashEntries = trashEntries.filter((e) => e.key !== req.match?.[1])
      return { ok: true }
    },
  },
  {
    method: 'POST',
    path: '/web-accounts/trash/clear',
    handler: () => {
      const n = trashEntries.length
      trashEntries = []
      return { ok: true, removed: n }
    },
  },

  // ===== 账号搬移（AccountTransferCard） =====
  {
    method: 'GET',
    path: '/account-transfer/fields',
    handler: () => ({
      channels: [
        {
          channel: 'dumate', label: '百度搭子',
          fields: ['bduss', 'stoken', 'ptoken', 'baiduid', 'nickname', 'uid', 'cookie'],
          required: ['bduss'],
        },
        {
          channel: 'qoder', label: 'Qoder',
          fields: ['refresh_token', 'access_token', 'nickname', 'uid', 'region'],
          required: ['refresh_token'],
        },
      ],
      excluded: ['proxy', 'last_error', 'points'],
      excludedNote: '出站代理与本地状态不搬：由目标端自己重填/重算。',
    }),
  },
  {
    method: 'GET',
    path: '/account-transfer/summary',
    handler: () => ({
      channels: [
        { channel: 'dumate', label: '百度搭子', total: ACCOUNTS.length },
        { channel: 'qoder', label: 'Qoder', total: 3 },
      ],
    }),
  },
] satisfies MockRoute[]
