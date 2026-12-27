'use strict';
// test/p23-client-1xx-compat.test.js - 非流式 1xx 保活的真实客户端兼容性（P23-1）
//
// P22-1 给非流式长等待补了「延迟 1xx 保活」，只用 Node 的 http 客户端验过；
// 真实客户端到底把 102 当 interim 还是最终响应，离线没人测。本文件把这个矩阵
// 固化下来（同一个延迟上游 + 同一个 9080 网关，逐个客户端打一遍）：
//
//   安全（忽略 1xx、最终 200 与正文完好）：node http / undici fetch / curl 1.1 /
//        curl --http1.0（网关按规范不发 1xx）/ GNU wget / 裸 socket
//   不安全（把 102 当最终响应提前结束）：python 标准库 http.client 及其上层
//        urllib3 / requests（2026-12-25 实测 3.12.3 + requests 2.31 + urllib3 2.x，
//        200ms 内返回 status=102、正文为空）。这是**客户端违反 RFC 9110**
//        （1xx 必须忽略、不得当最终响应），不是网关违反协议——证据见
//        docs/LANDING-2026-12-25-P23.md。所以本批不关默认，只给开关。
//
// 最后两条锁「开关」：DUMATE_INFO_KEEPALIVE_NONSTREAM=0 时非流式一个 1xx 都不发，
// python 栈立刻恢复正常（这是给「部署里有 python 客户端」时用的逃生门）。
//
// P38（2026-12-28）起该开关**默认关**（owner 拍板），本文件前面的客户端矩阵是
// 「开关打开时」的兼容性，所以共享栈显式设 DUMATE_INFO_KEEPALIVE_NONSTREAM=1；
// 「未设置=关 / 非法值=关」由 test/p38-nonstream-keepalive-default.test.js 锁。
const test = require('node:test');
const assert = require('node:assert');
const sse = require('../src/sse-write');
const h = require('./helpers/info-keepalive-clients');

// 一个共享栈：8 个客户端用例复用，避免每次都起网关（起进程比请求贵一个数量级）
let shared = null;
async function sharedStack() {
  if (!shared) shared = await h.startDelayedStack({
    delayMs: 1200,
    tag: 'p23-1xx-test',
    // P38：默认已翻成关，本矩阵验的是「开着时」各客户端的表现，显式打开。
    env: { DUMATE_INFO_KEEPALIVE_NONSTREAM: '1' },
  });
  return shared;
}
test.after(async () => {
  if (shared) { await shared.close(); shared = null; }
});

test('P23-1a node 原生 http：等待期吃到多个 102，最终 200、正文与 usage 完好', async () => {
  const s = await sharedStack();
  assert.ok(s.gw.up, '9080 应就绪：' + (s.gw.reason || ''));
  const r = await h.viaNodeHttp(s.gw.port);
  assert.strictEqual(r.status, 200, r.body.slice(0, 200));
  assert.ok(r.interim.length >= 2, '1200ms 等待 + 300ms 间隔应有多个 1xx，实际 ' + JSON.stringify(r.interim));
  assert.deepStrictEqual(r.interim.filter((x) => x !== 102), [], '只许 102');
  assert.ok(h.bodyOk(r), '非流式正文必须完好（不能被保活污染）');
});

test('P23-1b undici（全局 fetch）：1xx 不影响最终响应', async () => {
  const s = await sharedStack();
  const r = await h.viaUndiciFetch(s.gw.port, { timeoutMs: 20000 });
  assert.strictEqual(r.status, 200, r.body.slice(0, 200));
  assert.ok(h.bodyOk(r), 'undici 必须拿到完整 JSON');
});

test('P23-1c curl：-v 里能看到 102 行，退出码 0、最终 200、正文完好', async (t) => {
  const s = await sharedStack();
  const r = await h.viaCurl(s.gw.port);
  if (r.skipped) return t.skip('curl 不可用');
  assert.strictEqual(r.status, 200, (r.stderr || '').slice(-400));
  assert.strictEqual(r.exitCode, 0, 'curl 正常退出（不会因 1xx 报错）');
  assert.ok(r.interim.includes(102), 'curl 应把 102 当 interim 显示，实际 ' + JSON.stringify(r.interim));
  assert.ok(h.bodyOk(r), 'curl 拿到的正文必须完好');
});

test('P23-1d curl --http1.0：HTTP/1.0 不许 1xx，网关自动不发（降级路径）', async (t) => {
  const s = await sharedStack();
  const r = await h.viaCurl(s.gw.port, { http10: true });
  if (r.skipped) return t.skip('curl 不可用');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.interim, [], 'HTTP/1.0 客户端不许看到任何 1xx');
  assert.ok(h.bodyOk(r));
});

test('P23-1e GNU wget：1xx 不影响最终响应', async (t) => {
  const s = await sharedStack();
  const r = await h.viaWget(s.gw.port);
  if (r.skipped) return t.skip('wget 不可用');
  assert.strictEqual(r.status, 200, (r.stderr || '').slice(-400));
  assert.ok(h.bodyOk(r), 'wget 拿到的正文必须完好');
});

test('P23-1f 裸 socket：线上帧是多个 102 + 一个最终 200（不是 102 收尾）', async () => {
  const s = await sharedStack();
  const r = await h.viaRawSocket(s.gw.port);
  assert.strictEqual(r.status, 200);
  assert.ok(r.interim.length >= 2, '至少两个 102 帧，实际 ' + JSON.stringify(r.frames));
  assert.ok(/HTTP\/1\.1 200 OK/.test(r.raw), '最终帧必须是 200');
  assert.ok(h.bodyOk(r));
});

test('P23-1g python 栈（http.client / urllib3 / requests）：已知非合规，但不得挂死', async (t) => {
  // 这条不是「断言网关正确」，而是把客户端的真实行为钉成证据：
  // 合规客户端 → 200 + 正文；我们实测的 python 栈 → 提前拿到 102 + 空正文。
  // 两种都接受，唯一不允许的是「挂住不回」或 5xx。
  const s = await sharedStack();
  const py = await h.viaPythonStdlib(s.gw.port);
  if (py.skipped) return t.skip('python3 不可用');
  if (py.status === 200) {
    assert.ok(py.contentOk, 'python 若按规范忽略 1xx，必须拿到正文');
  } else {
    assert.strictEqual(py.status, 102, '实测的非合规表现：把 102 当最终响应（status=' + py.status + '）');
    assert.strictEqual(py.contentOk, false, '提前结束时正文必然为空');
  }
  const rq = await h.viaPythonRequests(s.gw.port);
  if (rq.skipped) return;
  assert.ok(rq.status === 200 || rq.status === 102, 'requests 只允许这两种表现，实际 ' + rq.status);
});

test('P23-1h 开关：DUMATE_INFO_KEEPALIVE_NONSTREAM=0 → 非流式一个 1xx 都不发（python 栈恢复正常）', async (t) => {
  const s = await h.startDelayedStack({
    delayMs: 1200,
    tag: 'p23-1xx-off',
    env: { DUMATE_INFO_KEEPALIVE_NONSTREAM: '0' },
  });
  try {
    assert.ok(s.gw.up, '9080 应就绪：' + (s.gw.reason || ''));
    const n = await h.viaNodeHttp(s.gw.port);
    assert.strictEqual(n.status, 200);
    assert.deepStrictEqual(n.interim, [], '关掉开关后不许再发 1xx');
    assert.ok(h.bodyOk(n));
    const py = await h.viaPythonStdlib(s.gw.port);
    if (!py.skipped) {
      assert.strictEqual(py.status, 200, '关掉开关后 python 栈应恢复正常（拿到 200）');
      assert.ok(py.contentOk, '关掉开关后 python 必须拿到正文');
    }
  } finally {
    await s.close();
  }
});

test('P23-1i 单元：开关解析（P38 起缺省关；仅 1/on/true/yes 开；0/off/false/no 与非法值关）', () => {
  const old = process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
  const calls = [];
  const res = {
    headersSent: false,
    writeProcessing() { calls.push(102); },
    once() {},
  };
  res.req = { httpVersionMajor: 1, httpVersionMinor: 1 };
  try {
    delete process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
    assert.strictEqual(sse.nonStreamKeepaliveEnabled(), false, 'P38 起缺省 = 关');
    for (const v of ['0', 'off', 'false', 'no', 'OFF', ' 0 ']) {
      process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = v;
      assert.strictEqual(sse.nonStreamKeepaliveEnabled(), false, v + ' 应视为关闭');
    }
    for (const v of ['1', 'on', 'true', 'yes', 'ON', ' True ']) {
      process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = v;
      assert.strictEqual(sse.nonStreamKeepaliveEnabled(), true, JSON.stringify(v) + ' 应视为开启');
    }
    // 非法值 fail-safe 关：写错不会反而打开
    for (const v of ['', 'maybe', 'enabled', '2']) {
      process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = v;
      assert.strictEqual(sse.nonStreamKeepaliveEnabled(), false, JSON.stringify(v) + ' 应视为关闭');
    }
    process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = '0';
    const ka = sse.startDeferredInfoKeepalive(res, { ms: 10, graceMs: 0 });
    assert.strictEqual(typeof ka.stop, 'function', '关掉时仍返回可调用的句柄');
    assert.strictEqual(ka.disabled, true);
    ka.stop();
    assert.strictEqual(calls.length, 0, '关掉时一个 1xx 都不许发');
    delete process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
    const offDefault = sse.startDeferredInfoKeepalive(res, { ms: 10, graceMs: 0 });
    assert.strictEqual(offDefault.disabled, true, '缺省关时也是 no-op 句柄');
    offDefault.stop();
    process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = '1';
    const on = sse.startDeferredInfoKeepalive(res, { ms: 1000, graceMs: 1000 });
    assert.strictEqual(on.disabled, undefined, '显式开启时是正常句柄');
    on.stop();
  } finally {
    if (old === undefined) delete process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
    else process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = old;
  }
});
