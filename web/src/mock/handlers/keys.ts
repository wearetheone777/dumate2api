// web/src/mock/handlers/keys.ts - API Key 管理（密钥列表 / 签发 / 编辑 / 删除 / IP 校验）
//
// 假数据是模块级内存表：页面上新建一把 key、启停或删除，紧接着的列表刷新
// 看到的就是这次动作的结果（与真实后端「改完落盘、列表读盘」的链路一致）。
// 每刷新一次页面就重置——dev 期间改代码会整页刷新，重置成固定那几把样本
// 正好让「默认形态」每次一致，不用先登录再清表。
import type { MockRoute, MockRequest } from '../types'
import { MockHttpError } from '../types'
import type { ApiKey } from '../../api/keys'

const NOW = Date.now()
const DAY = 86400000

const LONG_KEY_NAME =
  '生产环境专用密钥（长期维护·勿删·被多个服务引用）——名字故意写长，用来验证 Key 管理页表格在极端长度下不会撑破布局'

function mkUsage(requests: number, tokens: number, failed = 0) {
  return {
    requests,
    total_tokens: tokens,
    failed,
    last_at: NOW - 3 * 60_000,
    channels: {
      dumate: { requests: Math.round(requests * 0.7), total_tokens: Math.round(tokens * 0.65), failed: Math.round(failed * 0.7) },
      qwenwork: { requests: Math.round(requests * 0.3), total_tokens: Math.round(tokens * 0.35), failed: Math.round(failed * 0.3) },
    },
  }
}

const store: ApiKey[] = [
  {
    id: 1,
    name: 'claude-code-zhou',
    prefix: 'sk-dumate-1a2b3c4d',
    plain: 'sk-dumate-1a2b3c4d' + 'e5f6a7b8c9d0',
    created_at: NOW - 60 * DAY,
    expires_at: null,
    enabled: true,
    ip_allowlist: ['127.0.0.1'],
    model_allowlist: [],
    account_allowlist: [],
    channel: '',
    region: '',
    daily_limit: null,
    parent_id: null,
    parent_revoked: false,
    quota_today: { requests: 187, tokens: 2450000 },
    note: 'Claude Code 主用 key',
    usage: mkUsage(4821, 9102345, 12),
  },
  {
    id: 2,
    name: 'codex-cli-公司电脑',
    prefix: 'sk-dumate-5e6f7a8b',
    plain: 'sk-dumate-5e6f7a8b' + '1234567890abcd',
    created_at: NOW - 20 * DAY,
    expires_at: NOW + 40 * DAY,
    enabled: true,
    ip_allowlist: [],
    model_allowlist: ['glm-5', 'qoder/gfmodel'],
    account_allowlist: [],
    channel: 'qoder',
    region: 'cn',
    daily_limit: { requests: 1000 },
    parent_id: null,
    parent_revoked: false,
    quota_today: { requests: 312, tokens: 182000 },
    note: 'Codex 专用，限 Qoder 通道国内区',
    usage: mkUsage(1204, 1943320, 3),
  },
  {
    id: 3,
    name: LONG_KEY_NAME,
    prefix: 'sk-old-9f8e7d6c',
    plain: null, // 明文未存（启用前创建的旧 key）
    created_at: NOW - 90 * DAY,
    expires_at: NOW - 5 * DAY,
    enabled: true,
    ip_allowlist: ['127.0.0.1', '::1', '192.168.0.0/16'],
    model_allowlist: [],
    account_allowlist: [],
    channel: '',
    region: '',
    daily_limit: { requests: 2000, tokens: 10000000 },
    parent_id: null,
    parent_revoked: false,
    quota_today: { requests: 0, tokens: 0 },
    note: '旧 key，明文未存',
    usage: mkUsage(96, 132000, 0),
  },
  {
    id: 4,
    name: 'qwen-global-自动化',
    prefix: 'sk-qwen-intl-4a3b',
    plain: 'sk-qwen-intl-4a3b' + '2c1d0e9f8a7b',
    created_at: NOW - 8 * DAY,
    expires_at: null,
    enabled: false,
    ip_allowlist: [],
    model_allowlist: [],
    account_allowlist: [],
    channel: 'qwenwork',
    region: 'intl',
    daily_limit: null,
    parent_id: null,
    parent_revoked: false,
    quota_today: { requests: 0, tokens: 0 },
    note: '自动化临时停用',
    usage: mkUsage(244, 388112, 1),
  },
  {
    id: 5,
    name: '子Key-小明的平板',
    prefix: 'sk-dumate-0f9e8d7c',
    plain: 'sk-dumate-0f9e8d7c' + 'fedcba9876543210',
    created_at: NOW - 3 * DAY,
    expires_at: null,
    enabled: true,
    ip_allowlist: [],
    model_allowlist: [],
    account_allowlist: [],
    channel: '',
    region: '',
    daily_limit: null,
    parent_id: 1,
    parent_revoked: false,
    quota_today: { requests: 44, tokens: 51000 },
    note: '共享父 key 的子 key',
    usage: mkUsage(118, 202344, 0),
  },
]

let nextId = 6

function toPlain(k: ApiKey): ApiKey {
  return {
    ...k,
    usage: {
      ...k.usage,
      channels: k.usage?.channels ? { ...k.usage.channels } : k.usage?.channels,
    },
  }
}

/** 简单 CIDR 形状校验：够覆盖页面写错的常见形态，不做完整 IP 语义 */
function checkCidr(item: string) {
  const s = String(item || '').trim()
  if (!s) return { item: s, ok: false, reason: 'CIDR 不能为空' }
  const [addr, bitsRaw] = s.split('/')
  const bits = bitsRaw === undefined ? null : Number(bitsRaw)
  const isIPv4 = /^(\d{1,3}\.){3}\d{1,3}$/.test(addr)
  const isIPv6 = /^[0-9a-f:]+$/i.test(addr) && addr.includes(':')
  if (!isIPv4 && !isIPv6) return { item: s, ok: false, reason: `不是合法的 IP 或 CIDR：${s}` }
  if (bits !== null && (!Number.isInteger(bits) || bits < 0 || bits > 32)) {
    return { item: s, ok: false, reason: `CIDR 前缀位数必须在 0–32（IPv4）：${s}` }
  }
  if (bits !== null && bits > 32) return { item: s, ok: false, reason: `CIDR 前缀位数非法：${s}` }
  return { item: s, ok: true }
}

export default [
  {
    method: 'POST',
    path: '/keys/check-ip',
    handler: (req: MockRequest) => {
      const items = Array.isArray((req.body || {}).items) ? ((req.body || {}).items as string[]) : []
      return { results: items.map((i) => checkCidr(i)) }
    },
  },
  {
    method: 'GET',
    path: '/keys',
    handler: (req: MockRequest) => {
      const ch = req.query.get('channel') || ''
      const list = store.filter((k) => !ch || !k.channel || k.channel === ch)
      return {
        keys: list.map(toPlain),
        channel: ch,
        require_key: true,
        gateway_online: true,
        days: 30,
      }
    },
  },
  {
    method: 'POST',
    path: '/keys',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as Record<string, unknown>
      if (!String(b.name || '').trim()) throw new MockHttpError(400, { error: '名称不能只有空白' })
      const id = nextId++
      const token = `sk-dumate-${id.toString(16)}${Math.floor(Math.random() * 0xffffffff).toString(16)}`
      const created: ApiKey = {
        id,
        name: String(b.name).trim(),
        prefix: token.slice(0, 12),
        plain: token,
        created_at: Date.now(),
        expires_at: (b.expires_at as number) || null,
        enabled: b.enabled !== false,
        ip_allowlist: Array.isArray(b.ip_allowlist) ? (b.ip_allowlist as string[]) : [],
        model_allowlist: Array.isArray(b.model_allowlist) ? (b.model_allowlist as string[]) : [],
        account_allowlist: Array.isArray(b.account_allowlist) ? (b.account_allowlist as string[]) : [],
        channel: (b.channel as ApiKey['channel']) || '',
        region: (b.region as ApiKey['region']) || '',
        daily_limit: (b.daily_limit as ApiKey['daily_limit']) || null,
        parent_id: (b.parent_id as number) ?? null,
        parent_revoked: false,
        quota_today: { requests: 0, tokens: 0 },
        note: String(b.note || ''),
        usage: mkUsage(0, 0, 0),
      }
      store.unshift(created)
      return { key: { ...created }, token }
    },
  },
  {
    method: 'PATCH',
    path: /^\/keys\/(\d+)$/,
    handler: (req: MockRequest) => {
      const id = Number(req.match?.[1])
      const k = store.find((x) => x.id === id)
      if (!k) throw new MockHttpError(404, { error: 'key 不存在' })
      const b = (req.body || {}) as Record<string, unknown>
      if ('enabled' in b) k.enabled = b.enabled !== false
      if (b.name != null) k.name = String(b.name).trim()
      if (b.ip_allowlist != null) k.ip_allowlist = b.ip_allowlist as string[]
      if (b.model_allowlist != null) k.model_allowlist = b.model_allowlist as string[]
      if (b.account_allowlist != null) k.account_allowlist = b.account_allowlist as string[]
      if (b.channel != null) k.channel = (b.channel as ApiKey['channel'])
      if (b.region != null) k.region = (b.region as ApiKey['region'])
      if (b.expires_at != null) k.expires_at = (b.expires_at as number) || null
      if (b.note != null) k.note = String(b.note)
      return { ...k }
    },
  },
  {
    method: 'DELETE',
    path: /^\/keys\/(\d+)$/,
    handler: (req: MockRequest) => {
      const id = Number(req.match?.[1])
      const idx = store.findIndex((x) => x.id === id)
      if (idx < 0) throw new MockHttpError(404, { error: 'key 不存在' })
      store.splice(idx, 1)
      return { ok: true }
    },
  },
] satisfies MockRoute[]
