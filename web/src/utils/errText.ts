// web/src/utils/errText.ts - axios 失败到人话的统一口径（纯展示层）
//
// 页面里 178 处 `e?.response?.data?.error || e?.message` 的组合里，有相当一部分
// 在后端没给 error 字段时露出 `Request failed with status code 500`——用户分不清
// 是登录过期、没权限、服务没起、请求超时还是上游报错。这里只做**文案归类**，
// 不改请求本身：有后端明确错误时原样优先，没给时才按 status/code 说人话。

export interface ErrLike {
  message?: string
  code?: string
  name?: string
  response?: { status?: number; data?: { error?: string; message?: string } }
}

export function errText(e: unknown, fallback = '请求失败'): string {
  const x = (e || {}) as ErrLike
  const backend = x.response?.data?.error || x.response?.data?.message
  if (backend) return String(backend)
  const status = x.response?.status
  if (status === 401) return '登录已过期，请重新登录'
  if (status === 403) return '当前账户没有权限执行此操作'
  if (status === 404) return '接口不存在（服务版本可能不匹配）'
  if (status === 429) return '请求过于频繁，稍后再试'
  if (status === 408 || status === 504 || x.code === 'ECONNABORTED') return '请求超时（上游未在时限内响应）'
  if (status != null && status >= 500) return `服务内部错误（HTTP ${status}）`
  // 浏览器/axios 的网络层错误没有 response；不要冤枉密码或账号
  if (!x.response && /network|failed to fetch|load failed/i.test(x.message || '')) {
    return '无法连接服务（网络断开或服务未启动）'
  }
  if (x.name === 'CanceledError' || x.name === 'AbortError') return ''
  return x.message || fallback
}
