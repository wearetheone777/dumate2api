// test/unit/p39-live-real-budget.test.js - P39 离线自证：真调模型的 live 冒烟「默认不发、发了就限量」
//
// 锁五件事（全部离线，假网关，不碰真服务、不消耗一分积分）：
//   1. 真实请求预算：REAL_REQUEST_BUDGET 每个 live 脚本的额度之和 ≤ 5，且登记项
//      与实际脚本一致（不会出现「脚本多发了但预算表没记」）；
//   2. `run-all` 的脚本选择是纯函数：不带 --live 时**所有 live 脚本都不在集合里**
//      ——这是「默认一条真实请求都不发」的第一道闸；
//   3. 脚本自己的第二道闸：有网关 + 有 Key 但没 `DUMATE_LIVE=1` → **0 个请求**、exit 0；
//   4. 开了 `DUMATE_LIVE=1` → verify-ccswitch 恰好 3 个 POST（chat + messages +
//      responses，且 responses 必须显式 stream:false）、每次上限 ≤ 32；9084 工具往返
//      恰好 2 个 POST（非流式 + 流式），两条都真的带 tools/tool_choice；
//   5. 断言会咬人：上游回空正文 → verify-ccswitch 必须红；Responses 回空 output →
//      必须红；上游只回文本（没给 tool_calls）→ 工具脚本必须红并明说「工具往返未通」；
//      非流式有 tool_use 但**流式只回文本** → 也必须红（锁住流式那条独有的那条链）。
//      （不许为了让用例变绿放宽判据。）
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const {
  isPortOpen, liveOptIn, selectVerifyScripts, LIVE_TARGETS,
  REAL_REQUEST_BUDGET, REAL_REQUEST_BUDGET_TOTAL, batchBudget,
} = require('../helpers/live-gate');

const ROOT = path.resolve(__dirname, '..', '..');
const CCSWITCH = path.join(ROOT, 'test', 'verify-ccswitch.js');
const TOOLS = path.join(ROOT, 'test', 'verify-web-gateway-tools-live.js');
const KEY = 'test-live-key-not-a-real-credential';

function listen(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
}
function close(srv) {
  return new Promise((resolve) => srv.close(resolve));
}

const SSE_TEXT = [
  ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'qwen38-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 2 } }],
  ['message_stop', { type: 'message_stop' }],
].map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('');

// 流式工具调用：9084 的 stream 路径把整包上游结果翻成这一串事件
const SSE_TOOL_TEXT = [
  ['message_start', { type: 'message_start', message: { id: 'msg_2', type: 'message', role: 'assistant', model: 'qwen38-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 21, output_tokens: 0 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_p41', name: 'get_weather', input: {} } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"city":"北京"}' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 21, output_tokens: 12 } }],
  ['message_stop', { type: 'message_stop' }],
].map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('');

/**
 * 假网关（9080 / 9084 共用）：
 *   role        —— /health 的 role（gateway / web-gateway）
 *   chat        —— 'ok' 正常回答；'empty' 200 但 content 为空（断言必须红）
 *   responses   —— 'ok' 正常 Responses 对象；'empty' output 为空（断言必须红）
 *   tools       —— 'ok' 返回 tool_calls；'text' 只回文本（上游没给工具调用）
 *   streamTools —— 单独把**流式**那条降级成文本（'ok' 则与非流式同判据）
 */
async function startFake(opts = {}) {
  const role = opts.role || 'gateway';
  const posts = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch (e) { body = null; }
      const url = String(req.url || '').split('?')[0];
      if (req.method === 'POST') posts.push({ url, body });
      const send = (code, obj) => {
        const t = JSON.stringify(obj);
        res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(t) });
        res.end(t);
      };
      if (url === '/health') {
        return send(200, { status: 'ok', service: 'dumate2api', role, gatewayPaused: false });
      }
      if (url === '/v1/models') {
        return send(200, {
          object: 'list',
          data: [{ id: 'qwen38-flash' }, { id: 'model-text' }, { id: 'glm-5' }, { id: 'dumate-points' }],
        });
      }
      if (url === '/v1/chat/completions') {
        const content = opts.chat === 'empty' ? '' : '收到';
        return send(200, {
          id: 'chatcmpl_1',
          object: 'chat.completion',
          model: (body && body.model) || 'qwen38-flash',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 9, completion_tokens: content ? 2 : 0, total_tokens: 11 },
        });
      }
      if (url === '/v1/responses') {
        const empty = opts.responses === 'empty';
        const text = empty ? '' : '收到';
        return send(200, {
          id: 'resp_p39',
          object: 'response',
          status: 'completed',
          model: (body && body.model) || 'qwen38-flash',
          output: empty ? [] : [{
            type: 'message',
            id: 'msg_r1',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text, annotations: [], logprobs: [] }],
          }],
          output_text: text,
          usage: { input_tokens: 9, output_tokens: empty ? 0 : 2, total_tokens: 11 },
        });
      }
      if (url === '/v1/messages') {
        if (body && body.stream) {
          const streamToolOk = opts.tools !== 'text' && opts.streamTools !== 'text';
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          res.end(streamToolOk ? SSE_TOOL_TEXT : SSE_TEXT);
          return;
        }
        const toolOk = opts.tools !== 'text';
        const content = toolOk
          ? [{ type: 'tool_use', id: 'toolu_p39', name: 'get_weather', input: { city: '北京' } }]
          : [{ type: 'text', text: '北京今天晴，18 度。' }];
        return send(200, {
          id: 'msg_1', type: 'message', role: 'assistant', model: (body && body.model) || 'model-text',
          content,
          stop_reason: toolOk ? 'tool_use' : 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 21, output_tokens: 12 },
        });
      }
      return send(404, { error: { message: 'not found' } });
    });
  });
  const port = await listen(srv);
  return { srv, port, posts };
}

async function closedPort() {
  const srv = http.createServer();
  const port = await listen(srv);
  await close(srv);
  return port;
}

/** 干净的子进程 env：把「真调模型」相关的环境全部按用例给，不继承本机的凭证/开关 */
function childEnv(extra) {
  const env = { ...process.env };
  for (const k of [
    'DUMATE_LIVE', 'DUMATE_LIVE_KEY', 'DUMATE_LIVE_MODEL', 'DUMATE2API_KEY',
    'DUMATE2API_PORT', 'DUMATE2API_HOST', 'DUMATE_WEB_GATEWAY_PORT', 'DUMATE_WEB_GATEWAY_HOST',
  ]) delete env[k];
  return Object.assign(env, extra || {});
}

function runScript(script, args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, env: childEnv(env) });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

test('预算表：各脚本额度之和 ≤ 5，且登记项都真的是 live 脚本', () => {
  const b = batchBudget();
  assert.strictEqual(b.total, REAL_REQUEST_BUDGET_TOTAL);
  assert.ok(b.sum <= b.total, `实际登记 ${b.sum} 次 > 上限 ${b.total}`);
  for (const [file, n] of Object.entries(REAL_REQUEST_BUDGET)) {
    assert.ok(LIVE_TARGETS[file], `${file} 登记了预算但不是 live 脚本`);
    assert.ok(Number.isInteger(n) && n > 0, `${file} 的额度必须是正整数`);
  }
  // 真调模型的脚本必须登记（漏登记 = 会出现没人管的真实请求）
  for (const f of ['verify-ccswitch.js', 'verify-web-gateway-tools-live.js']) {
    assert.ok(REAL_REQUEST_BUDGET[f] > 0, `${f} 没登记预算`);
  }
});

test('selectVerifyScripts：不带 --live 时 live 脚本一个都不跑', () => {
  const files = ['verify-live-smoke.js', 'verify-ccswitch.js', 'verify-web-gateway-live.js',
    'verify-web-gateway-tools-live.js', 'verify-stream-error-termination.js', 'smoke.js'];
  const offline = selectVerifyScripts(files, { withLive: false });
  assert.deepStrictEqual(offline, ['verify-stream-error-termination.js']);
  const live = selectVerifyScripts(files, { withLive: true });
  assert.ok(live.includes('verify-ccswitch.js') && live.includes('verify-web-gateway-tools-live.js'));
  assert.strictEqual(live.length, 5);
  // --only 的过滤仍然生效，且不可能把 live 脚本在离线模式下拉进来
  assert.deepStrictEqual(selectVerifyScripts(files, { withLive: true, only: 'tools' }),
    ['verify-web-gateway-tools-live.js']);
  assert.deepStrictEqual(selectVerifyScripts(files, { withLive: false, only: 'ccswitch' }), []);
});

test('liveOptIn：只有真值写法算开（写错不会开始花积分）', () => {
  assert.strictEqual(liveOptIn({ DUMATE_LIVE: '1' }), true);
  assert.strictEqual(liveOptIn({ DUMATE_LIVE: ' ON ' }), true);
  assert.strictEqual(liveOptIn({ DUMATE_LIVE: 'true' }), true);
  assert.strictEqual(liveOptIn({ DUMATE_LIVE: 'yes' }), true);
  for (const v of ['', '0', 'off', 'false', 'no', 'sure', undefined]) {
    assert.strictEqual(liveOptIn({ DUMATE_LIVE: v }), false, `DUMATE_LIVE=${v} 必须算关`);
  }
});

test('verify-ccswitch：端口未监听 → SKIP + exit 0 + 0 个请求', async () => {
  const port = await closedPort();
  const r = await runScript(CCSWITCH, [`--port=${port}`], { DUMATE_LIVE: '1', DUMATE_LIVE_KEY: KEY });
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /SKIP verify-ccswitch/);
});

test('verify-ccswitch：有网关但没 Key → 0 个请求、exit 0、明确 skip', async () => {
  const fake = await startFake({});
  try {
    const r = await runScript(CCSWITCH, [`--port=${fake.port}`], { DUMATE_LIVE: '1' });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /DUMATE_LIVE_KEY/);
    assert.strictEqual(fake.posts.length, 0, JSON.stringify(fake.posts));
  } finally {
    await close(fake.srv);
  }
});

test('verify-ccswitch：有 Key 但没 DUMATE_LIVE=1 → 0 个请求（默认不发真实请求）', async () => {
  const fake = await startFake({});
  try {
    const r = await runScript(CCSWITCH, [`--port=${fake.port}`], { DUMATE_LIVE_KEY: KEY });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /未设 DUMATE_LIVE=1/);
    assert.strictEqual(fake.posts.length, 0, JSON.stringify(fake.posts));
  } finally {
    await close(fake.srv);
  }
});

test('verify-ccswitch：DUMATE_LIVE=1 → 恰好 3 个 POST，上限 ≤ 32', async () => {
  const fake = await startFake({});
  try {
    const r = await runScript(CCSWITCH, [`--port=${fake.port}`],
      { DUMATE_LIVE: '1', DUMATE_LIVE_KEY: KEY });
    assert.strictEqual(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /✘/);
    assert.strictEqual(fake.posts.length, 3, JSON.stringify(fake.posts.map((p) => p.url)));
    assert.deepStrictEqual(fake.posts.map((p) => p.url).sort(),
      ['/v1/chat/completions', '/v1/messages', '/v1/responses']);
    const byUrl = Object.fromEntries(fake.posts.map((p) => [p.url, p.body]));
    for (const url of ['/v1/chat/completions', '/v1/messages']) {
      assert.ok(Number(byUrl[url].max_tokens) > 0 && Number(byUrl[url].max_tokens) <= 32,
        `${url} max_tokens=${byUrl[url].max_tokens}`);
    }
    const rr = byUrl['/v1/responses'];
    assert.ok(Number(rr.max_output_tokens) > 0 && Number(rr.max_output_tokens) <= 32,
      `/v1/responses max_output_tokens=${rr.max_output_tokens}`);
    // 缺省是流式（handleOpenAIResponses 的 reqBody.stream !== false）——
    // 非流式断言必须显式 false，否则拿回 SSE、形状断言全空。
    assert.strictEqual(rr.stream, false, '/v1/responses 必须显式 stream:false');
    assert.ok(rr.input, '/v1/responses 请求缺 input');
    assert.match(r.out, /真实请求 3 次（预算 3）/);
    assert.match(r.out, /Anthropic SSE：message_start 开头、message_stop 收尾/);
    assert.match(r.out, /Responses 形状：object='response' 且 status='completed'/);
  } finally {
    await close(fake.srv);
  }
});

test('verify-ccswitch：Responses 回空 output → 必须红', async () => {
  const fake = await startFake({ responses: 'empty' });
  try {
    const r = await runScript(CCSWITCH, [`--port=${fake.port}`],
      { DUMATE_LIVE: '1', DUMATE_LIVE_KEY: KEY });
    assert.notStrictEqual(r.code, 0, r.out);
    assert.match(r.out, /✘ Responses 形状：output 里有 assistant message 且 output_text 非空/);
  } finally {
    await close(fake.srv);
  }
});

test('verify-ccswitch：上游回空正文 → 必须红', async () => {
  const fake = await startFake({ chat: 'empty' });
  try {
    const r = await runScript(CCSWITCH, [`--port=${fake.port}`],
      { DUMATE_LIVE: '1', DUMATE_LIVE_KEY: KEY });
    assert.notStrictEqual(r.code, 0, r.out);
    assert.match(r.out, /✘ OpenAI 形状：choices\[0\]\.message 有内容/);
  } finally {
    await close(fake.srv);
  }
});

test('9084 工具往返：DUMATE_LIVE=1 → 恰好 2 个 POST（非流式 + 流式），都带 tools', async () => {
  const fake = await startFake({ role: 'web-gateway', tools: 'ok' });
  try {
    const r = await runScript(TOOLS, [`--port=${fake.port}`], { DUMATE_LIVE: '1' });
    assert.strictEqual(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /✘/);
    assert.strictEqual(fake.posts.length, 2, JSON.stringify(fake.posts.map((p) => p.url)));
    assert.deepStrictEqual(fake.posts.map((p) => p.url), ['/v1/messages', '/v1/messages']);
    const [nonStream, stream] = fake.posts.map((p) => p.body);
    assert.strictEqual(!!nonStream.stream, false, '第 1 条必须是非流式');
    assert.strictEqual(stream.stream, true, '第 2 条必须是流式');
    for (const body of [nonStream, stream]) {
      assert.strictEqual(body.tools[0].name, 'get_weather');
      assert.strictEqual(body.tools[0].input_schema.type, 'object');
      assert.deepStrictEqual(body.tool_choice, { type: 'auto' });
      assert.ok(Number(body.max_tokens) <= 32, `max_tokens=${body.max_tokens}`);
    }
    assert.match(r.out, /真实请求 2 次（预算 2）/);
    assert.match(r.out, /流式 tool_use 形状/);
  } finally {
    await close(fake.srv);
  }
});

test('9084 工具往返：非流式给了 tool_use 但流式只回文本 → 必须红', async () => {
  const fake = await startFake({ role: 'web-gateway', tools: 'ok', streamTools: 'text' });
  try {
    const r = await runScript(TOOLS, [`--port=${fake.port}`], { DUMATE_LIVE: '1' });
    assert.notStrictEqual(r.code, 0, r.out);
    assert.match(r.out, /流式工具往返未通/);
  } finally {
    await close(fake.srv);
  }
});

test('9084 工具往返：上游只回文本 → 必须红并明说「工具往返未通」', async () => {
  const fake = await startFake({ role: 'web-gateway', tools: 'text' });
  try {
    const r = await runScript(TOOLS, [`--port=${fake.port}`], { DUMATE_LIVE: '1' });
    assert.notStrictEqual(r.code, 0, r.out);
    assert.match(r.out, /工具往返未通/);
  } finally {
    await close(fake.srv);
  }
});

test('9084 工具往返：没 DUMATE_LIVE=1 → 0 个请求、exit 0', async () => {
  const fake = await startFake({ role: 'web-gateway', tools: 'ok' });
  try {
    const r = await runScript(TOOLS, [`--port=${fake.port}`], {});
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /未设 DUMATE_LIVE=1/);
    assert.strictEqual(fake.posts.length, 0, JSON.stringify(fake.posts));
  } finally {
    await close(fake.srv);
  }
});

test('9084 工具往返：端口未监听 → SKIP + exit 0', async () => {
  const port = await closedPort();
  assert.strictEqual(await isPortOpen(port), false);
  const r = await runScript(TOOLS, [`--port=${port}`], { DUMATE_LIVE: '1' });
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /SKIP verify-web-gateway-tools-live/);
});
