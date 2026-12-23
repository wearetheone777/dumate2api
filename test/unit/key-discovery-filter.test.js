// test/unit/key-discovery-filter.test.js - Key 约束下的模型发现同一口径（P4 批 B 项）
//
// 背景：`/v1/models`、`/v1beta/models` 与单模型检索此前只按 `key.channel` 过滤，
// 不看 `model_allowlist` 与 `region`——一把只能调 `qwen/*` 的 key 在清单里仍能
// 看到 `glm-5`、`traework/...`，选下去才吃 403。与 2026-11-01 通道绑定过滤同一条
// 纪律：客户端从列表里选名字时不该撞 403。
//
// 判据单一来源：`model_allowlist` 直接复用 `keys.modelMatches`（支持 `*`/`?`、
// 大小写不敏感，与 `keys.validate` 同语义）；`region` 复用 `channels.regionsOf`
// （空数组 = 纯国内产品，intl key 用不了）。隐藏的单条检索与清单同口径：404。
//
// 运行：node --test test/unit/key-discovery-filter.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('dumate-key-discovery');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });

const EXPOSED = [
  'model-text', 'glm-5', 'qwen/pro',
  'traework/glm-5.2', 'qoder/gfmodel', 'workbuddy/glm-5.3', 'dm-auto-model/text.L0',
];
fs.writeFileSync(path.join(DATA, 'model-map.json'), JSON.stringify({ exposed: EXPOSED }), 'utf8');

const TOKENS = {
  allowlist: 'dmk_discovery-allowlist-0001',
  channel: 'dmk_discovery-channel-0002',
  intl: 'dmk_discovery-intl-0003',
  combo: 'dmk_discovery-combo-0004',
  globCase: 'dmk_discovery-globcase-0005',
};
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
function mk(id, token, over) {
  return {
    id, name: token, prefix: token.slice(0, 12), hash: hash(token),
    created_at: Date.now(), enabled: true, ip_allowlist: [],
    model_allowlist: [], channel: '', account_allowlist: [], region: '',
    daily_limit: null, parent_id: null, note: '',
    ...over,
  };
}
fs.writeFileSync(path.join(DATA, 'keys.json'), JSON.stringify({
  keys: [
    mk(1, TOKENS.allowlist, { model_allowlist: ['model-text', 'qwen/*'] }),
    mk(2, TOKENS.channel, { channel: 'qwenwork' }),
    mk(3, TOKENS.intl, { region: 'intl' }),
    mk(4, TOKENS.combo, { channel: 'dumate', model_allowlist: ['glm-*'] }),
    mk(5, TOKENS.globCase, { model_allowlist: ['QWEN/*'] }),
  ],
}, null, 2));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function request(port, method, pathname, headers) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: headers || {} }, (res) => {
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
    r.end();
  });
}

async function startGateway() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    env: Object.assign({}, process.env, {
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      // 不注入 DUMATE2API_KEY：只用 keys.json 里的登记 key（彼此规则不同）
      DUMATE_ADMIN_DATA: DATA,
      DUMATE_POOL_STATE: path.join(DATA, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off',
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
    }),
    stdio: 'ignore',
  });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 200));
    up = (await request(port, 'GET', '/health')).status === 200;
  }
  return { child, port, up };
}

const sorted = (arr) => [...arr].sort();

async function assertDiscovery(port, token, expectedIds) {
  const oai = { Authorization: `Bearer ${token}` };
  const anth = { 'x-api-key': token, 'anthropic-version': '2023-06-01' };

  // 1) OpenAI 清单
  const list = await request(port, 'GET', '/v1/models', oai);
  assert.strictEqual(list.status, 200, list.text);
  const ids = list.json.data.map((m) => m.id);
  assert.deepStrictEqual(sorted(ids), sorted(expectedIds), 'OpenAI 清单应只含 allowlist/region/channel 允许的模型');

  // 2) Anthropic 清单（同一份 buildModelRows，同一过滤口径）
  const alist = await request(port, 'GET', '/v1/models?limit=1000', anth);
  assert.strictEqual(alist.status, 200, alist.text);
  assert.deepStrictEqual(sorted(alist.json.data.map((m) => m.id)), sorted(expectedIds), 'Anthropic 清单同样过滤');

  // 3) Google 清单
  const glist = await request(port, 'GET', '/v1beta/models', oai);
  assert.strictEqual(glist.status, 200, glist.text);
  const gnames = glist.json.models.map((m) => String(m.name).replace(/^models\//, ''));
  assert.deepStrictEqual(sorted(gnames), sorted(expectedIds), 'Google 清单同样过滤（不含 dumate-points）');

  // 4) 单模型检索：允许的能取，不允许的与「不存在」同口径 404（不泄露）
  for (const id of EXPOSED) {
    const allowed = expectedIds.includes(id);
    const one = await request(port, 'GET', `/v1/models/${encodeURIComponent(id)}`, oai);
    assert.strictEqual(one.status, allowed ? 200 : 404,
      `OpenAI 单取 ${id} 应 ${allowed ? 200 : 404}，实际 ${one.status} ${one.text.slice(0, 120)}`);
    if (!allowed) assert.strictEqual(one.json.error.code, 'model_not_found');

    const aone = await request(port, 'GET', `/v1/models/${encodeURIComponent(id)}`, anth);
    assert.strictEqual(aone.status, allowed ? 200 : 404,
      `Anthropic 单取 ${id} 应 ${allowed ? 200 : 404}，实际 ${aone.status} ${aone.text.slice(0, 120)}`);
    if (!allowed) assert.strictEqual(aone.json.error.type, 'not_found_error');

    const gone = await request(port, 'GET', `/v1beta/models/${encodeURIComponent(id)}`, oai);
    assert.strictEqual(gone.status, allowed ? 200 : 404,
      `Google 单取 ${id} 应 ${allowed ? 200 : 404}，实际 ${gone.status} ${gone.text.slice(0, 120)}`);
    if (!allowed) assert.strictEqual(gone.json.error.status, 'NOT_FOUND');
  }
}

test('model_allowlist（通配/大小写）与 region 过滤：三种清单 + 单模型检索同一口径', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');

    // allowlist: ['model-text', 'qwen/*'] —— 只看到这两项，dumate-points 等全筛掉
    await assertDiscovery(port, TOKENS.allowlist, ['model-text', 'qwen/pro']);
    // 通配大小写不敏感（复用 keys.modelMatches，与 validate 同语义）
    await assertDiscovery(port, TOKENS.globCase, ['qwen/pro']);
    // channel 绑定（原有行为回归）：只看 qwenwork 通道
    await assertDiscovery(port, TOKENS.channel, ['qwen/pro']);
    // region=intl：纯国内通道（dumate/qwenwork）全部不可用，只留双区域通道
    await assertDiscovery(port, TOKENS.intl, ['traework/glm-5.2', 'qoder/gfmodel', 'workbuddy/glm-5.3']);
    // channel + allowlist 取交集：dumate 通道里只留 glm-*（model-text/dm-auto-model/points 不在名单）
    await assertDiscovery(port, TOKENS.combo, ['glm-5']);

    // 不配置任何约束的登记 key 仍看到全量（回归：过滤不能误伤默认 key）
    const freeToken = 'dmk_discovery-free-0006';
    const keysPath = path.join(DATA, 'keys.json');
    const kd = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
    kd.keys.push(mk(6, freeToken, {}));
    fs.writeFileSync(keysPath, JSON.stringify(kd, null, 2));
    const freeList = await request(port, 'GET', '/v1/models', { Authorization: `Bearer ${freeToken}` });
    assert.strictEqual(freeList.status, 200, freeList.text);
    const freeIds = freeList.json.data.map((m) => m.id);
    for (const id of EXPOSED) assert.ok(freeIds.includes(id), `无约束 key 应看到 ${id}`);
    assert.ok(freeIds.includes('dumate-points'), '无约束 key 仍能看到 dumate-points');
  } finally {
    child.kill();
  }
});
