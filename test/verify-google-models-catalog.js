// test/verify-google-models-catalog.js - `/v1beta/models` 接真实清单（P1-4）
//
// 计划文档给这一项定的验收是两句（docs/DEV-PLAN-NEXT-2026-12-23.md:138）：
//   1. 断言 `/v1beta/models` 与 `/v1/models` 的**通道集合**一致；
//   2. 列出来的名字**逐个能打通** `generateContent`（离线 mock 上游，不打真流量）。
//
// 第 2 句才是本项唯一的真坑：Google 的模型名在 URL 路径上，而带通道前缀的名字
// 本身含 `/`（`qwen/pro`、`dm-auto-model/text.L0`）。路径解析正则写成
// `[^/:?]+` 就会把 `models/qwen/pro` 截成 `qwen` → 路由判成 `unknown_channel`
// 400；写成 `[^:?]+`（现网的 `/v1/...` 鉴权预读用的就是这条）才对。
// 所以这里逐个拿列表里返回的名字**原样打回去**，断言不再出现 404 与
// `unknown_channel`——列出的名字必须用得上，否则这份清单比原来那 4 个硬编码
// 更害人（原来只有 4 个坑，现在会有 36 个）。
//
// 打桩 fallback-web（与 verify-server-p0.js 同一手法）：全离线、零真实上游。
// 搭子通道因此"可用"，千问等直连通道没有账号 → 503。503 是**正确答案**
// （路由认出了通道，只是没凭证）；我们要排除的是 400 unknown_channel
// （名字被截断）与 404（路径没匹配上）。
'use strict';
const http = require('http');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');

const ROOT = path.resolve(__dirname, '..');
const PORT = 19911 + (process.pid % 50);
const KEY = 'verify-google-models-key';

process.env.DUMATE2API_PORT = String(PORT);
process.env.DUMATE2API_HOST = '127.0.0.1';
process.env.DUMATE_AUTOSTART = 'off';
process.env.DUMATE_DUMATE_SOURCE = 'web';   // 搭子走网页池（被我们打桩）
process.env.DUMATE2API_KEY = KEY;

const { tmpDir } = require('./helpers/tmpdir');
const DATA = tmpDir('google-models-catalog');
process.env.DUMATE_ADMIN_DATA = DATA;
process.env.DUMATE_POOL_STATE = path.join(DATA, 'pool-state.json');
// 关掉各通道的 autostart 判定干扰：通道清单仍按"有没有账号"决定列不列，
// 这里不指望它们可用，只要求"列出的名字都能被路由认出来"。
for (const k of ['DUMATE_QWENWORK_AUTOSTART', 'DUMATE_TRAEWORK_AUTOSTART', 'DUMATE_QODER_AUTOSTART']) {
  delete process.env[k];
}

// ---------- 打桩 fallback-web：伪上游响应 ----------
// 契约照真实实现（src/fallback-web.js:74-）：返回 `{emitter, done, ready, flush}`。
// server.js 的 forwardWithFallback 拿 `ready.then()` 才 callback(emitter)，
// 并 return `done` 当整体结果——少给任一个就是 500（不是产品缺陷，是桩不对）。
const captured = [];
function fakeUpstream(body) {
  const emitter = new EventEmitter();
  emitter.statusCode = 200;
  emitter.headers = { 'content-type': body && body.stream ? 'text/event-stream' : 'application/json' };
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });
  let flushing = false;
  let ended = false;
  const buffered = [];
  const push = (c) => { if (flushing) emitter.emit('data', c); else buffered.push(c); };
  const end = () => { ended = true; if (flushing) emitter.emit('end'); };
  const flush = () => {
    if (flushing) return;
    flushing = true;
    for (const c of buffered) emitter.emit('data', c);
    buffered.length = 0;
    if (ended) emitter.emit('end');
  };
  const done = new Promise((resolve) => {
    setImmediate(() => {
      resolveReady();
      if (body && body.stream) {
        const frame = (delta, finish) => `data: ${JSON.stringify({
          id: 'chatcmpl-gmc', object: 'chat.completion.chunk', created: 1,
          model: body.model, choices: [{ index: 0, delta, finish_reason: finish || null }],
        })}\n\n`;
        push(frame({ role: 'assistant', content: '' }));
        push(frame({ content: 'gmc-ok' }));
        push(frame({}, 'stop'));
        push('data: [DONE]\n\n');
        end();
        return resolve({ ok: true, status: 200, streamed: true });
      }
      push(JSON.stringify({
        id: 'chatcmpl-gmc', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'gmc-ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      }));
      end();
      resolve({ ok: true, status: 200 });
    });
  });
  return { emitter, done, ready, flush };
}
const fakeFallback = {
  enabled: () => true,
  available: () => true,
  callWebPool: (body) => { captured.push(body); return fakeUpstream(body); },
};
const fallbackPath = require.resolve(path.join(ROOT, 'src/fallback-web.js'));
require.cache[fallbackPath] = new Module(fallbackPath, null);
require.cache[fallbackPath].filename = fallbackPath;
require.cache[fallbackPath].loaded = true;
require.cache[fallbackPath].exports = fakeFallback;

const livecfg = require('../src/livecfg');
livecfg._resetForTest();
require(path.join(ROOT, 'src/server.js'));

// ---------- 请求工具 ----------
function req(method, pathname, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: pathname, method,
      headers: Object.assign({
        Authorization: `Bearer ${KEY}`,
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      }, headers || {}),
    }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t, json: safeJson(t) }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
function safeJson(t) { try { return JSON.parse(t); } catch (e) { return null; } }

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✔' : '✘'} ${name}${cond ? '' : `  → ${detail || ''}`}`);
}

/** 调用名 → 通道（与网关同一判据，用来比对两个清单的通道集合） */
function channelOf(id) {
  try { return require('../src/upstream-router').resolve(id).channel || ''; } catch (e) { return ''; }
}
const uniqSorted = (xs) => [...new Set(xs)].sort();

(async () => {
  // 等网关就绪
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 200));
    up = (await req('GET', '/ping').catch(() => ({ status: 0 }))).status === 200;
  }
  check('临时网关已就绪', up);
  if (!up) { console.log('\n网关未启动，后续断言无意义'); process.exit(1); }

  // ---------- 1. 清单不再是硬编码的 4 个名字 ----------
  const oai = await req('GET', '/v1/models');
  const ggl = await req('GET', '/v1beta/models');
  check('/v1/models 200', oai.status === 200, `实际 ${oai.status}`);
  check('/v1beta/models 200', ggl.status === 200, `实际 ${ggl.status}`);
  const oaiIds = ((oai.json && oai.json.data) || []).map((m) => String(m.id));
  const gglNames = ((ggl.json && ggl.json.models) || []).map((m) => String(m.name));
  check('/v1beta/models 不再是原来那 4 个硬编码名', gglNames.length > 10, `只有 ${gglNames.length} 条`);
  check('清单里有带通道前缀的名字（旧实现一个都不列）',
    gglNames.some((n) => /^models\/[^/]+\/.+/.test(n)), gglNames.slice(0, 5).join(','));
  check('搭子真实后端名在列（旧实现只列 glm-5/model-text + 两个 proxy 别名）',
    gglNames.some((n) => /qwen38-flash|kimi-k31/.test(n)), '');
  check('旧硬编码里的 proxy 别名不再冒充可用模型',
    !gglNames.some((n) => /claude-3-5-sonnet|models\/gpt-4o/.test(n)), gglNames.join(','));

  // ---------- 2. 形状符合 Google Generative Language 约定 ----------
  const models = (ggl.json && ggl.json.models) || [];
  check('每条都是 models/<x> 形状 + displayName + supportedGenerationMethods',
    models.length > 0 && models.every((m) => String(m.name || '').startsWith('models/')
      && typeof m.displayName === 'string' && m.displayName
      && Array.isArray(m.supportedGenerationMethods)
      && m.supportedGenerationMethods.includes('generateContent')
      && m.supportedGenerationMethods.includes('streamGenerateContent')),
    JSON.stringify(models[0] || {}));
  check('model_call_name = name 去掉 models/ 前缀（客户端不必自己拆斜杠）',
    models.every((m) => m.model_call_name === String(m.name).slice('models/'.length)),
    JSON.stringify(models.find((m) => m.model_call_name !== String(m.name).slice(7)) || {}));
  check('owned_by 带出通道归属',
    models.every((m) => typeof m.owned_by === 'string' && m.owned_by), '');
  const gglIds = models.map((m) => String(m.name).slice('models/'.length));
  check('同一通道集合（P1-4 验收句 1）',
    uniqSorted(gglIds.map(channelOf)).join(',') === uniqSorted(oaiIds.map(channelOf)).join(','),
    `google=${uniqSorted(gglIds.map(channelOf))} openai=${uniqSorted(oaiIds.map(channelOf))}`);

  // ---------- 3. 无 chat 语义的伪模型不列进 Google 入口 ----------
  // dumate-points 只有 OpenAI / Anthropic 两个入口有处理器（handlePointsModel），
  // 列在这里等于给客户端一个「选了必失败」的名字。
  check('dumate-points 在 /v1/models 列出（余额读数入口可发现）',
    oaiIds.includes('dumate-points'), oaiIds.join(','));
  check('dumate-points 不在 /v1beta/models（本入口接不住）',
    !gglIds.includes('dumate-points'), gglIds.join(','));

  // ---------- 4. 逐个回环：列出的名字必须能被路由认出来 ----------
  let bad404 = [];
  let badUnknown = [];
  for (const id of gglIds) {
    const r = await req('POST', `/v1beta/models/${id}:generateContent`,
      { contents: [{ parts: [{ text: 'hi' }] }] });
    if (r.status === 404) { bad404.push(id); continue; }
    if (String((r.json && r.json.error && r.json.error.message) || '').includes('unknown_channel')) {
      badUnknown.push(id);
    }
  }
  check('列出的名字没有一个打成 404（路径正则能吃下带斜杠的调用名）',
    bad404.length === 0, bad404.join(','));
  check('列出的名字没有一个被判成 unknown_channel（`qwen/pro` 没被截成 `qwen`）',
    badUnknown.length === 0, badUnknown.join(','));

  // ---------- 5. 带斜杠的名字整段到达上游，不是被截断后的前缀 ----------
  captured.length = 0;
  const one = await req('POST', '/v1beta/models/model-text:generateContent',
    { contents: [{ parts: [{ text: 'hi' }] }] });
  check('搭子名字打通 generateContent（mock 上游 200 + 正文回显）',
    one.status === 200 && /gmc-ok/.test(one.text), `status=${one.status} body=${one.text.slice(0, 160)}`);
  check('上游收到的模型名是 model-text（未被改写）',
    captured.length && captured[captured.length - 1].model === 'model-text',
    JSON.stringify(captured.map((c) => c.model)));

  captured.length = 0;
  const slash = await req('POST', '/v1beta/models/dm-auto-model/text.L0:generateContent',
    { contents: [{ parts: [{ text: 'hi' }] }] });
  check('含斜杠的自动档名整段透传（不是被截成 `dm-auto-model`）',
    captured.length && captured[captured.length - 1].model === 'dm-auto-model/text.L0',
    `status=${slash.status} 送出=${JSON.stringify(captured.map((c) => c.model))}`);

  const qwen = await req('POST', '/v1beta/models/qwen/pro:generateContent',
    { contents: [{ parts: [{ text: 'hi' }] }] });
  const qmsg = String((qwen.json && qwen.json.error && qwen.json.error.message) || '');
  check('千问前缀名路由到 qwenwork 通道（无账号时如实 503，而不是 400 unknown_channel）',
    qwen.status === 503 && /qwenwork/.test(qmsg), `status=${qwen.status} body=${qmsg}`);

  // 百分号编码形态（SDK 常按 URI 规范编码斜杠）
  const enc = await req('POST', '/v1beta/models/qwen%2Fpro:generateContent',
    { contents: [{ parts: [{ text: 'hi' }] }] });
  const encMsg = String((enc.json && enc.json.error && enc.json.error.message) || '');
  check('编码形态 qwen%2Fpro 同样落到 qwenwork（decodeURIComponent 生效）',
    enc.status === 503 && /qwenwork/.test(encMsg), `status=${enc.status} body=${encMsg}`);

  // ---------- 6. hiddenModels 与 key 通道绑定：与 /v1/models 同一口径 ----------
  livecfg.Store({ hiddenModels: ['model-text'] });
  livecfg._resetForTest();
  const ggl2 = await req('GET', '/v1beta/models');
  const oai2 = await req('GET', '/v1/models');
  const ids2 = ((ggl2.json && ggl2.json.models) || []).map((m) => String(m.name).slice(7));
  const oaiIds2 = ((oai2.json && oai2.json.data) || []).map((m) => String(m.id));
  check('hiddenModels 对两个入口一起生效（同一份判据，不是各写一遍）',
    !ids2.includes('model-text') && !oaiIds2.includes('model-text'),
    `google含=${ids2.includes('model-text')} openai含=${oaiIds2.includes('model-text')}`);
  // P3 批 B 项：单模型检索必须与清单同口径——被隐藏的名字单取也 404
  const gHid = await req('GET', '/v1beta/models/model-text');
  const oHid = await req('GET', '/v1/models/model-text');
  check('hiddenModels 对单模型检索同样生效（两个入口都 404）',
    gHid.status === 404 && oHid.status === 404,
    `google=${gHid.status} openai=${oHid.status}`);
  livecfg.Store({ hiddenModels: [] });
  livecfg._resetForTest();

  // ---------- 7. streamGenerateContent 仍走同一条路 ----------
  captured.length = 0;
  const st = await req('POST', '/v1beta/models/model-text:streamGenerateContent',
    { contents: [{ parts: [{ text: 'hi' }] }] });
  check('streamGenerateContent 用同一份清单名可用',
    st.status === 200 && captured.length && st.text.length > 0,
    `status=${st.status} body=${st.text.slice(0, 160)}`);

  // ---------- 7b. P3 批 A/B 项：单模型检索与 :countTokens ----------
  const single = await req('GET', '/v1beta/models/model-text');
  const listed = models.find((m) => m.name === 'models/model-text');
  check('GET /v1beta/models/{name} 200 且与清单同一条',
    single.status === 200 && !!listed && JSON.stringify(single.json) === JSON.stringify(listed),
    `status=${single.status} body=${single.text.slice(0, 160)}`);
  const singleEnc = await req('GET', '/v1beta/models/qwen%2Fpro');
  const listedEnc = models.find((m) => m.name === 'models/qwen/pro');
  check('带斜杠名 %2F 编码的单条检索与清单同一条',
    singleEnc.status === 200 && !!listedEnc && JSON.stringify(singleEnc.json) === JSON.stringify(listedEnc),
    `status=${singleEnc.status} body=${singleEnc.text.slice(0, 160)}`);
  const singlePts = await req('GET', '/v1beta/models/dumate-points');
  check('Google 单条检索不接 dumate-points（与清单一致 404）',
    singlePts.status === 404, `status=${singlePts.status}`);
  const single404 = await req('GET', '/v1beta/models/nope-xyz');
  check('未知 Google 模型 404 NOT_FOUND',
    single404.status === 404 && !!(single404.json && single404.json.error && single404.json.error.status === 'NOT_FOUND'),
    single404.text.slice(0, 120));

  const stripCreated = (m) => { const { created, ...rest } = (m || {}); return JSON.stringify(rest); };
  const oaiSingle = await req('GET', '/v1/models/model-text');
  const oaiListed = ((oai.json && oai.json.data) || []).find((m) => m.id === 'model-text');
  check('GET /v1/models/{id} 200 且与清单同一条（created 以外）',
    oaiSingle.status === 200 && stripCreated(oaiSingle.json) === stripCreated(oaiListed),
    `status=${oaiSingle.status} body=${oaiSingle.text.slice(0, 160)}`);
  const oai404 = await req('GET', '/v1/models/nope-xyz');
  check('未知 OpenAI 模型 404 model_not_found',
    oai404.status === 404 && !!(oai404.json && oai404.json.error && oai404.json.error.code === 'model_not_found'),
    oai404.text.slice(0, 120));

  captured.length = 0;
  const gct = await req('POST', '/v1beta/models/model-text:countTokens',
    { contents: [{ role: 'user', parts: [{ text: 'hello world' }] }] });
  check('POST /v1beta/models/{model}:countTokens 200 且 totalTokens = 7',
    gct.status === 200 && !!(gct.json && gct.json.totalTokens === 7),
    `status=${gct.status} body=${gct.text.slice(0, 120)}`);
  check('countTokens 零上游调用（captured 为空）', captured.length === 0, `captured=${captured.length}`);
  const gctEnc = await req('POST', '/v1beta/models/qwen%2Fpro:countTokens',
    { contents: [{ parts: [{ text: 'hello world' }] }] });
  check('带斜杠名 %2F 编码的 countTokens 也能用',
    gctEnc.status === 200 && !!(gctEnc.json && gctEnc.json.totalTokens === 7), `status=${gctEnc.status}`);

  // 进程必须还活着（本仓惯例：崩掉的改动会让"看起来是 200"骗人）
  const alive = await req('GET', '/ping');
  check('全部请求后网关进程仍存活', alive.status === 200, `实际 ${alive.status}`);

  // ---------- 8. 静态守卫：接线不能被悄悄改回硬编码 ----------
  // HTTP 断言只证明"今天是对的"。有人图快把 handleGoogleModels 改回写死四个名字，
  // 上面的用例会在同一时刻全红——但那需要有人跑它。这条从源码抠判据，
  // 让改动本身在 code review 阶段就撞上（与 duplicated-v1-hint.test.js 同手法）。
  const SRC = require('fs').readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  const gmBody = SRC.match(/async function handleGoogleModels\(req, res\) \{([\s\S]*?\n\})/);
  check('handleGoogleModels 能在源码里定位到（改名会让这条失败并提示同步更新本守卫）',
    !!gmBody, '未找到函数体');
  const body = gmBody ? gmBody[1] : '';
  check('Google 清单走 buildModelRows（与 /v1/models 同一事实源）',
    /await buildModelRows\(/.test(body), body.slice(0, 200));
  check('handleOpenAIModels 同样走 buildModelRows（两份清单不许各写一遍）',
    /async function handleOpenAIModels\(req, res\) \{[\s\S]*?await buildModelRows\(/.test(SRC), '');
  check('Google 入口不再硬编码 models/<x> 字面量',
    !/name:\s*'models\//.test(body), (body.match(/name:\s*'models\/[^']+'/g) || []).join(','));
  // 带斜杠的调用名依赖路径正则**不排除 `/`**。把它改成 `[^/:?]+` 会让
  // `models/qwen/pro` 整个匹配失败 → 掉进 404，而 404 在真实账号存在前
  // 本来就测不到（上面的回环用例此时会全绿，因为拿不到清单）。
  // 所以这条按**字面子串**锁判据（正则字面量在源码里带转义，用字符串比最稳）。
  check('带斜杠调用名的路径正则仍不排除 `/`（改成 [^/:?] 会把 qwen/pro 截断）',
    SRC.includes('([^:?]+):(generateContent|streamGenerateContent)'),
    (SRC.match(/v1beta\\/g) || []).length + ' 处转义形态');
  check('鉴权预读处的同一条判据也未被改窄（模型白名单要认带斜杠的名字）',
    SRC.includes('/^\\/v1beta\\/models\\/([^:?]+):/'), '');

  const retG = SRC.match(/async function handleGoogleRetrieveModel\(req, res, rawName\) \{([\s\S]*?\n\})/);
  check('handleGoogleRetrieveModel 复用 buildModelRows + toGoogleModel',
    !!retG && /await buildModelRows\(/.test(retG[1]) && /toGoogleModel\(hit\)/.test(retG[1]), '');
  const retO = SRC.match(/async function handleOpenAIRetrieveModel\(req, res, rawId\) \{([\s\S]*?\n\})/);
  check('handleOpenAIRetrieveModel 复用 buildModelRows',
    !!retO && /await buildModelRows\(/.test(retO[1]), '');

  const pass = results.filter((x) => x.ok).length;
  console.log(`\n${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });
