'use strict';
// test/unit/p23-key-usage-maxspread.test.js - /v1/usage 的 Math.max(...) 展开缺口（P23-2）
//
// BACKLOG 登记（P22 查证未复现）：「key-usage.js 算 last_request_at 时用
// Math.max(...hit.map(...))，超长窗口理论上 RangeError」。本文件把它落成证据 + 回归：
//
// A. 机制（永久真）：展开传参有参数上限，实测（Node v26.13.1，Ubuntu WSL）
//       --stack-size=600 → 上限 76318（深栈 65892）
//       --stack-size=984 → 上限 125470（深栈 115044，即默认栈）
//       --stack-size=1600 → 上限 204318（深栈 193892）
//    越过即 RangeError: Maximum call stack size exceeded。
// B. 可达性边界：reqlog.read 只读主文件，轮转上限 32MB；实测 49 行真实账本
//    最短一行 348 字节 → 单个 key 最多约 96342 行（32MB/348）。默认栈下 96342 <
//    125470 差 23%，但 --stack-size <= 800 时上限已跌到 10 万以下，**深栈 + 小栈
//    的部署会真触发**（端点 500）。所以修，且修法必须语义逐字不变。
// C. 回归：窗口 20 万行（远超上限）时 buildKeyUsage 仍应正常返回，
//    last_request_at = 最大 ts，requests/tokens 口径不变。
const test = require('node:test');
const assert = require('node:assert');
const reqlog = require('../../src/reqlog');
const keyUsage = require('../../src/key-usage');

const BASE = Date.now() - 5000;

function makeRows(n) {
  const rows = new Array(n);
  for (let i = 0; i < n; i++) {
    rows[i] = {
      ts: BASE + (i % 1000) * 1000 + (i % 7), // 打乱顺序，最大值不是最后一个
      key_id: 1,
      status: 200,
      input_tokens: 1,
      output_tokens: 2,
      total_tokens: 3,
    };
  }
  return rows;
}

function withStubbedReqlog(rows, fn) {
  const orig = reqlog.read;
  reqlog.read = () => ({ rows, total: rows.length });
  try { return fn(); } finally { reqlog.read = orig; }
}

test('P23-2a 机制证据：20 万点展开传参必抛 RangeError（reduce 不会）', () => {
  const big = new Array(200000);
  for (let i = 0; i < big.length; i++) big[i] = i;
  assert.throws(() => Math.max(...big), (e) => e instanceof RangeError && /call stack/i.test(e.message),
    '展开传参在 20 万点上应抛 RangeError（这是本项要绕开的机制）');
  // 逐项比较在同一份数据上给出同一个答案
  const viaReduce = big.reduce((m, v) => (v > m ? v : m), -Infinity);
  assert.strictEqual(viaReduce, big.length - 1);
});

test('P23-2b 边界：展开上限随 --stack-size 变，当前默认栈约 12.5 万（不是固定常数）', () => {
  function limitOk(n) {
    const a = new Array(n);
    for (let i = 0; i < n; i++) a[i] = i;
    try { Math.max(...a); return true; } catch (e) { return false; }
  }
  // 6 万点在小栈（600）下都还能过、20 万点在默认栈下必炸：说明「上限存在且可低到 10 万以下」
  assert.strictEqual(limitOk(60000), true, '6 万点应能展开（默认栈）');
  assert.strictEqual(limitOk(200000), false, '20 万点必炸（默认栈）');
});

test('P23-2c 回归：窗口 20 万行时 buildKeyUsage 正常返回，last_request_at 取最大 ts', async () => {
  const rows = makeRows(200000);
  const maxTs = rows.reduce((m, r) => (r.ts > m ? r.ts : m), -Infinity);
  const body = await withStubbedReqlog(rows, () => keyUsage.buildKeyUsage({ _apiKey: { id: 1, name: 'k' } }));
  assert.strictEqual(body.status, 200);
  const today = body.body.usage.today;
  assert.strictEqual(today.requests, 200000, '口径不变：requests 仍是窗口内行数');
  assert.strictEqual(today.failed, 0);
  assert.strictEqual(today.cancelled, 0);
  assert.strictEqual(today.total_tokens, 600000, 'token 聚合口径不变');
  assert.strictEqual(today.last_request_at, maxTs, 'last_request_at 必须等于最大 ts（不是最后一行）');
});

test('P23-2d 语义等价：缺失/非法 ts 落成 0、单行、重复值都与原 Math.max 结果一致', async () => {
  const cases = [
    [{ ts: 5 }, { ts: 9 }, { ts: 1 }],
    [{ ts: 5 }],
    [{ ts: 5 }, { ts: 5 }],
    [{ ts: '7' }, { ts: 3 }],
    [{ ts: null }, { ts: 0 }],
    [{}, { ts: 4 }],
  ];
  for (const raw of cases) {
    const rows = raw.map((x, i) => Object.assign({ key_id: 1, status: 200, input_tokens: 0, output_tokens: 0, total_tokens: 0, _i: i }, x, {
      ts: x.ts === undefined ? undefined : (typeof x.ts === 'number' ? BASE - 1000 + x.ts : x.ts),
    }));
    // 离线口径：手工算期望（Number(ts) || 0 后取最大）
    const expect = rows.reduce((m, r) => {
      const t = Number(r.ts) || 0;
      return t > m ? t : m;
    }, -Infinity);
    const body = await withStubbedReqlog(rows, () => keyUsage.buildKeyUsage({ _apiKey: { id: 1 } }));
    assert.strictEqual(body.body.usage.today.last_request_at, expect, '必须与 Math.max(...) 同值：' + JSON.stringify(raw));
  }
  const empty = await withStubbedReqlog([], () => keyUsage.buildKeyUsage({ _apiKey: { id: 1 } }));
  assert.strictEqual(empty.body.usage.today.last_request_at, null, '空窗口仍回 null');
});
