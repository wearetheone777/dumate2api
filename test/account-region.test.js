// test/account-region.test.js - 区域归属与日志行过滤的单一来源
//
// 锁两条不变量：
// 1. 账号库的区域是权威（埋点脏数据要靠它纠偏），行内 region 只作回落；
// 2. 「国内」包含 region 缺失的历史行，「国际」只看明确 intl 的行。
const test = require('node:test');
const assert = require('node:assert/strict');
const { hasRegion, regionOfAccount, rowInRegion } = require('../src/account-region');

test('hasRegion：只有 TRAE/Qoder/WorkBuddy 有区域视图', () => {
  assert.equal(hasRegion('traework'), true);
  assert.equal(hasRegion('qoder'), true);
  assert.equal(hasRegion('workbuddy'), true);
  assert.equal(hasRegion('dumate'), false);
  assert.equal(hasRegion('qwenwork'), false);
});

test('regionOfAccount：TRAE 用 intl，Qoder/WorkBuddy 用 global（同义）', () => {
  assert.equal(regionOfAccount('traework', { region: 'intl' }), 'intl');
  assert.equal(regionOfAccount('traework', { region: '' }), 'cn');
  assert.equal(regionOfAccount('qoder', { region: 'global' }), 'intl');
  assert.equal(regionOfAccount('qoder', { region: 'cn' }), 'cn');
  assert.equal(regionOfAccount('workbuddy', { region: 'INTL' }), 'intl');
  assert.equal(regionOfAccount('workbuddy', {}), 'cn');
});

test('rowInRegion：账号库优先、行内字段回落、无 region 概念恒真', () => {
  const map = new Map([['cn-a', 'cn'], ['intl-a', 'intl']]);
  // 埋点脏数据：行内写 intl，但账号库说它是国内号 → 以账号库为准
  assert.equal(rowInRegion('traework', 'cn', { account: 'cn-a', region: 'intl' }, map), true);
  assert.equal(rowInRegion('traework', 'intl', { account: 'cn-a', region: 'intl' }, map), false);
  // 查不到账号（已删号/历史行）：回落行内字段；缺失 = 国内
  assert.equal(rowInRegion('traework', 'cn', { account: 'gone', region: 'intl' }, map), false);
  assert.equal(rowInRegion('traework', 'cn', { account: 'gone' }, map), true);
  assert.equal(rowInRegion('traework', 'intl', { account: 'gone' }, map), false);
  // 没传 region / 通道无区域概念：不过滤
  assert.equal(rowInRegion('traework', '', { account: 'cn-a', region: 'intl' }, map), true);
  assert.equal(rowInRegion('dumate', 'intl', { account: 'x' }, null), true);
});