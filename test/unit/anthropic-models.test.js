// test/unit/anthropic-models.test.js - Anthropic Models API 形状（P4 批 A 项）
//
// 背景：Anthropic SDK 的 `client.models.list()` / `client.models.retrieve()`
// 打的是 `GET /v1/models` 与 `GET /v1/models/{id}`（与 OpenAI 同路径），但期望
// Anthropic 形状：模型对象 `{ type:'model', id, display_name, created_at }`，
// 列表 `{ data, has_more, first_id, last_id }`，并支持 `limit` / `after_id` /
// `before_id` 分页游标。此前这两个路径一律回 OpenAI 形状（缺字段、无分页），
// Anthropic SDK 拿不到合规响应。
//
// 判据：**带 `anthropic-version` 请求头** → Anthropic 形状；否则（OpenAI SDK
// 的 Bearer 调用）逐字节保持 OpenAI 形状不变。不用 `x-api-key` 判断——本仓
// `keys.tokenFromHeaders` 本来就接受 x-api-key 给 OpenAI 客户端。
//
// 运行：node --test test/unit/anthropic-models.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('dumate-anthropic-models');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
// 暴露清单刻意 > 20 条：Anthropic 默认 page size 20，锁住「默认分页 + 游标迭代」
const EXTRA = Array.from({ length: 24 }, (_, i) => `extra-${String(i).padStart(2, '0')}`);
fs.writeFileSync(path.join(DATA, 'model-map.json'), JSON.stringify({
  exposed: ['model-text', 'qwen/pro', ...EXTRA],
}), 'utf8');
const KEY = 'anthropic-models-test-key';
const ANTH = { 'x-api-key': KEY, 'anthropic-version': '2023-06-01' };
const OAI = { Authorization: `Bearer ${KEY}` };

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
      DUMATE2API_KEY: KEY,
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

test('Anthropic 模型清单与单条：带 anthropic-version 返回 Anthropic 形状，OpenAI 形状不受影响', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');

    // 先拿 OpenAI 清单作为全量顺序基准
    const oai = await request(port, 'GET', '/v1/models?limit=1000', OAI);
    assert.strictEqual(oai.status, 200, oai.text);
    assert.strictEqual(oai.json.object, 'list', 'OpenAI 形状保持不变');
    const allIds = oai.json.data.map((m) => m.id);
    assert.ok(allIds.length >= 27, `夹具应产出 >20 条模型，实际 ${allIds.length}`);

    // Anthropic 单页取满（limit 夹到 1000）→ 顺序与 OpenAI 清单一致
    const full = await request(port, 'GET', '/v1/models?limit=1000', ANTH);
    assert.strictEqual(full.status, 200, full.text);
    assert.strictEqual(full.json.object, undefined, 'Anthropic 清单没有 object:list');
    assert.strictEqual(full.json.type, undefined, '清单顶层没有 type:error（200 正常响应）');
    assert.deepStrictEqual(full.json.data.map((m) => m.id), allIds, '同一份 buildModelRows、同一顺序');
    assert.strictEqual(full.json.has_more, false);
    assert.strictEqual(full.json.first_id, allIds[0]);
    assert.strictEqual(full.json.last_id, allIds[allIds.length - 1]);

    // 每条模型对象是 Anthropic 形状（且不带 OpenAI 扩展字段）
    const row = full.json.data.find((m) => m.id === 'model-text');
    assert.ok(row, 'model-text 应在清单中');
    assert.strictEqual(row.type, 'model');
    assert.strictEqual(row.id, 'model-text');
    assert.strictEqual(typeof row.display_name, 'string');
    assert.ok(row.display_name.length > 0);
    assert.ok(!Number.isNaN(Date.parse(row.created_at)), `created_at 应是 ISO 时间串: ${row.created_at}`);
    assert.ok(/T.*Z$/.test(row.created_at), `created_at 应是 UTC ISO 串: ${row.created_at}`);
    assert.strictEqual(row.object, undefined, 'Anthropic 形状不塞 OpenAI 的 object 字段');
    assert.strictEqual(row.owned_by, undefined, 'Anthropic 形状不塞 owned_by');
    assert.strictEqual(row.created, undefined, 'Anthropic 形状不塞 created 秒级字段');

    // created_at 由每次 buildModelRows 的秒级 created 生成，跨秒会不同——比较时剔除，
    // 不变量是其余字段（type/id/display_name）与清单逐字段一致
    const stable = (m) => { const { created_at, ...rest } = m; return rest; };

    // 单条检索：与清单里同一条一致（Anthropic 形状）
    for (const hdr of [ANTH, { ...ANTH, 'x-api-key': undefined, Authorization: `Bearer ${KEY}` }]) {
      // 第二个形态模拟 ANTHROPIC_AUTH_TOKEN：Bearer + anthropic-version
      const clean = {};
      for (const [k, v] of Object.entries(hdr)) if (v !== undefined) clean[k] = v;
      const one = await request(port, 'GET', '/v1/models/model-text', clean);
      assert.strictEqual(one.status, 200, one.text);
      assert.deepStrictEqual(stable(one.json), stable(row), '单条 == 清单中的同一条（Anthropic 形状）');
      assert.ok(/T.*Z$/.test(one.json.created_at), '单条也带 ISO created_at');
    }

    // 斜杠调用名（原样 / %2F 编码）也能单取
    const slashList = full.json.data.find((m) => m.id === 'qwen/pro');
    assert.ok(slashList, 'qwen/pro 应在清单中');
    const slashRaw = await request(port, 'GET', '/v1/models/qwen/pro', ANTH);
    assert.strictEqual(slashRaw.status, 200, slashRaw.text);
    assert.deepStrictEqual(stable(slashRaw.json), stable(slashList));
    const slashEnc = await request(port, 'GET', `/v1/models/${encodeURIComponent('qwen/pro')}`, ANTH);
    assert.strictEqual(slashEnc.status, 200, slashEnc.text);
    assert.deepStrictEqual(stable(slashEnc.json), stable(slashList));

    // 未知 id：Anthropic 错误封套 not_found_error
    const miss = await request(port, 'GET', '/v1/models/no-such-xyz', ANTH);
    assert.strictEqual(miss.status, 404, miss.text);
    assert.strictEqual(miss.json.type, 'error');
    assert.strictEqual(miss.json.error.type, 'not_found_error');
    assert.match(miss.json.error.message, /no-such-xyz/);

    // OpenAI 单条仍是 OpenAI 形状（回归）
    const oaiOne = await request(port, 'GET', '/v1/models/model-text', OAI);
    assert.strictEqual(oaiOne.status, 200, oaiOne.text);
    assert.strictEqual(oaiOne.json.object, 'model');
    assert.strictEqual(oaiOne.json.id, 'model-text');
    assert.strictEqual(oaiOne.json.type, undefined);
  } finally {
    child.kill();
  }
});

test('Anthropic 分页：默认 limit=20、after_id/before_id 游标、非法参数 400', async () => {
  const { child, port, up } = await startGateway();
  try {
    assert.ok(up, '临时网关应在 12s 内就绪');
    const oai = await request(port, 'GET', '/v1/models?limit=1000', OAI);
    const allIds = oai.json.data.map((m) => m.id);

    // 默认页大小 20（夹具 27+ 条）
    const p0 = await request(port, 'GET', '/v1/models', ANTH);
    assert.strictEqual(p0.status, 200, p0.text);
    assert.strictEqual(p0.json.data.length, 20, '默认 limit=20');
    assert.strictEqual(p0.json.has_more, true);
    assert.strictEqual(p0.json.first_id, p0.json.data[0].id);
    assert.strictEqual(p0.json.last_id, p0.json.data[19].id);

    // after_id 迭代取完所有页：并集 == 全量顺序，且没有重复/遗漏
    const collected = [];
    let cursor = null;
    for (let guard = 0; guard < 20; guard++) {
      const q = cursor ? `?limit=7&after_id=${encodeURIComponent(cursor)}` : '?limit=7';
      const r = await request(port, 'GET', `/v1/models${q}`, ANTH);
      assert.strictEqual(r.status, 200, r.text);
      assert.ok(r.json.data.length <= 7);
      for (const m of r.json.data) collected.push(m.id);
      if (!r.json.has_more) break;
      cursor = r.json.last_id;
    }
    assert.deepStrictEqual(collected, allIds, '游标迭代结果必须等于全量清单（顺序一致）');

    // before_id：取前 3 条时给第 4 条的 id 作 before 游标
    const second = allIds[3];
    const before = await request(port, 'GET', `/v1/models?limit=10&before_id=${encodeURIComponent(second)}`, ANTH);
    assert.strictEqual(before.status, 200, before.text);
    assert.deepStrictEqual(before.json.data.map((m) => m.id), allIds.slice(0, 3));
    assert.strictEqual(before.json.has_more, false, '这是最前面一页，后面没有更多（before 页按完整清单切片）');
    assert.strictEqual(before.json.first_id, allIds[0]);
    assert.strictEqual(before.json.last_id, allIds[2]);

    // 未知游标 / 非法 limit / 负数 limit → 400 Anthropic 错误封套
    for (const q of ['?after_id=no-such-cursor', '?before_id=no-such-cursor', '?limit=abc', '?limit=0', '?limit=-1']) {
      const bad = await request(port, 'GET', `/v1/models${q}`, ANTH);
      assert.strictEqual(bad.status, 400, `${q} → 400，实际 ${bad.status} ${bad.text}`);
      assert.strictEqual(bad.json.type, 'error', `${q} Anthropic 错误封套`);
      assert.strictEqual(bad.json.error.type, 'invalid_request_error', `${q} error.type`);
    }

    // limit > 1000 夹取（不是 400）：夹具条数远小于 1000，200 且 has_more=false
    const big = await request(port, 'GET', '/v1/models?limit=5000', ANTH);
    assert.strictEqual(big.status, 200, big.text);
    assert.strictEqual(big.json.has_more, false);

    // 分页参数不影响 OpenAI 形状（OpenAI 清单忽略 limit 仍返回全量）
    const oaiPage = await request(port, 'GET', '/v1/models?limit=5', OAI);
    assert.strictEqual(oaiPage.status, 200, oaiPage.text);
    assert.strictEqual(oaiPage.json.data.length, allIds.length, 'OpenAI 形状不受 Anthropic limit 分页影响');
  } finally {
    child.kill();
  }
});
