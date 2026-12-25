// test/unit/account-allowlist-channels.test.js - account_allowlist 在直连与搭子通道生效（P8-C）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-p8-alf-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
process.env.DUMATE_KEY_QUOTA = '1';
fs.writeFileSync(path.join(TMP, 'web-accounts.json'), JSON.stringify({
  accounts: [
    { id: 1, name: 'acct-1', enabled: true },
    { id: 2, name: 'acct-2', enabled: true },
  ],
}));

const cp = require('../../src/channel-pool');
const webPool = require('../../src/web-pool');
const fallback = require('../../src/fallback-web');

test('filterCandidatesByKey：通道:id 与裸 id 都认；无白名单/空白名单原样', () => {
  const cands = [{ id: 1 }, { id: 2 }, { id: 3 }];
  assert.deepStrictEqual(
    cp.filterCandidatesByKey('qwenwork', cands, { account_allowlist: ['qwenwork:1', '3'] }).map((a) => a.id),
    [1, 3]);
  assert.deepStrictEqual(
    cp.filterCandidatesByKey('qwenwork', cands, { account_allowlist: ['2'] }).map((a) => a.id),
    [2]);
  assert.deepStrictEqual(cp.filterCandidatesByKey('qwenwork', cands, {}).map((a) => a.id), [1, 2, 3]);
  assert.deepStrictEqual(cp.filterCandidatesByKey('qwenwork', cands, null).map((a) => a.id), [1, 2, 3]);
  assert.deepStrictEqual(
    cp.filterCandidatesByKey('qwenwork', cands, { account_allowlist: ['qwenwork:999'] }).map((a) => a.id), []);
  assert.strictEqual(cp.accountAllowlistError('qwenwork', {}).statusCode, 403);
});

test('channel-pool.pickCandidate：只从白名单账号里选；全被挡返回 null', () => {
  const key = { account_allowlist: ['qwenwork:2'] };
  for (let i = 0; i < 8; i++) {
    const sel = cp.pickCandidate('qwenwork', [{ id: 1 }, { id: 2 }], { key });
    assert.ok(sel, '第 ' + i + ' 次应有可选账号');
    assert.strictEqual(sel.account.id, 2, '只允许选 2');
    cp.release(sel.uid);
  }
  assert.strictEqual(cp.pickCandidate('qwenwork', [{ id: 1 }, { id: 2 }], { key: { account_allowlist: ['qwenwork:999'] } }), null);
  const av = cp.availability('qwenwork', [{ id: 1 }, { id: 2 }], { key: { account_allowlist: ['qwenwork:999'] } });
  assert.strictEqual(av.usable, false);
});

test('web-pool：白名单只允许搭子可用账号；全被挡时 callWithFailover/Stream 直接 403 不外呼', async () => {
  const hit = webPool.pick(new Set(), { key: { account_allowlist: ['dumate:2'] } });
  assert.ok(hit, '应有可选账号');
  assert.strictEqual(hit.account.id, 2);
  assert.strictEqual(webPool.pick(new Set(), { key: { account_allowlist: ['dumate:999'] } }), null);
  assert.strictEqual(webPool.keyAllowlistBlocked({ account_allowlist: ['dumate:999'] }), true);
  assert.strictEqual(webPool.keyAllowlistBlocked({}), false);

  const blocked = { account_allowlist: ['dumate:999'] };
  const r1 = await webPool.callWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [] }, { key: blocked, timeout: 1000 });
  assert.strictEqual(r1.ok, false);
  assert.strictEqual(r1.status, 403);
  assert.match(r1.error, /account_allowlist/);
  const r2 = await webPool.callStreamWithFailover('/chat/completions', 'POST',
    { model: 'model-text', messages: [], stream: true }, () => {}, { key: blocked, timeout: 1000 });
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(r2.status, 403);
});

test('fallback-web.callWebPool 把 key 透传给池（不丢白名单）', async () => {
  const real = webPool.callWithFailover;
  let gotKey = null;
  webPool.callWithFailover = async (p, m, body, opts) => {
    gotKey = opts && opts.key;
    return { ok: false, status: 403, error: 'blocked', attempts: 0 };
  };
  try {
    const key = { id: 42, account_allowlist: ['dumate:1'] };
    const { done, ready, flush } = fallback.callWebPool({ stream: false, model: 'glm-5', messages: [] }, { key });
    ready.catch(() => {});
    await done;
    assert.strictEqual(gotKey, key, 'fallback-web 必须把 opts.key 传进 pool');
    void flush;
  } finally { webPool.callWithFailover = real; }
});

test('源码守卫：直连通道 provider 与 9080/9084 入口都接上白名单', () => {
  const read = (rel) => fs.readFileSync(path.resolve(__dirname, '../../src', rel), 'utf8');
  for (const [f, pat] of [
    ['qwenwork/index.js', /filterCandidatesByKey\(CHANNEL, authStore\.findUsable\(\), opts\.key\)/],
    ['qwenwork/index.js', /pickCandidate\(CHANNEL, usable, \{[^}]*key: opts\.key/],
    ['qoder/index.js', /filterCandidatesByKey\(CHANNEL,/],
    ['qoder/index.js', /pickCandidate\(CHANNEL, usable, \{[^}]*key: opts\.key/],
    ['traework/index.js', /filterCandidatesByKey\(CHANNEL, usableAll, opts\.key\)/],
    ['traework/index.js', /pickCandidate\(CHANNEL, listUsable, \{[^}]*key: opts\.key/s],
    ['server.js', /callWebPool\(parsedBody, \{[^}]*key: clientReq\._apiKey/s],
    ['fallback-web.js', /opts\.key \? \{ key: opts\.key \} : \{\}/],
  ]) {
    assert.match(read(f), pat, f + ' 缺少接线：' + pat);
  }
  const wg = read('web-gateway.js');
  const hits = (wg.match(/key: req\._apiKey \|\| null/g) || []).length;
  assert.ok(hits >= 3, '9084 三处 pool.callWithFailover 都要传 key，实际 ' + hits);
});
