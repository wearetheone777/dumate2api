'use strict';
// test/unit/p24-key-usage-status0.test.js - /v1/usage 的失败判据漏掉「中断行」（P24 条目③）
//
// 缺陷：reqlogs.js 的 err 筛选是 (status >= 400 || status === 0) && status !== 499，
// 而 key-usage.js 的 aggregate() 只写了 status >= 400 && status !== 499。
// 于是 status 0（上游未产出响应就断了）这一行：
//   - 管理端「请求日志」页算 **err**；
//   - /v1/usage 三个桶（ok / failed / cancelled）**一个都不进**，
//     requests - failed - cancelled 大于真实成功数 —— 这条请求被读成「成功」。
//
// 本测试锁两件事：
//   A. 4 行（200 / 500 / 0 / 499）→ failed=2、cancelled=1、自洽项=1；
//   B. **跨页一致性**：同一批行分别喂给两个实现，失败条数必须相等（任一侧改判据就红）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p24-key-usage-'));
process.env.DUMATE_ADMIN_DATA = TMP;

const reqlog = require('../../src/reqlog');
const keyUsage = require('../../src/key-usage');
const { routes } = require('../../src/admin/routes/reqlogs');

const KEY_ID = 11;
const now = Date.now();

/** 一段账本：成功 / 上游 500 / 上游未产出响应（status 0，中断）/ 客户端取消 499 */
function rows() {
  return [
    { ts: now - 4000, key_id: KEY_ID, status: 200, channel: 'dumate', total_tokens: 10 },
    { ts: now - 3000, key_id: KEY_ID, status: 500, channel: 'dumate', total_tokens: 0 },
    { ts: now - 2000, key_id: KEY_ID, status: 0, channel: 'dumate', total_tokens: 0 },
    { ts: now - 1000, key_id: KEY_ID, status: 499, channel: 'dumate', total_tokens: 5, error: 'client_cancelled' },
  ];
}

/** 用同一批行驱动管理端列表路由，返回解析后的响应体 */
function callAdminList(url) {
  const route = routes.find((r) => r.path === '');
  const originalRead = reqlog.read;
  let body = '';
  const res = {
    writeHead(status) { this.status = status; },
    end(value) { body = value; },
  };
  // 桩必须尊重调用方传进来的 filter：管理端是「读全量 + filter 里做 err/ok 判定」，
  // 桩要模拟这个语义，否则测的就不是它的判据。
  reqlog.read = (opts) => ({ rows: rows().filter((opts && opts.filter) || (() => true)) });
  try {
    route.handler({ req: { url }, res });
  } finally {
    reqlog.read = originalRead;
  }
  assert.equal(res.status, 200, '管理端列表必须 200');
  return JSON.parse(body);
}

test('P24-3 /v1/usage：status 0（中断）必须进 failed，不能凭空算成功', async () => {
  reqlog.read = () => ({ rows: rows() });
  const out = await keyUsage.buildKeyUsage({ _apiKey: { id: KEY_ID, name: 'k1' } });
  assert.strictEqual(out.status, 200);
  const today = out.body.usage.today;
  assert.strictEqual(today.requests, 4, 'requests 含全部 4 行');
  assert.strictEqual(today.failed, 2, '500 与 status 0 都算失败，实际 ' + today.failed);
  assert.strictEqual(today.cancelled, 1, '499 仍单列，实际 ' + today.cancelled);
  assert.strictEqual(today.requests - today.failed - today.cancelled, 1,
    '剩下那一行才是真的成功（改前这里是 2 —— 中断被算成成功）');
});

test('P24-3b 跨页一致：/v1/usage 的 failed 必须等于请求日志页 status=err 的条数', async () => {
  const admin = callAdminList('/api/admin/reqlogs?days=7&status=err');
  reqlog.read = () => ({ rows: rows() });
  const out = await keyUsage.buildKeyUsage({ _apiKey: { id: KEY_ID, name: 'k1' } });
  const today = out.body.usage.today;
  assert.strictEqual(admin.total, 2, '管理端 err 口径：500 + status 0，实际 ' + admin.total);
  assert.strictEqual(today.failed, admin.total,
    '同一条请求在两个页面必须同判：/v1/usage ' + today.failed + ' vs 请求日志 ' + admin.total);
});

test('P24-3c 没有 status 0 时数值与旧口径逐字相同（不误伤正常账本）', async () => {
  const only = rows().filter((r) => r.status !== 0);
  reqlog.read = () => ({ rows: only });
  const out = await keyUsage.buildKeyUsage({ _apiKey: { id: KEY_ID, name: 'k1' } });
  const today = out.body.usage.today;
  assert.strictEqual(today.requests, 3);
  assert.strictEqual(today.failed, 1, '只有 500 算失败');
  assert.strictEqual(today.cancelled, 1);
});
