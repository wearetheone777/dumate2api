// test/unit/dumate-rate-ledger.test.js - 实测倍率账本（P1 成本可视化，#32）
//
// 锁四件事：
//   1. **零外呼**：账本只读已落盘的缓存，读它不产生任何上游请求/积分消耗；
//   2. **两种口径永不混比**：pts/1k_out 与 pts/1k_tok 各自成序列，
//      不相减、不换算、不混排（本仓反复踩过的单位坑）；
//   3. **单点条目仍在表里**：history 是后加的，老缓存只有一个当前值 + 时刻——
//      丢弃等于把已经花积分测出来的数字变没；
//   4. **累计涨幅与环比分开**：多次小调（每次低于 5% 噪声阈值）逐次看不出来，
//      对首次的 vsFirstPct 才会显形。
//
// 运行：node --test test/unit/dumate-rate-ledger.test.js
'use strict';
const assert = require('assert');
const { test } = require('node:test');
const fs = require('fs');
const path = require('path');
const os = require('os');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-rate-ledger-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_DUMATE_RATE_FILE = path.join(TMP, 'rate-cache.json');
// 别被宿主环境的真实缓存影响
delete process.env.DUMATE_POOL_STATE;

const billing = require('../../src/dumate-billing');
const ledgerMod = require('../../src/dumate-rate-ledger');

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

function writeCache(obj) {
  fs.writeFileSync(process.env.DUMATE_DUMATE_RATE_FILE, JSON.stringify(obj, null, 1));
}

// ---------------------------------------------------------------------------
test('零外呼：只读缓存文件，不碰 http/https', () => {
  const http = require('http');
  const https = require('https');
  const origReq = http.request;
  const origHttps = https.request;
  let calls = 0;
  http.request = (...a) => { calls++; return origReq.apply(http, a); };
  https.request = (...a) => { calls++; return origHttps.apply(https, a); };
  try {
    writeCache({
      'deepseek-v4.1-flash-low-latency': {
        pointsPerKOut: 2.0, pointsPerKOutAt: NOW - DAY, measuredAt: NOW - DAY,
        history: [{ at: NOW - 8 * DAY, unit: 'pts/1k_out', value: 1.9 }],
      },
    });
    const r = ledgerMod.ledger({ now: NOW });
    assert.ok(r.rows.length === 1, '应当出一行');
  } finally {
    http.request = origReq;
    https.request = origHttps;
  }
  assert.strictEqual(calls, 0, '账本读取期间不得产生任何请求');
});

// ---------------------------------------------------------------------------
test('单点条目（无 history 的老缓存）仍在表里，如实 samples:1、vsFirst null', () => {
  writeCache({
    'glm-5.2': { pointsPerKOut: 3.5, pointsPerKOutAt: NOW - 2 * DAY, measuredAt: NOW - 2 * DAY },
  });
  const { rows } = ledgerMod.ledger({ now: NOW });
  assert.strictEqual(rows.length, 1, '老条目不得被丢掉');
  const out = rows[0]['pts/1k_out'];
  assert.strictEqual(out.sampleCount, 1);
  assert.strictEqual(out.value, 3.5);
  assert.strictEqual(out.vsFirstPct, null, '只有一个点，谈涨幅就是编');
  assert.deepStrictEqual(out.chain, [], '没有相邻两点，环比序列为空');
  assert.strictEqual(out.ageDays, 2);
});

test('过期条目如实标 fresh:false，不冒充新鲜值', () => {
  writeCache({
    'glm-5.2': {
      pointsPerKOut: 3.5, pointsPerKOutAt: NOW - billing.RATE_TTL_MS - DAY,
      measuredAt: NOW - billing.RATE_TTL_MS - DAY,
    },
  });
  const { rows } = ledgerMod.ledger({ now: NOW });
  assert.strictEqual(rows[0]['pts/1k_out'].fresh, false);
  assert.ok(rows[0]['pts/1k_out'].ageDays > 7);
});

// ---------------------------------------------------------------------------
test('两种口径各自成序列，绝不混比', () => {
  writeCache({
    'x-backend': {
      pointsPerKOut: 0.2, pointsPerKOutAt: NOW - DAY,
      billed: 0.05, billedAt: NOW - 3 * DAY,
      history: [
        { at: NOW - 9 * DAY, unit: 'pts/1k_out', value: 0.1 },
        { at: NOW - DAY, unit: 'pts/1k_out', value: 0.2 },
        { at: NOW - 12 * DAY, unit: 'pts/1k_tok', value: 0.04 },
        { at: NOW - 3 * DAY, unit: 'pts/1k_tok', value: 0.05 },
      ],
      measuredAt: NOW - DAY,
    },
  });
  const { rows } = ledgerMod.ledger({ now: NOW });
  const r = rows[0];
  const out = r['pts/1k_out'];
  const tok = r['pts/1k_tok'];
  // 单位字符串必须与 dumate-billing 写入侧一致（漂了就永远匹配不上）
  assert.strictEqual(out.unit, 'pts/1k_out');
  assert.strictEqual(tok.unit, 'pts/1k_tok');
  assert.strictEqual(out.value, 0.2, '积分/千out 的当前值');
  assert.strictEqual(tok.value, 0.05, '积分/千tok 的当前值——不受另一口径影响');
  assert.strictEqual(out.vsFirstPct, 100, '0.1 → 0.2 是 +100%');
  assert.strictEqual(tok.vsFirstPct, 25, '0.04 → 0.05 是 +25%');
  assert.notStrictEqual(out.vsFirstPct, tok.vsFirstPct, '两个数字来自不同单位，恰好相等才是问题');
  // 每条序列的样本只含自己口径
  assert.ok(out.series.every((s) => s.value >= 0.1 && s.value <= 0.2), 'out 序列不得混入 tok 样本');
  assert.ok(tok.series.every((s) => s.value >= 0.04 && s.value <= 0.05), 'tok 序列不得混入 out 样本');
  // primary 取更准的那个口径（双点解斜率）
  assert.strictEqual(r.primaryUnit, 'pts/1k_out');
});

test('只有一个口径时也出得来，且不编另一个口径', () => {
  writeCache({
    'only-tok': { billed: 1.2, billedAt: NOW - DAY, measuredAt: NOW - DAY },
  });
  const { rows } = ledgerMod.ledger({ now: NOW });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0]['pts/1k_out'], undefined, '没测过的口径不得出现在返回里');
  assert.strictEqual(rows[0].primaryUnit, 'pts/1k_tok');
  assert.strictEqual(rows[0].primaryValue, 1.2);
});

// ---------------------------------------------------------------------------
test('多次小调：逐次都在噪声阈值内，累计涨幅仍看得见', () => {
  // 1.00 → 1.04 → 1.08 → 1.12：每次 +3.8~4%，界面 5% 阈值一条都不报
  const hist = [1.00, 1.04, 1.08, 1.12].map((v, i) => ({
    at: NOW - (4 - i) * 5 * DAY, unit: 'pts/1k_out', value: v,
  }));
  writeCache({
    'slow-rise': { pointsPerKOut: 1.12, pointsPerKOutAt: NOW - 5 * DAY, measuredAt: NOW - 5 * DAY, history: hist },
  });
  const { rows } = ledgerMod.ledger({ now: NOW });
  const out = rows[0]['pts/1k_out'];
  assert.strictEqual(out.sampleCount, 4);
  assert.ok(out.chain.every((c) => Math.abs(c.pct) < 5),
    `环比都应低于 5% 噪声阈值：${out.chain.map((c) => c.pct).join(',')}`);
  assert.strictEqual(out.vsFirstPct, 12, '但对首次是 +12%——这正是 driftOf 看不到的部分');
  assert.strictEqual(out.min, 1.0);
  assert.strictEqual(out.max, 1.12);
});

test('同值连续样本裁剪后仍保留首末（平线也要能看出起点）', () => {
  const hist = [1, 1, 1, 2].map((v, i) => ({ at: NOW - (4 - i) * DAY, unit: 'pts/1k_out', value: v }));
  writeCache({ flat: { pointsPerKOut: 2, pointsPerKOutAt: NOW - DAY, measuredAt: NOW - DAY, history: hist } });
  const { rows } = ledgerMod.ledger({ now: NOW });
  const out = rows[0]['pts/1k_out'];
  assert.strictEqual(out.sampleCount, 4, '真实测了 4 次，不得因为裁剪说成 2 次');
  assert.strictEqual(out.chartPoints, 2, '画图只需首末两点（平线）');
  assert.strictEqual(out.series.length, 2);
  assert.strictEqual(out.chain.length, 3, '逐次环比仍是 3 步（含两次 0% 平线）——这是「价格一直没动」的证据');
  assert.deepStrictEqual(out.chain.map((c) => c.pct), [0, 0, 100]);
  assert.strictEqual(out.firstValue, 1);
  assert.strictEqual(out.value, 2);
  assert.strictEqual(out.vsFirstPct, 100);
});

// ---------------------------------------------------------------------------
test('排序：按积分/千out 降序，只有另一口径的排后面（不做跨单位比较）', () => {
  writeCache({
    'b-cheap': { pointsPerKOut: 0.1, pointsPerKOutAt: NOW - DAY, measuredAt: NOW - DAY },
    'a-expensive': { pointsPerKOut: 30, pointsPerKOutAt: NOW - DAY, measuredAt: NOW - DAY },
    'c-only-tok': { billed: 999, billedAt: NOW - DAY, measuredAt: NOW - DAY },
  });
  const { rows } = ledgerMod.ledger({ now: NOW });
  assert.deepStrictEqual(rows.map((r) => r.backend), ['a-expensive', 'b-cheap', 'c-only-tok'],
    'tok 的 999 不得因为数字大就排最前——单位不同不可比');
});

test('空缓存给空表而不是报错或编数据', () => {
  writeCache({});
  const r = ledgerMod.ledger({ now: NOW });
  assert.deepStrictEqual(r.rows, []);
  assert.ok(typeof r.note === 'string' && r.note.includes('零积分消耗'),
    '响应要自带口径说明，界面无需再硬编码一段解释');
});

test('坏条目（非对象/负值/无时刻）逐条跳过，不拖挂整表', () => {
  writeCache({
    bad1: null,
    bad2: 'string',
    bad3: { pointsPerKOut: -1, measuredAt: NOW },
    bad4: { pointsPerKOut: 0, measuredAt: NOW },
    good: { pointsPerKOut: 1.5, pointsPerKOutAt: NOW - DAY, measuredAt: NOW - DAY },
  });
  const { rows } = ledgerMod.ledger({ now: NOW });
  assert.strictEqual(rows.length, 1, `只应出 good 一行：${rows.map((r) => r.backend).join(',')}`);
  assert.strictEqual(rows[0].backend, 'good');
});

// ---------------------------------------------------------------------------
test('单位字符串与写入侧（dumate-billing 的 history.unit）一致', () => {
  // saveRateEntry 写进 history 的 unit 常量若改了名，账本就读不到样本了。
  // 这里用真实写入函数落一份，再要求账本读得出来——不靠两边的字面量巧合。
  const file = path.join(TMP, 'roundtrip.json');
  process.env.DUMATE_DUMATE_RATE_FILE = file;
  try {
    fs.rmSync(file, { force: true });
    billing.saveRateEntry('glm-5', { billed: 4.2, tokens: '36+16', measuredAt: NOW - 2 * DAY });
    billing.saveRateEntry('glm-5', { billed: 5.1, tokens: '36+16', measuredAt: NOW - DAY });
    const r = ledgerMod.ledger({ now: NOW });
    assert.strictEqual(r.rows.length, 1, '经真实写入口落的条目必须读得出来');
    const tok = r.rows[0]['pts/1k_tok'];
    assert.ok(tok, 'billed 口径（pts/1k_tok）应被认出来');
    assert.strictEqual(tok.value, 5.1);
    assert.strictEqual(tok.vsFirstPct, Math.round(((5.1 - 4.2) / 4.2) * 10000) / 100);
  } finally {
    process.env.DUMATE_DUMATE_RATE_FILE = path.join(TMP, 'rate-cache.json');
  }
});
