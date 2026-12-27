'use strict';
// test/p38-nonstream-keepalive-default.test.js - 非流式 1xx 保活默认值翻转（P38）
//
// 背景：P22 给非流式长等待补了「延迟 1xx 保活」，P23 用真实客户端实测发现
// python 那一栈（标准库 http.client → urllib3 2.x → requests 2.31）把 102
// 当最终响应，200ms 级返回 status=102 + 空正文。P23 当时只给了「可整段关」的
// 开关、默认保持开，留待拍板；2026-12-27 owner 拍板：**默认改成关**。
//
// 本文件锁四组语义（外加一条真实网关端到端）：
//   1. 未设置            → 关（一个 1xx 都不发）
//   2. 显式 1/on/true/yes → 开（大小写与首尾空白不敏感）
//   3. 显式 0/off/false/no → 关
//   4. 其它任何值（写错）  → 关（fail-safe，写错不会反而打开）
//
// 流式那份 startInfoKeepalive 不受这个开关管，本文件刻意不碰。
const test = require('node:test');
const assert = require('node:assert');
const sse = require('../src/sse-write');
const { startDelayedStack, viaNodeHttp, bodyOk } = require('./helpers/info-keepalive-clients');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stubRes() {
  const calls = [];
  const res = {
    headersSent: false,
    writeProcessing() { calls.push(102); },
    once() { /* close 监听：本单元用例不用 */ },
  };
  res.req = { httpVersionMajor: 1, httpVersionMinor: 1 };
  return { res, calls };
}

/** 同步改 env 再恢复；value === undefined 表示删掉（模拟「未设置」） */
function withEnv(value, fn) {
  const old = process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
  if (value === undefined) delete process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
  else process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = value;
  try { return fn(); } finally {
    if (old === undefined) delete process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
    else process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = old;
  }
}

/** 异步版：起子进程网关时 env 必须沿用当前 process.env */
async function withEnvAsync(value, fn) {
  const old = process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
  if (value === undefined) delete process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
  else process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = value;
  try { return await fn(); } finally {
    if (old === undefined) delete process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
    else process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM = old;
  }
}

test('P38-1 未设置 = 关：解析为 false，句柄 no-op，一个 1xx 都不发', async () => {
  await withEnv(undefined, async () => {
    assert.strictEqual(sse.nonStreamKeepaliveEnabled(), false, '未设置必须按关处理（P38 新默认）');
    const { res, calls } = stubRes();
    const ka = sse.startDeferredInfoKeepalive(res, { ms: 10, graceMs: 0 });
    assert.strictEqual(ka.disabled, true, '关掉时必须返回 no-op 句柄');
    assert.strictEqual(ka.ms, 0);
    assert.strictEqual(ka.graceMs, 0);
    assert.strictEqual(typeof ka.stop, 'function', 'no-op 句柄的 stop 必须可调');
    await sleep(40);
    ka.stop();
    assert.strictEqual(calls.length, 0, '未设置时一个 1xx 都不许发');
  });
});

test('P38-2 显式开 = 开：1/on/true/yes（大小写与空白不敏感）才发 1xx', async () => {
  for (const v of ['1', 'on', 'true', 'yes', 'ON', ' True ', 'YES']) {
    await withEnv(v, async () => {
      assert.strictEqual(sse.nonStreamKeepaliveEnabled(), true, JSON.stringify(v) + ' 应视为开启');
      const { res, calls } = stubRes();
      const ka = sse.startDeferredInfoKeepalive(res, { ms: 10, graceMs: 0 });
      assert.strictEqual(ka.disabled, undefined, JSON.stringify(v) + ' 时必须是正常句柄');
      await sleep(40);
      ka.stop();
      assert.ok(calls.length >= 2, JSON.stringify(v) + ' 时应真的发 1xx，实际 ' + calls.length);
    });
  }
});

test('P38-3 显式关 = 关：0/off/false/no（含大小写与空白）不发 1xx', async () => {
  for (const v of ['0', 'off', 'false', 'no', 'OFF', ' 0 ', 'False']) {
    await withEnv(v, async () => {
      assert.strictEqual(sse.nonStreamKeepaliveEnabled(), false, JSON.stringify(v) + ' 应视为关闭');
      const { res, calls } = stubRes();
      const ka = sse.startDeferredInfoKeepalive(res, { ms: 10, graceMs: 0 });
      assert.strictEqual(ka.disabled, true);
      await sleep(40);
      ka.stop();
      assert.strictEqual(calls.length, 0, JSON.stringify(v) + ' 时不许发 1xx');
    });
  }
});

test('P38-4 非法值 = 关（fail-safe）：写错不会反而打开', async () => {
  // 空值同样按「未设置」处理；其余是各种常见写错法。
  for (const v of ['', 'maybe', 'enabled', 'enable', '2', 'tru', 'y', 'null', 'undefined', '-1']) {
    await withEnv(v, async () => {
      assert.strictEqual(sse.nonStreamKeepaliveEnabled(), false, JSON.stringify(v) + ' 必须按关处理');
      const { res, calls } = stubRes();
      const ka = sse.startDeferredInfoKeepalive(res, { ms: 10, graceMs: 0 });
      assert.strictEqual(ka.disabled, true, JSON.stringify(v) + ' 必须返回 no-op 句柄');
      await sleep(40);
      ka.stop();
      assert.strictEqual(calls.length, 0, JSON.stringify(v) + ' 时不许发 1xx');
    });
  }
});

test('P38-5 端到端：未设置时真实网关（9080）对慢上游也不发 1xx，正文完好', async () => {
  await withEnvAsync(undefined, async () => {
    const s = await startDelayedStack({ delayMs: 1200, tag: 'p38-default-off' });
    try {
      assert.ok(s.gw.up, '9080 应就绪：' + (s.gw.reason || ''));
      const r = await viaNodeHttp(s.gw.port);
      assert.strictEqual(r.status, 200, r.body.slice(0, 200));
      assert.deepStrictEqual(r.interim, [], '默认关时等待期不许出现任何 1xx，实际 ' + JSON.stringify(r.interim));
      assert.ok(bodyOk(r), '非流式正文必须完好');
    } finally {
      await s.close();
    }
  });
});
