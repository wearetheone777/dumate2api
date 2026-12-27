// test/unit/qoder-retry-pool-accounting.test.js - 瞬时重试必须经过池记账（P8-E）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-p8-retry-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
process.env.DUMATE_KEY_QUOTA = '1';

const cp = require('../../src/channel-pool');
const { pool } = require('../../src/pool');

test('pickRetryCandidate：命中即占在途名额、release 后归零；不查冷却但守在途帽', () => {
  assert.strictEqual(typeof cp.pickRetryCandidate, 'function', '需要共享的重试选号');
  process.env.DUMATE_QODER_INFLIGHT_MAX = '1';
  try {
    // 先占满 cap=1：重试选号必须返回 null（旧实现手工构造 sel 会绕过 cap）
    assert.strictEqual(pool.acquire('qoder:1'), true);
    const none = cp.pickRetryCandidate('qoder', [{ id: 1 }], {});
    assert.strictEqual(none, null, '在途帽满时不能返回候选');
    pool.release('qoder:1');

    const sel = cp.pickRetryCandidate('qoder', [{ id: 1 }, { id: 2 }], {});
    assert.ok(sel, '有空间时应选中');
    assert.strictEqual(pool.status(sel.uid).in_flight, 1, '选中即 acquire，在途 = 1');
    cp.release(sel.uid);
    assert.strictEqual(pool.status(sel.uid).in_flight, 0, 'release 后归零');

    // 冷却不拦重试（瞬时重试刻意绕过冷却，防排队秒失败）
    pool.noteError('qoder:2', { kind: 'soft', message: 'throttled', retryAfterMs: 60000 });
    const retry = cp.pickRetryCandidate('qoder', [{ id: 2 }], {});
    assert.ok(retry, '冷却中的账号仍可被瞬时重试选中');
    cp.release(retry.uid);
  } finally {
    delete process.env.DUMATE_QODER_INFLIGHT_MAX;
  }
});

test('pickRetryCandidate：同样尊重 Key 的 account_allowlist', () => {
  const key = { account_allowlist: ['qoder:2'] };
  for (let i = 0; i < 5; i++) {
    const sel = cp.pickRetryCandidate('qoder', [{ id: 1 }, { id: 2 }], { key, startIndex: 0 });
    assert.ok(sel, '应有可选');
    assert.strictEqual(sel.account.id, 2, '重试路径也不能选到白名单外账号');
    cp.release(sel.uid);
  }
  assert.strictEqual(cp.pickRetryCandidate('qoder', [{ id: 1 }, { id: 2 }], { key: { account_allowlist: ['qoder:999'] } }), null);
});

test('qoder/index.js 瞬时重试分支走 pickRetryCandidate，不再手工构造 sel', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../../src/qoder/index.js'), 'utf8');
  assert.match(src, /pickRetryCandidate\(CHANNEL, usable, \{/);
  assert.ok(!/uid: channelPool\.uidOf\(CHANNEL, cand\.id\)/.test(src),
    '不能手工构造未 acquire 的 sel');
});
