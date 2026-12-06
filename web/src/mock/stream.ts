import { seeded } from './types'

/**
 * 流式假数据（不进路由表）：
 * - nextStreamRow 给假的 EventSource（运行日志跟随）逐行吐
 * - nextChatEvent 给聊天测试台的 SSE 回答逐帧吐
 */

const LEVELS = ['log', 'log', 'log', 'warn', 'error'] as const
const CHS = ['chat', 'task', 'sys'] as const
const rnd = seeded(20261206)

const pick = <T,>(arr: readonly T[]) => arr[Math.floor(rnd() * arr.length)]

const TEMPLATES: Array<{ ch: (typeof CHS)[number]; level: (typeof LEVELS)[number]; text: string }> = [
  { ch: 'chat', level: 'log', text: 'POST /v1/chat/completions 200 1843ms model=gpt-5.1-codex-max in=8123 out=1902' },
  { ch: 'chat', level: 'log', text: 'POST /v1/messages 200 612ms model=claude-sonnet-4-5-20250929 stream=true account=搭子-主号' },
  { ch: 'chat', level: 'warn', text: '上游 429：请求过于频繁，已切到备用账号 搭子-小号②（3/5）' },
  { ch: 'chat', level: 'error', text: '上游 502 Bad Gateway：dumate 网关在 30.0s 内没有返回首帧，已 failover' },
  {
    ch: 'chat',
    level: 'error',
    text: `Error: upstream request failed\n    at ProxyRequest.forward (C:\\code\\claude\\dumate2api\\src\\proxy.js:412:19)\n    at async ProxyRequest.handle (C:\\code\\claude\\dumate2api\\src\\server.js:980:5)\n    at async Server.handleRequest (C:\\code\\claude\\dumate2api\\src\\server.js:301:9)  cause: connect ETIMEDOUT 1.2.3.4:443`,
  },
  {
    ch: 'task',
    level: 'log',
    text: '自动签到：账号「这是一个特别特别长的昵称用来测试日志换行与省略号是否正常工作的小号」签到成功，积分 +50，当前余额 12,345',
  },
  { ch: 'task', level: 'warn', text: '余额刷新跳过：账号 搭子-测试⑨ 处于冷却期（剩余 4 分 12 秒），下一次自动重试在 03:15:00 🕒' },
  { ch: 'task', level: 'log', text: '任务调度：balance-refresh 完成，成功 18 / 失败 2，耗时 8.4s' },
  { ch: 'sys', level: 'log', text: '服务器已启动：网关 9080，管理端 9081，通道 dumate（国内版）' },
  { ch: 'sys', level: 'warn', text: '检测到 livecfg.json 在运行期被外部修改，已热加载 3 个字段（throttle.qoder.maxConcurrency 等）' },
  { ch: 'sys', level: 'log', text: '保活：向 5 个账号发送心跳，全部成功，平均往返 412ms' },
  { ch: 'sys', level: 'error', text: '写入 requests.jsonl 失败：EBUSY: resource busy or locked, open \\\\nas\\dumate\\logs\\requests-2026-12-06.jsonl，已进入重试队列' },
]

let seq = 1000
/** 按连接的筛选条件挑一条能过筛的行；筛不出（比如同时要 error + task）就返回 null */
export function nextStreamRow(query: URLSearchParams): import('@/api/traeruntime').ServerLogRow | null {
  const level = query.get('level') || ''
  const ch = query.get('channel') || ''
  const pool = TEMPLATES.filter((t) => (!level || t.level === level) && (!ch || t.ch === ch))
  const t = pool.length ? pick(pool) : null
  if (!t) return null
  return { ts: Date.now(), level: t.level, text: `[${new Date().toISOString()}] ${t.text}`, seq: ++seq, ch: t.ch }
}

const ANSWER =
  '这是一段假数据回答，用来验证流式输出时的排版：当回答足够长时，气泡应该正常换行而不是把容器撑破。\n\n' +
  '要点一：顶栏在 1280px 下保持单行；\n要点二：窄屏下通道切换可以横向滑动；\n要点三：表格比卡片宽时自己出横向滚动条。\n\n' +
  '```js\nconst ok = rows.every((r) => r.status === 200)\nconsole.log(ok)\n```'
const REASONING = '用户想要一段足够长的回答来检查换行与代码块的渲染，我需要覆盖普通段落、列表和代码块三种形态……'

let chatPos = 0
let reasoningPos = 0
let usageSent = false
let metaSent = false
let doneSent = false

function resetChat() {
  chatPos = 0
  reasoningPos = 0
  usageSent = false
  metaSent = false
  doneSent = false
}

/** 一帧一帧地吐；吐完返回 null。每次重新从头开始时自动复位 */
export function nextChatEvent(): Record<string, unknown> | null {
  if (doneSent) resetChat()
  if (!metaSent) {
    metaSent = true
    return { type: 'meta', account: '搭子-主号（假数据）' }
  }
  if (reasoningPos < REASONING.length) {
    const text = REASONING.slice(reasoningPos, reasoningPos + 6)
    reasoningPos += 6
    return { type: 'reasoning', text }
  }
  if (chatPos < ANSWER.length) {
    const text = ANSWER.slice(chatPos, chatPos + 5)
    chatPos += 5
    return { type: 'delta', text }
  }
  const usage = { prompt_tokens: 1834, completion_tokens: 421, total_tokens: 2255 }
  if (!usageSent) {
    usageSent = true
    return { type: 'usage', usage }
  }
  doneSent = true
  return { type: 'done', usage, account: '搭子-主号（假数据）', cost: 23, costNote: '假数据' }
}
