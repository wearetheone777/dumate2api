import axios, { AxiosError, AxiosHeaders } from 'axios'
import type { AxiosAdapter } from 'axios'
import client from '@/api/client'
import type { MockRequest } from './types'
import { MockHttpError } from './types'
import { routes } from './registry'
import { nextStreamRow, nextChatEvent } from './stream'

const PREFIX = '/api/admin'
const BASE_DELAY = 120

/** 没被假数据覆盖到的接口（`window.__mockMisses` 同步一份），补数据时照着它加 */
export const mockMisses: string[] = []

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function parseBody(data: unknown): unknown {
  if (typeof data !== 'string') return data
  try {
    return JSON.parse(data)
  } catch {
    return data
  }
}

function splitUrl(url: string, base: string) {
  const u = new URL(url, base)
  return {
    path: u.pathname.startsWith(PREFIX) ? u.pathname.slice(PREFIX.length) || '/' : u.pathname,
    query: u.searchParams,
  }
}

/** 按注册顺序找第一条匹配的路由；都没中就记一笔并回 501——绝不落到真网络 */
async function dispatch(req: MockRequest): Promise<unknown> {
  for (const route of routes) {
    if (route.method !== '*' && route.method !== req.method) continue
    if (typeof route.path === 'string') {
      if (route.path !== req.path) continue
    } else {
      const m = route.path.exec(req.path)
      if (!m) continue
      req.match = m
    }
    return route.handler(req)
  }
  const key = `${req.method} ${req.path}`
  if (!mockMisses.includes(key)) {
    mockMisses.push(key)
    console.warn('[mock] 假数据没覆盖这个接口：', key)
  }
  throw new MockHttpError(501, { error: `假数据没覆盖这个接口（${key}）` })
}

const adapter: AxiosAdapter = async (config) => {
  // getUri 会按 axios 自己的规则拼 baseURL、路径里的 query 和 params
  const { path, query } = splitUrl(axios.getUri(config), 'http://mock.local')
  const req: MockRequest = {
    method: (config.method || 'get').toUpperCase(),
    path,
    query,
    body: parseBody(config.data),
    match: null,
    config,
  }
  // 模拟一点网络延迟，loading 态才看得见
  await sleep(BASE_DELAY + (req.method === 'GET' ? 0 : 120))
  const headers = new AxiosHeaders({ 'content-type': 'application/json' })
  try {
    const data = await dispatch(req)
    const asBlob = config.responseType === 'blob' || config.responseType === 'arraybuffer'
    return {
      // 下载类接口（备份导出等）拿到的就是一个 Blob，内容是 JSON——够走通保存流程
      data: asBlob
        ? new Blob([typeof data === 'string' ? data : JSON.stringify(data, null, 2)], { type: 'application/json' })
        : data,
      status: 200,
      statusText: 'OK',
      headers,
      config,
    }
  } catch (e) {
    if (e instanceof MockHttpError) {
      // 伪装成 axios 的错误分支：调用方读的 err.response.status / .data 与真实一致
      throw new AxiosError(
        `Request failed with status code ${e.status}`,
        e.status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
        config,
        {},
        { data: e.data, status: e.status, statusText: 'Mock', headers, config },
      )
    }
    throw e
  }
}

/** fetch 不经过 axios（流式聊天、下载直链），单独兜一层：/api/ 下一律不出浏览器 */
function installFetchGuard() {
  const orig = window.fetch.bind(window)
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!url.startsWith('/api/')) return orig(input, init)
    const { path, query } = splitUrl(url, location.origin)
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (path === '/chatlab/chat' && JSON.parse(String(init?.body || '{}')).stream) {
      return new Response(chatStream(), { headers: { 'content-type': 'text/event-stream' } })
    }
    try {
      const data = await dispatch({
        method: (init?.method || 'GET').toUpperCase(),
        path,
        query,
        body: parseBody(init?.body),
        match: null,
        config: {},
      })
      return json(200, data)
    } catch (e) {
      if (e instanceof MockHttpError) return json(e.status, e.data)
      throw e
    }
  }
}

/** 聊天测试台的流式回答：meta → 思维链 → 正文 → usage → done，与后端 SSE 帧同构 */
function chatStream() {
  const enc = new TextEncoder()
  const frame = (evt: unknown) => enc.encode(`data: ${JSON.stringify(evt)}\n\n`)
  return new ReadableStream<Uint8Array>({
    async start(ctrl) {
      for (;;) {
        const evt = nextChatEvent()
        if (!evt) break
        ctrl.enqueue(frame(evt))
        await sleep(evt.type === 'delta' || evt.type === 'reasoning' ? 60 : 120)
      }
      ctrl.close()
    },
  })
}

/** EventSource（运行日志跟随）不走 axios，换成一个会自己吐行的假连接 */
function installEventSourceMock() {
  class MockEventSource extends EventTarget {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSED = 2
    readyState = 0
    onopen: ((ev: Event) => void) | null = null
    onmessage: ((ev: MessageEvent) => void) | null = null
    onerror: ((ev: Event) => void) | null = null
    private timer = 0
    constructor(public url: string) {
      super()
      setTimeout(() => {
        this.readyState = 1
        this.onopen?.(new Event('open'))
        const { query } = splitUrl(url, location.origin)
        const push = () => {
          const row = nextStreamRow(query)
          if (row) this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(row) }))
        }
        push()
        this.timer = window.setInterval(push, 1200)
      }, 200)
    }
    close() {
      this.readyState = 2
      clearInterval(this.timer)
    }
  }
  window.EventSource = MockEventSource as unknown as typeof EventSource
}

export function installMock() {
  client.defaults.adapter = adapter
  installFetchGuard()
  installEventSourceMock()
  ;(window as unknown as { __mockMisses: string[] }).__mockMisses = mockMisses
  console.info('[mock] 假数据已启用：任何用户名密码都能登录，用户名 viewer 进只读视角')
}
