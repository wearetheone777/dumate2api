// test/unit/p25-rotated-path.test.js - rotated_file 的平台分隔符（P25 条目①）
//
// 原实现（src/admin/routes/reqlogs.js）用 `${reqlog.LOG_DIR}\\requests.jsonl.1` 拼轮转路径：
// 反斜杠写死。Windows 上碰巧与磁盘一致，Linux/WSL 上既不是 POSIX 正斜杠也不是磁盘
// 上的真实路径（reqlog 的轮转用 path.join，全在 LOG_DIR 下按 '.1' 后缀）。
//
// 本测试锁三件事：
//   A. 列表页回显的 rotated_file === path.join(LOG_DIR, FILE + '.1')，且该路径真的存在；
//   B. POSIX 主机上新输出不含反斜杠；
//   C. 两种平台分隔符都由 path.join 决定（注入 path.posix / path.win32 验证——
//      Windows 规则无法在 POSIX 主机上原生构造）。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p25-rotated-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
process.env.DUMATE_ADMIN_DATA = DATA;
delete process.env.DUMATE_KEY_QUOTA;

const reqlog = require('../../src/reqlog');
const reqlogsModule = require('../../src/admin/routes/reqlogs');
const { routes } = reqlogsModule;

function fakeRes() {
  return {
    headersSent: false, writableEnded: false, destroyed: false, _cors: {},
    writeHead() { this.headersSent = true; },
    end(body) { this.body = body; },
  };
}
function callList(url) {
  const res = fakeRes();
  routes[0].handler({ res, req: { url: url || '/' } });
  assert.ok(res.body, 'handler 必须写出响应体');
  return JSON.parse(res.body);
}

test('rotated_file 与磁盘实际落位逐字一致（不硬编码反斜杠）', () => {
  const rows = [
    { ts: Date.now() - 1000, req_id: 'r1', path: '/v1/chat/completions', status: 200, key_id: 0, total_tokens: 10 },
  ];
  fs.writeFileSync(path.join(DATA, 'requests.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(DATA, 'requests.jsonl.1'), JSON.stringify(rows[0]) + '\n');

  const json = callList('/');
  assert.strictEqual(typeof reqlog.FILE, 'string', 'reqlog 必须导出 FILE（归档名从它派生，不再抄第二遍）');
  const expect = path.join(reqlog.LOG_DIR, reqlog.FILE + '.1');
  assert.strictEqual(json.rotated_file, expect, '展示路径必须是主机规则拼出来的真实路径');
  assert.ok(fs.existsSync(json.rotated_file), '展示的路径必须真的存在：' + json.rotated_file);
  if (path.sep === '/') {
    assert.ok(!json.rotated_file.includes('\\'), 'POSIX 下不得出现反斜杠：' + json.rotated_file);
  }
});

test('两种平台分隔符都由 path.join 决定', () => {
  assert.strictEqual(typeof reqlogsModule.rotatedPathOf, 'function', '必须导出 rotatedPathOf 供跨平台验证');
  assert.strictEqual(
    reqlogsModule.rotatedPathOf('/srv/app/data', path.posix),
    '/srv/app/data/requests.jsonl.1',
    'POSIX 规则：正斜杠',
  );
  assert.strictEqual(
    reqlogsModule.rotatedPathOf('C:\\app\\data', path.win32),
    'C:\\app\\data\\requests.jsonl.1',
    'Windows 规则：反斜杠',
  );
  assert.strictEqual(
    reqlogsModule.rotatedPathOf('/srv/app/data'),
    path.join('/srv/app/data', 'requests.jsonl.1'),
    '缺省第二参数必须等于当前主机的 path.join（调用点不传）',
  );
});
