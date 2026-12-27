// test/unit/body-limit.test.js - 请求体超限「先回 413、再限时排空」（P1-7）
//
// 出处：docs/WORKBUDDY-FUSION.md P1-7（hub #799）。原 server.js 的 readBody
// 要等整个上传结束才 resolve，于是 413 会被拖到上传完成——中途 RST 直接让
// 客户端只看到「连接被重置」，把它当瞬态错误重试/换号重放。
//
// 本套件用最小 Readable 冒充 IncomingMessage（只需要 on/data/end/resume/destroy
// + 三个标记位），锁住：
//   1. 正常请求原样返回字符串；预读缓存（_rawBody）优先、_bodyTooLarge 短路
//   2. 超限**立刻** resolve(null)，不等 'end'
//   3. 排空有时限：到期 destroy；`DUMATE_BODY_DRAIN_MS=0` 时立刻 destroy
//   4. 超限回调只调一次，且埋点异常不影响结果
//
// 运行：node --test test/unit/body-limit.test.js
const test = require('node:test');
const assert = require('node:assert');
const { Readable } = require('stream');

const bodyLimit = require('../../src/body-limit');

/** 最小假 IncomingMessage：可控地「滴」数据 */
function fakeReq() {
  const r = new Readable({ read() {} });
  r._rawBody = undefined;
  r._bodyTooLarge = undefined;
  r.destroyed = false;
  r.destroyCalls = 0;
  r.resumeCalled = 0;
  const origDestroy = r.destroy.bind(r);
  r.destroy = (...a) => { r.destroyCalls++; return origDestroy(...a); };
  const origResume = r.resume.bind(r);
  r.resume = (...a) => { r.resumeCalled++; return origResume(...a); };
  return r;
}

const tick = () => new Promise((r) => setImmediate(r));

/**
 * 让 await 期间事件循环不「空转」。
 *
 * 背景（2026-12-27 CI 实测）：Node 22 的测试运行器把「事件循环已无可等待句柄、
 * 但用例的 Promise 仍 pending」判成 **cancelled**（`Promise resolution is still
 * pending but the event loop has already resolved`），而 Node 26 不会。
 * `waitForBodyEnd` 的兜底计时器是 `unref()` 的（生产上由 socket 占着事件循环，
 * 不该由它保住进程）；测试里的假 Readable 又不占句柄 —— 于是 await 期间没有
 * 任何 ref'd handle，用例在 CI（Node 22）被取消。挂一个 ref'd 计时器只为保住
 * 事件循环，**断言与语义一字不改**。
 */
async function keepingLoopAlive(p) {
  // 周期触发器而不是一次性计时器：p 多久 settle，句柄就保多久，
  // 真正的兜底交给用例的 { timeout } 去响亮失败。
  const keep = setInterval(() => {}, 1000);
  try {
    return await p;
  } finally {
    clearInterval(keep);
  }
}

test('正常请求：拼成字符串返回', async () => {
  const req = fakeReq();
  const p = bodyLimit.readBody(req, { maxBytes: 1000 });
  req.push('{"model":');
  req.push('"glm-5.3"}');
  req.push(null);
  assert.strictEqual(await p, '{"model":"glm-5.3"}');
  assert.ok(!req._bodyTooLarge);
});

test('预读缓存优先（鉴权阶段为模型白名单读过 body）', async () => {
  const req = fakeReq();
  req._rawBody = '{"cached":true}';
  const got = await bodyLimit.readBody(req, { maxBytes: 10 });
  assert.strictEqual(got, '{"cached":true}');
});

test('_bodyTooLarge 已标记时直接短路（流只能消费一次）', async () => {
  const req = fakeReq();
  req._bodyTooLarge = true;
  assert.strictEqual(await bodyLimit.readBody(req, { maxBytes: 10 }), null);
});

test('超限：**不等 end** 就 resolve(null)', async () => {
  const req = fakeReq();
  const p = bodyLimit.readBody(req, { maxBytes: 64, drain: 0 });
  req.push('x'.repeat(100));
  // 注意：没有 push(null)——模拟「客户端还在传」，超限判定不该等它
  assert.strictEqual(await p, null);
  assert.strictEqual(req._bodyTooLarge, true);
  assert.ok(req.resumeCalled > 0, '超限后要 resume 排空');
  assert.ok(req.destroyCalls > 0, 'drain=0 时立刻 destroy');
});

test('超限：多字节块累计判定，恰好等于上限不算超限', async () => {
  const exact = fakeReq();
  const p1 = bodyLimit.readBody(exact, { maxBytes: 8, drain: 0 });
  exact.push('12345678');
  exact.push(null);
  assert.strictEqual(await p1, '12345678', '等于上限应通过');

  const over = fakeReq();
  const p2 = bodyLimit.readBody(over, { maxBytes: 8, drain: 0 });
  over.push('12345678');
  over.push('9');
  assert.strictEqual(await p2, null);
});

test('排空有时限：设定的 ms 之后 destroy（不必读完整个上传）', async () => {
  const req = fakeReq();
  const p = bodyLimit.readBody(req, { maxBytes: 16, drain: 30 });
  req.push('y'.repeat(32));
  assert.strictEqual(await p, null);
  assert.strictEqual(req.destroyCalls, 0, '刚超限时不该立刻 destroy（先给响应机会）');
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(req.destroyCalls > 0, `排空到期应 destroy，实际 ${req.destroyCalls}`);
});

test('onTooLarge 只调一次，埋点抛错不影响结果', async () => {
  let calls = 0;
  const req = fakeReq();
  const p = bodyLimit.readBody(req, {
    maxBytes: 4,
    drain: 0,
    onTooLarge: () => { calls++; throw new Error('埋点炸了'); },
  });
  req.push('12345');
  req.push('67890');
  assert.strictEqual(await p, null);
  assert.strictEqual(calls, 1, '超限只报一次');
});

test('maxBodyBytes / drainMs：env 口径与默认值', () => {
  const oldMb = process.env.DUMATE_MAX_BODY_MB;
  const oldDrain = process.env.DUMATE_BODY_DRAIN_MS;
  try {
    delete process.env.DUMATE_MAX_BODY_MB;
    assert.strictEqual(bodyLimit.maxBodyBytes(), 32 * 1024 * 1024);
    process.env.DUMATE_MAX_BODY_MB = '8';
    assert.strictEqual(bodyLimit.maxBodyBytes(), 8 * 1024 * 1024);
    process.env.DUMATE_MAX_BODY_MB = 'abc';
    assert.strictEqual(bodyLimit.maxBodyBytes(), 32 * 1024 * 1024, '非法值回落默认而不是 0');

    delete process.env.DUMATE_BODY_DRAIN_MS;
    assert.strictEqual(bodyLimit.drainMs(), bodyLimit.DEFAULT_DRAIN_MS);
    process.env.DUMATE_BODY_DRAIN_MS = '0';
    assert.strictEqual(bodyLimit.drainMs(), 0);
    process.env.DUMATE_BODY_DRAIN_MS = '-5';
    assert.strictEqual(bodyLimit.drainMs(), bodyLimit.DEFAULT_DRAIN_MS);
  } finally {
    if (oldMb === undefined) delete process.env.DUMATE_MAX_BODY_MB;
    else process.env.DUMATE_MAX_BODY_MB = oldMb;
    if (oldDrain === undefined) delete process.env.DUMATE_BODY_DRAIN_MS;
    else process.env.DUMATE_BODY_DRAIN_MS = oldDrain;
  }
});

test('maxUpstreamBytes：默认 64MB，非法 env 回落 64MB（NaN 不能取消上限）', () => {
  const old = process.env.DUMATE_MAX_UPSTREAM_MB;
  try {
    delete process.env.DUMATE_MAX_UPSTREAM_MB;
    assert.strictEqual(bodyLimit.maxUpstreamBytes(), 64 * 1024 * 1024);
    process.env.DUMATE_MAX_UPSTREAM_MB = '8';
    assert.strictEqual(bodyLimit.maxUpstreamBytes(), 8 * 1024 * 1024);
    process.env.DUMATE_MAX_UPSTREAM_MB = 'abc';
    assert.strictEqual(bodyLimit.maxUpstreamBytes(), 64 * 1024 * 1024, '非法值必须回落默认，不能是 NaN');
    process.env.DUMATE_MAX_UPSTREAM_MB = '0';
    assert.strictEqual(bodyLimit.maxUpstreamBytes(), 64 * 1024 * 1024);
  } finally {
    if (old === undefined) delete process.env.DUMATE_MAX_UPSTREAM_MB;
    else process.env.DUMATE_MAX_UPSTREAM_MB = old;
  }
});

test('waitForBodyEnd：未结束按上限等待后 resolve，已结束/缺 on 立即 resolve', { timeout: 10_000 }, async () => {
  const req = fakeReq();
  const t0 = Date.now();
  const p = bodyLimit.waitForBodyEnd(req, 30);
  req.push('x');
  await keepingLoopAlive(p);
  assert.ok(Date.now() - t0 >= 15, '请求未结束应等到上限才放行 413');

  const req2 = fakeReq();
  const p2 = bodyLimit.waitForBodyEnd(req2, 1000);
  req2.resume();
  req2.push(null);
  await keepingLoopAlive(p2);
  assert.ok(Date.now() - t0 < 500, '请求已结束应立刻放行');

  await bodyLimit.waitForBodyEnd({}, 1000);
});

test('drain()：流走完即 resolve（end 或 aborted 都算）', { timeout: 10_000 }, async () => {
  const a = fakeReq();
  const pa = bodyLimit.drain(a);
  a.push('z');
  a.push(null);
  await keepingLoopAlive(pa);
  const b = fakeReq();
  const pb = bodyLimit.drain(b);
  b.emit('aborted');
  await keepingLoopAlive(pb);
  assert.ok(true);
});
