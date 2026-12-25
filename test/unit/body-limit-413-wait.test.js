'use strict';
// test/unit/body-limit-413-wait.test.js - 413 前的等待预算（P14-2）
//
// 背景：P7-C 用固定 100ms 等「请求体走完再回 413」，堵的是 RST 吞掉 413 的竞态。
// 但它是时间常数：客户端被 CPU 饥饿时 100KB 尾巴可能 >100ms 才推完，服务端照样
// 提前关连接 → RST → 客户端只看到 ECONNRESET。P14 把它换成**按 Content-Length
// 剩余量给的预算**：剩得少就等（客户端马上推完），剩得多就不等（等也白等）。
const { test } = require('node:test');
const assert = require('node:assert');

const bodyLimit = require('../../src/body-limit');

const MIN = bodyLimit.TOO_LARGE_WAIT_MIN_MS;
const MAX = bodyLimit.TOO_LARGE_WAIT_MAX_MS;

function req(declared, read) {
  const headers = declared == null ? {} : { 'content-length': String(declared) };
  return { headers, _bodyBytesRead: read };
}

test('剩余量小（≤8MB）：给长预算（等请求体走完），夹在 drainMs 内', () => {
  const got = bodyLimit.tooLargeWaitMs(req(2 * 1024 * 1024, 1024 * 1024));
  assert.strictEqual(got, Math.min(bodyLimit.drainMs(), MAX),
    '1MB 尾巴必须等（这是被 RST 吞掉 413 的那类请求），实际：' + got);
  assert.ok(got > MIN, '长预算必须明显大于旧常数 100ms，实际：' + got);
});

test('剩余量 > 8MB：回落最小窗口（客户端本来也推不完，等是白等）', () => {
  assert.strictEqual(bodyLimit.tooLargeWaitMs(req(64 * 1024 * 1024, 1024 * 1024)), MIN);
});

test('无 Content-Length / 未记录已读：回落最小窗口（不知道还剩多少就不赌）', () => {
  assert.strictEqual(bodyLimit.tooLargeWaitMs({ headers: {} }), MIN);
  assert.strictEqual(bodyLimit.tooLargeWaitMs({ headers: { 'content-length': '2097152' } }), MIN,
    '没有 _bodyBytesRead 时不能假设剩余量');
  assert.strictEqual(bodyLimit.tooLargeWaitMs(req(0, 0)), MIN, 'Content-Length: 0 无意义');
  assert.strictEqual(bodyLimit.tooLargeWaitMs(req(-5, 0)), MIN);
});

test('预算受 DUMATE_BODY_DRAIN_MS 夹住，且不小于最小窗口', () => {
  const prev = process.env.DUMATE_BODY_DRAIN_MS;
  try {
    process.env.DUMATE_BODY_DRAIN_MS = '300';
    assert.strictEqual(bodyLimit.tooLargeWaitMs(req(2 * 1024 * 1024, 1024 * 1024)), 300,
      '排空预算 300ms 时 413 前的等待不得超过它');
    process.env.DUMATE_BODY_DRAIN_MS = '0';
    assert.strictEqual(bodyLimit.tooLargeWaitMs(req(2 * 1024 * 1024, 1024 * 1024)), MIN,
      '不排空（0）时不许退化成 0 等待以外的行为');
  } finally {
    if (prev === undefined) delete process.env.DUMATE_BODY_DRAIN_MS;
    else process.env.DUMATE_BODY_DRAIN_MS = prev;
  }
});

test('waitForTooLargeDrain：请求已 complete 时立即返回，不做无谓等待', async () => {
  const { EventEmitter } = require('node:events');
  const req = new EventEmitter();
  req.headers = { 'content-length': String(2 * 1024 * 1024) };
  req._bodyBytesRead = 1024 * 1024;
  req.complete = true;
  const t0 = Date.now();
  await bodyLimit.waitForTooLargeDrain(req);
  assert.ok(Date.now() - t0 < 200, '已读完的请求不该再等');
});
