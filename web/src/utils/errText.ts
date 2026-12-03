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
  if (status === 502 || status === 503) return `服务暂不可用（HTTP ${status}）——请确认网关进程在运行后重试`
  if (status != null && status >= 500) return `服务内部错误（HTTP ${status}）`
  // 浏览器/axios 的网络层错误没有 response；不要冤枉密码或账号
  if (!x.response && /network|failed to fetch|load failed/i.test(x.message || '')) {
    return '无法连接服务（网络断开或服务未启动）'
  }
  if (x.name === 'CanceledError' || x.name === 'AbortError') return ''
  return x.message || fallback
}

// 失败文案 → 「下一步该做什么」。只认几类**语义明确**的高频失败：
// 没有可用账号 / 凭证失效 / 额度耗尽 / 限流。识别不出就原样返回，不猜。
// 只做展示层拼接，不改请求；已经自带指引的文案不重复追加。
const ACTION_HINTS: Array<[RegExp, string]> = [
  [/没有可用账号|无可用账号|所有账号均调用失败|全部禁用|冷却中|没有(国际|国内)账号/, '到「账号管理」添加或启用账号后重试'],
  [/refresh token.*(过期|失效)|access token.*(过期|失效)|凭证.*(过期|失效)/i, '到「账号管理」重新登录该账号'],
  [/额度.*(不足|耗尽)|积分.*(不足|耗尽)|余额不足|quota.*(exceeded|exhausted)/i, '到「积分明细」查看余额，必要时签到领取'],
  [/限流|排队|请求过于频繁|too many requests|HTTP 429/i, '稍后重试；持续出现可到「通道风控」检查冷却设置'],
]

export function withActionHint(message: string | null | undefined): string {
  const msg = String(message || '').trim()
  if (!msg) return msg
  // 文案里已经带了具体页面指引就不再叠——重复两句「去账号管理」比没有更糟
  if (/「账号管理」|「积分明细」|「通道风控」|请先添加/.test(msg)) return msg
  for (const [re, hint] of ACTION_HINTS) {
    if (re.test(msg)) return `${msg}——${hint}`
  }
  return msg
}
