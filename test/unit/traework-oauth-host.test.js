// test/unit/traework-oauth-host.test.js - TRAE 回调 host 白名单（审计 2026-12-28）
//
// 锁住的安全边界（admin-verified #54）：`/login/callback` 把回调自带的 host
// 直接当换票目标、并往里 POST refreshToken——域外主机必须被拒，凭证绝不外发。
const { test } = require('node:test');
const assert = require('node:assert');

const { tmpDir } = require('../helpers/tmpdir');
process.env.DUMATE_ADMIN_DATA = tmpDir('traework-oauth-host');

const c = require('../../src/traework/constants');
const login = require('../../src/traework/login');

test('sanitizeOAuthHost：放行 TRAE 自家域，拒绝域外/非 https/垃圾输入', () => {
  assert.strictEqual(c.sanitizeOAuthHost(''), '', '空串表示回调没带 host，交给候选链');
  assert.strictEqual(c.sanitizeOAuthHost('https://api-sg-central.trae.ai'), 'https://api-sg-central.trae.ai');
  assert.strictEqual(c.sanitizeOAuthHost('https://api.trae.com.cn'), 'https://api.trae.com.cn');
  assert.strictEqual(c.sanitizeOAuthHost('https://grow-normal.traeapi.us'), 'https://grow-normal.traeapi.us');
  assert.strictEqual(c.sanitizeOAuthHost('https://api5-normal.mchost.guru'), 'https://api5-normal.mchost.guru');
  // 域外 / 仿冒后缀 / 非 https / 无法解析
  assert.strictEqual(c.sanitizeOAuthHost('https://evil.com'), null);
  assert.strictEqual(c.sanitizeOAuthHost('https://trae.cn.evil.com'), null);
  assert.strictEqual(c.sanitizeOAuthHost('https://evil-trae.cn'), null);
  assert.strictEqual(c.sanitizeOAuthHost('http://api.trae.cn'), null);
  assert.strictEqual(c.sanitizeOAuthHost('not a url'), null);
});

test('exchangeAndSave：域外 host 在换票前即被拒绝（refreshToken 不外发）', async () => {
  const r = await login.exchangeAndSave({
    refreshToken: 'r', deviceId: 'd', machineId: 'm', host: 'https://evil.example',
  });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /白名单/);
});
