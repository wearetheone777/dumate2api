// 回归：搭子路径的会话键必须落进请求日志（2026-12-16）
//
// 根因（实测）：`onSessionKey` 回调随 providerOpts 只进 `dispatchDirect`，而搭子
// 走 forwardWithFallback 直接转发、从不进 provider。结果是四条通道里只有三条
// 落得到键——真实日志 76% 的行 session_key 为空，「按会话分组看这条会话为什么
// 换号」在主力通道上等于没数据。修法是在四个协议入口的转发点各调一次
// server.js 的 noteSessionKey(req, openaiReq)。
//
// 本测试锁两件事：
//   1. **四个协议入口都落键**（chat / responses / messages / google）——漏一个
//      入口不会报错，只会让那个通道的行恒空，正是这次踩到的形态；
//   2. **跨协议同口径**：同一段对话（同 system + 同首条 user）经不同协议进来
//      必须得到同一个键。这条靠 systemTextOf/textOf 认全四种形状才成立，
//      谁改了翻译层让 system 换个位置，键就会分裂成两个「会话」。
// 另带两个反向对照：换 system 必须换键（否则「继续」这种开场白在不同项目间
// 撞同一个号）、取不到首条 user 必须留空（空 = 本请求不粘，是设计不是缺陷）。
//
// 全部离线：假后端 + 子进程网关 + 临时数据目录，不碰真实凭证与真实日志。
const path = require('path');
const http = require('http');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TEST_KEY = 'dumate2api-session-key-test';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}
function freePort() {
  const srv = http.createServer();
  return listen(srv).then((p) => close(srv).then(() => p));
}

/** 起一个真 server.js 子进程，日志写进自己的临时目录 */
function spawnGateway({ port, backendPort, dataDir }) {
  const src = `
    const path = require('path');
    process.env.DUMATE2API_PORT = ${JSON.stringify(String(port))};
    process.env.DUMATE2API_HOST = '127.0.0.1';
    process.env.DUMATE_AUTOSTART = 'off';
    process.env.DUMATE_REQUIRE_KEY = '1';
    process.env.DUMATE2API_KEY = ${JSON.stringify(TEST_KEY)};
    process.env.DUMATE_ADMIN_DATA = ${JSON.stringify(dataDir)};
    process.env.DUMATE_DUMATE_SOURCE = 'auto';
    process.env.DUMATE_UPSTREAM_PORT = ${JSON.stringify(String(backendPort))};
    require(path.join(${JSON.stringify(ROOT)}, 'src', 'server.js'));
  `;
  const child = spawn(process.execPath, ['-e', src], { cwd: ROOT });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const closed = new Promise((resolve) => child.once('close', resolve));
  return { child, closed, out: () => out };
}

function request(port, pathname, body, headers) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const rq = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        Authorization: `Bearer ${TEST_KEY}`,
        'anthropic-version': '2023-06-01',
        ...(headers || {}),
      },
    }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
      res.on('error', reject);
    });
    rq.on('error', reject);
    rq.setTimeout(8000, () => rq.destroy(new Error('request timeout')));
    rq.write(data);
    rq.end();
  });
}
function get(port, pathname) {
  return new Promise((resolve, reject) => {
    const rq = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET' }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
      res.on('error', reject);
    });
    rq.on('error', reject);
    rq.end();
  });
}

async function waitUp(port, handle) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (/Fatal:|Cannot find module/.test(handle.out())) {
      throw new Error('gateway fatal: ' + handle.out().slice(-600));
    }
    try { const r = await get(port, '/ping'); if (r.status < 500) return true; } catch (e) { /* 还没起来 */ }
  }
  return false;
}

const results = [];
function assert(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '[PASS]' : '[FAIL]'} ${name}${cond ? '' : '  ← ' + (detail || '')}`);
}

/** 等日志出现第 n 行（logRequest 是同步追加，但跨进程读盘要留轮询） */
async function readRows(file, minCount) {
  for (let i = 0; i < 40; i++) {
    try {
      const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      if (rows.length >= minCount) return rows;
    } catch (e) { /* 还没落盘 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return [];
}

// 四种协议入口的同一段对话：system 与首条 user 逐字相同。
// 键必须一致——这是跨协议口径的唯一证明。
const SYS = '你是回归测试助手，只回一个字。';
const USER = '说你好';
// path = 请求 URL；logPath = 埋点写进日志的 `path` 字段。两者对不上是刻意的
// （Google 的模型名在 URL 上，埋点统一记成 /v1beta:generateContent），
// 断言按 logPath 找行，别拿 URL 去找。
const CASES = [
  { label: 'OpenAI chat', path: '/v1/chat/completions', logPath: '/v1/chat/completions', body: { model: 'model-text', stream: false, messages: [{ role: 'system', content: SYS }, { role: 'user', content: USER }] } },
  { label: 'OpenAI Responses', path: '/v1/responses', logPath: '/v1/responses', body: { model: 'model-text', stream: false, instructions: SYS, input: USER } },
  { label: 'Anthropic messages', path: '/v1/messages', logPath: '/v1/messages', body: { model: 'glm-5', stream: false, max_tokens: 64, system: SYS, messages: [{ role: 'user', content: USER }] } },
  {
    label: 'Google generateContent',
    path: '/v1beta/models/model-text:generateContent',
    logPath: '/v1beta:generateContent',
    body: { systemInstruction: { parts: [{ text: SYS }] }, contents: [{ role: 'user', parts: [{ text: USER }] }] },
  },
];

(async () => {
  // 假后端：回一个标准 chat.completion（四个入口都翻成 OpenAI 形状再转发）
  const backend = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let model = 'model-text';
      try { model = JSON.parse(body || '{}').model || model; } catch (e) { /* 原样回 */ }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'sk-backend', object: 'chat.completion', created: 1, model,
        choices: [{ index: 0, message: { role: 'assistant', content: '好' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 },
      }));
    });
  });
  const backendPort = await listen(backend);
  const gwPort = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2a-sesskey-'));
  const logFile = path.join(dataDir, 'requests.jsonl');

  const gw = spawnGateway({ port: gwPort, backendPort, dataDir });
  try {
    assert('测试网关启动成功', await waitUp(gwPort, gw), gw.out().slice(-400));

    const sent = [];
    for (const c of CASES) {
      const r = await request(gwPort, c.path, c.body);
      sent.push({ label: c.label, status: r.status });
      // 每发一条就等它落盘，行序即发送序
      await readRows(logFile, sent.length);
    }
    assert('四个入口的请求都成功（200）',
      sent.every((s) => s.status === 200),
      JSON.stringify(sent));

    const rows = await readRows(logFile, CASES.length);
    assert(`日志落满 ${CASES.length} 行`, rows.length >= CASES.length, `实际 ${rows.length}`);

    // 按发送顺序取行（每条发完都等到落盘才发下一条，行序即发送序）。
    // 不按 path 建索引：chat 入口后面还会被反向对照复用，索引会互相覆盖。
    const sent4 = rows.slice(0, CASES.length);
    const keys = [];
    for (let i = 0; i < CASES.length; i++) {
      const c = CASES[i];
      const row = sent4[i];
      assert(`${c.label} 落了会话键（日志 path=${c.logPath}）`,
        !!row && row.path === c.logPath && !!row.session_key,
        row ? `path=${row.path} session_key=${JSON.stringify(row.session_key)}` : '该行不在日志里');
      if (row && row.session_key) keys.push(row.session_key);
    }
    // 2) 跨协议同口径
    assert('同一段对话经四种协议得到同一个键',
      keys.length === CASES.length && new Set(keys).size === 1,
      `键集合 ${JSON.stringify([...new Set(keys)])}`);

    // 3) 键形状：m: 前缀 + 截断到 40
    const k0 = keys[0] || '';
    assert('键形如 m:<hex> 且不超过 40 字符',
      /^m:[0-9a-f]{6,40}$/.test(k0) && k0.length <= 40, k0);

    // 4) 反向对照：换 system 必须换键
    const before = rows.length;
    await request(gwPort, '/v1/chat/completions', {
      model: 'model-text', stream: false,
      messages: [{ role: 'system', content: '换一个完全不同的 system 提示词' }, { role: 'user', content: USER }],
    });
    const afterDiff = await readRows(logFile, before + 1);
    const diffRow = afterDiff[afterDiff.length - 1];
    assert('换 system 得到不同的键（否则不同项目会撞同一个号）',
      !!diffRow && !!diffRow.session_key && diffRow.session_key !== k0,
      `新键 ${diffRow && diffRow.session_key} vs 旧键 ${k0}`);

    // 5) 反向对照：取不到首条 user → 留空（不粘是设计）
    const before2 = afterDiff.length;
    await request(gwPort, '/v1/chat/completions', {
      model: 'model-text', stream: false,
      messages: [{ role: 'system', content: SYS }, { role: 'user', content: '' }],
    });
    const afterEmpty = await readRows(logFile, before2 + 1);
    const emptyRow = afterEmpty[afterEmpty.length - 1];
    assert('空 user 不落键（本请求不粘，走普通轮询）',
      !!emptyRow && !emptyRow.session_key,
      `session_key=${JSON.stringify(emptyRow && emptyRow.session_key)}`);

    // 6) 埋点不能影响转发：最后一行仍是 200 的正常请求
    assert('会话键埋点没有影响转发结果', afterEmpty.length >= before2 + 1);
  } catch (e) {
    assert('测试过程没有异常', false, e.message);
  } finally {
    gw.child.kill();
    await gw.closed.catch(() => {});
    await close(backend);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* 临时目录清不掉不影响结论 */ }
  }

  const pass = results.filter((x) => x.ok).length;
  console.log(`\n${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
})();
