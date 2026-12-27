// test/unit/key-usage-quota-exempt.test.js - 超限 Key 的自查可用性（P2-1，2026-12-24）
//
// 这一项是 `/v1/usage` 回填额度的**前提**：`daily_limit` 的 429 闸门挂在统一鉴权
// 段（`keys.validate` → `key-quota.check`），而 check() 会**即时 +1 请求数**。
// 不豁免的话：
//   1. 已经超限的 key 被自己的 429 挡在门外——最需要「我为什么被限流」这个答案的
//      人，恰好打不开唯一能给答案的端点；
//   2. 每查一次占一发配额，越查越紧，端点自我拆台。
//
// 所以这里锁三件事（真实 HTTP + 子进程，与现网同一条鉴权路径）：
//   A. 数据面照旧吃 429（豁免只开给 /v1/usage，不能把限流本身拆了）；
//   B. 超限的 key 打 /v1/usage 回 200，并且明确说「已被挡 + 限额/剩余」；
//   C. 连查 3 次，配额计数**不动**（查询不烧额度）。
//
// 隔离：DUMATE_ADMIN_DATA 指向临时目录，keys.json / key-quota.json 直接写文件，
// 不依赖本机面板配置。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('dumate-usage-exempt');
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });

const TOKEN = 'dmk_selftest-exempt-0001';
const KEY_ID = 21;
const DAY = (() => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();

// 限额 2 次，已累计 5 次 → 明确处于「今天已用完」状态
fs.writeFileSync(path.join(DATA, 'keys.json'), JSON.stringify({
  keys: [{
    id: KEY_ID,
    name: 'exempt-selftest',
    prefix: TOKEN.slice(0, 12),
    hash: require('crypto').createHash('sha256').update(TOKEN).digest('hex'),
    created_at: Date.now(),
    enabled: true,
    daily_limit: { requests: 2 },
  }],
}, null, 2));
fs.writeFileSync(path.join(DATA, 'key-quota.json'), JSON.stringify({
  day: DAY,
  buckets: { [String(KEY_ID)]: { requests: 5, tokens: 12345 } },
}));
fs.writeFileSync(path.join(DATA, 'requests.jsonl'), [
  JSON.stringify({ ts: Date.now(), req_id: 'a1', path: '/v1/chat/completions', status: 429, key_id: KEY_ID, total_tokens: 0 }),
  JSON.stringify({ ts: Date.now(), req_id: 'a2', path: '/v1/chat/completions', status: 200, key_id: KEY_ID, total_tokens: 99 }),
].join('\n') + '\n');

process.env.DUMATE_ADMIN_DATA = DATA;

function startServer(port) {
  return require('child_process').spawn(process.execPath, [path.resolve(__dirname, '../../src/server.js')], {
    // 不注入 DUMATE2API_KEY：只用登记 key，免得 env 兜底把 id=0 混进来
    env: { ...process.env, DUMATE2API_PORT: String(port), DUMATE_ADMIN_DATA: DATA },
    stdio: 'ignore',
  });
}
function req(port, method, p, headers, body) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch (e) { /* 非 JSON */ }
        resolve({ status: res.statusCode, body: buf, json });
      });
    });
    r.on('error', (e) => resolve({ status: 0, body: e.message, json: null }));
    if (body) r.write(body);
    r.end();
  });
}
const auth = () => ({ Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' });

test('超限 Key：数据面仍 429，自查端点仍可用且如实报额度、连查不烧配额', async () => {
  const port = 19401 + (process.pid % 400);
  const child = startServer(port);
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const probe = await req(port, 'GET', '/health', {});
      if (probe.status === 200) up = true;
    }
    assert.ok(up, '临时网关应在 15s 内就绪');

    // A. 闸门没被拆：超限 key 打数据面必须还是 429 + quota_exceeded
    const chat = await req(port, 'POST', '/v1/chat/completions', auth(),
      JSON.stringify({ model: 'glm-5', messages: [{ role: 'user', content: 'hi' }] }));
    assert.strictEqual(chat.status, 429, `超限后数据面应 429，实际 ${chat.status} ${chat.body.slice(0, 200)}`);
    assert.strictEqual(chat.json.error.code, 'quota_exceeded');
    assert.ok(chat.json.error.reset_at > Date.now(), '429 带重置时刻');

    // B. 自查可用（这一步在加豁免之前是 429）
    const u1 = await req(port, 'GET', '/v1/usage', auth());
    assert.strictEqual(u1.status, 200, `超限的 key 必须查得动用量，实际 ${u1.status} ${u1.body.slice(0, 200)}`);
    const q = u1.json.quota;
    assert.strictEqual(q.disabled, false);
    assert.strictEqual(q.unlimited, false);
    assert.strictEqual(q.requests.limit, 2, '限额回显');
    assert.ok(q.requests.used >= 2, `已用量应 ≥ 限额，实际 ${q.requests.used}`);
    assert.strictEqual(q.requests.remaining, 0);
    assert.strictEqual(q.requests.blocked, true, '必须明确说「已被挡」——这是本端点最有价值的一个布尔');
    assert.strictEqual(q.requests.blocked_by, 'self');
    assert.strictEqual(q.tokens, null, '没设 token 限额就回 null，不是 0');
    assert.strictEqual(q.resets_at, (() => { const d = new Date(); d.setHours(24, 0, 0, 0); return d.getTime(); })(),
      'resets_at = 本地零点，与 429 的 reset_at 同一时刻');
    assert.ok(/零点|重置/.test(u1.json.quota_note), 'note 要交代重置口径');
    // 自查响应仍然不能泄漏 key 本体
    assert.ok(!u1.body.includes(TOKEN), '响应不得含 key 明文');
    assert.ok(!u1.body.includes('"hash"') && !u1.body.includes('"plain"'), '不得含 hash/plain');
    assert.strictEqual(u1.json.key.daily_limit.requests, 2, '限额本身回显，便于脚本对账');

    // C. 连查不烧配额：used 停在原值（豁免生效，check() 没被调用）
    const before = q.requests.used;
    for (let i = 0; i < 3; i++) {
      const again = await req(port, 'GET', '/v1/usage', auth());
      assert.strictEqual(again.status, 200);
      assert.strictEqual(again.json.quota.requests.used, before, '查询次数不应计入每日配额');
    }
  } finally {
    child.kill();
  }
});
