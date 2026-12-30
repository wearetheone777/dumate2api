// src/qwenwork/index.js - 千问办公通道对外入口
//
// 上层（server.js / upstream-router.js）只跟这个文件打交道，不碰 wasm、
// 凭证、COSY 签名的细节。
//
// 凭证形态（2026-09-25 改）：以前只读官方客户端的 auth-v2.dat（单账号），
// 现在改成**自持凭证账号池**（data/qwenwork-accounts.json，见 auth.js），
// 与 TRAE Work 同构。选号是「指定主账号 + 故障时转移」。
//
// 导出两个形态，与搭子路径的调用习惯对齐：
//   - chatCompletion(payload)  → 聚合后的 chat.completion 对象（非流式）
//   - chatCompletionStream(payload, onChunk) → 逐块回调 OpenAI chunk
const chat = require('./chat');
const { normalizeUsageCache } = require('../usage-norm');
const bridge = require('./bridge');
const authStore = require('./auth');
const constants = require('./constants');
const wasmPath = require('./wasm-path');
const credits = require('./credits');
const { normalizeError } = require('../errtext');
// 「这个模型对这个账号不可用」（403 + 模型文案）判据单一来源：P66 ③ 的降级链、
// 池的模型级负缓存、管理端矩阵视图都读它，写三份正则必然漂移
const { isThrottle, isModelUnavailable } = require('../upstream-errors');
// 「播报即收尾」（共享判定与缓冲门，见 src/repair.js）
const repair = require('../repair');
const crypto = require('crypto');
// 选号接缝（集成阶段）：冷却/熔断/粘性/在途帽统一走池状态机。
// 通道在池里的 uid 键位 = 'qwenwork:<id>'（channel-pool.js 统一裁决）。
const channelPool = require('../channel-pool');
const CHANNEL = 'qwenwork';
// 「无可用账号」归因（2026-11-27 融合 P0-2）：把池的 availability() 结果
// 压成四态文案 + 冷却概况，替代原来的笼统「没有可用账号」。
const cooldown = require('./cooldown');
const modelOverrides = require('./model-overrides');
// 动态模型目录（2026-12-30，P60 P1-⑤）：本文件只同步读缓存；后台刷新在 fetchModelList
const chatModes = require('./chat-modes');
// FEFO（临期积分优先）：数据源 expiring.js（写方是管理端 /accounts）
const expiringSnap = require('../expiring');
// 确定性会话 UUID（P66 ②，默认关）：见 session-uuid.js 头注释
const sessionUuid = require('./session-uuid');
// 模型降级链（P66 ③，默认关）：纯逻辑在 degrade.js，编排在下面的 send
const degrade = require('./degrade');

// 临期账号的池 uid 集合（accountIds 给 Set<string>，池键位是 'qwenwork:<id>'）。
// null = FEFO 关闭 / 快照陈旧 / 窗口内无临期——走普通轮询，不报错。
function fefoUidSet() {
  const ids = expiringSnap.accountIds(CHANNEL);
  if (!ids) return null;
  const out = new Set();
  for (const id of ids) out.add(channelPool.uidOf(CHANNEL, id));
  return out;
}
// 出站代理工厂（E 包接线）：runOnce 按账号解析 agent
const proxyAgent = require('../proxy-agent');

// 在飞请求计数。积分归因在并发下有个本质限制：两个请求同时在飞时，
// 「前后差值」分不清是谁消耗的——总和正确，单项归属不准。
// 所以并发时如实标记 concurrent，而不是假装精确。
let inFlight = 0;

/** 预热：解析 wasm 路径。失败要早失败，别等到第一个请求才炸 */
function warmup() {
  return bridge.warmup();
}

/** 通道是否可用：签名方式就绪 + 至少有一个可用账号 */
function status() {
  const usable = authStore.findUsable();
  const mode = bridge.signer();
  // 本地签名（默认）没有任何外部依赖，只有 wasm 模式才需要探测 wasm 文件
  const w = mode === 'wasm' ? wasmPath.resolveDetailed() : null;
  const signerReady = mode === 'local' || !!w;
  return {
    ready: !!(signerReady && usable.length),
    signer: mode,
    wasm: w ? { file: w.file, version: w.version } : null,
    loggedIn: usable.length > 0,
    accounts: usable.length,
    // G1 MaaS 备选链路：只暴露元数据，不暴露 accessKey
    maas: require('./maas').meta(),
    // 动态桌面目录（P1-⑤）：enabled/fresh/count/lastError，不含凭证
    catalog: (() => {
      try { return chatModes.status(); } catch (e) { return null; }
    })(),
    // 账号 × 模型可用矩阵（P66 ③）：池里**当前生效**的模型级负缓存/排队。
    // 只读视图（不新增状态、不另建表），管理端 /status 直接透出；
    // 空数组 = 没有「某号在某模型上被挡」的事实，不是「没查」。
    modelMatrix: (() => {
      try { return channelPool.modelMatrix(CHANNEL, usable); } catch (e) { return []; }
    })(),
    // ACP 链路上游实定档位（最近一次建会话的 extra_data.mode；无会话 null）
    acpMode: (() => {
      try { return require('./acp').lastMode(); } catch (e) { return null; }
    })(),
    error: !signerReady
      ? 'wasm 未找到（DUMATE_QWENWORK_USE_WASM=1 时才需要它）'
      : (usable.length ? '' : '尚未添加千问账号（需先登录一次）'),
  };
}

/**
 * 主账号。
 *
 * 顺序：preferred 标记 → 环境变量 DUMATE_QWENWORK_ACCOUNT → 第一个可用。
 * 由 authStore.preferred() 统一判定（那里也写了为什么是这个顺序）。
 *
 * **只服务辅助路径**（listModels 等不消耗会话状态的动作）。对话请求的
 * 选号走池状态机（send → channel-pool），冷却/熔断账号不会被选中；
 * 这里保持旧口径——查模型表不该因为账号在冷却里就拒绝。
 */
function pickAccount() {
  const a = authStore.preferred();
  if (!a) throw new Error('千问办公没有可用账号，请先添加一个');
  return a;
}

/**
 * 这个错误换账号还有救吗？
 *
 * 判据与 src/web-pool.js:266 同思路：4xx（除 401/402/429/403-模型不可用）是
 * 请求本身的问题，换账号也只是再失败一次，白白把每个账号都试一遍还放大延迟。
 *
 * **只按数字 code 判，绝不匹配 message**：402（额度耗尽）与 400（请求格式错）
 * 的 message 完全相同（都是 "Error in upstream response"），按 message 判会把
 * 「请求格式错」误判成「额度耗尽」，从而对全池空转一遍。
 */
function retryable(code, message) {
  const n = Number(code);
  if (!Number.isFinite(n) || n === 0) return true; // 网络错误/异常：换号试一次
  if (n === 401 || n === 402 || n === 429) return true;
  if (n === 403) {
    // 403 不能一刀切：实测那条是 "Model is not available for this user"——
    // 这是**账号维度**的（模型对该账号不可用），换账号恰恰是正确处置。
    // 其余 403（签名/权限类）换号也一样失败。
    return /not available for this user|not available|无权限|无权访问/i.test(String(message || ''));
  }
  if (n >= 500) return true; // 上游抖动，换号可能落到别的实例
  return false;
}

/**
 * 这条错误是不是「额度不足 / 模型不可用」类（2026-11-27 融合 P2-2）。
 *
 * 与 retryable 的区别：retryable 还包含 401/429/5xx/网络——那些各有自己的
 * 处置。这里只认两类「换号/换模型可能救、但当前组合不可用」的错误：
 *   - 402 积分耗尽（额度用尽，等重置）
 *   - 403 + 模型不可用文案（该账号对该模型无权限，换账号/换模型即可）
 *
 * 用途：全部账号都栽在这类错误上、且一个内容块都没发出时，回 429 带可重试
 * 语义（而不是 402/403），供路由层选择下一路。
 */
function isQuotaOrModel(code, message) {
  const n = Number(code);
  if (n === 402) return true;
  if (n === 403) {
    // 模型不可用文案（对齐 upstream-errors.js 的 MODEL_TEXT 口径）：
    // 英文 not available/not found/not exist/unsupported，中文 不可用/不存在/不支持，
    // 加上 无权限/无权访问（同属「换号/换模型可能救」的账号维度拒绝）。
    return /not available for this user|not available|not found|not exist|unsupported|不可用|不存在|不支持|无权限|无权访问/i
      .test(String(message || ''));
  }
  return false;
}

/** 把一次失败记到账号上（界面要能看到为什么这个号没被用） */
function markFailure(account, msg) {
  try { authStore.patch(account.id, { lastError: normalizeError(msg) }); }
  catch (e) { /* 记不下不影响主流程 */ }
}

/**
 * 上游 HTTP 状态码判错（P64，2026-12-31）：**非 2xx 一律按上游错误抛出**。
 *
 * 为什么必须单独判：`upstream-errors.envelopeStatus` 只认得 `{"code":...}` 这类
 * 响应体。上游回 4xx/5xx 但体是空串 / HTML 拦截页 / 非信封 JSON
 * （`{"success":false}`）时它一个字都认不出，旧逻辑把这类响应聚合成空回答并
 * **当成功返回**（`ok:true`、空正文、无账单行——P63 §3.4 真机 + 离线四种形态实证）。
 * 口径与 P15/P17 一致：先判 `res.status`，非 2xx 走既有协议错误封套
 * （`respondDirectError` 按 statusCode 映射 401/429/5xx）。
 *
 * 信封能给出更具体的原因时以信封为准（`{"code":401}` 这类既有判错行为保持
 * 逐字不变——非流式分支里 envelopeStatus 仍先行判定）。
 *
 * @returns {Error|null} 非 2xx 时返回带 statusCode 的错误；2xx / 状态未知返回 null
 */
function upstreamStatusError(res) {
  const status = Number(res && res.status) || 0;
  if (!status || (status >= 200 && status < 300)) return null;
  const es = chat.envelopeStatus(res && res.raw);
  const code = es && es.code >= 400 ? es.code : status;
  const message = (es && es.message) || `上游返回 HTTP ${status}`;
  const err = new Error(`qwenwork ${code}: ${message}`);
  err.statusCode = code;
  return err;
}

/**
 * 用指定账号跑一次请求（非流式 / 流式由 onChunk 决定）。
 *
 * 带工具的请求启用「播报即收尾」修复（共享判定见 src/repair.js——判据、
 * 缓冲门与 TRAE 通道同一套，实测只有「检测 + 一次性重试」可靠）：
 *   - 非流式：聚合后判定，正文是「进度汇报 + 下一步」就追加修复指令重试；
 *   - 流式：正文先过缓冲门（tool_calls 一到先冲刷、超过 HOLD_CAP 转直发），
 *     判定要重试时上一轮的缓冲整轮丢弃，下游只收到重试轮的输出。
 *
 * @returns {Promise<object>} 非流式返回 chat.completion；流式返回 { streamed:true }
 */
async function runOnce(account, payload, onChunk, opts) {
  const auth = await chat.ensureAccount(authStore, account);
  // 模型解析的**共享点**（P0-3）：`model@effort` 在这里剥掉，档位覆盖本请求的
  // reasoning_effort。四个协议入口最终都经 provider.send → runOnce 走到这里，
  // 所以 OpenAI / Anthropic / Google / Responses 一致生效。
  const spec = chat.resolveModelSpec(payload && payload.model);
  const modelKey = spec.model;
  // mapped_model 埋点：默认记的是 route.model（含 `@high`），这里改成真正发给
  // 上游的档位键，排障时不会把后缀误当成模型名的一部分。
  if (opts && typeof opts.onModel === 'function') {
    try { opts.onModel(modelKey); } catch (e) { /* 上报失败不影响请求 */ }
  }
  // 出站代理（E 包接线）：账号 proxy 字段 > 全局 DUMATE_PROXY，无代理 null 直连。
  // 千问账号记录暂无 proxy 字段（代理字段只在搭子 web 账号上），走全局默认。
  const agent = proxyAgent.getAgentFor(account);

  // 修复配置（每通道独立的环境变量，默认 600 字 / 1 次）
  const caps = repair.envCaps('QWENWORK');
  const repairable = chat.hasFunctionTools(payload) > 0 && caps.REPAIR_MAX > 0;
  // 会话 id 钉住：修复轮是同一段对话的下一句（request_id 仍是每轮新生成——
  // 它是单次请求的标识，复用可能被上游当幂等重试合并）。
  // P66 ②：客户端没给 session_id 时，开关（DUMATE_QWENWORK_STABLE_SESSION）打开下
  // 由「本对话不变的部分 + 本账号」推导 v4 UUID，多轮共享上游 Prompt Cache；
  // 关闭时 sessionIdFor 返回空串，回落原来的随机 UUID（行为不变）。
  // 推导只有一处（session-uuid.js），chat.buildBody 的缺省分支只是给绕过本函数的
  // 直调方兜底，不参与这里的口径。
  const pinnedSession = sessionUuid.sessionIdFor(payload, auth.id, opts) || crypto.randomUUID();

  // 逐轮账单（P62 ③，默认关）：应用链路的 session_id 经真机核实**能**被账单
  // 接口命中（不是只有 MaaS 的桌面会话）。打开后在 `beginRound` 里替代余额差值。
  const turnBilling = require('./turn-billing');
  const useTurnBilling = turnBilling.enabledForApp();

  /** 一个修复轮的构造与签名：追加了消息后签名内容必然变，每轮重建 */
  const buildRound = async (p) => {
    // P0-3：后缀档位覆盖 body 里的 reasoning_effort（没后缀时原逻辑不变）。
    // 派生一份 payload，不改调用方的 reqBody（同一对象还会被路由/埋点读）。
    const effective = spec.effort ? { ...p, reasoning_effort: spec.effort } : p;
    const bodyJson = chat.buildBody(modelKey, effective, { sessionId: pinnedSession });
    // 逐轮账单的 turn_id 就是 body 里的 `request_id`（buildBody 每轮新生成）。
    // 只有应用链路归因开关打开时才解析——默认关时一个字段都不多碰。
    let turnId = '';
    if (useTurnBilling) {
      try { turnId = String(JSON.parse(bodyJson).request_id || ''); } catch (e) { turnId = ''; }
    }
    // encode 进 worker（审计 P1-5b），签名构造不再独占事件循环
    const built = await bridge.prepareInferAsync({
      uid: auth.uid,
      token: auth.accessToken,
      bodyJson,
      modelKey,
      // machineId 与 token 配套：登录时生成并存在账号记录里，不能用全局那份
      machineId: auth.machineId || '',
    });
    return { built, turnId };
  };

  /** 开一轮：在飞计数归位，返回本轮的结算器（幂等，恰好一次） */
  const beginRound = (turnId) => {
    const startedAt = Date.now();
    const wasConcurrent = inFlight > 0;
    inFlight++;
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      inFlight = Math.max(0, inFlight - 1);
      // reqId 由调用方（server.js）生成，与请求埋点同源：归因要等结算，
      // 时间戳对不上，只有这个键能把两边精确配对
      const source = turnBilling.planSource({
        appEnabled: useTurnBilling, reqId: opts.reqId, turnId, probe: opts.probe,
      });
      if (source === 'turn') {
        // 逐轮明细**替代**余额差值：同一 req_id 写两条账会让界面重复计数
        // （dailyUsage/todayUsage 是逐行求和）。未结算就如实不记、不做估算
        // ——与「余额 null ≠ 0」同一取向。
        turnBilling.attributeTurn({
          account: auth,
          reqId: opts.reqId,
          sessionId: pinnedSession,
          turnId,
          model: modelKey,
          startedAt,
          durationMs: Date.now() - startedAt,
          deps: opts.billingDeps,
        }).catch(() => { /* 旁路观测：失败绝不影响已发出的响应 */ });
        return;
      }
      credits.capture({
        account: auth,
        model: modelKey,
        startedAt,
        reqId: opts.reqId,
        concurrent: wasConcurrent,
      }).catch(() => { /* 采集失败绝不影响已发出的响应 */ });
    };
  };

  if (onChunk) {
    // ---- 流式：正文先过缓冲门，轮末再判定是否需要修复重试 ----
    let attempt = 0;
    let curPayload = payload;
    let gate = null;
    let res = null;
    for (;;) {
      const { built, turnId } = await buildRound(curPayload);
      const settle = beginRound(turnId);
      let firstErr = null;
      // sent 只表示**真实数据帧已到达下游**（门放行才算——缓冲里的帧还没
      // 交出去，此刻换号/重试都还来得及）。[DONE] 是哨兵、不是数据帧。
      let sent = false;
      let doneSeen = false;
      const down = (inner) => { sent = true; onChunk(inner); };
      // 每轮新开一扇门：重试轮要丢弃上一轮的缓冲（含暂扣的 usage/finish）。
      // opts 带模型与通道名：finish 阶段的 DSML fail-closed 兜底要用
      // （recovered 帧要合成 OpenAI chunk，leak 日志要通道前缀）
      gate = repairable ? repair.createChunkGate(down, true, caps.HOLD_CAP, {
        model: modelKey, channel: 'qwenwork',
        toolNames: repair.toolNamesOf(payload),
        echoMode: repair.toolEchoMode(),
      }) : null;
      const deliver = gate ? (inner) => gate.onInner(inner) : down;
      try {
        res = await chat.postStream(built.url, built.body, built.headers, (inner) => {
          // 错误帧**不能**转给下游：一旦写进 SSE，客户端会把它当数据帧收下，
          // 而 HTTP 头早已发出（恒 200），改不成 4xx 了。
          // 所以先判错、判出错误就吞掉不转发，最后统一抛出去让上层回 4xx。
          if (firstErr) return;
          // 哨兵延后到状态检查之后再转发，避免「先发 200 + [DONE] 再抛错」；
          // 有门时交门暂扣（finish() 在收尾补发，顺序保证在 usage/finish 之后）
          if (inner === '[DONE]') { doneSeen = true; if (gate) deliver(inner); return; }
          let parsed = null;
          try { parsed = JSON.parse(inner); } catch (e) { /* 非 JSON 帧照原样转发 */ }
          if (parsed) {
            const err = chat.payloadError(parsed);
            if (err) { firstErr = err; return; }
            // 缓存命中归一进标准位（usage-norm.js 头注释）：DeepSeek 系模型的
            // prompt_cache_hit_tokens 原样透传会让按标准读的客户端恒见 0。
            if (parsed.usage && normalizeUsageCache(parsed.usage)) {
              inner = JSON.stringify(parsed);
            }
          }
          deliver(inner);
        }, { agent });
      } catch (e) {
        // postStream 自己抛的是网络错误，也要收尾，否则 inFlight 会一直涨。
        // 同样要把「下游已收到输出」标出来：reasoning 是直发的，有一帧出去了
        // 就不能再换号重来（客户端会看到两段内容）。
        settle();
        if (!e.statusCode) e.sent = sent || !!(gate && gate.result().emitted > 0);
        throw e;
      }
      if (firstErr) {
        settle();
        const err = new Error(`qwenwork ${firstErr.code}: ${firstErr.message}`);
        err.statusCode = firstErr.code;
        // 「客户端是否已经收到过输出」要把门的放行也算上：正文虽然被扣在缓冲里，
        // reasoning_content 是**直发**的——只要有一帧到了下游，换号重试就会让
        // 客户端看到两段内容。
        err.sent = sent || !!(gate && gate.result().emitted > 0);
        throw err;
      }
      settle();
      // P64：非 2xx 一律按上游错误抛出（不再聚合成「空回答成功」）。
      // postStream 对非 2xx 不吐帧、只回原文，所以这里判在 firstErr 之后、
      // 补发 [DONE] 之前——早于任何下游写入，OpenAI 分支还来得及回 4xx。
      // 「已发」恒 false：非 2xx 体一帧都没进 onChunk（见 chat.postStream）。
      const httpErr = upstreamStatusError(res);
      if (httpErr) throw httpErr;
      if (!gate) {
        // 无门（纯对话 / 修复关闭）：与旧路径一致，[DONE] 在此处补发
        if (doneSeen) onChunk('[DONE]');
        return res;
      }
      const g = gate.result();
      // 已转直发（正文超长 / 出现过工具调用）→ 正常一轮，收尾
      if (g.live || g.toolCalls > 0) break;
      if (!repair.looksUnfinished(g.text, caps.HOLD_CAP)) break;
      if (attempt >= caps.REPAIR_MAX) break;
      attempt++;
      curPayload = repair.appendRepairNudge(curPayload);
      repair.logRepair('qwenwork', opts.reqId, attempt, g.text);
      // 不 finish：本轮缓冲整轮丢弃（含暂扣的 usage / finish_reason），重开会新门
    }
    gate.finish();
    return res;
  }

  // ---- 非流式：聚合后判定（chatlab / 聚合客户端同样能享受到修复）----
  let attempt = 0;
  let curPayload = payload;
  for (;;) {
    const { built, turnId } = await buildRound(curPayload);
    const settle = beginRound(turnId);
    const res = await chat.post(built.url, built.body, built.headers, { agent })
      .catch((e) => { settle(); throw e; });
    const es = chat.envelopeStatus(res.raw);
    if (es && es.code >= 400) {
      settle();
      const err = new Error(`qwenwork ${es.code}: ${es.message}`);
      err.statusCode = es.code;
      throw err;
    }
    // P64：信封认不出但 HTTP 状态码是 4xx/5xx（空体 / HTML / {"success":false}）
    // 时同样按上游错误抛——否则会被聚合成空回答并当成功返回。
    const httpErr = upstreamStatusError(res);
    if (httpErr) {
      settle();
      throw httpErr;
    }
    const payloads = [];
    for (const line of String(res.raw || '').split('\n')) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (raw === '[DONE]') continue;
      payloads.push(...chat.unwrap(raw));
    }
    settle();
    const agg = chat.aggregate(payloads, modelKey, {
      toolNames: repair.toolNamesOf(payload),
      echoMode: repair.toolEchoMode(),
    });
    const msg = (agg.choices && agg.choices[0] && agg.choices[0].message) || {};
    const hasCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    if (hasCalls || !repairable || attempt >= caps.REPAIR_MAX
      || !repair.looksUnfinished(msg.content, caps.HOLD_CAP)) return agg;
    attempt++;
    curPayload = repair.appendRepairNudge(curPayload);
    repair.logRepair('qwenwork', opts.reqId, attempt, msg.content);
  }
}

/**
 * 一次请求最多试几个账号。
 *
 * 夹住是因为 prepareInfer 走 execFileSync（bridge.js:46）——它**阻塞整个 Node
 * 事件循环**，一次签名要独占进程几百毫秒（起 Node + 实例化 289KB wasm），
 * 期间搭子链路的请求也一起卡住。无上限重试会把搭子主链路拖垮。
 * 另有 3 次上限，但受可用账号数夹逼（只有 1 个账号时不做任何重试）。
 */
const MAX_ATTEMPTS = 3;

/**
 * 用**一个确定的模型**发对话请求（降级链的每一环都走这里）。主账号失败且
 * 错误「换号有救」时，按可用列表顺序转移。
 *
 * 每个账号只试一次，不重复试同一个：同一账号连着失败两次几乎必然还是失败，
 * 而重试要重新签名（execFileSync），代价不小。
 *
 * bodyJson 在 runOnce 里按账号构造（签名需要该账号的 uid/token/machineId）。
 * 模型来自 `payload.model`——降级链在它的调用方 `send` 里换模型重进本函数。
 */
async function sendWithModel(payload, onChunk, opts = {}) {
  const tried = new Set();
  const errors = [];
  // 重试耗尽时（没有更多可重试的账号）记下的归因结果，挂到最后的错误上
  let noAccountAv = null;
  // 图像上限预检（P0-1）：超限直接 400，**不选号、不请求上游**。
  // 放在这里而不是只放在 buildBody：buildBody 在选号之后，失败会被记成
  // 账号 lastError 并喂池冷却——那是客户端请求的问题，不该罚账号。
  chat.validateImages(payload);
  // 上游模型名（去掉通道前缀与 `model@effort` 后缀）：池的模型级负缓存与
  // 故障喂入都按它记——`pro@high` 与 `pro@low` 是同一个上游模型，共享负缓存。
  const modelSpec = chat.resolveModelSpec(payload && payload.model);
  const model = modelSpec.model;
  // A1（2026-11-27）：禁用模型在选号前拦截——不消耗账号、不扣积分，回 403
  // 明确报错（不静默兜底、不进 /v1/models）。key 用 resolveModelKey 解析后的值，
  // 别名（如 qwenwork-advanced → pro）也拦得住。
  if (model) {
    if (modelOverrides.isDisabled(model)) {
      const e = new Error(`模型 ${model} 已被禁用（管理端逐模型开关），请改用其它模型`);
      e.statusCode = 403;
      e.code = 'model_disabled';
      throw e;
    }
  }
  // 会话粘性键：同一会话尽量落到同一账号（TRAE/长上下文场景省重放），
  // channel-pool 内部判定不健康即解绑换号
  const sessionKey = channelPool.sessionKeyFor(payload, opts);
  let usable = channelPool.filterCandidatesByKey(CHANNEL, authStore.findUsable(), opts.key);
  if (!usable.length) {
    // P8-C：Key 的账号白名单把所有候选挡空 → 403（权限约束），不伪装成「没有账号」503
    if (channelPool.hasAccountAllowlist(opts.key)) throw channelPool.accountAllowlistError(CHANNEL, opts.key);
    throw new Error('千问办公没有可用账号，请先添加一个');
  }

  // 每日积分保护（P61 ⑧-a，默认关）：daily 低于阈值时整号暂停到次日 0 点（CST），
  // 保护不可再生的 longterm 充值包（口径见 protect.js 头注释）。默认关时这里
  // **一次余额都不读**，行为与改动前逐字一致。
  if (!opts.probe) {
    const protect = require('./protect');
    if (protect.active()) {
      const g = await protect.guard(usable);
      if (g.blocked.size) {
        // 保护期内的账号从候选里剔掉（不是拒绝请求）：还有别的号就照用
        usable = usable.filter((a) => !g.blocked.has(String(a.id)));
        if (!usable.length) {
          const e = protect.blockedError(g.blocked);
          // 逐账号的恢复时刻进详情（排障要能回答「哪个号、等到几点」）
          e.noAccountDetails = [...g.blocked.entries()].map(([id, v]) => ({
            accountId: id, reason: v.reason, resetAtMs: v.resetAtMs,
          }));
          throw e;
        }
      }
    }
  }

  // 选号经池状态机：冷却/熔断/禁用/暂停/在途满的账号直接跳过（不再作为
  // 主账号去撞一次失败）；全池不可用时报 503 而不是拿冷却账号空转。
  // FEFO：集合非空时候选先限制在临期账号内（快照由管理端 /accounts 写）
  const fefo = fefoUidSet();
  let sel = channelPool.pickCandidate(CHANNEL, usable, { exclude: tried, sessionKey, model, expiring: fefo, key: opts.key });
  if (!sel) {
    // 归因四态 + 冷却概况（P0-2）：不压成一句「没有可用账号」，
    // 软冷却回 429（客户端自动退避重试），其余回 503 等人处理或等额度重置。
    throw cooldown.attributeNoAccount(
      channelPool.availability(CHANNEL, usable, { model, key: opts.key }),
      usable.length,
    );
  }

  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const account = sel.account;
    const uid = sel.uid; // 本次尝试占用的池记录；catch 里 sel 会被换号，finally 只放它
    tried.add(account.id);
    // 多账号下「这次实际用了哪个」只有这里知道，由 provider 上报给埋点。
    // 在别处猜（比如「池里的第一个」）在转移场景下必然记错。
    if (opts.onAccount) {
      const name = account.nickname || account.uid || `账号 ${account.id}`;
      // 第二个参数是账号 id：计费自检探针要按 id 回读该账号的余额差值
      // （名字可能重名）。既有调用方只取第一个参数，不受影响。
      try { opts.onAccount(name, account.id); } catch (e) { /* 上报失败不影响请求 */ }
    }

    try {
      const result = await runOnce(account, payload, onChunk, opts);
      // 成功喂池：清熔断/软退避/防误杀计数（最强恢复证据）
      channelPool.noteSuccess(CHANNEL, account.id);
      // 「账号 × 模型」这一格的自愈（P66 ③）：noteSuccess 刻意不碰模型级负缓存
      // （别的模型的成功不该抹掉本模型的冷却），所以同一格必须显式清。
      // 没有记录时是 no-op（不产生额外写盘）。
      channelPool.noteModelSuccess(CHANNEL, account.id, model);
      // 请求成功就把上次的失败标记清掉。**不能只在换票成功时清**——那样
      // 一次瞬时失败（上游抖动的 403）会永远挂在账号上，用户看到的是早已
      // 自愈的旧错误（2026-10-02 实测：账号页显示的 403 其实几小时前就恢复了）。
      // 只在确实有 lastError 时才写盘，避免每次成功都触发一次文件写入。
      if (account.lastError) {
        try { authStore.patch(account.id, { lastError: '' }); }
        catch (e) { /* 清标记失败不影响请求结果 */ }
      }
      return result;
    } catch (e) {
      const code = Number(e.statusCode) || 0;
      // 失败喂池：类别判定在 upstream-errors.classify，池动作按类别分发。
      // **探针模式（opts.probe）跳过写型惩罚**——billing-check 是观测动作，
      // 不把健康账号打成冷却（hub v1.7.20 #134 的教训），错误照常上抛。
      if (!opts.probe) {
        channelPool.noteError(CHANNEL, account.id, { status: code, message: e.message, model });
        markFailure(account, e.message);
      }
      // 限流要单独标出来：千问的限流是 **HTTP 403 + 信封 10605**，只看状态码
      // 会把它和「签名错/无权限」混为一谈（isThrottle 才是判据）。
      errors.push({
        account: account.nickname || account.uid || account.id,
        status: code || '-',
        error: e.message,
        throttled: isThrottle(e.message),
        quotaOrModel: isQuotaOrModel(code, e.message),
        // P66 ③：**只有** 403 + 模型文案才算「模型对该账号不可用」，
        // 用于降级链的判据（402 额度类不算——换模型不该绕过额度语义）
        modelUnavailable: isModelUnavailable(code, e.message),
      });
      // 流式已经吐过帧，客户端收到了半截输出，再换号会输出两遍
      if (e.sent) throw e;
      if (!retryable(code, e.message)) throw e;
      // 下一个候选仍经池选：刚失败的账号若进了冷却，这里自然跳过
      sel = channelPool.pickCandidate(CHANNEL, usable, { exclude: tried, sessionKey, model, expiring: fefo, key: opts.key });
      if (!sel) {
        // 没有更多可重试的账号：记下归因与冷却概况，挂到最后的错误上（P0-2）。
        // 不改变 errors 的文案——已试账号的失败原因照实列，但恢复时间要让
        // 客户端看到（限流时尤其重要，否则客户端会盲退避或直接放弃）。
        noAccountAv = channelPool.availability(CHANNEL, usable, { model, key: opts.key });
        break;
      }
    } finally {
      // 每次尝试结束必须放还在途名额（pickCandidate 命中即占用）
      channelPool.release(uid);
    }
  }

  throw summarizeAccountErrors(errors, usable, { model, key: opts.key }, noAccountAv);
}

/**
 * 对外入口：在 `sendWithModel` 外面套一层**模型降级链**（P66 ③，默认关）。
 *
 * 只有「请求模型对**所有**候选账号都不可用」且「一帧都没写进下游」时才换模型
 * （判据在 `degrade.eligible`，事实由 `sendWithModel` 的逐账号失败汇总打标）。
 * 开关关闭 / 链没配 / 链只有自己时，本函数**直通**，行为与改动前逐字一致。
 *
 * 探针（`opts.probe`，计费自检）永不降级：它回答的是「这个模型的单价」，
 * 换模型等于给出另一个模型的账单。
 */
async function send(payload, onChunk, opts = {}) {
  const table = opts.probe ? null : degrade.table();
  if (!table) return sendWithModel(payload, onChunk, opts);
  // 网关分发层已经把 `qwen/` 前缀剥掉再交给 provider；进程内直调（chatlab /
  // MCP / CLI）不一定，这里统一剥一次，链配置才能按**上游键**书写。
  const requested = String((payload && payload.model) || '').trim().replace(/^qwen(?:-acp)?\//i, '');
  const spec = chat.resolveModelSpec(requested);
  const chain = degrade.chainFor(spec.model, {
    table,
    // 别名解析与真正发给上游的口径同源（加一条链不必知道别名表写在哪）
    resolve: (m) => chat.resolveModelKey(m),
    // 管理端禁用的模型不进链：把流量导向一个明知被禁用的档位等于绕过运营开关
    isDisabled: (m) => modelOverrides.isDisabled(m),
  });
  if (chain.length < 2) return sendWithModel(payload, onChunk, opts);

  let lastErr = null;
  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    // 第 0 环用调用方原样给的 payload（可能带 `模型@档位`）；后续环换成上游键，
    // 并保留原请求的思考档位后缀（档位是调用方的选择，不该因降级丢失）
    const next = i === 0 ? payload : {
      ...payload,
      model: spec.effort ? `${model}@${spec.effort}` : model,
    };
    try {
      return await sendWithModel(next, onChunk, opts);
    } catch (e) {
      lastErr = e;
      if (i >= chain.length - 1 || !degrade.eligible(e)) throw e;
      const to = chain[i + 1];
      // 事实必须可见（与 TRAE 的降级同一纪律）：日志一行 + provider 回调，
      // 由网关写响应头/SSE 注释帧。绝不静默换模型。
      const text = `${spec.model} -> ${to}`;
      try {
        console.warn(`[qwenwork] 模型降级：${text}（${String(e.message || '').slice(0, 160)}）`);
      } catch (err) { /* 日志失败不影响请求 */ }
      if (typeof opts.onModelDegraded === 'function') {
        try { opts.onModelDegraded(text); } catch (err) { /* 上报失败不影响请求 */ }
      }
    }
  }
  throw lastErr;
}

/**
 * 「所有账号都失败」的最终错误（单一实现）。
 *
 * 抽出来给 `index.send`（应用链路）与 `maas.send`（池选号的 MaaS 链路）共用：
 * 两个入口的选号规则已经同源，失败封套也不该各写一份——429 的
 * `Retry-After` / `rateLimitSource` 是客户端据此退避的判据，漏一处就是盲退避。
 *
 * @param {Array<{account,status,error,throttled,quotaOrModel}>} errors
 * @param {Array} usable 候选账号（availability 要用）
 * @param {{model?:string, key?:object}} opts
 * @param {object|null} noAccountAv 重试耗尽时记下的 availability 结果
 */
function summarizeAccountErrors(errors, usable, opts = {}, noAccountAv = null) {
  const list = Array.isArray(errors) ? errors : [];
  const brief = (x) => `${x.account}(${x.status}${
    String(x.error || '').trim() ? `: ${String(x.error).replace(/\s+/g, ' ').trim().slice(0, 120)}` : ''
  })`;
  const err = new Error(`千问办公所有账号均失败：${list.map(brief).join('；')}`);
  // 全部失败原因都是**限流**时回 429，与 Qoder 通道同口径。
  //
  // 为什么必须在这里翻译：千问上游的限流回的是 **HTTP 403 + 信封 code 10605**，
  // 把 403 原样回给客户端，Codex / Claude Code 会当成硬失败（对 403 只报一次错、
  // 不退避重试），用户看到的就是「点了没反应」——而上游的条件其实是「稍后再来」，
  // 其信封里还带了自己的 retryAfterSeconds。429 才能让客户端自动退避重试。
  if (list.length && list.every((x) => x.throttled)) {
    err.statusCode = 429;
    err.throttled = true;
    // 429 的来源（issue #35）：上游回了限流（信封 10605），我们是翻译不是拦截 → 'upstream'。
    err.rateLimitSource = 'upstream';
    // 带上最近一次限流的冷却时刻 → server.js 会翻译成 Retry-After 头，
    // 客户端退避时长才能对齐上游节奏，而不是盲退避。
    try {
      const av = channelPool.availability(CHANNEL, usable, { model: opts.model, key: opts.key });
      if (av && av.softOnly && av.nextInMs > 0) err.retryAfterMs = av.nextInMs;
    } catch (e) { /* 取不到就不带头，429 语义本身仍然正确 */ }
  } else if (list.length && list.every((x) => x.quotaOrModel)) {
    // 额度不足 / 模型不可用，且一个内容块都没发出（否则早在上面的 catch 里
    // `if (e.sent) throw e` 直接抛了，走不到这里）→ 429 带可重试语义，
    // 供路由层选择下一路（2026-11-27 融合 P2-2）。
    // 不回 402/403：客户端对这两个码按「硬失败」处理（只报一次、不退避），
    // 而额度/模型条件是「换号/换模型/等重置」能解的，429 才让客户端退避重试。
    err.statusCode = 429;
    err.quotaOrModel = true;
    // 来源同上：条件来自上游（额度/模型），我们是翻译 → 'upstream'。
    err.rateLimitSource = 'upstream';
    try {
      const av = channelPool.availability(CHANNEL, usable, { model: opts.model, key: opts.key });
      if (av && av.nextInMs > 0) err.retryAfterMs = av.nextInMs;
    } catch (e) { /* 取不到就不带头，429 语义本身仍然正确 */ }
  } else {
    // 状态码 0 = 网络层失败（连接被拒/中断/超时）。映射成 502 让客户端知道是
    // 上游不可用，而不是把 0 原样回出去（0 会被某些客户端当成「无错误」）。
    err.statusCode = Number((list[list.length - 1] || {}).status) || 502;
  }
  // P66 ③：**全部**账号都只因「这个模型不可用」失败 → 打标供降级链判据
  // （`degrade.eligible`）。额度类（402）的 modelUnavailable 恒 false，
  // 所以「额度用尽」不会触发换模型。只打标，不改状态码/文案。
  if (list.length && list.every((x) => x.modelUnavailable)) {
    err.modelUnavailable = true;
  }
  // 重试耗尽且无更多可重试账号时，把归因与冷却概况补上（P0-2）。
  // 限流分支可能已设了 retryAfterMs，这里不覆盖它。
  if (noAccountAv) {
    if (!err.retryAfterMs && noAccountAv.nextInMs > 0) err.retryAfterMs = noAccountAv.nextInMs;
    if (noAccountAv.details && noAccountAv.details.length) err.noAccountDetails = noAccountAv.details;
  }
  return err;
}

// ---- 模型表与元数据（2026-10-31 起解析完整字段）----
//
// 上游 `/api/v2/model/list` 的条目除了 key 还带：
//   price_factor / original_price_factor   标称倍率（相对值）
//   context_config                          200K / 400K / 1M 档位
//   is_vl                                   是否多模态
// 旧实现只取 key，倍率/上下文/多模态全丢——模型页只能显示「千问无倍率」，
// 而那是**解析没做**，不是上游没给。
//
// 结果缓存 60 秒：模型页会先后调 /models 与 /models/info，不缓存就是两次网络。

const MODELS_TTL_MS = 60000;
// lastFetchError：最近一次拉表失败的原因（'' 表示没失败）。界面据此在静态
// 兜底表上显示「为什么没有倍率」——静默回落会让人误以为上游本来不给。
let modelsCache = { at: 0, entries: [], keys: [], lastFetchError: '' };

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 协议解析（G3）：显式 protocol 优先，否则按 provider 查映射表，兜底 chat */
function resolveProtocol(provider, explicit) {
  if (explicit) return String(explicit);
  if (provider && constants.PROTOCOL_BY_PROVIDER[provider]) return constants.PROTOCOL_BY_PROVIDER[provider];
  return constants.PROTOCOL_DEFAULT;
}

/** 归一化一条上游模型行（纯函数，便于离线验证） */
function normalizeModelRow(m) {
  if (!m || typeof m !== 'object') return null;
  const key = m.key || m.model_key || m.name;
  if (!key) return null;
  const tiers = [];
  const cfg = m.context_config && typeof m.context_config === 'object' ? m.context_config : null;
  if (cfg) {
    for (const x of Object.values(cfg)) {
      const n = numOrNull(x && (x.token_count ?? x.tokens));
      if (n && n > 0) tiers.push(n);
    }
  }
  tiers.sort((a, b) => a - b);
  const ctxMax = tiers.length ? tiers[tiers.length - 1] : numOrNull(m.max_input_tokens);
  // 能力位（2026-11-27 融合 G3，见 docs/PLAN-QWENWORK-GITHUB-MERGE-ROUND2.md §G3）：
  // provider/protocol 决定 MaaS 链路的协议端点（anthropic→messages / openai→responses）；
  // maxOutputTokens 给预算钳制参考；modalities 从 is_vl 推导；reasoning/tool_call
  // 给管理端能力覆盖层作默认值。上游不返的字段一律给中性默认，不编数字。
  const provider = String(m.provider || m.provider_key || '');
  const isVl = m.is_vl === true;
  return {
    key: String(key),
    name: String(m.display_name || m.displayName || m.name || key),
    rate: numOrNull(m.price_factor),
    rateOriginal: numOrNull(m.original_price_factor),
    contextWindow: ctxMax,
    contextTiers: tiers,
    multimodal: isVl,
    enabled: m.enable !== false,
    // 免费档位：上游模型表没有 free 字段，按已知事实标记 minimax3.1flash
    // （2026-11-27 用户定案：测试只用这一档，不消耗积分）。
    free: /minimax/i.test(String(m.key || '')) || /minimax/i.test(String(m.display_name || m.displayName || m.name || '')),
    provider,
    protocol: resolveProtocol(provider, m.protocol),
    maxOutputTokens: numOrNull(m.max_output_tokens ?? m.maxOutputTokens),
    modalities: isVl ? ['text', 'image'] : ['text'],
    reasoning: m.is_reasoning === true || m.reasoning === true,
    // 上游没有 tool_call 字段：给 null（未知），不编造 false——
    // CLAUDE.md 定案四个协议入口全部支持原生 function calling。
    toolCall: m.tool_call === true || m.support_tool === true ? true : null,
  };
}

/** 解析模型表响应（纯函数）。同时认 qwork 与 list 两种外壳。 */
function parseModelsResponse(j) {
  const list = (j && (Array.isArray(j.qwork) ? j.qwork : Array.isArray(j.list) ? j.list : null)) || [];
  return list.map(normalizeModelRow).filter((x) => x && x.enabled);
}

async function fetchModelList(force = false) {
  if (!force && modelsCache.entries.length && Date.now() - modelsCache.at < MODELS_TTL_MS) return modelsCache;
  try {
    const account = await chat.ensureAccount(authStore, pickAccount());
    // **签名必须覆盖模型表自己的路径**（2026-10-31 实测）：签名串里带 pathSig，
    // 复用聊天路径的签名去打 /api/v2/model/list，上游判 Signature invalid（403）。
    // 旧实现在这里静默回落静态表——模型表从未真正来自上游。
    const sign = require('./cosy-sign');
    const sess = sign.newSession({
      uid: account.uid,
      token: account.accessToken,
      machineId: account.machineId || '',
    });
    // GET 无请求体，按空串签名（与 Qoder 的 queue/status 同一约定）
    const headers = sign.buildHeaders(sess, constants.MODELS_PATH, '', 'application/json');
    const u = new URL(constants.GATEWAY);
    const res = await new Promise((resolve, reject) => {
      const req = require('https').request({
        hostname: u.hostname,
        path: constants.MODELS_PATH,
        method: 'GET',
        headers: { ...headers, Accept: 'application/json' },
        timeout: 20000,
      }, (r) => {
        let b = '';
        r.on('data', (c) => { b += c; });
        r.on('end', () => resolve({ status: r.statusCode, raw: b }));
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('models timeout')));
      req.end();
    });
    if (res.status === 200) {
      // P1-⑤：应用链路的模型表 + 桌面动态目录的能力位合并（目录拉不到时原样）
      const entries = chatModes.applyTo(parseModelsResponse(JSON.parse(res.raw)));
      if (entries.length) {
        modelsCache = { at: Date.now(), entries, keys: entries.map((e) => e.key), lastFetchError: '' };
        // stale-while-revalidate：不 await，目录慢/挂都不拖慢模型页
        try { chatModes.maybeRefresh(account); } catch (e) { /* 目录不影响拉表 */ }
        // A1：目录刷新后清理——目录里没有的模型，禁用与覆盖都清掉（不残留）
        try { modelOverrides.prune(entries.map((e) => e.key)); } catch (e) { /* 清理失败不影响拉取 */ }
        // 成功拉到就告诉 model-info：界面据此把倍率/上下文标成「上游下发」
        try { require('../model-info').setQwenModels(entries); } catch (e) { /* 不影响返回 */ }
        return modelsCache;
      }
      modelsCache.lastFetchError = '模型表响应无可用条目（HTTP 200）';
    } else {
      // 非 200：把上游错误体的 message 带出来（如 401 的 "Login expired"），
      // 光有状态码用户不知道该重新登录还是查网络
      let detail = '';
      try {
        const j = JSON.parse(res.raw);
        detail = String(j && (j.message || j.error || j.msg) || '').slice(0, 120);
      } catch (e) { /* 非 JSON 就不带详情 */ }
      modelsCache.lastFetchError = `模型表接口 HTTP ${res.status}${detail ? `（${detail}）` : ''}`;
    }
  } catch (e) {
    // 拿不到就用兜底，不阻断；但把原因留住给界面
    modelsCache.lastFetchError = String(e && e.message || e).slice(0, 200);
  }
  return modelsCache;
}

/** 模型 key → is_vl Map（只取已缓存的目录，不触发网络）。chat.js 用它填 body 的 is_vl */
function cachedModelCapabilities() {
  if (!modelsCache.entries.length) return null;
  const m = {};
  for (const e of modelsCache.entries) m[e.key] = e.multimodal;
  return m;
}

/** 模型 key 列表：优先问服务端，失败回落静态表。过滤禁用模型（A1） */
async function listModels(force = false) {
  const r = await fetchModelList(force);
  const keys = r.keys.length ? r.keys : constants.FALLBACK_MODELS.slice();
  // A1：/v1/models 出口过滤禁用模型——客户端看不到，发出前还会再拦一次
  return keys.filter((k) => !modelOverrides.isDisabled(k));
}

/** 带元数据的模型表（倍率/上下文/多模态/能力位）。接口不可用时给静态条目 */
async function listModelEntries(force = false) {
  const r = await fetchModelList(force);
  if (r.entries.length) return r.entries;
  // 静态兜底也吃动态目录的能力位（目录成功过、应用链路模型表失败时仍能显示）
  return chatModes.applyTo(constants.FALLBACK_MODELS.map((key) => ({
    key, name: key, rate: null, rateOriginal: null,
    contextWindow: null, contextTiers: [], multimodal: false, enabled: true,
    // 静态兜底的能力位：上游没返，给中性默认（reasoning 用全局开关、toolCall 默认开）
    provider: '', protocol: constants.PROTOCOL_DEFAULT, maxOutputTokens: null,
    modalities: ['text'], reasoning: constants.REASONING_ON, toolCall: true,
    // 标记静态兜底：界面据此显示「无倍率是因为拉表失败」，而不是当成上游本来不给
    fallback: true,
  })));
}

/** 最近一次拉表失败原因（'' = 成功或还没拉过）。给模型信息接口如实上报 */
function modelListError() {
  return String(modelsCache.lastFetchError || '');
}

module.exports = {
  warmup, status, send, listModels, listModelEntries, pickAccount, modelListError,
  normalizeModelRow, parseModelsResponse, resolveProtocol, cachedModelCapabilities,
  // 额度/模型类错误判定（P2-2）：导出供单测锁分类口径
  isQuotaOrModel,
  // 选号失败判据与最终错误（P62 ①）：MaaS 池选号复用同一套，不另写一份
  retryable, markFailure, summarizeAccountErrors,
  // FEFO 集合推导导出：端到端回归用（verify-expiring-fefo.js）。
  // Qoder 3f 的教训——没导出的内部推导就是没测到的内部推导
  fefoUidSet,
  chatCompletion: (p, opts) => send(p, undefined, opts),
  chatCompletionStream: (p, cb, opts) => send(p, cb, opts),
};
