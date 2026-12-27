// src/fallback-web.js - 搭子通道的网页凭证回落
//
// 背景：搭子有两套凭证来源，只差在凭证本身，协议能力不分家：
//   桌面凭证（auth.json → dumate-main-server.exe 8980）
//     优点：链路短、长期登录态
//     硬伤：**同一时刻只有一份登录态，且过期后必须打开客户端重登一次**
//   网页凭证（data/web-accounts.json → 直连 dumate-svc.baidu.com）
//     优点：可多账号、token 自动续（约 1 小时一换）
//     硬伤：上游是云网关，少两处默认行为——usage 帧要显式请求
//           （stream_options.include_usage，已在 server.js 注入），
//           且不支持图片/工具调用的桌面扩展字段
//
// 注意主语：网页凭证**不**缺协议能力。它被包装成伪上游响应后交给
// server.js 的四个协议处理器原样复用，所以 responses / count_tokens /
// 三通道前缀分流在网页凭证下全部照常可用。真正没有 responses 的是
// **9084 那条独立链路**（web-gateway.js），与这里的回落无关——
// 别把两件事读混。
//
// 默认来源现在是 `web`（router.dumateSource()），桌面链路只在
// DUMATE_DUMATE_SOURCE=auto 时参与，作为回落的**备用**而非主路。
//
// 实现方式：把网页池包装成一个**伪上游响应**（EventEmitter + statusCode +
// headers），交给现有四个协议处理器原样复用。不重写翻译层——那三套 SSE
// 状态机（Anthropic 的 block 顺序、Responses 的 item 顺序、Google 的分片）
// 是踩了十几个坑才稳定的，重写一遍等于把那些坑再踩一次。
//
// 上游协议一致是这里成立的前提：网页池打的是同一个
// `dumate-svc.baidu.com/gateway/apis/v1/chat/completions`，返回 OpenAI SSE，
// 与 8980 后端吐的东西同构。
//
// ---------------------------------------------------------------------------
// 状态码时序（这是本模块最容易写错的地方）
//
// 四个处理器拿到「上游响应」后会**立刻** `res.writeHead(upstreamRes.statusCode)`。
// 也就是说 statusCode 必须在把 emitter 交出去之前就定下来。而网页池的状态码
// 要等云端响应头到达才知道——两者之间有几百毫秒。
//
// 所以用「缓冲 → 等状态 → 释放」：
//   1. 调用方 await ready（状态码定下来，成功 200 或失败 4xx/5xx）
//   2. 调用方把 emitter 交给处理器（此时 writeHead 拿到的是正确状态码）
//   3. 调用方 flush()，把缓冲的 chunk 放出去，之后转为直接 emit
//
// 不这样做的话，失败时头已经按 200 发出去了，客户端会收到一个空的 200——
// 本项目在别处踩过同样的坑（见 server.js 里 writeSSEHead 的注释）。
const { EventEmitter } = require('events');
const pool = require('./web-pool');
const accounts = require('./accounts');
const ratelimit = require('./ratelimit');
const { parseRetryAfterMs, retryAfterHeader } = require('./retry-after');
// P17-2：自拼的失败体必须带与 9084 同一份稳定 code（upstreamFailureCode），
// 否则同一类失败在「上游给了 body」与「上游没给 body」两种情况下 code 有无不一致。
const { upstreamFailureCode, rateLimitSourceHeaders } = require('./protocol-error');
// P17-3：2xx 但缺内容载体（空对象）不是空回答，是上游没给——不许当成功转发。
const upstreamShape = require('./upstream-shape');

// 回落开关。默认开启——它存在的理由（桌面凭证过期）是常态而非例外。
// 设 0 可关掉，便于排查「是不是回落导致的怪现象」。
function enabled() {
  return process.env.DUMATE_WEB_FALLBACK !== '0';
}

/** 网页池里有没有可用账号。没有就谈不上回落 */
function available() {
  if (!enabled()) return false;
  try {
    return pool.snapshot().some((a) => a.enabled && !a.cooling);
  } catch (e) {
    return false;
  }
}

/**
 * 把一次网页池调用包装成伪上游响应。
 *
 * @param {object} body 已构造好的 OpenAI 请求体
 * @param {object} opts { onAccount } 供埋点回填「实际用了哪个账号」
 * @returns {{emitter, done, ready, flush}}
 *   emitter 伪上游响应；done 最终结果；ready 等状态码；flush 释放缓冲。
 */
function callWebPool(body, opts = {}) {
  // 模型名归一到**云端名空间**（2026-11-06 实测）：入参 body.model 是本地链路
  // 归一过的名字（glm-5 / model-artifact-validate / dm-auto-model/*……），云端
  // /gateway/apis/v1 只认 cloud_upstream 六个路由名，glm-5 原样打过去必 404。
  // toCloudModel 只改写不认识的名字，model-text / 云端真名原样保留。
  // 浅拷贝后再改——不篡改调用方的请求体（qoder 缓存亲和的同一纪律）。
  const modelmap = require('./modelmap');
  const cloudBody = body && typeof body === 'object' && body.model
    ? { ...body, model: modelmap.toCloudModel(body.model) }
    : body;

  const emitter = new EventEmitter();
  emitter.statusCode = 200;
  emitter.headers = { 'content-type': cloudBody.stream ? 'text/event-stream' : 'application/json' };

  let settled = false;
  let flushing = false;
  let ended = false;
  const buffered = [];
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });

  const settle = (code) => {
    if (settled) return;
    settled = true;
    emitter.statusCode = code;
    resolveReady();
  };
  const push = (chunk) => {
    if (flushing) emitter.emit('data', chunk);
    else buffered.push(chunk);
  };
  const end = () => {
    ended = true;
    if (flushing) emitter.emit('end');
  };
  const flush = () => {
    if (flushing) return;
    flushing = true;
    for (const c of buffered) emitter.emit('data', c);
    buffered.length = 0;
    if (ended) emitter.emit('end');
  };

  const onChunk = (chunk) => { settle(200); push(chunk); };

  // 从云端网关的错误体（{"error":{...}} 形状）推状态码。它对部分请求级错误
  // 回 HTTP 200（Prompt 超长实测就是），错误藏在 body 里——不在首个 chunk
  // 到达时把状态码定下来，处理器会 writeHead(200)，客户端把错误当成功静默
  // 收下（2026-10-30 实测 5MB 请求即触发）。
  function statusFromBodyError(s, httpStatus = 0) {
    if (httpStatus >= 400) return httpStatus;
    try {
      const j = JSON.parse(s);
      const err = j && j.error;
      const type = err && err.type;
      const code = err && (err.code || err.status);
      if (type === 'invalid_request_error') return 400;
      if (type === 'authentication_error') return 401;
      if (type === 'permission_error') return 403;
      if (type === 'rate_limit_error' || type === 'rate_limit_exceeded'
        || code === 'rate_limit_exceeded' || code === 'user_rate_limit_exceeded'
        || code === 'rate_limit' || code === 'rate_limited') return 429;
    } catch (e) { /* 形状不认识，按网关错处理 */ }
    return 502;
  }

  // 首块嗅探：正常流式（SSE）首帧必以 data:/event: 开头；裸 `{` 开头的是
  // 云端网关的错误体（HTTP 200 或 4xx 的 body 都会走到这里——callModelStream
  // 只按 HTTP 状态码定 ok，body 无条件经 onChunk 推出）。错误体可能跨多个
  // chunk，所以要攒到 JSON 能解析（或超限）再定状态码并放行。
  // sniffing 标志跨 chunk 保持——后续块不再做形状判定，直接进缓冲。
  let pushedAny = false;
  let sniffing = false;
  let sniff = '';
  let httpStatus = 0;
  let httpRetryAfterMs = 0;
  const SNIFF_CAP = 64 * 1024;
  // errorHeaders：失败响应的头集合。`source` 只在 429 时出现（issue #35），
  // 让客户端与日志能区分「上游来的 429」与「本网关闸门挡的 429」。
  const errorHeaders = (ms = httpRetryAfterMs, source = '') => ({
    'content-type': 'application/json',
    ...retryAfterHeader(ms),
    ...(Number(ms) > 0 ? { 'X-Dumate-Cooldown-Ms': String(Math.round(Number(ms))) } : {}),
    ...rateLimitSourceHeaders(source),
  });
  const releaseSniff = (code, source = '') => {
    const finalCode = httpStatus >= 400 ? httpStatus : code;
    if (finalCode >= 400) emitter.headers = errorHeaders(httpRetryAfterMs, source);
    settle(finalCode);
    pushedAny = true;
    sniffing = false;
    push(sniff);
    sniff = '';
  };
  const tryReleaseSniff = () => {
    if (sniff.length > SNIFF_CAP) return releaseSniff(502);
    try {
      JSON.parse(sniff);
      // 嗅探出的 429 来自上游错误体（HTTP 200 + body rate_limit 码）→ 来源是上游。
      releaseSniff(statusFromBodyError(sniff, httpStatus),
        statusFromBodyError(sniff, httpStatus) === 429 ? 'upstream' : '');
    } catch (e) { /* JSON 未完，继续攒 */ }
  };
  const onChunkSniff = (chunk) => {
    if (sniffing) {
      sniff += chunk;
      return tryReleaseSniff();
    }
    if (pushedAny) {
      settle(200);
      push(chunk);
      return;
    }
    const head = String(chunk).trimStart();
    if (head.startsWith('data:') || head.startsWith('event:') || head.startsWith(':') || !head.startsWith('{')) {
      settle(httpStatus >= 400 ? httpStatus : 200);
      pushedAny = true;
      push(chunk);
      return;
    }
    sniffing = true;
    sniff = chunk;
    tryReleaseSniff();
  };

  const done = new Promise((resolve) => {
    const finish = (r) => resolve(r);

    const sessionOpts = {
      ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}),
      ...(opts.clientSessionId ? { clientSessionId: opts.clientSessionId } : {}),
      // P8-C：Key 的账号白名单下传到池（web-pool 在选号与入口两处判）
      ...(opts.key ? { key: opts.key } : {}),
    };
    const run = cloudBody.stream
      ? pool.callStreamWithFailover('/chat/completions', 'POST', body, onChunkSniff, {
        timeout: 600000,
        // 真实模型回调（X-Dumate-Gw-Realmodel）：池子在响应头到达时上报
        ...(opts.onRealModel ? { onRealModel: opts.onRealModel } : {}),
        ...sessionOpts,
        onStatus: (code, headers) => {
          httpStatus = Number(code) || 0;
          if (headers) {
            const ms = parseRetryAfterMs(headers);
            if (ms > 0) httpRetryAfterMs = ms;
            // P33：上游限流余量（x-ratelimit-*，只在流式响应出现）原样上报。
            // 只在这里（流式响应头到达）采集——P31 实测非流式一个都不带，
            // 「非流式不产生这四个字段」由采集点位置保证。有则回调、无则不回调，
            // 调用方据此决定写不写埋点；本模块不读这些值，更不据此改变任何行为。
            if (typeof opts.onRateLimit === 'function') {
              const rl = ratelimit.pick(headers);
              if (rl) {
                try { opts.onRateLimit(rl); } catch (e) { /* 观测失败不影响转发 */ }
              }
            }
          }
          // **不能在这里 settle**：单个账号的 429/4xx 只是这次尝试失败，
          // callStreamWithFailover 还会换下一个账号；提前定状态码会让
          // 后续成功尝试的 200 写不进去（ready 已经按 429 交给处理器）。
          // 状态码等首块嗅探（成功/200 body 错误）或最终结果 !r.ok 时再定。
          // HTTP 200 body 内含错误体同理——响应头先于 body 到达。
        },
      })
      : pool.callWithFailover('/chat/completions', 'POST', body, {
        timeout: 600000,
        ...(opts.onRealModel ? { onRealModel: opts.onRealModel } : {}),
        ...sessionOpts,
      });

    Promise.resolve(run).then((r) => {
      if (r && r.account) {
        // 挂到 emitter 上：调用方在回调里读它写埋点。
        // 多账号轮询下「实际用了哪个」只有池子知道，在埋点处猜必然是错的。
        emitter._account = accounts.displayName(r.account);
        if (typeof opts.onAccount === 'function') {
          try { opts.onAccount(accounts.displayName(r.account)); } catch (e) { /* 归因失败不影响转发 */ }
        }
      }
      // 真实后端模型（X-Dumate-Gw-Realmodel）。池子在响应头到达时已经通过
      // onRealModel 上报过；这里再挂一份到 emitter 上，供不走回调的调用方读取
      const realModel = (r && (r.realModel || (r.headers && r.headers['x-dumate-gw-realmodel']))) || '';
      if (realModel) {
        emitter._realModel = realModel;
        if (typeof opts.onRealModel === 'function') {
          try { opts.onRealModel(realModel); } catch (e) { /* 归因失败不影响转发 */ }
        }
      }
      if (!r) {
        settle(502);
        push(JSON.stringify({ error: { message: '网页池无响应', type: 'api_error' } }));
        return end(), finish({ ok: false, status: 502, error: '网页池无响应' });
      }

      if (!r.ok) {
        // 失败：给出明确状态码，别让下游以为成功。
        // 流已断而错误体 JSON 未完（残缺 body）时先兜底放行，别让它卡在
        // 嗅探缓冲里丢失。
        if (sniff) releaseSniff(502);
        // **流式已推出过字节时不补错误体**：错误体多半已经过 onChunkSniff
        // 推出（HTTP 4xx 的 body 也会流经 onChunk），再 push 就是两段 JSON
        // 直接拼接——非法 JSON，客户端解析必炸（2026-10-30 实测 5MB 超长
        // Prompt 请求返回 `{"error":...}{"error":...}` 即此因）。
        settle(r.status || 502);
        const retryMs = Number(r.retryAfterMs) > 0 ? Number(r.retryAfterMs) : httpRetryAfterMs;
        // 429 的来源（issue #35）：池的 failoverSummary 已区分「全池软冷却短路
        // （本次没出网，网关挡的）」与「所有尝试都吃上游 429」。透传给头与体。
        const rls = (emitter.statusCode === 429 && r.rateLimitSource) ? r.rateLimitSource : '';
        emitter.headers = errorHeaders(retryMs, rls);
        if (cloudBody.stream && pushedAny && r.idleTimeout) {
          // 已开始转发但上游随后空闲超时：交给翻译器/处理器自己的错误收尾，
          // 不能伪造正常 end（Responses/Anthropic 会以为回合正常完成）。
          const err = Object.assign(
            new Error(r.error || '上游流式响应超时（长时间无正文）'),
            { statusCode: r.status || 504, code: 'sse_idle_timeout' },
          );
          if (emitter.listenerCount('error') > 0) emitter.emit('error', err);
          else end();
          return finish({ ok: false, status: emitter.statusCode, error: r.error, json: r.json });
        }
        if (!cloudBody.stream || !pushedAny) {
          // 非流式（或还没推过任何字节）：有上游错误体就**原样透传**——
          // 里面的 message（如「Prompt 超长」）才是真实原因；包一层
          // 'web fallback failed' 会把原因抹掉。
          const upstreamErr = r.json && r.json.error;
          // P17-2：**没有上游错误体**时是网关注自拼的体（不是透传），必须带上稳定
          // code，否则 9080 回 upstream_error 的空缺、9084 有——同一类失败两样。
          // 有上游错误体时仍然逐字节透传（P13-2 口径，code 空缺本身是对的）。
          const synthCode = upstreamFailureCode(emitter.statusCode);
          push(upstreamErr
            ? (r.raw || JSON.stringify(r.json))
            : JSON.stringify({
              error: {
                message: r.error || 'web fallback failed',
                type: synthCode === 'rate_limit_exceeded' ? 'rate_limit_error' : 'api_error',
                code: synthCode,
                // 429 且来源明确时带 source（issue #35）；透传上游体时不注入，
                // 来源由响应头表达，体保持逐字节透传。
                ...(rls ? { source: rls } : {}),
              },
            }));
        }
        end();
        return finish({ ok: false, status: emitter.statusCode, error: r.error, json: r.json });
      }

      if (!cloudBody.stream) {
        // P17-2：**HTTP 200 但不是 JSON**（HTML 拦截页 / 空体 / 截断 JSON）不得当成功。
        // 池的 ok 只判 2xx（json 解析失败时 json=null、raw=原文），旧代码把 raw 直接推给
        // 下游，OpenAI 直通路径不再解析 → 客户端收到「200 + HTML」，而 9084 同场景回
        // 502 upstream_error（P15-3 已修）。两端口必须一致。
        if (!r.json) {
          settle(502);
          emitter.headers = errorHeaders();
          push(JSON.stringify({
            error: { message: 'Upstream returned invalid JSON', type: 'api_error', code: 'upstream_error' },
          }));
          end();
          return finish({ ok: false, status: 502, error: 'Upstream returned invalid JSON' });
        }
        // P17-3：2xx + 合法 JSON 但**没有内容载体**（空对象 / 只有 id+usage / 上游换字段名）
        // ——「上游一个字都没给」不许当成功空回答转发。
        if (!upstreamShape.usable(r.json)) {
          settle(502);
          emitter.headers = errorHeaders();
          push(JSON.stringify({
            error: {
              message: upstreamShape.MISSING_FIELDS_MESSAGE,
              type: 'api_error',
              code: 'upstream_error',
            },
          }));
          end();
          return finish({ ok: false, status: 502, error: upstreamShape.MISSING_FIELDS_MESSAGE });
        }
        // 非流式：一次性把完整 JSON 交给下游（它的分支就是累加后解析）
        settle(200);
        push(r.raw || JSON.stringify(r.json || {}));
        end();
        return finish({ ok: true, status: 200, json: r.json, account: r.account });
      }

      // 流式：chunk 已在 onChunk 里推过，这里只收尾。
      // P20-3：**一字节正文都没推过的「成功」不是成功**。web-pool 在上游回
      // 「HTTP 200 + 0 字节」（Content-Length: 0 / 中间层清空 / 200 空信封）时会正常
      // end：text 空、held 空 → 一次 onChunk 都没有 → finish({ ok: true, status: 200 })。
      // 非流式分支 P17-2 / P17-3 早把这一类判成 502，流式这里只有一句 settle(200)，
      // 于是同一个失败在流式是「200 + 0 字节」——客户端看到「模型什么都没说」，埋点
      // 却记一条成功。口径与非流式统一：502 + 稳定 code upstream_error。
      if (!pushedAny) {
        settle(502);
        emitter.headers = errorHeaders();
        push(JSON.stringify({
          error: {
            message: upstreamShape.MISSING_FIELDS_MESSAGE,
            type: 'api_error',
            code: 'upstream_error',
          },
        }));
        end();
        return finish({ ok: false, status: 502, error: upstreamShape.MISSING_FIELDS_MESSAGE });
      }
      settle(200);
      end();
      return finish({ ok: true, status: 200, account: r.account });
    }).catch((e) => {
      if (sniff) releaseSniff(httpStatus >= 400 ? httpStatus : 502);
      settle(502);
      emitter.headers = errorHeaders();
      // 已推过字节（半截流）再补错误体就是非法拼接，同 !r.ok 分支
      if (!pushedAny) {
        push(JSON.stringify({ error: { message: e.message, type: 'api_error', code: 'upstream_error' } }));
      }
      end();
      finish({ ok: false, status: 502, error: e.message });
    });
  });

  return { emitter, done, ready, flush };
}

module.exports = { enabled, available, callWebPool };
