import type { AxiosRequestConfig } from 'axios'

/**
 * 开发态假数据（`npm run dev:mock`）的路由契约。
 *
 * 只在 dev server + `--mode mock` 下装载（见 main.ts），生产构建里
 * `import.meta.env.MODE === 'mock'` 被静态折叠成 false，整个目录不进包。
 * 同时 vite.config 在 mock 模式下把 /api 代理指向死端口——没被 mock 的
 * 请求只会得到代理错误，**不可能漏到真实的 9081**。
 */

/** mock 路由拿到的请求信息（已从 axios config 拆好） */
export interface MockRequest {
  /** 大写方法名：GET / POST / PUT / PATCH / DELETE */
  method: string
  /** 去掉 /api/admin 前缀和 query 的路径，如 '/web-accounts/12/status' */
  path: string
  /** query 参数（路径里的与 axios params 合并后的结果） */
  query: URLSearchParams
  /** JSON 请求体（没有请求体或解析失败则为 undefined） */
  body: any
  /** 路由用正则匹配时带捕获组的结果；精确匹配时为 null */
  match: RegExpExecArray | null
  /** 原始 axios 配置（一般用不到，responseType 等在这里） */
  config: AxiosRequestConfig
}

export type MockHandler = (req: MockRequest) => unknown

export interface MockRoute {
  /** 大写方法名 */
  method: string
  /** 精确路径（不含 query），或匹配 path 的正则（动态段用它） */
  path: string | RegExp
  /** 返回值原样成为 response.data（HTTP 200） */
  handler: MockHandler
}

/**
 * handler 抛它 = 返回非 2xx。调用方走 axios 的错误分支：
 * `err.response.status` / `err.response.data` 就是这里的两个参数。
 */
export class MockHttpError extends Error {
  constructor(public status: number, public data: unknown) {
    super(`mock http ${status}`)
    this.name = 'MockHttpError'
  }
}

/** 小工具：query 里的整数（缺省/非法时回退） */
export function qint(q: URLSearchParams, key: string, fallback: number): number {
  const v = Number(q.get(key))
  return Number.isFinite(v) && q.get(key) !== null ? v : fallback
}

/** 小工具：稳定的伪随机数（同一个种子每次给同一个数，假数据可复现） */
export function seeded(seed: number) {
  let s = seed >>> 0 || 1
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
