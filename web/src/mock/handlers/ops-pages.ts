// web/src/mock/handlers/ops-pages.ts - 运维/配置类页面的假数据
//
// 覆盖数据管理（备份与还原 / 存储管理）、接入配置、cc-switch、媒体与搜索、
// 账户管理（auth users / audit / 系统热配置）、登录态（/account）、
// 会话浏览器（/dumate/*）与四通道回收站。形状按 web/src/api/*.ts 的类型对齐，
// 假数据里保留负例（不存在文件、敏感分区、损坏/受保护条目）让空态可验证。
import type { MockRoute, MockRequest } from '../types'
import { MockHttpError } from '../types'

const NOW = Date.now()
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

// ---------------------------------------------------------------------------
// 系统热配置 / 通道风控 / 运维动作
// ---------------------------------------------------------------------------

let liveCfg = {
  recordClientInfo: true,
  hiddenModels: [] as string[],
  softCooldownMs: 0,
  reqlogRetention: { days: 0, maxLines: 0 },
  // 与后端 livecfg.json 同键：GET /system/config 与 PUT 的回显都要带它，
  // 否则「保存后接口返回的 config 里没有 throttle」会被读成没写进去
  throttle: {} as Record<string, Record<string, number>>,
  throttleMaxMs: 0,
  imageBudget: { maxBytes: 0, maxTotalBytes: 0, maxEdge: 0 },
}

// 通道清单与 src/channels.def.json 同序；knobs 是**该通道支持的旋钮**
// （P1-1：`retryMax` 是播报修复重试，只有走 channel-pool 的直连通道有这概念，
// 搭子走 web-pool 完全不经过它，所以不支持）。mock 必须跟着后端形状走，
// 否则开发者模式下看不见「不支持」这一格该怎么渲染。
const KNOB_LABELS: Record<string, string> = {
  inflightMax: '在途并发帽（每账号）',
  minIntervalMs: '账号最小间隔（ms）',
  retryMax: '短故障重试次数',
}
const ALL_KNOBS = ['inflightMax', 'minIntervalMs', 'retryMax']
const KNOB_HINTS: Record<string, string> = {
  dumate: '搭子走网页凭证池：间隔只约束新会话首轮，换号重试不受限；本通道无短故障重试（链路里没有播报修复）',
}
const KNOB_FALLBACK: Record<string, number> = { inflightMax: 4, minIntervalMs: 0, retryMax: 1 }
const THROTTLE_CHANNELS = [
  { channel: 'dumate', label: '百度搭子', knobs: ['inflightMax', 'minIntervalMs'] },
  { channel: 'qwenwork', label: '千问办公', knobs: ALL_KNOBS },
  { channel: 'traework', label: 'TRAE Work', knobs: ALL_KNOBS },
  { channel: 'qoder', label: 'Qoder', knobs: ALL_KNOBS },
  { channel: 'workbuddy', label: 'WorkBuddy', knobs: ALL_KNOBS },
]

let throttlePanel: Record<string, Record<string, number | null>> = {}
let throttleMaxMsPanel = 0
let imagePanel = { maxBytes: 0, maxTotalBytes: 0, maxEdge: 0 }
let imageCache = { entries: 18, bytes: 2_621_440, cap: 33_554_432, hits: 64, misses: 9 }

function knobOf(channel: string, knob: string, fallback: number) {
  const supported = (THROTTLE_CHANNELS.find((c) => c.channel === channel)?.knobs || []).includes(knob)
  if (!supported) {
    // 后端对不支持的组合给 source:'unsupported' 且 envValue:null（不消费的变量
    // 不报值，否则界面显示「env=5」是假事实），effective 也必须是 null——
    // 给个兜底数字等于宣称「4 在生效」。
    return {
      name: knob, supported: false,
      panel: null, envValue: null,
      env: `DUMATE_${channel.toUpperCase()}_${knob === 'retryMax' ? 'REPAIR_RETRY' : knob.toUpperCase()}`,
      source: 'unsupported' as const,
      value: null,
      fallback,
      effective: null,
    }
  }
  const envName = knob === 'inflightMax'
    ? `DUMATE_${channel.toUpperCase()}_INFLIGHT_MAX`
    : knob === 'minIntervalMs'
      ? `DUMATE_${channel.toUpperCase()}_MIN_INTERVAL_MS`
      : `DUMATE_${channel.toUpperCase()}_REPAIR_RETRY`
  const panel = throttlePanel[channel]?.[knob] ?? null
  const zeroMatters = knob !== 'inflightMax'
  const usePanel = panel != null && (panel > 0 || zeroMatters)
  return {
    name: knob, supported: true,
    panel,
    envValue: null,
    env: envName,
    source: usePanel ? ('panel' as const) : ('default' as const),
    value: usePanel ? panel : null,
    fallback,
    effective: usePanel && panel != null ? panel : fallback,
  }
}

function throttleSnapshot() {
  return {
    ok: true,
    file: '/mock/data/livecfg.json',
    throttleMaxMs: {
      value: Math.max(1000, throttleMaxMsPanel || 600000),
      source: throttleMaxMsPanel > 0 ? 'panel' : 'default',
      panel: throttleMaxMsPanel,
      envValue: null,
    },
    throttleMaxMsEnv: 'DUMATE_THROTTLE_MAX_MS',
    fallback: { inflightMax: 4, minIntervalMs: 0, retryMax: 1 },
    knobs: ALL_KNOBS,
    knobLabels: KNOB_LABELS,
    knobHint: KNOB_HINTS,
    channels: THROTTLE_CHANNELS.map((c) => {
      // 三键全给（不支持的走 unsupported 分支），数组顺序 = 顶层 knobs
      const list = ALL_KNOBS.map((k) => knobOf(c.channel, k, KNOB_FALLBACK[k]))
      return {
        channel: c.channel,
        label: c.label,
        hint: KNOB_HINTS[c.channel] || '',
        knobs: list,
        byName: Object.fromEntries(list.map((k) => [k.name, k])),
      }
    }),
    imageBudget: {
      maxBytes: imagePanel.maxBytes,
      maxTotalBytes: imagePanel.maxTotalBytes,
      maxEdge: imagePanel.maxEdge,
      source: {
        maxBytes: imagePanel.maxBytes > 0 ? 'panel' : 'default',
        maxTotalBytes: imagePanel.maxTotalBytes > 0 ? 'panel' : 'default',
        maxEdge: imagePanel.maxEdge > 0 ? 'panel' : 'default',
      },
      panel: { ...imagePanel },
      env: {
        maxBytes: 'DUMATE_IMAGE_MAX_MB',
        maxTotalBytes: 'DUMATE_IMAGE_MAX_TOTAL_MB',
        maxEdge: 'DUMATE_IMAGE_MAX_EDGE',
      },
      cache: { ...imageCache },
    },
  }
}

// ---------------------------------------------------------------------------
// 存储管理
// ---------------------------------------------------------------------------

const STORAGE_CATS = [
  { id: 'credentials', label: '凭证', deletable: false },
  { id: 'config', label: '配置与运行态', deletable: false },
  { id: 'logs', label: '流水与日志', deletable: true },
  { id: 'cache', label: '缓存（可再生）', deletable: true },
  { id: 'other', label: '未识别（一律保护）', deletable: false },
]

let storageRows = [
  { name: 'web-accounts.json', bytes: 8192, files: 1, mtimeMs: NOW - 2 * HOUR, isDir: false, category: 'credentials', deletable: false, note: '搭子网页账号（cookie 明文）' },
  { name: 'keys.json', bytes: 2048, files: 1, mtimeMs: NOW - 5 * DAY, isDir: false, category: 'credentials', deletable: false, note: 'API Key（明文）' },
  { name: 'livecfg.json', bytes: 512, files: 1, mtimeMs: NOW - 30 * MIN, isDir: false, category: 'config', deletable: false, note: '面板热配置' },
  { name: 'pool-state.json', bytes: 4096, files: 1, mtimeMs: NOW - 10 * MIN, isDir: false, category: 'config', deletable: false, note: '账号池运行态（冷却/熔断/限流）' },
  { name: 'requests.jsonl', bytes: 18_432_000, files: 1, mtimeMs: NOW - 20_000, isDir: false, category: 'logs', deletable: true, note: '网关埋点（32MB 自动轮转；删除后统计从零累积）' },
  { name: 'qwenwork-credits.jsonl', bytes: 2_048_000, files: 1, mtimeMs: NOW - 40_000, isDir: false, category: 'logs', deletable: true, note: '千问积分归因（删除后归因历史清零）' },
  { name: 'expiring-snapshot.json', bytes: 1024, files: 1, mtimeMs: NOW - HOUR, isDir: false, category: 'cache', deletable: true, note: '临期积分快照（管理端 /credits 刷新重建）' },
  { name: 'dumate-caps.json', bytes: 768, files: 1, mtimeMs: NOW - 2 * DAY, isDir: false, category: 'cache', deletable: true, note: 'max_tokens 上限自学习（撞 400 重建）' },
  { name: 'browser-profile', bytes: 52_428_800, files: 120, mtimeMs: NOW - 3 * DAY, isDir: true, category: 'credentials', deletable: false, note: '浏览器登录器 profile（含登录态）' },
  { name: 'unknown-notes.txt', bytes: 300, files: 1, mtimeMs: NOW - 9 * DAY, isDir: false, category: 'other', deletable: false, note: '未识别文件（保护）' },
] as Array<{ name: string; bytes: number; files: number; mtimeMs: number | null; isDir: boolean; category: string; deletable: boolean; note: string }>

let scanCached = false

function storageSnapshot(cached: boolean) {
  const categories = STORAGE_CATS.map((c) => {
    const rows = storageRows.filter((r) => r.category === c.id)
    return {
      ...c,
      bytes: rows.reduce((s, r) => s + r.bytes, 0),
      files: rows.reduce((s, r) => s + r.files, 0),
      count: rows.length,
    }
  })
  return {
    ok: true,
    generatedAt: NOW,
    dataDir: '/mock/data',
    ttlMs: 60000,
    cached,
    totals: {
      bytes: storageRows.reduce((s, r) => s + r.bytes, 0),
      files: storageRows.reduce((s, r) => s + r.files, 0),
    },
    deletableBytes: storageRows.filter((r) => r.deletable).reduce((s, r) => s + r.bytes, 0),
    categories,
    files: [...storageRows].sort((a, b) => b.bytes - a.bytes),
    warnings: [
      '流水与日志删除后从零重新累积，其中积分归因/余额曲线的历史不可恢复——预览里逐项确认。',
      '凭证与配置在这里永远只读；删账号去「账号管理」，删配置去对应设置页。',
      '未识别的文件/目录一律保护，不提供删除。',
    ],
  }
}

// ---------------------------------------------------------------------------
// 备份分区表
// ---------------------------------------------------------------------------

const BACKUP_SECTIONS = [
  { id: 'accounts-workbuddy', label: 'WorkBuddy 账号', kind: 'accounts', sensitive: false, exists: true, count: 3, updatedAt: NOW - 6 * HOUR },
  { id: 'accounts-qoder', label: 'Qoder 账号', kind: 'accounts', sensitive: false, exists: true, count: 2, updatedAt: NOW - 12 * HOUR },
  { id: 'accounts-traework', label: 'TRAE Work 账号', kind: 'accounts', sensitive: false, exists: true, count: 3, updatedAt: NOW - DAY },
  { id: 'accounts-qwenwork', label: '千问办公账号', kind: 'accounts', sensitive: false, exists: true, count: 2, updatedAt: NOW - 2 * DAY },
  { id: 'accounts-web', label: '搭子网页账号', kind: 'accounts', sensitive: false, exists: true, count: 3, updatedAt: NOW - 3 * HOUR },
  { id: 'model-map', label: '模型映射', kind: 'object', sensitive: false, exists: true, count: 4, updatedAt: NOW - 4 * DAY },
  { id: 'livecfg', label: '热配置（风控/图片预算等）', kind: 'object', sensitive: false, exists: true, count: 5, updatedAt: NOW - 30 * MIN },
  { id: 'runtime-traework', label: 'TRAE 运行期配置', kind: 'object', sensitive: false, exists: false, count: 0, updatedAt: null },
  { id: 'runtime-qoder', label: 'Qoder 运行期配置', kind: 'object', sensitive: false, exists: false, count: 0, updatedAt: null },
  { id: 'runtime-workbuddy', label: 'WorkBuddy 运行期配置', kind: 'object', sensitive: false, exists: true, count: 2, updatedAt: NOW - 2 * HOUR },
  { id: 'model-rules', label: 'WorkBuddy 模型规则', kind: 'object', sensitive: false, exists: true, count: 2, updatedAt: NOW - DAY },
  { id: 'auto-checkin', label: '自动签到/任务配置', kind: 'object', sensitive: false, exists: true, count: 3, updatedAt: NOW - 5 * DAY },
  { id: 'task-scheduler', label: '任务轮询配置', kind: 'object', sensitive: false, exists: false, count: 0, updatedAt: null },
  { id: 'keys', label: 'API Key（明文）', kind: 'object', sensitive: true, exists: true, count: 3, updatedAt: NOW - 6 * DAY },
  { id: 'admin-users', label: '管理端账户（口令哈希）', kind: 'object', sensitive: true, exists: true, count: 2, updatedAt: NOW - 20 * DAY },
] as Array<{ id: string; label: string; kind: 'accounts' | 'object'; sensitive: boolean; exists: boolean; count: number; updatedAt: number | null }>

// ---------------------------------------------------------------------------
// 接入配置 / cc-switch
// ---------------------------------------------------------------------------

let setupClients = [
  { id: 'claude-code', name: 'Claude Code', configPath: '~/.claude/settings.json', configExists: true, configured: true, baseUrl: 'http://127.0.0.1:9080', detail: '已指向本网关' },
  { id: 'codex', name: 'Codex CLI', configPath: '~/.codex/config.toml', configExists: true, configured: false, detail: 'config.toml 存在但没有本网关的 provider' },
  { id: 'cc-switch', name: 'cc-switch', configPath: '~/.cc-switch/cc-switch.db', configExists: true, configured: false, detail: '写入走管理端「cc-switch」专用端点（deep link / 直写库），这里只报状态' },
]

const CC_MODELS = [
  { id: 'model-text', prefixed: 'model-text', name: 'model-text', rate: 0.1, contextWindow: 1_048_576, contextWindowMin: 32_768, contextSource: 'measured', maxTokens: 393_216, maxTokensSource: 'upstream', picked: true },
  { id: 'glm-5', prefixed: 'glm-5', name: 'glm-5', rate: 0.2, contextWindow: 1_048_576, contextWindowMin: null, contextSource: 'upstream', maxTokens: 131_072, maxTokensSource: 'upstream', picked: true },
  { id: 'dm-auto-model/text.L0', prefixed: 'dm-auto-model/text.L0', name: '自动档 L0', rate: 0.3, contextWindow: 1_048_576, contextWindowMin: null, contextSource: 'upstream', maxTokens: 393_216, maxTokensSource: 'upstream', picked: true },
  { id: 'dm-auto-model/text.L2', prefixed: 'dm-auto-model/text.L2', name: '自动档 L2', rate: 0.5, contextWindow: 983_616, contextWindowMin: null, contextSource: 'upstream', maxTokens: 131_072, maxTokensSource: 'upstream', picked: true },
  { id: 'dm-auto-model/text.L1', prefixed: 'dm-auto-model/text.L1', name: '自动档 L1', rate: 0.8, contextWindow: 2_000_000, contextWindowMin: null, contextSource: 'upstream', maxTokens: 2_000_000, maxTokensSource: 'upstream', picked: false },
]

function ccPreview(req: MockRequest) {
  const channel = req.query.get('channel') || 'dumate'
  const app = req.query.get('app') || 'claude'
  const modelsParam = req.query.get('models') || ''
  const pickedIds = modelsParam ? modelsParam.split(',').filter(Boolean) : CC_MODELS.filter((m) => m.picked).map((m) => m.id)
  const tiers = CC_MODELS.filter((m) => pickedIds.includes(m.id)).slice(0, 4)
  const derived = {
    context_window: 32768,
    context_source: 'measured',
    context_owner: tiers[0]?.id || 'model-text',
    context_note: '实测区间 32768~1048576，取保守下界',
    compact_limit: 27853,
    max_output: 131072,
    max_output_source: 'upstream',
    max_output_owner: 'glm-5',
    rule: '上下文 = 所选模型的最小值（带实测区间时取下界）；压缩线 = 上下文的 85%；输出上限 = 所选模型的最小值',
    notes: ['model-text：实测区间 32768~1048576，取保守下界'],
  }
  const gateway = 'http://127.0.0.1:9080'
  return {
    ok: true,
    channel,
    channel_label: channel === 'qoder' ? 'Qoder' : channel === 'traework' ? 'TRAE Work' : channel === 'workbuddy' ? 'WorkBuddy' : channel === 'qwenwork' ? '千问办公' : '百度搭子',
    app,
    gateway,
    deeplink: `ccswitch://v1/import?provider=dumate2api-${channel}&app=${app}`,
    deeplink_limitation: app === 'codex' ? 'Codex 走 deep link 带不进上下文窗口与模型目录，建议用「直接写入」' : null,
    all_models: CC_MODELS.map((m) => ({ ...m, picked: pickedIds.includes(m.id) })),
    tiers: tiers.map((m, i) => ({ ...m, tier: ['OPUS', 'SONNET', 'HAIKU', 'FABLE'][i] || `TIER${i}` })),
    derived,
    claude_env: {
      ANTHROPIC_BASE_URL: gateway,
      ANTHROPIC_AUTH_TOKEN: '<YOUR_API_KEY>',
      ANTHROPIC_API_KEY: '<YOUR_API_KEY>',
      ANTHROPIC_MODEL: tiers[0]?.prefixed || '',
      ANTHROPIC_DEFAULT_OPUS_MODEL: tiers[0]?.prefixed || '',
      ANTHROPIC_DEFAULT_SONNET_MODEL: tiers[1]?.prefixed || '',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '32768',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '27853',
    },
    codex_config: `model_provider = "dumate2api-${channel}"\nmodel = "${tiers[0]?.prefixed || ''}"\nmodel_context_window = 32768\nmodel_auto_compact_token_limit = 27853\n\n[model_providers.dumate2api-${channel}]\nname = "网关 (dumate2api)"\nbase_url = "${gateway}/v1"\nwire_api = "responses"\nrequires_openai_auth = true\nexperimental_bearer_token = "<YOUR_API_KEY>"`,
    codex_catalog: tiers.map((m) => ({ model: m.prefixed, displayName: m.name, contextWindow: m.contextWindow, maxContextWindow: m.contextWindow, effectiveContextWindowPercent: 85 })),
    warnings: ['上下文来源是「本项目实测」，不是上游下发——切模型前先确认', 'model-text：实测区间 32768~1048576，取保守下界'],
  }
}

// ---------------------------------------------------------------------------
// 媒体与搜索
// ---------------------------------------------------------------------------

const TINY_SVG = 'data:image/svg+xml;utf8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#0e7490"/><text x="50%" y="50%" fill="#fff" font-size="20" text-anchor="middle" dy=".3em">mock image</text></svg>',
)
const SILENT_WAV = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQAAAAA='

// ---------------------------------------------------------------------------
// 账户管理（管理端用户 + 审计）
// ---------------------------------------------------------------------------

const adminUsers = [
  { username: 'admin', role: 'admin', created_at: NOW - 90 * DAY },
  { username: 'viewer', role: 'viewer', created_at: NOW - 30 * DAY },
]

const auditRows = [
  { ts: NOW - 5 * MIN, actor: 'admin', action: 'login', target: '', detail: 'ip=127.0.0.1' },
  { ts: NOW - 20 * MIN, actor: 'admin', action: 'key_create', target: 'claude-code-zhou', detail: '' },
  { ts: NOW - HOUR, actor: 'admin', action: 'backup_export', target: 'accounts-web,model-map', detail: '脱敏' },
  { ts: NOW - 2 * HOUR, actor: 'admin', action: 'storage_cleanup', target: '', detail: '2 个文件 / 1048576 字节' },
  { ts: NOW - 3 * HOUR, actor: 'viewer', action: 'login_failed', target: 'viewer', detail: 'ip=10.0.0.8' },
  { ts: NOW - 5 * HOUR, actor: 'admin', action: 'qoder_runtime_config', target: '', detail: '{"timeouts":{"firstByteMs":60000}}' },
  { ts: NOW - DAY, actor: 'admin', action: 'workbuddy_rule_upsert', target: 'r1', detail: 'deny 贵模型禁用' },
]

// ---------------------------------------------------------------------------
// 会话浏览器（搭子网页端只读查询）
// ---------------------------------------------------------------------------

const DUMATE_SESSIONS = [
  {
    id: 'sess-mock-001', title: '重构前端巡检脚本', directory: '/mock/workspace/sessions/sess-mock-001',
    projectId: 'proj-1', slug: 'refactor-audit', type: 'main', source: 'web', execEnv: 'local',
    autoModelLevel: 'L0', isPinned: true, isSubagent: false,
    created: NOW - 3 * DAY, updated: NOW - 40 * MIN,
    summary: { additions: 128, deletions: 42, files: 6 },
  },
  {
    id: 'sess-mock-002', title: '一个标题特别特别长的会话，用来验证表格列省略与展开行在窄屏下的表现', directory: '/mock/workspace/sessions/sess-mock-002',
    projectId: 'proj-2', slug: 'long-title-session', type: 'main', source: 'desktop', execEnv: 'local',
    autoModelLevel: 'L2', isPinned: false, isSubagent: true,
    created: NOW - 10 * DAY, updated: NOW - 2 * DAY,
    summary: null,
  },
]

const DUMATE_CONNECTORS = [
  { id: 'conn-1', code: 'mcp-fetch', name: 'Fetch MCP', remark: '抓取网页内容', source: 'official', connectionStatus: 'connected', enabled: true, transProtocol: 'stdio', serverUrl: 'https://example.com/mcp/fetch', icon: null },
]

const DUMATE_TEMPLATES = [
  { id: 'tpl-1', code: 'mcp-fetch', name: 'Fetch', remark: '抓取网页内容', source: 'official', connectionStatus: '', enabled: null, transProtocol: 'stdio', serverUrl: 'https://example.com/mcp/fetch', icon: null },
  { id: 'tpl-2', code: 'mcp-github', name: 'GitHub', remark: '需要 oauth2 授权', source: 'official', connectionStatus: '', enabled: null, transProtocol: 'sse', serverUrl: 'https://example.com/mcp/github', icon: null },
  { id: 'tpl-3', code: 'mcp-notion', name: 'Notion', remark: '访问知识库', source: 'official', connectionStatus: '', enabled: null, transProtocol: 'http', serverUrl: 'https://example.com/mcp/notion', icon: null },
]

const LOCAL_ENTRIES = [
  { name: 'outline.md', is_dir: false, readable: true, size: 2048, mtime: NOW - 2 * HOUR },
  { name: 'chapter-01.md', is_dir: false, readable: true, size: 8192, mtime: NOW - 3 * HOUR },
  { name: 'notes', is_dir: true, readable: false, size: 0, mtime: NOW - DAY },
  { name: 'image.bin', is_dir: false, readable: false, size: 120000, mtime: NOW - DAY },
]

// ---------------------------------------------------------------------------
// 登录态（/account，搭子客户端只读）
// ---------------------------------------------------------------------------

const ACCOUNT_DATA = {
  install: {
    dir: null,
    platform_note: '桌面客户端（DuMate.exe / 桌面后端链路）仅支持 Windows；macOS / Linux 请使用网页凭证链路',
    checks: [],
  },
  version: { file_version: '2.4.1', product_version: '2.4.1.0', company: 'Baidu' },
  login: {
    ok: true,
    file: '/mock/appdata/qianfan-desktop-app/auth.json',
    file_stat: { size: 4096, mtime: NOW - 3 * HOUR },
    has_top_level_cookies: true,
    cookie_key_present: true,
    active_provider: 'baidu',
    accounts: [
      { name: '周扬', user_id: 'uid-mock-0001', account_id: 'acct-0001', login_type: 'baidu', last_login: NOW - 3 * HOUR, age_days: 0, active: true, has_credentials: true, state: 'active' },
      { name: '备用账号', user_id: 'uid-mock-0002', account_id: 'acct-0002', login_type: 'baidu', last_login: NOW - 45 * DAY, age_days: 45, active: false, has_credentials: false, state: 'stale' },
    ],
  },
  processes: [
    { pid: 22104, name: 'dumate-main-server.exe', port: 8980, managed_by_proxy: true },
  ],
  upstream: { port: 8980, managed_port: 8980, is_managed: true },
  readonly_note: '本页只读取客户端状态，不修改登录态或客户端文件',
}

// ---------------------------------------------------------------------------
// 四通道回收站（qwenwork/traework/qoder/workbuddy；搭子走 /web-accounts/trash）
// ---------------------------------------------------------------------------

const CH_TRASH: Record<string, Array<{ key: string; id: number; name: string; deletedAt: number; expiresAt: number; expiresInDays: number }>> = {
  qwenwork: [{ key: 'qw-del-1', id: 9, name: '已删除的千问号', deletedAt: NOW - 3 * DAY, expiresAt: NOW + 27 * DAY, expiresInDays: 27 }],
  traework: [{ key: 'tw-del-1', id: 9, name: '已删除的 TRAE 号', deletedAt: NOW - 8 * DAY, expiresAt: NOW + 22 * DAY, expiresInDays: 22 }],
  qoder: [],
  workbuddy: [{ key: 'wb-del-1', id: 9, name: '已删除的 WorkBuddy 号', deletedAt: NOW - 1 * DAY, expiresAt: NOW + 29 * DAY, expiresInDays: 29 }],
}

const trashChannelRoutes: MockRoute[] = (Object.keys(CH_TRASH) as Array<keyof typeof CH_TRASH>).flatMap((ch) => [
  {
    method: 'GET',
    path: `/${ch}/trash`,
    handler: () => ({ ok: true, corrupt: false, retentionDays: 30, maxEntries: 200, entries: CH_TRASH[ch].map((e) => ({ ...e })) }),
  },
  {
    method: 'POST',
    path: new RegExp(`^/${ch}/trash/(.+)/restore$`),
    handler: (req: MockRequest) => {
      const key = decodeURIComponent(req.match?.[1] || '')
      const idx = CH_TRASH[ch].findIndex((e) => e.key === key)
      if (idx < 0) return { ok: false, error: '回收站里没有这条记录' }
      const [row] = CH_TRASH[ch].splice(idx, 1)
      return { ok: true, name: row.name }
    },
  },
  {
    method: 'DELETE',
    path: new RegExp(`^/${ch}/trash/(.+)$`),
    handler: (req: MockRequest) => {
      const key = decodeURIComponent(req.match?.[1] || '')
      CH_TRASH[ch] = CH_TRASH[ch].filter((e) => e.key !== key)
      return { ok: true }
    },
  },
  {
    method: 'POST',
    path: `/${ch}/trash/clear`,
    handler: () => {
      const n = CH_TRASH[ch].length
      CH_TRASH[ch] = []
      return { ok: true, removed: n }
    },
  },
])

// 运行日志（进程 console 缓冲 + SSE）：与真实 /api/admin/logs 同形状，
// 让 dev:mock 下 /ops?tab=logs 也能看到三频道、级别/关键字筛选与跟随切换
const LOG_TEMPLATES: Array<{ ch: 'chat' | 'task' | 'sys'; level: 'log' | 'warn' | 'error'; text: string }> = [
  { ch: 'chat', level: 'log', text: 'POST /v1/chat/completions 200 1843ms model=model-text in=8123 out=1902' },
  { ch: 'chat', level: 'warn', text: '上游 429：请求过于频繁，已切到备用账号 搭子-小号②（3/5）' },
  { ch: 'chat', level: 'error', text: '上游 502 Bad Gateway：dumate 网关在 30.0s 内没有返回首帧，已 failover' },
  { ch: 'task', level: 'log', text: '自动签到：账号「这是一个特别特别长的昵称用来测试日志换行与省略号是否正常工作的小号」签到成功，积分 +50，当前余额 12,345' },
  { ch: 'task', level: 'warn', text: '余额刷新跳过：账号 搭子-测试⑨ 处于冷却期（剩余 4 分 12 秒），下一次自动重试在 03:15:00 🕒' },
  { ch: 'sys', level: 'log', text: '服务器已启动：网关 9080，管理端 9081，通道 dumate（国内版）' },
  { ch: 'sys', level: 'warn', text: '检测到 livecfg.json 在运行期被外部修改，已热加载 3 个字段（throttle.qoder.maxConcurrency 等）' },
]
const LOG_ROWS = LOG_TEMPLATES.map((t, i) => ({
  seq: 1000 + i,
  ts: NOW - (LOG_TEMPLATES.length - i) * 60_000,
  level: t.level,
  ch: t.ch,
  text: `[${new Date(NOW - (LOG_TEMPLATES.length - i) * 60_000).toISOString()}] ${t.text}`,
}))

function filterLogs(req: MockRequest) {
  const level = String(req.query.get('level') || '')
  const ch = String(req.query.get('channel') || '')
  const kw = String(req.query.get('keyword') || '').toLowerCase()
  return LOG_ROWS.filter((r) =>
    (!level || r.level === level) &&
    (!ch || r.ch === ch) &&
    (!kw || r.text.toLowerCase().includes(kw)))
}

export default [
  { method: 'GET', path: '/logs', handler: (req: MockRequest) => ({
      rows: filterLogs(req),
      total: LOG_ROWS.length,
      byChannel: { chat: LOG_ROWS.filter((r) => r.ch === 'chat').length, task: LOG_ROWS.filter((r) => r.ch === 'task').length, sys: LOG_ROWS.filter((r) => r.ch === 'sys').length },
      capacity: 500,
    }) },
  // ================= 系统热配置 / 风控 / 运维动作 =================
  {
    method: 'GET',
    path: '/system/config',
    handler: () => ({ ok: true, file: '/mock/data/livecfg.json', fields: Object.keys(liveCfg), config: { ...liveCfg } }),
  },
  {
    method: 'PUT',
    path: '/system/config',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as Record<string, unknown>
      if ('recordClientInfo' in b) liveCfg.recordClientInfo = b.recordClientInfo === true
      if (Array.isArray(b.hiddenModels)) liveCfg.hiddenModels = (b.hiddenModels as unknown[]).map(String)
      if (b.softCooldownMs != null) liveCfg.softCooldownMs = Number(b.softCooldownMs) || 0
      if (b.reqlogRetention && typeof b.reqlogRetention === 'object') {
        const r = b.reqlogRetention as { days?: number; maxLines?: number }
        liveCfg.reqlogRetention = { days: Number(r.days) || 0, maxLines: Number(r.maxLines) || 0 }
      }
      // throttle 面板值（P1-1）：原来这个分支整个缺失——`throttlePanel` 声明了
      // 却从没被写入，于是 mock 里改风控参数「保存成功」但值永远回落到默认，
      // 而真实后端是保存即生效。mock 与后端行为相反时，开发者模式就是误导源。
      if (b.throttle && typeof b.throttle === 'object') {
        const patch = b.throttle as Record<string, Record<string, number | null> | null>
        for (const [ch, row] of Object.entries(patch)) {
          if (row === null) {
            delete throttlePanel[ch]
            continue
          }
          const def = THROTTLE_CHANNELS.find((c) => c.channel === ch)
          if (!def) continue
          const cell = { ...(throttlePanel[ch] || {}) }
          for (const [k, v] of Object.entries(row)) {
            if (!def.knobs.includes(k)) continue  // 不支持的旋钮丢弃（后端 strict 会 400）
            if (v === null) delete cell[k]
            else cell[k] = Number(v) || 0
          }
          throttlePanel[ch] = cell
        }
        liveCfg.throttle = JSON.parse(JSON.stringify(throttlePanel))
      }
      return { ok: true, config: JSON.parse(JSON.stringify(liveCfg)) }
    },
  },
  {
    method: 'GET',
    path: '/system/dumate-version',
    handler: () => ({ ok: true, version: null, hint: '注册表查询失败或未安装（5 秒超时也可能只是机器忙）' }),
  },
  {
    method: 'GET',
    path: '/system/throttle',
    handler: () => throttleSnapshot(),
  },
  {
    method: 'POST',
    path: '/system/image-cache/clear',
    handler: () => {
      const before = { ...imageCache }
      imageCache = { ...imageCache, entries: 0, bytes: 0, hits: 0, misses: 0 }
      return { ok: true, cleared: before.entries, before }
    },
  },
  {
    method: 'POST',
    path: '/system/pool-revive-all',
    handler: () => ({ ok: true, revived: 2, sick: 2, detail: [{ id: 'qoder:301', uid: '301' }, { id: 'traework:102', uid: '102' }] }),
  },
  {
    method: 'POST',
    path: '/system/pool-revive',
    handler: (req: MockRequest) => {
      const ch = String((req.body || {}).channel || '')
      // 搭子账号在池里是**裸数字 uid**（不带 `dumate:` 前缀），其余四通道是
      // `<channel>:<id>`——真实后端按这个差别分两套匹配并回 scope 字段，
      // mock 要跟着，否则界面看不到「为什么这里只复位了 2 个」
      const webPool = ch === 'dumate'
      return {
        ok: true, channel: ch, label: ch ? ch : '全部通道',
        scope: !ch ? 'all' : (webPool ? 'web-pool' : `prefix:${ch}:`),
        revived: webPool ? 2 : 1, sick: webPool ? 2 : 1, total: webPool ? 2 : 3,
        detail: webPool ? [{ id: 1, uid: '1' }, { id: 2, uid: '2' }] : [{ id: `${ch}:1`, uid: '1' }],
      }
    },
  },
  {
    method: 'POST',
    path: '/system/upstream-relaunch',
    handler: () => ({ ok: true, action: 'already_running', detail: '8980 已在监听，未动它' }),
  },
  {
    method: 'POST',
    path: '/system/backup',
    handler: () => ({
      exported_at: new Date(NOW).toISOString(),
      note: 'keys.json 含 API key 明文与 admin-users.json 含密码哈希——备份文件请按敏感凭据保管；账本（jsonl）请直接拷贝 data/ 目录',
      config: {
        'model-map.json': { aliases: {}, fallback: 'model-text' },
        'livecfg.json': liveCfg,
        'keys.json': { keys: [] },
        'admin-users.json': { admin: { username: 'admin', role: 'admin' } },
      },
      ledgers: { 'requests.jsonl': 1284, 'qwenwork-credits.jsonl': 96 },
    }),
  },
  {
    method: 'POST',
    path: '/system/restore',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { config?: Record<string, unknown> }
      if (!b.config || typeof b.config !== 'object') {
        throw new MockHttpError(400, { ok: false, error: '缺少 config 对象' })
      }
      const names = Object.keys(b.config)
      if (!names.length) throw new MockHttpError(400, { ok: false, error: 'config 里没有可恢复的配置文件' })
      return { ok: true, restored: names, backup: 'config-backup-mock.json', at: Date.now(), note: '已恢复配置类文件；账本 jsonl 与账号凭证不在恢复范围，需整目录拷贝。其他进程按 mtime 热读，无需重启。' }
    },
  },

  // ================= 管理端账户 + 审计 =================
  {
    method: 'GET',
    path: '/auth/users',
    handler: () => ({ users: adminUsers.map((u) => ({ ...u })), me: 'admin' }),
  },
  {
    method: 'POST',
    path: '/auth/users',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { username?: string; password?: string; role?: string }
      const username = String(b.username || '').trim()
      if (!/^[a-zA-Z0-9_-]{2,32}$/.test(username)) throw new MockHttpError(400, { error: '用户名须为 2-32 位字母/数字/下划线/连字符' })
      if (String(b.password || '').length < 8) throw new MockHttpError(400, { error: '密码至少 8 位' })
      if (adminUsers.some((u) => u.username === username)) throw new MockHttpError(400, { error: `用户 ${username} 已存在` })
      const role = b.role === 'admin' ? 'admin' : 'viewer'
      adminUsers.push({ username, role, created_at: Date.now() })
      return { username, role }
    },
  },
  {
    method: 'PATCH',
    path: /^\/auth\/users\/([^/]+)$/,
    handler: (req: MockRequest) => {
      const target = decodeURIComponent(req.match?.[1] || '')
      const u = adminUsers.find((x) => x.username === target)
      if (!u) throw new MockHttpError(404, { error: '用户不存在' })
      const b = (req.body || {}) as { password?: string; role?: string }
      if (b.password !== undefined && String(b.password).length < 8) throw new MockHttpError(400, { error: '密码至少 8 位' })
      if (b.role !== undefined) {
        if (b.role !== 'admin' && b.role !== 'viewer') throw new MockHttpError(400, { error: 'role 只能是 admin / viewer' })
        if (b.role === 'viewer' && u.role === 'admin' && adminUsers.filter((x) => x.role === 'admin').length <= 1) {
          throw new MockHttpError(400, { error: '不能降级最后一个管理员：先创建另一个 admin' })
        }
        u.role = b.role
      }
      return { username: target, role: u.role }
    },
  },
  {
    method: 'DELETE',
    path: /^\/auth\/users\/([^/]+)$/,
    handler: (req: MockRequest) => {
      const target = decodeURIComponent(req.match?.[1] || '')
      if (target === 'admin') throw new MockHttpError(400, { error: '不能删除当前登录的账户' })
      const idx = adminUsers.findIndex((x) => x.username === target)
      if (idx < 0) throw new MockHttpError(404, { error: '用户不存在' })
      if (adminUsers[idx].role === 'admin' && adminUsers.filter((x) => x.role === 'admin').length <= 1) {
        throw new MockHttpError(400, { error: '不能删除最后一个管理员' })
      }
      adminUsers.splice(idx, 1)
      return { ok: true }
    },
  },
  {
    method: 'GET',
    path: '/auth/audit',
    handler: (req: MockRequest) => {
      const limit = Math.min(1000, Math.max(1, Number(req.query.get('limit')) || 200))
      const action = (req.query.get('action') || '').trim()
      const actor = (req.query.get('actor') || '').trim()
      const actions = [...new Set(auditRows.map((r) => r.action))].sort()
      let rows = [...auditRows].reverse()
      if (action) rows = rows.filter((r) => r.action === action)
      if (actor) rows = rows.filter((r) => r.actor === actor)
      const total = rows.length
      return { ok: true, rows: rows.slice(0, limit), actions, total }
    },
  },

  // ================= 存储管理 =================
  {
    method: 'GET',
    path: '/storage/scan',
    handler: (req: MockRequest) => {
      const refresh = req.query.get('refresh') === '1'
      const cached = !refresh && scanCached
      scanCached = true
      return storageSnapshot(cached)
    },
  },
  {
    method: 'POST',
    path: '/storage/cleanup/preview',
    handler: (req: MockRequest) => {
      const names = Array.isArray((req.body || {}).names) ? ((req.body || {}).names as unknown[]).map(String) : []
      const items: Array<{ name: string; bytes: number; category: string; note: string }> = []
      const refused: Array<{ name: string; reason: string }> = []
      for (const n of names) {
        const row = storageRows.find((r) => r.name === n)
        if (!row) { refused.push({ name: n, reason: '文件不存在' }); continue }
        if (row.isDir) { refused.push({ name: n, reason: '只允许删除普通文件（目录不删）' }); continue }
        if (!row.deletable) { refused.push({ name: n, reason: `「${n}」属于受保护类别（${row.category}），不提供删除` }); continue }
        items.push({ name: row.name, bytes: row.bytes, category: row.category, note: row.note })
      }
      return { ok: true, items, refused, totalBytes: items.reduce((s, i) => s + i.bytes, 0), write: false }
    },
  },
  {
    method: 'POST',
    path: '/storage/cleanup',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { names?: unknown[]; confirm?: boolean }
      if (!b.confirm) throw new MockHttpError(400, { ok: false, error: '清理需要 confirm:true（不可逆操作）' })
      const names = Array.isArray(b.names) ? b.names.map(String) : []
      const removed: Array<{ name: string; bytes: number }> = []
      const failed: Array<{ name: string; reason: string }> = []
      const refused: Array<{ name: string; reason: string }> = []
      for (const n of names) {
        const idx = storageRows.findIndex((r) => r.name === n)
        if (idx < 0) { refused.push({ name: n, reason: '文件不存在' }); continue }
        const row = storageRows[idx]
        if (!row.deletable || row.isDir) { refused.push({ name: n, reason: `「${n}」受保护` }); continue }
        if (n === 'qwenwork-credits.jsonl' && Math.random() < 0.15) { failed.push({ name: n, reason: 'EBUSY: resource busy or locked' }); continue }
        removed.push({ name: row.name, bytes: row.bytes })
        storageRows = storageRows.filter((r) => r.name !== n)
      }
      scanCached = false
      return {
        ok: failed.length === 0,
        removed, failed, refused,
        freedBytes: removed.reduce((s, i) => s + i.bytes, 0),
      }
    },
  },

  // ================= 备份与还原 =================
  {
    method: 'GET',
    path: '/backup/sections',
    handler: () => ({ ok: true, sections: BACKUP_SECTIONS.map((s) => ({ ...s })) }),
  },
  {
    method: 'POST',
    path: '/backup/export',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { sections?: unknown[]; includeCredentials?: boolean; confirm?: boolean }
      const wanted = Array.isArray(b.sections) ? b.sections.map(String) : []
      const unknown = wanted.filter((id) => !BACKUP_SECTIONS.some((s) => s.id === id))
      if (unknown.length) throw new MockHttpError(400, { ok: false, error: `未知分区: ${unknown.join(', ')}` })
      if (!wanted.length) throw new MockHttpError(400, { ok: false, error: '至少选择一个分区' })
      const includeCredentials = !!b.includeCredentials
      const sensitive = wanted.filter((id) => BACKUP_SECTIONS.find((s) => s.id === id)?.sensitive)
      if (sensitive.length && !includeCredentials) {
        throw new MockHttpError(400, { ok: false, error: `${sensitive.join(', ')} 是凭据分区：不勾「含凭据」就不能导出（整个文件就是明文凭证 / 可离线爆破的哈希）` })
      }
      if (includeCredentials && !b.confirm) {
        throw new MockHttpError(400, { ok: false, error: '含凭据导出必须 confirm: true（明文出网是显式动作，不接受默认发生）' })
      }
      const sections: Record<string, { data: unknown; redacted: boolean }> = {}
      for (const id of wanted) {
        const meta = BACKUP_SECTIONS.find((s) => s.id === id)!
        if (meta.kind === 'accounts') {
          sections[id] = {
            data: [
              { id: 1, name: '假数据账号 1', uid: 'mock-uid-1', enabled: true, ...(includeCredentials ? { refreshToken: 'mock-refresh-token-1' } : {}) },
              { id: 2, name: '假数据账号 2', uid: 'mock-uid-2', enabled: false },
            ],
            redacted: !includeCredentials,
          }
        } else {
          sections[id] = { data: { mockKey: 'mockValue', note: `${id} 假数据` }, redacted: false }
        }
      }
      return {
        ok: true,
        envelope: {
          format: 'dumate2api-backup',
          version: 1,
          app: 'dumate2api',
          generatedAt: new Date().toISOString(),
          includeCredentials,
          sections,
        },
      }
    },
  },
  {
    method: 'POST',
    path: '/backup/preview',
    handler: (req: MockRequest) => backupMerge(req, false),
  },
  {
    method: 'POST',
    path: '/backup/import',
    handler: (req: MockRequest) => backupMerge(req, true),
  },

  // ================= 接入配置 =================
  {
    method: 'GET',
    path: '/agent-setup/clients',
    handler: () => ({
      ok: true,
      clients: setupClients.map((c) => ({ ...c })),
      gateway: 'http://127.0.0.1:9080',
      note: 'cc-switch 的写入走专用端点（/api/admin/cc-switch/*），这里只报安装状态',
    }),
  },
  {
    method: 'GET',
    path: '/agent-setup/snippets',
    handler: (req: MockRequest) => {
      const channel = req.query.get('channel') || 'qoder'
      const gateway = 'http://127.0.0.1:9080'
      return {
        ok: true,
        channel,
        gateway,
        claude: `ANTHROPIC_BASE_URL=${gateway}\nANTHROPIC_AUTH_TOKEN=<YOUR_API_KEY>\nANTHROPIC_API_KEY=<YOUR_API_KEY>\nANTHROPIC_MODEL=qoder/gfmodel`,
        codex: `model_provider = "dumate2api-${channel}"\nmodel = "qoder/gfmodel"\n\n[model_providers.dumate2api-${channel}]\nbase_url = "${gateway}/v1"\nwire_api = "responses"\nexperimental_bearer_token = "<YOUR_API_KEY>"`,
        accountNote: `${channel} 假数据账号 1 个`,
        note: '只读展示，不写文件；token 是占位符。真正写入请到「智能体一键配置」页。',
      }
    },
  },
  {
    method: 'POST',
    path: '/agent-setup/preview',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { client?: string; channel?: string; token?: string }
      const client = String(b.client || '')
      const c = setupClients.find((x) => x.id === client)
      if (!c) throw new MockHttpError(400, { ok: false, error: 'client 必须是 claude-code|codex' })
      const changed = !c.configured
      return {
        ok: true,
        client,
        configPath: c.configPath,
        exists: c.configExists,
        changed,
        truncated: false,
        stats: { added: changed ? 6 : 0, removed: changed ? 1 : 0, lines: 42 },
        ops: changed
          ? [
              { t: ' ', a: 1, b: 1, text: '{' },
              { t: '-', a: 2, b: null, text: '  "env": { "OLD_KEY": "x" },' },
              { t: '+', a: null, b: 2, text: `  "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:9080", "ANTHROPIC_AUTH_TOKEN": "••••mock" },` },
              { t: ' ', a: 3, b: 3, text: '  "permissions": {}' },
              { t: ' ', a: 4, b: 4, text: '}' },
            ]
          : [],
        channel: b.channel || 'dumate',
        gateway: 'http://127.0.0.1:9080',
        model: 'model-text',
        derived: { context_window: 32768, compact_limit: 27853, max_output: 131072, rule: '取所选模型最小值', notes: [] },
        accountNote: '假数据账号 1 个',
        note: '预览不改任何文件；写入走 /apply',
      }
    },
  },
  {
    method: 'POST',
    path: '/agent-setup/apply',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { client?: string; channel?: string }
      const client = String(b.client || '')
      const c = setupClients.find((x) => x.id === client)
      if (!c) throw new MockHttpError(400, { ok: false, error: 'client 必须是 claude-code|codex' })
      c.configured = true
      c.configExists = true
      c.baseUrl = 'http://127.0.0.1:9080'
      c.detail = '已指向本网关'
      return {
        ok: true,
        client,
        configPath: c.configPath,
        backup: `${c.configPath}.bak-mock`,
        channel: b.channel || 'dumate',
        gateway: 'http://127.0.0.1:9080',
        model: 'model-text',
        derived: { context_window: 32768, compact_limit: 27853, max_output: 131072, rule: '取所选模型最小值', notes: [] },
        accountNote: '假数据账号 1 个',
        note: '写入完成（mock）',
      }
    },
  },
  {
    method: 'POST',
    path: '/agent-setup/restore',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { client?: string }
      const client = String(b.client || '')
      const c = setupClients.find((x) => x.id === client)
      if (!c) throw new MockHttpError(400, { ok: false, error: 'client 必须是 claude-code|codex' })
      c.configured = false
      c.detail = '未配置'
      return { ok: true, client, configPath: c.configPath, restoredFrom: `${c.configPath}.bak-mock`, at: Date.now() }
    },
  },

  // ================= cc-switch =================
  {
    method: 'GET',
    path: '/cc-switch/preview',
    handler: (req: MockRequest) => ccPreview(req),
  },
  {
    method: 'POST',
    path: '/cc-switch/apply',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { channel?: string; app?: string; confirmed?: boolean }
      if (!b.confirmed) throw new MockHttpError(400, { ok: false, error: '需要 confirmed: true' })
      const channel = b.channel || 'dumate'
      return {
        ok: true,
        installed: true,
        running: false,
        need_manual_restart: false,
        id: `dumate2api-${channel}`,
        name: `${channel} (dumate2api)`,
        updated: false,
        backup: '/mock/.cc-switch/cc-switch.db.bak',
        started: true,
        account_note: '假数据账号 1 个',
      }
    },
  },
  {
    method: 'POST',
    path: '/cc-switch/open',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { channel?: string; app?: string }
      const channel = b.channel || 'dumate'
      return {
        ok: true,
        installed: true,
        running: true,
        url: `ccswitch://v1/import?provider=dumate2api-${channel}&app=${b.app || 'claude'}`,
        limitation: b.app === 'codex' ? 'Codex 走 deep link 带不进上下文窗口与模型目录' : null,
        name: `${channel} (dumate2api)`,
      }
    },
  },

  // ================= 媒体与搜索 =================
  {
    method: 'GET',
    path: '/media/meta',
    handler: () => ({
      ok: true,
      imageModels: ['dumate-image2.2', 'dumate-image2.1', 'dumate-image1.2'],
      defaultImageModel: 'dumate-image2.2',
      defaultTtsModel: 'minimax-speech-2.6',
      defaultVideoModel: 'dumate-video2.9',
      voices: ['alloy', 'nova', 'echo', 'fable'],
      defaultVoice: 'alloy',
      audioFormats: ['mp3', 'wav', 'flac'],
      videoTimeoutMs: 900000,
      qwenworkPing: null,
    }),
  },
  {
    method: 'POST',
    path: '/media/image',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { n?: number; model?: string }
      const n = Math.max(1, Math.min(4, Number(b.n) || 1))
      return {
        ok: true,
        model: b.model || 'dumate-image2.2',
        taskId: `img-mock-${Date.now().toString(36)}`,
        data: Array.from({ length: n }, () => ({ url: TINY_SVG })),
      }
    },
  },
  {
    method: 'POST',
    path: '/media/tts',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { format?: string }
      return {
        ok: true,
        contentType: b.format === 'wav' ? 'audio/wav' : 'audio/mpeg',
        audio_base64: SILENT_WAV,
      }
    },
  },
  {
    method: 'POST',
    path: '/media/video',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { model?: string }
      return {
        ok: true,
        model: b.model || 'dumate-video2.9',
        taskId: `vid-mock-${Date.now().toString(36)}`,
        data: [{ url: 'https://example.invalid/mock-video.mp4' }],
      }
    },
  },
  {
    method: 'POST',
    path: '/media/asr',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { audio_base64?: string }
      if (!String(b.audio_base64 || '').trim()) throw new MockHttpError(400, { ok: false, error: '缺少 audio_base64（16k 单声道 PCM16 WAV）' })
      return { ok: true, text: '这是一段假数据的转写文本（mock ASR）', duration_s: 1.0, ms: 320 }
    },
  },
  {
    method: 'POST',
    path: '/media/search',
    handler: (req: MockRequest) => {
      const q = String((req.body || {}).query || '').trim()
      if (!q) throw new MockHttpError(400, { ok: false, error: '缺少 query' })
      return {
        ok: true,
        requestId: `search-mock-${Date.now().toString(36)}`,
        items: [
          { title: `${q} · 官方文档`, link: 'https://example.com/docs', snippet: `关于「${q}」的假数据摘要，用于验证列表渲染与链接样式。`, publishedTime: '2026-12-18', hostname: 'example.com' },
          { title: `${q} 的讨论与案例`, link: 'https://example.org/case', snippet: '第二条假数据结果，摘要较长时应当换行而不是撑破布局。', hostname: 'example.org' },
        ],
      }
    },
  },
  {
    method: 'POST',
    path: '/media/image-search',
    handler: (req: MockRequest) => {
      const b = (req.body || {}) as { query?: string; count?: number }
      const q = String(b.query || '').trim()
      if (!q) throw new MockHttpError(400, { ok: false, error: '缺少 query' })
      const count = Math.max(1, Math.min(10, Number(b.count) || 4))
      return {
        ok: true,
        items: Array.from({ length: count }, (_, i) => ({
          imageUrl: TINY_SVG,
          title: `${q} 结果 ${i + 1}`,
          sourceUrl: `https://example.com/image/${i + 1}`,
        })),
      }
    },
  },

  // ================= 搭子网页端只读查询（会话浏览器） =================
  {
    method: 'GET',
    path: '/dumate/sessions',
    handler: () => ({
      sessions: DUMATE_SESSIONS.map((s) => ({ ...s })),
      count: DUMATE_SESSIONS.length,
      account: '周扬（假数据）',
      note: 'directory 是发起会话那台机器的本机路径，不代表当前机器上存在',
    }),
  },
  {
    method: 'GET',
    path: '/dumate/projects',
    handler: () => ({
      projects: [{ id: 'proj-1', name: 'dumate2api', updatedAt: NOW - DAY }, { id: 'proj-2', name: '小说项目（超长项目名用来验证 JSON 兜底列的截断表现）', updatedAt: NOW - 5 * DAY }],
      total: 2,
      error: '',
    }),
  },
  {
    method: 'GET',
    path: '/dumate/connectors',
    handler: () => ({ connectors: DUMATE_CONNECTORS.map((c) => ({ ...c })), total: DUMATE_CONNECTORS.length, error: '', note: '空列表 = 该账号未安装任何 connector（不是接口失败）' }),
  },
  {
    method: 'GET',
    path: '/dumate/connectors/templates',
    handler: () => ({ templates: DUMATE_TEMPLATES.map((t) => ({ ...t })), total: DUMATE_TEMPLATES.length, error: '', note: 'authType=oauth2 的模板需要各自授权流程，不能只塞 token' }),
  },
  {
    method: 'GET',
    path: '/dumate/local-files',
    handler: (req: MockRequest) => {
      const dir = req.query.get('dir') || ''
      const file = req.query.get('file')
      if (!dir) throw new MockHttpError(400, { ok: false, error: 'dir 参数必填（会话的 directory）' })
      if (file === null) {
        return { ok: true, dir: `${dir}${file ? '' : ''}`, entries: LOCAL_ENTRIES.map((e) => ({ ...e })) }
      }
      if (file === 'image.bin') return { ok: false, error: '二进制文件不可预览（只读文本）' }
      return {
        ok: true,
        name: file.split('/').pop() || file,
        text: `# ${file}\n\n这是假数据文件内容，用于验证工作目录预览抽屉的换行与滚动。\n\n- 第一项\n- 第二项\n`,
      }
    },
  },

  // ================= 登录态（搭子客户端只读） =================
  {
    method: 'GET',
    path: '/account',
    handler: () => JSON.parse(JSON.stringify(ACCOUNT_DATA)),
  },

  // ================= 四通道回收站 =================
  ...trashChannelRoutes,
] satisfies MockRoute[]

function backupMerge(req: MockRequest, write: boolean) {
  const b = (req.body || {}) as { envelope?: { format?: string; version?: number; sections?: Record<string, { data?: unknown; redacted?: boolean }> }; policy?: string }
  const env = b.envelope
  if (!env || env.format !== 'dumate2api-backup' || env.version !== 1) {
    throw new MockHttpError(400, { ok: false, error: '信封不合法：需要 dumate2api-backup / version 1' })
  }
  if (!env.sections || typeof env.sections !== 'object') throw new MockHttpError(400, { ok: false, error: '信封缺少 sections' })
  const policy = b.policy || 'keepLocal'
  if (!['keepLocal', 'overwrite', 'keepBoth'].includes(policy)) {
    throw new MockHttpError(400, { ok: false, error: `未知的冲突策略「${policy}」：合法取值为 keepLocal / overwrite / keepBoth` })
  }
  const results: Record<string, { ok: boolean; added: number; overwritten: number; skipped: number; conflicts: number; conflictKeys?: string[]; error?: string }> = {}
  const ignored: string[] = []
  for (const id of Object.keys(env.sections)) {
    const meta = BACKUP_SECTIONS.find((s) => s.id === id)
    if (!meta) { ignored.push(id); continue }
    const incoming = env.sections[id]
    if (meta.kind === 'accounts' && !Array.isArray(incoming?.data)) {
      results[id] = { ok: false, error: '分区数据不是记录数组，跳过', added: 0, overwritten: 0, skipped: 0, conflicts: 0 }
      continue
    }
    if (meta.kind === 'object' && (incoming?.data === null || incoming?.data === undefined)) {
      results[id] = { ok: false, error: '源备份里没有该分区数据（导出时文件缺失），跳过', added: 0, overwritten: 0, skipped: 0, conflicts: 0 }
      continue
    }
    if (meta.kind === 'accounts') {
      const rows = (incoming?.data as Array<{ uid?: string; id?: number; name?: string }>) || []
      let added = 0
      let overwritten = 0
      let skipped = 0
      const conflicts: string[] = []
      for (const r of rows) {
        const ident = String(r.uid || r.id || '')
        if (!ident) { added++; continue }
        if (meta.count > 0 && ident === 'mock-uid-1') {
          if (policy === 'overwrite') { overwritten++; conflicts.push(ident) }
          else if (policy === 'keepBoth') { added++; conflicts.push(ident) }
          else { skipped++; conflicts.push(ident) }
        } else {
          added++
        }
      }
      if (write) meta.count += added
      results[id] = { ok: true, added, overwritten, skipped, conflicts: conflicts.length, conflictKeys: conflicts }
    } else {
      const keys = Object.keys((incoming?.data as Record<string, unknown>) || {})
      const added = policy === 'overwrite' ? 0 : keys.length
      const overwritten = policy === 'overwrite' ? keys.length : 0
      const skipped = policy === 'overwrite' ? 0 : 0
      results[id] = { ok: true, added, overwritten, skipped, conflicts: 0, conflictKeys: [] }
    }
  }
  if (!Object.keys(results).length) throw new MockHttpError(400, { ok: false, error: '信封里没有可导入的分区' })
  return { ok: true, policy, write, results, ignored: ignored.length ? ignored : undefined }
}
