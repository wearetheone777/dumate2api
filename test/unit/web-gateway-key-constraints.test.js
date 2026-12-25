// test/unit/web-gateway-key-constraints.test.js - 9084 Key 约束与模型发现同口径（P7-F）
//
// 背景：9084 鉴权段调用 keysvc.validate(key, ip, null)，channel / model_allowlist /
// region 三条规则全跳过；cloudModelRows() 也不按 key 过滤。绑到别的通道/别的模型的
// 登记 key 可绕过 9084 白名单消耗搭子额度，清单还会列出被禁模型。
//
// 口径：与 9080 同源——validate 带 model + reqChannel（9084 POST 模型端点恒 dumate，
// GET 清单不传 channel 由清单过滤表达约束）；白名单按原始名或 toCloudModel 别名匹配；
// 清单 / 单取（OpenAI + Anthropic + Google）共用同一份过滤，被禁单取 404 不泄露。
//
// 运行：node --test test/unit/web-gateway-key-constraints.test.js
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

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function request(port, method, pathname, headers, body) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = Object.assign({}, headers || {});
    if (data != null) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: h, agent: false }, (res) => {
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
    if (data != null) r.write(data);
    r.end();
  });
}

async function waitUp(port) {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 200));
    up = (await request(port, 'GET', '/health')).status === 200;
  }
  return up;
}

const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
function mkKey(id, token, over) {
  return {
    id, name: token, prefix: token.slice(0, 12), hash: hash(token), created_at: Date.now(),
    enabled: true, ip_allowlist: [], model_allowlist: [], channel: '', account_allowlist: [],
    region: '', daily_limit: null, parent_id: null, note: '', ...over,
  };
}

const TOKENS = {
  chan: 'p7f-chan-key-0001',
  allow: 'p7f-allow-key-0002',
  intl: 'p7f-intl-key-0003',
  env: 'p7f-env-key-0004',
};

test('9084 HTTP：channel / model_allowlist / region 约束在鉴权与清单/单取同口径', async () => {
  const data = path.join(tmpDir('dumate-p7f-keys'), 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'keys.json'), JSON.stringify({
    keys: [
      mkKey(61, TOKENS.chan, { channel: 'qoder' }),
      mkKey(62, TOKENS.allow, { model_allowlist: ['kimi-k31', 'glm-53'] }),
      mkKey(63, TOKENS.intl, { region: 'intl' }),
    ],
  }, null, 2));
  // P14：run-all 的 unit 步骤会同时起 270 个测试进程，8 核机器上「起网关 + 加载模块」
  // 偶尔超过 12s；另一种成因是 freePort() 的经典竞态——close 到 bind 之间端口被别的
  // 测试进程抢走，网关直接 EADDRINUSE 退出、永远不会就绪。两种都表现为同一句
  // 「12s 内未就绪」，所以这里**换端口重试一次**，而不是把超时调大（被占端口的那次
  // 无论等多久都不会就绪）。
  let child = null;
  let port = 0;
  let up = false;
  for (let attempt = 0; attempt < 2 && !up; attempt += 1) {
    port = await freePort();
    child = spawn(process.execPath, [path.resolve(__dirname, '../../src/web-gateway.js')], {
      env: Object.assign({}, process.env, {
        DUMATE_WEB_GATEWAY_PORT: String(port),
        DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
        DUMATE2API_KEY: TOKENS.env,
        DUMATE_ADMIN_DATA: data,
        DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      }),
      stdio: 'ignore',
    });
    up = await waitUp(port);
    if (!up) { try { child.kill(); } catch (e) { /* 已退出 */ } }
  }
  try {
    assert.ok(up, '9084 临时网关应在 12s 内就绪（已换端口重试一次）');
    const authOf = (t) => ({ Authorization: `Bearer ${t}` });
    const chatBody = (model) => ({ model, messages: [{ role: 'user', content: 'hi' }] });
    const msgBody = (model) => ({ model, messages: [{ role: 'user', content: 'hi' }] });
    const ggBody = { contents: [{ parts: [{ text: 'hi' }] }] };

    // ---- 1. channel 绑定（qoder key 打 9084 的 dumate 通道）----
    const qChat = await request(port, 'POST', '/v1/chat/completions', authOf(TOKENS.chan), chatBody('model-text'));
    assert.strictEqual(qChat.status, 403, qChat.text);
    assert.strictEqual(qChat.json.error.code, 'channel_not_allowed');
    assert.strictEqual(qChat.json.error.type, 'authentication_error');

    const qMsg = await request(port, 'POST', '/v1/messages', authOf(TOKENS.chan), msgBody('model-text'));
    assert.strictEqual(qMsg.status, 403, qMsg.text);
    assert.strictEqual(qMsg.json.type, 'error');
    assert.strictEqual(qMsg.json.error.code, 'channel_not_allowed');

    const qGg = await request(port, 'POST', '/v1beta/models/model-text:generateContent', authOf(TOKENS.chan), ggBody);
    assert.strictEqual(qGg.status, 403, qGg.text);
    assert.strictEqual(qGg.json.type, undefined, 'Google 路径鉴权失败保持 P5 锁定的 OpenAI 形状');
    assert.strictEqual(qGg.json.error.code, 'channel_not_allowed');

    const qModels = await request(port, 'GET', '/v1/models', authOf(TOKENS.chan));
    assert.strictEqual(qModels.status, 200, qModels.text);
    assert.deepStrictEqual(qModels.json.data, [], '绑到别的通道的 key 在 9084 看不到任何模型');
    const qGgModels = await request(port, 'GET', '/v1beta/models', authOf(TOKENS.chan));
    assert.strictEqual(qGgModels.status, 200, qGgModels.text);
    assert.deepStrictEqual(qGgModels.json.models, []);

    // ---- 2. model_allowlist（含别名映射）----
    const aDenied = await request(port, 'POST', '/v1/chat/completions', authOf(TOKENS.allow), chatBody('model-text'));
    assert.strictEqual(aDenied.status, 403, aDenied.text);
    assert.strictEqual(aDenied.json.error.code, 'model_not_allowed');

    const aDeniedMsg = await request(port, 'POST', '/v1/messages', authOf(TOKENS.allow), msgBody('model-text'));
    assert.strictEqual(aDeniedMsg.status, 403, aDeniedMsg.text);
    assert.strictEqual(aDeniedMsg.json.type, 'error');
    assert.strictEqual(aDeniedMsg.json.error.code, 'model_not_allowed');

    const aDeniedGg = await request(port, 'POST', '/v1beta/models/model-text:generateContent', authOf(TOKENS.allow), ggBody);
    assert.strictEqual(aDeniedGg.status, 403, aDeniedGg.text);
    assert.strictEqual(aDeniedGg.json.error.code, 'model_not_allowed');

    const aAllowed = await request(port, 'POST', '/v1/chat/completions', authOf(TOKENS.allow), chatBody('kimi-k31'));
    assert.ok(aAllowed.status > 0 && aAllowed.status !== 403 && aAllowed.status !== 400,
      `白名单内模型应放行到 handler（不 403/400）: ${aAllowed.status} ${aAllowed.text.slice(0, 200)}`);

    const aAlias = await request(port, 'POST', '/v1/chat/completions', authOf(TOKENS.allow), chatBody('glm-5'));
    assert.ok(aAlias.status > 0 && aAlias.status !== 403 && aAlias.status !== 400,
      `别名映射到 glm-53 应命中白名单: ${aAlias.status} ${aAlias.text.slice(0, 200)}`);

    const aAllowedGg = await request(port, 'POST', '/v1beta/models/kimi-k31:generateContent', authOf(TOKENS.allow), ggBody);
    assert.ok(aAllowedGg.status > 0 && aAllowedGg.status !== 403 && aAllowedGg.status !== 400,
      `Google 路径白名单内模型应放行: ${aAllowedGg.status} ${aAllowedGg.text.slice(0, 200)}`);

    const aCount = await request(port, 'POST', '/v1/messages/count_tokens', authOf(TOKENS.allow),
      { model: 'kimi-k31', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(aCount.status, 200, `count_tokens 白名单内模型应放行: ${aCount.status} ${aCount.text}`);
    const aCountDenied = await request(port, 'POST', '/v1/messages/count_tokens', authOf(TOKENS.allow),
      { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(aCountDenied.status, 403, aCountDenied.text);
    assert.strictEqual(aCountDenied.json.error.code, 'model_not_allowed');

    const aModels = await request(port, 'GET', '/v1/models', authOf(TOKENS.allow));
    assert.strictEqual(aModels.status, 200, aModels.text);
    assert.deepStrictEqual(aModels.json.data.map((m) => m.id).sort(), ['glm-53', 'kimi-k31']);

    const aRetrieveOk = await request(port, 'GET', '/v1/models/kimi-k31', authOf(TOKENS.allow));
    assert.strictEqual(aRetrieveOk.status, 200, aRetrieveOk.text);
    assert.strictEqual(aRetrieveOk.json.id, 'kimi-k31');

    const aRetrieveNo = await request(port, 'GET', '/v1/models/model-text', authOf(TOKENS.allow));
    assert.strictEqual(aRetrieveNo.status, 404, `被禁模型的单取必须 404（不泄露）: ${aRetrieveNo.status} ${aRetrieveNo.text}`);

    const aGgModels = await request(port, 'GET', '/v1beta/models', authOf(TOKENS.allow));
    assert.strictEqual(aGgModels.status, 200, aGgModels.text);
    assert.deepStrictEqual(aGgModels.json.models.map((m) => m.name).sort(), ['models/glm-53', 'models/kimi-k31']);

    const aGgRetrieveOk = await request(port, 'GET', '/v1beta/models/kimi-k31', authOf(TOKENS.allow));
    assert.strictEqual(aGgRetrieveOk.status, 200, aGgRetrieveOk.text);
    const aGgRetrieveNo = await request(port, 'GET', '/v1beta/models/model-text', authOf(TOKENS.allow));
    assert.strictEqual(aGgRetrieveNo.status, 404, aGgRetrieveNo.text);
    assert.strictEqual(aGgRetrieveNo.json.error.status, 'NOT_FOUND');

    // ---- 3. region=intl 打纯国内搭子通道 ----
    const iChat = await request(port, 'POST', '/v1/chat/completions', authOf(TOKENS.intl), chatBody('model-text'));
    assert.strictEqual(iChat.status, 403, iChat.text);
    assert.strictEqual(iChat.json.error.code, 'region_not_available');

    const iModels = await request(port, 'GET', '/v1/models', authOf(TOKENS.intl));
    assert.strictEqual(iModels.status, 200, iModels.text);
    assert.deepStrictEqual(iModels.json.data, []);

    // ---- 4. 无约束 env key 仍见全量 7 条（原行为不变）----
    const eModels = await request(port, 'GET', '/v1/models', authOf(TOKENS.env));
    assert.strictEqual(eModels.status, 200, eModels.text);
    assert.strictEqual(eModels.json.data.length, 7, `无约束 key 应见全量 7 个云端模型: ${eModels.json.data.map((m) => m.id).join(',')}`);
    const eGgModels = await request(port, 'GET', '/v1beta/models', authOf(TOKENS.env));
    assert.strictEqual(eGgModels.status, 200, eGgModels.text);
    assert.strictEqual(eGgModels.json.models.length, 7);
    const eChat = await request(port, 'POST', '/v1/chat/completions', authOf(TOKENS.env), chatBody('anything'));
    assert.ok(eChat.status > 0 && eChat.status !== 403 && eChat.status !== 400,
      `无约束 key 应放行到 handler: ${eChat.status} ${eChat.text.slice(0, 200)}`);
  } finally {
    try { if (child) child.kill(); } catch (e) { /* 已退出 */ }
  }
});
