// test/p59-outbound-options-e2e.test.js - 9080 真链路：搭子出站两个可选抬头的接线（P59）
//
// 单元测试（test/unit/p59-outbound-options.test.js）锁纯函数；这里锁**接线**：
//   - 默认（开关未设）**送出去的请求体逐字不变**（顶层键集合与改造前一致）；
//   - G9 开启后顶层只多 `extra_parameters` 一个键，值来自配置；
//   - G11 开启后自动路由模型（model-text / dm-auto-model/*）+ 无档位才补
//     `thinking:{type:'disabled'}` + `enable_thinking:false`；指定模型（glm-5）
//     和显式给了档位的不动。
//
// 全部离线：假上游只记录收到的 JSON 并回一条最小成功响应，不发任何真实请求。
'use strict';
const { test } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');

const TOKEN = 'p59-e2e-token';
const AUTH = { Authorization: 'Bearer ' + TOKEN };

/** 假上游：记录最后一个 /chat/completions 请求体，回最小合法 chat 响应 */
function startUpstream() {
  const state = { lastBody: null, count: 0 };
  const server = http.createServer((rq, rs) => {
    let raw = '';
    rq.setEncoding('utf8');
    rq.on('data', (c) => { raw += c; });
    rq.on('end', () => {
      if (/\/chat\/completions(\?|$)/.test(rq.url || '')) {
        try { state.lastBody = JSON.parse(raw); } catch (e) { state.lastBody = { __bad: raw }; }
        state.count += 1;
      }
      const body = JSON.stringify({
        id: 'chatcmpl-p59',
        object: 'chat.completion',
        created: 1,
        model: (state.lastBody && state.lastBody.model) || 'model-text',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      });
      rs.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      rs.end(body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

function makeData(tag) {
  const data = path.join(tmpDir('p59-' + tag), 'data');
  fs.mkdirSync(data, { recursive: true });
  // `dm-auto-model/*` 的名字归一路径是运行时 model-map.json（干净 data 目录
  // 里没有它时会被兜底成 model-text——2026-11-16 的既有口径）。本测试要验证
  // 「自动档全名原样透传 + G11 命中」，给它一份最小映射，不依赖本机配置。
  fs.writeFileSync(path.join(data, 'model-map.json'), JSON.stringify({
    aliases: { 'dm-auto-model/text.L0': 'dm-auto-model/text.L0' },
    upstream_models: ['model-text', 'model-artifact-validate', 'glm-5', 'dm-auto-model/text.L0'],
    exposed: ['model-text', 'glm-5'],
    fallback: 'model-text',
  }));
  return data;
}

function start9080(data, upstreamPort, extraEnv) {
  return startGateway({
    script: path.resolve(__dirname, '../src/server.js'),
    role: 'gateway',
    attempts: 3,
    timeoutMs: 15000,
    makeEnv: (port) => Object.assign({}, process.env, {
      DUMATE2API_KEY: TOKEN,
      DUMATE_ADMIN_DATA: data,
      DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_AUTOSTART: 'off',
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
      DUMATE_WORKBUDDY_AUTOSTART: 'off',
      DUMATE_DUMATE_SOURCE: 'auto',
      DUMATE_UPSTREAM_PORT: String(upstreamPort),
    }, extraEnv || {}),
  });
}

function post(port, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const h = Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, AUTH);
    const r = http.request({ host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', headers: h, agent: false }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    r.setTimeout(15000, () => { r.destroy(); resolve({ status: -1, text: 'timeout' }); });
    r.on('error', (e) => resolve({ status: -2, text: e.message }));
    r.write(data);
    r.end();
  });
}

function plainChat(model, extra) {
  return Object.assign({ model, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, extra || {});
}

test('P59 G9/G11：9080 出站请求体的默认逐字不变 + 开关只增约定字段', async (t) => {
  const up = await startUpstream();
  t.after(() => { try { up.server.close(); } catch (e) { /* 已关 */ } });

  // ---------- 基线：什么都没开 ----------
  const gwBase = await start9080(makeData('base'), up.port, {});
  assert.ok(gwBase.up, '基线网关应就绪：' + (gwBase.reason || ''));
  t.after(() => { try { gwBase.child.kill(); } catch (e) { /* 已退出 */ } });
  {
    const r = await post(gwBase.port, plainChat('glm-5'));
    assert.strictEqual(r.status, 200, '基线请求应 200：' + r.text.slice(0, 200));
    const sent = up.state.lastBody;
    assert.ok(sent && typeof sent === 'object', '上游应收到请求体');
    assert.deepStrictEqual(Object.keys(sent).sort(), ['max_tokens', 'messages', 'model'],
      '默认不得新增任何顶层键（实际：' + Object.keys(sent).sort().join(',') + '）');
    assert.strictEqual(sent.model, 'glm-5');
    assert.deepStrictEqual(sent.messages, [{ role: 'user', content: 'hi' }]);
    assert.strictEqual('extra_parameters' in sent, false);
    assert.strictEqual('thinking' in sent, false);
    assert.strictEqual('enable_thinking' in sent, false);
  }

  // ---------- 两个开关都开 ----------
  const gwOn = await start9080(makeData('on'), up.port, {
    DUMATE_DUMATE_EXTRA_PARAMS: '1',
    DUMATE_DUMATE_REQUEST_SOURCE: 'web',
    DUMATE_DUMATE_USER_DOMAIN_ID: 'dom-p59',
    DUMATE_DUMATE_AUTO_NO_THINKING: '1',
  });
  assert.ok(gwOn.up, '开关网关应就绪：' + (gwOn.reason || ''));
  t.after(() => { try { gwOn.child.kill(); } catch (e) { /* 已退出 */ } });

  await t.test('G9：顶层只多 extra_parameters，值来自配置', async () => {
    const r = await post(gwOn.port, plainChat('glm-5'));
    assert.strictEqual(r.status, 200, '应 200：' + r.text.slice(0, 200));
    const sent = up.state.lastBody;
    assert.deepStrictEqual(Object.keys(sent).sort(), ['extra_parameters', 'max_tokens', 'messages', 'model'],
      '只能多 extra_parameters 一个键（实际：' + Object.keys(sent).sort().join(',') + '）');
    assert.deepStrictEqual(sent.extra_parameters, { request_source: 'web', user_domain_id: 'dom-p59' });
    // glm-5 不是自动路由：G11 不得动它
    assert.strictEqual('thinking' in sent, false, '非自动路由模型不得补 thinking');
    assert.strictEqual('enable_thinking' in sent, false);
  });

  await t.test('G11：自动路由 + 无档位 → 补关思考；显式档位不动', async () => {
    let r = await post(gwOn.port, plainChat('model-text'));
    assert.strictEqual(r.status, 200, '应 200：' + r.text.slice(0, 200));
    let sent = up.state.lastBody;
    assert.strictEqual(sent.model, 'model-text');
    assert.deepStrictEqual(sent.thinking, { type: 'disabled' });
    assert.strictEqual(sent.enable_thinking, false);
    assert.strictEqual('reasoning_effort' in sent, false, '关思考不写 reasoning_effort（与 none 档同口径）');

    r = await post(gwOn.port, plainChat('model-text', { reasoning_effort: 'high' }));
    assert.strictEqual(r.status, 200, '应 200：' + r.text.slice(0, 200));
    sent = up.state.lastBody;
    assert.strictEqual(sent.reasoning_effort, 'high', '显式档位必须保留');
    assert.deepStrictEqual(sent.thinking, { type: 'enabled' }, '显式 high → 开思考（既有 dumate-reasoning 口径）');
    assert.strictEqual(sent.enable_thinking, true);
  });

  await t.test('G11：dm-auto-model/* 同样命中', async () => {
    const r = await post(gwOn.port, plainChat('dm-auto-model/text.L0'));
    assert.strictEqual(r.status, 200, '应 200：' + r.text.slice(0, 200));
    const sent = up.state.lastBody;
    assert.strictEqual(sent.model, 'dm-auto-model/text.L0', '名字必须原样透传（auto 前缀全名）');
    assert.deepStrictEqual(sent.thinking, { type: 'disabled' });
    assert.strictEqual(sent.enable_thinking, false);
  });
});
