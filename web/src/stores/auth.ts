import { computed, reactive } from 'vue'
import client, { setUnauthorizedHandler } from '@/api/client'

export interface User {
  username: string
  role: string
}

export const auth = reactive({
  user: null as User | null,
  async load() {
    try {
      const { data } = await client.get('/auth/me')
      this.user = data
    } catch {
      this.user = null
    }
    return this.user
  },
  async login(username: string, password: string) {
    const { data } = await client.post('/auth/login', { username, password })
    this.user = { username: data.username, role: data.role }
    return this.user
  },
  async logout() {
    // 服务端注销失败也要清本地会话：否则用户既登不出去、页面又不断 401
    try {
      await client.post('/auth/logout')
    } finally {
      this.user = null
    }
  },
})

// 会话失效（router.js 的 {error:'unauthorized'}）时同步清空本地 user：
// 只改 hash 会让后退键绕过守卫，拿着过期会话再请求一轮
setUnauthorizedHandler(() => { auth.user = null })

// viewer 是只读角色：非 GET 的管理操作服务端一律 403，前端据此隐藏
// 写按钮（服务端过滤才是权威，这里只是别让用户点到必然失败的按钮）。
// 独立导出而不是挂在 auth 上——reactive 字面量内自引用会让 TS 推导失败。
export const isAdmin = computed(() => auth.user?.role === 'admin')
