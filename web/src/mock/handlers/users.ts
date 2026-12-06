import type { MockRoute } from '../types'
import { MockHttpError } from '../types'

/**
 * 登录与会话。假数据模式下任何用户名密码都能进：
 * 用户名正好是 viewer 时给只读视角，其余一律 admin——用来对照两种角色看到的页面。
 */
interface MockUser {
  username: string
  role: 'admin' | 'viewer'
}

let session: MockUser | null = null
// 会话放 sessionStorage：dev 期间改代码会整页刷新，只放内存的话每次刷新都得重登
try {
  const saved = sessionStorage.getItem('dm2a.mock.session')
  if (saved) session = JSON.parse(saved) as MockUser
} catch { /* 隐私模式等拿不到 storage 时就退回只放内存 */ }

function setSession(next: MockUser | null) {
  session = next
  try {
    if (next) sessionStorage.setItem('dm2a.mock.session', JSON.stringify(next))
    else sessionStorage.removeItem('dm2a.mock.session')
  } catch { /* 同上 */
  }
}

export default [
  {
    method: 'GET',
    path: '/auth/me',
    handler: () => {
      if (!session) throw new MockHttpError(401, { error: 'unauthorized' })
      return { username: session.username, role: session.role }
    },
  },
  {
    method: 'POST',
    path: '/auth/login',
    handler: (req) => {
      const { username } = (req.body ?? {}) as { username?: string }
      setSession({ username: username || 'admin', role: username === 'viewer' ? 'viewer' : 'admin' })
      return { username: session!.username, role: session!.role }
    },
  },
  {
    method: 'POST',
    path: '/auth/logout',
    handler: () => {
      setSession(null)
      return { ok: true }
    },
  },
] satisfies MockRoute[]
