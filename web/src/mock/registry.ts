import type { MockRoute } from './types'
import users from './handlers/users'
import dashboard from './handlers/dashboard'
import logs from './handlers/logs'
import keys from './handlers/keys'
import ops from './handlers/ops'
import channels from './handlers/channels'
import models from './handlers/models'
import chatlab from './handlers/chatlab'
import accounts from './handlers/accounts'
import opsPages from './handlers/ops-pages'
import runtime from './handlers/runtime'

/** 顺序即匹配顺序：精确路由多的模块放前面，通配/正则路由放后面 */
export const routes: MockRoute[] = [...users, ...dashboard, ...logs, ...keys, ...ops, ...channels, ...models, ...chatlab, ...accounts, ...opsPages, ...runtime]
