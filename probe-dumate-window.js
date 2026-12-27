// probe-dumate-window.js - P2-6「交互窗口节流」真机探针（一次性，2026-12-27）
//
// 目的：测出搭子上游（dumate-svc /gateway/apis/v1）对**同一账号**的交互节流语义。
// 只观测、不实现，不喂池（不 markSuccess/markFailure），不写生产 data/。
//
// 四条要回答的问题（见 docs/LANDING-2026-12-27-P31.md）：
//   1) 窗口多久：一次成功请求之后，隔多久才能再发一次成功请求；
//   2) 按账号还是按会话：窗口内换 X-Dumate-Session-Id 能否豁免；
//   3) 豁免面：换模型（model-text → glm-5）、换端点（GET /models）是否同窗；
//   4) 请求间隔里的 429 带哪些头（guard-retry-after-ms 数值），据此判断
//      上游自己认为要等多久，和我们本地软冷却（5min 起）的关系。
//
// 硬约束（本脚本内置）：
//   - 总请求数硬上限（默认 20），超了直接停；
//   - 每个 chat 请求都是最小请求：prompt "hi"、max_tokens=1；次轮/长 prompt 轮
//     才用流式、max_tokens=64、~1500 token 输入（都为了排除混淆项）；
//   - 输出 JSON 里**只有时间线/状态码/白名单响应头/脱敏后的响应体**，
//     cookie / token / uid / accountId / deviceId / 会话 id 一律不落盘；
//   - 用临时数据目录（只含 web-accounts.json 的副本）跑，不碰生产 pool-state。
//
// 用法：
//   node probe-dumate-window.js --data-dir /tmp/p31probe --out /tmp/p31-timeline.json
//   node probe-dumate-window.js --help
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

function parseArgs(argv) {
  const out = { account: 1, peer: 2, maxRequests: 20, out: '' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--data-dir') out.dataDir = argv[++i];
    else if (a === '--account') out.account = Number(argv[++i]);
    else if (a === '--peer') out.peer = Number(argv[++i]);
    else if (a === '--max-requests') out.maxRequests = Number(argv[++i]);
    else if (a === '--plan') out.plan = argv[++i];
    else if (a === '--out') out.out = argv[++i];
  }
  return out;
}

const ARGS = parseArgs(process.argv);

if (ARGS.help || !ARGS.dataDir) {
  console.log(`P2-6 交互窗口探针

  --data-dir <dir>     含 web-accounts.json 的数据目录（建议用 /tmp 下的副本）
  --account <id>       主测账号 id（默认 1）
  --peer <id>          对照/并发账号 id（默认 2）
  --max-requests <n>   总请求硬上限（默认 20）
  --out <file>         时间线 JSON 输出路径
  --dry-run            只取 token + 读余额，不发任何 chat 请求
  --plan full|round2|long
                       full=首轮窗口/会话/模型/并发（默认）；round2=补充流式与突发；
                       long=~1500 token 长输入、间隔 8s 的两发

不写生产 data/：本脚本要求 --data-dir 显式给出，并把 DUMATE_ADMIN_DATA /
DUMATE_POOL_STATE 都指到该目录（pool-state 由新文件生成，不读写生产状态）。
`);
  process.exit(ARGS.help ? 0 : 2);
}

// 必须在 require 业务模块**之前**改数据目录：accounts.js / pool.js 在模块
// 加载时定值。
process.env.DUMATE_ADMIN_DATA = path.resolve(ARGS.dataDir);
process.env.DUMATE_POOL_STATE = path.resolve(ARGS.dataDir, 'pool-state.probe.json');

const webPool = require('./src/web-pool');
const accounts = require('./src/accounts');
const web = require('./src/dumate-web');
const { dumateChatHeaders, accountIdOf, clientShape } = require('./src/client-shape');
const { parseRetryAfterMs } = require('./src/retry-after');

const GATEWAY_HOST = webPool.GATEWAY_HOST;
const GATEWAY_PREFIX = webPool.GATEWAY_PREFIX;

const T0 = Date.now();
const RECORDS = [];
const SECRETS = [];
let chatRequests = 0;

// 上游可能用 HTTP 429，也可能用 HTTP 200 + 业务错误体表达同一件事
// （`fallback-web.statusFromBodyError` 就是为后者写的）。两者都算「被限」。
function isLimited(row) {
  if (!row) return false;
  if (row.status === 429) return true;
  const code = String(row.code == null ? '' : row.code).toLowerCase();
  const msg = String(row.message || '').toLowerCase();
  return code.includes('rate_limit') || /rate.?limit|too many request/.test(msg);
}

function isAccepted(row) {
  return !!row && row.status >= 200 && row.status < 300 && !isLimited(row);
}

function nowIso(ms) { return new Date(ms).toISOString(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, Math.max(0, ms))); }

function record(o) {
  const row = { at_ms: Date.now() - T0, at_iso: nowIso(Date.now()), ...o };
  RECORDS.push(row);
  const tag = o.kind === 'http'
    ? `${o.label} ${o.status} ${o.dur_ms}ms${o.code ? ` code=${o.code}` : ''}`
    : `${o.kind}${o.note ? ` ${o.note}` : ''}`;
  console.log(`[${row.at_ms}] ${tag}`);
}

function addSecret(v) {
  const s = String(v == null ? '' : v).trim();
  if (s.length >= 4) SECRETS.push(s);
}

/** 把响应体里的身份/凭证类子串抹掉，只留协议字段 */
function scrub(text) {
  let s = String(text == null ? '' : text);
  for (const sec of SECRETS) s = s.split(sec).join('[redacted]');
  // 兜底：UUID / 40+ 长的十六进制或 base64ish 串（cookie、token 形态）
  s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[uuid]');
  s = s.replace(/[A-Za-z0-9_\-+/=]{40,}/g, '[long]');
  if (s.length > 800) s = s.slice(0, 800) + '…';
  return s;
}

const HEADER_ALLOW = /^(content-type|guard-retry-after-ms|retry-after|x-dumate-cooldown-ms|x-dumate-gw-realmodel|x-dumate-rate-limit-source|x-dumate-ratelimit|ratelimit|x-bce-ratelimit|x-ratelimit)/i;

/** 响应头白名单：只保留节流语义相关的，绝不回传 set-cookie / request-id 等 */
function pickHeaders(headers) {
  const out = {};
  for (const k of Object.keys(headers || {})) {
    if (!HEADER_ALLOW.test(k)) continue;
    const v = headers[k];
    out[k] = Array.isArray(v) ? v.map(scrub) : scrub(v);
  }
  return out;
}

function httpJSON(o) {
  return new Promise((resolve) => {
    const payload = o.body === undefined ? null : JSON.stringify(o.body);
    const headers = { ...o.headers };
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload);
    const started = Date.now();
    const req = https.request({
      hostname: GATEWAY_HOST,
      path: GATEWAY_PREFIX + o.path,
      method: o.method || 'POST',
      timeout: o.timeout || 90000,
      headers,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, text,
        dur_ms: Date.now() - started,
      }));
    });
    req.on('error', (e) => resolve({
      status: 0, headers: null, text: e.message, dur_ms: Date.now() - started,
    }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, headers: null, text: 'timeout', dur_ms: Date.now() - started });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

/** SSE 响应摘要：事件数、最后一帧的 usage/finish_reason、是否出现错误事件 */
function summarizeSse(text) {
  const out = { sse: true, events: 0 };
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let j = null;
    try { j = JSON.parse(payload); } catch (e) { continue; }
    out.events++;
    if (j.usage) {
      out.usage = {
        prompt: j.usage.prompt_tokens,
        completion: j.usage.completion_tokens,
        total: j.usage.total_tokens,
      };
    }
    if (j.model) out.body_model = j.model;
    const ch = j.choices && j.choices[0];
    if (ch && ch.finish_reason) out.finish_reason = ch.finish_reason;
    const err = j.error || (j.code !== undefined ? j : null);
    if (err) {
      out.code = j.code !== undefined ? j.code : (j.error && j.error.code) || null;
      out.message = scrub((err.message) || JSON.stringify(err)).slice(0, 300);
    }
  }
  if (!out.events) out.text_head = scrub(text).slice(0, 200);
  return out;
}

/** 从响应里抽最小可观测集：状态码 + 节流头 + usage/错误码 */
function summarize(r) {
  const ctype = String((r.headers && r.headers['content-type']) || '');
  if (/text\/event-stream/i.test(ctype)) {
    return {
      ...summarizeSse(r.text),
      status: r.status, dur_ms: r.dur_ms,
      retry_after_ms: parseRetryAfterMs(r.headers || {}) || null,
      headers: pickHeaders(r.headers),
    };
  }
  let json = null;
  try { json = JSON.parse(r.text); } catch (e) { json = null; }
  const retryAfterMs = parseRetryAfterMs(r.headers || {});
  const out = {
    status: r.status,
    dur_ms: r.dur_ms,
    retry_after_ms: retryAfterMs || null,
    headers: pickHeaders(r.headers),
  };
  if (r.status === 0) {
    out.transport_error = scrub(r.text);
    return out;
  }
  if (json && typeof json === 'object') {
    const err = json.error && typeof json.error === 'object' ? json.error : null;
    out.code = json.code !== undefined ? json.code : (err && err.code) || null;
    out.message = scrub(json.message || (err && err.message) || '').slice(0, 300) || null;
    if (json.usage) {
      out.usage = {
        prompt: json.usage.prompt_tokens,
        completion: json.usage.completion_tokens,
        total: json.usage.total_tokens,
      };
    }
    out.body_model = json.model || null;
    out.finish_reason = json.choices && json.choices[0] && json.choices[0].finish_reason || null;
  } else {
    // 非 JSON：只留前 300 字符（HTML 登录页/纯文本错误也能看出形）
    out.text = scrub(r.text).slice(0, 300);
  }
  return out;
}

async function chat({ label, account, token, model, sessionLabel, stream = false, maxTokens = 1, prompt = 'hi' }) {
  if (chatRequests >= ARGS.maxRequests) {
    record({ kind: 'guard', note: `达到请求硬上限 ${ARGS.maxRequests}，停止` });
    throw new Error('request budget exhausted');
  }
  chatRequests++;
  const sessionKey = sessionLabel ? `p31-${sessionLabel}` : '';
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    ...dumateChatHeaders(account, { sessionKey }),
  };
  const r = await httpJSON({
    path: '/chat/completions',
    method: 'POST',
    headers,
    body: {
      model, stream, max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }],
    },
  });
  const row = {
    kind: 'http', label, endpoint: 'chat/completions',
    model, session: sessionLabel || null, stream, max_tokens: maxTokens,
    prompt_chars: prompt.length,
    shape: clientShape(),
    header_names: Object.keys(headers).filter((k) => k !== 'Authorization'),
    ...summarize(r),
  };
  record(row);
  return row;
}

async function getModels({ label, account, token }) {
  if (chatRequests >= ARGS.maxRequests) {
    record({ kind: 'guard', note: `达到请求硬上限 ${ARGS.maxRequests}，停止` });
    throw new Error('request budget exhausted');
  }
  chatRequests++;
  const r = await httpJSON({
    path: '/models',
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...dumateChatHeaders(account, {}) },
  });
  const row = { kind: 'http', label, endpoint: 'models', shape: clientShape(), ...summarize(r) };
  delete row.usage;
  record(row);
  return row;
}

async function balance(account, note) {
  try {
    const ag = web.agentFor(account);
    const r = await web.api.quotaOverview(account.cookie, { agent: ag });
    record({ kind: 'balance', note, ok: r.ok, left: r.ok ? r.left : null, error: r.ok ? null : scrub(r.error || '') });
    return r.ok ? r.left : null;
  } catch (e) {
    record({ kind: 'balance', note, ok: false, error: scrub(e.message) });
    return null;
  }
}

async function sleepUntil(absMs, label) {
  const wait = absMs - Date.now();
  if (wait > 0) {
    record({ kind: 'wait', note: `${label}：等待 ${Math.round(wait / 100) / 10}s` });
    await sleep(wait);
  }
}

function writeReport() {
  const report = {
    generated_at: nowIso(Date.now()),
    duration_ms: Date.now() - T0,
    chat_requests: chatRequests,
    records: RECORDS,
  };
  if (ARGS.out) {
    fs.writeFileSync(ARGS.out, JSON.stringify(report, null, 2), { encoding: 'utf8', mode: 0o600 });
    console.log(`\n时间线已写入 ${ARGS.out}（已脱敏）`);
  }
}

function accountById(id) {
  const a = accounts.load().accounts.find((x) => Number(x.id) === Number(id));
  if (!a) throw new Error(`账号 ${id} 不存在于 ${process.env.DUMATE_ADMIN_DATA}`);
  return a;
}

// 补充轮：首轮（非流式 1-token）完全没吃到 429，需要排除「只有流式/更长回答
// 才计窗口」和「短时间计数阈值」两个混淆项。仍然只发最小请求。
async function runRound2() {
  const accA = accountById(ARGS.account);
  addSecret(accA.cookie); addSecret(accA.uid); addSecret(accA.deviceId);
  try { addSecret(accountIdOf(accA)); } catch (e) { /* ignore */ }
  record({
    kind: 'env', plan: 'round2',
    data_dir: process.env.DUMATE_ADMIN_DATA,
    gateway: GATEWAY_HOST + GATEWAY_PREFIX,
    shape: clientShape(), max_requests: ARGS.maxRequests, node: process.version,
  });
  const tA = await webPool.getToken(accA);
  if (!tA.ok) { record({ kind: 'fatal', error: scrub(tA.error) }); throw new Error('token failed'); }
  addSecret(tA.token);
  record({ kind: 'token', note: '账号 A 取 token 成功' });
  const bal0 = await balance(accA, 'round2 余额（前）');

  // 流式串行：间隔 8s，同会话
  const t1 = Date.now();
  await chat({ label: 'r2#1 流式 预热', account: accA, token: tA.token, model: 'model-text', sessionLabel: 'sa', stream: true });
  await sleepUntil(t1 + 8000, 'r2#2 流式 +8s');
  await chat({ label: 'r2#2 流式 同会话 +8s', account: accA, token: tA.token, model: 'model-text', sessionLabel: 'sa', stream: true });
  await sleepUntil(t1 + 16000, 'r2#3 非流式 64tok');
  await chat({ label: 'r2#3 非流式 max_tokens=64', account: accA, token: tA.token, model: 'model-text', sessionLabel: 'sa', maxTokens: 64 });

  // 突发：4 发同时发出（2 流式 + 2 非流式，各用不同会话）
  record({ kind: 'burst', note: '4 发同时发出（同账号）' });
  const tb = Date.now();
  await Promise.all([
    chat({ label: 'r2#4 突发流式 s1', account: accA, token: tA.token, model: 'model-text', sessionLabel: 's1', stream: true }),
    chat({ label: 'r2#5 突发流式 s2', account: accA, token: tA.token, model: 'model-text', sessionLabel: 's2', stream: true }),
    chat({ label: 'r2#6 突发非流式 s3', account: accA, token: tA.token, model: 'model-text', sessionLabel: 's3' }),
    chat({ label: 'r2#7 突发非流式 s4', account: accA, token: tA.token, model: 'model-text', sessionLabel: 's4' }),
  ]);
  record({ kind: 'burst_summary', burst_dur_ms: Date.now() - tb });

  const bal1 = await balance(accA, 'round2 余额（后）');
  record({
    kind: 'cost',
    balance_before: bal0, balance_after: bal1,
    delta: (bal0 != null && bal1 != null) ? Math.round((bal0 - bal1) * 1e4) / 1e4 : null,
    chat_requests: chatRequests,
  });
  writeReport();
  console.log(`总计请求 ${chatRequests} 次`);
}

// 长 prompt 轮：真实客户端一回合会带大幅 system/history。若窗口只对「有量」的
// 回合生效，短 prompt 探针会漏掉它。1500 个 `a ` ≈ 1500 token（见
// probe-qianfan-caps.js 的载荷系数教训）。
async function runLongPrompt() {
  const accA = accountById(ARGS.account);
  addSecret(accA.cookie); addSecret(accA.uid); addSecret(accA.deviceId);
  try { addSecret(accountIdOf(accA)); } catch (e) { /* ignore */ }
  record({ kind: 'env', plan: 'long', data_dir: process.env.DUMATE_ADMIN_DATA, gateway: GATEWAY_HOST + GATEWAY_PREFIX, shape: clientShape() });
  const tA = await webPool.getToken(accA);
  if (!tA.ok) { record({ kind: 'fatal', error: scrub(tA.error) }); throw new Error('token failed'); }
  addSecret(tA.token);
  const bal0 = await balance(accA, 'long 余额（前）');
  const prompt = 'a '.repeat(1500).trim();
  const t1 = Date.now();
  await chat({ label: 'long#1 流式 1500tok', account: accA, token: tA.token, model: 'model-text', sessionLabel: 'la', stream: true, prompt });
  await sleepUntil(t1 + 8000, 'long#2 流式 +8s');
  await chat({ label: 'long#2 流式 1500tok +8s', account: accA, token: tA.token, model: 'model-text', sessionLabel: 'la', stream: true, prompt });
  const bal1 = await balance(accA, 'long 余额（后）');
  record({ kind: 'cost', balance_before: bal0, balance_after: bal1, delta: (bal0 != null && bal1 != null) ? Math.round((bal0 - bal1) * 1e4) / 1e4 : null, chat_requests: chatRequests });
  writeReport();
  console.log(`总计请求 ${chatRequests} 次`);
}

async function main() {
  if (ARGS.plan === 'round2' && !ARGS.dryRun) return runRound2();
  if (ARGS.plan === 'long' && !ARGS.dryRun) return runLongPrompt();
  // 账号与凭证只在本进程内存里用，绝不写进输出
  const accA = accountById(ARGS.account);
  const accB = accountById(ARGS.peer);
  for (const a of [accA, accB]) {
    addSecret(a.cookie); addSecret(a.uid); addSecret(a.deviceId);
    try { addSecret(accountIdOf(a)); } catch (e) { /* ignore */ }
  }

  record({
    kind: 'env',
    data_dir: process.env.DUMATE_ADMIN_DATA,
    gateway: GATEWAY_HOST + GATEWAY_PREFIX,
    shape: clientShape(),
    accounts: [Number(accA.id), Number(accB.id)],
    max_requests: ARGS.maxRequests,
    node: process.version,
  });

  const tA = await webPool.getToken(accA);
  if (!tA.ok) {
    record({ kind: 'fatal', note: '取 token 失败', error: scrub(tA.error) });
    throw new Error('token A failed');
  }
  addSecret(tA.token);
  record({ kind: 'token', note: '账号 A 取 token 成功' });

  const bal0 = await balance(accA, 'phase0 账号 A 余额（前）');

  if (ARGS.dryRun) {
    record({ kind: 'dry_run', note: '凭证与余额可用；未发 chat 请求' });
    writeReport();
    return;
  }

  // ── Phase 1：窗口长度 ───────────────────────────────────────────────────
  // t0 打一发成功请求，随后按递增间隔再打，第一次 200 即恢复点。
  const t0 = Date.now();
  const firstAttempts = [0, 8000, 35000, 95000, 185000, 305000];
  let lastSuccessAt = null;
  let recoveredMs = null;
  for (let i = 0; i < firstAttempts.length; i++) {
    await sleepUntil(t0 + firstAttempts[i], `phase1 第 ${i + 1} 发`);
    const row = await chat({
      label: `phase1#${i + 1}+${firstAttempts[i] / 1000}s`, account: accA, token: tA.token,
      model: 'model-text', sessionLabel: 'a',
    });
    if (isAccepted(row)) {
      lastSuccessAt = Date.now();
      if (i > 0) { recoveredMs = lastSuccessAt - t0; break; }
    } else if (i === 0) {
      record({ kind: 'abort', note: '第一发就非 2xx：账号已处于窗口/异常，phase1 不成立' });
      break;
    }
  }
  record({
    kind: 'phase1_summary',
    window_recovery_ms: recoveredMs,
    note: recoveredMs == null ? '到 305s 仍未恢复' : `第一次非首发成功距 t0 ${recoveredMs}ms`,
  });

  // ── Phase 2：按账号还是按会话 ───────────────────────────────────────────
  // 锚点 = 最后一次成功（若一直没成功，锚点 = t0，此时仍在窗口内）。
  const anchor2 = lastSuccessAt || t0;
  if (lastSuccessAt) {
    await sleepUntil(anchor2 + 6000, 'phase2 同会话');
    await chat({
      label: 'phase2a 同会话(a) +6s', account: accA, token: tA.token,
      model: 'model-text', sessionLabel: 'a',
    });
    await sleepUntil(anchor2 + 16000, 'phase2 新会话');
    await chat({
      label: 'phase2b 新会话(b) +16s', account: accA, token: tA.token,
      model: 'model-text', sessionLabel: 'b',
    });
  } else {
    record({ kind: 'skip', note: 'phase1 无成功锚点，phase2 用 t0 之后 0/8s 的既有 429 观测代替' });
    await sleepUntil(t0 + 20000, 'phase2 新会话（兜底）');
    await chat({
      label: 'phase2b 新会话(c) 兜底', account: accA, token: tA.token,
      model: 'model-text', sessionLabel: 'c',
    });
  }

  // ── Phase 3：换模型 / 换端点 ────────────────────────────────────────────
  // 用刚刚被拒的那个会话 id（b/c）发 glm-5：若仍 429，说明模型不豁免；
  // 若 200，说明模型维度可绕开窗口（会有采购层面的意义）。
  const sessionJustBlocked = lastSuccessAt ? 'b' : 'c';
  const anchor3 = Date.now();
  await sleepUntil(anchor3 + 4000, 'phase3 换模型');
  await chat({
    label: 'phase3a 换模型 glm-5（同被拒会话）', account: accA, token: tA.token,
    model: 'glm-5', sessionLabel: sessionJustBlocked,
  });
  await sleepUntil(anchor3 + 8000, 'phase3 换端点');
  await getModels({ label: 'phase3b GET /models（同账号）', account: accA, token: tA.token });

  // ── Phase 4：同账号并发（换到对照账号，避免被 A 的窗口污染）────────────
  const tB = await webPool.getToken(accB);
  if (!tB.ok) {
    record({ kind: 'skip', note: '对照账号取 token 失败，phase4 跳过', error: scrub(tB.error) });
  } else {
    addSecret(tB.token);
    record({ kind: 'token', note: '账号 B 取 token 成功' });
    // 给 B 一个干净的起点：先确认它此刻不在窗口内
    const bWarm = await chat({
      label: 'phase4a B 预热', account: accB, token: tB.token,
      model: 'model-text', sessionLabel: 'bw',
    });
    if (isAccepted(bWarm)) {
      // 窗口立即验并发：两发同时发出（同账号、不同会话）
      record({ kind: 'concurrent', note: 'B 同账号两发并发发出' });
      const p1 = chat({
        label: 'phase4b B 并发#1', account: accB, token: tB.token,
        model: 'model-text', sessionLabel: 'b1',
      });
      const p2 = chat({
        label: 'phase4c B 并发#2', account: accB, token: tB.token,
        model: 'model-text', sessionLabel: 'b2',
      });
      await Promise.all([p1, p2]);
    } else {
      record({ kind: 'skip', note: 'B 预热非 2xx，并发试验不成立（B 也在窗口/异常里）' });
    }
  }

  const bal1 = await balance(accA, 'phase9 账号 A 余额（后）');
  record({
    kind: 'cost',
    balance_before: bal0,
    balance_after: bal1,
    delta: (bal0 != null && bal1 != null) ? Math.round((bal0 - bal1) * 1e4) / 1e4 : null,
    chat_requests: chatRequests,
  });

  writeReport();
  console.log(`总计 chat/端点请求 ${chatRequests} 次`);
}

main().catch((e) => {
  console.error('探针中止：', e.message);
  try {
    if (ARGS.out) {
      fs.writeFileSync(ARGS.out, JSON.stringify({
        generated_at: nowIso(Date.now()), duration_ms: Date.now() - T0,
        aborted: e.message, chat_requests: chatRequests, records: RECORDS,
      }, null, 2), { encoding: 'utf8', mode: 0o600 });
      console.error(`部分时间线已写入 ${ARGS.out}`);
    }
  } catch (err) { /* ignore */ }
  process.exitCode = 1;
});
