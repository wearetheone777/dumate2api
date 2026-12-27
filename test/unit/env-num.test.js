// test/unit/env-num.test.js - 数值环境变量校验（P7-C）
//
// 背景：parseInt('abc') 得 NaN——body 上限 / 上游响应上限 / 预算上下限用到 NaN
// 时比较恒 false，安全上限或钳制会被静默取消；超时/告警阈值变 NaN 行为也不可控。
//
// 口径：新增 src/env-num.js 的 intEnv(name, def, {min,max})——未设/空串/非十进制
// 整数/越界一律回落默认值；不返回 NaN/0/Infinity。
//
// 运行：node --test test/unit/env-num.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { intEnv, floatEnv } = require('../../src/env-num');

function withEnv(name, value, fn) {
  const old = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try { return fn(); } finally {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  }
}

test('intEnv：未设/空串/非法文本/小数/越界都回落默认值', () => {
  withEnv('DUMATE_P7_TEST_NUM', undefined, () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42), 42));
  withEnv('DUMATE_P7_TEST_NUM', '', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42), 42));
  withEnv('DUMATE_P7_TEST_NUM', '   ', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42), 42));
  withEnv('DUMATE_P7_TEST_NUM', 'abc', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42), 42));
  withEnv('DUMATE_P7_TEST_NUM', '1.5', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42), 42));
  withEnv('DUMATE_P7_TEST_NUM', '12abc', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42), 42));
  withEnv('DUMATE_P7_TEST_NUM', '0', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42, { min: 1 }), 42));
  withEnv('DUMATE_P7_TEST_NUM', '-5', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42, { min: 0 }), 42));
  withEnv('DUMATE_P7_TEST_NUM', '99999', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42, { max: 65535 }), 42));
});

test('intEnv：合法整数原样返回，边界 min/max 含端点', () => {
  withEnv('DUMATE_P7_TEST_NUM', '8', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42), 8));
  withEnv('DUMATE_P7_TEST_NUM', ' 8 ', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42), 8));
  withEnv('DUMATE_P7_TEST_NUM', '0', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42, { min: 0 }), 0));
  withEnv('DUMATE_P7_TEST_NUM', '65535', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42, { min: 1, max: 65535 }), 65535));
  withEnv('DUMATE_P7_TEST_NUM', '1', () => assert.strictEqual(intEnv('DUMATE_P7_TEST_NUM', 42, { min: 1, max: 65535 }), 1));
});

test('floatEnv：比例类旋钮（如抖动上限）——合法小数原样、其余回落默认', () => {
  withEnv('DUMATE_P7_TEST_FLOAT', undefined, () => assert.strictEqual(floatEnv('DUMATE_P7_TEST_FLOAT', 0.1), 0.1));
  withEnv('DUMATE_P7_TEST_FLOAT', '', () => assert.strictEqual(floatEnv('DUMATE_P7_TEST_FLOAT', 0.1), 0.1));
  withEnv('DUMATE_P7_TEST_FLOAT', 'abc', () => assert.strictEqual(floatEnv('DUMATE_P7_TEST_FLOAT', 0.1), 0.1));
  withEnv('DUMATE_P7_TEST_FLOAT', '1.5', () => assert.strictEqual(floatEnv('DUMATE_P7_TEST_FLOAT', 0.1), 1.5));
  withEnv('DUMATE_P7_TEST_FLOAT', '1.5', () => assert.strictEqual(floatEnv('DUMATE_P7_TEST_FLOAT', 0.1, { max: 1 }), 0.1));
  withEnv('DUMATE_P7_TEST_FLOAT', '0.25', () => assert.strictEqual(floatEnv('DUMATE_P7_TEST_FLOAT', 0.1), 0.25));
  withEnv('DUMATE_P7_TEST_FLOAT', '.5', () => assert.strictEqual(floatEnv('DUMATE_P7_TEST_FLOAT', 0.1), 0.5));
  withEnv('DUMATE_P7_TEST_FLOAT', '0', () => assert.strictEqual(floatEnv('DUMATE_P7_TEST_FLOAT', 0.1, { min: 0 }), 0));
  withEnv('DUMATE_P7_TEST_FLOAT', '2', () => assert.strictEqual(floatEnv('DUMATE_P7_TEST_FLOAT', 0.1, { max: 1 }), 0.1));
});

test('budget：DUMATE_MIN/MAX_MAX_TOKENS 非法值回落默认 65536/131072，不取消钳制', () => {
  const oldMin = process.env.DUMATE_MIN_MAX_TOKENS;
  const oldMax = process.env.DUMATE_MAX_MAX_TOKENS;
  const modPath = require.resolve('../../src/budget');
  const reload = () => { delete require.cache[modPath]; return require('../../src/budget'); };
  try {
    process.env.DUMATE_MIN_MAX_TOKENS = 'abc';
    process.env.DUMATE_MAX_MAX_TOKENS = 'abc';
    const b1 = reload();
    assert.strictEqual(b1.resolveMaxTokens(1), 65536, '非法下限回落 65536');
    assert.strictEqual(b1.resolveMaxTokens(999999999), 131072, '非法上限回落 131072');
    assert.strictEqual(b1.resolveMaxTokens(1000), 65536);

    process.env.DUMATE_MIN_MAX_TOKENS = '0';
    process.env.DUMATE_MAX_MAX_TOKENS = '1000';
    const b2 = reload();
    assert.strictEqual(b2.resolveMaxTokens(5000), 1000, '0 仍表示关闭下限，显式上限生效');
    assert.strictEqual(b2.resolveMaxTokens(200), 200);
  } finally {
    if (oldMin === undefined) delete process.env.DUMATE_MIN_MAX_TOKENS; else process.env.DUMATE_MIN_MAX_TOKENS = oldMin;
    if (oldMax === undefined) delete process.env.DUMATE_MAX_MAX_TOKENS; else process.env.DUMATE_MAX_MAX_TOKENS = oldMax;
    delete require.cache[modPath];
  }
});

test('接线：server.js 的超时/告警阈值与上游体上限走 intEnv / bodyLimit（静态）', () => {
  const root = path.resolve(__dirname, '../..');
  const serverSrc = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
  assert.ok(/require\('\.\/env-num'\)/.test(serverSrc), 'server.js 未 require env-num');
  assert.ok(/intEnv\('DUMATE_UPSTREAM_TIMEOUT_MS'/.test(serverSrc), 'UPSTREAM_TIMEOUT_MS 未用 intEnv');
  assert.ok(/intEnv\('DUMATE_LAG_WARN_MS'/.test(serverSrc), 'LAG_WARN_MS 未用 intEnv');
  assert.ok(/bodyLimit\.maxUpstreamBytes\(\)/.test(serverSrc), 'MAX_UPSTREAM_BYTES 未用 bodyLimit.maxUpstreamBytes');
  const blSrc = fs.readFileSync(path.join(root, 'src/body-limit.js'), 'utf8');
  assert.ok(/require\('\.\/env-num'\)/.test(blSrc), 'body-limit 未 require env-num');
  assert.ok(/maxUpstreamBytes/.test(blSrc), 'body-limit 未导出 maxUpstreamBytes');
});
