// test/p62-qwenwork-maas-gateway.test.js - 9080 全链路：千问办公 × MaaS × 池选号（P62 ②）
//
// P61 只做了离线回路测试（进程内直调 `maas.send`），Gemini / Anthropic 形状
// 与 9080 网关都没跑。本文件把整条链路接起来：
//
//   客户端四协议 → 9080（handleDirectChannel，provider=maas）
//     → MaaS 换票桩（POST /api/desktop-sessions）
//     → MaaS 聊天桩（POST /v1/chat/completions，回 SSE）
//     → 三个翻译器（Anthropic / Responses / Google）与 OpenAI 直通
//
// 开关全开：`DUMATE_QWENWORK_MAAS=1` + 本批新增的 `DUMATE_QWENWORK_MAAS_POOL=1`
// （池选号路径也在这条链路上被真实走到）。上游是本地 HTTP 桩，零积分、零外网。
//
// 覆盖：四协议 × 非流式/流式、tools → tool_calls / tool_use / function_call /
// functionCall、reasoning_content → thinking / reasoning / thought、usage。
'use strict';
const { test } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');

const TOKEN = '{{SECRET_p62gwkey}}';
const AUTH = { Authorization: 'Bearer ' + TOKEN };
const MODEL = 'qwen/qwen3.8-flash';

function safeParse(s) {
  try { return JSON.parse(s); } catch (e) { return null; }
}

/** 本地桩：同时扮演 MaaS 换票端点与聊天端点。 */
function startStub() {
  const state = { mints: 0, chats: [], lastHeaders: null, lastBody: null };
  const server = http.createServer((rq, rs) => {
    let raw = '';
    rq.setEncoding('utf8');
    rq.on('data', (c) => { raw += c; });
    rq.on('end', () => {
      const url = rq.url || '';
      if (url.startsWith('/api/desktop-sessions')) {
        state.mints += 1;
        const body = JSON.stringify({
          access_token: 'ticket-p62',
          base_url: `http://127.0.0.1:${server.address().port}`,
          session_id: 'sid-p62',
          ttl_ms: 7200000,
          expires_at_ms: Date.now() + 7200000,
        });
        rs.writeHead(201, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        rs.end(body);
        return;
      }
      if (/\/v1\/chat\/completions(\?|$)/.test(url)) {
        const body = safeParse(raw) || {};
        state.chats.push({ auth: rq.headers.authorization, headers: { ...rq.headers }, body });
        state.lastHeaders = { ...rq.headers };
        state.lastBody = body;
        const wantTools = Array.isArray(body.tools) && body.tools.length > 0;
        const frames = [
          { id: 'cmpl-p62', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '先想一下' } }] },
        ];
        if (wantTools) {
          frames.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_p62', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }] } }] });
          frames.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        } else {
          frames.push({ choices: [{ index: 0, delta: { content: '你好' } }] });
          frames.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        }
        frames.push({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } });
        const text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';
        rs.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Length': Buffer.byteLength(text) });
        rs.end(text);
        return;
      }
      rs.writeHead(404, { 'Content-Type': 'application/json' });
      rs.end('{}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

function makeData() {
  const data = path.join(tmpDir('p62-maas-gw'), 'data');
  fs.mkdirSync(data, { recursive: true });
  // 明文账号文件仍可读（creds-crypto 的兼容路径）；MaaS 换票只需要 accessToken。
  fs.writeFileSync(path.join(data, 'qwenwork-accounts.json'), JSON.stringify({
    accounts: [{
      id: 1, uid: 'p62-u1', nickname: 'p62', enabled: true, preferred: true,
      accessToken: 'at-p62', refreshToken: 'rt-p62',
    }],
  }));
  return data;
}

function start9080(data, stubPort) {
  return startGateway({
    script: path.resolve(__dirname, '../src/server.js'),
    role: 'gateway',
    attempts: 3,
    timeoutMs: 20000,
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
      DUMATE_QWENWORK_ACCOUNT: '',
      // —— 本批被测开关 ——
      DUMATE_QWENWORK_MAAS: '1',
      DUMATE_QWENWORK_MAAS_POOL: '1',
      DUMATE_QWENWORK_MAAS_MINT_ORIGIN: `http://127.0.0.1:${stubPort}`,
      DUMATE_QWENWORK_MAAS_BASE: `http://127.0.0.1:${stubPort}/v1`,
      // 账单归因/动态目录都会打真实站点，这里关掉（本文件只测协议链路）
      DUMATE_QWENWORK_TURN_BILLING: '0',
      DUMATE_QWENWORK_DYNAMIC_CATALOG: '0',
      DUMATE_QWENWORK_DAILY_PROTECT: '',
    }),
  });
}

function post(port, pathname, body, extraHeaders) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const headers = Object.assign({}, AUTH, extraHeaders || {}, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data),
    });
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers, agent: false }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: t }));
    });
    r.setTimeout(20000, () => { r.destroy(); resolve({ status: -1, headers: {}, text: 'timeout' }); });
    r.on('error', (e) => resolve({ status: -2, headers: {}, text: e.message }));
    r.write(data);
    r.end();
  });
}

const TOOLS_OPENAI = [{
  type: 'function',
  function: { name: 'get_weather', description: '天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
}];

function userMsg() { return [{ role: 'user', content: '查一下北京天气' }]; }

test('P62 ②：9080 → 千问办公 MaaS（池选号）四协议全链路', async (t) => {
  const stub = await startStub();
  t.after(() => { try { stub.server.close(); } catch (e) { /* 已关 */ } });
  const gw = await start9080(makeData(), stub.port);
  assert.ok(gw.up, '网关应就绪：' + (gw.reason || ''));
  t.after(() => { try { gw.child.kill(); } catch (e) { /* 已退出 */ } });

  await t.test('OpenAI 非流式：tools → tool_calls + reasoning + usage', async () => {
    const r = await post(gw.port, '/v1/chat/completions', {
      model: MODEL, max_tokens: 64, messages: userMsg(), tools: TOOLS_OPENAI, stream: false,
    });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    const j = JSON.parse(r.text);
    assert.strictEqual(j.choices[0].finish_reason, 'tool_calls');
    assert.strictEqual(j.choices[0].message.tool_calls[0].function.name, 'get_weather');
    assert.strictEqual(j.choices[0].message.reasoning_content, '先想一下');
    assert.strictEqual(j.usage.total_tokens, 18);
    // 上游看到的桌面头 + 去前缀模型名
    assert.strictEqual(stub.state.lastBody.model, 'qwen3.8-flash');
    assert.strictEqual(stub.state.lastHeaders.authorization, 'Bearer ticket-p62');
    assert.strictEqual(stub.state.lastHeaders['x-session-id'], 'sid-p62');
    assert.ok(/^[0-9a-f-]{36}$/i.test(stub.state.lastHeaders['x-mm-client-request-id'] || ''));
    assert.ok(stub.state.mints >= 1, '必须走过换票');
  });

  await t.test('OpenAI 流式：tool_calls + reasoning + 流尾 usage', async () => {
    const r = await post(gw.port, '/v1/chat/completions', {
      model: MODEL, max_tokens: 64, messages: userMsg(), tools: TOOLS_OPENAI, stream: true,
    });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    assert.ok(/tool_calls/.test(r.text), '流里应有 tool_calls 增量');
    assert.ok(/reasoning_content/.test(r.text), '流里应有 reasoning_content');
    assert.ok(/prompt_tokens/.test(r.text), '流尾应带 usage（include_usage）');
    assert.ok(/data: \[DONE\]/.test(r.text), '必须以 [DONE] 收尾');
    assert.strictEqual(stub.state.lastBody.stream, true);
    assert.deepStrictEqual(stub.state.lastBody.stream_options, { include_usage: true });
  });

  await t.test('Anthropic 非流式：tool_use + thinking + usage 换算', async () => {
    const r = await post(gw.port, '/v1/messages', {
      model: MODEL, max_tokens: 64, messages: userMsg(),
      tools: [{ name: 'get_weather', description: '天气', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
    }, { 'anthropic-version': '2023-06-01' });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    const j = JSON.parse(r.text);
    assert.strictEqual(j.type, 'message');
    assert.ok(j.content.some((b) => b.type === 'thinking' && /先想一下/.test(b.thinking)), 'thinking 块');
    assert.ok(j.content.some((b) => b.type === 'tool_use' && b.name === 'get_weather' && b.input.city === '北京'), 'tool_use 块');
    assert.strictEqual(j.stop_reason, 'tool_use');
    assert.strictEqual(j.usage.input_tokens, 11);
    assert.strictEqual(j.usage.output_tokens, 7);
  });

  await t.test('Anthropic 流式：content_block_start(tool_use) + message_stop + output_tokens', async () => {
    const r = await post(gw.port, '/v1/messages', {
      model: MODEL, max_tokens: 64, messages: userMsg(),
      tools: [{ name: 'get_weather', description: '天气', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
      stream: true,
    }, { 'anthropic-version': '2023-06-01' });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    assert.ok(/event: message_start/.test(r.text), 'message_start');
    assert.ok(/event: content_block_start/.test(r.text) && /"tool_use"/.test(r.text), 'tool_use 内容块');
    assert.ok(/event: message_stop/.test(r.text), 'message_stop 收尾');
    assert.ok(/"output_tokens":7/.test(r.text), 'message_delta 应带 output_tokens');
  });

  await t.test('Responses 非流式：function_call + reasoning + usage', async () => {
    const r = await post(gw.port, '/v1/responses', {
      model: MODEL, max_output_tokens: 64,
      input: [{ role: 'user', content: [{ type: 'input_text', text: '查一下北京天气' }] }],
      tools: [{ type: 'function', name: 'get_weather', description: '天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
      stream: false,
    });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    const j = JSON.parse(r.text);
    assert.strictEqual(j.object, 'response');
    assert.strictEqual(j.status, 'completed');
    assert.ok(j.output.some((it) => it.type === 'reasoning' && /先想一下/.test(JSON.stringify(it))), 'reasoning item');
    assert.ok(j.output.some((it) => it.type === 'function_call' && it.name === 'get_weather' && it.arguments.includes('北京')), 'function_call item');
    assert.strictEqual(j.usage.total_tokens, 18);
  });

  await t.test('Responses 流式：function_call_arguments.delta + response.completed', async () => {
    const r = await post(gw.port, '/v1/responses', {
      model: MODEL, max_output_tokens: 64,
      input: [{ role: 'user', content: [{ type: 'input_text', text: '查一下北京天气' }] }],
      tools: [{ type: 'function', name: 'get_weather', description: '天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
      stream: true,
    });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    assert.ok(/response\.created/.test(r.text), 'response.created');
    assert.ok(/response\.function_call_arguments\.delta/.test(r.text), '函数参数增量');
    assert.ok(/response\.completed/.test(r.text), 'response.completed 收尾');
  });

  await t.test('Google 非流式：functionCall + thought + usageMetadata', async () => {
    const p = '/v1beta/models/' + encodeURIComponent(MODEL) + ':generateContent';
    const r = await post(gw.port, p, {
      contents: [{ role: 'user', parts: [{ text: '查一下北京天气' }] }],
      tools: [{ functionDeclarations: [{ name: 'get_weather', description: '天气', parameters: { type: 'OBJECT', properties: { city: { type: 'STRING' } } } }] }],
    });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    const j = JSON.parse(r.text);
    const parts = j.candidates[0].content.parts;
    assert.ok(parts.some((x) => x.thought === true && /先想一下/.test(x.text)), 'thought 透传');
    assert.ok(parts.some((x) => x.functionCall && x.functionCall.name === 'get_weather'), 'functionCall 透传');
    assert.strictEqual(j.usageMetadata.totalTokenCount, 18);
  });

  await t.test('Google 流式：functionCall 出现在 SSE 分片里', async () => {
    const p = '/v1beta/models/' + encodeURIComponent(MODEL) + ':streamGenerateContent?alt=sse';
    const r = await post(gw.port, p, {
      contents: [{ role: 'user', parts: [{ text: '查一下北京天气' }] }],
      tools: [{ functionDeclarations: [{ name: 'get_weather', description: '天气', parameters: { type: 'OBJECT', properties: { city: { type: 'STRING' } } } }] }],
    });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    assert.ok(/functionCall/.test(r.text), '流里应有 functionCall');
    assert.ok(/get_weather/.test(r.text), '流里应有工具名');
  });

  // 每个请求都必须带上换票拿到的票与会话 id（逐轮账单的前提）
  assert.ok(stub.state.chats.length >= 8, '八条请求都应到达 MaaS 桩（实际 ' + stub.state.chats.length + '）');
  for (const c of stub.state.chats) {
    assert.strictEqual(c.auth, 'Bearer ticket-p62');
    assert.strictEqual(c.headers['x-session-id'], 'sid-p62');
  }
});
