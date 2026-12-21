// test/unit/retry-after.test.js - 上游限流等待时长解析（P0-1）
const { test } = require('node:test');
const assert = require('node:assert');
const ra = require('../../src/retry-after');

test('priority: guard-retry-after-ms（毫秒）优先于 retry-after', () => {
  assert.equal(ra.parseRetryAfterMs({
    'guard-retry-after-ms': '1200000',
    'retry-after': '30',
  }), 1200000);
  assert.equal(ra.parseRetryAfterMs(new Headers({
    'Guard-Retry-After-Ms': '3827045',
    'Retry-After': '12',
  })), 3827045);
});

test('fallback: retry-after 秒数 / HTTP-date', () => {
  assert.equal(ra.parseRetryAfterMs({ 'retry-after': '42' }), 42000);
  const now = Date.parse('2026-12-17T00:00:00Z');
  assert.equal(ra.parseRetryAfterMs({ 'retry-after': 'Thu, 17 Dec 2026 00:00:30 GMT' }, now), 30000);
  assert.equal(ra.parseRetryAfterMs({ 'retry-after': 'Wed, 16 Dec 2026 23:59:00 GMT' }, now), 0, '过期日期不返回负数');
});

test('无效/缺失头返回 0（不编默认值）', () => {
  assert.equal(ra.parseRetryAfterMs(null), 0);
  assert.equal(ra.parseRetryAfterMs({}), 0);
  assert.equal(ra.parseRetryAfterMs({ 'guard-retry-after-ms': 'abc', 'retry-after': 'soon' }), 0);
  assert.equal(ra.parseRetryAfterMs({ 'guard-retry-after-ms': '0' }), 0, '0 视作无效（由池层兜底）');
});

test('retryAfterHeader 秒数向上取整', () => {
  assert.deepEqual(ra.retryAfterHeader(120000), { 'Retry-After': '120' });
  assert.deepEqual(ra.retryAfterHeader(120001), { 'Retry-After': '121' });
  assert.deepEqual(ra.retryAfterHeader(0), {});
  assert.deepEqual(ra.retryAfterHeader(undefined), {});
});

test('retryHeadersFromResponse：优先原 Retry-After，其次从 guard 换算；带冷却毫秒', () => {
  let h = ra.retryHeadersFromResponse({ headers: { 'retry-after': '7' } });
  assert.equal(h['Retry-After'], '7');
  h = ra.retryHeadersFromResponse({ headers: { 'guard-retry-after-ms': '5000' } });
  assert.equal(h['Retry-After'], '5');
  assert.equal(h['X-Dumate-Cooldown-Ms'], '5000');
  h = ra.retryHeadersFromResponse({ headers: {} });
  assert.deepEqual(h, {});
});
