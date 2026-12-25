'use strict';
// test/unit/p26-stats-cancel.test.js - 管理端用量统计的 499 口径（P26 条目③）
//
// 缺陷：P21-2 把客户端主动中断定为「单列 499，不进 ok 也不进 err」，请求日志页
// （reqlogs 的 type=cancel / cancelled）与 /v1/usage 自查都照此实现，但
// src/admin/routes/stats.js 仍用「非 2xx/3xx 即 failed」——同一条被用户按 Esc
// 打断的请求，在「用量统计」里算失败、在「请求日志」里算取消，两页对不上。
//
// 口径与 P22-3 逐字一致：failed 排除 499，499 单列 cancelled（字段新增，其余不变），
// 且 requests = ok + failed + cancelled。没有 499 时数值必须与旧口径逐字相同。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p26-stats-cancel-'));
process.env.DUMATE_ADMIN_DATA = TMP;

const reqlog = require('../../src/reqlog');
const { routes } = require('../../src/admin/routes/stats');

const now = Date.now();
const ROWS = [
  { ts: now - 5000, status: 200, model: 'm1', path: '/v1/chat/completions', total_tokens: 10, input_tokens: 6, output_tokens: 4, ms: 100 },
  { ts: now - 4000, status: 500, model: 'm1', path: '/v1/chat/completions', total_tokens: 0, ms: 200 },
  { ts: now - 3000, status: 0, model: 'm2', path: '/v1/messages', total_tokens: 0, ms: 300 },
  { ts: now - 2000, status: 499, model: 'm2', path: '/v1/messages', total_tokens: 5, ms: 400, error: 'client_cancelled' },
];

function fakeRes() {
  return {
    headersSent: false, writableEnded: false, destroyed: false, _cors: {},
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(body) { this.body = body; this.writableEnded = true; },
  };
}

function call(routePath, url) {
  const route = routes.find((r) => r.path === routePath);
  assert.ok(route, '缺少路由 ' + routePath);
  const res = fakeRes();
  route.handler({ res, req: { url } });
  return { status: res.status, json: JSON.parse(res.body) };
}

function dayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

test('summary：499 不进 failed，单列 cancelled，四个数字自洽（改前 failed=3）', () => {
  reqlog.read = () => ({ rows: ROWS, total: ROWS.length });
  const { status, json } = call('/summary', '/summary?days=7');
  assert.strictEqual(status, 200);
  const t = json.today;
  assert.strictEqual(t.requests, 4, 'requests 含中断（请求确实发生过）');
  assert.strictEqual(t.ok, 1);
  assert.strictEqual(t.failed, 2, '只有 500 与 status 0（中断）算失败，实际 ' + t.failed);
  assert.strictEqual(t.cancelled, 1, '499 必须单列，实际 ' + t.cancelled);
  assert.strictEqual(t.requests - t.ok - t.failed - t.cancelled, 0, 'ok + failed + cancelled 必须等于 requests');
  assert.strictEqual(json.total.failed, 2);
  assert.strictEqual(json.total.cancelled, 1);
});

test('daily / by-model / by-path：每个桶都单列 cancelled 且 failed 不含 499', () => {
  reqlog.read = () => ({ rows: ROWS, total: ROWS.length });
  const today = dayKey(now);

  const daily = call('/daily', '/daily?days=14').json.rows.find((r) => r.day === today);
  assert.ok(daily, 'daily 必须补齐今天这一桶');
  assert.strictEqual(daily.requests, 4);
  assert.strictEqual(daily.failed, 2, 'daily.failed 实际 ' + daily.failed);
  assert.strictEqual(daily.cancelled, 1);

  const byModel = call('/by-model', '/by-model?days=7').json.rows;
  const m1 = byModel.find((r) => r.model === 'm1');
  const m2 = byModel.find((r) => r.model === 'm2');
  assert.strictEqual(m1.failed, 1);
  assert.strictEqual(m1.cancelled, 0, '没有 499 的桶 cancelled 恒 0');
  assert.strictEqual(m2.failed, 1, 'm2 的 0 与 499 里只有 0 算失败，实际 ' + m2.failed);
  assert.strictEqual(m2.cancelled, 1);

  const byPath = call('/by-path', '/by-path?days=7').json.rows;
  const p2 = byPath.find((r) => r.path === '/v1/messages');
  assert.strictEqual(p2.failed, 1);
  assert.strictEqual(p2.cancelled, 1);
});

test('没有 499 时 cancelled=0，failed 与旧口径逐字相同', () => {
  const rows = ROWS.filter((r) => r.status !== 499);
  reqlog.read = () => ({ rows, total: rows.length });
  const t = call('/summary', '/summary?days=7').json.today;
  assert.strictEqual(t.requests, 3);
  assert.strictEqual(t.failed, 2);
  assert.strictEqual(t.cancelled, 0);
  assert.strictEqual(t.requests - t.ok - t.failed, 0);
});

test('recent 的 status 过滤不受影响（433/499 仍能按码筛）', () => {
  reqlog.read = ({ filter }) => ({ rows: ROWS.filter((r) => !filter || filter(r)), total: ROWS.length });
  const { json } = call('/recent', '/recent?limit=50&status=499');
  assert.strictEqual(json.rows.length, 1);
  assert.strictEqual(json.rows[0].status, 499);
});
