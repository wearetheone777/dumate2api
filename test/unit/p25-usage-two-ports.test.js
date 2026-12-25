// test/unit/p25-usage-two-ports.test.js - 两端口额度口径实测（P25 条目②）
//
// 起 9080（src/server.js, role=gateway）与 9084（src/web-gateway.js, role=web-gateway），
// 共用同一个 DUMATE_ADMIN_DATA（与部署一致）。内存桶是**每进程一份**，所以原实现
// 下每个端口只能看见自己那一份：
//
//   驱动：9080 打 3 发、9084 打 1 发（鉴权通过但路由不存在的 GET —— validate 先跑，
//         每次都计配额），真值 = 4；
//   修前：9080 报 3、9084 报 1（各看各的桶，两个端口互相看不见）；
//   修后：两个端口都报 4（key-quota.json 是锁内增量合并的跨进程账本）。
//
// 为什么两个端口都要有流量：只让 9080 有流量时，修前的 9084 读到的是 0，「0 vs 3」
// 这种观测对读盘时机敏感；两边各打一份后，两个断言分别对 9080 与 9084 独立成立，
// 修前必然失败、修后必然通过，不依赖任何时序巧合。
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { startGateway } = require('../helpers/start-gateway');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p25-twoports-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });

const TOKEN = '{{SECRET_z63dq3kp}}';
const KEY_ID = 41;
fs.writeFileSync(path.join(DATA, 'keys.json'), JSON.stringify({
  keys: [{
    id: KEY_ID, name: 'p25-two-ports', prefix: TOKEN.slice(0, 12),
    hash: crypto.createHash('sha256').update(TOKEN).digest('hex'),
    created_at: Date.now(), enabled: true, daily_limit: { requests: 1000 },
  }],
}, null, 2));
fs.writeFileSync(path.join(DATA, 'requests.jsonl'), '');

function envFor(extra) {
  const env = Object.assign({}, process.env);
  for (const k of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) delete env[k];
  return Object.assign(env, {
    DUMATE_ADMIN_DATA: DATA,
    DUMATE_KEY_QUOTA: '1',
    DUMATE_REQUIRE_KEY: '1',
  }, extra);
}

function req(port, method, p) {
  return new Promise((resolve) => {
    const r = http.request({
      host: '127.0.0.1', port, method, path: p, agent: false,
      headers: { Authorization: 'Bearer ' + TOKEN },
    }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* text */ }
        resolve({ status: res.statusCode, json, text: t });
      });
    });
    r.on('error', (e) => resolve({ status: 0, text: e.message }));
    r.setTimeout(8000, () => { r.destroy(); resolve({ status: 0, text: 'timeout' }); });
    r.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitDiskRequests(target, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(DATA, 'key-quota.json'), 'utf8'));
      const b = j.buckets && j.buckets[String(KEY_ID)];
      last = b ? Number(b.requests) : 0;
      if (last >= target) return last;
    } catch (e) { /* 还没落盘 */ }
    await sleep(200);
  }
  return last;
}

test('两端口额度口径一致：都报合并后的用量，各看各的桶即为偏低', async () => {
  const base = path.resolve(__dirname, '../..');
  const gw = await startGateway({
    script: path.join(base, 'src/server.js'),
    role: 'gateway',
    makeEnv: (port) => envFor({ DUMATE2API_PORT: String(port), DUMATE_POOL_STATE: path.join(DATA, 'pool-9080.json') }),
  });
  assert.ok(gw.up, '9080 应起来：' + (gw.reason || ''));
  const web = await startGateway({
    script: path.join(base, 'src/web-gateway.js'),
    role: 'web-gateway',
    makeEnv: (port) => envFor({ DUMATE_WEB_GATEWAY_PORT: String(port), DUMATE_POOL_STATE: path.join(DATA, 'pool-9084.json') }),
  });
  assert.ok(web.up, '9084 应起来：' + (web.reason || ''));
  try {
    for (let i = 0; i < 3; i++) {
      const d = await req(gw.port, 'GET', '/v1/p25-drive-9080-' + i);
      assert.ok(d.status >= 400, '9080 驱动请求应被拒（鉴权已过、路由不存在），实际 ' + d.status + ' ' + d.text.slice(0, 120));
    }
    const d84 = await req(web.port, 'GET', '/v1/p25-drive-9084-0');
    assert.ok(d84.status >= 400, '9084 驱动请求应被拒，实际 ' + d84.status + ' ' + d84.text.slice(0, 120));

    // 网关 5 秒防抖落盘：等到账本合并出真值 4 再读数
    const disk = await waitDiskRequests(4, 15000);
    assert.ok(disk !== null && disk >= 4, 'key-quota.json 应落盘合并出 4 次，实际 ' + disk);

    const u80 = await req(gw.port, 'GET', '/v1/usage');
    assert.strictEqual(u80.status, 200, '9080 自查应 200：' + u80.text.slice(0, 200));
    const u84 = await req(web.port, 'GET', '/v1/usage');
    assert.strictEqual(u84.status, 200, '9084 自查应 200：' + u84.text.slice(0, 200));

    const used80 = u80.json.quota.requests.used;
    const used84 = u84.json.quota.requests.used;
    assert.strictEqual(used80, 4, '9080 必须看到全家用量 4（只看到自己那 3 发即为偏低），实际 ' + used80);
    assert.strictEqual(used84, 4, '9084 必须看到全家用量 4（只看到自己那 1 发即为偏低），实际 ' + used84);
    assert.strictEqual(used84, used80, '两个端口必须报同一个数');
  } finally {
    try { gw.child.kill(); } catch (e) { /* 已退出 */ }
    try { web.child.kill(); } catch (e) { /* 已退出 */ }
  }
});
