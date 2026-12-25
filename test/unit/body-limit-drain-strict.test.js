// test/unit/body-limit-drain-strict.test.js - body-limit drainMs 严格解析（P9-D）
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const bodyLimit = require('../../src/body-limit');

function setEnv(v) { if (v === undefined) delete process.env.DUMATE_BODY_DRAIN_MS; else process.env.DUMATE_BODY_DRAIN_MS = v; }

test('drainMs：非法值 12abc 回落默认，不静默取 12', () => {
  setEnv('12abc');
  assert.strictEqual(bodyLimit.drainMs(), bodyLimit.DEFAULT_DRAIN_MS,
    '12abc 应回落默认，实际：' + bodyLimit.drainMs());
});

test('drainMs：小数 1.5 回落默认，不静默取 1', () => {
  setEnv('1.5');
  assert.strictEqual(bodyLimit.drainMs(), bodyLimit.DEFAULT_DRAIN_MS,
    '1.5 应回落默认，实际：' + bodyLimit.drainMs());
});

test('drainMs：0 合法（不排空），负数回落默认', () => {
  setEnv('0');
  assert.strictEqual(bodyLimit.drainMs(), 0, '0 应合法返回 0');
  setEnv('-5');
  assert.strictEqual(bodyLimit.drainMs(), bodyLimit.DEFAULT_DRAIN_MS, '-5 应回落默认');
});

test('drainMs：合法整数原样返回，未设回落默认', () => {
  setEnv('2500');
  assert.strictEqual(bodyLimit.drainMs(), 2500);
  setEnv(undefined);
  assert.strictEqual(bodyLimit.drainMs(), bodyLimit.DEFAULT_DRAIN_MS);
});
