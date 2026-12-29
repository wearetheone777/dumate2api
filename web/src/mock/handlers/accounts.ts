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
    checkin: {
      last_at: NOW - 5 * HOUR, last_result: 'success', total_times: 32, sign_in_days: ['2026-12-17', '2026-12-16', '2026-12-15'], month_points: 150,
      ends: {
        web: { last_result: 'claimed', last_at: NOW - 5 * HOUR, total_times: 32, sign_in_days: ['2026-12-17', '2026-12-16', '2026-12-15'], month_points: 150 },
        pc: { last_result: 'done', last_at: NOW - 4 * HOUR, total_times: 21, sign_in_days: ['2026-12-17', '2026-12-16'], month_points: 300 },
      },
    },
    lottery: { remaining: 3, last_at: NOW - 6 * HOUR, last_result: 'none', my_prizes: [] },
    points: { left: 1234.56, total: 2000, used: 765.44 }, points_at: NOW - 3 * HOUR,
    cookie_len: 2048, cookie_summary: cookieSummary('0001'),
  },
  {
    id: 2, name: 'iMac-备用号', created_at: NOW - 45 * DAY, updated_at: NOW - 8 * HOUR, enabled: true,
    uid: 'mock-uid-0002', nickname: '阿舟', last_login_ok_at: NOW - 4 * DAY, last_error: '上游 429：请求过于频繁',
    proxy: '',
    checkin: {
      last_at: NOW - 6 * HOUR, last_result: 'success', total_times: 24, sign_in_days: ['2026-12-16'], month_points: 100,
      ends: {
        web: { last_result: 'claimed', last_at: NOW - 6 * HOUR, total_times: 24, sign_in_days: ['2026-12-16'], month_points: 100 },
        pc: { last_result: 'failed', last_at: NOW - 6 * HOUR, total_times: 15, sign_in_days: ['2026-12-15'], month_points: null },
      },
    },
    lottery: { remaining: 0, last_at: null, last_result: 'none', my_prizes: [] },
    points: { left: 0, total: 800, used: 800 }, points_at: NOW - 8 * HOUR,
    cookie_len: 1980, cookie_summary: cookieSummary('0002'),
  },
  {
    id: 3, name: LONG_NAME, created_at: NOW - 20 * DAY, updated_at: NOW - 30 * 60_000, enabled: false,
    uid: 'mock-uid-0003', nickname: '超长昵称', last_login_ok_at: NOW - 9 * DAY, last_error: '', proxy: '',
    checkin: {
      last_at: NOW - 10 * DAY, last_result: 'error', total_times: 8, sign_in_days: [], month_points: 20,
      ends: {
        web: { last_result: 'failed', last_at: NOW - 10 * DAY, total_times: 8, sign_in_days: [], month_points: 20 },
        pc: { last_result: 'failed', last_at: null, total_times: null, sign_in_days: [], month_points: null },
      },
    },
    lottery: { remaining: 1, last_at: null, last_result: 'none', my_prizes: [] },
    points: { left: 42, total: 60, used: 18 }, points_at: NOW - 10 * DAY,
    cookie_len: 1872, cookie_summary: cookieSummary('0003'),
  },
]

// 每日奖励今日入账流水（P47 mock：进页即有数据，能看出多账号标签形态）
let mockRewardRows: Array<{ account_id: number; account: string; kind: string; points: number | null; source: string; at: number }> = [
  { account_id: 1, account: '周小舟', kind: 'share', points: 10, source: 'claim', at: Date.now() - 3600_000 },
  { account_id: 3, account: '公司测试机-Win11', kind: 'newbie', points: null, source: 'completed-unconfirmed', at: Date.now() - 7200_000 },
]

let trashEntries = [
  { key: '2026-12-13-deleted-99', id: 99, name: '已删除测试号', deletedAt: NOW - 5 * DAY, expiresAt: NOW + 25 * DAY, expiresInDays: 25 },
]

function find(id: number) {
  return ACCOUNTS.find((a) => a.id === id)
}

// /web-accounts/points-all 的派生视图：按账号的余额拆成额度包并派生
// 来源 / 临期 / 已过期 / 每日发放（形状与 src/points-agg.js 的 aggregate 对齐）
function packagesOf(a: any) {
  const total = a.points?.total ?? 0
  const used = a.points?.used ?? 0
  if (!total) return []
  const now = Date.now()
  const giftTotal = total >= 1000 ? Math.min(500, Math.floor(total * 0.1)) : 0
  const giftUsed = Math.min(giftTotal, Math.floor(giftTotal * 0.2))
  const mainTotal = total - giftTotal
  const mainUsed = Math.min(Math.max(used - giftUsed, 0), mainTotal)
  const out: any[] = [
    {
      kind: 'subscription', package_type: 'professional_monthly', source: '专业版月度订阅',
      total: mainTotal, used: mainUsed, left: mainTotal - mainUsed,
      granted_at: now - 12 * DAY, expire_at: now + 18 * DAY, status: 'active',
    },
  ]
  if (giftTotal > 0) {
    out.push({
      kind: 'incremental', package_type: 'activity_gift', source: '双十一活动礼包（限时）',
      total: giftTotal, used: giftUsed, left: giftTotal - giftUsed,
      granted_at: now - 20 * DAY, expire_at: now + 36 * HOUR, status: 'expiring',
    })
  }
  return out
}

function derivePoints(pkgs: any[]) {
  const sources: any[] = []
  for (const p of pkgs) {
    let s = sources.find((x) => x.source === p.source)
    if (!s) {
      s = {
        source: p.source, count: 0, total: 0, used: 0, left: 0,
        first_at: p.granted_at, last_at: p.granted_at, active_days: 1,
        days_since_last: p.granted_at ? Math.floor((Date.now() - p.granted_at) / DAY) : null,
      }
      sources.push(s)
    }
    s.count++
    s.total += p.total
    s.used += p.used
    s.left += p.left
  }
  const daily_grant = pkgs
    .filter((p) => p.granted_at)
    .map((p) => ({
      day: new Date(p.granted_at).toISOString().slice(0, 10),
      granted: p.total, used: p.used, count: 1,
    }))
    .sort((x, y) => (x.day < y.day ? -1 : 1))
  return {
    packages: pkgs,
    expiring: pkgs.filter((p) => p.left > 0 && p.expire_at && p.expire_at > Date.now() && p.expire_at - Date.now() < 7 * DAY),
    expired_unused: pkgs.filter((p) => p.left > 0 && p.expire_at && p.expire_at < Date.now()),
    sources,
    daily_grant,
  }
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
      // 双端签到（2026-12-29 P45）：网页端 +200、PC 端 +300，各自独立结果
      return {
        id: a?.id ?? 0, name: a?.name ?? '', ok: true, already: false,
        web: { state: 'claimed', points: 200, error: '' },
        pc: { state: 'claimed', points: 300, error: '' },
      }
    },
  },
  {
    method: 'POST',
    path: '/web-accounts/checkin-all',
    handler: () => ({
      ok: true,
      results: ACCOUNTS.filter((a) => a.enabled).map((a) => ({
        id: a.id, name: a.name, ok: true, already: false,
        web: { state: 'claimed', points: 200, error: '' },
        pc: { state: 'claimed', points: 300, error: '' },
      })),
      total: ACCOUNTS.length, okCount: ACCOUNTS.filter((a) => a.enabled).length,
    }),
  },
  // ===== 每日奖励（2026-12-29 P47：分享广场 + 新手引导）=====
  {
    method: 'GET',
    path: '/web-accounts/rewards',
    handler: () => ({
      today: new Date().toISOString().slice(0, 10),
      kinds: ['share', 'newbie'],
      rows: mockRewardRows,
      note: '只列本系统成功领取并入账的奖励',
    }),
  },
  {
    method: 'POST',
    path: /^\/web-accounts\/(\d+)\/rewards$/,
    handler: (req: MockRequest) => {
      const a = find(Number(req.match?.[1]))
      const share = { kind: 'share', state: 'claimed', points: 10, points_confirmed: true, reward_count: 10, error: '' }
      // 新手引导停在偏好阶段：manual 不是失败，展示「需手动」
      const newbie = { kind: 'newbie', state: 'manual', points: null, points_confirmed: false, stage_before: 'not_started', stage_after: 'not_started', error: '需要先选择助手偏好（人设 / 风格 / 称呼 / 技能包），这是用户决定，网关不代为选择' }
      if (a) a.rewards = { last_at: Date.now(), last_result: 'ok', share, newbie }
      mockRewardRows = [{ account_id: a?.id ?? 0, account: a?.name ?? '', kind: 'share', points: 10, source: 'claim', at: Date.now() }]
      return { id: a?.id ?? 0, name: a?.name ?? '', ok: true, error: '', share, newbie }
    },
  },
  {
    method: 'POST',
    path: '/web-accounts/rewards-all',
    handler: () => ({
      results: ACCOUNTS.filter((a) => a.enabled).map((a) => ({
        id: a.id, name: a.name, ok: true, error: '',
        share: { kind: 'share', state: 'claimed', points: 10, points_confirmed: true, reward_count: 10, error: '' },
        newbie: { kind: 'newbie', state: 'manual', points: null, points_confirmed: false, stage_before: 'get_to_know', stage_after: 'get_to_know', error: '需要先选择助手偏好，网关不代为选择' },
      })),
      ok_count: ACCOUNTS.filter((a) => a.enabled).length,
      fail_count: 0,
      manual_count: ACCOUNTS.filter((a) => a.enabled).length,
    }),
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
    // 上传 auth.json 导入（P48）：形状按 api/webaccounts.ts 的 AuthUploadResult
    method: 'POST',
    path: '/accounts/import-auth',
    handler: () => ({
      ok: true, total: 1, created: 1, updated: 0, unchanged: 0, failed: 0,
      profiles: [{
        status: 'created', profile_id: 'mock-profile', uid: 'mock-uid-0001', name: ACCOUNTS[0].name,
        cookie_count: 6, skipped_domains: 0, expired_skipped: 0,
        account: { ...ACCOUNTS[0], id: Date.now() % 100000 },
      }],
      skipped_profiles: [],
    }),
  },
  {
    method: 'GET',
    path: '/accounts/desktop-sync',
    handler: () => ({
      ok: true, enabled: false, dir: '', effective_dir: 'C:\\mock\\qianfan-desktop-app',
      default_dir: 'C:\\mock\\qianfan-desktop-app', intervalMs: 300000, last: null, note: '假数据',
    }),
  },
  {
    method: 'POST',
    path: '/accounts/desktop-sync',
    handler: (req: MockRequest) => ({
      ok: true,
      enabled: !!(req.body || {}).enabled,
      dir: (req.body || {}).dir || '',
      effective_dir: (req.body || {}).dir || 'C:\\mock\\qianfan-desktop-app',
      intervalMs: 300000,
      last: null,
    }),
  },
  {
    method: 'POST',
    path: '/accounts/desktop-sync/run',
    handler: () => ({
      ok: true, at: Date.now(), mtimeMs: NOW, dir: 'C:\\mock\\qianfan-desktop-app',
      updated: 1, unchanged: 0, not_imported: 0, failed: 0, profiles: 1,
    }),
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

  {
    // 所有账号的积分明细（多账号总览 + 账号切换明细）。
    // 每个账号带完整派生视图，形状与 src/admin/routes/accounts.js 对齐。
    method: 'GET',
    path: '/web-accounts/points-all',
    handler: () => {
      const rows: any[] = ACCOUNTS.filter((a) => a.enabled).map((a) => {
        const base = { id: a.id, name: a.name, nickname: a.nickname || '' }
        if (a.last_error) {
          return { ...base, ok: false, error: a.last_error, expired: false }
        }
        const pkgs = packagesOf(a)
        return {
          ...base,
          ok: true,
          left: a.points?.left ?? null,
          total: a.points?.total ?? null,
          used: a.points?.used ?? null,
          subscribed: !!a.points?.left,
          throttled: false,
          cached: false,
          ...derivePoints(pkgs),
        }
      })
      const ok = rows.filter((r) => r.ok)
      const sumOf = (key: 'left' | 'total' | 'used') => {
        const vals = ok.map((r) => r[key]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
        return { sum: vals.reduce((s, v) => s + v, 0), known: vals.length }
      }
      const left = sumOf('left')
      const total = sumOf('total')
      const used = sumOf('used')
      return {
        accounts: rows,
        totals: {
          accounts: rows.length,
          ok_accounts: ok.length,
          left: left.sum,
          total: total.sum,
          used: used.sum,
          known_accounts: left.known,
          unknown_accounts: ok.length - left.known,
          partial: left.known !== ok.length,
        },
      }
    },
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
