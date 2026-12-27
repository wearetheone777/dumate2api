// dumate2api - Google Generative Language (v1beta) <-> OpenAI Chat translation
//
// Gemini CLI talks the native Google protocol through GoogleGenAI when
// GOOGLE_GEMINI_BASE_URL is set. DuMate upstream only speaks OpenAI chat
// completions, so this module converts between the two:
//   - generateContent / streamGenerateContent request  -> OpenAI chat request
//   - OpenAI chat response / SSE stream                -> Google response
//
// 模型名走 modelmap.js 这唯一的映射来源，与管理端「模型管理」页共享配置。
// 本模块原先自带第三份映射表：既不知道管理端的改动（改了别名对 /v1beta
// 不生效），未知名字还直接透传——上游只认 model-text / model-artifact-validate
// / glm-5，透传一个 gemini-1.5-pro 只会拿到 404。现在未知名字一律走
// modelmap 的 fallback，与管理端表现一致。

const { resolveMaxTokens } = require('./budget');
const modelmap = require('./modelmap');
const { markFirstToken } = require('./reqlog');
const images = require('./images');
const { cachedTokensOf } = require('./usage-norm');
const { safeWriteHead, safeWrite, safeEnd, safeInfo } = require('./sse-write');
// 嵌入默认模型（bge-m3）单一来源在 workbuddy/embeddings.js——不要在这里再写一遍字面量
const { DEFAULT_MODEL: EMBED_DEFAULT_MODEL } = require('./workbuddy/embeddings');

// 回落名由 modelmap 决定，不再在本模块另立一个常量——两处常量必然漂移
const DEFAULT_MODEL = modelmap.DEFAULTS.fallback;

// Gemini CLI 可能配置了通用名，这些名字上游不认，映射到本地可用模型
const GEMINI_TO_DUMATE = {
  'gemini-2.5-pro': 'model-text',
  'gemini-2.5-flash': 'model-text',
  'gemini-3-pro': 'model-text',
  'gemini-3-flash': 'model-text',
  'gemini-3-pro-preview': 'model-text',
  'gemini-pro': 'model-text',
  'gemini-flash': 'model-text',
};

function mapModel(name, opts) {
  if (!name) return modelmap.load().fallback;
  if (GEMINI_TO_DUMATE[name]) return GEMINI_TO_DUMATE[name];
  // 上游原生 ID 原样透传，其余交给统一映射（查不到则回落 fallback）
  return modelmap.mapModel(name, opts);
}

function partsToText(parts) {
  if (!Array.isArray(parts)) return '';
  return parts
    .map((p) => {
      if (typeof p === 'string') return p;
      if (p && typeof p.text === 'string') return p.text;
      // inlineData 由 partsToImageParts 提取成 image_url part，这里跳过
      if (p && (p.inlineData || p.inline_data)) return '';
      return '';
    })
    .join('\n');
}

// Google inlineData part → OpenAI image_url part（data URI）
function partsToImageParts(parts) {
  const out = [];
  if (!Array.isArray(parts)) return out;
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    const d = p.inlineData || p.inline_data;
    if (d && d.data) {
      const mime = d.mimeType || d.mime_type || 'image/png';
      const part = images.toImageUrlPart(`data:${mime};base64,${d.data}`);
      if (part) out.push(part);
    }
  }
  return out;
}

/**
 * 本地估算 Google countTokens 的输入 token 数（零上游调用，只供客户端做上下文预算）。
 *
 * 口径与 Anthropic `/v1/messages/count_tokens` 对齐：**字符数/4**（UTF-16 码元数，
 * 不是字节数；中文真实分词约 1 字 1 token，所以中文场景偏小——只做预算参考）。
 * Gemini SDK 的 `model.count_tokens()` 会打 `POST /v1beta/models/{model}:countTokens`，
 * 这条路径此前直接 404，本函数是它唯一的估算实现。
 *
 * 体形状兼容 `{contents,...}` 与 `{generateContentRequest:{...}}`（SDK/REST 两种都发）。
 * 公式（改这里必须同步 test/unit/google-count-tokens.test.js）：
 *   - part: text → ceil(length/4)
 *           functionCall.args / functionResponse.response → ceil(JSON.stringify(x).length/4)
 *           inlineData 图片 → 258（Gemini 文档口径）；其它 inlineData → ceil(data.length/4)
 *   - 每条 content +4（与 Anthropic count_tokens 相同的轮次开销）
 *   - systemInstruction 按 parts 估算（不加 +4）
 *   - tools 每个 → ceil(JSON.stringify(tool).length/4)
 *   - generationConfig 等其余字段不计
 */
function estimateGoogleTokens(body) {
  if (!body || typeof body !== 'object') return 0;
  const g = (body.generateContentRequest && typeof body.generateContentRequest === 'object')
    ? body.generateContentRequest
    : ((body.generate_content_request && typeof body.generate_content_request === 'object')
      ? body.generate_content_request
      : body);
  const t4 = (s) => (s == null ? 0 : Math.ceil(String(s).length / 4));

  const partTokens = (p) => {
    if (typeof p === 'string') return t4(p);
    if (!p || typeof p !== 'object') return 0;
    let n = 0;
    if (typeof p.text === 'string') n += t4(p.text);
    const fc = p.functionCall || p.function_call;
    if (fc && typeof fc === 'object') n += t4(JSON.stringify(fc.args == null ? {} : fc.args));
    const fr = p.functionResponse || p.function_response;
    if (fr && typeof fr === 'object') n += t4(JSON.stringify(fr.response == null ? {} : fr.response));
    const id = p.inlineData || p.inline_data;
    if (id && typeof id === 'object') {
      const mime = String(id.mimeType || id.mime_type || '').toLowerCase();
      if (mime.startsWith('image/')) n += 258;
      else if (typeof id.data === 'string') n += t4(id.data);
    }
    return n;
  };

  const partsTokens = (parts) => (Array.isArray(parts) ? parts.reduce((a, p) => a + partTokens(p), 0) : 0);

  let total = 0;
  for (const c of (Array.isArray(g.contents) ? g.contents : [])) {
    total += 4 + (c && typeof c === 'object' ? partsTokens(c.parts) : 0);
  }
  const sys = g.systemInstruction || g.system_instruction;
  if (sys) total += typeof sys === 'string' ? t4(sys) : partsTokens(sys.parts);
  for (const tool of (Array.isArray(g.tools) ? g.tools : [])) {
    total += t4(JSON.stringify(tool));
  }
  return total;
}

// ==================== Google Embeddings（P5 批 B 项）====================
// Gemini SDK 的 models.embedContent() / embedContentBatch() 打
//   POST /v1beta/models/{model}:embedContent       → { embedding: { values } }
//   POST /v1beta/models/{model}:batchEmbedContents → { embeddings: [{ values }...] }
// 上游只有 WorkBuddy 的 bge-m3 嵌入（src/workbuddy/embeddings.js，/v1/embeddings
// 已接）。本模块只做协议形状翻译；上游调用与错误分诊在 embeddings.js。
//
// 三条边界：
//   1. 模型名归一化：`models/`、`workbuddy/` 前缀剥掉，空 → bge-m3；其它名字原样传，
//      由 sendEmbeddings 的 11351 分诊回 400「实测可用：bge-m3」。
//   2. `outputDimensionality`：上游 bge-m3 固定 1024 维、无降维参数——给了且与
//      实际维度不符回 400（不静默返回被忽略的维度）。`taskType` / `title` 上游无
//      对应检索参数，忽略（不能让 SDK 的默认配置报错）。
//   3. batch：上游单模型调用，混合模型 / 维度不一致回 400；输入保持请求顺序。

/** 归一化嵌入模型名：去 `models/`、`workbuddy/` 前缀，空 → bge-m3 */
function normalizeEmbedModel(raw) {
  let s = String(raw == null ? '' : raw).trim();
  s = s.replace(/^models\//, '');
  s = s.replace(/^workbuddy\//, '');
  return s || EMBED_DEFAULT_MODEL;
}

/** Google content（{parts:[{text}|字符串]}）→ 文本（多 part 用换行连接）；没有非空 text → null */
function googleEmbedText(content) {
  if (!content || typeof content !== 'object') return null;
  const parts = content.parts;
  if (!Array.isArray(parts)) return null;
  const texts = parts
    .map((p) => (typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : '')))
    .filter((t) => String(t).trim() !== '');
  if (!texts.length) return null;
  return texts.join('\n');
}

/**
 * 解析 embedContent（isBatch=false）/ batchEmbedContents（isBatch=true）请求体。
 * @returns {{error:string}|{model:string,inputs:string[],outputDimensionality:number|null}}
 */
function parseGoogleEmbedRequest(body, pathModel, isBatch) {
  const b = (body && typeof body === 'object') ? body : {};
  const topDim = b.outputDimensionality;
  let dim = null;
  if (topDim != null) {
    if (!Number.isInteger(topDim) || topDim < 1) return { error: 'outputDimensionality 必须是正整数' };
    dim = topDim;
  }
  if (!isBatch) {
    const text = googleEmbedText(b.content);
    if (!text) return { error: 'content.parts 需要至少一个 text' };
    return { model: normalizeEmbedModel(pathModel || b.model), inputs: [text], outputDimensionality: dim };
  }
  const reqs = b.requests;
  if (!Array.isArray(reqs) || !reqs.length) return { error: 'requests 必须是非空数组' };
  const inputs = [];
  const models = new Set();
  const dims = new Set();
  for (let i = 0; i < reqs.length; i++) {
    const r = (reqs[i] && typeof reqs[i] === 'object') ? reqs[i] : {};
    const text = googleEmbedText(r.content);
    if (!text) return { error: `requests[${i}].content.parts 需要至少一个 text` };
    inputs.push(text);
    models.add(normalizeEmbedModel(r.model || pathModel));
    const d = r.outputDimensionality;
    if (d != null) {
      if (!Number.isInteger(d) || d < 1) return { error: `requests[${i}].outputDimensionality 必须是正整数` };
      dims.add(d);
    }
  }
  if (models.size > 1) return { error: `batchEmbedContents 不支持混合模型：${[...models].join(', ')}` };
  if (dim != null) dims.add(dim);
  const dimList = [...dims];
  if (dimList.length > 1) return { error: `outputDimensionality 不一致：${dimList.join(', ')}` };
  return { model: [...models][0], inputs, outputDimensionality: dimList.length ? dimList[0] : null };
}

/**
 * WorkBuddy 嵌入结果（OpenAI 形状 {data:[{embedding}]}）→ Google 形状。
 * single: { embedding: { values } }；batch: { embeddings: [{ values }...] }
 * 维度与请求的 outputDimensionality 不符 / 缺 embedding → { error }（不静默错位）。
 */
function openAIEmbedToGoogle(result, opts = {}) {
  const data = (result && Array.isArray(result.data)) ? result.data : [];
  const vectors = data.map((d) => (d && Array.isArray(d.embedding)) ? d.embedding : null);
  if (!vectors.length || vectors.some((v) => !v)) return { error: '上游嵌入响应缺少 embedding 数组' };
  const len = vectors[0].length;
  if (opts.outputDimensionality != null && len !== opts.outputDimensionality) {
    return {
      error: `outputDimensionality=${opts.outputDimensionality} 不受支持：上游模型 ${(result && result.model) || EMBED_DEFAULT_MODEL} 固定 ${len} 维`,
    };
  }
  if (opts.batch) return { response: { embeddings: vectors.map((v) => ({ values: v })) } };
  return { response: { embedding: { values: vectors[0] } } };
}

// Google request -> OpenAI chat request
function googleToOpenAI(googleReq) {
  const messages = [];

  const sys = googleReq.systemInstruction;
  if (sys) {
    const sysText = Array.isArray(sys) ? partsToText(sys) : partsToText(sys.parts);
    if (sysText) messages.push({ role: 'system', content: sysText });
  }

  for (const content of (googleReq.contents || [])) {
    const role = content.role === 'model' ? 'assistant' : 'user';
    const parts = content.parts || [];

    const toolCalls = [];
    const toolResults = [];
    const texts = [];

    for (const p of parts) {
      if (typeof p === 'string') {
        texts.push(p);
      } else if (p && typeof p.text === 'string') {
        texts.push(p.text);
      } else if (p && p.functionCall) {
        toolCalls.push({
          id: p.functionCall.id || ('call_' + Math.random().toString(36).slice(2, 10)),
          type: 'function',
          function: {
            name: p.functionCall.name || '',
            arguments: JSON.stringify(p.functionCall.args || {}),
          },
        });
      } else if (p && p.functionResponse) {
        toolResults.push({
          tool_call_id: p.functionResponse.id || '',
          role: 'tool',
          content: typeof p.functionResponse.response === 'string'
            ? p.functionResponse.response
            : JSON.stringify(p.functionResponse.response || {}),
        });
      }
    }

    if (toolCalls.length) {
      messages.push({ role: 'assistant', content: texts.join('\n') || null, tool_calls: toolCalls });
    } else if (toolResults.length) {
      messages.push(...toolResults);
    } else {
      const text = texts.join('\n');
      // 图像保真（Gemini inlineData → OpenAI image_url）：直连通道认该形状，
      // 压成字符串会把图像丢掉
      const imgs = role === 'user' ? partsToImageParts(parts) : [];
      if (imgs.length) {
        const msgParts = [];
        if (text) msgParts.push({ type: 'text', text });
        msgParts.push(...imgs);
        messages.push({ role, content: msgParts });
      } else if (text) {
        messages.push({ role, content: text });
      }
    }
  }

  const cfg = googleReq.generationConfig || {};
  // 预算统一由 budget.js 判定：reasoning 与正文共用 max_tokens，客户端小值
  // 会让正文被 reasoning 吃光。
  const openaiReq = {
    // **不要在这里 mapModel**：同 anthropic.js——带前缀的模型名（`qwen/` /
    // `traework/`）提前过搭子别名表会被兜底成 `model-text`，前缀丢失后
    // upstream-router 判成搭子通道，静默打到错的模型上。
    // 映射统一在 server.js 的 needsModelMap 分支里做。
    model: googleReq.model || 'model-text',
    messages,
    max_tokens: resolveMaxTokens(cfg.maxOutputTokens || cfg.max_tokens),
    temperature: cfg.temperature,
    top_p: cfg.topP,
    stream: googleReq.stream || false,
  };
  if (Array.isArray(cfg.stopSequences) && cfg.stopSequences.length) {
    openaiReq.stop = cfg.stopSequences;
  }

  // functionDeclarations -> OpenAI tools
  const fns = (googleReq.tools || [])
    .flatMap((t) => (t.functionDeclarations || []))
    .filter((f) => f && f.name);
  if (fns.length) {
    openaiReq.tools = [{
      type: 'function',
      function: {
        name: '_tools',
        description: 'Available tool calls',
        parameters: {
          type: 'object',
          properties: Object.fromEntries(fns.map((f) => [f.name, {
            type: 'object',
            description: f.description || '',
            properties: (f.parameters && f.parameters.properties) || {},
          }])),
        },
      },
    }];
  }

  return openaiReq;
}

function finishReasonMap(reason) {
  switch (reason) {
    case 'length': return 'MAX_TOKENS';
    case 'content_filter': return 'SAFETY';
    default: return 'STOP';
  }
}

// OpenAI response -> Google generateContent response
function openAIToGoogle(openaiResp, originalModel) {
  const choice = openaiResp.choices && openaiResp.choices[0];
  const message = choice ? choice.message : {};
  const parts = [];

  if (message.reasoning_content) {
    parts.push({ text: message.reasoning_content, thought: true });
  }

  if (message.tool_calls && message.tool_calls.length) {
    for (const tc of message.tool_calls) {
      parts.push({
        functionCall: {
          id: tc.id,
          name: tc.function && tc.function.name,
          args: (() => {
            try { return JSON.parse((tc.function && tc.function.arguments) || '{}'); } catch { return {}; }
          })(),
        },
      });
    }
  }

  if (message.content) {
    parts.push({ text: message.content });
  }
  if (!parts.length) parts.push({ text: '' });

  const usage = openaiResp.usage || {};
  const cached = cachedTokensOf(usage);
  return {
    candidates: [{
      content: { role: 'model', parts },
      finishReason: finishReasonMap(choice ? choice.finish_reason : null),
      index: 0,
    }],
    usageMetadata: {
      promptTokenCount: usage.prompt_tokens || 0,
      candidatesTokenCount: usage.completion_tokens || 0,
      totalTokenCount: (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
      // Gemini 的 promptTokenCount **含**缓存，cachedContentTokenCount 是其中的
      // 子集——所以这里只补这个字段，不改分子。上游没报缓存就不造字段。
      ...(cached > 0 ? { cachedContentTokenCount: cached } : {}),
    },
    modelVersion: originalModel || openaiResp.model || DEFAULT_MODEL,
  };
}

// Translate OpenAI SSE stream into Google streamGenerateContent SSE events.
function translateStreamToGoogle(upstreamRes, res, originalModel, onDone) {
  // P18-2：**响应头推迟到第一帧**。
  // 原来一进来就 safeWriteHead(200)：provider 在首帧前失败（选号失败/全冷却/上游连不上）时
  // 头已经发出，而 Google SSE 没有 event:error 这种等价物，只能裸关流 —— 客户端拿到
  // **200 + 0 字节**（看起来像「模型什么都没说」），埋点还记一条成功。同一条失败在
  // 非流式与 OpenAI 流式上都是 4xx/5xx，只有 Google 流式是空的，就是这个原因。
  // 推迟后：首帧前失败由调用方回正经的 4xx/5xx 封套；零帧收尾（见 end 处理）回 502，
  // 绝不会再出现「200 空体」。
  let headSent = false;

  // P20-2：**首帧前的保活**（P18 留下的取舍）。
  // `: ping` 是 SSE 注释，属于响应体，没有 200 头就写不出去；而 P18 的全部价值就是
  // 「头推迟到上游真给字节之后」——两者在「推迟发头」上互斥，所以首帧前发 `: ping`
  // 与「失败仍可回 4xx/5xx」不可能同时成立。协议层唯一合法的替代手段是 **1xx 过渡响应**：
  // 头发出前每 keepaliveMs 发一个 102 Processing，它不提交状态码（零字节收尾照样能
  // 回 502 封套），但连接上确实有字节在走，按空闲超时判死的客户端/中间代理就不会断。
  // 头一旦发出，改发 `: ping`（此时 200 已定，注释帧安全），按「距上次写」判空闲。
  const keepaliveMs = Math.max(10, Number(process.env.DUMATE_GOOGLE_KEEPALIVE_MS || 5000) || 5000);
  let lastWriteAt = Date.now();
  let kaTimer = null;
  const stopKeepalive = () => { if (kaTimer) { clearInterval(kaTimer); kaTimer = null; } };
  const keepaliveTick = () => {
    if (finished || res.writableEnded || res.destroyed) return stopKeepalive();
    if (Date.now() - lastWriteAt < keepaliveMs) return;
    if (!headSent) {
      // 还没资格发头：只发 1xx。发不出去（HTTP/1.0、连接已收）就别再空转。
      if (!safeInfo(res, 102)) stopKeepalive();
      return;
    }
    if (safeWrite(res, ': ping\n\n')) lastWriteAt = Date.now();
    else stopKeepalive();
  };
  kaTimer = setInterval(keepaliveTick, Math.max(5, Math.floor(keepaliveMs / 2)));
  if (kaTimer.unref) kaTimer.unref();
  if (typeof res.once === 'function') res.once('close', stopKeepalive);

  const writeHead = () => {
    if (headSent) return;
    headSent = true;
    lastWriteAt = Date.now();
    safeWriteHead(res, 200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      ...(res._cors || {}),
    });
  };
  // 零帧收尾：上游一个字节的流数据都没给，不许把它当成功空回答。
  const failEmpty = (message) => {
    stopKeepalive();
    if (!headSent) {
      headSent = true;
      safeWriteHead(res, 502, { 'Content-Type': 'application/json', ...(res._cors || {}) });
      let body;
      try { body = JSON.stringify(require('./protocol-error').googleErrorBody(502, message)); }
      catch (e) { body = JSON.stringify({ error: { code: 502, message, status: 'UNAVAILABLE' } }); }
      safeWrite(res, body);
    }
    safeEnd(res);
    finish(502);
  };

  const send = (obj) => {
    writeHead();
    if (safeWrite(res, `data: ${JSON.stringify(obj)}\n\n`)) lastWriteAt = Date.now();
  };
  let buffer = '';
  // 上游是否给过任何字节：判「零帧」用它，而不是用「有没有发出过帧」。
  // 上游只发 usage / 只有 finish_reason 而没有正文（delta:{}）是合法的真实回答，
  // 那时一帧正文都没发出去（头也因此还没发），不能当成「上游什么都没给」。
  let sawBytes = false;
  // StringDecoder：TCP chunk 不按字符边界切，直接 toString('utf8') 会让
  // 跨 chunk 的汉字变成 U+FFFD（流式输出里随机出现「�」）
  const { StringDecoder } = require('string_decoder');
  const decoder = new StringDecoder('utf8');
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let finishReason = null;

  // 收尾时回报 usage 供埋点；end/error 两条路径只会生效一次
  let finished = false;
  const finish = (status) => {
    if (finished) return;
    finished = true;
    stopKeepalive();
    if (onDone) {
      onDone({ input: inputTokens, output: outputTokens, total: inputTokens + outputTokens }, status);
    }
  };

  upstreamRes.on('data', (chunk) => {
    sawBytes = true;
    // P20-2：上游**第一个字节**到达就发头——这正是 P18 注释里写明的判据（上游已给过
    // 字节，说明 2xx 已成立，「200」是安全承诺）。此前要等到第一条完整帧才发头，首块
    // 若只有一个不完整的行，客户端还在等头，而且这段时间里连 `: ping` 都发不出去。
    writeHead();
    // 首个上游字节到达即记首字（口径同 Responses / Anthropic 两个翻译器）。
    markFirstToken(res);
    buffer += decoder.write(chunk);
    const lines = buffer.split('\n');
    buffer = lines.pop();

    for (const line of lines) handleLine(line);
  });

  // P9-C：单行处理抽成函数，end 时对残留 buffer 再跑一次——上游末帧无尾换行时
  // 最后一行此前被 buffer 留下、收尾时被静默丢弃（content / usage 帧丢失）。
  function handleLine(line) {
    if (!line.startsWith('data: ')) return;
    const dataStr = line.substring(6).trim();
    if (dataStr === '[DONE]') return;
    let chunkJson;
    try { chunkJson = JSON.parse(dataStr); } catch { return; }

    if (chunkJson.usage) {
      if (chunkJson.usage.prompt_tokens != null) inputTokens = chunkJson.usage.prompt_tokens;
      if (chunkJson.usage.completion_tokens != null) outputTokens = chunkJson.usage.completion_tokens;
      const c = cachedTokensOf(chunkJson.usage);
      if (c > 0) cachedTokens = c;
    }
    const delta = chunkJson.choices && chunkJson.choices[0] && chunkJson.choices[0].delta;
    if (!delta) return;
    if (chunkJson.choices && chunkJson.choices[0].finish_reason) {
      finishReason = chunkJson.choices[0].finish_reason;
    }

    const parts = [];
    if (delta.reasoning_content) parts.push({ text: delta.reasoning_content, thought: true });
    if (delta.tool_calls && delta.tool_calls.length) {
      for (const tc of delta.tool_calls) {
        parts.push({
          functionCall: {
            id: tc.id,
            name: tc.function && tc.function.name,
            args: (() => {
              try { return JSON.parse((tc.function && tc.function.arguments) || '{}'); } catch { return {}; }
            })(),
          },
        });
      }
    }
    if (delta.content) parts.push({ text: delta.content });

    if (parts.length) {
      send({
        candidates: [{
          content: { role: 'model', parts },
          finishReason: null,
          index: 0,
        }],
      });
    }
  }


  upstreamRes.on('end', () => {
    buffer += decoder.end();
    if (buffer.trim()) { handleLine(buffer); buffer = ''; }
    if (!sawBytes) return failEmpty('Upstream returned no stream data');
    send({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: finishReasonMap(finishReason), index: 0 }] });
    if (inputTokens || outputTokens) {
      send({
        usageMetadata: {
          promptTokenCount: inputTokens,
          candidatesTokenCount: outputTokens,
          totalTokenCount: inputTokens + outputTokens,
          ...(cachedTokens > 0 ? { cachedContentTokenCount: cachedTokens } : {}),
        },
      });
    }
    // Google's streaming protocol ends by closing the connection; no [DONE]
    // sentinel (that is an OpenAI SSE convention and breaks GoogleGenAI).
    safeEnd(res);
    finish(200);
  });

  upstreamRes.on('error', () => {
    // 首帧前断流：与「零帧」同一处置（502 封套而不是 200 空体）；
    // 已经吐过帧则维持原语义（Google 流靠关连接收尾，状态码改不了）。
    if (!headSent) return failEmpty('Upstream stream errored before first frame');
    safeEnd(res);
    finish(502);
  });
}

/**
 * 列表与单模型检索共用的 Google Model 资源形状（P3 批 B 项，P6-C 抽到本模块）。
 * 两条路径必须是**同一个对象**：各写一份形状迟早出现「列表里有、取单条字段少了」。
 */
function toGoogleModel(m) {
  return {
    // Google 的模型名必须是 models/<id> 形状。带通道前缀的名字（qwen/pro）
    // 会含 / → models/qwen/pro；路径解析的正则是 ([^:?]+)（不排除 /），
    // 所以能整段取回，见 handleGoogleGenerateContent 的调用点注释。
    name: 'models/' + m.id,
    displayName: m.name || m.id,
    supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
    // 通道归属与调用名**显式带出**：客户端按 models/<x> 反推通道会把
    // models/qwen/pro 读成通道 models。owned_by 是 OpenAI 侧字段名，
    // 这里保留同名是为了让两个入口的调试输出能直接对照。
    owned_by: m.owned_by,
    model_call_name: m.id,
  };
}
module.exports = {
  DEFAULT_MODEL, mapModel, googleToOpenAI, openAIToGoogle, translateStreamToGoogle, estimateGoogleTokens,
  normalizeEmbedModel, parseGoogleEmbedRequest, openAIEmbedToGoogle, toGoogleModel,
};