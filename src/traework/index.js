// src/traework/index.js - TRAE Work 通道对外入口
//
// 上层（server.js / upstream-router.js）只跟这个文件打交道，
// 不碰 OAuth、设备标识、SSE 聚合的细节。与 qwenwork/index.js 同构。
const c = require('./constants');
const chat = require('./chat');
const authStore = require('./auth');
const models = require('./models');
const failover = require('./failover');
const reasoningApply = require('../reasoning-apply');
const upstreamErrors = require('../upstream-errors');
const { normalizeError } = require('../errtext');
const images = require('../images');
// 选号接缝（集成阶段）：冷却/熔断/粘性/在途帽统一走池状态机。
// 通道在池里的 uid 键位 = 'traework:<id>'（channel-pool.js 统一裁决）。
const channelPool = require('../channel-pool');
const CHANNEL = 'traework';
// FEFO（临期积分优先）：数据源 expiring.js（写方是管理端 /credits）
const expiringSnap = require('../expiring');
// 运行期配置 / 降级 / 选号策略（2026-11-08 调研融合批次）：全部默认关闭，
// 配置由管理端写入 data/traework-runtime.json，本进程按 mtime 热读。
const traeRuntime = require('../trae-runtime');
const degrade = require('./degrade');
const policy = require('./policy');
const guard = require('./guard');

// 临期账号的池 uid 集合（pool 键位 'traework:<id>'）。null = 走普通轮询。
function fefoUidSet() {
  const ids = expiringSnap.accountIds(CHANNEL);
  if (!ids) return null;
  const out = new Set();
  for (const id of ids) out.add(channelPool.uidOf(CHANNEL, id));
  return out;
}

/** 通道是否可用：至少有一个启用、可接模型请求且凭证完整的账号。按区域分别计数 */
function status() {
  const usable = authStore.findUsable();
  const modelUsable = usable.filter((a) => a.modelEnabled !== false);
  const cn = modelUsable.filter((a) => c.regionOf(a) === 'cn').length;
  const intl = modelUsable.filter((a) => c.regionOf(a) === 'intl').length;
  if (!modelUsable.length) {
    return {
      ready: false, loggedIn: usable.length > 0,
      error: usable.length ? '所有账号都关闭了「接模型请求」' : '没有可用账号（需先登录）',
      accounts: 0, cnAccounts: 0, intlAccounts: 0,
      pausedModelAccounts: usable.length,
    };
  }
  return { ready: true, loggedIn: true, error: '', accounts: modelUsable.length, cnAccounts: cn, intlAccounts: intl, pausedModelAccounts: usable.length - modelUsable.length };
}

/**
 * 取一个可用账号，必要时先刷新 token。
 * **只服务辅助路径**（管理端签到/额度等）。对话请求的选号走池状态机
 * （send → channel-pool），冷却/熔断账号不会被选中；签到恰恰要触达
 * 冷却账号（B 包「签到→解冻」闭环），不能被池拦截。
 */
async function pickAccount() {
  const list = authStore.findUsable();
  if (!list.length) throw new Error('traework 没有可用账号');
  return ensureFresh(list[0]);
}

/**
 * 强制换票（绕过 `needsRefresh` 的 24 小时提前量）。
 *
 * 为什么需要：`needsRefresh` 是按 `expiresAt` 推断的，**上游的 401 才是真相**。
 * 实测（2026-11-28）：三个 intl 账号的 `expiresAt` 都还没到（12-08），
 * `needsRefresh` 返回 false，于是带着旧 access 发出去被上游 401——而它们的
 * refresh token 早已失效。等 24 小时窗口等于让这些号白撞一整天。
 *
 * 语义与 WorkBuddy 同源（hub #441）：**401 的第一响应是刷新，不是换号**——
 * 刷新成功说明账号其实健康（只是 access 被提前作废），比换号便宜得多。
 * 刷新被拒（`refreshRejected`）才判死退场。
 */
async function forceRefresh(a) {
  if (!a || !a.refreshToken) {
    const e = new Error('traework 缺少 refreshToken，无法刷新');
    e.refreshRejected = true;
    throw e;
  }
  const r = await authStore.exchange(a);
  if (!r.ok) {
    authStore.patch(a.id, { lastError: normalizeError(`刷新失败: ${r.error}`) });
    const e = new Error(`traework token 刷新失败: ${r.error}`);
    e.code = 'refresh_failed';
    e.refreshRejected = isRefreshRejected(r.error);
    throw e;
  }
  // 刷新成功 = 上游刚承认这个号能换票，之前的「凭证退场」标记必须一并清掉，
  // 否则它会让 needsRefresh 永远返回 false，新 access 用到过期都不会再刷。
  authStore.patch(a.id, { ...r.patch, lastError: '', refreshRetiredAt: null });
  return authStore.get(a.id);
}

/** token 余量不足就先换票（选号成功后的第一步；失败抛错由调用方喂池） */
async function ensureFresh(a) {
  if (!authStore.needsRefresh(a)) return a;
  const r = await authStore.exchange(a);
  if (!r.ok) {
    authStore.patch(a.id, { lastError: normalizeError(`刷新失败: ${r.error}`) });
    const e = new Error(`traework token 刷新失败: ${r.error}`);
    // 两个标记供调用方决定「换号」还是「等」：
    //   code           固定 refresh_failed，便于调用方按类型分支
    //   refreshRejected true = 该号凭证彻底废了（再等也不会好，必须换号）
    e.code = 'refresh_failed';
    e.refreshRejected = isRefreshRejected(r.error);
    throw e;
  }
  authStore.patch(a.id, { ...r.patch, lastError: '' });
  return authStore.get(a.id);
}

/**
 * 换票失败是不是「这个账号的凭证彻底废了」（而不是网络抖/上游临时故障）。
 *
 * 为什么必须单独判：`refresh token is not matched / invalid` 是**账号级终点**——
 * 再等也不会好，只能重新登录；而超时/5xx 是瞬时的，下一次可能就成功。
 * 前者的正确处置是「标记该号退场 + 立刻换下一个」，后者是「等」。
 *
 * 实测依据（2026-11-28）：导入的过期账号换票时上游回
 * `HTTP 400 {"ResponseMetadata":{"Error":{"Code":"10101","Data":{"__Message.error":"refresh token is not matched to the ..."}}}}`。
 * 注意业务码 **10101 在 `upstream-errors.traeCodeKind` 里被归为 deterministic
 * （换号无用）——与这里的真实语义相反**：那个分类针对的是**对话请求**里的
 * 账号/租户问题，而换票失败恰恰是「这个号用不了了，换号正有用」。
 *
 * 判据只看上游原文措辞（`exchange` 只回 `{ok,error}`，不带 status/raw）。
 * **认不出时不猜**，返回 false（按瞬时故障处理）——猜成「永久报废」会把
 * 能自愈的号永久踢出池，比不换号更糟。
 */
function isRefreshRejected(msg) {
  const s = String(msg || '');
  if (/refresh\s*token\s*(is\s*)?(invalid|not\s*matched|expired|revoked|not\s*found)/i.test(s)) return true;
  // 业务码兜底：10101/20101/10102 且同串提到 refresh
  return /"?(10101|20101|10102)"?/.test(s) && /refresh/i.test(s);
}

/**
 * 模型列表。
 *
 * 优先用上游下发的完整表（src/traework/models.js，带缓存）。**同步返回**是
 * 为了不破坏调用方：server.js 的 /v1/models 与 upstream-router 都是同步调它。
 * 所以这里只读缓存，未预热时回落静态表——首次请求由 warmupModels() 预热。
 */
function listModels() {
  return models.cachedModelIds();
}

/** 带元信息的模型条目（给 /v1/models 用，客户端据此显示真实模型名） */
function listModelEntries() {
  return models.cachedModelEntries();
}

/**
 * 预热模型表（进程启动时调一次，让 /v1/models 拿到完整列表）。
 *
 * 2026-11-16（P0-1）起**按账号各预热一份**：模型表里倍率/档位/max_mode/multimodal
 * 都是账号相关的，只预热「该区第一个号」等于让其它账号看着别人的能力表做判断。
 * 每区上限 `WARM_MAX_PER_REGION` 个账号——预热是启动期的批量请求，不能因为
 * 账号多就变成一次上游风暴；没预热的账号在它第一次接请求时按需拉（带单飞）。
 */
const WARM_MAX_PER_REGION = parseInt(process.env.DUMATE_TRAEWORK_MODELS_WARM_MAX || '3', 10);

async function warmupModels() {
  const jobs = [];
  for (const region of ['cn', 'intl']) {
    const accounts = models.accountsForRegion(region).slice(0, Math.max(1, WARM_MAX_PER_REGION));
    for (const a of accounts) {
      jobs.push(models.fetchModels({ region, accountId: a.id }).catch(() => null));
    }
    // 该区一个账号都没有时也拉一次：让「没有可用账号」这条错误如实出现在缓存/日志里
    if (!accounts.length) jobs.push(models.fetchModels({ region }).catch(() => null));
  }
  const results = (await Promise.all(jobs)).filter(Boolean);
  const oks = results.filter((r) => r && r.ok && Array.isArray(r.models) && r.models.length);
  // 返回值保持**单个结果**的形状：server.js 的启动日志读 m.ok / m.models.length。
  // 多作用域的事实放进 scopes/warmed，不让日志那句「N 个模型」变成 undefined。
  const largest = oks.slice().sort((a, b) => b.models.length - a.models.length)[0] || null;
  return {
    ok: !!largest,
    models: largest ? largest.models : [],
    error: largest ? '' : ((results.find((r) => r && r.error) || {}).error || 'unknown'),
    // 预热成功的作用域（账号级），日志/管理端都能核对；失败数单独计
    scopes: oks.map((r) => r.scope).filter(Boolean),
    warmed: oks.length,
    failed: results.length - oks.length,
  };
}

/**
 * 跑一次上游流。
 *
 * @param {string} bodyJson 出站请求体
 * @param {object} auth 账号
 * @param {string} model 上游模型名
 * @param {function|null} emit 流式回调（收 OpenAI chunk 的 JSON 串）；为 null 即非流式
 * @param {boolean} hold 是否给正文加缓冲门（只有「带工具的流式请求」需要）
 * @returns {Promise<{events:Array, gate:object|null, streamErr:object|null, fatal:Error|null}>}
 */
async function runAttempt(bodyJson, auth, model, emit, hold, post = chat.postStream) {
  const r = await post(bodyJson, auth);
  if (!r.stream) {
    return { fatal: new Error(`traework 请求失败: ${r.error || ('HTTP ' + r.status)}`) };
  }
  if (r.status >= 400) {
    let raw = '';
    try {
      const { StringDecoder } = require('string_decoder');
      const dec = new StringDecoder('utf8');
      raw = await new Promise((res) => {
        let b = '';
        r.stream.on('data', (x) => { b += dec.write(x); });
        r.stream.on('end', () => res(b + dec.end()));
      });
    } catch (e) { /* 忽略 */ }
    const err = new Error(`traework ${r.status}: ${raw.slice(0, 200)}`);
    err.statusCode = r.status;
    return { fatal: err };
  }

  const events = [];
  let streamErr = null;
  const gate = (emit && hold) ? chat.createTextGate(emit, model, true) : null;

  await chat.readStream(r.stream, (evt) => {
    events.push(evt);
    // 上游报错**不能转给下游**：流式路径的 HTTP 头早已发出（恒 200），
    // 写进去客户端会当成数据帧收下，改不成 4xx 了。所以先记下来，
    // 流结束后统一抛，让上层按错误处理。
    const e = chat.eventError(evt);
    if (e && !streamErr) streamErr = e;

    if (gate) { gate.onEvent(evt); return; }

    if (!emit) return;   // 非流式：只收集事件，聚合交给 chat.aggregate

    // 流式（未启用缓冲门）：把 output 事件转成 OpenAI chunk 形状回调出去
    if (evt.event === 'output') {
      emit(JSON.stringify(chat.toOpenAIChunk(evt, model)));
    } else if (evt.event === 'token_usage') {
      // 用量帧按 OpenAI 的 include_usage 约定补发（choices 空数组 + usage）。
      // 不补的话，流式请求在客户端与埋点里 token 恒为 0，
      // 「这轮花了多少」就再也对不上账。
      const d = evt.data || {};
      emit(JSON.stringify({
        id: 'traework', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
        choices: [],
        usage: {
          prompt_tokens: d.prompt_tokens || 0,
          completion_tokens: d.completion_tokens || 0,
          total_tokens: d.total_tokens || 0,
          completion_tokens_details: { reasoning_tokens: d.reasoning_tokens || 0 },
        },
      }));
    } else if (evt.event === 'done' && evt.data && evt.data.finish_reason) {
      // 终止原因按 OpenAI 约定补一帧。翻译器靠它判 completed/length——
      // 不补的话 length 截断会被当成正常收尾，客户端无从察觉。
      // 上游给出工具调用时 done 仍报 stop（见 chat.aggregate 内注释），
      // 这里与 gate / aggregate 同口径纠正。done 是最后一个事件，
      // events 里已收齐全部 output，扫一遍即可判定。
      let fr = evt.data.finish_reason;
      if (fr === 'stop' && events.some((x) => x.event === 'output'
        && Array.isArray(x.data && x.data.tool_calls) && x.data.tool_calls.length)) {
        fr = 'tool_calls';
      }
      emit(JSON.stringify({
        id: 'traework', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
        choices: [{ index: 0, delta: {}, finish_reason: fr }],
      }));
    }
  });

  return { events, gate, streamErr, fatal: null };
}

/** 上游报错事件 → 可抛的错误（流式与非流式共用同一套状态码口径） */
function upstreamError(streamErr) {
  const e = new Error(`traework ${streamErr.code}: ${streamErr.message}`);
  e.statusCode = streamErr.code >= 400 && streamErr.code < 600 ? streamErr.code : 400;
  e.upstreamCode = streamErr.code;
  return e;
}


/**
 * 这次失败是不是「账号凭证失效」（而不是上游临时故障）——P19 条目②。
 *
 * 为什么要单独判：send() 末尾是 if (lastErr) throw lastErr，凭证失效类错误
 * （换票被拒 refreshRejected / 上游 401 / 带凭证文案的 403）**没有 statusCode**，
 * 上层 respondDirectError 按 502 兜底、封套 code 恒为 upstream_error——于是
 * 「这个号要重新登录，重试一万次也没用」和「上游抖一下，重试就好」在客户端看来
 * 是同一个信号。归到 401 + code=auth_error 之后，客户端/面板能一眼分开。
 *
 * 刻意窄：403 只在文案里带凭证/授权/重登证据时才算（裸 403 更常见的是限流/风控，
 * 那类换号重试是有效的）；429 / 5xx / 超时一律不算。
 */
function isAuthFailure(e) {
  if (!e) return false;
  if (e.refreshRejected === true) return true;
  const st = Number(e.statusCode) || 0;
  if (st === 401) return true;
  if (st === 403) return upstreamErrors.isAuthReject(403, String(e.message || ''));
  return false;
}

/** 把「已选中账号后的最后一次失败」翻成对外错误：鉴权类改判 401 + auth_error，其余原样。 */
function lastErrorOut(err) {
  if (!isAuthFailure(err)) return err;
  const detail = String((err && err.message) || '').replace(/\s+/g, ' ').slice(0, 180);
  const e = new Error('traework 账号凭证失效（需到账号管理重新登录该账号）：' + detail);
  e.statusCode = 401;
  e.code = 'auth_error';
  e.authFailure = true;
  e.cause = err;
  return e;
}

/**
 * 模型名前置校验（2026-10-30，错误码实测后的产物）。
 *
 * llm_utils_chat 对未知模型名回流内 4001「param is invalid」（HTTP 200）——
 * 无信息量：客户端分不清是模型名错了还是别的参数坏了，还得白烧一次上游
 * 请求才知道。模型表缓存就绪且名字**完全不在表中**（含条目名下的自定义
 * 模型）时，网关直接 400 并列出可用模型；表没就绪或名字已知则放行，
 * 让上游当唯一的真相源（在表但不可见的模型照样透传）。
 */
function assertModelKnown(payload, model, region = '') {
  if (models.isKnownModel(model, region)) return;
  const usable = models.cachedModelIds(region || 'cn');
  const err = new Error(
    `模型 ${model} 不在 TRAE 模型表中。可用模型（部分）：${usable.slice(0, 8).join('、')}`
    + `${usable.length > 8 ? ' 等' : ''}`,
  );
  err.statusCode = 400;
  throw err;
}

/**
 * 图像输入的模型能力校验（2026-10-30 图像支持落地）。
 *
 * llm_utils_chat 对「带图像 + 非多模态模型」的上游行为未实测——与其赌上游
 * 报错或静默忽略（客户端以为发了图、模型却看不到），不如在网关侧明确拒绝。
 * 校验只挡**确知不支持**的：模型表就绪且 multimodal=false 才拦；表没就绪
 * （缓存空、拉取失败）放行——宁可不挡，也不能挡住能用的请求。
 *
 * 必须在选号之前：模型能力与账号无关，没必要为注定失败的请求占用池。
 */
async function assertImageSupport(payload, model, region = 'cn') {
  const msgs = Array.isArray(payload && payload.messages) ? payload.messages : [];
  const hasImage = msgs.some((m) => m && m.role === 'user' && images.hasImageContent(m.content));
  if (!hasImage) return;
  const meta = models.cachedMetaById(model, region);
  if (!meta || meta.multimodal) return;
  const mm = models.multimodalIds(region);
  const err = new Error(
    `模型 ${model} 不支持图像输入。可用多模态模型：${mm.slice(0, 6).join('、') || '（模型表暂不可用）'}`
    + `${mm.length > 6 ? ' 等' : ''}`,
  );
  err.statusCode = 400;
  throw err;
}

/** 按区域过滤账号（keys.region 的运行时约束）。'' = 不限；traework 账号缺省按国内 */
function accountsForRegion(usable, region) {
  if (!region) return usable;
  return usable.filter((a) => (String(a.region || 'cn').toLowerCase() === 'cn' ? 'cn' : 'intl') === region);
}

/**
 * 发对话请求（对外入口）。
 *
 * 显式降级（调研 P0-3）：默认关闭。开启后**只对确证的额度耗尽/订阅升级
 * 错误**再试一次备用模型或备用区域，且只限「第一尝试尚未吐出任何内容」。
 * 降级事实经 `opts.onDegraded` 交给网关写成 X-Trae-Degraded 响应头，
 * 绝不静默替换调用方指定的模型。
 */
async function send(payload, onChunk, opts = {}) {
  const cfg = traeRuntime.Load().degrade;
  if (cfg.enabled !== true) return sendOnce(payload, onChunk, opts);
  let emitted = false;
  const wrapped = onChunk ? (chunk) => { emitted = true; onChunk(chunk); } : null;
  try {
    return await sendOnce(payload, wrapped, opts);
  } catch (err) {
    if (emitted) throw err;                 // 客户端已经收到内容，收不回去
    const plan = degrade.plan(cfg, err, {
      model: payload && payload.model,
      region: opts.region || '',
      persona: !!opts.personalAssistant || String((payload && payload.model) || '').startsWith('traebao/'),
    });
    if (!plan) throw err;
    const retryPayload = { ...payload, ...(plan.model ? { model: plan.model } : {}) };
    const retryOpts = { ...opts, ...(plan.region ? { region: plan.region } : {}) };
    try {
      const out = await sendOnce(retryPayload, onChunk, retryOpts);
      if (opts.onDegraded) {
        try { opts.onDegraded(plan.header); } catch (e) { /* 上报失败不影响结果 */ }
      }
      return { ...out, degraded: { reason: plan.reason, model: plan.model, region: plan.region } };
    } catch (e2) {
      // 两次都失败：把第一次的真实错误交回去，别让备用模型的 400 盖住
      // 「原模型额度耗尽」这个根因；备用错误附在 message 里如实给出。
      const both = new Error(`${err.message}；降级到备用模型/区域后仍失败：${e2.message}`);
      both.statusCode = e2.statusCode || err.statusCode || 502;
      throw both;
    }
  }
}

/**
 * 单次对话（原 send 主体）。
 * @param {object} payload OpenAI 格式请求体
 * @param {function} [onChunk] 流式回调（收到解出来的 OpenAI 行）
 * @param {object} [opts] { reqId } 请求埋点的 id，用于把积分归因与日志精确配对
 */
let sendOnce = async (payload, onChunk, opts = {}) => runSendOnce(payload, onChunk, opts);

async function runSendOnce(payload, onChunk, opts = {}) {
  const rawModel = payload && payload.model ? String(payload.model) : '';
  // TRAE 宝身份（2026-11-03）：`traebao/` 前缀 → function=personal_assistant。
  // 与 traework/ **同一个账号池、同一份 Cloud-IDE-JWT 凭证、同一个后端**，
  // 差异只有对话身份——免费豁免（官方 11 月活动）绑定在 personal_assistant
  // 上（实测对照：同一请求 personal 0 credits / solo_agent_lite 0.05）。
  // 通道归属仍是 traework：池状态、埋点 channel、管理端账号卡全部复用。
  // 身份来源两处：模块直调时 payload.model 带前缀；经网关时 handleDirectChannel
  // 已把前缀剥成 route.model（reqBody.model = route.model），标记走 opts 传。
  const persona = rawModel.startsWith('traebao/') || !!opts.personalAssistant;
  if (persona) opts.personalAssistant = true;
  // TRAE 宝是国内身份（personal_assistant 的免费豁免与活动都在国内活动域），
  // 不让区域未限定的请求把它派给国际账号白撞一次上游 4001
  if (persona && opts.region !== 'cn') opts.region = 'cn';
  let model = rawModel.replace(/^(traework|traebao)\//, '');
  // 调用方的 auto 意图（剥前缀后的原始名，在 DEFAULT_MODEL 填充前判定）。
  // 不能看 payload.model——模块直调带 `traework/auto` 时它没剥前缀，
  // remote 分流会误判成显式模型（2026-11-06 真机验证抓到）。
  const isAuto = !model || model === 'auto';
  if (persona && (model === 'auto' || !model)) {
    // TRAE 宝自动档：**不传 config_name**，服务端自选（实测默认
    // deepseek-v4.1-flash__dev）。传了显式名反而换掉官方默认行为。
    model = '';
  } else if (persona) {
    // TRAE 宝的可用模型白名单（2026-11-03 实测 20 个 remote 模型逐个验证：
    // 只有 deepseek-v4.1-flash 可通，其余全部上游 4001「param is invalid」——
    // 与抓包一致：TRAE 宝的 model_config 事件就是 deepseek-v4.1-flash__dev，
    // 免费豁免绑定这个单一模型）。前置校验不烧上游请求；上游将来放开
    // 更多模型时白名单会过时——那时上游 4001 仍会兜底如实透传。
    if (model !== 'deepseek-v4.1-flash') {
      const e = new Error(
        `TRAE 宝身份（traebao/）只支持 deepseek-v4.1-flash（2026-11-03 实测，免费豁免绑定该模型）。`
        + `其他模型请走 traework/ 前缀（同一账号池，正常计费）`
      );
      e.statusCode = 400;
      throw e;
    }
  } else if (model === 'auto' || !model) {
    model = c.DEFAULT_MODEL;
  }
  // 前置校验按请求的区域限定走（'' = 未限定，两区任一命中即放行）。
  // 模型能力校验同因：区域未限定时按国内表判（与 /v1/models 的默认口径一致）。
  const region = opts.region === 'intl' ? 'intl' : (opts.region === 'cn' ? 'cn' : '');
  if (model) assertModelKnown(payload, model, region);
  await assertImageSupport(payload, model, region || 'cn');
  // 选号经池状态机：冷却/熔断/禁用/暂停/在途满跳过 + 会话粘性。
  // traework 单账号时代不做故障转移；多账号后由池提供「跳过坏号」能力，
  // 换号重试仍交给上层（一次会话内修不动模型行为问题）。
  const sessionKey = channelPool.sessionKeyFor(payload, opts);
  // 区域约束（API Key 的 region，2026-11-01）：'intl' → 只用国际账号。
  // 国际版已接入（2026-11-03）：没有国际账号时明确报出，而不是静默派给国内。
  let poolRegion = opts.region === 'intl' ? 'intl' : (opts.region === 'cn' ? 'cn' : '');
  // 模型-区域亲和（混合区域池的正确性）：glm-5.2 只在国内表、GPT 系只在
  // 国际表——不约束的话池子可能把国内模型派给国际账号，白撞一次上游。
  // 只在「有正据」时约束：该区域的模型表已就绪且**不含**此模型才算缺席；
  // 表没就绪（缓存空）不猜，维持普通轮询。deepseek-v4.1-flash 两区都有，
  // 两边都命中 → 不约束，池子按健康度选。
  if (!poolRegion && model) {
    const cnKnown = models.isKnownModel(model, 'cn');
    const intlKnown = models.isKnownModel(model, 'intl');
    if (cnKnown && !intlKnown) poolRegion = 'cn';
    else if (!cnKnown && intlKnown) poolRegion = 'intl';
  }
  // SOLO/IDE raw 链路是**纯国内**（国际 JWT 打国内 raw 端点恒 1001，真机实测
  // ——deepseek-v4.1-flash 两区都有、池把请求派给国际账号时 1001）。solo 启用
  // 且本请求会走 solo（纯文本、REMOTE=2 未接管显式模型）时强制国内选号，
  // 而不是选号后静默回落 utils_chat——那样 solo 对两区模型永远不生效。
  // 选号后若仍选中国际账号（无国内可用），soloEligible 的 region 校验回落。
  // remoteLevel/hasTools 声明在选号之后，这里用等价内联判定。
  const soloWanted = process.env.DUMATE_TRAEWORK_SOLO === '1'
    && !opts.personalAssistant && !!model
    && String(process.env.DUMATE_TRAEWORK_REMOTE || '') !== '2'
    && !(Array.isArray(payload && payload.tools) && payload.tools.length > 0);
  if (!poolRegion && soloWanted) poolRegion = 'cn';
  const runtime = traeRuntime.Load();
  // 模型开关（P0-4）：findModelUsable 只影响对话；签到/额度刷新仍走 findUsable
  const allUsable = accountsForRegion(authStore.findUsable(), poolRegion);
  const regionUsable = allUsable.filter((a) => a.modelEnabled !== false);
  // 积分优先 + 保留积分护栏（P2-13 / P2-16）：默认都关，行为逐字节不变
  const reserved = policy.guardCandidates(regionUsable, runtime.accountGuard);
  // 每日用量护栏（P2-16 另三项）：按当日已用 token / 积分 / (账号,模型) 拦截。
  // 数据源是本进程的落盘事实（requests.jsonl + credits 账本），不打上游。
  // **未知不拦**：account_id 或用量读不到的账号照常放行。
  let guarded = reserved;
  if (runtime.accountGuard.enabled === true
      && (runtime.accountGuard.dailyTokens > 0 || runtime.accountGuard.dailyCredits > 0 || runtime.accountGuard.modelTokens > 0)) {
    let usage = null;
    let creditsByAccount = null;
    try { usage = guard.usageNow({ channel: CHANNEL }); } catch (e) { usage = null; }
    try { creditsByAccount = require('./credits').creditsTodayByAccount(); } catch (e) { creditsByAccount = null; }
    if (usage) {
      const daily = guard.applyDaily(reserved.rows, runtime.accountGuard, {
        model, usage, creditsByAccount,
      });
      guarded = {
        rows: daily.rows,
        // 两类被拦原因合并给出，报错里能看出是「没钱」还是「用超了」
        blocked: reserved.blocked,
        blockedDaily: daily.blocked,
      };
    }
  }
  const usableAll = policy.orderCandidates(guarded.rows, runtime.pickStrategy);
  const usable = channelPool.filterCandidatesByKey(CHANNEL, usableAll, opts.key);
  if (!usable.length) {
    if (channelPool.hasAccountAllowlist(opts.key)) {
      const e = channelPool.accountAllowlistError(CHANNEL, opts.key);
      if (opts.attempts) {
        try { opts.attempts.add({ outcome: 'skip', reason: 'account_allowlist_blocked' }); } catch (err) { /* 埋点失败不影响请求 */ }
      }
      throw e;
    }
    const dailyMsg = guarded.blockedDaily && guarded.blockedDaily.length
      ? guard.blockedReason(guarded.blockedDaily) : '';
    const e = poolRegion === 'intl' && !allUsable.length
      ? new Error('TRAE 没有可用的国际账号（先到账号管理 → 添加账号 → 选「国际版」登录）。该请求的模型或 API Key 限定国际区域')
      : new Error(dailyMsg || policy.unavailableReason({
        total: allUsable.length,
        modelUsable: regionUsable.length,
        blocked: guarded.blocked,
      }));
    e.statusCode = 503;
    // 尝试链（P1-5）：池子空是**结论**，原因是「为什么空」——原样写进链
    if (opts.attempts) {
      try { opts.attempts.add({ outcome: 'skip', reason: `no_usable_account: ${String(e.message).slice(0, 90)}` }); }
      catch (err) { /* 埋点失败不影响请求 */ }
    }

    // 跨区容灾（调研 P0-3 子项，**默认关**）：本区**确实**一个可用账号都没有
    // 时才考虑对方区。三条边界，缺一不可：
    //   1. API Key 没绑区域（poolRegion 为空）——钉了区域的 Key 跨区等于绕过鉴权；
    //   2. 对方区**真有账号**，且该模型在对方区的模型表里已知（否则白打一次 400）；
    //   3. 只试一次（opts.failoverTried），绝不来回弹。
    // 刻意不做「一遇 429 就跨区」：那会把限流掩盖成「换个区的账号就好了」。
    const curRegion = c.normalizeRegion(allUsable.length ? c.regionOf(allUsable[0]) : (opts.region || 'cn'));
    const foPlan = failover.plan({
      cfg: runtime.crossRegionFailover,
      poolRegion,
      curRegion,
      model,
      tried: opts.failoverTried === true,
      hasAccount: (reg) => models.accountsForRegion(reg).length > 0,
      // 必须**正向确认**：`isKnownModel` 在「该区表没预热」时是放行语义（true），
      // 拿它单独判定等于在没有证据时就把请求发到对方区。要求该区缓存已就绪。
      known: (m, reg) => models.hasCache(reg) && models.isKnownModel(m, reg),
    });
    if (foPlan) {
      try {
        const out = await runSendOnce(payload, onChunk, { ...opts, region: foPlan.to, failoverTried: true });
        if (opts.attempts) {
          try { opts.attempts.add({ outcome: 'failover', reason: `${foPlan.from}->${foPlan.to}` }); }
          catch (err) { /* 同上 */ }
        }
        // 容灾事实必须可见（与降级同一个纪律：绝不静默换区域）
        if (opts.onFailover) {
          try { opts.onFailover(`${foPlan.from}->${foPlan.to}`); } catch (err) { /* 上报失败不影响结果 */ }
        }
        return out;
      } catch (e2) {
        // 两次都没账号：把「对方区也不行」附在原始错误后面，别让第二次的
        // 503 盖住「本区为什么不可用」这个根因
        e.message = `${e.message}；跨区 ${foPlan.from}->${foPlan.to} 仍失败：${e2.message}`;
      }
    }
    throw e;
  }
  // 选号 + 换票 + 请求（2026-11-28 重写：换号与 401 自愈都是这一层的职责）。
  //
  // 三次真机事故驱动了这个结构：
  //   1. 导入的过期账号（access 过期 + refresh 被拒 10101）被池选中后，旧实现
  //      `ensureFresh` 直接 throw，**整个请求失败**，健康账号就在旁边没被用到
  //      ——表现为「TRAE 明明有号却全失败」。
  //   2. 换票失败分两类（判据 `isRefreshRejected`）：
  //        · 凭证彻底废了（refreshRejected）→ 记 lastError + 标 refreshRetiredAt
  //          （后续请求不再每次白撞换票端点）+ 换下一个
  //        · 网络抖/上游临时故障 → 喂池（按 classify 冷却）+ 换下一个
  //   3. `needsRefresh` 只按 expiresAt 推断，**上游的 401 才是真相**。实测
  //      intl 三号 expiresAt 都还没到（12-08）但 refresh 早已失效——按窗口等
  //      等于让它们白撞一整天。401 的第一响应是**刷新同一账号再试一次**
  //      （WorkBuddy hub #441 同源），刷新被拒才判死换号。
  //
  // 最多换 3 个号（整池坏号时不能把上游打成风暴——每次换号都伴随一次换票
  // 请求），每号至多一次 401 刷新重试。
  const triedIds = new Set();
  const refreshedIds = new Set();
  const listUsable = usable.slice();
  let lastErr = null;
  let defaultsApplied = false;

  // 默认思考档（P0-4，2026-11-16）：客户端没给档位时按运行态配置套一个默认值。
  // 三条边界都压在这一层，因为这里才同时具备「本次账号」与「本次模型」：
  //   · 只认**这个账号**的 descriptor（档位能力随账号/套餐不同）；
  //   · descriptor 没声明支持 → 不套（表没预热时同样不套）；
  //   · 客户端显式给了任何形态的档位 → 一律不动。
  // 套用/未套用都经 onReasoning 上报，网关写 X-Reasoning-Applied 与埋点。
  // **只对第一个选中账号执行一次**（与改造前等价）：换号重算会把已替换的
  // payload 再套一遍，而档位是请求级默认值，不该随账号漂移。
  const applyDefaultReasoning = (auth) => {
    if (defaultsApplied) return;
    defaultsApplied = true;
    try {
      const table = runtime.defaultReasoning;
      if (model && table && typeof table === 'object' && Object.keys(table).length) {
        const meta = models.cachedMetaById(model, c.regionOf(auth) === 'intl' ? 'intl' : 'cn', { accountId: auth.id });
        const effortRes = reasoningApply.applyDefault(payload, {
          table, model, supported: meta ? meta.reasoningEfforts : null,
        });
        if (effortRes.applied) payload = effortRes.payload;
        if (opts.onReasoning) { try { opts.onReasoning(effortRes); } catch (e) { /* 上报失败不影响请求 */ } }
        // 只在「真的套了」或「配了但没生效」时打日志——配置为空时不该刷屏
        if (effortRes.applied) {
          console.log(`[traework] 默认思考档 ${effortRes.effective}（model=${model}${effortRes.note ? `，${effortRes.note}` : ''}）`);
        } else if (effortRes.requested) {
          console.log(`[traework] 默认思考档未生效：${effortRes.note}（model=${model}）`);
        }
      }
    } catch (e) { /* 默认档是增强项：出任何问题都不影响请求本身 */ }
  };

  // 请求主体：用这个账号把这个请求完整发一次（链路分流 + 成功/失败喂池）。
  // 抽成函数是为了让「同账号 401 刷新后重试」与「换号」共用同一段逻辑——
  // 旧结构把主体直接写在函数体里，只能换号不能重试。release 在 finally，
  // 调用方走哪条路都不会漏放 in_flight 名额。
  const attemptRequest = async (auth, uid, accountName) => {
    applyDefaultReasoning(auth);

    try {
      // Remote 链路（2026-11-01，P2-16）：DUMATE_TRAEWORK_REMOTE=1 时，**纯文本的
      // auto 档请求**走 remote（逐轮账单可查、上游自选模型）。边界刻意收窄：
      //   · 带 tools 的请求**永不收**——remote 协议没有 tools 槽（Trae2api-cn
      //     明文 "tools remain owned by the API caller"），把网关的 function
      //     calling 降级进 query 没有实测证据上游会走原生 tool_calls。
      //   · 显式模型名（2026-11-05，P2-13.1）：DUMATE_TRAEWORK_REMOTE=2 时经
      //     **manual 策略**走 remote——Trae2api-cn 实测：manual 请求省略完整
      //     custom_model 对象会被上游**静默落默认档**，所以必须带模型表的
      //     上游原始 config（models.normalize 的 customModel 字段）。
      //     表不可用/模型不在表 = 回落 utils_chat（显式名在 utils_chat 本来
      //     就能跑，没有静默换模型问题）。
      // 实际模型由 model_config 事件上报（auto 档上游自选，实测 Doubao 系）。
      const remoteLevel = process.env.DUMATE_TRAEWORK_REMOTE === '1' ? 1
        : process.env.DUMATE_TRAEWORK_REMOTE === '2' ? 2 : 0;
      const hasTools = Array.isArray(payload && payload.tools) && payload.tools.length > 0;
      // isAuto 在模型名解析处按剥前缀后的原始意图判定（本函数上方）
      // remote 链路是纯国内的（remoteBaseOf 对 intl 如实拒绝）——国际账号不走
      // linkOverride（2026-11-06，ChatLab 链路实验）：显式指定链路时压过自动
      // 分流。'utils' 一律走 utils_chat；'solo' 强制 solo（REMOTE 接管也压过，
      // tools 请求如实失败——上游 400 已知）；'remote' 要求 REMOTE=2（manual
      // 策略是它的能力，=1 的 auto 策略接不了显式模型），否则 400 明确报出。
      const linkOverride = opts.linkOverride === 'utils' || opts.linkOverride === 'solo'
        || opts.linkOverride === 'remote' ? opts.linkOverride : '';
      const remoteEligible = linkOverride === 'utils' || linkOverride === 'solo' ? false
        : linkOverride === 'remote'
          ? (remoteLevel === 2 && c.regionOf(auth) !== 'intl')
          : (remoteLevel > 0 && !hasTools && c.regionOf(auth) !== 'intl'
            && (remoteLevel === 2 || isAuto));
      if (linkOverride === 'remote' && remoteLevel !== 2) {
        const e = new Error('remote 链路需要 DUMATE_TRAEWORK_REMOTE=2（manual 策略），当前未开启');
        e.statusCode = 400;
        throw e;
      }
      // level 2 的显式模型：取模型表原始 config（取不到回落 utils_chat）。
      // effortPayload：原始请求体——manual 策略下解析思考档位写入 custom_model。
      // maxMode：单次 trae_max_mode / env 开关（descriptor 硬门在 createSession）
      let remoteOpts = null;
      if (remoteEligible && (remoteLevel === 2 || linkOverride === 'remote')) {
        try {
          const remoteMod = require('./remote');
          const rows = await models.fetchModels({ region: c.regionOf(auth) === 'intl' ? 'intl' : 'cn', accountId: auth.id });
          const hit = (rows.models || []).find((m) => m.id === model);
          if (hit && hit.customModel) {
            remoteOpts = {
              model, strategy: 'manual', customModelRow: hit, effortPayload: payload,
              maxMode: remoteMod.maxModeRequested(model, payload, runtime.maxMode),
            };
          }
        } catch (e) { /* 表不可用回落 utils_chat */ }
      }
      // SOLO/IDE raw 链路（2026-11-06，#12）：DUMATE_TRAEWORK_SOLO=1 且显式模型
      // 且模型表条目可用。**第一版只接纯文本**——tools 的原生槽形状待证据
      // （带 tools 实测上游 400，仍走 utils_chat）；纯文本在 REMOTE 开启时仍
      // 优先 remote（已验证 + 逐轮账单）。链路互斥：remote > solo(text) > utils_chat。
      // **纯国内**（与 remote 同边界）：国际 JWT 打国内 raw 端点恒 1001
      // （真机实测：deepseek-v4.1-flash 两区都有、池把请求派给国际账号时 1001）。
      let soloTransport = null;
      const soloEligible = (linkOverride === 'solo' || (process.env.DUMATE_TRAEWORK_SOLO === '1' && linkOverride !== 'utils' && linkOverride !== 'remote'))
        && !persona && !!model && !remoteOpts && !remoteEligible && c.regionOf(auth) !== 'intl';
      if (soloEligible) {
        try {
          const rows = await models.fetchModels({ region: c.regionOf(auth) === 'intl' ? 'intl' : 'cn', accountId: auth.id });
          const hit = (rows.models || []).find((m) => m.id === model);
          if (hit && hit.customModel) {
            const solo = require('./solo');
            const fn = 'solo_agent';
            soloTransport = {
              post: (b, a) => solo.postSoloStream(b, a, fn),
              makeBody: (meta) => solo.buildBody(payload, hit, meta, { model, rawChatFunction: fn }),
            };
          }
        } catch (e) { /* 表不可用回落 utils_chat */ }
      }
      // 链路上报（埋点 link 字段的数据源）：与 onAccount 同构——实际走哪条链
      // 只有 send 知道，回调在分流确定后立即触发（无论成败，失败也是链路事实）
      if (opts.onLink) {
        const link = remoteEligible && (remoteLevel === 1 || remoteOpts) ? 'remote'
          : soloTransport ? 'solo' : 'utils_chat';
        try { opts.onLink(link, persona ? 'traebao' : 'utils_chat'); } catch (e) { /* 上报失败不影响请求 */ }
      }
      const result = remoteEligible && (remoteLevel === 1 || remoteOpts)
        ? await runRemoteConversation(auth, payload, onChunk, opts, model, remoteOpts)
        : await runConversation(auth, payload, onChunk, opts, model, soloTransport);
      if (opts.attempts) {
        try {
          opts.attempts.add({
            accountId: auth.id, account: accountName, outcome: 'ok',
            ms: Date.now() - startedAtOf(opts),
          });
        } catch (e2) { /* 埋点失败不影响请求 */ }
      }
      // 成功喂池：清熔断/软退避/防误杀计数（修复重试属于模型行为，不算失败）
      channelPool.noteSuccess(CHANNEL, auth.id);
      // lastError 是「最近一次结果」，不是「历史故障」（qwenwork 2026-10-02 同款
      // 修复，TRAE 当年漏了这条不变量）：成功即清除。不清的话一次瞬时限流会
      // 永久挂在账号卡上——实测（2026-11-02）：测150 在 09:27 撞一次 3004 限流
      // 后又有 50 次成功请求，牌子却一直挂着，被读成「当前故障」。
      // 只在确实有 lastError 时才写盘，避免每次成功都触发一次文件写入。
      if (auth.lastError) {
        try { authStore.patch(auth.id, { lastError: '' }); }
        catch (e) { /* 清标记失败不影响请求结果 */ }
      }
      return result;
    } catch (e) {
      if (opts.attempts) {
        try {
          const cls = upstreamErrors.classify({ status: Number(e.statusCode) || 0, message: e.message, model });
          opts.attempts.add({
            accountId: auth.id, account: accountName, outcome: 'error',
            reason: `${cls.kind || 'unknown'}:${Number(e.statusCode) || 0}`,
            ms: Date.now() - startedAtOf(opts),
          });
        } catch (e2) { /* 埋点失败不影响请求 */ }
      }
      // 探针模式（opts.probe）不喂池、不写 lastError：错误照常上抛如实展示
      if (!opts.probe) {
        channelPool.noteError(CHANNEL, auth.id, { status: Number(e.statusCode) || 0, message: e.message, model });
        try { authStore.patch(auth.id, { lastError: normalizeError(e.message) }); } catch (err) { /* 记不下不影响 */ }
      }
      throw e;
    } finally {
      channelPool.release(uid);
    }
  };

  for (let round = 0; round < 3; round++) {
    const sel = channelPool.pickCandidate(CHANNEL, listUsable, {
      sessionKey, model,
      // FEFO：集合非空时候选先限制在临期账号内（快照由管理端 /credits 写）
      expiring: fefoUidSet(),
      // 已失败（换票被拒 / 401 刷新被拒）的号不再参与本轮选号
      // （否则 pickCandidate 会把它再选回来）
      exclude: triedIds.size ? [...triedIds] : undefined,
      key: opts.key,
    });
    if (!sel) break;
    triedIds.add(sel.account.id);
    let auth;
    try {
      auth = await ensureFresh(sel.account);
    } catch (e) {
      lastErr = e;
      // 换票失败也进池：网络类按熔断计数，凭证失效类按防误杀计数（classify 判）。
      // 探针模式（opts.probe）不喂池——观测动作不把健康账号打成冷却。
      if (!opts.probe) {
        channelPool.noteError(CHANNEL, sel.account.id, { status: Number(e.statusCode) || 0, message: e.message, model });
      }
      channelPool.release(sel.uid);
      // 凭证彻底废了：标记退场，让管理端看见「这个号要重新登录」，
      // 也让后续请求不必每次都先撞一次换票失败。
      if (e.refreshRejected) {
        try {
          authStore.patch(sel.account.id, {
            lastError: normalizeError(`凭证失效（需重新登录）: ${e.message}`),
            refreshRetiredAt: Date.now(),
          });
        } catch (e2) { /* 标记失败不影响换号 */ }
      }
      if (opts.attempts) {
        try {
          opts.attempts.add({
            accountId: sel.account.id, account: sel.account.nickname || sel.account.uid || '',
            outcome: 'error',
            reason: e.refreshRejected ? 'refresh_rejected（凭证失效，换号）' : 'refresh_failed（换号重试）',
          });
        } catch (e3) { /* 埋点失败不影响请求 */ }
      }
      continue;
    }
    const { uid } = sel;
    const accountName = auth.nickname || auth.uid || `账号 ${auth.id}`;
    // 尝试链（P1-5）：谁被选中、选它时的选号策略（策略本身也是「为什么是它」的一部分）
    if (opts.attempts) {
      try {
        opts.attempts.add({
          accountId: auth.id, account: accountName, outcome: 'picked',
          // 这里**不能**引用 remoteEligible / remoteOpts：它们在 attemptRequest
          // 里才声明，引用会抛 ReferenceError 并被吞掉——第一次实现就是这么把
          // picked 条目静默丢掉的（链里只剩 error，看起来像"没选号就失败了"）。
          // 链路归属由 onLink 单独上报，这里只写选号策略。
          reason: `strategy=${runtime.pickStrategy || 'round-robin'}`,
        });
      } catch (e2) { /* 埋点失败不影响请求 */ }
    }
    if (opts.onAccount) {
      // 第二个参数是账号 id：计费自检探针要按 id 回读该账号的 consumed 增量
      // （名字可能重名）。既有调用方只取第一个参数，不受影响。
      try { opts.onAccount(accountName, auth.id); } catch (e) { /* 上报失败不影响结果 */ }
    }
    try {
      return await attemptRequest(auth, uid, accountName);
    } catch (e) {
      lastErr = e;
      // 401 且**尚未吐出任何内容**才允许重试（流式已发内容收不回去，
      // 重试会让客户端看到两段回答）。`e.sent` 由 runConversation 标记。
      const is401 = Number(e.statusCode) === 401 && !e.sent;
      if (!is401 || opts.probe || refreshedIds.has(auth.id)) continue;
      refreshedIds.add(auth.id);
      if (opts.attempts) {
        try {
          opts.attempts.add({
            accountId: auth.id, account: accountName, outcome: 'skip',
            reason: 'refresh_on_401（access 被提前作废，刷新同账号重试）',
          });
        } catch (e3) { /* 埋点失败不影响请求 */ }
      }
      let freshAuth;
      try {
        freshAuth = await forceRefresh(auth);
      } catch (e2) {
        lastErr = e2;
        if (!opts.probe) {
          channelPool.noteError(CHANNEL, auth.id, { status: Number(e2.statusCode) || 401, message: e2.message, model });
        }
        // 刷新被拒 = 这个号彻底废了：标退场（与换票路径同一处置）
        if (e2.refreshRejected) {
          try {
            authStore.patch(auth.id, {
              lastError: normalizeError(`凭证失效（需重新登录）: ${e2.message}`),
              refreshRetiredAt: Date.now(),
            });
          } catch (e3) { /* 标记失败不影响换号 */ }
        }
        if (opts.attempts) {
          try {
            opts.attempts.add({
              accountId: auth.id, account: accountName, outcome: 'error',
              reason: e2.refreshRejected ? 'refresh_rejected（401 后刷新被拒，换号）' : 'refresh_failed（401 后刷新失败，换号）',
            });
          } catch (e3) { /* 埋点失败不影响请求 */ }
        }
        continue;
      }
      auth = freshAuth;
      try {
        return await attemptRequest(auth, uid, accountName);
      } catch (e2) {
        lastErr = e2;
        continue;
      }
    }
  }
  // 三种收场：没号可换 / 全部失败 / 池本来就空
  // P19-2：把「已选中账号后的最后失败」按原因分档——鉴权类给明确的鉴权错误码，
  // 真 5xx 保留可重试语义（状态码原样上抛，由 respondDirectError 成封套）。
  if (lastErr) throw lastErrorOut(lastErr);
  // P18-1：**软冷却必须与「禁用/熔断/在途满」分开**。
  // 软冷却 = 上游在限流，等几十秒就能过 → 429 + Retry-After，客户端自己退避重试；
  // 其余（禁用/熔断/在途满/暂停）要人介入或等更久 → 503。
  // 之前一律 503，等于把「等一下就好」报成「通道坏了」：客户端对 503 直接放弃，
  // 30 秒后本来能过也过不去。口径与 qoder / workbuddy（P17 已拆）保持一致。
  let av = null;
  try { av = channelPool.availability(CHANNEL, usable, { model, key: opts.key }); } catch (e) { av = null; }
  let err;
  if (av && av.softOnly && av.nextInMs > 0) {
    err = new Error(`TRAE Work 全部账号在冷却（限流或模型级冷却），${Math.ceil(av.nextInMs / 1000)} 秒后可重试`);
    err.statusCode = 429;
    err.throttled = true;
    err.retryAfterMs = av.nextInMs;
    // 429 的来源（issue #35）：池选号失败，本次请求没出网，网关挡的 → 'gateway'。
    err.rateLimitSource = 'gateway';
  } else {
    err = new Error('traework 没有可用账号（全部处于冷却/禁用/在途满，可到管理端账号池复活）');
    err.statusCode = 503;
  }
  if (opts.attempts) {
    try {
      opts.attempts.add({
        outcome: 'skip',
        reason: `pool_pick_failed（${err.statusCode === 429 ? 'soft_cooling' : '冷却/禁用/在途满'}）`,
      });
    } catch (e2) { /* 埋点失败不影响请求 */ }
  }
  throw err;
}

/** 档位观测：请求了档位就打一行——生效与被钳制都如实记录（Qoder P1 的
 *  教训：档位静默丢失用户无感，排障时无从下手） */
function logRemoteEffort(effort, model) {
  if (!effort || !effort.requested) return;
  console.log(effort.level
    ? `[traework] remote 思考档位 ${effort.level}（请求 ${effort.requested}，model=${model || 'auto'}）`
    : `[traework] remote 思考档位未生效：模型 descriptor 不支持 ${effort.requested}（model=${model || 'auto'}），上游落默认档`);
}

/** 1M Max 观测：请求了 max 就打一行——descriptor 没声明时如实说明 */
function logRemoteMax(maxMode, model) {
  if (!maxMode || !maxMode.requested) return;
  console.log(maxMode.applied
    ? `[traework] remote 1M Max 已启用（model=${model}，descriptor 显式声明 max_mode）`
    : `[traework] remote 1M Max 未启用：模型 descriptor 未声明 max_mode（model=${model}），按普通档执行`);
}

/**
 * Remote 链路的一次完整对话。auto 档（model 为空 = 上游自选）或显式模型
 * （remoteOpts.strategy='manual'，Trae2api-cn：省略完整 custom_model 会被
 * 上游静默落默认档）。事件形状见 remote.js 顶部注释。
 * 不做「播报即收尾」修复（remote 是执行型会话，观测形态不同，未实测不预编）；
 * 不做换号重试（会话粘在选定的账号上，失败如实抛给上层）。
 */
async function runRemoteConversation(auth, payload, onChunk, opts, model, remoteOpts) {
  const remote = require('./remote');
  const startedAt = Date.now();
  // turnId（2026-11-06）：remote 的记账键是创建会话返回的 message_id，settle
  // 前就已可知——直接传给 capture 落 turn_id + 异步查逐轮精确扣费。
  // 失败轮也传（事件流中途 error 时扣费可能已发生，messageId 失败分支同样有）
  const settle = (turnId) => {
    require('./credits')
      .capture(auth, { reqId: opts.reqId, model, startedAt, ...(turnId ? { turnId } : {}) })
      .catch(() => { /* 采集失败绝不影响已发出的响应 */ });
  };
  const messages = Array.isArray(payload && payload.messages) ? payload.messages : [];
  // createSession 的策略参数：auto 档 model 留空（上游自选）；manual 带请求
  // 模型 + 原始 config（bound 校验在 remote.manualFieldsOf 里，失败明确报错）
  const sessionOpts = remoteOpts && remoteOpts.strategy === 'manual'
    ? { messages, model: remoteOpts.model, mode: 'code', strategy: 'manual', customModelRow: remoteOpts.customModelRow }
    : { messages, model: '', mode: 'code' };
  const turnIdReport = (messageId) => {
    // Remote 的逐轮账单键是**创建会话返回的 message_id**（2026-11-01 真机实测：
    // 拿它查 get_session_usage 返回真实 amount_float 与明细——utils_chat 链路
    // 拿不到的 turn id 在这条链路上有）。计费自检探针经此自动切精确口径。
    if (opts.onTurnId && messageId) {
      try { opts.onTurnId(messageId, auth); } catch (e) { /* 上报失败不影响响应 */ }
    }
  };

  // ---- 非流式：聚合整轮 ----
  if (!onChunk) {
    const r = await remote.runTurn(auth, sessionOpts);
    settle(r.messageId);
    if (!r.ok) {
      const e = new Error(r.error);
      e.statusCode = Number(r.status) || 502;
      throw e;
    }
    logRemoteEffort(r.effort, sessionOpts.model);
    logRemoteMax(r.maxMode, sessionOpts.model);
    turnIdReport(r.messageId);
    return r.aggregate;
  }

  // ---- 流式：plan_item 快照 → content/reasoning delta，usage/finish 补帧 ----
  const text = remote.textAccumulator();
  const reasoning = remote.textAccumulator();
  const chunk = (delta, finishReason) => JSON.stringify({
    id: 'traework', object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finishReason || null }],
  });
  let errData = null;
  let finishData = null;
  const cs = await remote.createSession(auth, sessionOpts);
  if (!cs.ok) {
    const e = new Error(cs.error);
    e.statusCode = Number(cs.status) || 502;
    throw e;
  }
  logRemoteEffort(cs.effort, sessionOpts.model);
  logRemoteMax(cs.maxMode, sessionOpts.model);
  const sr = await remote.streamEvents(auth, cs.sessionId, cs.messageId, (ev) => {
    const d = ev.data || {};
    if (ev.event === 'plan_item') {
      const td = text.push(d.thought);
      if (td) onChunk(chunk({ content: td }));
      const rd = reasoning.push(d.reasoning_content);
      if (rd) onChunk(chunk({ reasoning_content: rd }));
    } else if (ev.event === 'token_usage') {
      // 缓存字段透传与聚合出口同口径（remoteUsageOf：读命中镜像标准位、写缓存平铺）
      onChunk(JSON.stringify({
        id: 'traework', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
        choices: [],
        usage: remote.remoteUsageOf(d),
      }));
    } else if (ev.event === 'done') {
      finishData = d;
      // remote 的 done.status 实测恒 "completed"；非 completed 在流后抛错
      onChunk(chunk({}, 'stop'));
    } else if (ev.event === 'error') {
      errData = d;
    }
  }, {});
  settle(cs.messageId);
  if (errData) {
    const e = new Error(`traework remote ${errData.code || ''}: ${errData.message || '上游错误'}`);
    e.statusCode = 502;
    throw e;
  }
  if (!sr.ok) {
    const e = new Error(sr.error);
    e.statusCode = 502;
    throw e;
  }
  turnIdReport(cs.messageId);
  // 返回值与 runConversation 的流式返回对齐：聚合形状（调用方只用其存在性）
  const agg = remote.aggregateEvents([], model);
  agg.choices[0].message.content = text.value();
  agg.usage = null;
  return agg;
}

/**
 * 一次完整对话（原 send 主体）：选号之后的事——构造请求体、修复重试、
 * 积分归因采集。成败喂池统一在 send 里做，这里不碰池。
 *
 * transport（2026-11-06，#12）：SOLO/IDE raw 链路的接缝——
 *   { post: (bodyJson, auth) => stream, makeBody: (meta) => {body}|{error} }
 *   post 换成 solo.postSoloStream（端点候选链内聚在 solo.js），makeBody 延迟
 *   构造 raw 请求体（meta.sessionId 账单键在本函数内生成后回传给调用方的
 *   turnId 上报）。null = utils_chat（默认）。
 */
async function runConversation(auth, payload, onChunk, opts, model, transport = null) {
  const meta = {};
  // persona（TRAE 宝）模式下 model 为空 = 自动档：buildBody 不写 config_name。
  // 埋点/账本的 model 字段用 'traebao/auto' 占位（空串会让归因行没法归因模型），
  // 协议体里保持无 config_name——显示名与协议名分开，别混。
  const persona = !!opts.personalAssistant;
  let body;
  if (transport && transport.makeBody) {
    const built = transport.makeBody(meta);
    if (built.error) {
      const e = new Error(built.error);
      e.statusCode = 400;
      throw e;
    }
    body = built.body;
  } else {
    body = chat.buildBody(payload, model, meta, { persona });
  }
  const post = (transport && transport.post) || chat.postStream;
  const ledgerModel = persona && !model ? 'traebao/auto' : model;
  const startedAt = Date.now();

  // 账号上报已在 send 里做过（选号完成即上报），这里只管发请求与采集。

  // 积分归因：**必须在请求完成后**采集（请求要几秒，提前读会读到没结算的状态）。
  // 不 await —— 采集在响应发出后进行，不占请求延迟。
  // 记的是**本次实际使用的账号**（send 经池选出的那个），多账号下
  // 「池里的第一个」与「实际用的那个」不是一回事。
  // turnId（2026-11-06）：buildBody 主动写的 session_id 是**请求级账单键**
  // （上游按请求体 session_id 累计商业账单——Trae2api-cn 对旧版端点的实测；
  // persona 链路 2026-11-03 同款实测）。buildBody 后即可知，两条 utils_chat
  // 链路（persona/solo_work_lite）统一传；remote 链路用 message_id。
  // 修复轮共用同一账单键，查回的是该序列的累计扣费，如实记录。
  const ledgerTurnId = meta.sessionId || null;
  const settle = () => {
    require('./credits')
      .capture(auth, {
        reqId: opts.reqId, model: ledgerModel, startedAt,
        ...(ledgerTurnId ? { turnId: ledgerTurnId } : {}),
      })
      .catch(() => { /* 采集失败绝不影响已发出的响应 */ });
  };

  // ---- 非流式：聚合整轮，同样做「播报即收尾」修复 ----
  if (!onChunk) {
    let attempt = 0;
    let curBody = body;
    let agg = null;
    let fatal = null;
    let lastEvents = null;
    for (;;) {
      const r = await runAttempt(curBody, auth, ledgerModel, null, false, post);
      settle();
      if (r.fatal) { fatal = r.fatal; break; }
      if (r.streamErr) { fatal = upstreamError(r.streamErr); break; }
      lastEvents = r.events;
      agg = chat.aggregate(r.events, ledgerModel);
      const msg = (agg.choices && agg.choices[0] && agg.choices[0].message) || {};
      const hasCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
      if (hasCalls || !needsRepair(meta, msg.content) || attempt >= chat.repairMax()) break;
      attempt++;
      const nudged = chat.withRepairNudge(curBody);
      if (!nudged) break;
      curBody = nudged;
      logRepair(opts.reqId, attempt, msg.content);
    }
    if (fatal) throw fatal;
    // 逐轮账单的 turn id（计费自检探针用）：取**最终那一轮**的 id，
    // 修复轮的请求已重建，前面几轮的 id 与本次交付内容无关。
    // buildBody 主动写的 meta.sessionId 是请求级账单键（两条 utils_chat
    // 链路统一，2026-11-06 真机实测非 persona 查它返回真实 credits）；
    // 流事件里若还有 reply_to_message_id/user_message_id 则优先取它
    // （turnIdOf 的语义不变，session_id 只兜底——与 10-31「不拿 session_id
    // 兜底」的区别：那是流 metadata 里上游自分配的 id，这里是主动写的键）。
    if (opts.onTurnId) {
      try {
        const tid = chat.turnIdOf(lastEvents) || (meta.sessionId || null);
        if (tid) opts.onTurnId(tid, auth);
      } catch (e) { /* 上报失败不影响响应 */ }
    }
    return agg;
  }

  // ---- 流式：正文先缓冲，整轮结束再判定是否需要重试 ----
  // 详见 src/traework/chat.js 顶部「播报即收尾」的实测数据。
  let attempt = 0;
  let curBody = body;
  let res = null;
  for (;;) {
    res = await runAttempt(curBody, auth, ledgerModel, onChunk, needsRepair(meta, ''), post);
    settle();
    if (res.fatal || res.streamErr) break;
    if (!res.gate) break;
    const g = res.gate.result();
    // 已经转为直发（正文超长 / 出现过工具调用）→ 这是正常一轮，收尾
    if (g.live || g.toolCalls > 0) break;
    if (!chat.looksUnfinished(g.text)) break;
    if (attempt >= chat.repairMax()) break;
    attempt++;
    const nudged = chat.withRepairNudge(curBody);
    if (!nudged) break;
    curBody = nudged;
    logRepair(opts.reqId, attempt, g.text);
  }

  // finish() 内的 DSML fail-closed（leak 分支）会抛错：reasoning 帧此前已直发
  // （缓冲门对 reasoning 不扣），必须如实标 sent，否则上层会当成「没开始输出」
  // 而换号重试——客户端就会看到两段内容。
  if (res && res.gate) {
    try {
      res.gate.finish();
    } catch (e) {
      e.sent = true;
      throw e;
    }
  }
  if (res && res.fatal) throw res.fatal;
  if (res && res.streamErr) throw upstreamError(res.streamErr);
  // TRAE 宝流式同样上报 session_id（见非流式分支的注释——上游按它记账，
  // 计费自检的精确口径靠它）。utils_chat（solo_work_lite）链路维持不报。
  if (persona && meta.sessionId && opts.onTurnId) {
    try { opts.onTurnId(meta.sessionId, auth); } catch (e) { /* 上报失败不影响响应 */ }
  }
  return { streamed: true };
}

/** 这一轮该不该重试：请求确实带了工具，且回复没调工具又说还有下一步 */
function needsRepair(meta, text) {
  if (chat.repairMax() <= 0) return false;
  if (!meta || !meta.toolCount) return false;
  return chat.looksUnfinished(text);
}

/** 修复触发时留一行日志——这是「模型行为」而不是「网关行为」，不记下来就无从归因。
 *  带上被丢弃的正文片段，用来区分「真·播报即收尾」与「判据误伤」（两者处置完全不同）。 */

/** 尝试链的计时起点：优先用调用方给的 startedAt（与埋点同源），否则不填 ms */
function startedAtOf(opts) {
  const t = Number(opts && opts.startedAt);
  return Number.isFinite(t) && t > 0 ? t : NaN;
}

function logRepair(reqId, attempt, text) {
  try {
    const snip = String(text || '').replace(/\s+/g, ' ').slice(0, 120);
    console.log(`[traework] 播报即收尾：第 ${attempt} 次重试（req_id=${reqId || '-'}）丢弃正文=「${snip}」`);
  } catch (e) { /* 日志失败不影响请求 */ }
}

module.exports = {
  status, send, listModels, listModelEntries, warmupModels, pickAccount,
  // FEFO 集合推导导出：端到端回归用（verify-expiring-fefo.js）
  fefoUidSet,
  // 仅测试注入：降级编排的「单次尝试」接缝（不供生产调用方使用）。
  // send 调的是 sendOnce，测试可临时替换它来验证「重试/不重试/响应头」三条路径。
  internals: {
    setSendOnce: (fn) => { if (typeof fn === 'function') sendOnce = fn; },
    resetSendOnce: () => { sendOnce = runSendOnce; },
    // 换票失败的「凭证是否彻底废了」判据（纯函数，供单测直接打）
    isRefreshRejected,
    // P19-2：lastErr 归因判据（纯函数，供单测直接打）
    isAuthFailure,
  },
  DEFAULT_MODEL: c.DEFAULT_MODEL,
};
