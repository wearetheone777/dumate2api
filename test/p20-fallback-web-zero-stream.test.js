'use strict';
// test/p20-fallback-web-zero-stream.test.js - 9080 网页回落的**流式零字节伪成功**（P20 条目③）
//
// 缺陷：fallback-web.callWebPool 的非流式分支早就装了「2xx 但无内容载体 → 502」
// （P17-3）与「2xx 但不是 JSON → 502」（P17-2），流式分支却只有一句
// `settle(200); end()`。而 web-pool 的 streamOnce 在上游回 **HTTP 200 + 0 字节**时
// （Content-Length: 0 / 中间层清空 / 云端网关 200 空信封）会走 res.on('end')，
// text 为空、held 为空 → 一次 onChunk 都不发 → finish({ ok: true, status: 200 })。
// 于是同一个失败在非流式是 502，在流式是「200 + 0 字节」：客户端看到的是
// 「模型什么都没说」，埋点还记一条成功。这正是 P17-2 / P18-3 / P19 一路在消灭的形状。
const test = require('node:test');
const assert = require('node:assert');

const pool = require('../src/web-pool');
const fallbackWeb = require('../src/fallback-web');

/** 走一遍 callWebPool，按 server.js 的用法收流式响应体 */
async function drain(emitter, done) {
  const chunks = [];
  emitter.on('data', (c) => chunks.push(String(c)));
  const ended = new Promise((r) => emitter.once('end', r));
  if (typeof emitter._flushOnce !== 'function') { /* 调用方统一 flush */ }
  return { chunks, ended };
}

test('P20-3 流式上游 200 但 0 字节：必须 502 upstream_error，不许 200 空体', async () => {
  const orig = pool.callStreamWithFailover;
  pool.callStreamWithFailover = async () => ({
    ok: true, status: 200, text: '', account: { id: 1, name: 'p20-stub', uid: 'p20-stub' }, streamed: true,
  });
  try {
    const { emitter, done, flush } = fallbackWeb.callWebPool({ model: 'model-text', stream: true }, {});
    const bag = await drain(emitter, done);
    flush();
    await bag.ended;
    const r = await done;
    assert.strictEqual(r.ok, false, '零字节不得当成功（埋点会记一条成功）');
    assert.strictEqual(r.status, 502, '状态码必须 502，实际 ' + r.status);
    assert.strictEqual(emitter.statusCode, 502,
      '发头用的状态码也必须 502，实际 ' + emitter.statusCode);
    const body = bag.chunks.join('');
    assert.ok(body.trim().length > 0, '必须给客户端一段可解析的错误体，实际空体');
    const j = JSON.parse(body);
    assert.ok(j.error && j.error.message, '必须是 {error:{message}} 形状：' + body);
    assert.strictEqual(j.error.code, 'upstream_error', 'code 必须是 stable 的 upstream_error：' + body);
  } finally {
    pool.callStreamWithFailover = orig;
  }
});

test('P20-3b 有正文帧的流式成功不受影响（防误伤正常流）', async () => {
  const orig = pool.callStreamWithFailover;
  pool.callStreamWithFailover = async (path, method, body, onChunk) => {
    onChunk('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    return { ok: true, status: 200, text: 'x', account: { id: 1, name: 'p20-stub' }, streamed: true };
  };
  try {
    const { emitter, done, flush } = fallbackWeb.callWebPool({ model: 'model-text', stream: true }, {});
    const bag = await drain(emitter, done);
    flush();
    await bag.ended;
    const r = await done;
    assert.strictEqual(r.ok, true);
    assert.strictEqual(emitter.statusCode, 200);
    assert.ok(bag.chunks.join('').includes('hi'), '正文帧必须原样转出');
  } finally {
    pool.callStreamWithFailover = orig;
  }
});
