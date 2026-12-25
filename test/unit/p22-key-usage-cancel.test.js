'use strict';
// test/unit/p22-key-usage-cancel.test.js - GET /v1/usage 的 499 口径（P22 条目③）
//
// 缺陷：P21 把客户端中断定为「单列 499，不进 ok 也不进 err」，管理端请求日志页
// 早已照此实现（src/admin/routes/reqlogs.js 的 cancelled 计数器与 type=cancel 筛选），
// 但自查端点 src/key-usage.js 仍用 status>=400 一把算进 failed。同一条请求于是
// 在「请求日志」显示取消、在 /v1/usage 显示失败——用户按一次 Esc，失败率就跳一格。
//
// 本测试直接喂三段记录（200 / 500 / 499），断言：
//   requests 仍含 499（请求确实发生过），failed 只数真失败，cancelled 单列 499。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p22-key-usage-'));
process.env.DUMATE_ADMIN_DATA = TMP;

const reqlog = require('../../src/reqlog');
const keyUsage = require('../../src/key-usage');

const KEY_ID = 7;
const now = Date.now();

function rows() {
  return [
    { ts: now - 3000, key_id: KEY_ID, status: 200, input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    { ts: now - 2000, key_id: KEY_ID, status: 500, input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    { ts: now - 1000, key_id: KEY_ID, status: 499, error: 'client_cancelled', input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  ];
}

test('P22-3 /v1/usage：499 单列 cancelled，failure 计数不再吃客户端取消', async () => {
  reqlog.read = () => ({ rows: rows() });
  const out = await keyUsage.buildKeyUsage({ _apiKey: { id: KEY_ID, name: 'k1' } });
  assert.strictEqual(out.status, 200);
  const today = out.body.usage.today;
  assert.strictEqual(today.requests, 3, 'requests 含中断（请求确实发生过）');
  assert.strictEqual(today.failed, 1, '只有 500 算失败，实际 ' + today.failed);
  assert.strictEqual(today.cancelled, 1, '499 必须单列，实际 ' + today.cancelled);
  // 数字必须自洽：ok + failed + cancelled = requests（499 既不进 ok 也不进 failed）
  assert.strictEqual(today.requests - today.failed - today.cancelled, 1, '剩下那一行是成功');
  assert.strictEqual(today.total_tokens, 20, 'token 聚合不受口径影响（中断的 5 也照实累计）');
});

test('P22-3b 没有中断时 cancelled=0，failed 数值与旧口径逐字相同', async () => {
  reqlog.read = () => ({ rows: rows().filter((r) => r.status !== 499) });
  const out = await keyUsage.buildKeyUsage({ _apiKey: { id: KEY_ID, name: 'k1' } });
  const today = out.body.usage.today;
  assert.strictEqual(today.requests, 2);
  assert.strictEqual(today.failed, 1);
  assert.strictEqual(today.cancelled, 0);
});
