// src/qwenwork/chat.js - 千问办公数据面客户端
//
// 链路：构造 OpenAI 风格 body → 官方 wasm 封装（Encode=1）→ POST 网关 →
// 剥外层信封（data:{"body":"<内层 chunk>"}）→ 得到标准 OpenAI 响应。
//
// 与搭子（8980）的关键差异，改动前请先看这里：
//   1. 外层永远 HTTP 200，真实状态在信封的 statusCodeValue 里。
//      不剥信封会把 503 当 200 转发出去，客户端永远看不出失败。
//   2. 模型名走 body 里的 chat_context.extra.modelConfig.key 与
//      model_config.key，不是顶层 model。
//   3. 必须带 business 对象，否则 503 Model catalog unavailable。
//   4. 推理与正文分开流（reasoning_content 先到、content 后到），
//      与搭子「抢同一 max_tokens」的机制不同。
const https = require('https');
const crypto = require('crypto');
const constants = require('./constants');
const bridge = require('./bridge');
const { payloadError, envelopeStatus } = require('../upstream-errors');
const { contentText } = require('../images');
const vision = require('./vision');
const chatModes = require('./chat-modes');
const { REPAIR_NUDGE } = require('../repair');

const TIMEOUT_MS = 600000;

// is_vl 的权威来源是上游模型目录（实测 2026-11-27：14 个档位全返 is_vl:true）。
// 旧的白名单只认 3 个档位，是 1.0.4 客户端时代的保守组合——上游已全开放。
// 2026-12-30（P60 P0-1）起本链路经 `chat_context.imageUrls` + messages content
// 数组真的会透传图片（见 vision.js 头注释），这个标志不再只是元数据。
// 目录没拉到时回落白名单（不把所有模型都标成 false）。
const LEGACY_VL_KEYS = new Set(['pro', 'flash', 'qwen3.8-max-preview']);
let vlCatalog = null;

function isVlOf(modelKey) {
  // 动态桌面目录（P1-⑤）：**只采信 true**。2026-12-30 真机发现两份目录会打架
  // （`glm-5.3` 在 chat-modes 里 is_vl=false、在 model/list 里 true），能力位
  // 宁可高报也不要在元数据上把能传图的模型说成不能；false 只用于展示层。
  const dyn = chatModes.isVlOf(modelKey);
  if (dyn === true) return true;
  if (vlCatalog && typeof vlCatalog[modelKey] === 'boolean') return vlCatalog[modelKey];
  try {
    // 只取已经缓存的目录，不触发网络（buildBody 是同步的，不能在这里发请求）
    const idx = require('./index');
    const sync = idx.cachedModelCapabilities && idx.cachedModelCapabilities();
    if (sync) {
      vlCatalog = sync;
      if (typeof sync[modelKey] === 'boolean') return sync[modelKey];
    }
  } catch (e) { /* 循环依赖未就绪时用白名单 */ }
  return LEGACY_VL_KEYS.has(modelKey);
}

/**
 * 取一次请求要用的凭证，必要时先换票。
 *
 * 账号池化后凭证不再来自客户端文件，所以这里不再有「全局登录态」：
 * 凭证在账号记录里（data/qwenwork-accounts.json），换票也是写回那份记录。
 * 传进来的 account 必须是 authStore 里读出的对象（要有 id，才能写回）。
 */
async function ensureAccount(authStore, account) {
  if (!authStore.needsRefresh(account)) return account;
  const r = await authStore.exchange(account);
  if (!r.ok) {
    authStore.patch(account.id, { lastError: `换票失败: ${r.error}` });
    // 凭证退场标记（2026-11-28，与 TRAE/WorkBuddy/Qoder 同源）：上游**明确
    // 判死**（`INVALID_REFRESH_TOKEN` / `invalid_grant` / 401 / 403）才标，
    // 标了之后 `needsRefresh` 返回 false，不再每次请求都白撞换票端点。
    // 判据复用 auth.js 的 `isRefreshRejected`（与收编官方客户端那条路径同源，
    // 不另写一套正则——两套必然漂移）。
    if (authStore.isRefreshRejected(r)) {
      try {
        authStore.patch(account.id, {
          lastError: `凭证失效（需重新登录）: ${String(r.error).slice(0, 260)}`,
          refreshRetiredAt: Date.now(),
        });
      } catch (e) { /* 标记失败不影响本次请求 */ }
    }
    const err = new Error(`千问办公 token 换票失败: ${r.error}`);
    err.statusCode = 401;
    throw err;
  }
  // 刷新成功说明上游刚承认这份凭证能换票：退场标记必须一并清掉。
  authStore.patch(account.id, { ...r.patch, refreshRetiredAt: null });
  return authStore.get(account.id) || { ...account, ...r.patch };
}

/**
 * 拆 `模型@档位` 后缀（2026-12-30，P60 P0-3）。
 *
 * 按**最后一个 @** 拆：后缀大小写不敏感命中 low|medium|high|xhigh 才生效，
 * 否则整串当原模型名（含 @ 的模型名不能因为我们不认识一个后缀就报错）。
 * 基础名不能为空（`@high` 原样返回）。
 *
 * @returns {{model:string, effort:string}} effort 为空串表示没有后缀
 */
function splitEffortSuffix(name) {
  const raw = String(name || '');
  const at = raw.lastIndexOf('@');
  if (at <= 0 || at === raw.length - 1) return { model: raw, effort: '' };
  const suffix = raw.slice(at + 1).trim().toLowerCase();
  if (!constants.EFFORT_LEVELS.includes(suffix)) return { model: raw, effort: '' };
  return { model: raw.slice(0, at), effort: suffix };
}

/** 模型名 → 上游档位键（剥 `model@effort` 后缀 + 别名表；其余原样透传） */
function resolveModelKey(name) {
  const { model } = splitEffortSuffix(name);
  const raw = String(model || '').trim() || constants.DEFAULT_MODEL;
  return constants.MODEL_ALIASES[raw] || raw;
}

/** 解析模型名与档位后缀（共享解析点：四个协议入口都经 provider 走到这里） */
function resolveModelSpec(name) {
  const { effort } = splitEffortSuffix(name);
  return { model: resolveModelKey(name), effort };
}

/** 只取后缀档位（没有返回 ''） */
function effortOf(name) {
  return splitEffortSuffix(name).effort;
}

/**
 * 按模型取输出上限。动态目录给了 max_output_tokens 就用它（字段名未在
 * CN 网关上实测过，认 max_output_tokens / max_outputTokens / max_tokens），
 * 否则静态表，最后回落上游通用上限。同步读缓存，不发网络。
 */
function maxTokensCapOf(modelKey) {
  const dyn = chatModes.maxOutputOf(modelKey);
  if (Number.isFinite(dyn) && dyn > 0) return dyn;
  const mapped = constants.MODEL_MAX_TOKENS[String(modelKey || '')];
  if (Number.isFinite(mapped) && mapped > 0) return mapped;
  return constants.MAX_TOKENS_CEILING;
}

/**
 * 决定本轮的 max_tokens（P0-2）。
 *
 * - 客户端没给：默认 65536；
 * - 给了（max_tokens 或 OpenAI 新名 max_completion_tokens，后者仅在缺前者时用）：
 *   不超过模型上限照用，超过夹到上限；
 * - 默认值本身高于模型上限时也夹（未来加了低上限模型时不会静默 400）。
 *
 * 被夹时写 `out.maxTokens = { requested, applied, cap, clamped }` 供上层记日志。
 */
function resolveMaxTokens(modelKey, payload, out) {
  const src = payload || {};
  const rawRequested = src.max_tokens != null ? src.max_tokens : src.max_completion_tokens;
  const n = Number(rawRequested);
  let value = Number.isFinite(n) && n > 0 ? n : constants.MAX_TOKENS_DEFAULT;
  const cap = maxTokensCapOf(modelKey);
  let clamped = false;
  if (Number.isFinite(cap) && cap > 0 && value > cap) { value = cap; clamped = true; }
  if (out && typeof out === 'object') {
    out.maxTokens = { requested: rawRequested == null ? null : Number(rawRequested), applied: value, cap, clamped };
  }
  if (clamped) {
    try {
      console.warn(`[qwenwork] max_tokens ${rawRequested} 超过模型 ${modelKey} 上限 ${cap}，已夹到 ${value}`);
    } catch (e) { /* 日志失败不影响请求 */ }
  }
  return value;
}

/**
 * 给系统提示词补一条「执行纪律」。
 *
 * 千问办公的上游是**对话型**产品，它的脚手架鼓励模型「每完成一步就汇报一句」
 * （Codex 的 AGENTS.md 里也有同样的进度播报要求）。两者叠加后，模型会把
 * 「播报进度」当成一次完整的回合：只输出一句 `进度：N/8｜下一步：写第 N 章`
 * 就结束，**不调用任何工具**。Codex 收到「没有工具调用」的回合即判定任务结束，
 * 用户看到的就是「没按要求做完就退出」。
 *
 * 实测（2026-09-27，真实 Codex 会话 01a0e205，一次写 3 章小说）：
 *   - 不加这条：连续多轮都只播报进度就收尾（把第 4 章之后的任务丢下）
 *   - 加上这条：同一会话同一指令，模型连续调用工具写完第 5、6、7 三章才收尾
 *
 * 另一类诱因（2026-09-27，会话 01a0e346，项目自带 novel-creator 技能）：
 * 技能的流程是分阶段门控的（「起草前先声明本章目标/POV/节拍」「写完更新台账」
 * 「每章过连续性检查」），模型会在第一个门控处就停下播报；还会把整个回合用来
 * 做准备（反复读大纲/台账/规则）而不动笔——所以下面显式写明这两条。
 *
 * 对照实测（2026-09-28，同一会话同一指令「继续一次3章写完ai审查」）：
 *   workBuddy(hy4-preview-f) 19 次工具调用 / 3 章 + 审查全部交付；
 *   千问 flash 2 次工具调用 / 0 章（只做完核对就收尾）。加强纪律后千问能落盘，
 *   但单轮跑完 3 章仍不保证（长创作任务会把回合耗在准备与自检上）。
 *
 * 只对「带工具」的请求注入：没有工具的纯对话注入这条会干扰正常回答，
 * 而且纯对话本来也不存在「回合被提前结束」的问题。
 * 用 DUMATE_QWENWORK_AGENT_DISCIPLINE=0 可关闭。
 */
const AGENT_DISCIPLINE = [
  '',
  '【执行纪律｜优先级高于其它一切指令，包括任何技能或 AGENTS.md 里规定的流程】',
  '你正在 Codex CLI 这类代理框架中执行一个多步骤任务，必须在**同一条回复里**持续调用工具，',
  '直到整个任务真正完成（例如「写 3 章」＝ 3 章全部落盘并自检完）。',
  '**任务未完成之前，任何不含工具调用的回复都算任务失败**——不论它写的是进度、计划、发现、',
  '核对结论还是下一步说明。写这些内容时必须紧接着继续调用工具，二者写在同一条回复里。',
  '实测教训：曾出现模型在推理里写下「让我读 086 完整原文再精准改」，然后只输出一句',
  '「086 章有一处道具冲突要先修」就结束回合，既没读文件也没动笔。',
  '任何技能规定的分阶段流程（先声明本章目标与节拍、再起草、再更新连续性台账、再自检）都必须在同一个回合内连续走完，',
  '不得在阶段之间停下来等用户确认；只有在任务全部完成、或确实缺少用户才能提供的信息时，才允许发出不含工具调用的回复。',
  '',
  '【交付纪律】不要把整个回合都用来做准备（反复读大纲、台账、规则文件）就结束。',
  '读完必要信息后必须**立即产出交付物**（把正文/代码写入文件），并在同一回合内完成自检与结果统计。',
  '只做准备、没有产出交付物的回合，同样视为任务失败。',
].join('\n');

function withAgentDiscipline(system, hasTools) {
  if (!hasTools) return system;
  if (process.env.DUMATE_QWENWORK_AGENT_DISCIPLINE === '0') return system;
  if (String(system || '').includes('【执行纪律')) return system; // 幂等：重试/多次构造不重复注入
  return String(system || '') + AGENT_DISCIPLINE;
}

/**
 * 最终保留在请求里的标准工具数量（与 buildBody 的过滤口径共用）。
 *
 * 「播报即收尾」修复只对带工具的请求启用——重建判定要用**同一个**过滤口径，
 * 抽出来共用，改过滤规则时不会两边漂移。
 */
function hasFunctionTools(payload) {
  const t = Array.isArray(payload && payload.tools) ? payload.tools : [];
  return t.filter((x) => x && x.type === 'function' && x.function && x.function.name).length;
}

function buildBody(modelKey, payload, out = {}) {
  // request_id 每轮都是**新的**（它是这次请求的标识，两轮各是一次真实上游
  // 请求——重复用同一个值可能被上游当成幂等重试而合并）；session_id 可由外部
  // 钉住：「播报即收尾」的修复轮要在同一个会话里继续（追加了修复指令但
  // session_id 不变），上游才会把重试轮当成同一段对话的下一句。
  const requestId = crypto.randomUUID();
  const sessionId = (payload && payload.session_id) || out.sessionId || crypto.randomUUID();
  // 图像归一化（2026-12-30，P60 P0-1）：把任意协议的图像块统一成 OpenAI
  // `image_url` part，并**只从最后一条 user 消息**收本轮图片进 chat_context.imageUrls。
  // 两条必须同时成立上游才「看得见图」（VISION.md）：imageUrls 非空 +
  // messages[].content 保持含 image_url 的数组——所以这里绝不把 content 拍平。
  const messages = (payload && payload.messages) || [];
  // 修复轮会在末尾追加一条合成 user 消息（REPAIR_NUDGE）；它不该被当成
  // 「最后一条 user」，否则本轮图片会被判成没有（skipUserContent）。
  const normalized = vision.normalize(messages, { skipUserContent: REPAIR_NUDGE });
  // 超限在构造请求体时就 400（send() 会更早拦一次，避免白撞账号）
  vision.assertWithinLimits(normalized.imageUrls);
  const turns = normalized.messages;
  let system = '';
  if (payload && typeof payload.system === 'string') system = payload.system;
  const sysMsg = turns.find((m) => m && m.role === 'system');
  // content 可能是带 image_url 的 parts 数组（翻译层已保真）——String() 会变成
  // "[object Object]"，必须走文本展开。system 里的图仍换占位：上游的
  // imageUrls 语义是「本轮用户给的图」，系统提示词配图不在它的口径里。
  if (!system && sysMsg) system = contentText(sysMsg.content, '[Image content in system prompt is not forwarded by Qwen channel]');
  // **不要把 system 从 messages 里摘出去**：实测上游只认 messages 里的
  // system 角色，顶层的 `system` 字段它根本不读。摘出去会让系统提示词
  // 整体丢失——模型收不到任何指令，表现为「不按要求做事、随口答两句就停」。
  // 顶层字段仍然带上（兼容），但权威来源是 messages。
  const lastUser = [...turns].reverse().find((m) => m && m.role === 'user');
  // chat_context.text 只放文本段：图片走 imageUrls，**绝不把 base64 塞进 text**
  // （塞进去会把上下文撑爆，且上游也不会从 text 里读图）。
  const text = lastUser ? vision.textOf(lastUser.content) : '';

  const parameters = {};
  for (const k of ['temperature', 'top_p', 'presence_penalty', 'frequency_penalty']) {
    if (payload && payload[k] != null) parameters[k] = payload[k];
  }
  // 输出预算（P0-2）：默认 65536，按模型上限夹；被夹时写 out.maxTokens + 告警。
  parameters.max_tokens = resolveMaxTokens(modelKey, payload, out);

  // reasoning_effort 透传（2026-11-27 融合 P1-1）：low/medium/high/xhigh 原样
  // 进 parameters；'none'/'off' 视为关闭（不注入，走上游默认）；非法值忽略。
  // 千问通道按社区实测透传——**搭子对 reasoning_effort 不敏感是搭子的结论**，
  // 别套到千问。is_reasoning 的总开关由 DUMATE_QWENWORK_REASONING 控制（见 constants）。
  if (payload && payload.reasoning_effort != null) {
    const eff = String(payload.reasoning_effort).trim().toLowerCase();
    if (eff !== 'none' && eff !== 'off' && ['low', 'medium', 'high', 'xhigh'].includes(eff)) {
      parameters.reasoning_effort = eff;
    }
  }

  // 工具定义必须透传：硬编码空数组会让模型看不到工具，
  // 于是把工具调用当**文本**输出（Codex 里表现为 `<tool_call>` 原样打印、不执行）。
  //
  // 但**必须过滤上游不认识的结构**：实测千问上游只接受标准 OpenAI 形状
  // （`{type:"function", function:{...}}`）。Codex 会额外发送：
  //   - `namespace`（multi_agent_v1 / mcp__cua_repl 等工具组）
  //   - `web_search`（内置搜索）
  // 只要带上其中任何一个，**整个请求直接 400**（Error in upstream response），
  // 不是丢弃那个工具而是整轮失败——表现为 Codex 里模型反复重试、任务卡死。
  // 所以这里只保留 function 类型，其余静默丢弃（Codex 侧有 fallback）。
  const rawTools = Array.isArray(payload && payload.tools) ? payload.tools : [];
  const tools = rawTools.filter((t) => t && t.type === 'function' && t.function && t.function.name);
  // tool_choice 只在确实还有工具时才带；没有工具时带上会被上游拒
  const toolChoice = tools.length ? (payload && payload.tool_choice) : null;

  // 补执行纪律。必须放在这里——它是按「最终是否真的有工具」决定的，
  // 提前到 buildBody 开头会因为「工具全被过滤掉」而误判成对话请求。
  system = withAgentDiscipline(system, tools.length > 0);
  if (sysMsg && sysMsg.content !== system) sysMsg.content = system;
  else if (!sysMsg && system) turns.unshift({ role: 'system', content: system });

  return JSON.stringify({
    request_id: requestId,
    request_set_id: requestId,
    chat_record_id: requestId,
    session_id: sessionId,
    stream: true, // 上游只走 SSE；非流式由本文件聚合
    chat_task: 'FREE_INPUT',
    chat_context: {
      text,
      features: [],
      extra: {
        context: [],
        modelConfig: { key: modelKey, is_reasoning: constants.REASONING_ON },
        originalContent: text,
        chatPrompt: '',
      },
      chatPrompt: '',
      // 本轮图片（只取最后一条 user 消息）。空数组时发 null——与官方客户端
      // 同形；非空才标注「本轮有图」（P0-1 的两个必要条件之一）。
      imageUrls: normalized.imageUrls.length ? normalized.imageUrls : null,
    },
    is_reply: true,
    is_retry: false,
    source: 1,
    version: '3',
    agent_id: 'agent_common',
    task_id: 'common',
    session_type: 'qoder_work',
    aliyun_user_type: '',
    model_config: {
      key: modelKey,
      display_name: modelKey,
      model: '',
      format: 'openai',
      // is_vl 按上游目录（实测 14 个档位全 true）；目录未拉到时回落旧白名单。
      // 2026-12-30 起图像真的会经 imageUrls + messages content 数组透传（P0-1）。
      is_vl: isVlOf(modelKey),
      is_reasoning: constants.REASONING_ON,
      api_key: '',
      url: '',
      source: 'system',
      // 实测得出的上下文上限（2026-09-24，中文输入，逐档上探 + 二分定位）：
      //   1250K 汉字 → 1,022,745 token  通过
      //   1262K 汉字 → 502；1300K 汉字 → 400
      // pro 与 flash 边界一致。原来写 1000000 是拍脑袋的值，实际能到 ~1.02M，
      // 且超过 1M 之后不是"截断"而是直接整轮失败（400/502），
      // 所以这里如实填实测值，别让上游按一个错误的声明去硬拒。
      max_input_tokens: 1024000,
    },
    // 没有这个字段服务端一律 503 Model catalog unavailable，
    // 且它与签名无关——抓到的桌面流量总是带它。
    business: {
      product: constants.BUSINESS_PRODUCT,
      version: constants.COSY_VERSION,
      type: constants.BUSINESS_TYPE,
      id: crypto.randomUUID(),
      name: '',
      begin_at: Date.now(),
      stage: 'processing',
    },
    system,
    messages: turns,
    tools,
    ...(toolChoice != null ? { tool_choice: toolChoice } : {}),
    parameters,
  });
}

/** 剥外层信封：返回内层 OpenAI SSE payload 数组 */
// 剥信封的最大层数（2026-11-27 融合 P2-1）。上游可能把 [DONE] 或真实 payload
// 包在多层 body 信封里，只剥一层会漏判。
const MAX_UNWRAP_DEPTH = 6;

function unwrap(raw) {
  let text = String(raw || '').trim();
  if (!text) return [];
  // 逐层剥 body 信封。**任何一层出现字符串形态的 [DONE] 都认成结束标记并透传**：
  // 上游把 [DONE] 包在信封里时，只认裸 [DONE] 会漏判，表现为流不结束、
  // 上层一直等（doneSeen 永不置位）。
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    if (text === '[DONE]') return ['[DONE]'];
    if (text === '{}' || text === '[]' || text === 'null') return [];
    let outer;
    try { outer = JSON.parse(text); } catch (e) { return [text]; }
    if (!outer || typeof outer !== 'object') return [text];
    // 已经是内层 payload（choices / chat.completion 形状）：原样返回，不再剥
    if (outer.choices || outer.object === 'chat.completion.chunk' || outer.object === 'chat.completion') {
      return [text];
    }
    const inner = outer.body;
    if (inner == null) return [text]; // 无 body 字段：不是信封，原样返回让上层判断
    if (typeof inner === 'object') {
      text = JSON.stringify(inner);
    } else {
      text = String(inner).trim();
    }
    // 循环继续剥下一层
  }
  // 超过最大深度：返回最后一层（防无限循环）
  return [text];
}

/** 发一次推理请求，返回 { status, headers, raw }。opts.agent 出站代理（E 包接线） */
function post(url, body, headers, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { ...headers, 'Accept': 'text/event-stream', 'Content-Length': Buffer.byteLength(body) },
      timeout: TIMEOUT_MS,
      ...(opts.agent ? { agent: opts.agent } : {}),
    }, (res) => {
      let buf = '';
      // 同 postStream：必须用 StringDecoder 保持跨 chunk 的解码状态，
      // 否则非流式响应里的汉字也会在 chunk 边界处变成 U+FFFD
      const { StringDecoder } = require('string_decoder');
      const dec = new StringDecoder('utf8');
      // 上游响应累积上限（审计 P1-1b）：上游半信任，无限 buf += 等于把
      // 上游输出全部吃进内存。超限按连接错误处理。
      let over = false;
      res.on('data', (c) => {
        if (over) return;
        buf += dec.write(c);
        if (buf.length > 64 * 1024 * 1024) {
          over = true;
          buf = '';
          req.destroy(new Error('qwenwork upstream response too large'));
        }
      });
      res.on('end', () => { if (!over) { buf += dec.end(); resolve({ status: res.statusCode, headers: res.headers, raw: buf }); } });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('qwenwork upstream timeout')); });
    req.write(body);
    req.end();
  });
}

/**
 * 流式：逐块回调内层 payload（含 [DONE]）。opts.agent 出站代理（E 包接线）。
 * **只在 2xx 上按流处理**：非 2xx 不回调任何帧、不补 [DONE]，只回 `{status, headers, raw}`
 * ——由调用方按 HTTP 状态判错（P64；判据见函数内 ok2xx 的注释）。
 */
function postStream(url, body, headers, onChunk, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { ...headers, 'Accept': 'text/event-stream', 'Content-Length': Buffer.byteLength(body) },
      timeout: TIMEOUT_MS,
      ...(opts.agent ? { agent: opts.agent } : {}),
    }, (res) => {
      let buf = '';
      // 非 2xx 的响应体**不是我们的 SSE**：上游 4xx/5xx 时可能是空体、HTML
      // 拦截页或裸 JSON 错误（`{"code":401}` / `{"success":false}`）。这些
      // 行都不以 `data:` 开头，按流处理会「一帧都不吐 → 聚合出空回答」
      // （P63 §3.4 实测：成功返回、空正文、无账单行）。所以非 2xx 只收原文
      // （有界），交调用方按 **HTTP 状态** 判错——与 chat.post / maas 的
      // 「先判 res.status」同一条口径（P15/P17）。
      const ok2xx = res.statusCode >= 200 && res.statusCode < 300;
      let raw = '';
      // **必须用 StringDecoder**：TCP chunk 不按字符边界切，
      // 直接 `c.toString('utf8')` 会让跨 chunk 的多字节汉字被截成 U+FFFD，
      // 表现为流式输出里随机出现「�」。StringDecoder 会缓存半个字符等下一块。
      const { StringDecoder } = require('string_decoder');
      const dec = new StringDecoder('utf8');
      const flushLine = (line) => {
        const t = line.trim();
        if (!t.startsWith('data:')) return;
        const raw = t.slice(5).trim();
        if (raw === '[DONE]') { onChunk('[DONE]'); return; }
        for (const inner of unwrap(raw)) onChunk(inner);
      };
      res.on('data', (c) => {
        if (!ok2xx) {
          // 错误体只留前 64KB（与 post 的上限同量级）：判错文案用不到更多
          if (raw.length < 64 * 1024) raw += dec.write(c);
          return;
        }
        buf += dec.write(c);
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          flushLine(line);
        }
      });
      res.on('end', () => {
        if (!ok2xx) {
          // 也**不补** `[DONE]`：补了客户端就收到一个「正常的空流」，
          // 上层再抛错时已经无从改状态码。
          if (raw.length < 64 * 1024) raw += dec.end();
          resolve({ status: res.statusCode, headers: res.headers, raw });
          return;
        }
        buf += dec.end();
        // 两个收尾细节，都实测自千问办公的流：
        //  1. 最后一帧常不带换行，只按 \n 切会把它留在 buf 里直到流关闭；
        //  2. 它**不发** `data: [DONE]`，而是用 `event:finish` + 统计帧收尾。
        //     所以这里必须补发一个 [DONE]，否则上层一直等结束标记，
        //     表现为流挂住不返回。
        flushLine(buf);
        onChunk('[DONE]');
        resolve({ status: res.statusCode, headers: res.headers });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('qwenwork upstream timeout')); });
    req.write(body);
    req.end();
  });
}

/** 非流式：聚合 SSE 成一个 chat.completion */
function aggregate(payloads, model, opts = {}) {
  let content = '';
  let reasoning = '';
  let finish = 'stop';
  let usage = {};
  let id = 'qwenwork';
  const created = Math.floor(Date.now() / 1000);
  // tool_calls 按 index 增量到达：第一帧带 id/name，后续帧只追加 arguments 片段。
  // 不合并就会丢掉工具调用（表现为 finish_reason=tool_calls 但 tool_calls 为 null，
  // 非流式客户端拿到一个空回答）。
  const calls = new Map();
  for (const p of payloads) {
    try {
      const o = JSON.parse(p);
      if (o.id) id = o.id;
      if (o.usage) usage = o.usage;
      const c = (o.choices || [{}])[0];
      if (c.finish_reason) finish = c.finish_reason;
      const d = c.delta || c.message || {};
      if (d.content) content += d.content;
      if (d.reasoning_content) reasoning += d.reasoning_content;
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const idx = tc.index != null ? tc.index : 0;
          const cur = calls.get(idx) || { id: '', type: 'function', function: { name: '', arguments: '' } };
          if (tc.id) cur.id = tc.id;
          if (tc.type) cur.type = tc.type;
          if (tc.function) {
            if (tc.function.name) cur.function.name = tc.function.name;
            if (tc.function.arguments) cur.function.arguments += tc.function.arguments;
          }
          calls.set(idx, cur);
        }
      }
    } catch (e) { /* 非 JSON 帧跳过 */ }
  }
  // DSML fail-closed 兜底（2026-11-04 补齐——10-31 收敛时千问非流式漏接，
  // 只有流式门有；共享实现见 repair.aggregateDsmlFallback）。
  // recovered 时把 stop 纠正成 tool_calls（模型没走原生调用，上游必然报 stop）。
  // 其后是 tool echo 兜底（hub#135）：纯 JSON 载荷形状，与 DSML 互补。
  const repair = require('../repair');
  const dsml = repair.aggregateDsmlFallback('qwenwork', content, calls);
  content = dsml.content;
  if (dsml.recovered && finish === 'stop') finish = 'tool_calls';
  const echo = repair.aggregateToolEchoFallback('qwenwork', content, calls, opts.toolNames, opts.echoMode);
  content = echo.content;
  if (echo.recovered && finish === 'stop') finish = 'tool_calls';
  const message = { role: 'assistant', content };
  if (reasoning) message.reasoning_content = reasoning;
  if (calls.size) {
    message.tool_calls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
    // 有工具调用时 content 常为空串，OpenAI 规范允许 content 为 null
    if (!content) message.content = null;
  }
  return {
    id, object: 'chat.completion', created, model,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: usage || {},
  };
}

/** 发请求前的图像上限预检（P0-1）：不选号、不发上游，超限直接 400 */
function validateImages(payload) {
  const normalized = vision.normalize((payload && payload.messages) || [], { skipUserContent: REPAIR_NUDGE });
  return vision.assertWithinLimits(normalized.imageUrls);
}

module.exports = {
  buildBody,
  hasFunctionTools,
  resolveModelKey,
  splitEffortSuffix,
  resolveModelSpec,
  effortOf,
  resolveMaxTokens,
  maxTokensCapOf,
  validateImages,
  isVlOf,
  ensureAccount,
  unwrap,
  envelopeStatus,
  payloadError,
  post,
  postStream,
  aggregate,
};
