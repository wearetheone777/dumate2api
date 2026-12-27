// test/helpers/live-gate.js - run-all --live 的「有服务才跑」端口闸门（P2-5）
//
// 背景：`node test/run-all.js --live` 原先只有一个 LIVE 脚本（verify-ccswitch.js），
// 且 --live 下无论网关在不在跑都会执行——没起服务时它直接失败，读起来像回归。
// 这里把 live 脚本的目标端口集中声明，run-all 先探端口：未监听记 skip 不记 fail。
//
// 脚本自己也要会 skip（直接单跑时一样安全）：见 verify-live-smoke.js /
// verify-web-gateway-live.js 的 SKIP 出口。
'use strict';
const net = require('net');

/** 端口是否在监听（TCP connect 探测，800ms 超时） */
function isPortOpen(port, host = '127.0.0.1', timeoutMs = 800) {
  return new Promise((resolve) => {
    if (!port || !Number.isFinite(Number(port))) return resolve(false);
    const sock = net.connect({ port: Number(port), host: String(host) });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) { /* 已关 */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

// live 脚本 → 目标端口。port 写死表示脚本自己写死了端口；portEnv 表示脚本读该环境变量。
const LIVE_TARGETS = {
  'verify-ccswitch.js': { label: '网关 :9080', port: 9080 },
  'verify-live-smoke.js': { label: '网关', portEnv: 'DUMATE2API_PORT', defaultPort: 9080 },
  // 9084 遗留多网关有自己的端口：独立探，不和 9080 绑在一起——
  // 只有 9084 在跑时（或只有 9080 在跑时）另一边记 skip，不互相拖累。
  'verify-web-gateway-live.js': {
    label: '遗留多网关', portEnv: 'DUMATE_WEB_GATEWAY_PORT', defaultPort: 9084,
    hostEnv: 'DUMATE_WEB_GATEWAY_HOST',
  },
};

/** 解析某个 live 脚本的目标；非 live 脚本返回 null */
function liveTarget(script, env = process.env) {
  const t = LIVE_TARGETS[script];
  if (!t) return null;
  const port = t.portEnv ? Number(env[t.portEnv] || t.defaultPort) : t.port;
  // 带 portEnv 的脚本会读自己的 host env（网关是 DUMATE2API_HOST，
  // 9084 是 DUMATE_WEB_GATEWAY_HOST）；固定端口的脚本（verify-ccswitch.js）
  // 写死 127.0.0.1，这里跟着写死，避免探错地址。
  const host = (t.hostEnv && env[t.hostEnv])
    || (t.portEnv && env.DUMATE2API_HOST)
    || '127.0.0.1';
  return { port, host, label: `${t.label} ${host}:${port}` };
}

module.exports = { LIVE_TARGETS, liveTarget, isPortOpen };
