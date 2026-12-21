// test/verify-dumate-web-host-fallback.js - 搭子网页端 403 换域容灾的离线验证
//
// 2026-12-03 issue #19 实测：`www.dumate.cn` 上 growth-plan 的
// tasks / draw/status 固定回 403 `{"error":"forbidden"}`（无 logId/code/message，
// 不是业务层返回），同一 Cookie 换 `dumate.baidu.com` 全部 200。
//
// 本脚本锁七条边界（全离线，劫持 https.request 按剧本出队）：
//   ① 生产域第一跳 403 裸 forbidden → 同一路径换 dumate.baidu.com 重试并成功
//   ② 换域后的 Referer / Origin 跟着候选域走，不是硬编码 BASE
//   ③ 第一跳 200 → 只用一域，不多打第二域
//   ④ 业务 403（带 code/message）→ 不换域
//   ⑤ 401 / 5xx / 网络错误 → 不换域（登录态失效与域无关）
//   ⑥ POST 重试保留原 body（抽奖 request_id / 幂等键不丢）
//   ⑦ 非生产 base（DUMATE_WEB_BASE 指自建环境）→ 不追加生产域
//
// ⑧ 的验证通过子进程带 DUMATE_WEB_BASE 跑本文件 --custom-base 实现。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const CUSTOM = process.argv.includes('--custom-base');
if (CUSTOM) process.env.DUMATE_WEB_BASE = 'https://staging.internal:8443/console';
else delete process.env.DUMATE_WEB_BASE;

const https = require('https');
const EventEmitter = require('events');

let pass = 0;
let fail = 0;
function ok(cond, name) {
  if (cond) { pass += 1; console.log('  ok  ' + name); } else { fail += 1; console.log('  FAIL ' + name); }
}

// ---- https.request 劫持：script 按顺序出队，reqlog 记录每次请求 ----
const script = [];
const reqlog = [];
https.request = function hijack(opts, cb) {
  const entry = script.shift();
  const rec = { hostname: opts.hostname, path: opts.path, method: opts.method, headers: opts.headers || {}, body: '' };
  reqlog.push(rec);
  const req = new EventEmitter();
  req.write = (chunk) => { rec.body += String(chunk); };
  req.destroy = () => {};
  req.end = () => {
    const spec = entry
      ? (typeof entry === 'function' ? entry() : entry)
      : { status: 500, body: '{"error":"script exhausted"}' };
    const res = new EventEmitter();
    res.statusCode = spec.status;
    res.setEncoding = () => {};
    process.nextTick(() => {
      cb(res);
      res.emit('data', spec.body == null ? '{}' : spec.body);
      res.emit('end');
    });
  };
  return req;
};

const web = require('../src/dumate-web');
const reset = () => { script.length = 0; reqlog.length = 0; };

const BARE_403 = () => ({ status: 403, body: '{"error":"forbidden"}' });
const TASKS_OK = () => ({ status: 200, body: JSON.stringify({ result: { groups: [] } }) });
const TASKS_PATH = '/api/dumate/activity/growth-plan/tasks';

async function main() {
  if (CUSTOM) {
    // ⑦ 自建 base：403 裸 forbidden 也不换生产域
    reset();
    script.push(BARE_403());
    const r = await web.api.tasks('cookie=1');
    ok(!r.ok && r.error === 'HTTP 403', '自建 base 403 原样失败（不换生产域）');
    ok(reqlog.length === 1, '自建 base 只打一跳');
    ok(reqlog[0].hostname === 'staging.internal', '自建 base 的主机名保持');
    return;
  }

  // ① 403 裸 forbidden → 换 dumate.baidu.com
  reset();
  script.push(BARE_403(), TASKS_OK());
  const r1 = await web.api.tasks('cookie=1');
  ok(r1.ok, '生产域 403 后换域成功');
  ok(reqlog.length === 2, '403 触发了一次换域重试');
  ok(reqlog[0].hostname === 'www.dumate.cn' && reqlog[0].path === TASKS_PATH, '第一跳为默认生产域与原路径');
  ok(reqlog[1].hostname === 'dumate.baidu.com' && reqlog[1].path === TASKS_PATH, '第二跳为 dumate.baidu.com 同路径');

  // ② 换域后的 Referer / Origin 跟着候选域
  ok(reqlog[1].headers.Referer === 'https://dumate.baidu.com/app', '换域后 Referer 跟随候选域');
  ok(reqlog[1].headers.Origin === 'https://dumate.baidu.com', '换域后 Origin 跟随候选域');

  // ③ 200 不换域
  reset();
  script.push(TASKS_OK());
  const r2 = await web.api.tasks('cookie=1');
  ok(r2.ok && reqlog.length === 1, '200 不触发换域');

  // ④ 业务 403 不换域
  reset();
  script.push(() => ({ status: 403, body: JSON.stringify({ code: 403, message: 'no permission' }) }));
  const r3 = await web.api.tasks('cookie=1');
  ok(!r3.ok && reqlog.length === 1, '业务 403 不换域');

  // ⑤ 401 / 5xx / 网络错误不换域
  reset();
  script.push(() => ({ status: 401, body: '{"error":"unauthorized"}' }));
  const r4 = await web.api.tasks('cookie=1');
  ok(!r4.ok && r4.expired && reqlog.length === 1, '401 不换域且标 expired');

  reset();
  script.push(() => ({ status: 500, body: '{"error":"boom"}' }));
  await web.api.tasks('cookie=1');
  ok(reqlog.length === 1, '5xx 不换域');

  reset();
  script.push(() => ({ status: 0, body: null }));
  await web.api.tasks('cookie=1');
  ok(reqlog.length === 1, '网络错误不换域');

  // ⑥ POST 重试保留 body（抽奖 request_id）
  reset();
  script.push(BARE_403(), () => ({ status: 200, body: JSON.stringify({ result: { remaining_draws: 3 } }) }));
  const draw = await web.api.draw('cookie=1', 'req-abc');
  ok(draw.ok && draw.remaining_draws === 3, '抽奖 403 后换域成功');
  ok(reqlog.length === 2 && reqlog[1].method === 'POST', '抽奖换域仍是 POST');
  const drawBody = JSON.parse(reqlog[1].body);
  ok(drawBody.request_id === 'req-abc' && drawBody['x-bce-request-id'] === 'req-abc' && drawBody.source === 'pc',
    '抽奖换域保留 request_id 与幂等键/来源字段');
  ok(reqlog[1].headers['X-Bce-Request-Id'] === 'req-abc', '抽奖换域保留 X-Bce-Request-Id 头');
  ok(reqlog[1].path === '/api/dumate/activity/growth-plan/draw', '抽奖换域路径不变');

  // 抽奖状态也走同一条容灾
  reset();
  script.push(BARE_403(), () => ({ status: 200, body: JSON.stringify({ result: { remaining_draws: 1 } }) }));
  const ds = await web.api.drawStatus('cookie=1');
  ok(ds.ok && reqlog.length === 2 && reqlog[1].hostname === 'dumate.baidu.com', 'draw/status 同样换域');
}

main().then(() => {
  if (!CUSTOM) {
    // ⑦ 子进程验证自建 base 不追加生产域
    try {
      execFileSync(process.execPath, [__filename, '--custom-base'], { stdio: 'pipe' });
      console.log('  ok  自建 base 子进程验证');
      pass += 1;
    } catch (e) {
      fail += 1;
      console.log('  FAIL 自建 base 子进程验证');
      console.log(String(e.stdout || '') + String(e.stderr || ''));
    }
  }
  console.log(`\n${pass} 项通过，${fail} 项失败`);
  process.exit(fail ? 1 : 0);
}).catch((e) => {
  console.error(e);
  process.exit(1);
});
