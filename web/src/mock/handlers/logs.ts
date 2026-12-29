// 请求日志 / 积分消费明细 / 操作流水的开发态假数据（契约见 ../types.ts）。
//
// 三份数据都在**首次请求时**按当时的 Date.now() 生成一次后固定：自动刷新、
// 翻页、切筛选看到的必须是同一批行，否则分页总数与「点开详情」对不上。
import type { MockRoute, MockRequest } from '../types'
import { seeded } from '../types'
import type {
  PointsAccountSummary, PointsRecord, PointsRecordsData, ReqLogRow, ReqLogsData,
  SessionGroup, SessionsData,
} from '../../api/reqlogs'
import type { ActivityRecord, DailySummary, RecordsData } from '../../api/records'

type Channel = NonNullable<ReqLogRow['channel']>
type Attempt = NonNullable<ReqLogRow['attempts']>[number]
type ModelPair = readonly [string, string]
interface Acc { id: number; name: string }

const DAY = 86400000

// 每份数据各用一条独立的随机序列：先访问哪个页面都不影响另一份数据的行
function rng(seed: number) {
  const next = seeded(seed)
  return {
    next,
    pick: <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)],
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    chance: (p: number) => next() < p,
    hex: (n: number) => Array.from({ length: n }, () => Math.floor(next() * 16).toString(16)).join(''),
  }
}
const R = rng(20261206) // 请求日志
const P = rng(20261207) // 积分消费明细
const A = rng(20261208) // 操作流水

const dec = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d
const r4 = (v: number) => dec(v, 4)
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

// 与后端 clampInt 同语义：parseInt，非法回退默认值
function qi(q: URLSearchParams, key: string, def: number): number {
  const raw = q.get(key)
  const n = raw === null ? NaN : parseInt(raw, 10)
  return Number.isFinite(n) ? n : def
}

/** 去掉值为 undefined 的键：历史行是真的「没有这个字段」 */
function prune<T>(row: T): T {
  const o = row as unknown as Record<string, unknown>
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]
  return row
}

// ---- 搭子网页账号池：积分消费明细与操作流水共用同一批账号 ----
const LONG_WEB_NAME = '一个名字特别特别长的网页账号昵称，用来压测小计签、账号筛选下拉与表格账号列在窄屏下的换行和截断'
const WEB_ACCOUNTS = [
  { id: 1, name: '周小舟', nickname: '小舟' },
  { id: 2, name: 'iMac-备用号', nickname: '阿舟' },
  { id: 3, name: '公司测试机-Win11', nickname: '' },
  { id: 4, name: LONG_WEB_NAME, nickname: '超长昵称' },
  { id: 5, name: '张三丰🌍 · Cross-Platform-AI-Agent-Eval-Robotics-And-Multimodal-Reasoning-Workspace', nickname: 'ZSF' },
  { id: 6, name: '账号 6', nickname: '' },
]
const WEB_POOL = WEB_ACCOUNTS.map((a) => a.name)

const IPS = [
  '127.0.0.1', '127.0.0.1', '127.0.0.1', '::1', '192.168.1.23', '192.168.31.108', '10.0.0.8',
  '172.16.4.12', '100.100.103.9', '223.72.101.45', '112.10.198.6', '36.152.33.18', '20.205.243.166',
  '::ffff:127.0.0.1', '2409:8a55:1234:5678:9abc:def0:1234:5678',
  '240e:3b1:abcd:0123:4567:89ab:cdef:fedc', 'fe80::1c2d:3e4f:5a6b:7c8d%12',
  '2001:db8:85a3::8a2e:370:7334', '',
]

const UAS = [
  'claude-cli/2.1.270 (external, cli)',
  'claude-cli/2.0.14 (external, cli)',
  'codex_cli_rs/0.42.0 (Windows 10.0.26100; x86_64) WindowsTerminal',
  'codex_cli_rs/0.36.0 (Mac OS 15.1.0; arm64) iTerm.app/3.5',
  'OpenAI/Python 1.55.0',
  'openai-node/4.73.0',
  'axios/1.7.7',
  'python-requests/2.32.3',
  'curl/8.9.1',
  'Go-http-client/2.0',
  'Java/17.0.12',
  'node',
  'okhttp/4.12.0',
  'PostmanRuntime/7.42.0',
  'idea-http-client/GoLand-2024.3',
  'Cline/3.15.5 (VSCode 1.95.3; Windows 11)',
  'Roo-Code/1.2.0',
  'Continue/0.9.225',
  'cherry-studio/1.1.11',
  'LobeHub/1.66.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1.1 Safari/605.1.15',
  'Mozilla/5.0 (Linux; Android 15; Pixel 9 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36',
]

const PATHS = [
  '/v1/messages', '/v1/messages', '/v1/messages', '/v1/chat/completions', '/v1/chat/completions',
  '/v1/messages/count_tokens', '/v1/responses', '/anthropic/v1/messages', '/openai/v1/chat/completions',
  '/api/paas/v4/chat/completions', '/v1/messages?beta=true', '/v1/messages?stream=true',
  '/v1/chat/completions?model=glm-5&stream=true&temperature=0.7&max_tokens=8192&top_p=0.95&frequency_penalty=0.3&presence_penalty=0.2&user=zhou-20261206',
  '/api/paas/v4/chat/completions?request_id=req-7f3a9c2e-1b8d-4e6f-9a0b-2c3d4e5f6a7b&trace_parent=00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01&debug=true',
]

const KEY_NAMES = [
  'claude-code-zhou', 'codex-cli', 'cursor-公司电脑', '家里-iMac的Claude Code', 'OpenAI-兼容-测试',
  'zcode-glue', 'openclaw-nightly', 'ccswitch-profile-7', 'dify-prod', '子Key-小明的平板', 'rage-cli',
  'API 自动化回归测试专用密钥（勿删）',
  `sk-local-${'a1b2c3d4e5f6'.repeat(6)}`,
  'Dify-生产环境/知识库问答/ v2.3.1-rc.4 ( 更新于 2026-12-01 )',
]

const ERRORS: Record<number, string[]> = {
  401: [
    '换票失败（jrt-: 取票失败 HTTP 401 {"code":"40001","msg":"登录态失效，请重新登录"}；PAT: 缺少 refreshToken）',
    'HTTP 401 {"error":"invalid_token","error_description":"The access token provided is expired, revoked, malformed, or invalid for this resource."}',
  ],
  429: [
    'HTTP 429 {"code":"10605","message":"The concurrency limit of the current model is reached, please try again later.","requestId":"req_01JC8Z3KQV9W2M4X7B"}',
    '上游限流 HTTP 429 {"error":{"type":"rate_limit_error","message":"本请求会超出每分钟 50,000 输入 token 的速率上限，详见 https://docs.example.com/rate-limits"}}',
  ],
  500: [
    'upstream_error: 建会话被拒 code=10013 data={"message":"model is temporarily unavailable, please retry after 30s"}',
    '上游 HTTP 500 {"error":{"type":"server_error","message":"Internal server error"}}',
  ],
  502: [
    '响应不是 JSON（HTTP 502）: <html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center></body></html>',
    '网络错误：read ECONNRESET',
  ],
  503: [
    'pool_pick_failed（冷却/禁用/在途满）：no_usable_account: 所有账号均在冷却中（最短 42s 后恢复）',
    '单账号预算 120000ms 用尽（尝试 3 轮，最后错误：traework remote 回合未完成（status=failed））',
  ],
  0: [
    '客户端中断：请求在响应完成前被关闭（AbortError: This operation was aborted）',
    '首事件超时（60000ms 内无任何模型事件）',
  ],
}

// 中英混排的长错误（150+ 字）：上游错误信封就是这样一大坨
const LONG_ERROR_500 = 'upstream_error: 建会话失败 HTTP 500 {"error":{"type":"server_error","message":"Internal server error: upstream provider returned a malformed SSE stream while streaming a tool_use block (index=3, partial_json_len=1847)","request_id":"req_7f3a9c2e-1b8d-4e6f"}}; 网关已自动重试 2 次（间隔 1s / 2s）仍然失败，请稍后重试或更换模型。如持续出现，请携带 request_id 联系上游支持排查'
const LONG_ERROR_429 = 'HTTP 429 {"code":"10605","message":"The concurrency limit of the current model is reached, please try again later. Requests using more than 3 concurrent tool-calling sessions are queued（当前排队 27 个会话，预计等待 4 分 12 秒）; 已重试 2 次仍被限流","requestId":"req_01JC8Z3KQV9W2M4X7B","trace_id":"0af7651916cd43dd8448eb211c80319c"}'
const LONG_ERROR_401 = '换票失败（jrt-: 取票失败 HTTP 401 {"code":"40001","msg":"登录态失效，请重新登录","trace_id":"0af7651916cd43dd8448eb211c80319c"}；PAT: 缺少 refreshToken）。该账号已被移出轮询池，请在「账号管理」里重新登录后再启用，否则后续请求会继续落到其它账号上'
const LONG_ERROR_MIXED = 'HTTP 503 {"code":50300,"message":"The model `qwen3.5-max-20261106-preview` is overloaded. Please try again later. Requests carrying more than 128 tool definitions（当前 143 个）together with a 96.2% cached context window are currently being throttled; 已重试 3 次（间隔 1s / 2s / 4s）仍失败，建议降低并发或稍后重试","request_id":"req-9c1d7e3a-5b2f-4a6c-8d0e-1f2233445566","trace_id":"0af7651916cd43dd8448eb211c80319c"}'
// 全文没有一个空格的长错误：考验 break-all
const LONG_ERROR_NOSPACE = '上游返回了无法解析的响应体：既不是合法的JSON也不是SSE事件流，前256字节为“<!DOCTYPEhtml><htmllang="zh-CN"><head><title>系统繁忙</title></head>…”，疑似被WAF拦截或CDN返回了人机验证页，请检查出站代理配置以及User-Agent等请求头是否被识别为爬虫（错误码5024，trace_id=0af7651916cd43dd8448eb211c80319c，节点：ap-southeast-1a）'

const DUMATE_MODELS: ModelPair[] = [
  ['glm-5', 'model-text'], ['glm-5', ''], ['glm-5.2', 'model-text'], ['glm-53', 'model-text'],
  ['glm-53-flash', ''], ['deepseek-v41-flash', ''], ['deepseek-v4-pro', ''],
  ['deepseek-v4.1-flash-low-latency', ''], ['model-mm', ''], ['model-text', ''],
  ['model-artifact-validate', ''], ['glm-5.3', 'model-text'],
]
const QWEN_MODELS: ModelPair[] = [
  ['qwen/pro', ''], ['qwen/flash', ''], ['qwen/max', ''], ['qwen/plus', ''], ['qwen/coder', ''],
  ['qwen-acp/auto', ''], ['qwen-acp/pro', ''],
]
const TW_MODELS: ModelPair[] = [
  ['glm-5.3', ''], ['glm-5.3-flash', ''], ['glm-5.2', ''], ['deepseek-v4.1-flash', ''],
  ['deepseek-v4-pro', ''], ['kimi-k2', ''], ['gpt-5.5', ''], ['gpt-6-astra', ''],
  ['gemini-2.5-pro-latest', ''], ['auto', ''],
]
const QD_MODELS: ModelPair[] = [
  ['auto', ''], ['auto', ''], ['auto', ''], ['qoder/auto', ''], ['claude-sonnet-4.5', ''],
  ['gpt-5.2', ''], ['qwen3-coder-plus', ''], ['gemini-3-pro', ''],
]
const WB_MODELS: ModelPair[] = [
  ['glm-5.3', ''], ['deepseek-v4.1-flash', ''], ['deepseek-v4-flash', ''], ['claude-sonnet-4.5', ''],
  ['hunyuan-tts-2.5', ''],
]

// 多账号通道的账号池：国内 / 国际两套，互不通用
const TW_CN: Acc[] = [
  { id: 3, name: '风清扬' }, { id: 5, name: 'ByteDancer-007' }, { id: 8, name: 'Nolan 的 MacBook Pro' },
  { id: 11, name: '一个名字特别特别特别长的 TRAE 账号昵称，用来压测账号列的单行截断与 tooltip 悬浮 🚀🚀' },
  { id: 12, name: 'alex.chen（已停用）' }, { id: 13, name: '账号 13' },
]
const TW_INTL: Acc[] = [
  { id: 21, name: 'sg-worker-02 (intl)' }, { id: 22, name: 'Alex@Singapore' }, { id: 23, name: '🇸🇬 狮城备用号' },
]
const QD_CN: Acc[] = [
  { id: 31, name: 'qoder-main' }, { id: 33, name: 'Albert💡' }, { id: 34, name: '广州-主力号' },
  { id: 36, name: '学生计划-测试' },
]
const QD_INTL: Acc[] = [
  { id: 41, name: 'sg-qoder-02' }, { id: 42, name: 'Nolan (Global)' },
]
const WB_CN: Acc[] = [
  { id: 51, name: 'CodeBuddy-主号' }, { id: 52, name: '腾讯云-团队号' }, { id: 54, name: '测试机-DESKTOP-0F3A2B' },
]
const WB_INTL: Acc[] = [
  { id: 61, name: 'CodeBuddy-SG' }, { id: 62, name: 'workbuddy-intl-eval' },
]

const LONG_ACCOUNTS: Record<string, string> = {
  dumate: `${LONG_WEB_NAME}（网页凭证池 · 第 4 个）`,
  qwenwork: '小舟的千问办公账号（企业版 · 华东 2 区 · 2026 年度套餐，续费提醒请联系 IT-Admin-Desk-03）',
  traework: '一个名字特别特别特别长的 TRAE 账号昵称，用来压测账号列的单行截断与 tooltip 悬浮 🚀🚀',
  qoder: 'Albert · Qoder Pro Annual Plan · Team Workspace For Cross-Platform Agent Evaluation',
  workbuddy: 'CodeBuddy 团队版-智能体平台组-知识库问答与长文本摘要压测专用账号（勿删）',
}

interface ChannelSpec {
  id: string
  /** 缺省 = 分通道埋点前的历史行（行上没有 channel 字段） */
  channel?: Channel
  weight: number
  models: ModelPair[]
  decorate: (row: ReqLogRow) => void
}

function succeed(row: ReqLogRow) {
  row.status = 200
  delete row.error
}

function fail(row: ReqLogRow, status: number, error: string) {
  row.status = status
  row.error = error
  row.first_token_ms = null
  row.input_tokens = 0
  row.output_tokens = 0
  row.total_tokens = 0
}

function coreRow(at: number, spec: ChannelSpec, k: number): ReqLogRow {
  const [model, mapped] = spec.models[R.int(0, spec.models.length - 1)]
  const stream = R.chance(0.86)
  // 随机数叠上黄金分割步长：失败行在每个通道的行流里均匀散开，
  // 六种状态码都稳稳出现在第一页，不会整页全是 200 或挤在一起
  const x = (R.next() + k * 0.618034) % 1
  const status = x < 0.82 ? 200 : x < 0.85 ? 401 : x < 0.91 ? 429 : x < 0.94 ? 500 : x < 0.96 ? 502 : x < 0.99 ? 503 : 0
  const ok = status === 200
  // token 按对数均匀分布：几十到三十多万都有，长上下文是少数；失败的请求没有 usage
  const input = ok ? Math.round(Math.exp(Math.log(90) + R.next() * Math.log(3600))) : 0
  const output = ok ? Math.round(Math.exp(Math.log(8) + R.next() * Math.log(900))) : 0
  const ms = ok
    ? R.int(280, 2500) + Math.round(output * (stream ? 26 : 0.8)) + (R.chance(0.04) ? R.int(20000, 150000) : 0)
    : R.int(12, 1800) + (status === 0 || R.chance(0.3) ? R.int(5000, 60000) : 0)
  const kid = R.chance(0.97) ? R.int(1, 14) : 0
  const row = prune({
    ts: at,
    ms,
    first_token_ms: ok && stream ? R.int(180, Math.min(ms - 50, 22000)) : null,
    path: R.pick(PATHS),
    model,
    mapped_model: mapped,
    ...(spec.channel ? { channel: spec.channel } : {}),
    stream,
    messages: R.chance(0.3) ? R.int(6, 90) : R.int(1, 6),
    status,
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
    ip: R.pick(IPS),
    ua: R.pick(UAS),
    key_id: kid,
    key: kid ? R.pick(KEY_NAMES) : '',
    ...(ok ? {} : { error: R.pick(ERRORS[status]) }),
  })
  // 关了「记录调用来源」的行没有 ip / ua 两个键（不是空串）
  if (R.chance(0.04)) dropClientInfo(row)
  return row
}

/** 摘掉 ip / ua：ip 在类型上是必填，删除要经 Partial 转一下 */
function dropClientInfo(row: ReqLogRow) {
  delete (row as Partial<ReqLogRow>).ip
  delete (row as Partial<ReqLogRow>).ua
}

/**
 * 每个通道的第 2、4、6… 行轮流套一种边界情形：不靠概率，保证第一页
 * （50 行）里每种都出现一次，切到哪个通道都压得到。
 */
function earlyEdge(row: ReqLogRow, kind: number) {
  switch (kind) {
    case 0: // 429：上游 10605 排队信封（长错误）+ 超长 UA（带 emoji）+ 公网 IPv6
      fail(row, 429, LONG_ERROR_429)
      row.ua = `dumate2api 压测脚本 🚀 v3.14.15 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.86 ${R.hex(24)}`.slice(0, 200)
      row.ip = '2409:8a55:8161:2345:6789:abcd:ef01:2345'
      break
    case 1: // 几十万 token 的超长上下文
      succeed(row)
      row.input_tokens = R.int(280000, 1040000)
      row.output_tokens = R.int(12000, 96000)
      row.total_tokens = row.input_tokens + row.output_tokens
      row.ms += 40000
      break
    case 2: // 超长模型名（无空格）+ 映射模型
      row.model = 'qoder/claude-sonnet-4.8-max-thinking-128k-20261106-preview-with-tools-bash-web-search-and-computer-use'
      row.mapped_model = 'claude-sonnet-4.8-20261106'
      break
    case 3: // 500：中英混排的长错误 + 超长密钥名
      fail(row, 500, LONG_ERROR_500)
      row.key = '研发部-智能体平台组-RAG 评测流水线专用密钥（每日限额 500k tokens，负责人：周小舟，到期 2027-03-31，到期前请提前续期）'
      row.key_id = 14
      break
    case 4:
      fail(row, 503, LONG_ERROR_MIXED)
      break
    case 5: // 12 张图、11 张内联，共 56MB
      row.image_count = 12
      row.image_inline = 11
      row.image_bytes = 58_720_256
      row.image_max_bytes = 8_388_608
      row.image_format = 'image/png'
      break
    case 6: // 超长端点（带 query string）
      row.path = `/v1/chat/completions?${Array.from({ length: 14 }, (_, i) => `f${i}=value_${R.hex(3)}`).join('&')}`
      break
    case 7: // 成功但 0 token（上游没给 usage）
      succeed(row)
      row.input_tokens = 0
      row.output_tokens = 0
      row.total_tokens = 0
      break
    case 10: // 没有来源信息，也没走密钥
      dropClientInfo(row)
      row.key_id = 0
      row.key = ''
      break
    case 11: // 客户端中途断开：状态 0，但已经有 partial usage
      fail(row, 0, '客户端中断：请求在响应完成前被关闭（AbortError: This operation was aborted），已生成 1,847 个 token 后连接断开')
      row.input_tokens = R.int(1200, 90000)
      row.output_tokens = 1847
      row.total_tokens = row.input_tokens + row.output_tokens
      break
    case 12:
      fail(row, 502, LONG_ERROR_NOSPACE)
      break
    case 13: // 401：凭证失效；另带没有版本号的超长 UA（uaShort 走截断分支）+ 带 zone id 的链路本地地址
      fail(row, 401, LONG_ERROR_401)
      row.ua = `openclaw-agent-${R.hex(80)}`
      row.ip = 'fe80::1c2d:3e4f:5a6b:7c8d%12'
      break
    case 14: // 极慢：首字就等了 23 秒
      succeed(row)
      row.ms = 179_998
      row.first_token_ms = row.stream ? 23_760 : null
      break
    case 15: // 密钥已删，只剩 id：界面显示 key-N
      row.key = ''
      break
  }
}

/** 要等 decorate 写完账号 / 尝试链之后再套的两种（在通道里覆盖前者写好的值） */
function lateEdge(row: ReqLogRow, kind: number) {
  if (kind === 8 && row.channel) {
    // 超过 8 条被截断：两个号之间来回切换，像陷进了循环
    const a: Acc = { id: 60 + (row.account || '').length, name: row.account || '账号 1' }
    const b: Acc = { id: 99, name: row.region === 'intl' ? 'sg-worker-02 (intl)' : '备用号-02' }
    const attempts: Attempt[] = []
    for (let i = 0; i < 8; i++) {
      const cur = i % 2 ? b : a
      attempts.push(
        { accountId: cur.id, account: cur.name, outcome: 'picked', reason: `sticky 会话键命中，第 ${Math.floor(i / 2) + 1} 次选中`, at: i * 1300 },
        {
          accountId: cur.id, account: cur.name, outcome: 'error', reason: 'throttle:429',
          at: i * 1300 + 1200, ms: 1200, stage: 'throttle', upstreamCode: '10605',
          upstreamRequestId: `req_${R.hex(16)}`,
        },
      )
    }
    row.attempts = attempts
    row.attempts_truncated = true
    row.ms = 8 * 1300 + row.ms
    return
  }
  if (kind === 9) row.account = LONG_ACCOUNTS[row.channel || 'dumate']
}

function okChain(acc: Acc, reason: string, ms: number): Attempt[] {
  const end = Math.max(1, ms)
  return [
    { accountId: acc.id, account: acc.name, outcome: 'picked', reason, at: 0 },
    { accountId: acc.id, account: acc.name, outcome: 'ok', reason: '', at: end, ms: end },
  ]
}

function failChain(status: number, acc: Acc, ms: number, other: Acc): Attempt[] {
  const at = Math.max(1, ms)
  const head: Attempt = { accountId: acc.id, account: acc.name, outcome: 'picked', reason: '按 price_factor 选号（标称倍率最低）', at: 0 }
  const err = (a: Acc, reason: string, stage: string, code: string, when: number): Attempt => ({
    accountId: a.id, account: a.name, outcome: 'error', reason, at: when, ms: Math.min(when, at),
    stage, upstreamCode: code, upstreamRequestId: `req_${R.hex(16)}`,
  })
  if (status === 401) {
    return [
      head,
      err(acc, 'auth:401', 'auth', '40001', at),
      { accountId: other.id, account: other.name, outcome: 'failover', reason: 'refresh_rejected（401 后刷新被拒，换号）', at: at + 1 },
    ]
  }
  if (status === 429) {
    return [
      head,
      err(acc, 'throttle:429', 'throttle', '10605', at),
      { accountId: null, account: '', outcome: 'failover', reason: 'cn->intl（跨区容灾）', at: at + 1 },
      { accountId: other.id, account: other.name, outcome: 'picked', reason: 'cross_region', at: at + 1 },
      err(other, 'throttle:429', 'throttle', '10605', at * 2 + 2),
    ]
  }
  if (status === 503) {
    return [
      { accountId: null, account: '', outcome: 'skip', reason: 'pool_pick_failed（冷却/禁用/在途满）', at: 0 },
      { accountId: null, account: '', outcome: 'skip', reason: 'no_usable_account: 所有账号均在冷却中（最短 42s 后恢复）', at: 0 },
    ]
  }
  if (status === 0) return [head, err(acc, 'client_abort（客户端在响应完成前断开）', 'network', '', at)]
  return [head, err(acc, `http:${status}`, 'http', String(status), at)]
}

function imageFields(row: ReqLogRow) {
  // earlyEdge 已经写过（压测用的 12 张图）就不覆盖
  if (row.image_count !== undefined) return
  // 外链图只进 image_count，大小在上游手里量不出来
  if (!R.chance(0.25)) {
    row.image_count = 0
    row.image_inline = 0
    row.image_bytes = 0
    row.image_max_bytes = 0
    row.image_format = ''
    return
  }
  const count = R.int(1, 12)
  const inline = R.int(0, count)
  const sizes = Array.from({ length: inline }, () => R.int(18_000, 4_700_000))
  row.image_count = count
  row.image_inline = inline
  row.image_bytes = sizes.reduce((a, b) => a + b, 0)
  row.image_max_bytes = Math.max(0, ...sizes)
  row.image_format = inline ? R.pick(['image/png', 'image/jpeg', 'image/webp', 'image/gif']) : ''
}

function dumateRow(row: ReqLogRow, historical: boolean) {
  const web = R.chance(0.6)
  row.account = web ? R.pick(WEB_POOL) : R.pick(['zhou.xiao_zhou（桌面）', 'zhou.xiao_zhou（桌面）', ''])
  if (web) {
    row.upstream = 'web'
    // 上游会按请求模型静默改路由，网页链路由云端网关回显真实模型
    if (R.chance(0.5)) row.real_model = R.pick(['GLM-5.2', 'GLM-5.3', 'DeepSeek-V4.1'])
  }
  // 余额游标差：有参照点才有值；相邻请求重叠时差值不准。
  // 签到 / 充值插在两条请求之间，差值会是负数
  if (row.status > 0 && row.status < 500 && R.chance(0.9)) {
    const spend = (row.input_tokens * 0.000012 + row.output_tokens * 0.00009) * (0.6 + R.next() * 0.8)
    row.points_delta = R.chance(0.03)
      ? -R.pick([30, 100, 1000])
      : R.chance(0.02) ? 1099.19 : Math.max(0.01, dec(spend, 2))
    row.points_exact = R.chance(0.85)
  }
  if (historical) {
    if (R.chance(0.5)) delete row.mapped_model
    delete row.image_count
    delete row.image_inline
    delete row.image_bytes
    delete row.image_max_bytes
    delete row.image_format
    return
  }
  row.metering = ''
  row.link = ''
  // 上游限流余量（P33）：只有**流式**响应带这四个头，且读数是上游节点/共享桶的
  // 大数字（不是单账号余额）。故意留一部分行没有字段，用来验「头不存在时整块不显示」。
  if (row.stream && R.chance(0.7)) {
    const limitReq = R.pick([200060, 20060])
    const limitTok = limitReq === 200060 ? 1_001_000_000 : 101_000_000
    row.up_ratelimit_limit_requests = String(limitReq)
    row.up_ratelimit_remaining_requests = String(R.int(Math.floor(limitReq * 0.9), limitReq))
    row.up_ratelimit_limit_tokens = String(limitTok)
    row.up_ratelimit_remaining_tokens = String(R.int(Math.floor(limitTok * 0.5), limitTok))
  }
  if (R.chance(0.15)) row.route_group = R.pick(['fast 2/3', '默认 1/2', 'cheap 2/5', 'stable 3/3'])
  imageFields(row)
  const acc: Acc = { id: 0, name: row.account }
  if (row.route_group) {
    row.attempts = [
      { accountId: null, account: '', outcome: 'failover', reason: `group:${row.route_group}→dumate-primary（第 2/3 个）`, at: 1500 },
      ...okChain(acc, 'credential_source=web（主网关按池轮询）', Math.max(1501, row.ms)),
    ]
  } else if (web) {
    row.attempts = okChain(acc, 'credential_source=web（主网关按池轮询）', row.ms)
  } else if (row.status !== 200 && row.status !== 503) {
    row.attempts = failChain(row.status, acc, row.ms, { id: 0, name: '网页凭证池' })
  }
}

function qwenRow(row: ReqLogRow) {
  const acc: Acc = { id: 2, name: '小舟的千问' }
  row.account = R.chance(0.9) ? acc.name : ''
  row.metering = ''
  row.link = ''
  imageFields(row)
  if (row.model.startsWith('qwen-acp/')) {
    // ACP 会话帧不带 token 计量：tokens 恒 0 是「没数」不是「没花钱」
    row.metering = 'wallet-delta'
    row.input_tokens = 0
    row.output_tokens = 0
    row.total_tokens = 0
  } else if (row.status === 200 && R.chance(0.88)) {
    // 归因要等结算：刚发出的请求还没有这些字段
    row.qw_total = row.total_tokens
      ? r4(row.total_tokens * R.pick([0.0000021, 0.0000084, 0.00004, 0.00021]))
      : 0
    row.qw_concurrent = R.chance(0.3)
    row.qw_balance = R.chance(0.75)
      ? { daily: 0, monthly: r4(20 + R.next() * 2980), longterm: r4(R.next() * 500) }
      : null
    row.qw_account = R.chance(0.85)
      ? {
        id: 'u_9f2c7a14e3d5', name: acc.name, tier: R.pick(['Pro', 'Max', '免费版', '']),
        planId: R.pick(['p_pro_2026', 'p_max_2026', 'p_free', '']),
      }
      : null
  }
  row.attempts = row.status === 200
    ? okChain(acc, row.metering ? 'link=acp' : '单账号直连', row.ms)
    : failChain(row.status, acc, row.ms, acc)
}

function traeworkRow(row: ReqLogRow) {
  const intl = R.chance(0.3)
  const pool = intl ? TW_INTL : TW_CN
  const acc = R.pick(pool)
  row.account = acc.name
  if (R.chance(0.9)) row.region = intl ? 'intl' : 'cn' // 区域埋点前的旧行没有这个字段
  row.link = R.pick(['utils_chat', 'utils_chat', 'remote', 'remote', 'solo', ''])
  row.metering = ''
  if (R.chance(0.1)) row.route_group = R.pick(['fast 1/3', '默认 2/2'])
  imageFields(row)
  if (row.status === 200 && R.chance(0.85)) {
    // 归因记录按 req_id 配对：偶发与埋点账号对不上（另一次选号的结果），界面会标出来
    row.tw_account = (R.chance(0.05) ? R.pick(pool) : acc).name
    if (R.chance(0.8)) {
      // 有 tw_cost：session_usage 是单请求账单（精确），consumed_delta 是差值推断
      const precise = R.chance(0.6)
      row.tw_cost = R.chance(0.03) ? 0.0007 : r4(0.0125 + R.next() ** 2 * 180)
      row.tw_source = precise ? 'session_usage' : 'consumed_delta'
      row.tw_exact = precise || R.chance(0.8)
      row.tw_consumed = R.chance(0.8) ? r4(12 + R.next() * 1980) : null
      row.tw_remain = R.chance(0.8) ? r4(R.next() * 2000) : null
      row.tw_limit = R.chance(0.7) ? R.pick([2000, 5000, 10000, 20000]) : null
    } else {
      // 有账号但没有参照点：差值要等同账号的下一条请求才有
      row.tw_consumed = null
      row.tw_remain = null
      row.tw_limit = null
    }
  } else {
    // 归因记录未落盘
    row.tw_account = ''
    row.tw_consumed = null
    row.tw_remain = null
    row.tw_limit = null
  }
  row.attempts = row.status === 200
    ? okChain(acc, `link=${row.link || 'utils_chat'}`, row.ms)
    : failChain(row.status, acc, row.ms, R.pick(TW_INTL))
}

function qoderRow(row: ReqLogRow) {
  const intl = R.chance(0.3)
  const acc = R.pick(intl ? QD_INTL : QD_CN)
  row.account = acc.name
  if (R.chance(0.85)) row.region = intl ? 'intl' : 'cn'
  row.metering = ''
  row.link = ''
  imageFields(row)
  // 响应 model 恒为 auto，只有 system_fingerprint 能区分真实后端
  if (row.model === 'auto' && R.chance(0.7)) row.upstream_fingerprint = `fp_${R.hex(R.chance(0.1) ? 56 : 16)}`
  if (row.status === 200 && row.total_tokens > 0) {
    const cached = R.chance(0.6) ? R.int(0, row.input_tokens) : 0
    const cIn = 1.069
    const cCached = 0.086
    const cOut = 4.277
    const segIn = r4(((row.input_tokens - cached) / 1000) * cIn)
    // 上游没回报缓存字段时缓存段给 null，不编 0
    const segCached = R.chance(0.7) ? r4((cached / 1000) * cCached) : null
    const segOut = r4((row.output_tokens / 1000) * cOut)
    if (R.chance(0.9)) row.qoder_cost = R.chance(0.04) ? r4(0.0007) : r4((segIn + segOut) * R.pick([1, 1, 1.6, 3.3]))
    if (R.chance(0.85)) {
      row.credit_split = {
        input: segIn,
        cached: segCached,
        output: segOut,
        sum: segCached === null ? null : r4(segIn + segCached + segOut),
        tokens: { noncached_input: row.input_tokens - cached, cached, output: row.output_tokens },
        coef: [cIn, cCached, cOut],
      }
    }
    if (R.chance(0.9)) row.qoder_account = acc.name
  }
  row.attempts = row.status === 200
    ? okChain(acc, 'sticky 会话键命中', row.ms)
    : failChain(row.status, acc, row.ms, R.pick(QD_INTL))
}

function workbuddyRow(row: ReqLogRow) {
  const intl = R.chance(0.3)
  const acc = R.pick(intl ? WB_INTL : WB_CN)
  row.account = acc.name
  if (R.chance(0.9)) row.region = intl ? 'intl' : 'cn'
  row.metering = ''
  row.link = ''
  imageFields(row)
  if (row.model === 'hunyuan-tts-2.5') {
    row.output_tokens = 0 // 语音合成没有文本 usage
    row.total_tokens = row.input_tokens
  }
  row.attempts = row.status === 200
    ? okChain(acc, '双区域目录 · 按区域选号', row.ms)
    : failChain(row.status, acc, row.ms, R.pick(WB_INTL))
}

const SPECS: ChannelSpec[] = [
  { id: 'dumate', channel: 'dumate', weight: 34, models: DUMATE_MODELS, decorate: (row) => dumateRow(row, false) },
  { id: 'legacy', weight: 7, models: DUMATE_MODELS, decorate: (row) => dumateRow(row, true) },
  { id: 'qwenwork', channel: 'qwenwork', weight: 14, models: QWEN_MODELS, decorate: qwenRow },
  { id: 'traework', channel: 'traework', weight: 18, models: TW_MODELS, decorate: traeworkRow },
  { id: 'qoder', channel: 'qoder', weight: 15, models: QD_MODELS, decorate: qoderRow },
  { id: 'workbuddy', channel: 'workbuddy', weight: 12, models: WB_MODELS, decorate: workbuddyRow },
]

/**
 * 会话键按**会话**分配，不按行分配。
 *
 * 原来五个通道装饰器各写一句 `if (R.chance(0.4)) row.session_key = sess_<随机>`：
 * 每行独立随机、每行一个新随机串，造出来的形态是「每条会话都只有 1 轮」。
 * 分组页要看的正是轮次数、跨度、换号次数——那种数据下三列恒为 1 / 0s / 未换号，
 * 等于这一页从没被验过。所以改成按行序分段：同一段共用一个键，段长有长有短。
 *
 * 键形如真实值（`m:` + 20 位 hex，sha1 前缀），不写 `sess_` 这种界面专属前缀——
 * 假数据长得像真的，才能验出列宽与截断问题。
 */
function assignSessions(rows: ReqLogRow[]) {
  // rows 按时间**降序**（stamps 从最新往回收），所以前段是最近的请求。
  // 只覆盖前 55%，模拟「session_key 是某次上线才开始写的」——覆盖率因此不是
  // 100%，分组页那句「这里的条数不等于用过的会话总数」才有数据能验。
  const upto = Math.floor(rows.length * 0.55)
  // 换号只能换成**同通道**的账号：把搭子的号名贴到 TRAE 行上，
  // 分组页的「用到 N 个账号」就成了跨通道串话，看着像 bug 又像真数据
  const accountsOf = new Map<string, string[]>()
  for (const r of rows) {
    if (!r.account) continue
    const ch = r.channel || 'dumate'
    const list = accountsOf.get(ch) || []
    if (!list.includes(r.account)) list.push(r.account)
    accountsOf.set(ch, list)
  }

  let i = 0
  while (i < upto) {
    // 四成请求不属于任何会话（单发调用、健康探针、CLI 单次问答）
    if (R.chance(0.4)) { i++; continue }
    const ch = rows[i].channel || 'dumate'
    const pool = accountsOf.get(ch) || []
    const turns = R.pick([1, 1, 2, 2, 3, 4, 5, 8, 13])
    const key = `m:${R.hex(20)}`
    // 约六分之一的多轮会话中途换号（粘性失效 / 账号进冷却被摘掉）
    const switchAt = turns > 1 && pool.length > 1 && R.chance(0.16) ? R.int(1, turns - 1) : -1
    const alt = pool.find((n) => n !== rows[i].account) || ''
    let t = 0
    for (; t < turns && i + t < rows.length; t++) {
      const row = rows[i + t]
      // 段不跨通道：一条会话自始至终只打一个上游
      if ((row.channel || 'dumate') !== ch) break
      row.session_key = key
      // attempts 刻意不跟着改：它是逐次选号的原始记录，回填等于编造历史
      if (switchAt >= 0 && t >= switchAt && alt) row.account = alt
    }
    // 按实际分配数推进（跨通道 break 时少于 turns）；一步都没分成就挪一格，
    // 否则这个 while 永远出不去
    i += Math.max(1, t)
  }
}

function buildReqRows(): ReqLogRow[] {
  const now = Date.now()
  // 从新到旧往回走：9 点后密、凌晨稀（指数间隔），走满 14 天为止。间隔不做
  // 整体缩放——缩放会让「昼夜节律」相对时钟漂移，按小时看就又变成均匀的了。
  // 相邻行至少隔 250ms：ts 就是表格的 row-key，不能撞
  const mean = 600_000
  const stamps: number[] = [now - 47_000]
  while (stamps.length < 3000) {
    const prev = stamps[stamps.length - 1]
    const awake = new Date(prev).getHours() >= 9 ? 1 : 0.12
    const gap = Math.max(250, Math.round((-Math.log(1 - R.next()) * mean) / awake))
    if (now - prev + gap > 14 * DAY) break
    stamps.push(prev - gap)
  }

  const seen: Record<string, number> = {}
  const rows = stamps.map((at) => {
    // 权重合计 100，按比例抽通道
    let x = R.next() * 100
    const spec = SPECS.find((s) => (x -= s.weight) < 0) ?? SPECS[SPECS.length - 1]
    const k = (seen[spec.id] = (seen[spec.id] || 0) + 1)
    const row = coreRow(at, spec, k)
    const kind = Math.floor((k - 2) / 2) % 16
    if (k % 2 === 0) earlyEdge(row, kind)
    spec.decorate(row)
    if (k % 2 === 0) lateEdge(row, kind)
    return prune(row)
  })
  // 会话键必须在 prune 之后统一分配：各通道装饰器各写一份会让同一个键在
  // 不同通道里重复出现（分组会把两条无关会话并成一条），且段长无法控制
  assignSessions(rows)
  return rows
}

let reqRows: ReqLogRow[] | null = null

function listReqLogs(req: MockRequest): ReqLogsData {
  const q = req.query
  const days = clamp(qi(q, 'days', 7), 1, 90)
  const limit = clamp(qi(q, 'limit', 50), 1, 500)
  const offset = clamp(qi(q, 'offset', 0), 0, 10_000_000)
  const type = q.get('status') || ''
  const chRaw = (q.get('channel') || '').trim()
  const ch = SPECS.some((s) => s.channel === chRaw) ? (chRaw as Channel) : ''
  const regionRaw = (q.get('region') || '').toLowerCase()
  const region = regionRaw === 'cn' || regionRaw === 'intl' ? regionRaw : ''
  const regional = ch === 'traework' || ch === 'qoder' || ch === 'workbuddy'
  // 会话筛选（分组页点行跳过来）：不接这个参数的话，mock 下那条链路永远
  // 显示全量行，「只看这一条会话」的标记与计数就验不到
  const session = (q.get('session') || '').trim().slice(0, 64)
  const since = Date.now() - days * DAY

  const all = (reqRows ??= buildReqRows()).filter((r) => {
    if (r.ts < since) return false
    // 历史记录没有 channel 字段，归入搭子
    if (ch && !(ch === 'dumate' ? !r.channel || r.channel === 'dumate' : r.channel === ch)) return false
    // 「国内」包含 region 缺失的行；「国际」只看明确 intl 的行
    if (region && regional && (r.region === 'intl' ? 'intl' : 'cn') !== region) return false
    if (session && String(r.session_key || '') !== session) return false
    if (type === 'ok') return r.status >= 200 && r.status < 400
    if (type === 'err') return r.status >= 400 || r.status === 0
    return true
  })
  return {
    rows: all.slice(offset, offset + limit),
    total: all.length,
    limit,
    offset,
    channel: ch,
    session: session || undefined,
    note: '记录由网关逐条落盘，主文件最多 32MB；归档 .1 可配置天数/行数上限，老记录可能已被清理。',
  }
}

// ---- 积分消费明细（上游计费记录；一次转发可能拆成多笔）----
interface PtsAccount {
  id: number
  name: string
  nickname: string
  /** 每天大约几笔；0 = 账单取不到 */
  perDay: number
  /** 账单读取失败的原因 */
  err?: string
  /** 上游回了列表但没给汇总字段 */
  bare?: boolean
}

const PTS_ACCOUNTS: PtsAccount[] = [
  { id: 1, name: '周小舟', nickname: '小舟', perDay: 14 },
  { id: 2, name: 'iMac-备用号', nickname: '阿舟', perDay: 9 },
  { id: 3, name: '公司测试机-Win11', nickname: '', perDay: 6 },
  { id: 4, name: LONG_WEB_NAME, nickname: '超长昵称', perDay: 3, bare: true },
  { id: 5, name: WEB_ACCOUNTS[4].name, nickname: 'ZSF', perDay: 0, err: '出站代理配置错误: Invalid URL' },
  {
    id: 6, name: '账号 6', nickname: '', perDay: 0,
    err: '登录态失效（HTTP 401：BDUSS 已过期，请在「账号管理」重新导入 Cookie；最后一次成功登录 2026-11-28 09:12:07，期间 36 天的请求都走了网页凭证池里的其它账号）',
  },
]

const CONVERSATIONS = [
  '新对话 1', '新对话 2', '新对话 17', 'Python 爬虫报错求助', '帮我写周报', 'GLM-5 模型选型对比', '测试', 'a', '',
  '季度 OKR 拆解与风险清单（草稿 v3，待评审）',
  '【需求评审】智能客服多轮对话意图识别在低资源场景下的数据增强方案、标注规范与验收口径讨论——含附录 A/B/C 三组对比实验的结论、后续排期与负责人',
  'refactor-auth-middleware-to-support-multi-tenant-oauth2-device-flow-with-pkce-token-rotation-and-edge-deployment',
  '基于检索增强生成的企业知识库问答系统在冷启动阶段的质量评估与灰度放量方案复盘涵盖离线评测集构建线上实验设计坏例归因闭环以及与客服工单系统的联动改造和跨团队协作机制',
  '关于在分布式团队中推行异步协作规范时遇到的文档沉淀不足、决策链条过长、跨时区会议开销过大等问题的复盘与改进计划（含 2026 Q1 里程碑）🚀',
  'Very_Long_Conversation_Title_Without_Any_Spaces_Used_To_Stress_Test_Cell_Truncation_And_Tooltip_Display_2026',
]

const PACKAGE_IDS = [
  '', '', 'f6a3c2e1-8b9d-4e7f-a1c5-3d2e1f0a9b8c', 'pkg_20261101_0001', '0',
  'pkg-dumate-wap-package-20261201-annual-plan-enterprise-with-bonus-and-carryover-0123456789abcdef',
  '礼包 🎁 双十一限定',
]

function buildPoints(a: PtsAccount): PointsRecord[] {
  const out: PointsRecord[] = []
  const now = Math.floor(Date.now() / 1000) * 1000
  const count = Math.round(a.perDay * 90 * (0.8 + P.next() * 0.4))
  for (let i = 0; i < count; i++) {
    const x = P.next()
    // 上游的 pointsChange 是带负号的字符串（"-5.58"）：多数几毛到几十，偶发整段长对话
    const points = x < 0.9
      ? -Math.max(0.01, dec(Math.exp(Math.log(0.01) + P.next() * Math.log(6000)), 2))
      : x < 0.97 ? -dec(60 + P.next() * 1200, 2) : 0
    out.push({
      account_id: a.id,
      account: a.name,
      // 上游给的是秒级时间戳
      ts: now - P.int(600, (90 * DAY) / 1000) * 1000,
      points,
      conversation: P.pick(CONVERSATIONS),
      package_id: P.pick(PACKAGE_IDS),
    })
  }
  return out.sort((x, y) => y.ts - x.ts)
}

const ptsRows: Record<number, PointsRecord[]> = {}

function listPointsRecords(req: MockRequest): PointsRecordsData {
  const q = req.query
  const days = clamp(qi(q, 'days', 7), 1, 90)
  const page = clamp(qi(q, 'page', 1), 1, 1000)
  const limit = clamp(qi(q, 'limit', 50), 1, 200)
  const want = q.get('account_id') ? Number(q.get('account_id')) : null
  const since = Date.now() - days * DAY

  const accounts: PointsAccountSummary[] = []
  const merged: PointsRecord[] = []
  let total = 0
  let consumed = 0
  for (const a of PTS_ACCOUNTS) {
    if (want && a.id !== want) continue
    const summary: PointsAccountSummary = { id: a.id, name: a.name, nickname: a.nickname, ok: !a.err }
    accounts.push(summary)
    if (a.err) {
      summary.error = a.err
      continue
    }
    const all = (ptsRows[a.id] ??= buildPoints(a)).filter((r) => r.ts >= since)
    // 全部账号时每个账号只给最新 limit 条；选定账号才按上游页码翻页
    merged.push(...(want ? all.slice((page - 1) * limit, page * limit) : all.slice(0, limit)))
    total += all.length
    const sum = all.reduce((s, r) => s + Math.abs(r.points), 0)
    if (!a.bare) {
      summary.total_count = all.length
      summary.consumed_points = dec(sum, 2)
      consumed += sum
    }
  }
  // 合并成一条按时间倒序的流：分账号各列一张看不出「同一时刻哪几笔在一起」
  merged.sort((x, y) => y.ts - x.ts)
  return {
    rows: merged,
    total,
    consumed_points: dec(consumed, 2),
    page,
    limit,
    days,
    accounts,
    note: '数据来自上游计费记录，与本地请求日志不是一一对应：一次转发可能拆成多笔扣费。',
  }
}

// ---- 操作流水（签到 / 任务 / 抽奖 / 自动发放）----
interface ActAccount {
  id: number
  name: string
  /** 起始余额（小数 = 有零头） */
  base: number
  /** 登录态已失效：签到恒失败 */
  broken?: boolean
  /** 多少天前被删除：只留删除前的记录 */
  gone?: number
}

const ACT_ACCOUNTS: ActAccount[] = [
  { id: 1, name: '周小舟', base: 1284 },
  { id: 2, name: 'iMac-备用号', base: 366 },
  { id: 3, name: '公司测试机-Win11', base: 58.42 },
  { id: 4, name: LONG_WEB_NAME, base: 0 },
  { id: 5, name: WEB_ACCOUNTS[4].name, base: 128730.55 },
  { id: 6, name: '账号 6', base: 0, broken: true },
  // 已删除的账号：记录里只剩写入当时冻结的名字
  { id: 9, name: '账号 9', base: 210, gone: 61 },
]

const RECORD_TYPES: Record<string, string> = {
  checkin: '签到', task: '任务', draw: '抽奖', reward: '每日奖励', grant: '自动发放',
}

const TASKS: ReadonlyArray<readonly [string, number]> = [
  ['每日浏览资讯 3 篇', 5],
  ['分享一篇资讯到微信', 10],
  ['使用 AI 搜索 2 次', 5],
  ['发布一条动态', 15],
  ['完成新手引导：关注 3 位创作者', 20],
  ['邀请好友注册（双方各得 50 积分）', 50],
  ['参与「AI 代码助手体验官」问卷调研并提交一份不少于 300 字的使用反馈，审核通过后发放积分（每个账号仅限一次）', 30],
  ['限时活动：国庆专区签到抽奖，连续 7 天不掉队可额外获得 66 积分与限定头像框 🎉（活动时间 2026/10/01 10:00 — 2026/10/08 23:59）', 66],
]

const PRIZES: ReadonlyArray<readonly [string, string, number]> = [
  ['5 积分', 'points', 5], ['10 积分', 'points', 10], ['50 积分', 'points', 50], ['100 积分', 'points', 100],
  ['限时头像框 · 国庆限定 🎉', 'badge', 0], ['7 天会员体验卡', 'member', 0], ['谢谢参与，再接再厉', 'none', 0],
]

const GRANT_NOTES = [
  '服务端每日登录奖励', '连续签到 7 天额外奖励', '服务端每日登录奖励（补记：网关当天 00:07 才查到）',
  '活动奖励：冬季创作激励计划第 3 期 · 连续登录 14 天档位，由服务端于零点自动发放，无需手动领取',
]

const CHECKIN_ERRORS = [
  '登录态失效（HTTP 401：BDUSS 已过期，请重新导入 Cookie）',
  '网络错误：read ETIMEDOUT（出站代理 127.0.0.1:7890 未响应，已重试 2 次）',
  '出站代理配置错误: Invalid URL',
  '上游返回繁忙：HTTP 529 {"code":50329,"msg":"系统开小差了，请稍后再试","trace_id":"0af7651916cd43dd8448eb211c80319c"}，签到接口在 3 次重试（间隔 2s/4s/8s）后仍不可用，本轮跳过，等待下一轮定时任务',
]

const TASK_ERRORS = [
  '任务上报失败：HTTP 429 {"code":"rate_limited","msg":"操作过于频繁，请稍后再试"}',
  '发消息失败：模型 glm-5.3 返回空响应（finish_reason=content_filter），任务未完成，未上报',
]

type TaskRecord = ActivityRecord & { ms?: number; expected_points?: number }

/** 记录对外展示的时间：自动发放是补记的，按 granted_at 排序与归天 */
function effTs(r: ActivityRecord): number {
  return r.type === 'grant' && r.granted_at ? r.granted_at : r.ts
}

function buildActivity(): ActivityRecord[] {
  const out: ActivityRecord[] = []
  const midnight = new Date()
  midnight.setHours(0, 0, 0, 0)
  const start = midnight.getTime()
  const balance = new Map<number, number>(ACT_ACCOUNTS.map((a): [number, number] => [a.id, a.base]))
  for (let d = 179; d >= 0; d--) {
    const day0 = start - d * DAY
    for (const a of ACT_ACCOUNTS) {
      if (a.gone !== undefined && d < a.gone) continue
      let bal = balance.get(a.id) ?? a.base
      const idle = !a.broken && A.chance(0.06) // 那天没签（机器没开 / 定时器没跑）

      // 自动发放是补记的：ts 是查到的时刻，对外展示 granted_at（服务端 00:00 发的）
      if (!a.broken && !idle && A.chance(0.9)) {
        const give = A.pick([30, 30, 30, 30, 20, 50, 100])
        out.push({
          ts: day0 + A.int(4, 540) * 60000,
          type: 'grant',
          account_id: a.id,
          account: a.name,
          ok: true,
          source: 'server',
          granted_at: day0,
          note: A.pick(GRANT_NOTES),
          points_delta: give,
          points_before: dec(bal, 2),
          points_after: dec(bal + give, 2),
          total_points: dec(bal + give, 2),
        })
        bal += give
      }

      const x = A.next()
      // 登录态失效的账号：签到恒失败，一行行红色错误夹在其它账号的成功行之间
      const result = idle ? null : a.broken ? 'failed' : x < 0.86 ? 'claimed' : x < 0.95 ? 'already' : 'failed'
      if (result) {
        const checkin: ActivityRecord = {
          ts: day0 + A.int(0, 30) * 60000 + A.int(0, 59) * 1000,
          type: 'checkin',
          account_id: a.id,
          account: a.name,
          ok: result !== 'failed',
          result,
          total_times: A.int(1, 36),
        }
        if (result === 'claimed') {
          const give = A.pick([30, 50, 100])
          checkin.points_delta = give
          checkin.points_before = dec(bal, 2)
          checkin.points_after = dec(bal + give, 2)
          bal += give
        } else {
          // 没打发放接口（今日已签）或签到失败：没有差值，不折成 0
          checkin.points_delta = null
          if (result === 'failed') checkin.error = A.pick(CHECKIN_ERRORS)
        }
        out.push(checkin)
      }

      const nTasks = a.broken ? 0 : A.int(0, 3)
      for (let i = 0; i < nTasks; i++) {
        const [title, reward] = TASKS[A.int(0, TASKS.length - 1)]
        const via = A.pick(['query-then-complete', 'query-then-complete', 'complete-only', 'noop'])
        const failed = A.chance(0.04)
        const already = !failed && via !== 'noop' && A.chance(0.25)
        const paid = !failed && via !== 'noop' && !already
        const task: TaskRecord = {
          ts: day0 + A.int(31, 1400) * 60000,
          type: 'task',
          account_id: a.id,
          account: a.name,
          ok: !failed,
          task_id: A.int(1001, 1099),
          title,
          via,
          already,
          ms: A.int(900, 9800),
          expected_points: reward,
          ...(paid ? { points_delta: reward, points_before: dec(bal, 2), points_after: dec(bal + reward, 2) } : {}),
          ...(already ? { points_delta: 0, points_before: dec(bal, 2), points_after: dec(bal, 2) } : {}),
          ...(failed ? { error: A.pick(TASK_ERRORS), points_delta: null, points_before: null, points_after: null } : {}),
        }
        if (paid) bal += reward
        out.push(task)
      }

      if (!a.broken && A.chance(0.55)) {
        const failed = A.chance(0.03)
        const prize = A.pick(PRIZES)
        const draw: ActivityRecord = {
          ts: day0 + A.int(31, 1400) * 60000,
          type: 'draw',
          account_id: a.id,
          account: a.name,
          ok: !failed,
          count: failed ? 0 : A.int(1, 3),
        }
        if (failed) {
          draw.error = '抽奖失败：今日抽奖次数已用完，请明日再来（HTTP 400 code=30012）'
          draw.points_delta = null
          draw.points_before = null
          draw.points_after = null
        } else {
          draw.prize = prize[0]
          draw.prize_type = prize[1]
          draw.prize_value = prize[2]
          // 实物 / 头像框类奖品不进余额，差值如实是 0
          draw.points_delta = prize[2]
          draw.points_before = dec(bal, 2)
          draw.points_after = dec(bal + prize[2], 2)
          bal += prize[2]
        }
        out.push(draw)
      }
      balance.set(a.id, bal)
    }
  }
  return out.sort((x, y) => effTs(y) - effTs(x))
}

let activity: ActivityRecord[] | null = null

/** 按账号 + 日期聚合（日历视图用）。只按天数过滤，与后端 dailySummary 同口径 */
function dailySummary(rows: ActivityRecord[], since: number): DailySummary[] {
  const by = new Map<number, DailySummary>()
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    const at = effTs(r)
    if (at < since) continue
    let d = by.get(r.account_id)
    if (!d) by.set(r.account_id, (d = { account_id: r.account_id, account: r.account, days: {}, counts: {} }))
    const day = new Date(at).toISOString().slice(0, 10)
    d.days[day] ??= {}
    d.days[day][r.type] = (d.days[day][r.type] || 0) + 1
    d.counts[r.type] = (d.counts[r.type] || 0) + 1
  }
  return [...by.values()]
}

/**
 * 会话分组（GET /reqlogs/sessions）。分组口径与后端 routes/reqlogs.js 一致：
 * 只统计有键的行，空键整体排除（当成一个会话会造出吞掉全部历史行的假桶），
 * 覆盖率原样给出。换号次数 = 不同账号数 - 1。
 */
function listSessions(req: MockRequest): SessionsData {
  const q = req.query
  const days = clamp(qi(q, 'days', 7), 1, 90)
  const chRaw = (q.get('channel') || '').trim()
  const ch = SPECS.some((s) => s.channel === chRaw) ? (chRaw as Channel) : ''
  const since = Date.now() - days * DAY

  const map = new Map<string, SessionGroup & { _accounts: Set<string>; _accountEvents: Array<{ ts: number; account: string; seq: number }>; _missingAccountRows: number; _models: Set<string>; _channels: Set<string>; _msSum: number; _msN: number }>()
  let totalRows = 0
  let keyedRows = 0
  for (const r of (reqRows ??= buildReqRows())) {
    if (r.ts < since) continue
    if (ch && !(ch === 'dumate' ? !r.channel || r.channel === 'dumate' : r.channel === ch)) continue
    totalRows++
    const key = String(r.session_key || '')
    if (!key) continue
    keyedRows++
    let s = map.get(key)
    if (!s) {
      s = {
        session_key: key, turns: 0, failed: 0, tokens: 0, account_count: 0, switches: 0,
        accounts: [], models: [], channels: [], first_ts: r.ts, last_ts: r.ts,
        duration_ms: 0, avg_ms: null,
        _accounts: new Set(), _accountEvents: [], _missingAccountRows: 0,
        _models: new Set(), _channels: new Set(), _msSum: 0, _msN: 0,
      }
      map.set(key, s)
    }
    s.turns++
    if (r.status >= 400 || r.status === 0) s.failed++
    s.tokens += r.total_tokens || 0
    s._msSum += r.ms || 0
    if (r.ms) s._msN++
    if (r.account) {
      s._accounts.add(r.account)
      s._accountEvents.push({ ts: r.ts, account: r.account, seq: s._accountEvents.length })
    } else {
      s._missingAccountRows++
    }
    if (r.model) s._models.add(r.model)
    if (r.channel) s._channels.add(r.channel)
    if (r.ts < s.first_ts) s.first_ts = r.ts
    if (r.ts > s.last_ts) s.last_ts = r.ts
  }

  const sessions: SessionGroup[] = Array.from(map.values())
    .map(({ _accounts, _accountEvents, _missingAccountRows, _models, _channels, _msSum, _msN, ...s }) => {
      // 与后端同口径：时间正序，同毫秒用 seq 反向定序（seq 大 = 更旧）
      const events = _accountEvents.sort((a, b) => a.ts - b.ts || b.seq - a.seq)
      let switches: number | null = null
      if (_missingAccountRows === 0 && events.length > 0) {
        switches = 0
        for (let i = 1; i < events.length; i++) {
          if (events[i].account !== events[i - 1].account) switches++
        }
      }
      return {
        ...s,
        account_count: _accounts.size,
        switches,
        accounts: Array.from(_accounts).slice(0, 6),
        models: Array.from(_models).slice(0, 6),
        channels: Array.from(_channels),
        duration_ms: s.last_ts - s.first_ts,
        avg_ms: _msN ? Math.round(_msSum / _msN) : null,
      }
    })
    .sort((a, b) => b.last_ts - a.last_ts || b.turns - a.turns)

  return {
    days,
    channel: ch,
    sessions,
    total: sessions.length,
    coverage: {
      total_rows: totalRows,
      keyed_rows: keyedRows,
      share: totalRows ? Math.round((keyedRows / totalRows) * 1000) / 10 : 0,
    },
    note: 'session_key 是 system + 首条 user + 首条 assistant 的内容指纹，不是会话 id：'
      + '同样的开场白隔几天再出现会落进同一行，所以「跨度」可能远大于一次连续对话。',
  }
}

function listActivity(req: MockRequest): RecordsData {
  const q = req.query
  const limit = clamp(qi(q, 'limit', 200) || 200, 1, 1000)
  const accountId = q.get('account_id') ? Number(q.get('account_id')) : null
  const type = q.get('type')
  const days = clamp(qi(q, 'days', 30), 1, 180)
  const since = Date.now() - days * DAY

  const all = (activity ??= buildActivity())
  const hit = all.filter((r) =>
    effTs(r) >= since
    && (!accountId || Number(r.account_id) === Number(accountId))
    && (!type || r.type === type))
  return {
    rows: hit.slice(0, limit),
    total: hit.length,
    days,
    daily: dailySummary(all, since),
    types: RECORD_TYPES,
  }
}

export default [
  { method: 'GET', path: '/reqlogs', handler: listReqLogs },
  { method: 'GET', path: '/reqlogs/sessions', handler: listSessions },
  { method: 'GET', path: '/reqlogs/points-records', handler: listPointsRecords },
  { method: 'GET', path: '/web-accounts/records', handler: listActivity },
] satisfies MockRoute[]
