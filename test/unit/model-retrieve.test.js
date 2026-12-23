// test/unit/model-retrieve.test.js - 单模型检索（P3 批 B 项）
//
// 背景：`GET /v1/models/{id}`（OpenAI 形状）与 `GET /v1beta/models/{name}`
// （Google 形状）此前都落进 404——部分客户端按 id 取单个模型（鉴权探活、
// 下拉框校验）。本项补齐时守住 P1-4 的「单一事实源」纪律：
//   - 单条 == 列表里的同一条（同一 buildModelRows / 同一 toGoogleModel 形状函数）
//   - hiddenModels / 可用性判死 / key 通道绑定照常生效
//   - Google 入口继续不列 dumate-points（该入口接不住，取了也必须 404）
//   - 未知 id 404 带协议对应的错误形状；坏百分号编码 400 而不是 500
//
// 运行：node --test test/unit/model-retrieve.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('dumate-model-retrieve');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
// 预置一份暴露清单：强制包含带斜杠的调用名，确保「原样路径 / %2F 编码」两条都被真打到
fs.writeFileSync(path.join(DATA, 'model-map.json'), JSON.stringify({
  exposed: ['model-text', 'qwen/pro'],
}), 'utf8');
const KEY = 'model-retrieve-test-key';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

/** created 是每次调用按秒取的时间戳，跨秒会不同；比较时剔除（不变量是其余字段一致） */
function stable(m) {
  if (!m || typeof m !== 'object') return m;
  const { created, ...rest } = m;
  return rest;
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
      DUMATE2API_KEY: KEY,
      DUMATE_ADMIN_DATA: DATA,
      DUMATE_POOL_STATE: path.join(DATA, 'pool-state.json'),
      DUMATE_AUTOSTART: 'off',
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

test('OpenAI 单模型：GET /v1/models/{id} 与列表同一条，支持 %2F 编码，未知 404 model_not_found', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${KEY}` };

    const list = await request(port, 'GET', '/v1/models', auth);
    assert.strictEqual(list.status, 200, list.text);
    const rows = (list.json && list.json.data) || [];
    const want = rows.find((m) => m.id === 'model-text');
    assert.ok(want, 'model-text 应在 /v1/models 清单中');

    const one = await request(port, 'GET', '/v1/models/model-text', auth);
    assert.strictEqual(one.status, 200, one.text);
    assert.deepStrictEqual(stable(one.json), stable(want), '单条检索结果必须与清单里的同一条一致（除 created 时间戳）');

    // 编码形态的斜杠 id：清单里必须有 qwen/pro（上面预置的暴露清单）
    const slashRow = rows.find((m) => String(m.id).includes('/'));
    assert.ok(slashRow, '暴露清单应含带斜杠的调用名 qwen/pro');
    {
      const encoded = await request(port, 'GET', `/v1/models/${encodeURIComponent(slashRow.id)}`, auth);
      assert.strictEqual(encoded.status, 200, `encoded=${slashRow.id} ${encoded.text}`);
      assert.deepStrictEqual(stable(encoded.json), stable(slashRow));
      const raw = await request(port, 'GET', `/v1/models/${slashRow.id}`, auth);
      assert.strictEqual(raw.status, 200, `raw=${slashRow.id} ${raw.text}`);
      assert.deepStrictEqual(stable(raw.json), stable(slashRow));
    }

    const missing = await request(port, 'GET', '/v1/models/no-such-model-xyz', auth);
    assert.strictEqual(missing.status, 404, missing.text);
    assert.strictEqual(missing.json.error.code, 'model_not_found');
    assert.strictEqual(missing.json.error.type, 'invalid_request_error');

    // 坏百分号编码不能 500
    const bad = await request(port, 'GET', '/v1/models/%E0%A4%A', auth);
    assert.strictEqual(bad.status, 400, bad.text);

    const noKey = await request(port, 'GET', '/v1/models/model-text');
    assert.strictEqual(noKey.status, 401, noKey.text);
  } finally {
    child.kill();
  }
});

test('Google 单模型：GET /v1beta/models/{name} 与列表同一条，dumate-points 404，未知 404 NOT_FOUND', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');
    const auth = { Authorization: `Bearer ${KEY}` };

    const list = await request(port, 'GET', '/v1beta/models', auth);
    assert.strictEqual(list.status, 200, list.text);
    const rows = (list.json && list.json.models) || [];
    const want = rows.find((m) => m.name === 'models/model-text');
    assert.ok(want, 'models/model-text 应在 /v1beta/models 清单中');

    const one = await request(port, 'GET', '/v1beta/models/model-text', auth);
    assert.strictEqual(one.status, 200, one.text);
    assert.deepStrictEqual(stable(one.json), stable(want), '单条检索结果必须与清单里的同一条一致（除 created 时间戳）');

    // 带斜杠名字的编码形态（清单必有 qwen/pro，同一形状函数）
    const slashRow = rows.find((m) => String(m.name).slice(7).includes('/'));
    assert.ok(slashRow, 'Google 清单应含 models/qwen/pro');
    {
      const id = String(slashRow.name).slice(7);
      const enc = await request(port, 'GET', `/v1beta/models/${encodeURIComponent(id)}`, auth);
      assert.strictEqual(enc.status, 200, enc.text);
      assert.deepStrictEqual(stable(enc.json), stable(slashRow));
      const raw = await request(port, 'GET', `/v1beta/models/${id}`, auth);
      assert.strictEqual(raw.status, 200, raw.text);
      assert.deepStrictEqual(stable(raw.json), stable(slashRow));
    }

    // dumate-points 不在 Google 清单里，直接取也必须 404（入口接不住）
    const pts = await request(port, 'GET', '/v1beta/models/dumate-points', auth);
    assert.strictEqual(pts.status, 404, pts.text);

    const missing = await request(port, 'GET', '/v1beta/models/no-such-model-xyz', auth);
    assert.strictEqual(missing.status, 404, missing.text);
    assert.strictEqual(missing.json.error.code, 404);
    assert.strictEqual(missing.json.error.status, 'NOT_FOUND');

    const bad = await request(port, 'GET', '/v1beta/models/%E0%A4%A', auth);
    assert.strictEqual(bad.status, 400, bad.text);

    const noKey = await request(port, 'GET', '/v1beta/models/model-text');
    assert.strictEqual(noKey.status, 401, noKey.text);
  } finally {
    child.kill();
  }
});
