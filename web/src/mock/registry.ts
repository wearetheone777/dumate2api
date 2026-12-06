import type { MockRoute } from './types'
import users from './handlers/users'
import dashboard from './handlers/dashboard'
import logs from './handlers/logs'

/** 顺序即匹配顺序：精确路由多的模块放前面，通配/正则路由放后面 */
export const routes: MockRoute[] = [...users, ...dashboard, ...logs]
