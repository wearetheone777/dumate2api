// test/unit/p25-reqlogs-bad-percent.test.js - 查询串的非法百分号编码（P25 条目③）
//
// 复现：GET /api/admin/reqlogs?limit=%zz → decodeURIComponent 抛 URIError: URI malformed，
// handler 不接，冒到 admin/server.js 的 catch → 500 {"error":"internal_error"}。
// 一个客户端输入错误被报成服务端内部错误，响应从列表信封变成通用错误封套。
//
// 口径（本批决定）：解码失败 = 该参数没给，回落到缺省值——分页展示端点要能照常渲染；
// 回 400 需要每个调用点各写一份文案，收益只有「更严格」。合法值行为逐字不变。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p25-badpct-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
process.env.DUMATE_ADMIN_DATA = DATA;
delete process.env.DUMATE_KEY_QUOTA;

const { routes } = require('../../src/admin/routes/reqlogs');

const now = Date.now();
const rows = [
  { ts: now - 1000, req_id: 'a', path: '/v1/chat/completions', status: 200, key_id: 0, total_tokens: 5 },
  { ts: now - 2000, req_id: 'b', path: '/v1/chat/completions', status: 500, key_id: 0, total_tokens: 0 },
  { ts: now - 3000, req_id: 'c', path: '/v1/chat/completions', status: 499, key_id: 0, total_tokens: 0 },
];
fs.writeFileSync(path.join(DATA, 'requests.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

function fakeRes() {
  return {
    headersSent: false, writableEnded: false, destroyed: false, _cors: {},
    writeHead() { this.headersSent = true; },
    end(body) { this.body = body; },
  };
}
function callList(url) {
  const res = fakeRes();
  routes[0].handler({ res, req: { url } });
  return JSON.parse(res.body);
}

test('非法百分号编码按「没给」处理：不抛错、回落缺省值', () => {
  const bad = ['/?limit=%zz', '/?days=%', '/?offset=%E0%A4%A', '/?status=%zz', '/?channel=%zz', '/?region=%zz', '/?sort=%zz', '/?session=%zz'];
  for (const url of bad) {
    const res = fakeRes();
    assert.doesNotThrow(() => routes[0].handler({ res, req: { url } }), url + ' 不应抛 URIError');
    const json = JSON.parse(res.body);
    assert.strictEqual(json.limit, 50, url + ' 应回落到缺省 limit=50');
    assert.strictEqual(json.offset, 0, url + ' 应回落到缺省 offset=0');
    assert.strictEqual(json.total, 3, url + ' 坏筛选参数视同未给：仍应看到全部 3 行');
  }
});

test('合法参数行为逐字不变', () => {
  const ok = callList('/?limit=7&status=err');
  assert.strictEqual(ok.limit, 7, '合法 limit 照旧生效');
  assert.strictEqual(ok.offset, 0);
  assert.strictEqual(ok.total, 1, 'status=err 只命中 500 那行（499 单列，不进 err）');
  assert.strictEqual(ok.rows.length, 1);
  assert.strictEqual(ok.rows[0].req_id, 'b');
});

test('sessions 端点同样不吃坏编码（同一份 q 取值）', () => {
  const res = fakeRes();
  assert.doesNotThrow(() => routes[1].handler({ res, req: { url: '/sessions?days=%zz&channel=%zz' } }));
  const json = JSON.parse(res.body);
  assert.strictEqual(json.days, 7);
});
