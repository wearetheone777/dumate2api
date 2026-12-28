// probe-qwen38-tools.js - P41 一次性探针：qwen38-flash 到底支不支持 tools？（2026-12-29）
//
// 背景：P39 的 9084 工具往返默认用 `model-text`（Claude Code 实际入口名，工具能力
// 有真机历史），因为 `qwen38-flash` 虽然单价最低（0.1221/0.106 积分每千 token），
// 工具能力却没人验过——不能拿一次珍贵的真实请求去赌。P41 先用**恰好 1 次**最小
// 请求把这件事探清，再决定两条工具断言用哪个模型。
//
// 判据（三选一，如实记录，不猜）：
//   - 200 且 choices[0].message.tool_calls 非空 → **支持**（打印工具名与参数）；
//   - 200 但只回文本（content 非空、无 tool_calls） → **不支持**；
//   - 其它（非 200 / 空正文 / 传输错误） → 如实报错误与响应片段。
//
// 硬约束（本脚本内置）：
//   - **恰好 1 次真实请求**：没有循环、没有重试，成本约 0.01 积分量级；
//   - 临时数据目录 + 临时端口：`--data-dir` 必须显式给出（内含 web-accounts.json
//     的副本），DUMATE_ADMIN_DATA 指过去，pool-state.json / requests.jsonl 全落临时
//     目录，真实 data/ 一个字节不写；DUMATE_AUTOSTART=off 不拉起桌面后端；
//   - 鉴权用临时生成的 DUMATE2API_KEY，不读生产 keys.json；
//   - 输出只含 verdict / 状态码 / 工具名与参数 / usage，不含任何凭证或账号标识。
//
// 用法：
//   mkdir -p /tmp/p41probe && cp data/web-accounts.json /tmp/p41probe/ && chmod 600 /tmp/p41probe/web-accounts.json
//   node probe-qwen38-tools.js --data-dir /tmp/p41probe
//   node probe-qwen38-tools.js --data-dir /tmp/p41probe --model model-text --out /tmp/p41.json
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { startGateway } = require('./test/helpers/start-gateway');

function parseArgs(argv) {
  const out = { model: 'qwen38-flash', out: '' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--data-dir') out.dataDir = argv[++i];
    else if (a === '--model') out.model = String(argv[++i] || out.model);
    else if (a === '--out') out.out = argv[++i];
  }
  return out;
}

const ARGS = parseArgs(process.argv);

if (ARGS.help || !ARGS.dataDir) {
  console.log(`P41 qwen38-flash 工具能力探针（恰好 1 次真实请求）

  --data-dir <dir>   含 web-accounts.json 副本的临时数据目录（建议 /tmp 下）
  --model <name>     被测模型（默认 qwen38-flash）
  --out <file>       把结果 JSON 写到该路径（可选）

输出：verdict = supported | text-only | error，附 status / tool_calls / usage。`);
  process.exit(ARGS.help ? 0 : 2);
}

const DATA_DIR = path.resolve(ARGS.dataDir);
const ACCOUNTS = path.join(DATA_DIR, 'web-accounts.json');
if (!fs.existsSync(ACCOUNTS)) {
  console.error(`--data-dir 下没有 web-accounts.json：${ACCOUNTS}`);
  console.error('先建临时目录并复制一份（不要直接指向仓库 data/）：');
  console.error('  mkdir -p /tmp/p41probe && cp data/web-accounts.json /tmp/p41probe/ && chmod 600 /tmp/p41probe/web-accounts.json');
  process.exit(2);
}

const MODEL = ARGS.model;
const API_KEY = 'p41-probe-' + crypto.randomBytes(8).toString('hex');

// 与 verify-web-gateway-tools-live.js 同一个工具定义（chat 形状）
const TOOLS = [{
  type: 'function',
  function: {
    name: 'get_weather',
    description: '查询指定城市的当前天气（温度与天气现象）。任何天气问题都必须用它。',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string', description: '城市名，例如 北京' } },
      required: ['city'],
    },
  },
}];

function post(port, pathname, body, headers) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const h = Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, headers || {});
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers: h, timeout: 180000 }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* 非 JSON 留 text */ }
        resolve({ status: res.statusCode, text: t, json });
      });
    });
    r.on('timeout', () => r.destroy(new Error('timeout 180000ms')));
    r.on('error', (e) => resolve({ status: 0, text: String((e && e.message) || e), json: null }));
    r.write(data);
    r.end();
  });
}

(async () => {
  const gw = await startGateway({
    script: path.join(__dirname, 'src', 'server.js'),
    role: 'gateway',
    makeEnv: (port) => ({
      ...process.env,
      DUMATE_ADMIN_DATA: DATA_DIR,
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE2API_KEY: API_KEY,
      DUMATE_AUTOSTART: 'off',
      // 云端网页凭证链路（默认值显式写出，免得被本机 env 带偏）
      DUMATE_DUMATE_SOURCE: 'web',
    }),
  });
  if (!gw.up) {
    console.error(`临时网关没起来（${gw.reason || 'unknown'}）——一次真实请求都没发`);
    process.exit(1);
  }

  const requestBody = {
    model: MODEL,
    messages: [
      { role: 'system', content: '你是天气助手。回答天气问题必须调用 get_weather 工具，不要凭记忆回答。' },
      { role: 'user', content: '北京现在天气怎么样？请调用 get_weather 查询。' },
    ],
    tools: TOOLS,
    tool_choice: 'auto',
    max_tokens: 32,
    temperature: 0,
    stream: false,
  };

  let result;
  try {
    // 恰好 1 次真实请求（本脚本没有重试分支）
    const r = await post(gw.port, '/v1/chat/completions', requestBody, {
      Authorization: `Bearer ${API_KEY}`,
    });
    const j = r.json || {};
    const choice = (j.choices || [])[0] || {};
    const msg = choice.message || {};
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const content = typeof msg.content === 'string' ? msg.content : '';
    const usage = j.usage || {};
    if (r.status === 200 && calls.length) {
      result = {
        verdict: 'supported',
        status: r.status,
        model: j.model || MODEL,
        tool_calls: calls.map((tc) => ({
          name: (tc.function && tc.function.name) || '',
          arguments: (tc.function && tc.function.arguments) || '',
        })),
        finish_reason: choice.finish_reason || null,
        usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 },
      };
    } else if (r.status === 200 && content.trim()) {
      result = {
        verdict: 'text-only',
        status: r.status,
        model: j.model || MODEL,
        content_preview: content.slice(0, 120),
        finish_reason: choice.finish_reason || null,
        usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 },
      };
    } else {
      result = {
        verdict: 'error',
        status: r.status,
        body_preview: String(r.text || '').slice(0, 400),
      };
    }
  } finally {
    try { gw.child.kill(); } catch (e) { /* 已退出 */ }
  }

  console.log(JSON.stringify(result, null, 2));
  if (ARGS.out) {
    fs.writeFileSync(path.resolve(ARGS.out), JSON.stringify(result, null, 2) + '\n');
  }
  // supported / text-only 都是有效结论；只有「请求本身没跑成」才用非零退出
  process.exit(result.verdict === 'error' ? 1 : 0);
})().catch((e) => {
  console.error('probe-qwen38-tools 异常：', (e && e.stack) || e);
  process.exit(1);
});
