// test/unit/route-group-key-constraints.test.js - 路由组 × Key 约束与换成员安全（P8-A）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-p8-rg-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
process.env.DUMATE_KEY_QUOTA = '1';

const groups = require('../../src/route-groups');
const router = require('../../src/upstream-router');
const keys = require('../../src/keys');

function writeGroups(dir, cfg) {
  const f = path.join(dir, groups.FILE);
  fs.writeFileSync(f, JSON.stringify(cfg), 'utf8');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(f, later, later);
  groups._resetForTest();
}

const ok = () => ({ ok: true });
const CFG = {
  groups: [
    { name: 'fast', members: ['qwen/pro', 'glm-5'] },
    { name: 'qonly', members: ['qoder/gfmodel'] },
  ],
};

test('keyAllowsTarget：channel / model_allowlist / region 三条与 validate 同义', () => {
  assert.strictEqual(typeof keys.keyAllowsTarget, 'function', '需要共享纯判据');
  const dumate = { id: 1, enabled: true, channel: 'dumate' };
  assert.strictEqual(keys.keyAllowsTarget(dumate, { model: 'glm-5', channel: 'dumate' }), true);
  assert.strictEqual(keys.keyAllowsTarget(dumate, { model: 'qwen/pro', channel: 'qwenwork' }), false);
  const allow = { id: 2, enabled: true, model_allowlist: ['glm-*', 'qwen/*'] };
  assert.strictEqual(keys.keyAllowsTarget(allow, { model: 'glm-5', channel: 'dumate' }), true);
  assert.strictEqual(keys.keyAllowsTarget(allow, { model: 'qoder/gfmodel', channel: 'qoder' }), false);
  const intl = { id: 3, enabled: true, region: 'intl' };
  assert.strictEqual(keys.keyAllowsTarget(intl, { model: 'glm-5', channel: 'dumate' }), false);
  assert.strictEqual(keys.keyAllowsTarget(intl, { model: 'qoder/gfmodel', channel: 'qoder' }), true);
  assert.strictEqual(keys.keyAllowsTarget(null, { model: 'qoder/gfmodel', channel: 'qoder' }), true);
});

test('resolveWithGroup：按 Key 约束过滤成员，无 key 时与旧行为一致', () => {
  writeGroups(TMP, CFG);
  const none = router.resolveWithGroup('fast', { availability: ok });
  assert.strictEqual(none.channel, 'qwenwork', '无 key 时首个成员仍是 qwenwork');

  const r = router.resolveWithGroup('fast', {
    availability: ok,
    key: { id: 1, enabled: true, channel: 'dumate' },
  });
  assert.strictEqual(r.channel, 'dumate', 'dumate 绑定的 key 不能被路由组带去 qwenwork');
  assert.strictEqual(r.model, 'glm-5');
  assert.ok(r.group.skipped.some((s) => s.member === 'qwen/pro' && /key|channel|约束/i.test(s.reason)),
    '跳过原因要说明是 Key 约束：' + JSON.stringify(r.group.skipped));

  const q = router.resolveWithGroup('qonly', {
    availability: ok,
    key: { id: 2, enabled: true, channel: 'qoder' },
  });
  assert.strictEqual(q.channel, 'qoder');
  assert.deepStrictEqual(q.group.skipped, []);

  const a = router.resolveWithGroup('fast', {
    availability: ok,
    key: { id: 3, enabled: true, model_allowlist: ['glm-*'] },
  });
  assert.strictEqual(a.channel, 'dumate');
  assert.strictEqual(a.model, 'glm-5');

  const reg = router.resolveWithGroup('fast', {
    availability: ok,
    key: { id: 4, enabled: true, region: 'intl' },
  });
  assert.ok(reg.error, '全部成员被 region 挡住时应报错');
  assert.strictEqual(reg.errorStatus, 503);
});

test('authChannelForGroup：组名鉴权通道由允许成员决定，非组名返回 null', () => {
  writeGroups(TMP, CFG);
  assert.strictEqual(router.authChannelForGroup('glm-5', { id: 1, enabled: true, channel: 'dumate' }), null);

  const dm = router.authChannelForGroup('fast', { id: 1, enabled: true, channel: 'dumate' });
  assert.strictEqual(dm.channel, 'dumate');
  const qd = router.authChannelForGroup('qonly', { id: 2, enabled: true, channel: 'qoder' });
  assert.strictEqual(qd.channel, 'qoder');

  const badChannel = router.authChannelForGroup('fast', { id: 3, enabled: true, channel: 'qoder' });
  assert.strictEqual(badChannel.reason, 'channel_not_allowed');
  const badRegion = router.authChannelForGroup('fast', { id: 4, enabled: true, region: 'intl' });
  assert.strictEqual(badRegion.reason, 'region_not_available');
  const allowOk = router.authChannelForGroup('fast', { id: 5, enabled: true, model_allowlist: ['qwen/*'] });
  assert.strictEqual(allowOk.channel, 'qwenwork');
  const allowBad = router.authChannelForGroup('fast', {
    id: 6, enabled: true, channel: 'dumate', model_allowlist: ['qwen/*'],
  });
  assert.strictEqual(allowBad.reason, 'model_not_allowed');
});

test('dispatchDirect 运行时换成员：只换允许成员且不把非直连成员交给 handleDirectChannel', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../../src/server.js'), 'utf8');
  const start = src.indexOf('async function dispatchDirect');
  const end = src.indexOf('function noteGroupSkip');
  assert.ok(start > 0 && end > start, 'dispatchDirect 段存在');
  const seg = src.slice(start, end);
  assert.match(seg, /keyAllowsTarget/, '换成员前必须重新过 Key 约束');
  assert.match(seg, /!r\.target\.direct|r\.target\.direct !== true|target\s*&&\s*!r\.target\.direct/,
    '非直连成员不能交给 handleDirectChannel（否则 dumate→qwenwork 误路由）');
});

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function request(port, method, pathname, headers, body) {
  return new Promise((resolve) => {
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: Object.assign({}, headers || {}, body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
    }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* text */ }
        resolve({ status: res.statusCode, text: t, json });
      });
    });
    r.on('error', (e) => resolve({ status: 0, text: e.message, json: null }));
    if (body) r.write(body);
    r.end();
  });
}

test('HTTP：路由组鉴权与清单都按 Key 约束（dumate/qoder 各自只看到可走的组）', async () => {
  const DATA = path.join(TMP, 'http-data');
  fs.mkdirSync(DATA, { recursive: true });
  const tokens = { dumate: 'dmk_p8_routegroup_dumate_01', qoder: 'dmk_p8_routegroup_qoder_0002' };
  const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
  const mk = (id, token, over) => ({
    id, name: token, prefix: token.slice(0, 12), hash: hash(token),
    created_at: Date.now(), enabled: true, ip_allowlist: [], model_allowlist: [],
    channel: '', account_allowlist: [], region: '', daily_limit: null, parent_id: null, note: '', ...over,
  });
  fs.writeFileSync(path.join(DATA, 'keys.json'), JSON.stringify({ keys: [
    mk(1, tokens.dumate, { channel: 'dumate' }),
    mk(2, tokens.qoder, { channel: 'qoder' }),
  ] }, null, 2));
  fs.writeFileSync(path.join(DATA, 'route-groups.json'), JSON.stringify(CFG));
  fs.writeFileSync(path.join(DATA, 'model-map.json'), JSON.stringify({ exposed: ['glm-5'] }));

  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_ADMIN_DATA: DATA,
      DUMATE_POOL_STATE: path.join(DATA, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off',
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
      DUMATE_WORKBUDDY_AUTOSTART: 'off',
    }),
    stdio: 'ignore',
  });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      await new Promise((r) => setTimeout(r, 200));
      up = (await request(port, 'GET', '/health')).status === 200;
    }
    assert.ok(up, '网关应启动');

    const list1 = await request(port, 'GET', '/v1/models', { Authorization: 'Bearer ' + tokens.dumate });
    assert.strictEqual(list1.status, 200, list1.text);
    const rows1 = list1.json.data;
    const fast1 = rows1.find((m) => m.id === 'fast');
    assert.ok(fast1, 'dumate key 应看到 fast 组');
    assert.deepStrictEqual(fast1.route_group.members, ['glm-5'], '只列允许成员');
    assert.ok(!rows1.find((m) => m.id === 'qonly'), 'dumate key 不应看到纯 qoder 组');

    const list2 = await request(port, 'GET', '/v1/models', { Authorization: 'Bearer ' + tokens.qoder });
    assert.strictEqual(list2.status, 200, list2.text);
    const rows2 = list2.json.data;
    const qonly2 = rows2.find((m) => m.id === 'qonly');
    assert.ok(qonly2, 'qoder key 应看到 qonly 组（旧实现因 resolve(组名)=dumate 把它滤掉）');
    assert.deepStrictEqual(qonly2.route_group.members, ['qoder/gfmodel']);
    assert.ok(!rows2.find((m) => m.id === 'fast'), 'qoder key 不应看到纯 dumate 组');

    const chat = await request(port, 'POST', '/v1/chat/completions',
      { Authorization: 'Bearer ' + tokens.qoder },
      JSON.stringify({ model: 'qonly', messages: [{ role: 'user', content: 'hi' }] }));
    assert.notStrictEqual(chat.status, 403, 'qoder key 调 qoder 成员的组不应被 channel_not_allowed 挡掉：' + chat.text.slice(0, 200));
  } finally {
    try { child.kill(); } catch (e) { /* 已退出 */ }
  }
});
