// 验证：server.js 四个协议入口的 P0 接线（全离线，打桩 fallback-web）：
//   1) P0-3 请求体修形 fixDumateOutbound 在每个协议入口都生效（OpenAI /
//      Responses / Anthropic / Google）——工具 schema 缺 type 被补齐、
//      消息 name 截到 128、纯工具 assistant content 变 null 等；
//   2) P0-1 上游 429（含 guard-retry-after-ms）在每个协议入口都以 JSON 错误
//      （不是 200/SSE 壳）回给客户端，并带换算后的 Retry-After。
//
// 打桩 fallback-web（与 verify-fallback-stream-pipe.js 同一手法）：不触真实上游。
const http = require('http');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const PORT = 19079;

const captured = [];
function makeFakeResponse(body) {
  const rawBody = JSON.stringify(body || {});
  const want429 = rawBody.includes('RET429');
  const wantIdleCommit = rawBody.includes('IDLE_COMMIT');
  const emitter = new EventEmitter2();
  emitter.statusCode = want429 ? 429 : 200;
  emitter.headers = want429
    ? { 'content-type': 'application/json', 'guard-retry-after-ms': '5000' }
    : { 'content-type': body && body.stream ? 'text/event-stream' : 'application/json' };

  let flushing = false;
  let ended = false;
  const buffered = [];
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });
  const push = (c) => { if (flushing) emitter.emit('data', c); else buffered.push(c); };
  const end = () => { ended = true; if (flushing) emitter.emit('end'); };
  const flush = () => {
    if (flushing) return;
    flushing = true;
    for (const c of buffered) emitter.emit('data', c);
    buffered.length = 0;
    if (ended) emitter.emit('end');
  };

  const done = new Promise((resolve) => {
    setImmediate(() => {
      resolveReady();
      if (want429) {
        push(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'rate limited' } }));
        end();
        return resolve({ ok: false, status: 429 });
      }
      if (wantIdleCommit && body && body.stream) {
        const frame = (delta) => `data: ${JSON.stringify({
          id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 1, model: 'glm-5',
          choices: [{ index: 0, delta, finish_reason: null }],
        })}\n\n`;
        push(frame({ role: 'assistant', content: 'A' }));
        setTimeout(() => {
          emitter.emit('error', Object.assign(
            new Error('上游 60 秒无正文响应（疑似限流挂起）'),
            { statusCode: 504, code: 'sse_idle_timeout' },
          ));
          resolve({ ok: false, status: 504, idleTimeout: true, committed: true, code: 'sse_idle_timeout' });
        }, 15);
        return;
      }
      if (body && body.stream) {
        const frame = (delta, finish) => `data: ${JSON.stringify({
          id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 1, model: 'glm-5',
          choices: [{ index: 0, delta, finish_reason: finish || null }],
        })}\n\n`;
        push(frame({ role: 'assistant', content: '' }));
        push(frame({ content: 'ok' }));
        push(frame({}, 'stop'));
        push('data: [DONE]\n\n');
        end();
        return resolve({ ok: true, status: 200, streamed: true });
      }
      push(JSON.stringify({
        id: 'chatcmpl-fake', object: 'chat.completion', created: 1, model: 'glm-5',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      }));
      end();
      return resolve({ ok: true, status: 200 });
    });
  });
  return { emitter, done, ready, flush };
}

// 轻量 EventEmitter（避免与 server 内部 require 冲突；Node 内置即可）
const { EventEmitter } = require('events');
function EventEmitter2() { return new EventEmitter(); }

const fakeFallback = {
  enabled: () => true,
  available: () => true,
  callWebPool: (body) => {
    captured.push(body);
    return makeFakeResponse(body);
  },
};
const fallbackPath = require.resolve(path.join(ROOT, 'src/fallback-web.js'));
require.cache[fallbackPath] = new Module(fallbackPath, null);
require.cache[fallbackPath].filename = fallbackPath;
require.cache[fallbackPath].loaded = true;
require.cache[fallbackPath].exports = fakeFallback;

process.env.DUMATE2API_PORT = String(PORT);
process.env.DUMATE2API_HOST = '127.0.0.1';
process.env.DUMATE_AUTOSTART = 'off';
process.env.DUMATE_DUMATE_SOURCE = 'web';
process.env.DUMATE2API_KEY = 'test-key-p0';
const { tmpDir } = require('./helpers/tmpdir');
process.env.DUMATE_ADMIN_DATA = tmpDir('server-p0');
process.env.DUMATE_POOL_STATE = path.join(process.env.DUMATE_ADMIN_DATA, 'pool-state.json');
require(path.join(ROOT, 'src/server.js'));

function request(method, pathname, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: pathname, method,
      headers: Object.assign({
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        Authorization: 'Bearer test-key-p0',
      }, headers || {}),
    }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t, headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '[PASS]' : '[FAIL]'} ${name}${cond ? '' : '  ← ' + (detail || '')}`);
}

// 四个协议入口各自一条带畸形 tools 的请求体
const LONG_NAME = 't'.repeat(140);
const MALFORMED_TOOL = {
  type: 'function',
  function: {
    name: 'lookup',
    description: '查表',
    parameters: { properties: { q: { description: 'query' } } }, // 缺 type；q 也缺 type
  },
};

(async () => {
  let up = false;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const h = await request('GET', '/ping');
      if (h.status === 200) { up = true; break; }
    } catch (e) { /* 还没起来 */ }
  }
  if (!up) { console.error('server 未能在 15s 内起监听'); process.exit(1); }

  // ---------------- P0-3：四个协议入口请求体修形 ----------------
  // 1) OpenAI
  captured.length = 0;
  const r1 = await request('POST', '/v1/chat/completions', {
    model: 'glm-5',
    stream: false,
    parallel_tool_calls: true,
    tools: [MALFORMED_TOOL],
    tool_choice: 'auto',
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant', content: '',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: LONG_NAME, arguments: { a: 1 } } }],
      },
      { role: 'tool', tool_call_id: 'call_1', name: LONG_NAME, content: 'result' },
    ],
  });
  check('openai：请求成功 200', r1.status === 200, `实际 ${r1.status} ${r1.text.slice(0, 120)}`);
  const b1 = captured[captured.length - 1] || {};
  check('openai：工具 schema 补齐 type=object / 子属性 type=string',
    b1.tools && b1.tools[0].function.parameters.type === 'object'
      && b1.tools[0].function.parameters.properties.q.type === 'string',
    JSON.stringify(b1.tools));
  check('openai：tool_calls.arguments 对象转 JSON 字符串',
    typeof b1.messages[1].tool_calls[0].function.arguments === 'string'
      && b1.messages[1].tool_calls[0].function.arguments === '{"a":1}',
    JSON.stringify(b1.messages[1]));
  check('openai：纯工具 assistant content=null', b1.messages[1].content === null, String(b1.messages[1].content));
  check('openai：消息侧 name 截到 128 且 tool 声明名不动',
    b1.messages[1].tool_calls[0].function.name.length === 128
      && b1.messages[2].name.length === 128
      && b1.tools[0].function.name === 'lookup',
    `${b1.messages[1].tool_calls[0].function.name.length}/${b1.messages[2].name.length}`);
  check('openai：parallel_tool_calls 被移除', b1.parallel_tool_calls === undefined);

  // 2) Responses
  captured.length = 0;
  const r2 = await request('POST', '/v1/responses', {
    model: 'glm-5',
    stream: false,
    input: 'hi',
    tools: [{
      type: 'function', name: 'lookup', description: '查表',
      parameters: { properties: { q: { description: 'query' } } },
    }],
  });
  check('responses：请求成功 200', r2.status === 200, `实际 ${r2.status} ${r2.text.slice(0, 120)}`);
  const b2 = captured[captured.length - 1] || {};
  check('responses：工具 schema 经修形（type=object / 子属性 type=string）',
    b2.tools && b2.tools[0].function.parameters.type === 'object'
      && b2.tools[0].function.parameters.properties.q.type === 'string',
    JSON.stringify(b2.tools));

  // 3) Anthropic
  captured.length = 0;
  const r3 = await request('POST', '/v1/messages', {
    model: 'glm-5',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'lookup', description: '查表', input_schema: { properties: { q: { description: 'query' } } } }],
  }, { 'anthropic-version': '2023-06-01' });
  check('anthropic：请求成功 200', r3.status === 200, `实际 ${r3.status} ${r3.text.slice(0, 120)}`);
  const b3 = captured[captured.length - 1] || {};
  check('anthropic：工具 schema 经修形（type=object / 子属性 type=string）',
    b3.tools && b3.tools[0].function.parameters.type === 'object'
      && b3.tools[0].function.parameters.properties.q.type === 'string',
    JSON.stringify(b3.tools));

  // 4) Google
  captured.length = 0;
  const r4 = await request('POST', '/v1beta/models/glm-5:generateContent', {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    tools: [{
      functionDeclarations: [{
        name: 'lookup', description: '查表',
        parameters: { type: 'OBJECT', properties: { q: { description: 'query' } } },
      }],
    }],
  });
  check('google：请求成功 200', r4.status === 200, `实际 ${r4.status} ${r4.text.slice(0, 120)}`);
  const b4 = captured[captured.length - 1] || {};
  const gProps = b4.tools && b4.tools[0].function.parameters.properties.lookup
    && b4.tools[0].function.parameters.properties.lookup.properties;
  check('google：工具 schema 经修形（lookup.properties.q.type=string）',
    gProps && gProps.q && gProps.q.type === 'string',
    JSON.stringify(b4.tools));

  // ---------------- P0-1：四个协议入口 429 + Retry-After ----------------
  const cases = [
    ['openai 非流式', '/v1/chat/completions', {
      model: 'glm-5', stream: false, messages: [{ role: 'user', content: 'RET429' }],
    }, {}],
    ['openai 流式', '/v1/chat/completions', {
      model: 'glm-5', stream: true, messages: [{ role: 'user', content: 'RET429' }],
    }, {}],
    ['responses 流式', '/v1/responses', { model: 'glm-5', stream: true, input: 'RET429' }, {}],
    ['anthropic 流式', '/v1/messages', {
      model: 'glm-5', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'RET429' }],
    }, { 'anthropic-version': '2023-06-01' }],
    ['google', '/v1beta/models/glm-5:generateContent', {
      contents: [{ role: 'user', parts: [{ text: 'RET429' }] }],
    }, {}],
  ];
  for (const [name, p, body, headers] of cases) {
    const r = await request('POST', p, body, headers);
    check(`${name}：429 状态透传`, r.status === 429, `实际 ${r.status} ${r.text.slice(0, 120)}`);
    check(`${name}：guard-retry-after-ms=5000 → Retry-After: 5`,
      r.headers['retry-after'] === '5', `实际 ${r.headers['retry-after']}`);
    check(`${name}：X-Dumate-Cooldown-Ms=5000`, r.headers['x-dumate-cooldown-ms'] === '5000',
      `实际 ${r.headers['x-dumate-cooldown-ms']}`);
    check(`${name}：JSON 错误体（不是 SSE 壳）`,
      /application\/json/.test(r.headers['content-type'] || '')
        && /"error"/.test(r.text) && !/^data:/.test(r.text),
      `ct=${r.headers['content-type']} body=${r.text.slice(0, 80)}`);
  }

  // ---------------- P0-2：已提交后 SSE 正文空闲超时（错误收尾，不静默截断） ----------------
  const idle1 = await request('POST', '/v1/chat/completions', {
    model: 'glm-5', stream: true, messages: [{ role: 'user', content: 'IDLE_COMMIT' }],
  });
  check('openai 流式已提交超时：已出内容保留且补合法错误帧 + [DONE]',
    idle1.status === 200 && idle1.text.includes('"content":"A"')
      && idle1.text.includes('sse_idle_timeout') && idle1.text.includes('data: [DONE]'),
    `status=${idle1.status} body=${idle1.text.slice(0, 200)}`);

  const idle2 = await request('POST', '/v1/responses', {
    model: 'glm-5', stream: true, input: 'IDLE_COMMIT',
  });
  check('responses 流式已提交超时：发 response.failed 终结且带真实原因',
    idle2.status === 200 && idle2.text.includes('response.failed') && idle2.text.includes('无正文'),
    `status=${idle2.status} body=${idle2.text.slice(-300)}`);

  const idle3 = await request('POST', '/v1/messages', {
    model: 'glm-5', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'IDLE_COMMIT' }],
  }, { 'anthropic-version': '2023-06-01' });
  check('anthropic 流式已提交超时：正常收尾（message_stop），不半开挂死',
    idle3.status === 200 && idle3.text.includes('message_stop') && idle3.text.includes('"text":"A"'),
    `status=${idle3.status} body=${idle3.text.slice(0, 200)}`);

  // 进程必须还活着
  const alive = await request('GET', '/ping');
  check('全部请求后网关进程仍存活', alive.status === 200, `实际 ${alive.status}`);

  const pass = results.filter((x) => x.ok).length;
  console.log(`\n${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });
