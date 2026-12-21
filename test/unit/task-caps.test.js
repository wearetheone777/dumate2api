// test/unit/task-caps.test.js - 每账号每日上限（北京日界）纯离线测试（2026-12-17，P1-6）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('task-caps');
process.env.DUMATE_ADMIN_DATA = TMP;

const caps = require('../../src/task-caps');

test('北京日界：UTC 15:59 仍是当天，16:00 翻日；dayStartMs 是北京时间 00:00', () => {
  assert.strictEqual(caps.beijingDay(Date.UTC(2026, 11, 17, 15, 59, 59)), '2026-12-17');
  assert.strictEqual(caps.beijingDay(Date.UTC(2026, 11, 17, 16, 0, 0)), '2026-12-18');
  assert.strictEqual(
    caps.dayStartMs(Date.parse('2026-12-17T16:30:00Z')),
    Date.parse('2026-12-17T16:00:00Z'),
  );
});

test('LIMITS：complete 10 / query 3 / draw 3；新账号剩余=上限', () => {
  assert.deepStrictEqual({ ...caps.LIMITS }, { complete: 10, query: 3, draw: 3 });
  assert.strictEqual(caps.remaining(101, 'complete'), 10);
  assert.strictEqual(caps.remaining(101, 'query'), 3);
  assert.strictEqual(caps.remaining(101, 'draw'), 3);
  assert.deepStrictEqual({ ...caps.get(101) }, { day: caps.beijingDay(), complete: 0, query: 0, draw: 0 });
});

test('consume 持久化计数、remaining 递减、未知类型抛错', () => {
  const now = Date.now();
  caps.consume(202, 'query', now);
  caps.consume(202, 'query', now);
  assert.strictEqual(caps.remaining(202, 'query', now), 1);
  caps.consume(202, 'query', now, 5);
  assert.strictEqual(caps.remaining(202, 'query', now), 0);
  const raw = JSON.parse(fs.readFileSync(path.join(TMP, 'task-caps.json'), 'utf8'));
  assert.strictEqual(raw.accounts['202'].query, 7);
  assert.throws(() => caps.consume(202, 'nope'), /未知/);
});

test('跨北京日自动归零并清掉旧日条目', () => {
  const d1 = Date.parse('2026-12-17T10:00:00Z'); // 北京 18:00
  const d2 = Date.parse('2026-12-18T10:00:00Z');
  caps.consume(303, 'draw', d1, 3);
  caps.consume(404, 'draw', d1, 1);
  assert.strictEqual(caps.remaining(303, 'draw', d1), 0);
  assert.strictEqual(caps.remaining(303, 'draw', d2), 3, '新的一天归零');
  caps.consume(303, 'draw', d2, 1);
  const raw = JSON.parse(fs.readFileSync(path.join(TMP, 'task-caps.json'), 'utf8'));
  assert.strictEqual(raw.accounts['303'].day, '2026-12-18');
  assert.strictEqual(raw.accounts['404'], undefined, '旧日条目被清理');
});
