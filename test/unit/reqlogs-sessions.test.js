// test/unit/reqlogs-sessions.test.js - 会话分组 /sessions 的换号计数口径
//
// 放在 test/unit/ 而不是顶层 test/：verify 的单测步只扫 test/unit/*.test.js，
// 顶层的只在 npm test 跑。这是纯函数级单测（打桩 reqlog.read），两边都该覆盖。
const test = require('node:test')
const assert = require('node:assert/strict')
const reqlog = require('../../src/reqlog')
const { routes } = require('../../src/admin/routes/reqlogs')

/** 打桩 reqlog.read 直接喂行，返回 /sessions 的响应体 */
function callSessions(rows) {
  const route = routes.find((r) => r.path === '/sessions')
  const originalRead = reqlog.read
  let body = ''
  const res = {
    writeHead(status) { this.status = status },
    end(value) { body = value },
  }
  reqlog.read = () => ({ rows })
  try {
    route.handler({ req: { url: '/api/admin/reqlogs/sessions?days=7' }, res })
  } finally {
    reqlog.read = originalRead
  }
  assert.equal(res.status, 200)
  return JSON.parse(body)
}

function row(ts, account) {
  return { ts, session_key: 'm:test', status: 200, total_tokens: 10, ms: 100, channel: 'dumate', ...(account ? { account } : {}) }
}

test('switches 按时间正序数相邻账号变化，A→B→A 记 2 次（不是不同账号数-1=1）', () => {
  // reqlog.read 返回 newest first，账号变化必须按 oldest first 数
  const result = callSessions([row(Date.now() - 300, 'A'), row(Date.now() - 200, 'B'), row(Date.now() - 100, 'A')])
  assert.equal(result.sessions[0].account_count, 2)
  assert.equal(result.sessions[0].switches, 2)
})

test('任一轮缺账号归因时 switches 为 null（无法确认完整切换次数，不报低估值）', () => {
  const result = callSessions([row(Date.now() - 300, 'B'), row(Date.now() - 200), row(Date.now() - 100, 'A')])
  assert.equal(result.sessions[0].account_count, 2)
  assert.equal(result.sessions[0].switches, null)
})

test('单账号多轮：account_count=1、switches=0（「确定没换号」是 0 不是 null）', () => {
  const base = Date.now()
  const result = callSessions([row(base - 300, 'A'), row(base - 200, 'A'), row(base - 100, 'A')])
  assert.equal(result.sessions[0].account_count, 1)
  assert.equal(result.sessions[0].switches, 0)
})
