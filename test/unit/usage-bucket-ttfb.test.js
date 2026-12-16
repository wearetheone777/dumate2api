// test/unit/usage-bucket-ttfb.test.js — bucket() 的 TTFB/图片聚合与 by_account
//
// 锁三条不变量（都是「踩错会静默说反」级）：
//   1. 无首字样本 → ttfb_p50/p90/avg 是 null，不是 0（没有样本 ≠ 首字 0ms）；
//   2. image_compressed 与 image_cached 分开累加（同 0 但字节变小 = 缓存命中，
//      合并成一个数就区分不了「压缩生效」和「命中缓存」）；
//   3. 分位数用精确最近秩，且内部累加器 _ft 不出现在结果行里。
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

// bucket 是 routes/usage.js 的私有函数；该文件 require 链带 reqlog/pointsCache，
// 直接 require 整个路由模块在测试环境里会拉起账号池。这里用模块源码的函数体做
// 受控加载——提取 bucket/percentile 两个纯函数，不执行文件其余部分。
const SRC = path.join(__dirname, '..', '..', 'src', 'admin', 'routes', 'usage.js');
const code = fs.readFileSync(SRC, 'utf8');
const start = code.indexOf('function percentile');
const end = code.indexOf('const routes = [');
assert.ok(start > 0 && end > start, 'usage.js 结构变化：找不到 bucket/percentile 提取区间');
// eslint-disable-next-line no-new-func
const { bucket, percentile } = new Function(
  `${code.slice(start, end)}; return { bucket, percentile };`
)();

test('percentile：空数组 null；最近秩取值', () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([10, 20, 30], 0.5), 20);
  assert.equal(percentile([10, 20, 30], 0.9), 30);
  assert.equal(percentile([10], 0.5), 10);
});

test('bucket：TTFB 精确分位 + 无样本 null', () => {
  const rows = [
    { model: 'a', total_tokens: 100, input_tokens: 60, output_tokens: 40, ms: 1000, status: 200, first_token_ms: 100 },
    { model: 'a', total_tokens: 100, input_tokens: 60, output_tokens: 40, ms: 1200, status: 200, first_token_ms: 300 },
    { model: 'a', total_tokens: 100, input_tokens: 60, output_tokens: 40, ms: 800, status: 200, first_token_ms: 200 },
    // 这条没有 first_token_ms（非流式/老日志）：不进样本，不能当 0
    { model: 'a', total_tokens: 50, input_tokens: 30, output_tokens: 20, ms: 900, status: 200 },
    { model: 'b', total_tokens: 10, input_tokens: 5, output_tokens: 5, ms: 500, status: 200 },
  ];
  const out = bucket(rows, (r) => r.model, 'model');
  const a = out.find((x) => x.model === 'a');
  const b = out.find((x) => x.model === 'b');
  assert.equal(a.ttfb_samples, 3, '缺字段的行不进样本');
  assert.equal(a.ttfb_p50, 200);
  assert.equal(a.ttfb_p90, 300);
  assert.equal(a.avg_first_token_ms, 200);
  // b 一条样本都没有：null，不是 0
  assert.equal(b.ttfb_samples, 0);
  assert.equal(b.ttfb_p50, null);
  assert.equal(b.ttfb_p90, null);
  assert.equal(b.avg_first_token_ms, null);
  // 内部累加器不外泄
  assert.equal(a._ft, undefined);
  assert.ok(!('_ft' in JSON.parse(JSON.stringify(a))), 'JSON 序列化后不能带 _ft');
});

test('bucket：图片观测分列（compressed 与 cached 不混）', () => {
  const rows = [
    { model: 'x', total_tokens: 1, ms: 1, status: 200, image_count: 2, image_compressed: 1, image_cached: 0, image_bytes: 5000, image_bytes_before: 40000 },
    { model: 'x', total_tokens: 1, ms: 1, status: 200, image_count: 1, image_compressed: 0, image_cached: 1, image_bytes: 3000, image_bytes_before: 3000 },
    { model: 'x', total_tokens: 1, ms: 1, status: 200 }, // 无图请求：不计 image_requests
  ];
  const [x] = bucket(rows, (r) => r.model, 'model');
  assert.equal(x.image_requests, 2);
  assert.equal(x.image_compressed, 1);
  assert.equal(x.image_cached, 1);
  assert.equal(x.image_bytes, 8000);
  assert.equal(x.image_bytes_before, 43000);
});

test('bucket：按账号维度可用（labelKey=name）', () => {
  const rows = [
    { account: '号一', total_tokens: 10, ms: 100, status: 200, first_token_ms: 50 },
    { account: '号一', total_tokens: 20, ms: 100, status: 500 },
    { total_tokens: 5, ms: 100, status: 200 }, // 历史行没有 account → (未知)，不并入真号
  ];
  const out = bucket(rows, (r) => r.account, 'name');
  const one = out.find((x) => x.name === '号一');
  const unk = out.find((x) => x.name === '(未知)');
  assert.equal(one.requests, 2);
  assert.equal(one.failed, 1);
  assert.equal(one.ttfb_samples, 1);
  assert.equal(unk.requests, 1);
});
