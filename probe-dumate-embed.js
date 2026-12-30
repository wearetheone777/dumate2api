// probe-dumate-embed.js - 搭子上游 embeddings / rerank / qianfan-ocr 真机探针（一次性，2026-12-29，P50-G8）
//
// 目的：确认 dumate-svc 的 /gateway/apis/v1 是否真的提供三个能力
// （开源项目 dumate-duanz 声称可用）：
//   - qwen3-embedding-4b  → POST /embeddings   { model, input }
//   - qwen3-reranker-4b   → POST /rerank       { model, query, documents }
//   - qianfan-ocr         → POST /chat/completions（图片输入）
// 只观测、不实现；通了才接。硬预算：**总网关请求 ≤ 4 次**（默认 4）。
//
// 隔离口径（与 P31/P41/P42 一致）：
//   - DUMATE_ADMIN_DATA / DUMATE_POOL_STATE 指到 /tmp 下的账号文件**副本**，
//     真实 data/ 只读一次、零写入；
//   - 只取 token（webPool.getToken）+ 裸 HTTPS，**不喂池**
//     （不调 markSuccess/markFailure），不触发本地冷却/熔断；
//   - 输出 JSON 只留状态码/时延/响应形状/白名单响应头/脱敏摘要；
//     cookie / token / uid / accountId / deviceId 一律不落盘。
//
// 用法：
//   node probe-dumate-embed.js --yes [--out /tmp/p50-g8.json]
//   node probe-dumate-embed.js --yes --accounts=/path/web-accounts.json
//   # P64（2026-12-31）：预算只剩 1~2 次时只补 embeddings（单条 / 批量各一次 run，
//   # 每次 run 只发 1 次模型请求，余额前后差即该次积分）
//   DUMATE_CREDS_KEY_FILE=<真实 .creds.key> \
//     node probe-dumate-embed.js --yes --probes=embeddings --max-requests=1 --out /tmp/single.json
//   DUMATE_CREDS_KEY_FILE=<真实 .creds.key> \
//     node probe-dumate-embed.js --yes --probes=embeddings --embed-input=batch \
//       --max-requests=1 --out /tmp/batch.json
'use strict';

if (!process.argv.includes('--yes')) {
  console.error('拒绝执行：该探针会向搭子上游发真实请求（可能消耗积分）。确认已获授权后加 --yes。');
  process.exit(2);
}

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const https = require('https');

function argValue(flag) {
  // 同时接受 `--out=/tmp/x.json` 与 `--out /tmp/x.json`（2026-12-29 首跑只支持
  // 前者，空格形式被静默忽略、明细 JSON 没落盘；别再犯）。
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === flag) return process.argv[i + 1] || '';
    if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
  }
  return '';
}

// ---- 临时数据目录：复制真实账号文件，真实 data/ 零写入 ----
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p50g8-embed-'));
let SRC_ACCOUNTS = argValue('--accounts') || path.join(__dirname, 'data', 'web-accounts.json');
if (!fs.existsSync(SRC_ACCOUNTS)) {
  const fallback = '/home/zhou/code/claude/demo/dumate2api/data/web-accounts.json';
  if (fs.existsSync(fallback)) SRC_ACCOUNTS = fallback;
}
if (!fs.existsSync(SRC_ACCOUNTS)) {
  console.error('找不到 web-accounts.json（可用 --accounts=<path> 指定）');
  process.exit(1);
}
fs.copyFileSync(SRC_ACCOUNTS, path.join(TMP, 'web-accounts.json'));
try { fs.chmodSync(path.join(TMP, 'web-accounts.json'), 0o600); } catch (e) { /* 尽力 */ }
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');

const webPool = require('./src/web-pool');
const accounts = require('./src/accounts');
const web = require('./src/dumate-web');
const { dumateChatHeaders, accountIdOf } = require('./src/client-shape');

const GATEWAY_HOST = webPool.GATEWAY_HOST;
const GATEWAY_PREFIX = webPool.GATEWAY_PREFIX;
const MAX_REQUESTS = (() => {
  const raw = argValue('--max-requests');
  if (raw === '') return 4;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 4;
})();
const OUT = argValue('--out') || '';
// 探针子集（P64，2026-12-31）：`--probes=embeddings` 只跑 embeddings。
// 默认空 = 全跑（P50 原行为）。存在的理由：悬赏预算只有 1~2 次时，
// GET /models 也占 `--max-requests` 名额，会挤掉真正要测的模型调用。
const PROBES = (argValue('--probes') || '').split(',').map((s) => s.trim()).filter(Boolean);
const wantProbe = (name) => !PROBES.length || PROBES.includes(name);
// 批量 input（P64）：`--embed-input=batch` 改发 `input: string[]`（默认单条 string，
// P50 原行为）。上游对批量条数/响应 data 对齐的实测就靠它。
const EMBED_BATCH = argValue('--embed-input') === 'batch';

const RECORDS = [];
const SECRETS = [];
let gatewayRequests = 0;

function addSecret(v) {
  const s = String(v == null ? '' : v).trim();
  if (s.length >= 6) SECRETS.push(s);
}

function mask(s) {
  const v = String(s || '');
  return v ? `${v.slice(0, 4)}…(${v.length})` : '(空)';
}

function scrub(text) {
  let s = String(text == null ? '' : text);
  for (const sec of SECRETS) s = s.split(sec).join('[redacted]');
  s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[uuid]');
  s = s.replace(/[A-Za-z0-9_\-+/=]{40,}/g, '[long]');
  if (s.length > 1200) s = s.slice(0, 1200) + '…';
  return s;
}

const HEADER_ALLOW = /^(content-type|x-dumate-gw-realmodel|x-ratelimit|x-dumate-rate-limit-source|retry-after|guard-retry-after-ms)/i;
function pickHeaders(headers) {
  const out = {};
  for (const k of Object.keys(headers || {})) {
    if (!HEADER_ALLOW.test(k)) continue;
    out[k] = scrub(headers[k]);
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
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, dur_ms: Date.now() - started }));
    });
    req.on('error', (e) => resolve({ status: 0, headers: null, text: e.message, dur_ms: Date.now() - started }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, headers: null, text: 'timeout', dur_ms: Date.now() - started });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function parseJson(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}

function record(row) {
  RECORDS.push(row);
  const bits = [`${row.label}`, `${row.status}`, `${row.dur_ms}ms`];
  if (row.keys) bits.push(`keys=${row.keys.join(',')}`);
  if (row.error) bits.push(`error=${row.error}`);
  console.log(`[${row.at_ms}] ${bits.join(' ')}`);
}

function atMs() { return Date.now() - T0; }
const T0 = Date.now();

async function callGateway({ label, account, token, method = 'POST', path: p, body }) {
  if (gatewayRequests >= MAX_REQUESTS) {
    record({ kind: 'guard', label, status: 'SKIP', dur_ms: 0, at_ms: atMs(), error: `达到请求硬上限 ${MAX_REQUESTS}` });
    throw new Error('request budget exhausted');
  }
  gatewayRequests++;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    ...dumateChatHeaders(account, {}),
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await httpJSON({ path: p, method, headers, body });
  return { r, headers };
}

function baseRow(label, pathName, r) {
  return {
    kind: 'http', label, endpoint: pathName, status: r.status, dur_ms: r.dur_ms,
    at_ms: atMs(), headers: pickHeaders(r.headers),
  };
}

// ---------- PNG（含 5x7 位图字，用于 OCR 探针） ----------
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (~c) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

const FONT = {
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

function makeTextPng(text, scale = 12, pad = 24) {
  const chars = String(text).toUpperCase().split('');
  const cw = 5 * scale;
  const gap = scale;
  const w = pad * 2 + chars.length * cw + (chars.length - 1) * gap;
  const h = pad * 2 + 7 * scale;
  const raw = Buffer.alloc(h * (1 + w * 3));
  // 白底
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = 255; raw[row + 2 + x * 3] = 255; raw[row + 3 + x * 3] = 255;
    }
  }
  chars.forEach((ch, ci) => {
    const glyph = FONT[ch] || FONT[' '];
    const ox = pad + ci * (cw + gap);
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (glyph[gy][gx] !== '1') continue;
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            const x = ox + gx * scale + sx;
            const y = pad + gy * scale + sy;
            const row = y * (1 + w * 3);
            raw[row + 1 + x * 3] = 0; raw[row + 2 + x * 3] = 0; raw[row + 3 + x * 3] = 0;
          }
        }
      }
    }
  });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return {
    png: Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
    width: w, height: h,
  };
}

async function readBalance(account, note) {
  try {
    const ag = web.agentFor(account);
    const r = await web.api.quotaOverview(account.cookie, { agent: ag });
    const row = { kind: 'balance', label: `balance:${note}`, at_ms: atMs(), ok: !!r.ok, left: r.ok ? r.left : null, error: r.ok ? null : scrub(r.error || '') };
    RECORDS.push(row);
    console.log(`[${row.at_ms}] balance:${note} ${r.ok ? row.left : 'ERR'}`);
    return r.ok ? r.left : null;
  } catch (e) {
    RECORDS.push({ kind: 'balance', label: `balance:${note}`, at_ms: atMs(), ok: false, error: scrub(e.message) });
    return null;
  }
}

(async () => {
  const snap = webPool.snapshot().filter((a) => a.enabled && !a.cooling && !a.disabled);
  if (!snap.length) { console.error('没有可用网页账号'); process.exit(1); }
  const acc = accounts.getRaw(snap[0].id);
  const tok = await webPool.getToken(acc, false);
  if (!tok.ok) { console.error(`取 gateway token 失败: ${scrub(tok.error)}`); process.exit(1); }
  addSecret(tok.token);
  addSecret(acc.cookie);
  addSecret(accountIdOf(acc));
  addSecret(acc.deviceId);
  console.log(`账号 #${acc.id} token=${mask(tok.token)}（其余身份字段不打印）`);
  console.log(`网关：https://${GATEWAY_HOST}${GATEWAY_PREFIX}  请求预算 ${MAX_REQUESTS}\n`);

  const result = { ts: new Date().toISOString(), account_id: acc.id, budget: MAX_REQUESTS, probes: {} };
  const before = await readBalance(acc, 'before');

  // 1) GET /models —— 确认三个候选 id 是否在实时清单里（零积分读）
  if (wantProbe('models')) try {
    const { r } = await callGateway({ label: 'models', account: acc, token: tok.token, method: 'GET', path: '/models' });
    const json = parseJson(r.text);
    const ids = json && Array.isArray(json.data) ? json.data.map((m) => m && (m.id || m.name)).filter(Boolean) : [];
    const row = baseRow('models', 'GET /models', r);
    row.keys = json && typeof json === 'object' ? Object.keys(json) : null;
    row.model_count = ids.length;
    row.candidates = {
      'qwen3-embedding-4b': ids.includes('qwen3-embedding-4b'),
      'qwen3-reranker-4b': ids.includes('qwen3-reranker-4b'),
      'qianfan-ocr': ids.includes('qianfan-ocr'),
    };
    if (!json) row.text = scrub(r.text).slice(0, 300);
    record(row);
    console.log(`  模型清单 ${ids.length} 条；候选 ${JSON.stringify(row.candidates)}`);
    result.probes.models = row;
  } catch (e) {
    result.probes.models = { skipped: true, error: e.message };
  }

  // 2) POST /embeddings
  if (wantProbe('embeddings')) try {
    const body = EMBED_BATCH
      ? {
        model: 'qwen3-embedding-4b',
        input: ['百度搭子 embedding 批量探针（第一条）', 'second item: batch input', '第三条：第三条文本'],
      }
      : { model: 'qwen3-embedding-4b', input: '百度搭子 embedding probe' };
    const { r } = await callGateway({ label: 'embeddings', account: acc, token: tok.token, path: '/embeddings', body });
    const json = parseJson(r.text);
    const row = baseRow('embeddings', 'POST /embeddings', r);
    row.request = {
      model: body.model,
      input_kind: Array.isArray(body.input) ? 'batch' : 'single',
      input_items: Array.isArray(body.input) ? body.input.length : 1,
      input_chars: Array.isArray(body.input)
        ? body.input.map((s) => s.length)
        : body.input.length,
    };
    if (json && typeof json === 'object') {
      row.keys = Object.keys(json);
      const arr = Array.isArray(json.data) ? json.data : (Array.isArray(json.embeddings) ? json.embeddings : null);
      if (arr) {
        row.items = arr.length;
        // data 是否按 input 顺序一一对应（批量行为的核心证据）
        row.item_indices = arr.map((x) => (x && x.index !== undefined ? x.index : null));
        row.item_objects = arr.map((x) => (x && x.object) || null);
        row.dims = arr.map((x) => {
          const v = x && (x.embedding || x.values);
          return Array.isArray(v) ? v.length : null;
        });
        const vec = arr[0] && (arr[0].embedding || arr[0].values);
        if (Array.isArray(vec)) {
          row.dim = vec.length;
          row.head = vec.slice(0, 3).map((n) => Math.round(Number(n) * 1e6) / 1e6);
        }
      }
      if (json.usage) row.usage = json.usage;
      row.model_echo = json.model || null;
      row.code = json.code !== undefined ? json.code : null;
      row.message = json.message ? scrub(json.message).slice(0, 300) : null;
    } else {
      row.text = scrub(r.text).slice(0, 300);
    }
    record(row);
    console.log(`  items=${row.items} dim=${row.dim} head=${JSON.stringify(row.head)} usage=${JSON.stringify(row.usage || null)}`);
    result.probes.embeddings = row;
  } catch (e) {
    result.probes.embeddings = { skipped: true, error: e.message };
  }

  // 3) POST /rerank
  if (wantProbe('rerank')) try {
    const body = {
      model: 'qwen3-reranker-4b',
      query: '法国的首都是哪里？',
      documents: ['巴黎是法国的首都。', '柏林是德国的首都。', '北京是中国的首都。'],
    };
    const { r } = await callGateway({ label: 'rerank', account: acc, token: tok.token, path: '/rerank', body });
    const json = parseJson(r.text);
    const row = baseRow('rerank', 'POST /rerank', r);
    row.request = { model: body.model, query_chars: body.query.length, documents: body.documents.length };
    if (json && typeof json === 'object') {
      row.keys = Object.keys(json);
      const arr = Array.isArray(json.results) ? json.results : (Array.isArray(json.data) ? json.data : null);
      if (arr) {
        row.items = arr.length;
        row.first = arr.slice(0, 3).map((x) => {
          const o = {};
          for (const k of ['index', 'relevance_score', 'score', 'document']) {
            if (x && x[k] !== undefined) o[k] = (k === 'document' ? scrub(String(x[k])).slice(0, 80) : x[k]);
          }
          return o;
        });
      }
      if (json.usage) row.usage = json.usage;
      row.model_echo = json.model || null;
      row.code = json.code !== undefined ? json.code : null;
      row.message = json.message ? scrub(json.message).slice(0, 300) : null;
    } else {
      row.text = scrub(r.text).slice(0, 300);
    }
    record(row);
    console.log(`  items=${row.items} first=${JSON.stringify(row.first)} usage=${JSON.stringify(row.usage || null)}`);
    result.probes.rerank = row;
  } catch (e) {
    result.probes.rerank = { skipped: true, error: e.message };
  }

  // 4) POST /chat/completions with qianfan-ocr + 图片
  if (wantProbe('ocr')) try {
    const img = makeTextPng('HELLO 123');
    result.ocr_image = { width: img.width, height: img.height, bytes: img.png.length, text: 'HELLO 123' };
    const body = {
      model: 'qianfan-ocr',
      max_tokens: 64,
      stream: false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '请提取图片中的文字，只输出文字本身。' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,' + img.png.toString('base64') } },
        ],
      }],
    };
    const { r } = await callGateway({ label: 'ocr', account: acc, token: tok.token, path: '/chat/completions', body });
    const json = parseJson(r.text);
    const row = baseRow('ocr', 'POST /chat/completions', r);
    row.request = { model: body.model, image: `${img.width}x${img.height}` };
    if (json && typeof json === 'object') {
      row.keys = Object.keys(json);
      const ch = json.choices && json.choices[0];
      row.content = ch && ch.message ? scrub(String(ch.message.content || '')).slice(0, 300) : null;
      row.finish_reason = ch ? ch.finish_reason : null;
      if (json.usage) row.usage = json.usage;
      row.model_echo = json.model || null;
      row.code = json.code !== undefined ? json.code : null;
      row.message = json.message ? scrub(json.message).slice(0, 300) : null;
    } else {
      row.text = scrub(r.text).slice(0, 300);
    }
    record(row);
    console.log(`  content=${JSON.stringify(row.content)} finish=${row.finish_reason} usage=${JSON.stringify(row.usage || null)}`);
    result.probes.ocr = row;
  } catch (e) {
    result.probes.ocr = { skipped: true, error: e.message };
  }

  const after = await readBalance(acc, 'after');
  result.balance = { before, after, spent: (before != null && after != null) ? Math.round((before - after) * 1e4) / 1e4 : null };
  result.requests_used = gatewayRequests;

  console.log(`\n网关请求 ${gatewayRequests}/${MAX_REQUESTS}；余额 ${before} → ${after}（差 ${result.balance.spent}）`);
  const verdict = {};
  for (const [k, v] of Object.entries(result.probes)) {
    verdict[k] = v && v.status >= 200 && v.status < 300 ? 'OK' : (v && v.status ? `HTTP ${v.status}` : 'SKIP');
  }
  console.log('结论：', JSON.stringify(verdict));
  result.verdict = verdict;

  if (OUT) {
    fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
    console.log(`已写入 ${OUT}`);
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 尽力 */ }
})().catch((e) => {
  console.error('探针异常：', scrub(e && e.stack || e));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e2) { /* 尽力 */ }
  process.exit(1);
});
