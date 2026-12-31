// test/unit/helpers/maas-fixtures.js - MaaS 单测共用夹具（P68 抽出）
//
// `qwen-maas-pool.test.js`（P62）与 `p68-maas-default-allowlist-pool.test.js`
// （P68）共用同一份临时目录隔离 / fakeStore / fakeDeps / resetPool，避免两套
// 夹具漂移。两个测试文件各自独立跑（node --test <file>）都能用。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

// 池状态/数据目录隔离（pool.js 在 require 时固化 DUMATE_POOL_STATE）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-maas-'));
if (!process.env.DUMATE_POOL_STATE) process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
if (!process.env.DUMATE_ADMIN_DATA) process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_QWENWORK_MAAS = '1';
// 默认关池选号（P62 开关），各用例按需开启；P68 默认路径用例不开
delete process.env.DUMATE_QWENWORK_MAAS_POOL;
delete process.env.DUMATE_QWENWORK_ACCOUNT;
delete process.env.DUMATE_QWENWORK_DAILY_PROTECT;

const maas = require('../../../src/qwenwork/maas');
const channelPool = require('../../../src/channel-pool');
const { pool } = require('../../../src/pool');

const A = { id: 1, nickname: '千问甲', accessToken: 'at-A', refreshToken: 'rt-A' };
const B = { id: 2, nickname: '千问乙', accessToken: 'at-B', refreshToken: 'rt-B' };

function fakeStore(preferred) {
  const calls = { preferred: 0, findUsable: 0, patches: [] };
  const store = {
    preferred() { calls.preferred++; return preferred; },
    findUsable() { calls.findUsable++; return [A, B]; },
    patch(id, patch) { calls.patches.push({ id, ...patch }); },
    get(id) { return [A, B].find((a) => a.id === id) || null; },
  };
  return { store, calls };
}

/**
 * 换票桩：按 Authorization 里的账号 token 发不同的票（ticket-A / ticket-B），
 * 这样聊天请求的 Authorization 就能反推用了哪个账号。
 */
function fakeDeps(store, opts = {}) {
  const seen = { mints: [], posts: [] };
  const post = async (url, body, headers) => {
    seen.mints.push(headers.Authorization);
    const who = String(headers.Authorization || '').replace(/^Bearer /, '').replace(/^at-/, '');
    return {
      status: 201,
      raw: JSON.stringify({
        access_token: `ticket-${who}`,
        base_url: 'https://api9.qwenwork.cn',
        session_id: `sid-${who}`,
        expires_at_ms: Date.now() + 7200000,
        ttl_ms: 7200000,
      }),
    };
  };
  const postStream = async (url, body, headers, onChunk) => {
    seen.posts.push(headers.Authorization);
    const fail = typeof opts.fail === 'function' ? opts.fail(headers.Authorization) : null;
    if (fail === 429) return { status: 429, headers: {}, raw: '{"error":"rate limited"}' };
    if (fail === 401) return { status: 401, headers: {}, raw: '{"error":"expired"}' };
    if (fail === 'after-frames') {
      if (onChunk) onChunk('{"choices":[{"index":0,"delta":{"content":"半句"}}]}');
      throw new Error('socket hang up');
    }
    if (onChunk) onChunk('{"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}');
    return { status: 200, headers: {}, raw: 'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n' };
  };
  return { deps: { authStore: store, post, postStream }, seen };
}

function resetPool() {
  maas._resetMint();
  channelPool._stickyClear();
  for (const id of [A.id, B.id]) {
    const uid = channelPool.uidOf('qwenwork', id);
    try { pool.release(uid); } catch (e) { /* 未占用 */ }
    try { pool.revive(uid); } catch (e) { /* 无记录 */ }
  }
}

/** 临时替换 `index.send`（回落应用链路的断言用）；返回 restore。 */
function stubIndexSend(impl) {
  const idx = require('../../../src/qwenwork/index');
  const orig = idx.send;
  idx.send = impl;
  return () => { idx.send = orig; };
}

module.exports = {
  TMP, A, B, maas, channelPool, pool,
  fakeStore, fakeDeps, resetPool, stubIndexSend,
};
