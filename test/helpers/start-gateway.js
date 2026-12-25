// test/helpers/start-gateway.js - 起临时网关子进程（P15-2）
//
// 背景：contract-matrix 与多个测试文件都用「listen(0) 拿临时端口 → 关掉 → 起子进程」
// 的老套路。8 路并发实测 freePort() 3200 次分配里 833 次端口重复（Linux 临时端口会
// 立刻复用）：两个矩阵进程拿到同一端口时，后起的网关 EADDRINUSE 退出（stdio: ignore
// 看不到），而旧 waitUp 只判 /health 状态码 200 —— 命中的是**先起那个进程**的网关，
// 于是 B 的请求全部落到 A 上，共用 A 的 key-quota 桶，B 的第一发就吃 429「今日请求数
// 2/1」（本应 400）。修在测试端，不要让服务端迁就。
//
// 本 helper 的口径：
//   1. freePort 从 20000-59999 随机取候选再试绑，避开内核「关掉立刻复用同一临时端口」
//      的分配习惯（随机空间 4 万，跨进程撞键概率降两个数量级）；
//   2. 每次尝试 spawn 后轮询 /health，同时看「子进程是否已退出」与「role 是否我们这一
//      入口」（service-identity 的 role：gateway / web-gateway）；
//   3. 探到健康后再等一个 settle 窗口复核子进程仍存活（同 role 的另一个进程也能应答
//      /health，必须确认应答的是我们自己 spawn 的那个，否则端口被顶替不算就绪）；
//   4. 失败/提前退出 → kill 子进程换端口重试（默认 4 次）。
'use strict';
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

function listenTest(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => { s.close(() => resolve(true)); });
  });
}

async function freePort() {
  for (let i = 0; i < 60; i++) {
    const p = 20000 + Math.floor(Math.random() * 40000);
    if (await listenTest(p)) return p;
  }
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function probeHealth(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET', agent: false, timeout: timeoutMs }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* 非 JSON 不算就绪 */ }
        resolve({ status: res.statusCode, json });
      });
    });
    r.on('error', () => resolve(null));
    r.on('timeout', () => { r.destroy(); resolve(null); });
    r.end();
  });
}

async function waitChildHealthy(port, role, child, timeoutMs, settleMs = 600) {
  const deadline = Date.now() + timeoutMs;
  let first = true;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, first ? 120 : 150));
    first = false;
    if (child.exitCode !== null) return { ok: false, reason: 'exited:' + child.exitCode };
    const h = await probeHealth(port);
    if (h && h.status === 200 && h.json && h.json.role === role) {
      if (Date.now() + settleMs > deadline) return { ok: true };
      await new Promise((r) => setTimeout(r, settleMs));
      if (child.exitCode !== null) return { ok: false, reason: 'exited_after_health:' + child.exitCode };
      return { ok: true };
    }
  }
  return { ok: false, reason: 'timeout' };
}

/**
 * 启动一个临时网关并确认是「我们这个子进程」在应答。
 * @param {{script:string, role:string, makeEnv:(port:number)=>object,
 *          freePort?:()=>Promise<number>, attempts?:number, timeoutMs?:number}} opts
 * @returns {Promise<{child:object, port:number, up:boolean, attempts:number, reason?:string}>}
 */
async function startGateway(opts) {
  const { script, role, makeEnv } = opts;
  const pickPort = opts.freePort || freePort;
  const attempts = Number(opts.attempts) > 0 ? Number(opts.attempts) : 4;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 12000;
  let last = null;
  for (let i = 1; i <= attempts; i++) {
    const port = await pickPort();
    const child = spawn(process.execPath, [script], { env: makeEnv(port), stdio: 'ignore' });
    const up = await waitChildHealthy(port, role, child, timeoutMs);
    if (up.ok) return { child, port, up: true, attempts: i };
    try { child.kill(); } catch (e) { /* 已退出 */ }
    last = { child, port, up: false, attempts: i, reason: up.reason };
  }
  return last;
}

module.exports = { startGateway, freePort, probeHealth, waitChildHealthy };
