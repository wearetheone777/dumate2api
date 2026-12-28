// test/helpers/live-gate.js - run-all --live 的「有服务才跑」端口闸门（P2-5 / P39）
//
// 背景：`node test/run-all.js --live` 原先只有一个 LIVE 脚本（verify-ccswitch.js），
// 且 --live 下无论网关在不在跑都会执行——没起服务时它直接失败，读起来像回归。
// 这里把 live 脚本的目标端口集中声明，run-all 先探端口：未监听记 skip 不记 fail。
//
// P39（2026-12-28）加了两件东西，都在这一个文件里收口：
//
//   1. **真实请求预算**（REAL_REQUEST_BUDGET）：live 集里有脚本会真调模型、消耗
//      积分。预算按脚本声明、总数封在 5 次以内（P41 从 3 扩到 5：ccswitch 补
//      9080 `/v1/responses`，工具脚本补流式 tool_use），离线单测锁住
//      （`test/unit/p39-live-real-budget.test.js`）。脚本自己也按这份额度发请求，
//      不在脚本里另写一个数字。
//   2. **显式打开**（liveOptIn）：真调模型的脚本要求 `DUMATE_LIVE=1` 才发请求。
//      `run-all --live` 会给 live 子进程带上它；单独跑脚本时不带就只做零计费
//      的检查并明确 skip。这样「不带 --live 一条真实请求都不发」不止靠 run-all
//      的过滤，还多了一道脚本级闸门（离线单测对两者都有断言）。
//
// 脚本自己也要会 skip（直接单跑时一样安全）：见 verify-live-smoke.js /
// verify-web-gateway-live.js / verify-ccswitch.js / verify-web-gateway-tools-live.js
// 的 SKIP 出口。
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
  // P39：从写死 9080 改成跟随 DUMATE2API_PORT（只是换端口跑时不必再改文件），
  // 默认仍是 9080，行为与端口统一后的默认值一致。
  'verify-ccswitch.js': { label: '网关', portEnv: 'DUMATE2API_PORT', defaultPort: 9080 },
  'verify-live-smoke.js': { label: '网关', portEnv: 'DUMATE2API_PORT', defaultPort: 9080 },
  // 9084 遗留多网关有自己的端口：独立探，不和 9080 绑在一起——
  // 只有 9084 在跑时（或只有 9080 在跑时）另一边记 skip，不互相拖累。
  'verify-web-gateway-live.js': {
    label: '遗留多网关', portEnv: 'DUMATE_WEB_GATEWAY_PORT', defaultPort: 9084,
    hostEnv: 'DUMATE_WEB_GATEWAY_HOST',
  },
  // P39：9084 的真实工具调用往返（会消耗积分，默认只 skip）
  'verify-web-gateway-tools-live.js': {
    label: '遗留多网关', portEnv: 'DUMATE_WEB_GATEWAY_PORT', defaultPort: 9084,
    hostEnv: 'DUMATE_WEB_GATEWAY_HOST',
  },
};

// 真调模型的脚本 → 该脚本最多发几次真实请求（P39 硬性预算，P41 扩到 5）。
// 零计费脚本（verify-live-smoke / verify-web-gateway-live）刻意不登记：
// 它们一条真实请求都不发，登记成 0 只会让人以为「额度被占了」。
// 合计上限 5 由 REAL_REQUEST_BUDGET_TOTAL 表达，离线单测断言两者一致。
const REAL_REQUEST_BUDGET = {
  'verify-ccswitch.js': 3,
  'verify-web-gateway-tools-live.js': 2,
};
const REAL_REQUEST_BUDGET_TOTAL = 5;

function batchBudget() {
  const per = { ...REAL_REQUEST_BUDGET };
  const sum = Object.values(per).reduce((a, b) => a + b, 0);
  return { per, sum, total: REAL_REQUEST_BUDGET_TOTAL };
}

// 真调模型的显式开关。写法照 P38 的白名单口径：只有真值写法算开，
// 未设置 / 空 / 任意非法值一律关（写错不会反而开始花积分）。
function liveOptIn(env = process.env) {
  const v = String(env.DUMATE_LIVE == null ? '' : env.DUMATE_LIVE).trim().toLowerCase();
  return v === '1' || v === 'on' || v === 'true' || v === 'yes';
}

/**
 * run-all 选择要跑的 verify 脚本（纯函数，离线单测直接调）。
 * 不带 withLive 时**所有 live 脚本都不在集合里**——这就是「默认一条真实请求都不发」
 * 的第一道闸（第二道是脚本自己的 liveOptIn）。
 */
function selectVerifyScripts(files, opts = {}) {
  const withLive = opts.withLive === true;
  const only = String(opts.only || '');
  return (Array.isArray(files) ? files : [])
    .filter((f) => /^verify-.*\.js$/.test(String(f)))
    .filter((f) => (withLive ? true : !LIVE_TARGETS[f]))
    .filter((f) => !only || String(f).includes(only))
    .sort();
}

/** 解析某个 live 脚本的目标；非 live 脚本返回 null */
function liveTarget(script, env = process.env) {
  const t = LIVE_TARGETS[script];
  if (!t) return null;
  const port = t.portEnv ? Number(env[t.portEnv] || t.defaultPort) : t.port;
  // 带 portEnv 的脚本会读自己的 host env（网关是 DUMATE2API_HOST，
  // 9084 是 DUMATE_WEB_GATEWAY_HOST）；固定端口的脚本写死 127.0.0.1。
  const host = (t.hostEnv && env[t.hostEnv])
    || (t.portEnv && env.DUMATE2API_HOST)
    || '127.0.0.1';
  return { port, host, label: `${t.label} ${host}:${port}` };
}

module.exports = {
  LIVE_TARGETS,
  liveTarget,
  isPortOpen,
  liveOptIn,
  selectVerifyScripts,
  REAL_REQUEST_BUDGET,
  REAL_REQUEST_BUDGET_TOTAL,
  batchBudget,
};
