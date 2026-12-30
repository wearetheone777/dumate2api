// src/web-gateway.js - 网页凭证模型网关（独立进程，遗留按需入口）
//
// 与 src/server.js 的区别：
//   9080       主网关：五条通道 + 三协议 + Responses；搭子默认也走网页凭证池
//   9084       遗留的网页凭证独立入口：只打云端搭子网关，多账号轮换，
//              不依赖桌面客户端；主网关已承接同链路，按需启动即可
//
// 对外协议为 OpenAI / Anthropic / Google（不含 Responses），
// 与 9080 的同名端点保持一致，客户端换 base_url 即可切换。
// Anthropic 入口自 2026-12-17 起请求侧也显式 nativeTools: true（此前只补了
// 响应侧翻译器，tools 仍被 anthropicToOpenAI 的缺省值降级成文本）。
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const pool = require('./web-pool');
const accounts = require('./accounts');
const keysvc = require('./keys');
const reqlog = require('./reqlog');
const pointsCursor = require('./points-cursor');
const modelmap = require('./modelmap');
const { anthropicToOpenAI, openAIToAnthropic, mapFinishReason } = require('./anthropic');
// Anthropic 错误封套判据与类型映射（与 9080 同一份，P5 批 C 项）
const { anthErrorType, wantsAnthropicErrorShape } = require('./anthropic-error');
const { isAnthropicModelsRequest, toAnthropicModel, anthropicModelErrorBody, sliceAnthropicModels } = require('./anthropic-models');
const { estimateAnthropicTokens } = require('./anthropic-count');
const { googleErrorBody, isGooglePath, gatewayErrorBody, upstreamErrorBody, retryAfterHeaders, rateLimitSourceHeaders } = require('./protocol-error');
// P17-3：2xx 的 JSON 还得**带回答内容载体**才算成功（空对象不是空回答，是上游没给）。
const upstreamShape = require('./upstream-shape');
const traeRuntime = require('./trae-runtime');
const { estimateGoogleTokens, toGoogleModel } = require('./google');
const { resolveMaxTokens } = require('./budget');
// 入站 JSON 统一解析（P1-2）：与 9080 同一份实现（src/inbound-json.js）。
const { parseJsonBody, invalidJsonMessage } = require('./inbound-json');
const { validateAnthropicBody, validateOpenAIBody, validateGoogleBody } = require('./inbound-shape');
const bodyLimit = require('./body-limit');
const { buildKeyUsage } = require('./key-usage');
const { safeWriteHead, safeWrite, safeEnd, startInfoKeepalive, startDeferredInfoKeepalive } = require('./sse-write');

const PORT = parseInt(process.env.DUMATE_WEB_GATEWAY_PORT || '9084', 10);
const HOST = process.env.DUMATE_WEB_GATEWAY_HOST || '127.0.0.1';
// 与 9080 同款开关（P0-1）：DUMATE_REQUIRE_KEY=1 或设置 DUMATE2API_KEY 即启用
const ENV_API_KEY = String(process.env.DUMATE2API_KEY || '').trim();
const REQUIRE_KEY = process.env.DUMATE_REQUIRE_KEY === '1' || !!ENV_API_KEY;
const cors = require('./cors');

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

function sendJSON(res, statusCode, data, extraHeaders) {
  const body = JSON.stringify(data);
  const headers = {
    'Content-Type': 'application/json',
    ...(res._cors || {}),
    ...(extraHeaders || {}),
    'Content-Length': Buffer.byteLength(body),
  };
  if (!safeWriteHead(res, statusCode, headers)) {
    // P63：safeWriteHead 在 headersSent（或连接已结束/已销毁）时静默返回 false。
    // 旧代码在这里直接 return——「头已发但响应没收尾」那一格表现为**连接挂住**，
    // 客户端永远等不到响应结束。9080 的同名函数遇到同样情形会抛
    // ERR_HTTP_HEADERS_SENT，P16-3 已为此加了 safeSendErrorJSON（已发头只 end()
    // 收尾）；这里按同一口径收尾，并留一行日志便于排障。
    // 不补 body：头已发，再写字节等于往流中途插一段 JSON。
    // 当前不可达（P21 查证所有失败出口都在发头之前），这条是给将来新增出口兜底的。
    if (res && res.headersSent && !res.writableEnded && !res.destroyed) {
      log(`sendJSON: headers already sent (status ${statusCode} dropped for ${(res.req && res.req.url) || '?'}), ending response to avoid a hung connection`);
      safeEnd(res);
    }
    return false;
  }
  safeEnd(res, body);
  return true;
}

// 请求体上限（P7-C）：与 9080 同一份实现 src/body-limit.js——非法 env 回落
// 默认（不会 NaN 取消上限）、超限先回 413 再限时排空（DUMATE_BODY_DRAIN_MS）、
// end/error/aborted 三路收尾。原先本地 parseInt 实现遇 'abc' 变 NaN → size > NaN
// 恒 false，上限静默失效。
const MAX_BODY_BYTES = bodyLimit.maxBodyBytes();

function readBody(req) {
  return bodyLimit.readBody(req, { maxBytes: MAX_BODY_BYTES });
}

async function sendBodyTooLarge(res, req, url) {
  // P14-2：与 9080 同一份预算策略（按 Content-Length 剩余量等请求体走完）
  await bodyLimit.waitForTooLargeDrain(req);
  if (req && url && wantsAnthropicErrorShape(req, url)) {
    return sendJSON(res, 413, {
      type: 'error',
      error: { type: anthErrorType(413, 'Request body too large'), message: 'Request body too large' },
    }, { Connection: 'close' });
  }
  if (isGooglePath(url)) return sendJSON(res, 413, googleErrorBody(413, 'Request body too large'), { Connection: 'close' });
  return sendJSON(res, 413, { error: { message: 'Request body too large', type: 'invalid_request_error' } }, { Connection: 'close' });
}

// 网关自身错误的协议封套（P5 批 C 项，与 9080 sendGatewayError 同判据/同形状）：
//   - Anthropic 路径（/messages* 与带 anthropic-version 的 /v1/models*）→
//     { type:'error', error:{ type, message, ...code/extra } }，error.type 走 anthErrorType
//   - 其余路径 → 原 OpenAI 形状 { error:{ message, type, ...code/extra } }（逐字段不变）
function sendProtocolError(req, res, url, status, opts = {}) {
  // 封套判据单一来源：src/protocol-error.js 的 gatewayErrorBody（P7-D，与 9080 共用）。
  const out = gatewayErrorBody(req, url, status, opts);
  return sendJSON(res, out.status, out.body, opts.headers);
}

function sendGoogleError(res, status, message, extraHeaders) {
  return sendJSON(res, status, googleErrorBody(status, message), extraHeaders);
}

// P15-3：上游 HTTP 200 但响应体不是合法 JSON 对象（HTML 拦截页 / 空体 / 截断 JSON）时，
// 绝不能当成功空回答（r.json || {} / sendJSON(200, null)）——客户端会以为模型正常回了空内容。
// 与 9080 非流式路径的 JSON.parse try/catch→502 同口径：统一按 502 上游错误封套（带稳定 code）。
function hasUsableUpstreamJson(r) {
  return !!(r && r.json && typeof r.json === 'object' && !Array.isArray(r.json));
}
function sendUpstreamInvalidJson(req, res, url, r, message) {
  const out = upstreamErrorBody(req, url, 502, message || 'Upstream returned invalid JSON');
  return sendJSON(res, out.status, out.body, retryAfterHeaders(r && r.retryAfterMs));
}

// P17-3：形状不足（2xx 但没有 choices/content/candidates…）单独一条判据——
// 文案要区分「不是 JSON」与「是 JSON 但没有回答」，排障时这两件事完全不同。
function sendUpstreamMissingFields(req, res, url, r) {
  return sendUpstreamInvalidJson(req, res, url, r, upstreamShape.MISSING_FIELDS_MESSAGE);
}

function decodeModelPath(raw) {
  try { return decodeURIComponent(raw); } catch (e) { return null; }
}
function logRequest(req, res, startedAt, info, status, usage, extra) {
  if (res._logged) return;
  res._logged = true;
  // P21-2：客户端主动中断 → 499 + client_cancelled（与 9080 同口径）。
  // 只改写「原本会被记成成功」的；已是 4xx/5xx 的失败保持原样。
  if (req._clientGone && !(Number(status) >= 400)) {
    status = 499;
    extra = { ...(extra || {}), error: 'client_cancelled' };
  }
  const u = usage || { input: 0, output: 0, total: 0 };
  const ts = Date.now();
  reqlog.record({
    ts,
    ms: Date.now() - startedAt,
    path: req._logPath || '',
    model: info.model || '',
    stream: !!info.stream,
    messages: info.messages || 0,
    status: status || 0,
    input_tokens: u.input || 0,
    output_tokens: u.output || 0,
    total_tokens: u.total || 0,
    ip: reqlog.clientIP(req),
    key_id: (req._apiKey && req._apiKey.id) || 0,
    key: (req._apiKey && req._apiKey.name) || '',
    // 区分链路来源：同一个日志文件里要能分辨是本地后端还是网页凭证跑的
    upstream: 'web',
    // 通道：网页凭证走的仍是**搭子**这条上游通道（模型名与计费都是搭子的），
    // 只是凭证来源不同（网页 cookie vs 桌面 auth.json）。所以这里标 dumate，
    // 而不是另立一条通道——另立会把搭子的用量在界面上劈成两半。
    // 与 upstream 字段配合看：channel=dumate + upstream=web = 网页凭证链路
    channel: req._channel || 'dumate',
    account: (extra && extra.account) || '',
    ...(extra || {}),
  });

  // 余额游标：记在响应之后，差值即这条请求的实际扣费（见 points-cursor.js）
  if (status && status < 500 && extra && extra.account) {
    pointsCursor.capture(ts, extra.account);
  }
}

// 云端返回的 usage 字段名与 OpenAI 一致
function pickUsage(u) {
  if (!u || typeof u !== 'object') return { input: 0, output: 0, total: 0 };
  const input = Number(u.prompt_tokens || 0) || 0;
  const output = Number(u.completion_tokens || 0) || 0;
  return { input, output, total: Number(u.total_tokens || 0) || (input + output) };
}

// ==================== OpenAI 兼容 ====================

// 9084 只打云端网关，模型列表用**云端名空间**（cloud_upstream，2026-11-06
// 实测：本地名 glm-5 / model-artifact-validate 在云端一律 404，列出来只会
// 让客户端选中一个必失败的模型）。owned_by 同口径。
// P6-A：与 9080 P4 批同口径——带 anthropic-version 时回 Anthropic Models 形状
// （分页/游标同 src/anthropic-models.js），不带时 OpenAI 形状逐字段不变。
function cloudModelRows(apiKey) {
  const cfg = modelmap.load();
  const created = Math.floor(Date.now() / 1000);
  const upstream = new Set(cfg.cloud_upstream);
  let rows = cfg.cloud_upstream.map((id) => ({
    id,
    object: 'model',
    created,
    owned_by: upstream.has(id) ? 'dumate-web' : 'dumate-web-proxy',
  }));
  // P7-F：与 9080 buildModelRows 的 key 过滤同口径——通道绑定 / model_allowlist /
  // region 三条约束都在清单与单取生效（被禁模型单取回 404，不泄露存在性）。
  if (apiKey) {
    const bound = apiKey.channel || '';
    const allowlist = Array.isArray(apiKey.model_allowlist)
      ? apiKey.model_allowlist.map((x) => String(x).trim()).filter(Boolean) : [];
    const keyRegion = (apiKey.region === 'intl' || apiKey.region === 'cn') ? apiKey.region : '';
    if (bound || allowlist.length || keyRegion) {
      const exactAliases = allowlist.filter((x) => !/[*?]/.test(x));
      rows = rows.filter((m) => {
        if (bound && bound !== 'dumate') return false;
        if (allowlist.length) {
          const direct = keysvc.modelMatches(allowlist, m.id);
          const aliasHit = !direct && exactAliases.some((x) => modelmap.toCloudModel(x) === m.id);
          if (!direct && !aliasHit) return false;
        }
        if (keyRegion === 'intl') return false; // 搭子纯国内，intl key 不可用
        return true;
      });
    }
  }
  return rows;
}

// P7-F：鉴权段取请求模型名（Google 在 URL 路径、其余在 body.model）。
// 只有 key 配了 model_allowlist 时才预读 body 并缓存到 req._rawBody（handler 的
// readBody 直接复用，不二次消费流）；坏 JSON / 过大体返回 null，交给 handler 回 400/413。
async function authModelFor(key, url, req) {
  const gm = url.match(/^\/v1beta\/models\/([^:?]+):/);
  if (gm) {
    try { return decodeURIComponent(gm[1]); } catch (e) { return null; }
  }
  const allow = Array.isArray(key && key.model_allowlist)
    ? key.model_allowlist.map((x) => String(x).trim()).filter(Boolean) : [];
  if (allow.length && req.method === 'POST') {
    const raw = await readBody(req);
    req._rawBody = raw;
    if (raw == null) return null;
    try {
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object' && parsed.model != null) ? String(parsed.model) : null;
    } catch (e) { return null; }
  }
  return null;
}

async function handleOpenAIModels(req, res) {
  const rows = cloudModelRows(req._apiKey || null);
  if (!isAnthropicModelsRequest(req)) {
    return sendJSON(res, 200, { object: 'list', data: rows });
  }
  const sliced = sliceAnthropicModels(req, rows);
  if (sliced.error) return sendJSON(res, 400, anthropicModelErrorBody(400, sliced.error));
  return sendJSON(res, 200, sliced.page);
}

// P6-A：单模型检索（与 /v1/models 同一份 cloudModelRows；双形状同 9080）
async function handleOpenAIRetrieveModel(req, res, rawId) {
  const anth = isAnthropicModelsRequest(req);
  let id;
  try { id = decodeURIComponent(rawId); } catch (e) {
    if (anth) return sendJSON(res, 400, anthropicModelErrorBody(400, '模型 id 的百分号编码不合法'));
    return sendJSON(res, 400, {
      error: { message: '模型 id 的百分号编码不合法', type: 'invalid_request_error', code: 'invalid_model_id' },
    });
  }
  const hit = cloudModelRows(req._apiKey || null).find((m) => String(m.id) === id);
  if (!hit) {
    if (anth) return sendJSON(res, 404, anthropicModelErrorBody(404, 'model: ' + id));
    return sendJSON(res, 404, {
      error: {
        message: "The model '" + id + "' does not exist",
        type: 'invalid_request_error',
        param: 'model',
        code: 'model_not_found',
      },
    });
  }
  return sendJSON(res, 200, anth ? toAnthropicModel(hit) : hit);
}

async function handleOpenAIChat(req, res) {
  const startedAt = Date.now();
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req, '/v1/chat/completions');
  let reqBody;
  const pj = parseJsonBody(bodyStr);
  if (pj.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pj), type: 'invalid_request_error' } });
  }
  reqBody = pj.value;
  const oaiShapeErr = validateOpenAIBody(reqBody);
  if (oaiShapeErr) {
    return sendJSON(res, 400, { error: { message: oaiShapeErr, type: 'invalid_request_error' } });
  }

  const info = reqlog.describeRequest(reqBody);
  req._logPath = '/v1/chat/completions';
  // P21-1：callWithFailover 是**整包缓冲**式上游（timeout 600s），响应头要等上游
  // 返回才发——等待期本可零字节。首帧前用 102 填住（不提交状态码，失败仍回封套）。
  // P22-1：非流式同样整包等待（timeout 300s），静默时长一样长，所以也补 1xx——
  // 走**延迟启动**（默认 3s），快请求一个 1xx 都不发，只有真慢的才吃到保活。
  if (reqBody.stream) startInfoKeepalive(res);
  else startDeferredInfoKeepalive(res);

  // 云端名空间归一（toCloudModel，2026-11-06）：云端只认 cloud_upstream 六个
  // 路由名——glm-5 等本地名在这里会 404，必须先归一。
  reqBody.model = modelmap.toCloudModel(reqBody.model);
  reqBody.max_tokens = resolveMaxTokens(reqBody.max_tokens);

  // **上游永远按非流式调用**：callWithFailover 是整包缓冲（httpsJSON 只解析
  // JSON），客户端要的 stream 由 streamOpenAI 用完整结果改写成 SSE。
  // 把 stream:true 传上去，上游回 SSE 文本 → JSON.parse 失败 → 502
  // upstream_invalid_json（P41 真机复验：流式工具请求踩到，9084 的流式路径
  // 此前一直如此）。所以显式清掉 stream / stream_options。
  const wantStream = !!reqBody.stream;
  const upstreamBody = { ...reqBody, stream: false };
  delete upstreamBody.stream_options;

  const r = await pool.callWithFailover('/chat/completions', 'POST', upstreamBody, {
    timeout: wantStream ? 600000 : 300000,
    key: req._apiKey || null,
  });

  if (!r.ok) {
    // P21-3：埋点状态与响应体同一判据（与 Google 分支 P17-2 同口径）。
    // 池层「账号在途已满 / 出站代理配置错误」会回 status 0，而 0 在本仓管理端
    // 的语义是**客户端中断**（reqlogs 的 err 判据写着 4xx/5xx/0=中断）——照原样
    // 记会让这类上游失败在请求日志里被读成用户取消，同一类失败三种记法。
    const upStatus = Number(r.status) >= 400 && Number(r.status) <= 599 ? Number(r.status) : 502;
    // 429 的来源（issue #35）：池的 failoverSummary 已区分「全池软冷却短路（网关挡的）」
    // 与「所有尝试都吃上游 429」。透传给封套与埋点，客户端与日志能区分是谁限的。
    const rls = (upStatus === 429 && r.rateLimitSource) ? r.rateLimitSource : '';
    logRequest(req, res, startedAt, info, upStatus, null, {
      error: r.error,
      ...(rls ? { rate_limit_source: rls } : {}),
    });
    // P13-2：上游失败封套与 9080 同口径——稳定 code + 429 映射 rate_limit_error
    // 并转出 Retry-After（callWithFailover 已给出 retryAfterMs）。
    const out = upstreamErrorBody(req, req.url, upStatus, r.error, { source: rls });
    if (r.errors) out.body.error.details = r.errors;
    return sendJSON(res, out.status, out.body, { ...retryAfterHeaders(r.retryAfterMs), ...rateLimitSourceHeaders(rls) });
  }

  if (!hasUsableUpstreamJson(r)) {
    logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_invalid_json' });
    return sendUpstreamInvalidJson(req, res, req.url || '/v1/chat/completions', r);
  }
  if (!upstreamShape.usable(r.json)) {
    logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_missing_fields' });
    return sendUpstreamMissingFields(req, res, req.url || '/v1/chat/completions', r);
  }

  if (wantStream) {
    // 上游恒为非流式（见上面的 upstreamBody）：这里把完整结果改写成 SSE，
    // 以便统计 usage——直接透传流拿不到 token 数，而这个网关的价值之一
    // 就是按账号统计用量。
    return streamOpenAI(r, req, res, startedAt, info);
  }

  logRequest(req, res, startedAt, info, 200, pickUsage(r.json && r.json.usage), { account: accounts.displayName(r.account) });
  return sendJSON(res, 200, r.json);
}

// 把云端的非流式响应改写成 SSE（客户端要 stream 但上游按非流式回了）
function streamOpenAI(r, req, res, startedAt, info) {
  const j = r.json || {};
  const choice = (j.choices || [])[0] || {};
  const msg = choice.message || {};

  safeWriteHead(res, 200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    ...(res._cors || {}),
  });

  const id = j.id || ('chatcmpl_' + crypto.randomUUID());
  const created = j.created || Math.floor(Date.now() / 1000);
  const base = { id, object: 'chat.completion.chunk', created, model: j.model || '' };

  const write = (delta, finish = null) => {
    safeWrite(res, `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  };

  write({ role: 'assistant' });
  if (msg.reasoning_content) write({ reasoning_content: msg.reasoning_content });
  if (msg.content) write({ content: msg.content });
  write({}, choice.finish_reason || 'stop');
  if (j.usage) {
    safeWrite(res, `data: ${JSON.stringify({ ...base, choices: [], usage: j.usage })}\n\n`);
  }
  safeWrite(res, 'data: [DONE]\n\n');
  safeEnd(res);
  logRequest(req, res, startedAt, info, 200, pickUsage(j.usage), { account: accounts.displayName(r.account) });
}

// ==================== Anthropic 兼容 ====================

async function handleAnthropicMessages(req, res) {
  const startedAt = Date.now();
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req, '/v1/messages');
  let anthropicReq;
  const pan = parseJsonBody(bodyStr);
  if (pan.err) {
    return sendJSON(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: invalidJsonMessage(pan) } });
  }
  anthropicReq = pan.value;
  const anthShapeErr = validateAnthropicBody(anthropicReq);
  if (anthShapeErr) {
    return sendJSON(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: anthShapeErr } });
  }

  const info = reqlog.describeRequest(anthropicReq);
  req._logPath = '/v1/messages';
  // P21-1：同上（整包缓冲式上游，首帧前静默 = 整个上游时长）
  // P22-1：同 OpenAI 入口——非流式（timeout 300s）也补，延迟窗口起保活。
  if (anthropicReq.stream) startInfoKeepalive(res);
  else startDeferredInfoKeepalive(res);

  // nativeTools: true 必填——缺省 false 会把 tools 丢掉、tool_use/tool_result
  // 降级成 [Tool Use: …] 文本（2026-11-04 只补了响应侧翻译器，请求侧漏了这个参数，
  // 2026-12-17 修正；守卫在 test/unit/web-gateway-anthropic-tools.test.js）。
  const openaiReq = anthropicToOpenAI(anthropicReq, { nativeTools: true });
  // 9084 只有搭子一条通道，没有前缀分流，所以映射在这里补——翻译层已经
  // 不再自己 mapModel（那会让 `traework/xxx` 这类带前缀的名字在 9080
  // 上被提前兜底、前缀丢失）。同文件 OpenAI 路径的映射同一口径。
  // 2026-11-06 改 toCloudModel：9084 打的是云端网关，本地名 glm-5 会 404。
  openaiReq.model = modelmap.toCloudModel(openaiReq.model);
  // **上游永远按非流式调用**（与 OpenAI 路径同一口径）：callWithFailover 是
  // 整包缓冲，客户端要的 stream 由 translateStreamToAnthropic 用完整结果改写
  // 成 SSE。把 stream:true 传上去，上游回 SSE 文本 → 502 upstream_invalid_json
  // （P41 真机复验踩到）。stream_options 对非流式上游无意义，一并去掉。
  openaiReq.stream = false;
  delete openaiReq.stream_options;

  const r = await pool.callWithFailover('/chat/completions', 'POST', openaiReq, {
    timeout: anthropicReq.stream ? 600000 : 300000,
    key: req._apiKey || null,
  });

  if (!r.ok) {
    // P21-3：同 OpenAI 入口——status 0 归一到 502 再写埋点（0 的语义是客户端中断）
    const upStatus = Number(r.status) >= 400 && Number(r.status) <= 599 ? Number(r.status) : 502;
    // 429 的来源（issue #35）：池的 failoverSummary 已区分来源，透传给封套与埋点。
    const rls = (upStatus === 429 && r.rateLimitSource) ? r.rateLimitSource : '';
    logRequest(req, res, startedAt, info, upStatus, null, {
      error: r.error,
      ...(rls ? { rate_limit_source: rls } : {}),
    });
    // 上游失败按状态码映射 error.type（429→rate_limit_error、排队/超时→overloaded_error…），
    // 不再一律 api_error：客户端靠它决定要不要退避重试。P13-2：补稳定 code 与 Retry-After。
    // req.url 在单测直调 handler 时可能缺省，这里按本 handler 的协议兜底。
    const out = upstreamErrorBody(req, req.url || '/v1/messages', upStatus, r.error, { source: rls });
    return sendJSON(res, out.status, out.body, { ...retryAfterHeaders(r.retryAfterMs), ...rateLimitSourceHeaders(rls) });
  }

  if (!hasUsableUpstreamJson(r)) {
    logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_invalid_json' });
    return sendUpstreamInvalidJson(req, res, req.url || '/v1/messages', r);
  }
  if (!upstreamShape.usable(r.json)) {
    logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_missing_fields' });
    return sendUpstreamMissingFields(req, res, req.url || '/v1/messages', r);
  }

  if (anthropicReq.stream) {
    return translateStreamToAnthropic(r, req, res, startedAt, info, anthropicReq.model);
  }

  const anthropicResp = openAIToAnthropic(r.json || {}, anthropicReq.model);
  logRequest(req, res, startedAt, info, 200, pickUsage(r.json && r.json.usage), { account: accounts.displayName(r.account) });
  return sendJSON(res, 200, anthropicResp);
}

// 把云端的非流式结果翻译成 Anthropic 的 SSE 事件序列
function translateStreamToAnthropic(r, req, res, startedAt, info, originalModel) {
  const j = r.json || {};
  const choice = (j.choices || [])[0] || {};
  const msg = choice.message || {};
  const msgId = 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
  const usage = pickUsage(j.usage);

  safeWriteHead(res, 200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    ...(res._cors || {}),
  });
  const send = (event, data) => safeWrite(res, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  send('message_start', {
    type: 'message_start',
    message: {
      id: msgId, type: 'message', role: 'assistant',
      model: originalModel || 'claude-3-5-sonnet-20241022',
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: usage.input, output_tokens: 0 },
    },
  });

  let index = 0;
  // 思维链按 Anthropic 的 thinking 块输出，保持与本地链路一致
  if (msg.reasoning_content) {
    send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } });
    send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: msg.reasoning_content } });
    send('content_block_stop', { type: 'content_block_stop', index });
    index++;
  }

  const text = msg.content || '';
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  // 空正文 + 有工具调用时不发空 text 块（与主网关 translateStreamToAnthropic
  // 同口径：空 text 块会让部分客户端判定「模型只说了句空话」）
  if (text || !toolCalls.length) {
    send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    if (text) {
      send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
    }
    send('content_block_stop', { type: 'content_block_stop', index });
    index++;
  }

  // 工具块：按顺序依次发 start + 完整 input_json_delta + stop。
  // 用 input_json_delta 而不是在 start 里塞 input——前者是各家客户端都吃的
  // 标准形状（与主网关 server.js 的 toolBuf 收尾同一口径）。
  // 9084 的云端调用恒为非流式（callWithFailover 返回完整 JSON），所以这里
  // 拿到的 tool_calls 是完整的，不需要跨帧累积。
  let sentToolUse = false;
  for (const tc of toolCalls) {
    const fn = tc.function || tc;
    if (!fn.name) {
      // 没名字的工具发给客户端只会报 unknown tool，不发——但必须留痕
      console.warn('[web-gateway] 丢弃一个没有名字的工具调用（上游未给 name）');
      continue;
    }
    const args = typeof fn.arguments === 'string' ? fn.arguments : (fn.arguments ? JSON.stringify(fn.arguments) : '{}');
    send('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: {
        type: 'tool_use',
        id: tc.id || ('toolu_' + Math.random().toString(36).slice(2, 10)),
        name: fn.name,
        input: {},
      },
    });
    send('content_block_delta', {
      type: 'content_block_delta',
      index,
      delta: { type: 'input_json_delta', partial_json: args || '{}' },
    });
    send('content_block_stop', { type: 'content_block_stop', index });
    index++;
    sentToolUse = true;
  }

  // stop_reason：有工具调用**必须**是 tool_use，不能照搬上游 finish_reason
  // （上游给 tool_calls 时也可能报 stop，翻译成 end_turn 会让 Claude Code
  // 认为回合正常结束、不去执行工具——主网关 2026-10-03 踩过的同一个坑）
  send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: sentToolUse ? 'tool_use' : mapFinishReason(choice.finish_reason), stop_sequence: null },
    usage: { input_tokens: usage.input, output_tokens: usage.output },
  });
  send('message_stop', { type: 'message_stop' });
  safeEnd(res);

  logRequest(req, res, startedAt, info, 200, usage, { account: accounts.displayName(r.account) });
}

// P6-B：Anthropic count_tokens 本地估算（与 9080 同一份公式，零上游零计费）
async function handleAnthropicCountTokens(req, res) {
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req, '/v1/messages/count_tokens');
  const pc = parseJsonBody(bodyStr);
  if (pc.err) {
    return sendJSON(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: invalidJsonMessage(pc) } });
  }
  const ctShapeErr = validateAnthropicBody(pc.value);
  if (ctShapeErr) {
    return sendJSON(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: ctShapeErr } });
  }
  return sendJSON(res, 200, { type: 'count_tokens_result', input_tokens: estimateAnthropicTokens(pc.value) });
}

// ==================== Google 兼容 ====================

// P6-C：9084 Google 协议面补齐——清单 / 单模型检索 / :countTokens（本地估算零计费）
async function handleGoogleModels(req, res) {
  const rows = cloudModelRows(req._apiKey || null);
  return sendJSON(res, 200, { models: rows.map(toGoogleModel) });
}

async function handleGoogleRetrieveModel(req, res, rawName) {
  const id = decodeModelPath(rawName);
  if (id == null) return sendGoogleError(res, 400, '模型名百分号编码不合法');
  const hit = cloudModelRows(req._apiKey || null).find((m) => String(m.id) === id);
  if (!hit) {
    return sendGoogleError(res, 404, 'models/' + id + ' is not found for API version v1beta, or is not supported for generateContent.');
  }
  return sendJSON(res, 200, toGoogleModel(hit));
}

async function handleGoogleCountTokens(req, res) {
  const bodyStr = await readBody(req);
  if (bodyStr == null) {
    // P14-2：413 + Connection: close 一律先等请求体走完（有预算），否则关连接时
    // 入站缓冲还有未读字节 → 内核 RST → 客户端只看到 ECONNRESET
    await bodyLimit.waitForTooLargeDrain(req);
    return sendGoogleError(res, 413, 'Request body too large', { Connection: 'close' });
  }
  const pg = parseJsonBody(bodyStr, { allowEmpty: true });
  if (pg.err) return sendGoogleError(res, 400, invalidJsonMessage(pg));
  const gctShapeErr = validateGoogleBody(pg.value);
  if (gctShapeErr) return sendGoogleError(res, 400, gctShapeErr);
  return sendJSON(res, 200, { totalTokens: estimateGoogleTokens(pg.value) });
}
function openAIToGoogle(openaiResp, model) {
  const choice = (openaiResp.choices || [])[0] || {};
  const msg = choice.message || {};
  const parts = [];
  if (msg.content) parts.push({ text: msg.content });
  const u = openaiResp.usage || {};
  return {
    candidates: [{
      content: { role: 'model', parts: parts.length ? parts : [{ text: '' }] },
      finishReason: choice.finish_reason === 'length' ? 'MAX_TOKENS' : 'STOP',
      index: 0,
    }],
    usageMetadata: {
      promptTokenCount: u.prompt_tokens || 0,
      candidatesTokenCount: u.completion_tokens || 0,
      totalTokenCount: u.total_tokens || 0,
    },
    modelVersion: model || openaiResp.model || '',
  };
}

function googleToOpenAI(googleReq) {
  const messages = [];
  for (const c of googleReq.contents || []) {
    const role = c.role === 'model' ? 'assistant' : 'user';
    const text = (c.parts || []).map((p) => (typeof p === 'string' ? p : p.text || '')).join('\n');
    if (text) messages.push({ role, content: text });
  }
  const sys = googleReq.systemInstruction && googleReq.systemInstruction.parts
    ? googleReq.systemInstruction.parts.map((p) => p.text || '').join('\n') : '';
  if (sys) messages.unshift({ role: 'system', content: sys });

  return {
    model: modelmap.toCloudModel(googleReq.model),
    messages,
    max_tokens: resolveMaxTokens(
      googleReq.generationConfig && googleReq.generationConfig.maxOutputTokens,
    ),
    temperature: googleReq.generationConfig && googleReq.generationConfig.temperature,
  };
}

async function handleGoogleGenerate(req, res, pathModel, isStream) {
  const startedAt = Date.now();
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req, '/v1beta:generateContent');
  let googleReq;
  const pgg = parseJsonBody(bodyStr);
  if (pgg.err) {
    return sendJSON(res, 400, { error: { code: 400, message: invalidJsonMessage(pgg), status: 'INVALID_ARGUMENT' } });
  }
  googleReq = pgg.value;
  const gShapeErr = validateGoogleBody(googleReq);
  if (gShapeErr) return sendGoogleError(res, 400, gShapeErr);
  googleReq.model = pathModel;
  googleReq.stream = isStream;

  const info = reqlog.describeRequest(googleReq, pathModel);
  req._logPath = '/v1beta:generateContent';
  // P21-1：同上（Google 流式在 9084 也是「上游整包回来后改写成 SSE」）
  // P22-1：非流式同样整包等待（timeout 300s），延迟窗口起保活。
  if (isStream) startInfoKeepalive(res);
  else startDeferredInfoKeepalive(res);

  const r = await pool.callWithFailover('/chat/completions', 'POST', googleToOpenAI(googleReq), {
    timeout: 300000,
    key: req._apiKey || null,
  });

  if (!r.ok) {
    // P17-2：池的 status 理论上恒为 4xx/5xx（网络层失败已映射成 502），但
    // 「上游层给了 0」这种输入不许变成 writeHead(0) —— 那会抛
    // ERR_HTTP_INVALID_STATUS_CODE，响应永远发不出去，客户端拿到空连接
    // （P17 探针实测 8s 超时、0 字节）。0/非法一律按 502 处理。
    const upStatus = Number(r.status) >= 400 && Number(r.status) <= 599 ? Number(r.status) : 502;
    // 429 的来源（issue #35）：池的 failoverSummary 已区分来源，透传给封套与埋点。
    const rls = (upStatus === 429 && r.rateLimitSource) ? r.rateLimitSource : '';
    logRequest(req, res, startedAt, info, upStatus, null, {
      error: r.error,
      ...(rls ? { rate_limit_source: rls } : {}),
    });
    // P13-2：Google 形状不变（error.code 是 HTTP 数值），补 429 的 Retry-After。
    return sendJSON(res, upStatus, googleErrorBody(upStatus, r.error, rls),
      { ...retryAfterHeaders(r.retryAfterMs), ...rateLimitSourceHeaders(rls) });
  }

  if (!hasUsableUpstreamJson(r)) {
    logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_invalid_json' });
    return sendUpstreamInvalidJson(req, res, req.url || '/v1beta/models/m:generateContent', r);
  }
  if (!upstreamShape.usable(r.json)) {
    logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_missing_fields' });
    return sendUpstreamMissingFields(req, res, req.url || '/v1beta/models/m:generateContent', r);
  }

  const j = r.json || {};
  const out = openAIToGoogle(j, pathModel);

  if (isStream) {
    safeWriteHead(res, 200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...(res._cors || {}),
    });
    safeWrite(res, `data: ${JSON.stringify(out)}\n\n`);
    safeEnd(res);
  } else {
    sendJSON(res, 200, out);
  }
  logRequest(req, res, startedAt, info, 200, pickUsage(j.usage), { account: accounts.displayName(r.account) });
}

// ==================== 服务 ====================

const server = http.createServer(async (req, res) => {
  // CORS 白名单判定（fail-closed，见 cors.js）：与 9080 同款
  res._cors = cors.headersFor(req);
  // P21-2：客户端主动断开的判据（口径与 9080 同一份，见 server.js logRequest）
  res.once('close', () => { if (!res.writableEnded) req._clientGone = true; });
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...res._cors,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, anthropic-version, anthropic-beta, x-goog-api-key',
    });
    return safeEnd(res);
  }

  const url = req.url.split('?')[0];
  const startedAt = Date.now();
  const logReject = (status, error) => {
    try {
      req._logPath = url;
      logRequest(req, res, startedAt, { model: '', stream: false, messages: 0 }, status, null, { error });
    } catch (e) { /* 埋点失败不影响响应 */ }
  };

  const fail = (err) => {
    log('Error:', err.message);
    logReject(500, 'internal_error');
    if (!res.headersSent) sendProtocolError(req, res, url, 500, { message: err.message });
    else safeEnd(res);
  };

  try {
    if (url === '/health' || url === '/ping') {
      // 进程身份（2026-11-07 融合项 P1-6）：service 统一成 'dumate2api'——
      // 之前是 'dumate-web-gateway'，四个进程各叫各的，探活判据就没法统一；
      // 入口区分交给 role 字段。全仓没有消费旧值的代码（grep 过），改判据安全。
      const identity = require('./service-identity').identity('web-gateway');
      const poolState = pool.snapshot();
      return sendJSON(res, 200, {
        status: 'ok',
        service: identity.service,
        role: identity.role,
        // 全站暂停状态（P37，与下方暂停闸门同源）：只新增字段，status 仍恒 'ok'
        // ——暂停的可见性靠这个字段，数据面才是 503 service_paused。
        gatewayPaused: traeRuntime.Load().gatewayPaused === true,
        upstream: 'web-credential',
        accounts_total: poolState.length,
        accounts_enabled: poolState.filter((a) => a.enabled).length,
        accounts_ready: poolState.filter((a) => a.enabled && !a.cooling).length,
        accounts: poolState.map((a) => ({
          name: a.name, enabled: a.enabled, cooling: a.cooling,
          token_expires_in_s: a.token_expires_in_s,
        })),
      }, { 'X-Service': identity.service });
    }

    // 全站暂停闸门（P7-D，与 9080 同源）：/health /ping 已在上方早返回；暂停时
    // 在鉴权之前拦下，连 key 都不该被消费/计数。
    if (traeRuntime.Load().gatewayPaused) {
      logReject(503, 'service_paused');
      return sendProtocolError(req, res, url, 503, {
        message: '服务已暂停（管理端 → 运行时开关解除）',
        code: 'service_paused',
      });
    }

    if (REQUIRE_KEY) {
      // 头优先于 query（?key= 是 Google REST 传法）；坏头不回落 query。
      const token = keysvc.tokenFromHeaders(req.headers) || keysvc.tokenFromQuery(req.url);
      let key = keysvc.resolve(token);
      // env 密钥兜底（P0-1）：与登记 key 并联，常时比较
      if (!key && ENV_API_KEY && keysvc.tokenMatches(token, ENV_API_KEY)) {
        key = { id: 0, name: 'env:DUMATE2API_KEY', enabled: true };
      }
      // P7-F：把 9080 的三条 key 约束接进 9084——模型白名单（原始名或别名映射命中）、
      // 通道绑定（9084 只服务搭子通道：POST 模型端点恒 dumate）、区域绑定（intl 不能打
      // 纯国内搭子；GET 清单不传 channel，约束由 cloudModelRows 过滤表达）。
      const authModel = await authModelFor(key, url, req);
      let validateModel = authModel;
      if (authModel && key && Array.isArray(key.model_allowlist) && key.model_allowlist.length) {
        const allow = key.model_allowlist.map((x) => String(x).trim()).filter(Boolean);
        if (allow.length && !keysvc.modelMatches(allow, authModel)) {
          const cm = modelmap.toCloudModel(authModel);
          if (cm && keysvc.modelMatches(allow, cm)) validateModel = cm;
        }
      }
      const isModelPost = req.method === 'POST' && (
        url === '/v1/chat/completions'
        || url === '/v1/messages' || url === '/messages' || url === '/api/v1/messages'
        || url === '/v1/messages/count_tokens' || url === '/messages/count_tokens' || url === '/api/v1/messages/count_tokens'
        || /^\/v1beta\/models\/[^:?]+:(?:generateContent|streamGenerateContent|countTokens)$/.test(url)
      );
      const reqChannel = isModelPost ? 'dumate' : '';
      // P13-1：GET /v1/usage 豁免每日配额（与 9080 P2-1 同口径）——超限的 key
      // 必须还能查「为什么被限流」，且查询本身不占配额。
      const quotaExempt = url === '/v1/usage' && req.method === 'GET';
      const verdict = keysvc.validate(key, reqlog.clientIP(req), validateModel, reqChannel, { quotaExempt });
      if (!verdict.ok) {
        // 配额超限 429 化（与 9080 同口径）：客户端对 429 自动退避重试
        // 来源标记（issue #35）：本网关 Key 配额闸门主动挡的 → 'gateway'。
        if (verdict.reason === 'quota_exceeded') {
          logReject(429, 'quota_exceeded');
          return sendProtocolError(req, res, url, 429, {
            message: `Daily quota exceeded: ${verdict.detail}`,
            code: 'quota_exceeded',
            source: 'gateway',
            extra: { reset_at: verdict.reset_at },
            headers: {
              'Retry-After': String(Math.max(1, Math.ceil((Number(verdict.reset_at) - Date.now()) / 1000))),
              ...rateLimitSourceHeaders('gateway'),
            },
          });
        }
        const authStatus = key ? 403 : 401;
        logReject(authStatus, verdict.reason);
        return sendProtocolError(req, res, url, authStatus, {
          message: verdict.reason === 'unknown_key' ? 'Invalid or missing API key' : `API key rejected: ${verdict.reason}`,
          code: verdict.reason,
        });
      }
      req._apiKey = key;
    }

    // P13-1：Key 自查用量（与 9080 同一份 buildKeyUsage；README 声明同名端点同口径）
    if (url === '/v1/usage' && req.method === 'GET') {
      const out = await buildKeyUsage(req);
      return sendJSON(res, out.status, out.body);
    }

    if (url === '/v1/models' && req.method === 'GET') return await handleOpenAIModels(req, res);
    const openAIModel = url.match(/^\/v1\/models\/(.+)$/);
    if (openAIModel && req.method === 'GET') return await handleOpenAIRetrieveModel(req, res, openAIModel[1]);
    if (url === '/v1/chat/completions' && req.method === 'POST') return await handleOpenAIChat(req, res);

    if (url === '/v1beta/models' && req.method === 'GET') {
      return await handleGoogleModels(req, res);
    }
    const gm = url.match(/^\/v1beta\/models\/([^:?]+):(generateContent|streamGenerateContent)$/);
    if (gm && req.method === 'POST') {
      const genModel = decodeModelPath(gm[1]);
      if (genModel == null) return sendGoogleError(res, 400, '模型名百分号编码不合法');
      return await handleGoogleGenerate(req, res, genModel, gm[2] === 'streamGenerateContent');
    }
    const googleCountTokens = url.match(/^\/v1beta\/models\/([^:?]+):countTokens$/);
    if (googleCountTokens && req.method === 'POST') {
      if (decodeModelPath(googleCountTokens[1]) == null) return sendGoogleError(res, 400, '模型名百分号编码不合法');
      return await handleGoogleCountTokens(req, res);
    }
    const googleRetrieve = url.match(/^\/v1beta\/models\/([^:?]+)$/);
    if (googleRetrieve && req.method === 'GET') {
      return await handleGoogleRetrieveModel(req, res, googleRetrieve[1]);
    }

    if ((url === '/v1/messages/count_tokens' || url === '/messages/count_tokens' || url === '/api/v1/messages/count_tokens') && req.method === 'POST') {
      return await handleAnthropicCountTokens(req, res);
    }

    if ((url === '/v1/messages' || url === '/messages' || url === '/api/v1/messages') && req.method === 'POST') {
      return await handleAnthropicMessages(req, res);
    }

    // 重复 /v1 前缀提示（P10-2）：与 9080 同判据、同文案。base URL 已带 /v1
    // 时客户端又拼一次，打过来是 /v1/v1/xxx。不静默重写，直接给可执行的提示。
    const dupV1 = url.match(/^\/v1(\/v1)+(\/.*)?$/);
    if (dupV1) {
      const cleanUrl = `/v1${dupV1[2] || ''}`;
      logReject(404, 'duplicated_v1_prefix');
      sendJSON(res, 404, {
        error: {
          message: `路径里 /v1 重复了（收到 ${url}）。base URL 已包含 /v1 时不要再拼一次——`
            + `把 base URL 设为 http://<host>:<port>/v1 后，请求路径直接写 ${cleanUrl.replace(/^\/v1/, '') || '/'}；`
            + `或把 base URL 改为 http://<host>:<port>，请求路径写 ${cleanUrl}。`,
          type: 'invalid_request_error',
          code: 'duplicated_v1_prefix',
          hint: { received: url, expected: cleanUrl },
        },
      });
      return;
    }

    logReject(404, 'not_found');
    if (isGooglePath(url)) return sendGoogleError(res, 404, 'Not found: ' + url);
    sendProtocolError(req, res, url, 404, { message: 'Not found: ' + url, oaiType: 'invalid_request_error' });
  } catch (err) {
    fail(err);
  }
});

function start() {
  const poolState = pool.snapshot();
  log('dumate2api web gateway starting...');
  log(`  可用账号: ${poolState.filter((a) => a.enabled).length} / ${poolState.length}`);
  if (!poolState.length) {
    log('  ⚠ 没有账号。请先在管理系统「账号管理」里添加。');
  }
  server.listen(PORT, HOST, () => {
    log(`✓ web gateway listening on http://${HOST}:${PORT}`);
    // 鉴权态势（P0-1）：与 9080 同款告警——未开鉴权且监听非回环时显式提示
    if (!REQUIRE_KEY) {
      const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
      if (!LOOPBACK.has(String(HOST).toLowerCase())) {
        log(`  ⚠ 安全警告：未启用任何 API key 鉴权（未设 DUMATE2API_KEY / DUMATE_REQUIRE_KEY=1），且监听 ${HOST} 非回环地址——局域网内任何设备都能直接消耗上游账号与积分。`);
      }
    } else {
      log(`  ✓ 已启用鉴权：模型端点要求 ${ENV_API_KEY ? 'DUMATE2API_KEY 或登记 key' : '管理端登记的 API key'}`);
    }
    if (!cors.allowlistSize()) {
      log('  · CORS 默认关闭；如需放行请设 DUMATE_CORS_ORIGINS=http://localhost:xxxx（逗号分隔）');
    }
    log(`  上游: https://${pool.GATEWAY_HOST}${pool.GATEWAY_PREFIX}`);
    log(`  OpenAI:    http://127.0.0.1:${PORT}/v1/chat/completions`);
    log(`  Anthropic: http://127.0.0.1:${PORT}/v1/messages`);
    log(`  Google:    http://127.0.0.1:${PORT}/v1beta/models/{model}:generateContent`);
  });
}

if (require.main === module) start();

module.exports = { server, start, translateStreamToAnthropic, handleAnthropicMessages, handleOpenAIChat, handleGoogleGenerate, readBody };
