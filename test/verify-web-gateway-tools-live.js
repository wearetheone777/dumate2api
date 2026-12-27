// test/verify-web-gateway-tools-live.js - 9084 遗留多网关的「真实工具调用往返」（P39）
//
// 为什么单开一条脚本：9084 的 Anthropic 工具链有两处曾经断过——2026-11-04 补了
// 响应侧 `translateStreamToAnthropic` 的 `tool_use` 块，但请求侧
// `anthropicToOpenAI(...)` 一直漏 `{ nativeTools: true }`，tools 被静默降级成
// `[Tool Use: …]` 文本（2026-12-17 才修）。离线单测
// （`test/unit/web-gateway-anthropic-tools.test.js`）只锁到「翻译器怎么翻」，
// **上游真的回不回 tool_calls、整条链路对不对**只有真机发一条带 tools 的请求才知道。
//
// 这条脚本发**恰好 1 次**真实请求（预算登记在 helpers/live-gate.js 的
// REAL_REQUEST_BUDGET，总数封在 3），失败如实红：
//   - 上游回了 tool_call → 网关必须给出 `tool_use` 块 + `stop_reason='tool_use'`；
//   - 上游只回了文本 → 判「工具往返未通」，并说明是上游没给 tool_calls（不是放宽判据）。
//
// 默认不发：要 `DUMATE_LIVE=1`（run-all --live 自动带）+ 9084 在监听。
// 9084 的鉴权是**可选**的：没开鉴权时不带 Key 也能跑；开了又没给 Key 则 skip
// （不是失败——那是环境没配好，不是链路错）。
//
// 模型：默认 `model-text`（deepseek-v4.1-flash-low-latency）——Claude Code 实际
// 使用的入口名，工具能力有真机历史；更便宜的 `qwen38-flash` 没验过工具能力，
// 所以「最便宜」这条留给不带工具的 verify-ccswitch。用 `DUMATE_LIVE_MODEL` 可换。
//
// 用法：
//   DUMATE_LIVE=1 node test/verify-web-gateway-tools-live.js
//   DUMATE_LIVE=1 DUMATE_LIVE_KEY=<key> node test/verify-web-gateway-tools-live.js
//   node test/verify-web-gateway-tools-live.js --port=19084
// 端口：--port > DUMATE_WEB_GATEWAY_PORT > 9084；主机：DUMATE_WEB_GATEWAY_HOST > 127.0.0.1。
'use strict';
const http = require('http');
const path = require('path');
const { isPortOpen, liveOptIn, REAL_REQUEST_BUDGET } = require('./helpers/live-gate');

const SCRIPT = path.basename(__filename);
const BUDGET = REAL_REQUEST_BUDGET[SCRIPT] || 0;
// 输出上限 32（会经网关的预算下限抬高，见 verify-ccswitch.js 文件头同一说明）：
// 一个 tool_use 的名字 + 参数 JSON 远在这个数量级内。
const MAX_TOKENS = 32;
const EXPECTED_SERVICE = require('../src/service-identity').identity('web-gateway').service;

function argValue(name) {
  const pre = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pre));
  return hit ? hit.slice(pre.length) : '';
}

const PORT = Number(argValue('port') || process.env.DUMATE_WEB_GATEWAY_PORT || 9084);
const HOST = process.env.DUMATE_WEB_GATEWAY_HOST || '127.0.0.1';
const KEY = process.env.DUMATE_LIVE_KEY || process.env.DUMATE2API_KEY || '';
const MODEL = process.env.DUMATE_LIVE_MODEL || 'model-text';

function req(method, pathname, body, headers, timeoutMs = 180000) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = Object.assign({}, headers || {});
    if (data !== null) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(data);
    }
    const r = http.request({ host: HOST, port: PORT, path: pathname, method, headers: h, timeout: timeoutMs }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* 非 JSON 留 text */ }
        resolve({ status: res.statusCode, text: t, json });
      });
    });
    r.on('timeout', () => { r.destroy(new Error(`timeout ${timeoutMs}ms`)); });
    r.on('error', (e) => resolve({ status: 0, text: String((e && e.message) || e), json: null }));
    if (data !== null) r.write(data);
    r.end();
  });
}

const results = [];
let skips = 0;
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✔' : '✘'} ${name}${cond ? '' : `  → ${detail || ''}`}`);
}
function skip(name, reason) {
  skips++;
  console.log(`- skip ${name}${reason ? `（${reason}）` : ''}`);
}

// 工具定义：只有一个城市参数，参数 JSON 小、判定简单
const TOOLS = [{
  name: 'get_weather',
  description: '查询指定城市的当前天气（温度与天气现象）。任何天气问题都必须用它。',
  input_schema: {
    type: 'object',
    properties: { city: { type: 'string', description: '城市名，例如 北京' } },
    required: ['city'],
  },
}];

let realRequests = 0;

function summary() {
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed} 项通过${skips ? `，${skips} 项跳过` : ''}，${failed} 项失败`
    + `｜真实请求 ${realRequests} 次（预算 ${BUDGET}）`);
  process.exit(failed ? 1 : 0);
}

(async () => {
  // 0. 端口闸门
  if (!(await isPortOpen(PORT, HOST, 800))) {
    console.log(`SKIP verify-web-gateway-tools-live: 9084 网关 ${HOST}:${PORT} 未监听（起 9084 后再跑，或 --port= 指定端口）`);
    process.exit(0);
  }

  // 1. 零计费：身份（确认对端是 9084 而不是 9080）
  const health = await req('GET', '/health', undefined, undefined, 10000);
  const hj = health.json || {};
  check('GET /health 200 且 identity=web-gateway',
    health.status === 200 && hj.service === EXPECTED_SERVICE && hj.role === 'web-gateway',
    `status=${health.status} service=${hj.service} role=${hj.role}`);

  // 2. 显式打开（run-all --live 自动带 DUMATE_LIVE=1）
  if (!liveOptIn()) {
    skip('真实工具调用往返', '未设 DUMATE_LIVE=1（单独跑要显式开；run-all --live 会自动带上）');
    return summary();
  }
  if (BUDGET < 1) {
    check('预算登记允许 1 次真实请求', false, `REAL_REQUEST_BUDGET['${SCRIPT}']=${BUDGET}`);
    return summary();
  }

  // 3. 恰好 1 次真实请求
  realRequests++;
  const body = {
    model: MODEL,
    max_tokens: MAX_TOKENS,
    stream: false,
    system: '你是天气助手。回答天气问题必须调用 get_weather 工具，不要凭记忆回答。',
    messages: [{ role: 'user', content: '北京现在天气怎么样？请调用 get_weather 查询。' }],
    tools: TOOLS,
    tool_choice: { type: 'auto' },
  };
  const headers = KEY ? { Authorization: `Bearer ${KEY}`, 'anthropic-version': '2023-06-01' } : { 'anthropic-version': '2023-06-01' };
  const r = await req('POST', '/v1/messages', body, headers);

  if (r.status === 401 && !KEY) {
    skip('真实工具调用往返',
      '9084 启用了 Key 鉴权但未提供 DUMATE_LIVE_KEY/DUMATE2API_KEY');
    return summary();
  }

  const j = r.json || {};
  const blocks = Array.isArray(j.content) ? j.content : [];
  const toolUses = blocks.filter((b) => b && b.type === 'tool_use');
  const texts = blocks.filter((b) => b && b.type === 'text').map((b) => String(b.text || ''));
  const downgraded = texts.some((t) => t.includes('[Tool Use:'));
  const usage = j.usage || {};

  check('POST /v1/messages 200 + Anthropic message 形状',
    r.status === 200 && j.type === 'message',
    `status=${r.status} body=${r.text.slice(0, 240)}`);
  check('上游回了 tool_call → 网关翻成 tool_use 块（不是文本降级）',
    toolUses.length > 0 && !downgraded,
    toolUses.length
      ? `downgraded=${downgraded}`
      : `上游没有返回 tool_calls（回了文本）→ 工具往返未通；blocks=${JSON.stringify(blocks).slice(0, 240)}`);
  if (toolUses.length) {
    const tu = toolUses[0];
    check('tool_use 形状：name=get_weather 且 input 是对象',
      tu.name === 'get_weather' && !!tu.input && typeof tu.input === 'object' && !Array.isArray(tu.input),
      `name=${tu.name} input=${JSON.stringify(tu.input).slice(0, 120)}`);
    check('tool_use.id 非空（客户端要靠它回传 tool_result）',
      typeof tu.id === 'string' && tu.id.length > 0, `id=${JSON.stringify(tu.id)}`);
  } else {
    check('tool_use 形状：name=get_weather 且 input 是对象', false, '没有 tool_use 块可断言');
    check('tool_use.id 非空（客户端要靠它回传 tool_result）', false, '没有 tool_use 块可断言');
  }
  check("stop_reason='tool_use'（Claude Code 靠它决定去执行工具）",
    j.stop_reason === 'tool_use',
    `stop_reason=${JSON.stringify(j.stop_reason)}`);
  check('usage.input_tokens > 0', Number(usage.input_tokens) > 0,
    `usage=${JSON.stringify(usage)}`);

  console.log(`\n实际消耗：in/out = ${Number(usage.input_tokens) || 0}/${Number(usage.output_tokens) || 0} tokens`
    + `（模型 ${MODEL}，tool_use ${toolUses.length} 个）`);
  return summary();
})().catch((e) => {
  console.error('verify-web-gateway-tools-live 异常：', (e && e.stack) || e);
  process.exit(1);
});
