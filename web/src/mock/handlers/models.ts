// web/src/mock/handlers/models.ts - 模型管理页（搭子映射表 / 模型信息 / 网关列表 / 路由组）
//
// 形状照搬 src/admin/routes/models.js、route-groups.js 与 src/admin/routes/dumate.js
// 的响应，字段与 api/models.ts、api/modelinfo.ts 的类型对齐。假数据里保留
// 「查不到的字段是 null」的形态（倍率 null、上下文 null），让空态/缺省态可验证。
import type { MockRoute, MockRequest } from '../types'

const NOW = Date.now()
const DAY = 86400000

const DM_UPSTREAM = ['model-text', 'glm-5', 'dm-auto-model/text.L0', 'dm-auto-model/text.L1', 'dm-auto-model/text.L2', 'qianfan/qwen3.5-35b-a3b']

const DM_ALIASES: Record<string, string> = {
  'claude-3-5-sonnet': 'model-text',
  'gpt-4o': 'glm-5',
  'deepseek-v3': 'model-text',
  'qwen3-max': 'glm-5',
  'glm-5-turbo': 'model-text',
}

// 云端目录（与 2026-12-16 真机同步结果同形：含 kimi-k31、不含 glm-53 等旧桌面条目）
const DM_CLOUD_UPSTREAM = [
  'kimi-k31', 'deepseek-v4.1-flash-low-latency', 'glm-5.2', 'qwen3.8-max', 'qwen3.5-35b-a3b',
  'claude-sonnet-4-5', 'gpt-5.1', 'o1-mini', 'o3-mini', 'deepseek-v4-pro',
]

const DM_CLOUD_ALIASES: Record<string, string> = {
  'kimi-k31': 'kimi-k31',
  'glm-52': 'glm-5.2',
}

let mapState: Record<string, unknown> = {
  aliases: DM_ALIASES,
  upstream_models: DM_UPSTREAM,
  exposed: DM_UPSTREAM,
  fallback: 'model-text',
  cloud_upstream: DM_CLOUD_UPSTREAM,
  cloud_aliases: DM_CLOUD_ALIASES,
}

/** 搭子模型信息行（dummy，展示用） */
function dmRow(name: string, opts: Partial<{ rate: number | null; ctx: number | null; max: number | null; cap: string; note: string }> = {}) {
  return {
    id: name,
    name,
    prefixed: name,
    channel: 'dumate',
    native: false,
    target: opts.note ? '' : name,
    rate: null,
    rateSource: null,
    rateUnit: null,
    rateUnitText: null,
    alsoKnownAs: [],
    backend: name,
    verified: false,
    availability: null,
    reasoningEfforts: name.startsWith('dm-auto-model/text.L') ? ['none', 'low', 'high'] : null,
    rateOriginal: null,
    rateDiscounted: null,
    memberDiscount: null,
    discountMatched: false,
    contextWindow: opts.ctx ?? null,
    contextWindowHard: null,
    contextHardSource: null,
    contextWindowMin: opts.ctx ?? null,
    contextSource: null,
    contextNote: null,
    maxTokens: opts.max ?? null,
    maxTokensSource: null,
    capability: 'chat',
    multimodal: name === 'model-text' ? false : true,
    visible: true,
    usage: '',
    isDefault: name === 'model-text',
    isNew: false,
    isBeta: false,
    isFree: false,
    note: opts.note || '',
    status: 'active',
    disabledReason: '',
    retiredCandidate: false,
    catalogSource: 'server',
  }
}

const DM_ROWS = [
  dmRow('model-text', { ctx: 1_048_576, max: 393_216, cap: 'deepseek-v4.1-flash-low-latency' }),
  dmRow('glm-5', { ctx: 1_048_576, max: 131_072, cap: 'glm-5.2' }),
  dmRow('dm-auto-model/text.L0', { ctx: 1_048_576, max: 393_216 }),
  dmRow('dm-auto-model/text.L1', { ctx: 2_000_000, max: 2_000_000 }),
  dmRow('dm-auto-model/text.L2', { ctx: 983_616, max: 131_072, cap: 'qwen3.8-max' }),
  dmRow('qianfan/qwen3.5-35b-a3b', { ctx: 32_768, max: 8_192, note: '千帆原生透传（唯一 JSON mode 入口）' }),
]

const QD_ROWS = [
  { ...dmRow('qoder/gfmodel'), channel: 'qoder', prefixed: 'qoder/gfmodel', rate: 0.1, rateSource: 'upstream', backend: 'gfmodel', isDefault: true, isFree: false, isReasoning: false },
  { ...dmRow('qoder/gmodel'), channel: 'qoder', prefixed: 'qoder/gmodel', rate: 1, rateSource: 'upstream', backend: 'gmodel', isReasoning: true },
]

const TW_ROWS = [
  { ...dmRow('glm-5.2'), channel: 'traework', prefixed: 'traework/glm-5.2', rate: 1, rateSource: 'upstream', isDefault: true },
  { ...dmRow('deepseek-flash'), channel: 'traework', prefixed: 'traework/deepseek-flash', rate: 0.2, rateSource: 'upstream', isNew: true },
]

const QW_ROWS = [
  { ...dmRow('pro'), channel: 'qwenwork', prefixed: 'qwen/pro', rate: 1, rateSource: 'upstream', isDefault: true },
  { ...dmRow('flash'), channel: 'qwenwork', prefixed: 'qwen/flash', rate: 0.1, rateSource: 'upstream', isFree: true },
]

function infoHandler(req: MockRequest) {
  const channel = req.query.get('channel') || ''
  const rows =
    channel === 'qoder' ? QD_ROWS :
    channel === 'traework' ? TW_ROWS :
    channel === 'qwenwork' ? QW_ROWS :
    channel === 'dumate' ? DM_ROWS : []
  return { channel, rows, error: '' }
}

export default [
  {
    method: 'GET',
    path: '/models/map',
    handler: () => ({
      ...(mapState as Record<string, unknown>),
      catalog: { source: 'server', asOf: new Date().toISOString(), count: DM_CLOUD_UPSTREAM.length },
      entries: DM_UPSTREAM.map((name) => ({
        name,
        target: DM_ALIASES[name] || name,
        upstream_native: DM_UPSTREAM.includes(name),
        exposed: DM_UPSTREAM.includes(name),
      })),
      defaults: {
        aliases: DM_ALIASES,
        upstream_models: DM_UPSTREAM,
        exposed: DM_UPSTREAM,
        cloud_upstream: DM_CLOUD_UPSTREAM,
        cloud_aliases: DM_CLOUD_ALIASES,
      },
      channels: [
        { id: 'dumate', label: '百度搭子', editable: true, prefix: 'dumate/', models: [] },
        { id: 'qwenwork', label: '千问办公', editable: false, prefix: 'qwen/', models: [] },
      ],
    }),
  },
  {
    method: 'POST',
    path: '/models/map',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as Record<string, unknown>
      mapState = { ...mapState, ...b }
      return { ok: true }
    },
  },
  {
    method: 'POST',
    path: '/models/map/reset',
    handler: () => {
      mapState = {
        aliases: DM_ALIASES,
        upstream_models: DM_UPSTREAM,
        exposed: DM_UPSTREAM,
        fallback: 'model-text',
        cloud_upstream: DM_CLOUD_UPSTREAM,
        cloud_aliases: DM_CLOUD_ALIASES,
      }
      return { ok: true }
    },
  },
  {
    method: 'GET',
    path: '/models/info',
    handler: (req: MockRequest) => infoHandler(req),
  },
  {
    method: 'GET',
    path: '/models/caps',
    handler: () => ({
      rows: [
        { model: 'model-text', cap: 393_216, source: 'learned', learned_at: NOW - 2 * DAY, expired: false },
        { model: 'glm-5', cap: 131_072, source: 'learned', learned_at: NOW - 5 * DAY, expired: false },
        { model: 'dm-auto-model/text.L2', cap: 131_072, source: 'learned', learned_at: NOW - 9 * DAY, expired: true },
        { model: 'qianfan/qwen3.5-35b-a3b', cap: null, source: null, learned_at: null, expired: false },
      ],
    }),
  },
  {
    method: 'GET',
    path: '/models/gateway-list',
    handler: () => ({
      object: 'list',
      via_key: 'mock-gateway-key',
      data: [
        { id: 'model-text', owned_by: 'dumate' },
        { id: 'glm-5', owned_by: 'dumate' },
        { id: 'dm-auto-model/text.L0', owned_by: 'dumate' },
        { id: 'qianfan/qwen3.5-35b-a3b', owned_by: 'dumate' },
      ],
    }),
  },
  {
    method: 'POST',
    path: '/models/probe',
    handler: (req: MockRequest) => {
      const models: string[] = ((req.body || {})?.models as string[]) || []
      return {
        upstream_port: 8980,
        results: models.map((m) => ({ model: m, ok: true, status: 200, error: '' })),
      }
    },
  },
  {
    method: 'GET',
    path: '/route-groups',
    handler: () => ({
      file: 'route-groups.json',
      groups: [
        {
          name: '通用',
          members: [
            { index: 1, model: 'glm-5', channel: 'dumate', target: 'glm-5', ok: true, reason: '', selected: true },
            { index: 2, model: 'qoder/gfmodel', channel: 'qoder', target: 'qoder/gfmodel', ok: true, reason: '', selected: false, skipped: false },
            { index: 3, model: 'qwen/pro', channel: 'qwenwork', target: 'qwen/pro', ok: true, reason: '', selected: false, skipped: false },
          ],
        },
      ],
      dropped: [{ name: '不存在的组', why: '不在清单里（group 字段匹配不到任何已定义组）' }],
    }),
  },
  {
    method: 'GET',
    path: '/dumate/billing-check',
    handler: (req: MockRequest) => {
      const model = req.query.get('model') || 'model-text'
      return {
        ok: true,
        model,
        mapped: model,
        account: '周小舟',
        expected: null,
        cost: 3.73,
        costState: 'ok',
        tokens: 12000,
        billed: 3.73,
        elapsedMs: 2100,
        note: '假数据：按网页余额前后差估算（积分/千 token）。',
      }
    },
  },
] satisfies MockRoute[]
