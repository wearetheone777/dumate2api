'use strict';
// test/unit/p24-reqlogs-capacity-note.test.js - 列表页容量文案必须由 reqlog.MAX_BYTES 派生（P24 条目②）
//
// 背景（原判据不成立）：任务书写「Math.round(32*1024*1024/1024/1024) 恒为 0，界面显示最多 0MB」。
// 实测该算式只有两次 /1024，得 32（MB），与 reqlog.MAX_BYTES = 32MiB 一致 —— 0MB 无法复现。
//
// 剩下的真缺陷是**单一事实来源**：文案把 32 抄了第二遍，轮转上限一改界面就开始说谎，
// 而且没有任何测试盯着它。本测试锁三条不变量：
//   ① 文案里的 MB 数 == MAX_BYTES / 1MiB（数值不漂移）；
//   ② 文案不得出现「最多 0MB」（原判据要求的不回归）；
//   ③ 文案带字节数，MB 到底是 10^6 还是 2^20 不再歧义。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p24-reqlogs-note-'));
process.env.DUMATE_ADMIN_DATA = TMP;

const reqlog = require('../../src/reqlog');
const { routes } = require('../../src/admin/routes/reqlogs');

function callList() {
  const route = routes.find((r) => r.path === '');
  const originalRead = reqlog.read;
  let body = '';
  const res = {
    writeHead(status) { this.status = status; },
    end(value) { body = value; },
  };
  reqlog.read = () => ({ rows: [] });
  try {
    route.handler({ req: { url: '/api/admin/reqlogs' }, res });
  } finally {
    reqlog.read = originalRead;
  }
  assert.equal(res.status, 200, '空账本也要 200');
  return JSON.parse(body);
}

test('P24-2 容量文案的 MB 数由 reqlog.MAX_BYTES 派生（改上限即改文案）', () => {
  const body = callList();
  const expectedMb = Math.round(reqlog.MAX_BYTES / (1024 * 1024));
  const m = String(body.note || '').match(/最多\s*(\d+)\s*MB/);
  assert.ok(m, 'note 必须给出「最多 N MB」，实际：' + body.note);
  assert.strictEqual(Number(m[1]), expectedMb,
    '文案 MB 数必须等于 MAX_BYTES/1MiB，实际 ' + m[1] + ' vs ' + expectedMb);
  assert.strictEqual(expectedMb, 32, '当前轮转上限 32MiB 是既定口径（改它要同步改这里与文档）');
});

test('P24-2b 不得出现「最多 0MB」（原判据登记的那个不回归）', () => {
  const body = callList();
  assert.ok(!/最多\s*0\s*MB/.test(String(body.note || '')), '出现 0MB：' + body.note);
});

test('P24-2c 文案同时给出字节数，避免 MB/GB 再次搞混', () => {
  const body = callList();
  assert.ok(String(body.note || '').includes(String(reqlog.MAX_BYTES)),
    'note 必须写出确切字节数 ' + reqlog.MAX_BYTES + '，实际：' + body.note);
  assert.ok(!/\bGB\b/.test(String(body.note || '')), '这条文案里不该出现 GB：' + body.note);
});
