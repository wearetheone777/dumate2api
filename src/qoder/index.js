// src/qoder/index.js - Qoder 通道对外入口
//
// 上层（server.js / upstream-router.js）只跟这个文件打交道。
//
// 与千问办公的关键差异：**签名在进程内完成**（cosy.js），不需要 spawn 子进程
// 调 wasm。所以这条通道没有「签名阻塞事件循环」的问题，代码也简单得多。
//
// 每次请求都要用**该账号的**身份构造一个新的 COSY 会话（cosyKey/info 与
// uid/token 绑定），这也是为什么 buildBody 与签名放在同一次 runOnce 里。
const https = require('https');
const crypto = require('crypto');
const chat = require('./chat');
const cosy = require('./cosy');
const authStore = require('./auth');
const session = require('./session');
const constants = require('./constants');
const { normalizeError } = require('../errtext');
const { isThrottle, unescapeDeep, throttleRetryMs, isContentPolicy } = require('../upstream-errors');
const ledger = require('../checkin-ledger');
const grants = require('./grants');
const maxOutput = require('./max-output');
const clock = require('./clock');
// 「播报即收尾」（共享判定与缓冲门，见 src/repair.js）
const repair = require('../repair');
// 选号接缝（集成阶段）：冷却/熔断/粘性/在途帽统一走池状态机。
// 通道在池里的 uid 键位 = 'qoder:<id>'（channel-pool.js 统一裁决）。
const channelPool = require('../channel-pool');
const CHANNEL = 'qoder';
// 出站代理工厂（E 包接线）：runOnce 按账号解析 agent
const proxyAgent = require('../proxy-agent');
// 运行期配置（P0-3）：排队/冷却/FEFO/修复参数一律现读，改阈值不必重启网关
const runtime = require('./runtime');
// 风控信号遥测（P1-11）：只记计数供 /health 读，不参与任何判定
const telemetry = require('./telemetry');

/**
 * 预热**模型表**：runOnce 从同步缓存里取「该模型的最大上下文档位」（1M），
 * 缓存为空时只能回落默认档 200K。这里异步拉一次、不阻塞启动——与 TRAE 的
 * warmupModels 同一思路。
 *
 * **每个可用账号都要预热**：模型表缓存按「区域 + 账号」隔离
 * （见 session.modelsCacheKey），只预热主账号时，换号重试落到第二个账号后
 * cachedModels 为空，模型名就解析不出来。
 * 调用点原先**根本不存在**——server.js 只给千问和 TRAE 写了预热块，
 * Qoder 的预热从没被调用过，于是网关进程里的模型表缓存恒为空：
 * 客户端写显示名（qoder/GLM-5.3-Flash）时被原样当 key 发出去，
 * 上游返回 provider_error → 空回答。
 */
async function warmupModels() {
  const accounts = authStore.findUsable();
  if (!accounts.length) return { ok: false, error: '尚未添加 Qoder 账号', models: [] };
  let last = { ok: false, error: 'unknown', models: [] };
  for (const a of accounts) {
    const r = await session.fetchModels(a).catch((e) => ({ ok: false, error: e.message, models: [] }));
    if (r && r.ok && r.models && r.models.length) last = r;
    else if (!last.ok) last = r || last;
  }
  // 时钟偏差自检（hub issue #64）：启动时测一次，超阈值打 WARN——时钟漂移的
  // 401 与凭证失效形态一致，不在这里看得见就只能靠换凭证瞎试
  for (const region of new Set(accounts.map((a) => a.region))) {
    clock.measureSkew(region).then((skew) => {
      if (clock.shouldWarn(skew)) {
        console.warn(`[qoder] 机器时间偏差 ${skew > 0 ? '+' : ''}${Math.round(skew)}s（超过 ${clock.WARN_THRESHOLD_S}s 时 COSY 签名会 401，先校时再排查凭证）`);
      }
    }).catch(() => { /* 测不出就不报 */ });
  }
  return last;
}

function status() {
  const usable = authStore.findUsable();
  return {
    ready: usable.length > 0,
    // 这条通道没有 wasm 依赖，如实标注（千问的 status 有 wasm 字段）
    needsClient: false,
    accounts: usable.length,
    // 时钟偏差（缓存直读，status 是同步路径不发请求；null = 还没测过/已过期）
    clock: { cn: clock.cachedSkewOf('cn'), global: clock.cachedSkewOf('global') },
    error: usable.length ? '' : '尚未添加 Qoder 账号（需先登录一次）',
  };
}

function pickAccount() {
  const a = authStore.preferred();
  if (!a) throw new Error('Qoder 没有可用账号，请先添加一个');
  return a;
}

/**
 * 业务码 105（Login expired）→ classify 的 401（session_dead）。
 *
 * Qoder 凭证失效不走 HTTP 401，而是 COSY 信封里的 105；池的防误杀计数
 * 必须能吃到它，否则凭证死了账号永远健康、每次请求都要白撞一次。
 * 放在喂池入口而不是改 classify——105 是 Qoder 通道的私有业务码，
 * upstream-errors 是两条 COSY 通道共用的识别层，不认识通道私有码。
 */
function poolStatusOf(code) {
  const n = Number(code) || 0;
  return n === 105 ? 401 : n;
}

// ---------------------------------------------------------------------------
// 客户端渲染错误码的识别（2026-11-01，对齐 qoder2api-hub 风控文档 §7.4）。
//
// hub 逆向官方客户端得到的**已渲染错误码清单**：
//   103/105/110/112/114/115/116/117/118/119/122/406/430/10605/80411/80412/
//   100400/100401/100403
// 其中 105/110/112/114/430/10605 已有专门处置（额度/排队/版本门，见上下文）。
// 剩下的按证据分级处理——**只认清单内的码，120/121 不在清单里，不猜**：
//
//   · 100401/100403 → hub 明确语义「鉴权/权限拒绝」，映射到既有 HTTP 401/403
//     复用既有处置（session_dead 防误杀计数 / 403+无权限文案换号）。
//   · 103 → 本项目实测语义「Duplicate request」（按签名字节去重，2026-10-31
//     重签修复的同一机制）。重签后正常路径不再出现；再出现说明有重试竞态，
//     新签名重试即解，可换号，短冷却（请求级问题不罚账号）。
//   · 406 → 标准 HTTP 语义（payloadError 本来就认，状态码合法，retryable(406)
//     = false、池不惩罚）——现状已正确，不动。
//   · 115/116/117/118/119/122/80411/80412/100400 → **无公开语义**（hub 只列
//     码值，i18n 里也没有映射）。不编含义，只做两件有据的事：
//       1. 帧识别 fail loudly——这些码 <400 时 payloadError 不认，整帧会被当
//          正常数据静默转发（「200 + 空回答」失败模式，与 112 同源）；
//       2. 处置保守：不惩罚账号（语义未知宁可少惩罚）、不换号（官方客户端
//          对渲染码的行为是弹错误对话框而非重试）。
//
// 另有一个**与分类无关但更基础**的修复：业务码会原样进 e.statusCode，而
// res.writeHead 要求 100-599——上游回 80411/100401 时旧代码直接抛
// ERR_HTTP_INVALID_STATUS_CODE。httpStatusOf 把超范围的码压回 400。
// ---------------------------------------------------------------------------

/** 鉴权/权限业务码 → 既有 HTTP 语义（hub §7.4 明确语义） */
const AUTH_BIZ_MAP = { 100401: 401, 100403: 403 };
/** <400 的已渲染码（payloadError 认不出，会静默转发）。103 单独判重 */
const OPAQUE_SUB400 = /^(103|115|116|117|118|119|122)$/;
/** ≥400 的无语义码（payloadError 认得出 code，但 statusCode 非法且不该进 5xx 分支） */
const OPAQUE_OVER400 = /^(80411|80412|100400)$/;

/** 业务码 → 合法 HTTP 状态码。超范围（如 80411/100401）一律压 400：语义未知按保守处置 */
function httpStatusOf(code) {
  const n = Number(code) || 0;
  if (n >= 100 && n <= 599) return n;
  return 400;
}

/**
 * 把帧识别的原始结果（payloadError / quotaFrameError 的返回）归一成
 * 可抛出的形状：鉴权码映射、无语义码转 400 + opaqueCode 标志、判重转
 * 429 + dupRequest 标志、审核拒绝打 policy 标志。其余形状原样透传
 * （quotaKind 等字段保留）。
 */
function frameThrown(fe) {
  if (!fe) return fe;
  const c = String(fe.code != null ? fe.code : '').trim();
  if (AUTH_BIZ_MAP[c]) {
    const mapped = AUTH_BIZ_MAP[c];
    // 403 的 message 带「无权限」锚：retryable(403) 按文案认出可换号
    const why = mapped === 403 ? '无权限访问' : '鉴权失败';
    return {
      code: mapped,
      message: `qoder auth biz(${c}): ${why}${fe.message ? ': ' + fe.message : ''}`,
    };
  }
  if (c === '103') {
    return {
      code: 429,
      message: `qoder dup(103): ${fe.message || 'Duplicate request'}（请求签名判重，重试即解）`,
      dupRequest: true,
    };
  }
  if (OPAQUE_SUB400.test(c) || OPAQUE_OVER400.test(c)) {
    return {
      code: 400,
      message: `qoder biz(${c}): ${fe.message || '上游业务错误'}`,
      opaqueCode: c,
    };
  }
  if (isContentPolicy(fe.message)) return { ...fe, policy: true };
  return fe;
}

/**
 * 顶层帧的**无语义渲染码**识别（<400，payloadError/quotaFrameError 都认不出
 * 的那批）。只看顶层 code 字段，不匹配帧的字符串全文——模型正文里讨论到
 * `{"code":"115"}` 不能误伤（与 quotaFrameError 同一纪律）。
 * 返回原始 {code, message}，映射交给 frameThrown。
 */
function bizFrameError(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const c = String(parsed.code != null ? parsed.code : '').trim();
  if (!OPAQUE_SUB400.test(c)) return null;
  return { code: c, message: String(parsed.message || '').trim() };
}

/** bizFrameError 的响应原文版（SSE 行或裸 JSON，逐行解析、只看顶层 code） */
function bizFromBody(raw) {
  const text = String(raw || '');
  for (const line of text.split('\n')) {
    const t = line.trim();
    const json = t.startsWith('data:') ? t.slice(5).trim() : t;
    if (!json || json === '[DONE]') continue;
    let o;
    try { o = JSON.parse(json); } catch (e) { continue; }
    const be = bizFrameError(o);
    if (be) return be;
  }
  return null;
}

/** frameThrown 的结果 → 抛出的 Error：statusCode 钳制 + 全部标志透传 */
function thrownFrameErr(fe, sent) {
  const t = frameThrown(fe);
  const err = new Error(`qoder ${t.code}: ${t.message}`);
  err.statusCode = httpStatusOf(t.code);
  if (t.quotaKind) err.quotaKind = t.quotaKind;
  if (t.policy) err.policy = true;
  if (t.dupRequest) err.dupRequest = true;
  if (t.opaqueCode) err.opaqueCode = t.opaqueCode;
  // P1-3：上游业务码与请求 ID 单独带出来，不塞进 message 让人从文本里抠。
  // 取不到就是空串——0/null 会被读成「上游明确报了 0 号错误」。
  if (fe.requestId != null) err.upstreamRequestId = String(fe.requestId).slice(0, 120);
  else if (fe.request_id != null) err.upstreamRequestId = String(fe.request_id).slice(0, 120);
  const upstreamCode = t.opaqueCode || t.code || fe.code;
  if (upstreamCode != null && String(upstreamCode).trim()) err.upstreamCode = String(upstreamCode).slice(0, 40);
  if (sent !== undefined) err.sent = sent;
  return err;
}

// ---------------------------------------------------------------------------
// Qoder 计费平台的业务码（< 400，payloadError 不认，必须通道层自己识别）。
//
// 信封原文（2026-10-30 对齐 qoder2api-hub #108 的现场日志）：
//   112 额度耗尽    HTTP 403 + {"code":"112","message":"{\"pricingUrl\":...}"}
//   110 每日次数上限 {"code":"110","message":"Billing daily count exceeded"}
//   114 试用账号受限 / 430 客户端版本过低
//
// 处置（对齐 hub #108，四条不变量）：
//   · 112/110/114 → soft 冷却 + **换号**（别的账号可能还有额度）：112/114 冷却
//     30 分钟；110 冷却到本地 0 点（池会夹到软冷却封顶 2h，到期前每 2h 探一次）。
//   · **不禁用账号、不进熔断**——配额问题不是凭证失效/未知故障。
//   · 不写模型级冷却——配额是账号级的。
//   · 430 → 换号无用（每个号都会 430），快速失败 + 明确文案，不惩罚账号。
// ---------------------------------------------------------------------------

/** 112/114 的固定冷却（30 分钟后探一次：期间可能签到到账/充值到账） */
const QUOTA_COOLDOWN_MS = 30 * 60 * 1000;

/** 冷却到下一个本地 0 点（每日次数上限的恢复窗口） */
function msUntilMidnight(now) {
  const d = now ? new Date(now) : new Date();
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
  return Math.max(60 * 1000, target.getTime() - d.getTime());
}

/** 从错误文本认额度类业务码。信封可能多层转义，先剥反斜杠归一化。 */
function quotaKindOfText(text) {
  const s = unescapeDeep(text);
  if (/"code"\s*:\s*"112"|"pricingUrl"/i.test(s)) return 'exhausted';
  if (/"code"\s*:\s*"110"|Billing daily count exceeded/i.test(s)) return 'daily';
  if (/"code"\s*:\s*"114"/.test(s)) return 'trial';
  if (/"code"\s*:\s*"430"/.test(s)) return 'version';
  return '';
}

/**
 * 逐帧识别额度类错误帧。**只看顶层 code 字段**，不匹配帧的字符串全文——
 * 模型输出里讨论到 `{"code":"112"}` 时不能误伤正文。
 * 返回 {code, message, quotaKind} 形状（与 payloadError 同形，code 用 403 语义）。
 */
function quotaFrameError(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const c = String(parsed.code != null ? parsed.code : '').trim();
  if (!/^(112|110|114|430)$/.test(c)) return null;
  const kind = c === '112' ? 'exhausted' : c === '110' ? 'daily' : c === '114' ? 'trial' : 'version';
  const msg = String(parsed.message || '').trim();
  return { code: 403, message: `qoder quota ${kind}(${c})${msg ? ': ' + msg.slice(0, 160) : ''}`, quotaKind: kind };
}

/** 从响应原文（SSE 行或裸 JSON）里找额度类错误帧。逐行解析、只看顶层 code。 */
function quotaFromBody(raw) {
  const text = String(raw || '');
  for (const line of text.split('\n')) {
    const t = line.trim();
    const json = t.startsWith('data:') ? t.slice(5).trim() : t;
    if (!json || json === '[DONE]') continue;
    let o;
    try { o = JSON.parse(json); } catch (e) { continue; }
    const fe = quotaFrameError(o);
    if (fe) return fe;
  }
  return null;
}

/** 判重的短冷却（与排队挂起同量级：请求级问题，不是账号坏了） */
const DUP_COOLDOWN_MS = 5000;

/**
 * 喂池的错误形状。105→401 的旧映射保留；额度类改喂「429 + 显式时长」——
 * classify 对显式 retryAfterMs 只透传（见 upstream-errors），applySoftCooldown
 * 拿它做固定冷却且不递增 soft_streak。430 喂 400（不惩罚）。
 *
 * 2026-11-01 增三支：审核拒绝/无语义码 → 400（不惩罚账号——前者拒绝的是
 * 内容不是账号，后者语义未知宁可少惩罚）；判重 → 429 + 5 秒短冷却。
 */
function poolInfoOf(e, model) {
  const code = Number(e.statusCode) || 0;
  // VL 前置拒绝（P2-24）：拒绝的是「模型不支持图像」这件事，与账号健康
  // 无关——绝不能因此罚号/进冷却（否则一次误配的请求能把整个池打冷）。
  // 走 400 + 不惩罚，与审核拒绝同一条处置。
  if (e.visionBlocked) return { status: 400, message: e.message, model };
  const qk = e.quotaKind || quotaKindOfText(e.message);
  if (qk === 'version') return { status: 400, message: e.message, model };
  if (qk) {
    return {
      status: 429,
      message: e.message,
      model,
      retryAfterMs: qk === 'daily' ? msUntilMidnight() : QUOTA_COOLDOWN_MS,
    };
  }
  if (e.policy || isContentPolicy(e.message)) return { status: 400, message: e.message, model };
  if (e.dupRequest) return { status: 429, message: e.message, model, retryAfterMs: DUP_COOLDOWN_MS };
  if (e.opaqueCode) return { status: 400, message: e.message, model };
  return { status: poolStatusOf(code), message: e.message, model };
}

// ---------------------------------------------------------------------------
// 国际版推理主机候选链（constants.chatStreamCandidates：api3→api2→api1）。
// 只有**连接建立阶段**的失败才切候选——「已连上但没数据」（首字节/读空闲
// 超时）说明主机可达，换主机无意义，交回上层按限流/换号处置。
// ---------------------------------------------------------------------------
const CONN_PHASE = /^(ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EPROTO)$/;
function isConnPhaseError(e) {
  return !!(e && typeof e.code === 'string' && CONN_PHASE.test(e.code));
}
function hostOf(url) {
  try { return new URL(url).host; } catch (e) { return String(url); }
}

/** 依次尝试候选主机；连接层失败且（流式）还没转发过任何帧时切下一个 */
async function postWithFallback(candidates, fn, isDelivered) {
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await fn(candidates[i]);
    } catch (e) {
      lastErr = e;
      if (i >= candidates.length - 1 || (isDelivered && isDelivered()) || !isConnPhaseError(e)) throw e;
      console.warn(`[qoder] 推理端点 ${hostOf(candidates[i])} 连接失败（${e.code}），切换备用端点 ${hostOf(candidates[i + 1])}`);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// 排队等待（2026-10-30，官方客户端的轮询协议 + hub 验证过的盲等兜底）。
//
// 官方行为（hub 文档 7.1 逆向）：被 10605（isQueued:true）拒绝后**不结束请求**，
// 带着同一个 requestSetId 轮询 queue/status，每轮先睡 retryAfterSeconds，
// 放行才重发推理，总预算默认 60 分钟。此前我们每次重试都换新的
// request_set_id——等于每次重新排队，这正是「等 30 秒也不保证放行」结论的
// 疑似真因；所以排队模式下 request_set_id 在同一次 send() 内保持稳定
// （buildBody 的 opts.requestSetId）。
//
// 配置**每次现读**：chat.js 曾把 env 读死在模块加载时（测试与调参都不便），
// 这里不重复那个坑。
// ---------------------------------------------------------------------------
function queuePollDeadline() {
  // 运行期配置（P0-3）：这三组排队参数此前是模块加载时读一次 env 就定死，
  // 调阈值要重启网关。runtime.pick 读不到时回落到原字面默认值。
  if (runtime.pick('queue.pollEnabled', true) !== true) return 0;
  const budget = Math.max(0, Number(runtime.pick('queue.pollBudgetMs', 60000)) || 0);
  return budget > 0 ? Date.now() + budget : 0;
}

function queuePollIntervalMs(retryAfterMs) {
  const env = Number(runtime.pick('queue.pollIntervalMs', 0));
  if (Number.isFinite(env) && env > 0) return env; // 面板/测试注入
  return Math.min(Math.max(retryAfterMs || 5000, 5000), 20000);
}

// 只认**信封型**排队（10605 / isQueued / RESOURCE_LIMIT / CALL_COUNT_LIMIT）。
// 另有**静默形态**（上游收了请求、回空 ack 然后沉默 → chat.js 的 content
// deadline / read idle 掐断）——2026-10-30 实测它才是当下最主要的排队形态，
// 同样进等待轮（budget 天然封顶，不会比旧路径更糟：旧路径是掐断后直接失败）。
const QUEUEABLE_TEXT = /10605|isQueued|RESOURCE_LIMIT|CALL_COUNT_LIMIT/i;
function queueableThrottle(text) {
  return QUEUEABLE_TEXT.test(unescapeDeep(String(text || '')));
}
const SILENCE_QUEUED_TEXT = /qoder upstream (queued|read idle|first-byte timeout)/;

function queueTypeOf(message) {
  const m = /"queueType"\s*:\s*"([^"]+)"/i.exec(unescapeDeep(String(message || '')));
  return (m && m[1]) || 'p3';
}

/**
 * FEFO（最早到期优先）候选集：有临期积分批次的账号 uid 集合。
 *
 * 积分领取后 30 天作废、上游没有逐批余额接口（领取额≠剩余额，见 grants.js
 * 头注释）——不用掉就白白过期。池的 expiring 过滤在集合非空时**把候选限制
 * 在集合内**，所以这里只收「真有临期批次」的账号；`DUMATE_QODER_FEFO_DAYS`
 *（默认 3 天）窗口外的批次不参与，`0` 整体关闭。查询失败返回 null（退回
 * 普通选号），绝不因账本问题挡住请求。
 */
function fefoUidSet(usable) {
  const days = Number(runtime.pick('limits.fefoDays', 3));
  if (!(days > 0)) return null;
  try {
    const set = new Set();
    for (const g of grants.expiring({ withinMs: days * 86400000 })) {
      // 账本字段是 accountId（grants.fromClaim 写入的驼峰命名）——曾写成
      // account_id，find 恒失败、集合恒空，FEFO 从未生效过（2026-11-01 修）。
      const acc = usable.find((a) => a.id === g.accountId);
      if (acc) set.add(channelPool.uidOf(CHANNEL, acc.id));
    }
    return set.size ? set : null;
  } catch (e) { return null; }
}

/**
 * 这个错误换账号还有救吗？
 *
 * 判据与千问同一思路：4xx（除 401/402/429/403-模型不可用）是请求本身的问题，
 * 换号也只是再失败一次。**只按数字 code 判，不匹配 message**。
 *
 * Qoder 特有：**额度耗尽时请求会挂起（不报错）**，所以这里看不到 402；
 * 真正会看到的是 `Login expired`（105，凭证失效，换号有用）与模型不可用。
 *
 * **限流（10605 + RESOURCE_LIMIT / CALL_COUNT_LIMIT）必须换号**：
 * 排队的粒度是 (账号, 模型)，两个账号的队列位置不同——实测同一分钟，
 * 一个账号的 dfmodel 在排 2410 位，另一个账号的 gfmodel 直接 200。
 * 旧判据只看 403 + 一组模型/权限文案，限流落到「不可换号」分支，
 * 于是第二个账号白放着、用户拿一个 403。
 */
function retryable(code, message, quotaKind) {
  // 内容审核拒绝先于一切状态码判（含 n===0 的网络分支——带审核串的「未知
  // 状态错误」也是上游拒绝）：拒绝的是这批内容，换哪个号发同一份 body 都会
  // 被拒（hub：确定性拒绝，重试无效）。判据在完整 message 上，因为上游常把
  // 它包在 HTTP 500 / 200 帧里，数字 code 认不出。
  if (isContentPolicy(message)) return false;
  const n = Number(code);
  if (!Number.isFinite(n) || n === 0) return true; // 网络错误/超时：换号试一次
  // 额度类业务码先于 403 文案判：112/110/114 换号有用（别的号可能还有额度）；
  // 430 是版本门，换号无用——快速失败，客户端拿到明确文案。
  const qk = quotaKind || quotaKindOfText(message);
  if (qk) return qk !== 'version';
  if (n === 401 || n === 402 || n === 429) return true;
  if (n === 105) return true; // Login expired：凭证失效，换号有用
  if (isThrottle(message)) return true; // 上游排队/限流：换号可能落到没排队的那个
  if (n === 403) {
    return /not available|无权限|无权访问|login expired|expired/i.test(String(message || ''));
  }
  if (n >= 500) return true;
  return false;
}

function markFailure(account, msg) {
  try { authStore.patch(account.id, { lastError: normalizeError(msg) }); }
  catch (e) { /* 记不下不影响主流程 */ }
}

// 模型表补拉的退避窗口：失败后这段时间内不再试，避免每个请求都白等一次
// 20s 超时（模型表接口的 TIMEOUT_MS）。成功则清掉。
const MODEL_FETCH_BACKOFF_MS = 60000;
const modelFetchFailedAt = new Map();
// 同一账号的补拉共用一次 in-flight 请求：冷缓存 + 并发请求时，
// 各拉一次就是各等一次 20s。
const modelFetchInflight = new Map();

/**
 * 解析模型名；缓存里认不出来时补拉一次模型表再解析。
 *
 * 返回 `{ key, models }`。补拉失败就沿用现有缓存（可能为空）原样透传——
 * 让上游自己报错，比静默回落到别的模型好。
 *
 * 为什么不能只靠启动预热：模型表缓存按「区域 + 账号」隔离，换号重试会落到
 * 另一个账号，那份缓存可能是空的；启动时上游抖动也会让预热失败且永不重试。
 */
async function resolveModelWithFetch(auth, rawName) {
  const cached = session.cachedModels(auth) || [];
  const key = chat.resolveModelKey(rawName, cached);
  const bare = String(rawName || '').trim().replace(/^qoder\//i, '');
  const known = (list) => list.some((m) => m && (
    m.key === bare || String(m.name || '').toLowerCase() === bare.toLowerCase()
  ));
  // 已经解析出来了（别名 / 内部 key / 显示名命中），不需要再拉
  if (cached.length && (key !== bare || known(cached))) return { key, models: cached };

  const ck = `${constants.normalizeRegion(auth.region)}:${auth.uid || auth.id}`;
  if (Date.now() - (modelFetchFailedAt.get(ck) || 0) < MODEL_FETCH_BACKOFF_MS) {
    return { key, models: cached };
  }
  let inflight = modelFetchInflight.get(ck);
  if (!inflight) {
    inflight = session.fetchModels(auth).catch(() => null);
    modelFetchInflight.set(ck, inflight);
    inflight.then(() => { if (modelFetchInflight.get(ck) === inflight) modelFetchInflight.delete(ck); });
  }
  const r = await inflight;
  if (r && r.ok && r.models && r.models.length) {
    modelFetchFailedAt.delete(ck);
    return { key: chat.resolveModelKey(rawName, r.models), models: r.models };
  }
  modelFetchFailedAt.set(ck, Date.now());
  return { key, models: cached };
}

/**
 * 用指定账号跑一次请求。
 *
 * 与千问的 runOnce 结构对应，但签名是本地调用：
 *   buildBody → cosy.encode → newSession(该账号身份) → buildHeaders → post
 */
async function runOnce(account, payload, onChunk, opts, meter) {
  const auth = await session.ensureAccount(authStore, account);
  const region = constants.normalizeRegion(auth.region);
  const ep = constants.endpointsOf(region);
  // 上下文取该模型的**最大档**（模型表 context_config 的 1M/400K/200K）。
  // 缓存没预热时回落到默认档（buildBody 的 200000）。DUMATE_QODER_CONTEXT=default
  // 可整体退回默认档。
  //
  // 模型名解析要拿模型表：调用方写 `qoder/GLM-5.3-Flash`（真实名）或
  // `qoder/gfmodel`（内部 key）都要认，前者是给人看的。
  //
  // **缓存为空时必须补拉一次**（2026-10-22 修）：以前这里是纯同步读缓存，
  // 缓存为空就把显示名原样当 key 发给上游——上游认不出，回
  // `provider_error: All backends failed`，客户端收到 200 + 空回答。
  // 启动预热解决不了换号落到另一个账号的情况（缓存按账号隔离），
  // 所以热路径上留一次带退避的兜底拉取。
  const resolved = await resolveModelWithFetch(auth, payload && payload.model);
  const cachedModels = resolved.models;
  const modelKey = resolved.key;
  // 把**实际发给上游的 key** 报给埋点。不报的话 `mapped_model` 只记录调用方
  // 写的名字，显示名有没有解析成功在日志里看不出来——这次的空回答问题
  // 恰恰就是「名字没解析」却完全不可见。
  if (opts && typeof opts.onModel === 'function') {
    try { opts.onModel(modelKey); } catch (e) { /* 上报失败不影响请求 */ }
  }
  const modelMeta = cachedModels.find((m) => m.key === modelKey)
    // 活动模型补充（issue #9）：HungerG（hmodel）不在动态模型清单里，meta 从
    // catalog.js 的补充表出——思考档位归一化与上下文档位（1M）才不会丢失。
    || require('./catalog').supplementMetaOf(modelKey);
  const ctxMax = process.env.DUMATE_QODER_CONTEXT === 'default' ? null : (modelMeta && modelMeta.maxInputTokens);

  // **VL 前置校验（P2-24）**：非视觉模型传图在本地 400，不放行到上游。
  // 图片是 base64 data URI，一次请求可能几十 MB——放行后被拒等于白传一遍，
  // 还多一次 413 风险（SLB 30MB 硬限）。判据在 vl-guard.js：只在模型表**明确
  // 说**「不是多模态」时拒绝，表不可用/模型不在表里一律放行（误拒的代价是
  // 「本来能用的模型被挡住」，比放行重得多）。
  {
    const vl = require('./vl-guard').checkVision({
      messages: payload && payload.messages,
      modelKey,
      models: cachedModels,
    });
    if (vl.blocked) throw require('./vl-guard').visionError(vl);
  }

  // COSY 会话与账号身份绑定：uid / device_token 都进签名。
  // machineId/Token/Type 每账号一份（登录时生成并持久化）。
  const sess = cosy.newSession({
    name: auth.nickname || '',
    aid: auth.uid || '',
    uid: auth.uid || '',
    yxUid: '',
    organizationId: '',
    organizationName: '',
    userType: auth.userType || 'personal_standard',
    securityOauthToken: auth.accessToken,
    refreshToken: auth.refreshToken,
  }, auth.machineId || '', auth.machineToken || '', auth.machineType || '5');

  // 「播报即收尾」（共享判定见 src/repair.js）：带工具的请求启用缓冲门 + 修复重试。
  // 参数取自运行期配置（P0-3）：面板改完下一次请求就生效，不必重启网关。
  const caps = repairCaps();
  const repairable = chat.hasFunctionTools(payload) > 0 && caps.REPAIR_MAX > 0;
  // request_id 每轮新生成（单次请求的标识，复用可能被上游当幂等重试合并）；
  // session_id 钉住：修复轮是同一段对话的下一句。request_set_id（排队槽位键）
  // 也不钉——修复轮换新槽位，queue/status 查询（queueWaitRound 里的
  // activeSetId）跟着看新槽位。
  const pinnedSession = (payload && payload.session_id) || crypto.randomUUID();
  // 一个修复轮的重建：追加了消息后签名内容变了，body/编码/请求头必须整套重造
  // （签名包含 body 内容）。签名已是纯本地调用，重签没有 wasm 时代的阻塞性代价。
  let activeSetId = '';
  let encBody = '';
  let headers = null;
  const HEADER_EXTRA = {
    'accept-encoding': 'identity',
    // 模型 key 必须同时放请求头——实测只放 body 时上游仍走 auto
    'x-model-key': modelKey,
    'x-model-source': 'system',
  };
  const applyRound = async (p, setId) => {
    activeSetId = setId || '';
    const bodyJson = chat.buildBody(modelKey, p, {
      maxInputTokens: ctxMax,
      // 思考档位归一化要读模型的 thinking_config（见 chat.resolveReasoningEffort）
      modelMeta,
      // max_tokens 上限自学习（max-output.js）：撞过上限的模型出站前自动 clamp
      maxOutputTokens: maxOutput.get(region, modelKey),
      sessionId: pinnedSession,
      // 排队槽位键（官方轮询协议）：queue/status 与请求体必须带同一个值
      requestSetId: activeSetId || undefined,
    });
    // encode 进 worker（审计 P1-5b）：几 MB 请求的编码不再独占事件循环
    encBody = await cosy.encodeAsync(Buffer.from(bodyJson));
    // 体积前置检查：超 SLB 上限就本地拒绝，别让连接被 RST 后当成网络错误
    // 反复换号重放（会把整池打进熔断）。
    chat.assertBodySize(encBody);
    headers = cosy.buildHeaders(sess, ep.ChatPathSig, encBody, 'text/event-stream', HEADER_EXTRA, { sse: true });
  };
  /**
   * 只重签名、不动请求体（排队等待轮用）。
   *
   * **排队重发必须重签**（2026-10-31 实测，这是「Qoder 一直转圈」的主因之一）：
   * 排队等待轮按官方协议用**同一份**加密请求体重发（同一个 request_set_id 是
   * 排队槽位的钥匙），但早先连 `headers` 也一并复用——上游按签名字节去重，
   * 第二次起一律回 `{"code":"103","message":"Duplicate request"}`。
   *
   * 两个致命后果叠加：103 < 400，`payloadError` 认不出（它不是错误信封），
   * 请求于是**静默**挂到内容超时才被掐断；去重判据与时间间隔无关（实测同一份
   * headers 间隔 7 秒重发仍是 103），所以只靠等待永远绕不开。
   *
   * 实测对照（同一 request_set_id 连发）：
   *   · 复用 headers → `103 Duplicate request`，之后沉默
   *   · 每轮重建 headers → 正常拿到 10605 / 放行，第 5 轮出内容
   *
   * 重签只影响 Authorization 里的 payloadB64（`requestId` 每次新生成）与
   * cosy-date，**不动 encBody**，所以排队槽位不受影响。代价实测：小请求 0.1ms、
   * 800KB 请求 18.8ms——相对一轮 5~20 秒的排队等待可以忽略。
   */
  const reSign = () => {
    headers = cosy.buildHeaders(sess, ep.ChatPathSig, encBody, 'text/event-stream', HEADER_EXTRA, { sse: true });
  };
  await applyRound(payload, opts.requestSetId);
  // 出站代理（E 包接线）：账号 proxy 字段 > 全局 DUMATE_PROXY，无代理 null 直连
  const agent = proxyAgent.getAgentFor(account);

  // ---- 排队等待（官方轮询协议）----
  // 预算由 send() 按整次请求下发（opts.queueDeadline），所有账号共享；
  // 0 = 关闭（拿到限流直接交回上层，行为与旧快速轮询一致）。
  const queueDeadline = Number(opts.queueDeadline) > 0 ? Number(opts.queueDeadline) : 0;
  // queue/status 用与推理相同的 COSY 会话签名（签名 body 传空串）；查询主机
  // 用「本次尝试实际打到的那个」（队列跟着主机走）。连续两次不可用就停止
  // 探测、退化为纯盲等重发（hub 验证过的形态），端点不存在不影响主流程。
  //
  // **签名必须每次重建，不能复用**（2026-10-31 实测）：与推理请求同一个去重
  // 机制——同一份 headers 连发，第二次起一律 `403 {"code":"103","message":
  // "Duplicate request"}`，而 `getQueueStatus` 对非 200 返回 null，于是
  // `statusFailures` 两次就把它判成「端点不可用」，官方排队轮询协议**整条
  // 退化成盲等重发**。实测同一份 headers 间隔 7 秒重发仍是 103（判据与时间
  // 无关）；每次重建则连续 3 次全部 200。
  const statusHeaders = () => (queueDeadline > 0
    ? cosy.buildHeaders(sess, '/api/v2/service/ask/queue/status', '', 'application/json')
    : null);
  let statusUsable = queueDeadline > 0;
  let statusFailures = 0;
  let queueWaitStart = 0;
  /**
   * 一轮排队等待：按上游给的 retryAfterSeconds 睡眠（夹在 [5s, 20s]，测试可
   * 注入），然后 best-effort 查一次 queue/status。返回 'retry'（用同一份
   * 加密请求体重发）或 'giveup'（预算耗尽 / 上游明说要排到预算之外——把
   * 节流错误如实交回上层，429 语义不变）。
   * 静默形态传 skipFirstSleep：掐断本身已经等过一轮沉默，立即查状态。
   */
  const queueWaitRound = async (message, origin, { skipFirstSleep = false } = {}) => {
    if (!queueWaitStart) queueWaitStart = Date.now();
    const remaining = queueDeadline - Date.now();
    if (remaining <= 0) return 'giveup';
    // 静默形态跳过首睡的前提是**真的会查状态**——statusUsable 关掉后无睡眠
    // 的盲等会变成每 6s（content deadline）紧循环重撞上游
    if (!skipFirstSleep || !statusUsable) {
      const waitMs = queuePollIntervalMs(throttleRetryMs(message));
      await sleep(Math.min(waitMs, remaining) + Math.floor(Math.random() * 250));
      if (Date.now() >= queueDeadline) return 'giveup';
    }
    // 盲等重发（没查状态也要重签名）——复用 headers 会被判 103 Duplicate
    // request，等待再久也绕不开（见 reSign 的注释）。
    reSign();
    if (!statusUsable || !origin || !activeSetId) return 'retry';
    const st = await chat.getQueueStatus(origin, statusHeaders(), {
      modelKey,
      queueType: queueTypeOf(message),
      requestId: activeSetId, // 当前修复轮自己的槽位键（首轮 = send() 下发的那份）
      agent,
    }).catch(() => null);
    // 排队等待是分钟级行为，没有日志就没法排障（实测 2026-10-30：27s 失败的
    // 请求看不到 status 返回了什么）。每轮一行，排队事件本身低频。
    console.warn(`[qoder] 排队等待 status=${st ? st.state : 'unavailable'}`
      + `${st && st.retryAfterMs > 0 ? `(retryAfter=${Math.round(st.retryAfterMs / 1000)}s)` : ''}`
      + ` 已等 ${Math.round((Date.now() - queueWaitStart) / 1000)}s/${Math.round((queueDeadline - queueWaitStart) / 1000)}s`);
    if (st == null) {
      statusFailures += 1;
      if (statusFailures >= 2) statusUsable = false;
      return 'retry';
    }
    // 早停（不重试）：见上面的 'giveup' 分支
    if (st.state === 'queued' && st.retryAfterMs > 0 && Date.now() + st.retryAfterMs > queueDeadline) {
      return 'giveup';
    }
    // 重发前必须重签名——复用 headers 会被上游判 103 Duplicate request，
    // 请求随之静默挂到内容超时（见 reSign 的注释）。
    reSign();
    return 'retry'; // released → 立即重发；unknown → 盲等重发（hub 形态）
  };

  const startedAt = Date.now();
  // 本条请求的 credits（上游 usage 直给）。流式路径逐帧扫、取最大值——
  // 上游会在多帧里重复带 usage，最后一帧才是整轮合计。
  let peakCredits = null;
  // 最后一帧的完整 usage（tokens 由此取——实测倍率 billedRate 的分母）
  let lastUsage = null;
  // 参数两种形状都收：流式路径给的是整帧（看 j.usage.credits），
  // 非流式给的是聚合后的 usage 对象本身（看 u.credits）。
  const noteCredits = (o) => {
    const u = o && o.usage ? o.usage : o;
    if (!u) return;
    const v = Number(u.credits);
    if (Number.isFinite(v)) peakCredits = peakCredits == null ? v : Math.max(peakCredits, v);
    if (u.total_tokens != null || u.prompt_tokens != null) lastUsage = u;
  };
  try {
    if (onChunk) {
      // 两个「已吐帧」标志要分清：
      //   sawUp —— 上游送来了真实数据帧（老 `sent` 的口径），错误/排队判定用
      //            它：缓冲门扣住的帧也算「上游来过数据」；
      //   sent  —— 帧已**到达下游**，err.sent 用它：缓冲里的帧没交出去，
      //            此刻换号/重试都还来得及（错误被吞、换号不被挡）。
      // `[DONE]` 是哨兵、不是上游数据帧——两把都不算，旧实现把它也算成
      // 「已吐帧」会让「一帧数据都没有」的错误被误判成已开始输出。
      let sawUp = false;
      let sent = false;
      let firstErr = null;
      let doneSeen = false;
      let gate = null;
      // DeepSeek 族 reasoning 回填的素材：本轮正文与思维链（只有最终成功的
      // 那一轮才会写进缓存，修复轮整轮丢弃）。
      let contentAcc = '';
      let reasoningAcc = '';
      const toolIds = new Map(); // tool_call index -> 补出来的 id
      const rememberTurn = () => {
        try { chat.rememberReasoning(pinnedSession, contentAcc, reasoningAcc, modelKey); }
        catch (e) { /* 缓存失败不影响响应 */ }
      };
      const candidates = constants.chatStreamCandidates(region);
      // 排队状态查询打「本次尝试实际用的主机」——队列跟着主机走
      let statusOrigin = '';
      const down = (inner) => { sent = true; onChunk(inner); };
      // 单次尝试封装：排队放行后用**同一份加密请求体**（同一个 request_set_id）
      // 原样重发，四个状态标志随之复位
      const attemptStream = () => {
        firstErr = null; sent = false; doneSeen = false; sawUp = false;
        contentAcc = ''; reasoningAcc = ''; toolIds.clear();
        // 识别到错误帧就立刻中止上游：Qoder 零额度时是**挂起**而不是报错，
        // 不主动断就要等 socket 空闲超时（600s），客户端早已超时。
        const ac = new AbortController();
        const deliver = gate ? (inner) => gate.onInner(inner) : down;
        const onInner = (inner) => {
          if (firstErr) return;
          // 哨兵有门时交门暂扣（finish() 收尾补发，顺序在 usage/finish 之后），
          // 无门维持「延后到状态检查之后再转发，避免先发 200 + [DONE] 再抛错」
          if (inner === '[DONE]') { doneSeen = true; if (gate) deliver(inner); return; }
          let parsed = null;
          try { parsed = JSON.parse(inner); } catch (e) { /* 非 JSON 帧照原样转发 */ }
          if (parsed) {
            const err = frameThrown(chat.payloadError(parsed) || quotaFrameError(parsed) || bizFrameError(parsed));
            if (err) {
              firstErr = err;
              try { ac.abort(); } catch (e) { /* 已结束 */ }
              return;
            }
            noteCredits(parsed);
            // 上游真实模型的指纹（P1-3）：响应 model 恒为 auto，只有它认得出后端。
            // 只上报第一个非空值（逐帧重复，取首个即可），异常吞掉。
            if (parsed.system_fingerprint && opts && typeof opts.onFingerprint === 'function') {
              try { opts.onFingerprint(String(parsed.system_fingerprint).slice(0, 120)); } catch (e2) { /* 上报失败不影响请求 */ }
            }
            // 累积本轮正文/思维链，供下一轮 DeepSeek reasoning 回填
            const ch0 = parsed.choices && parsed.choices[0];
            const d0 = ch0 && ch0.delta;
            if (d0) {
              if (d0.content) contentAcc += d0.content;
              if (d0.reasoning_content) reasoningAcc += d0.reasoning_content;
            }
            // usage 缓存字段归一化（#112）：DeepSeek/Qwen 的缓存命中数字搬到
            // 标准位 prompt_tokens_details.cached_tokens，改写发生在转发前——
            // 原样转发的话按标准协议解析的客户端读到的缓存恒为 0。
            // tool_call.id 缺失同样就地补全（上游偶发不带 id 的增量帧）。
            const changedUsage = parsed.usage && chat.normalizeUsageCache(parsed.usage);
            const changedIds = chat.backfillToolCallIds(parsed, toolIds);
            if (changedUsage || changedIds) inner = JSON.stringify(parsed);
          }
          // 只有**过了错误判定**的帧才算「上游真实数据」——排队信封（10605）
          // 与额度错误帧必须留在 sawUp=false，否则排队等待轮的守卫失效。
          sawUp = true;
          deliver(inner);
        };
        return postWithFallback(candidates, (url) => {
          statusOrigin = new URL(url).origin;
          return chat.postStream(url, encBody, headers, onInner, { signal: ac.signal, agent });
          // 换主机的守卫用 **sawUp**（上游真的送来过数据）而不是「已到达下游」：
          // 缓冲门把正文扣住时「到达下游」恒为 false，用它会让「已经收到正文、
          // 连接随后断了」的请求去切备用主机，从而把两段内容拼在一起。
          // 连接层失败本身发生在收数据之前，sawUp 的语义正合适。
        }, () => sawUp);
      };
      // 「播报即收尾」的修复轮状态：判定在排队轮的正常出口（见下方收尾段）
      let repairAttempt = 0;
      let curPayload = payload;
      let nextRound = false;
      for (;;) {
        // 排队等待轮（官方协议）的重试会重复进这个循环体——它没拿到任何真实
        // 帧（sawUp=false），缓冲门是空的，重建无害；修复轮入口在此重建整轮
        // 状态与下一份请求体（applyRound 的重签是纯本地调用）。
        if (nextRound) {
          await applyRound(curPayload, crypto.randomUUID());  // 修复轮换新槽位键
          peakCredits = null;
          lastUsage = null;       // 每轮独立结算（每轮都是一次真实上游请求）
          nextRound = false;
        }
        gate = repairable ? repair.createChunkGate(down, true, caps.HOLD_CAP, {
          model: modelKey, channel: 'qoder',
          toolNames: repair.toolNamesOf(payload),
          echoMode: repair.toolEchoMode(),
        }) : null;
        // 尝试可能以**异常**结束（静默形态：content deadline / read idle 掐断
        // 时 postStream reject）——不能让它在等待判定之前飞出循环
        let res = null;
        let attemptErr = null;
        try { res = await attemptStream(); } catch (e) { attemptErr = e; }
        // 排队等待判定，两种形态：
        //   信封型：错误帧 / 错误体里带 10605 / isQueued 等（带 !sawUp 守卫——
        //           吐过帧之后 raw 里有模型输出，正文讨论到 10605 不能当排队）；
        //   静默型：上游收了请求、回空 ack 然后沉默，被我们自己的计时器掐断
        //           （掐断即已等过一轮沉默，跳过首睡立即查状态）。
        const silenceForm = attemptErr && SILENCE_QUEUED_TEXT.test(String(attemptErr.message || ''));
        const throttledMsg = silenceForm ? ''
          : firstErr
            ? (queueableThrottle(firstErr.message) ? firstErr.message : '')
            : (!sawUp && res && queueableThrottle(res.raw) ? String(res.raw || '') : '');
        if ((silenceForm || throttledMsg) && !sawUp && Date.now() < queueDeadline) {
          const verdict = await queueWaitRound(
            throttledMsg || String(attemptErr.message || ''),
            statusOrigin,
            { skipFirstSleep: silenceForm },
          );
          if (verdict === 'retry') continue;
          // giveup：预算耗尽 / 上游明说要排到预算之外——落到底下的 throw，
          // 把节流错误如实交回上层（429 语义不变）。
        }
        if (attemptErr) { attemptErr.sent = sent || (gate ? gate.result().emitted > 0 : false); throw attemptErr; }
        if (firstErr) {
          const err = thrownFrameErr(firstErr);
          // 门的 emitted 也算：reasoning 是直发的，有一帧到下游就不能再换号
          err.sent = sent || (gate ? gate.result().emitted > 0 : false);
          throw err;
        }
        // HTTP 层错误：上游 4xx/5xx 时 body 往往不是 SSE（没有 `data:` 行），
        // 上面一帧都收不到，旧实现就当成功返回 → 客户端 200 + 空响应。
        // 这里按状态码判，并从原始 body 里取上游的 message 如实报出。
        if (res.status >= 400) {
          const es = chat.envelopeStatus(res.raw);
          const detail = (es && es.message)
            || String(res.raw || '').replace(/\s+/g, ' ').trim().slice(0, 200)
            || 'upstream error';
          const err = new Error(`qoder ${res.status}: ${detail}`);
          err.statusCode = res.status;
          const qk = quotaKindOfText(String(res.raw || ''));
          if (qk) err.quotaKind = qk;
          // 审核拒绝常包在 HTTP 500 里（正文 discussion 也可能触发它），从 raw 认
          if (isContentPolicy(String(res.raw || ''))) err.policy = true;
          err.sent = sent || (gate ? gate.result().emitted > 0 : false);
          throw err;
        }
        // 200 但不是 SSE：上游偶尔用 200 回一个纯错误体（provider_error 就是
        // 这种形状）。**判据是「上游一帧真实数据都没来」**，不是「没收到
        // [DONE]」——后者恒为假（postStream 总会补一个）。
        if (!sawUp) {
          // 额度类业务码（112/110/114/430）< 400，envelopeStatus/payloadError
          // 都不认——它们才是「200 + 空回答」的另一半来源，单独兜一层。
          const qf = quotaFromBody(res.raw);
          if (qf) throw thrownFrameErr(qf, false);
          // 无语义渲染码（115/103…）同样 <400：额度层没认出的在这里兜
          const bf = bizFromBody(res.raw);
          if (bf) throw thrownFrameErr(bf, false);
          const es = chat.envelopeStatus(res.raw);
          if (es && es.code >= 400) {
            // envelopeStatus 的 code 可能是业务码（100401/80411…）：frameThrown
            // 负责映射/转 400，thrownFrameErr 负责把 statusCode 压回合法范围
            throw thrownFrameErr(es, false);
          }
        }
        // 正常收尾：哨兵有门时交给了门（finish() 收尾补发，顺序正文→usage→
        // finish→[DONE]），无门维持旧口径——「先有内容、再有结束标记」
        if (!gate && doneSeen) onChunk('[DONE]');
        meter.settle(peakCredits, { usage: lastUsage, expectedRate: billingExpectedRate(modelMeta) });
        // ----「播报即收尾」修复判定（与千问 / TRAE 同构）----
        if (!gate) { rememberTurn(); return res; }
        const g = gate.result();
        if (g.live || g.toolCalls > 0) { rememberTurn(); gate.finish(); return res; }  // 正常或在干活
        if (!repair.looksUnfinished(g.text, caps.HOLD_CAP)) { rememberTurn(); gate.finish(); return res; }
        if (repairAttempt >= caps.REPAIR_MAX) { rememberTurn(); gate.finish(); return res; }  // 上限到，吐给它收尾
        repairAttempt++;
        curPayload = repair.appendRepairNudge(curPayload);
        repair.logRepair('qoder', opts.reqId, repairAttempt, g.text);
        // 不 finish：本轮缓冲整轮丢弃（含暂扣的 usage / finish_reason），
        // 循环入口的 nextRound 重建门与请求体（applyRound 的重签是纯本地调用）
        nextRound = true;
        continue;
      }
    }
    // 非流式：post 聚合后一次返回，排队等待在返回前发生（客户端本来就在等
    // 完整结果，多等几秒不改变交互）。raw 只在 status>=400 时参与排队判定——
    // 200 的 raw 可能含模型正文，正文讨论到 10605 不能当成排队。
    // 「播报即收尾」的修复轮：判定在聚合出口，重试重建请求体（与流式同构）。
    let repairAttempt = 0;
    let curPayload = payload;
    let statusOrigin = '';
    for (;;) {
      let res = null;
      let attemptErr = null;
      try {
        res = await postWithFallback(
          constants.chatStreamCandidates(region),
          (url) => {
            statusOrigin = new URL(url).origin;
            return chat.post(url, encBody, headers, { agent });
          },
        );
      } catch (e) { attemptErr = e; }
      const silenceForm = attemptErr && SILENCE_QUEUED_TEXT.test(String(attemptErr.message || ''));
      const firstMsg = res && res.firstErr ? res.firstErr.message : '';
      const throttledMsg = silenceForm ? ''
        : firstMsg
          ? (queueableThrottle(firstMsg) ? firstMsg : '')
          : (res && res.status >= 400 && queueableThrottle(res.raw) ? String(res.raw || '') : '');
      if ((silenceForm || throttledMsg) && Date.now() < queueDeadline) {
        const verdict = await queueWaitRound(
          throttledMsg || String((attemptErr && attemptErr.message) || ''),
          statusOrigin,
          { skipFirstSleep: silenceForm },
        );
        if (verdict === 'retry') continue;
      }
      if (attemptErr) throw attemptErr;
      // `post` 现在会在数据块里识别错误信封并当场断流（与 postStream 同一纪律）。
      // 命中的 `firstErr` 是**最准确**的那份（带上游 code 与内层 message），
      // 优先用它——排在 envelopeStatus 之前，否则会先被 raw 的空壳信封盖掉，
      // 让 `retryAfterSeconds` / `modelKey` 这些限流判据丢掉。
      if (res.firstErr) {
      throw thrownFrameErr(res.firstErr);
    }
    const es = chat.envelopeStatus(res.raw);
    if (es && es.code >= 400) {
      const err = thrownFrameErr(es);
      const qk = quotaKindOfText(String(res.raw || ''));
      if (qk) err.quotaKind = qk;
      throw err;
    }
    // 额度类业务码 < 400，envelopeStatus 认不出——聚合前单独兜一层，
    // 否则「零额度挂起结束后回 200 + 112 错误体」会聚合成空回答。
    const qf = quotaFromBody(res.raw);
    if (qf) throw thrownFrameErr(qf);
    // 无语义渲染码（115/103…）同样 <400：额度层没认出的在这里兜
    const bf = bizFromBody(res.raw);
    if (bf) throw thrownFrameErr(bf);
    // 与流式路径同理：非 SSE 的 HTTP 错误体也要认，否则会聚合成一个空回答
    if (res.status >= 400) {
      const detail = String(res.raw || '').replace(/\s+/g, ' ').trim().slice(0, 200) || 'upstream error';
      const err = new Error(`qoder ${res.status}: ${detail}`);
      err.statusCode = res.status;
      if (isContentPolicy(String(res.raw || ''))) err.policy = true;
      throw err;
    }
    const payloads = [];
    for (const line of String(res.raw || '').split('\n')) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (raw === '[DONE]') continue;
      payloads.push(...chat.unwrap(raw));
    }
    // 响应里的 model 回填**真实名**（GLM-5.3-Flash），不是内部 key：
    // 流式帧是原样转发上游的（上游恒为 "auto"），非流式这条却会把
    // gfmodel 这种代号回给客户端，两边观感不一致
    const out = chat.aggregate(payloads, (modelMeta && modelMeta.name) || modelKey, {
      toolNames: repair.toolNamesOf(payload),
      echoMode: repair.toolEchoMode(),
    });
    // P1-3：上游真实模型的指纹（与流式同一口径）
    if (out && out.system_fingerprint && opts && typeof opts.onFingerprint === 'function') {
      try { opts.onFingerprint(String(out.system_fingerprint).slice(0, 120)); } catch (e2) { /* 上报失败不影响请求 */ }
    }
    // system_fingerprint 是给**排障**的（埋点），不是协议字段：Aggregate 的
    // 返回值会原样回给客户端，保留它无害（OpenAI 本就有这个字段），
    // 但上游没给时绝不造。
    // 非流式同样记下本轮 reasoning，供下一轮 DeepSeek 回填。**只在确认收尾时记**
    // ——修复轮会整轮丢弃，提前记会把被丢弃的那轮思维链留给下一句对话。
    const rememberOut = () => {
      try {
        const om = out && out.choices && out.choices[0] && out.choices[0].message;
        if (om) chat.rememberReasoning(pinnedSession, om.content, om.reasoning_content, modelKey);
      } catch (e) { /* 缓存失败不影响响应 */ }
    };
    if (out && out.usage) noteCredits(out.usage);
    if (opts && opts.onAccount) { /* 非流式也报一次 */ }
    meter.settle(peakCredits, { usage: lastUsage, expectedRate: billingExpectedRate(modelMeta) });
    // ----「播报即收尾」修复判定（与流式同构；不带工具 / 上限到 → 原样返回）----
    if (!repairable || repairAttempt >= caps.REPAIR_MAX) { rememberOut(); return out; }
    const omsg = (out.choices && out.choices[0] && out.choices[0].message) || {};
    if (Array.isArray(omsg.tool_calls) && omsg.tool_calls.length) { rememberOut(); return out; }
    if (!repair.looksUnfinished(omsg.content, caps.HOLD_CAP)) { rememberOut(); return out; }
    repairAttempt++;
    curPayload = repair.appendRepairNudge(curPayload);
    repair.logRepair('qoder', opts.reqId, repairAttempt, omsg.content);
    // 重试轮重建请求体（追加了消息，签名内容变了）：换新槽位键、重置每轮结算
    await applyRound(curPayload, crypto.randomUUID());
    peakCredits = null;
    lastUsage = null;
    continue;
    } // for(;;) 非流式排队重试 + 修复轮
  } catch (e) {
    // 网络错误没有 statusCode，标记一下让上层知道可以换号
    if (!e.statusCode) e.statusCode = 0;
    // max_tokens 上限自学习：上游的超限报错是 N 的唯一来源，在这里记下
    // （第一次如实报 400，之后 chat.buildBody 自动 clamp，不再踩第二次）
    const mt = /Range of max_tokens should be \[1,\s*(\d+)\]/i.exec(String(e.message || ''));
    if (mt) maxOutput.learn(region, modelKey, mt[1]);
    throw e;
  }
}

/**
 * 一次请求最多尝试几次。
 *
 * 每次尝试不一定是不同账号：上游排队是**请求级随机**的（实测同一账号挂起
 * 一次后紧接着的 5 次请求全部成功），所以「换号」不是唯一出路，等掉那几秒
 * 的短冷却再打同一个号往往就过了。MAX_ATTEMPTS 是总尝试次数上限，
 * 排队类失败会把 `tried` 清空重新轮询（见循环里的 transientOnly 分支）。
 */
const MAX_ATTEMPTS = 4;

/**
 * 排队重试的**总预算**（ms），含所有等待与请求本身。
 *
 * 2026-10-29 的结论（「等 30 秒也不保证放行，快速多试几次就交还客户端」）
 * 建立在一个当时不知道的事实上：每次重试都换了新的 request_set_id——等于
 * 每次重新排队。2026-10-30 引入官方轮询协议后（queuePollDeadline：共享
 * request_set_id + 按 retryAfterSeconds 睡眠 + queue/status 放行信号），
 * 等待有了真实的放行机制，两者并存：
 *   · 排队等待模式开启（默认）：runOnce 内按官方协议等待，本预算只兜「账号
 *     都轮过一遍后仍全是限流」的收尾场景；
 *   · 关闭（DUMATE_QODER_QUEUE_POLL=0）：回到纯快速轮询。
 *
 * 默认 6 秒。`0` 关闭（拿到限流就立刻回 429）。
 */
const QUEUE_PATIENCE_MS_DEFAULT = 6000;

/**
 * 排队快速轮询的总预算（ms，现读）。
 * `0` 关闭（拿到限流就立刻回 429）。
 */
function queuePatienceMs() {
  const v = Number(runtime.pick('queue.patienceMs', QUEUE_PATIENCE_MS_DEFAULT));
  return Number.isFinite(v) && v >= 0 ? v : QUEUE_PATIENCE_MS_DEFAULT;
}

const QUEUE_RETRY_STEP_MS_DEFAULT = 1500;

/**
 * 排队重试的间隔（ms，现读）。
 *
 * 实测：限流信封返回极快（150~1000ms），所以间隔不需要长——**过长的间隔
 * 恰恰是用户感知的「慢」**。原来的 3000ms 让每次空转都要多等 3 秒，
 * 5 轮就是 15 秒纯等待，实测首条请求因此耗到 27~35 秒。
 *
 * 取 1500ms：足够让上游侧翻页；再密则没有额外收益（实测连打 12 次全被拒），
 * 再疏则直接累加到用户等待（原 3000ms × 5 轮 = 15 秒纯等待）。
 */
function queueRetryStepMs() {
  const v = Number(runtime.pick('queue.stepMs', QUEUE_RETRY_STEP_MS_DEFAULT));
  return Number.isFinite(v) && v >= 200 ? v : QUEUE_RETRY_STEP_MS_DEFAULT;
}

/**
 * 主循环的尝试上限。与上面两个值匹配：6s ÷ 1.5s = 4 次。
 * 非排队类失败（换号）仍受 MAX_ATTEMPTS 约束，所以取两者较大值。
 *
 * 现读（每次 send 算一次）：面板把 patience 调大后，单次请求的轮数要跟着变，
 * 否则「设了 30 秒」实际仍只轮 4 次。
 */
function maxAttemptsQueue() {
  const patience = queuePatienceMs();
  const step = queueRetryStepMs();
  return Math.max(MAX_ATTEMPTS, Math.ceil(patience / step) + 1);
}

/**
 * 发对话请求。主账号失败且错误「换号有救」时，按可用列表顺序转移。
 */
/**
 * 积分归因的记账器。
 *
 * 与千问/TRAE 的关键差别：**Qoder 上游直给本条请求的 credits**
 * （`倍率 × tokens/1000`），所以不用做「相邻两条的差值」——每条独立可归因，
 * 首条也有值、并发也不会串账。传 null 表示没测到，如实留空不补 0。
 */
/** 比对用的期望倍率：price_factor 为 0（错峰免费档）时按原价倍率比对——
 *  实测错峰窗口内上游按 original_price_factor 计费（credits ≈ 原价 × tokens/1000），
 *  只看 rate 会把整条通道的 billed_rate 都记成 null。 */
function billingExpectedRate(modelMeta) {
  if (!modelMeta) return null;
  if (Number.isFinite(modelMeta.rate) && modelMeta.rate > 0) return modelMeta.rate;
  if (Number.isFinite(modelMeta.rateOriginal) && modelMeta.rateOriginal > 0) return modelMeta.rateOriginal;
  return null;
}

function makeMeter(account, opts) {
  return {
    settle(credits, extra = {}) {
      try {
        require('./credits').capture(account, credits, {
          reqId: opts.reqId || '',
          model: opts.model || '',
          ms: opts.startedAt ? Date.now() - opts.startedAt : null,
          // 实测倍率（上游改路由的可见性，见 credits.computeBilledRate）
          billedRate: require('./credits').computeBilledRate(credits, extra.usage, extra.expectedRate),
          // 折扣前额度（usage 帧若带 original_credits，见 credits.capture）
          originalCredits: extra.usage && extra.usage.original_credits,
        });
      } catch (e) { /* 记账失败绝不影响已发出的响应 */ }
    },
  };
}

/** 按区域过滤账号（keys.region 的运行时约束）。'' = 不限 */
function accountsForRegion(usable, region) {
  if (!region) return usable;
  const want = region === 'intl' ? 'global' : 'cn';
  return usable.filter((a) => constants.normalizeRegion(a.region) === want);
}

/** 区域过滤后为空时的报错——要说出是哪个区域没号，而不是笼统的「没有账号」 */
function noRegionAccountError(region) {
  if (!region) return new Error('Qoder 没有可用账号，请先添加一个');
  const e = new Error(`Qoder 没有可用的${region === 'intl' ? '国际' : '国内'}账号（该 API Key 限定区域：${region === 'intl' ? '国际' : '国内'}）`);
  e.statusCode = 503;
  return e;
}

/**
 * 「播报即收尾」的修复参数（现读，P0-3）。
 *
 * 与 `repair.envCaps('QODER')` 的关系：后者是 env 口径的默认值来源，本函数在
 * 它之上叠加运行期配置——**面板没配就与之前逐字节一致**（runtime 的默认值本身
 * 也从同一批 env 读），配了就按面板值生效。
 */
function repairCaps() {
  const env = repair.envCaps('QODER');
  const retry = Number(runtime.pick('repair.retry', env.REPAIR_MAX));
  const hold = Number(runtime.pick('repair.holdCap', env.HOLD_CAP));
  return {
    REPAIR_MAX: Number.isFinite(retry) && retry >= 0 ? Math.floor(retry) : env.REPAIR_MAX,
    HOLD_CAP: Number.isFinite(hold) && hold > 0 ? hold : env.HOLD_CAP,
  };
}

/**
 * 遥测专用的分类调用（P1-11）。
 *
 * 与喂池的 `poolInfoOf` 分开：后者会把 105 映射成 401、把额度码映射成 429 +
 * 显式时长（那是**处置**），而遥测要的是**上游原样反应**（那是**观测**）。
 * 混用会让「排队」在遥测里显示成「429 限流」——两者对排障的含义不同。
 */
function classifyForTelemetry(e, model) {
  const ue = require('../upstream-errors');
  const cls = ue.classify({ status: Number(e.statusCode) || 0, message: String(e.message || ''), model });
  return { ...cls, throttled: ue.isThrottle(e.message), policy: e.policy === true || ue.isContentPolicy(e.message) };
}

/** 遥测作用域：区域 + 账号 id + 模型（P1-5，不记任何正文/凭证） */
function scopeOf(account, model) {
  return {
    area: account && account.region ? constants.normalizeRegion(account.region) : '',
    accountId: account ? account.id : null,
    model: model || '',
  };
}

async function send(payload, onChunk, opts = {}) {
  const tried = new Set();
  const errors = [];
  // 会话粘性 + 池选号（冷却/熔断/禁用/暂停/在途满跳过），见 channel-pool.js
  // 注意顺序：会话键在守卫**之前**取——键反映客户端原文（逐轮稳定），守卫只改
  // 出站字节，不因开关切换把粘性绑定抖到新键（升级时不会丢前缀缓存）。
  const sessionKey = channelPool.sessionKeyFor(payload, opts);
  // 出站身份句守卫（P0-1）：在 buildBody 之前中和第三方 Agent 的身份句
  // （You are Codex, 等）。默认关闭；开启时只插一个空格，不改语义。
  // 放在 provider 入口而不是 server.js：只影响 Qoder，不碰其它通道。
  try { require('./identity-guard').guardBody(payload); } catch (e) { /* 守卫失败不影响请求 */ }
  const model = payload && payload.model ? String(payload.model).replace(/^qoder\//, '') : '';
  const startedAt = Date.now();
  // 区域约束（API Key 的 region，2026-11-01）：'cn' → 只用国内账号，'intl' →
  // 只用国际（global）账号，'' = 不限。请求的模型名不编码区域，区域约束只能
  // 落在账号池选择上——不加过滤的话，intl key 的请求会被 FEFO/轮询派给国内
  // 账号，约束形同虚设。
  // 活动模型提示（issue #9）：HungerG 初版按国际区选号（官方活动页原口径仅
  // 国际版个人账户）；2026-11-29 用户真机观察到国内版应用同样提供，补充条目
  // 改双区（supplementRegionOf 返回 '' = 无提示）——这里保留接线，哪天上游
  // 某区单独开关活动，改 catalog.js 的 region 字段就生效。key 显式绑定的
  // 区域始终优先。
  const regionWant = opts.region || require('./catalog').supplementRegionOf(model);
  const usable = channelPool.filterCandidatesByKey(CHANNEL,
    accountsForRegion(authStore.findUsable(), regionWant), opts.key);
  if (!usable.length) {
    if (channelPool.hasAccountAllowlist(opts.key)) throw channelPool.accountAllowlistError(CHANNEL, opts.key);
    throw noRegionAccountError(regionWant);
  }
  // 排队等待预算 + 共享 request_set_id（官方轮询协议，2026-10-30）。
  // 预算是**整次请求**的（所有账号共享）——runOnce 内的排队等待受它约束，
  // 耗尽后 throttle 错误按旧路交回（换号/429）。request_set_id 在多次尝试间
  // 保持稳定：上游按它记排队槽位，每次换新值等于每次重新排队（2026-10-29
  // 「等多久都不保证放行」结论的疑似真因）。
  const queueDeadline = queuePollDeadline();
  const requestSetId = queueDeadline > 0 ? crypto.randomUUID() : '';
  const runOpts = queueDeadline > 0 ? { ...opts, queueDeadline, requestSetId } : opts;
  // FEFO 候选集只算一次（账本是静态的，轮询内不会变）
  const expiring = fefoUidSet(usable);
  // 排队参数在**进入循环前取一次**：一次请求内部必须自洽（同一请求的轮数
  // 上限、间隔、预算不能因为面板中途保存而改变语义）。下一次 send 会读到新值。
  const patienceMs = queuePatienceMs();
  const retryStepMs = queueRetryStepMs();
  const maxAttempts = maxAttemptsQueue();
  let sel = channelPool.pickCandidate(CHANNEL, usable, { exclude: tried, sessionKey, model, expiring, key: opts.key });
  if (!sel) {
    // 入口被**排队软冷却**挡住时，等掉它再试——**不能秒失败**。
    //
    // 实测（2026-10-29，端到端经 9082——旧开发端口，现统一 9080）打了一遍：
    // 客户端每 3 秒发一次，
    // 每次都落在上一条留下的 5 秒模型冷却里，于是连续 4 次都在 **1~3ms**
    // 返回 429。用户看到的是「点了立刻失败」，比等 5 秒糟得多——连一次
    // 真实的上游尝试都没有。
    //
    // 排队是**请求级随机**的，冷却只有 5 秒（QUEUE_THROTTLE_COOLDOWN_MS），
    // 等掉它再发一次很可能就过了。所以这里等（封顶到重试预算），而不是
    // 直接拒。只有「禁用/熔断/在途满」这类要人介入的才立刻报 503。
    const av = channelPool.availability(CHANNEL, usable, { model, key: opts.key });
    if (av.softOnly && av.nextInMs > 0 && av.nextInMs <= patienceMs) {
      await sleep(av.nextInMs);
      sel = channelPool.pickCandidate(CHANNEL, usable, { exclude: tried, sessionKey, model, expiring, key: opts.key });
    }
    if (!sel) throw noAccountError(usable, model, opts);
  }

  for (let i = 0; i < maxAttempts; i++) {
    const account = sel.account;
    const uid = sel.uid; // 本次尝试占用的池记录；catch 里换号后 finally 只放它
    tried.add(account.id);
    if (opts.onAccount) {
      const name = account.nickname || account.uid || `账号 ${account.id}`;
      // 第二个参数是账号 id（2026-11-03）：请求日志按它回查区域，国内/国际
      // 拆分才有数据源。既有调用方只取第一个参数，不受影响。
      try { opts.onAccount(name, account.id); } catch (e) { /* 上报失败不影响请求 */ }
    }
    // 每个账号一份：换号重试时归因要记到**实际成功的那个**账号上
    const meter = makeMeter(account, { ...opts, model, startedAt });
    try {
      const result = await runOnce(account, payload, onChunk, runOpts, meter);
      // 成功喂池：清熔断/软退避/防误杀计数
      channelPool.noteSuccess(CHANNEL, account.id);
      // 风控遥测（P1-11）：只记计数，不参与任何判定。探针模式也记——
      // 探针读的是上游真实反应，正是最干净的风控样本。
      try { telemetry.note('ok', scopeOf(account, model)); } catch (e2) { /* 埋点失败不影响请求 */ }
      // 成功即清除上次的失败标记（与千问同一约定：一次瞬时失败不该永远挂着）
      if (account.lastError) {
        try { authStore.patch(account.id, { lastError: '' }); }
        catch (e) { /* 忽略 */ }
      }
      return result;
    } catch (e) {
      const code = Number(e.statusCode) || 0;
      const throttled = isThrottle(e.message);
      // 风控遥测（P1-11）：把这次失败归到 queued / throttled / rejected 三类之一，
      // 供 /health 回答「通道坏了还是上游让我们等」。**判据复用
      // upstream-errors 的分类**（不另写一套正则，两套必然漂移）。
      try {
        const cls = classifyForTelemetry(e, model);
        telemetry.note(telemetry.kindOf(cls), { ...scopeOf(account, model), queueType: queueTypeOf(e.message) });
      } catch (e2) { /* 埋点失败绝不影响响应 */ }
      // 失败喂池：105（Login expired）按 401 进防误杀计数；额度类业务码
      // （112/110/114/430）按 poolInfoOf 的专门处置（固定冷却/不惩罚），
      // 其余按 classify。
      //
      // **探针模式（opts.probe，hub v1.7.20 #134 的教训）**：billing-check 是
      // 「读健康状态」的观测动作，撞 10605/112/110 时把账号写进冷却，等于
      // 健康检查把健康账号打成病人——下一个真实请求在毫秒级被本地拒绝。
      // probe 只跳过写型惩罚（冷却/熔断/lastError），错误照常上抛如实展示。
      if (!opts.probe) {
        channelPool.noteError(CHANNEL, account.id, poolInfoOf(e, model));
        // 401/105 的偏差标注（hub issue #64）：时钟漂移的 401 与凭证失效形态
        // 一致。有新鲜缓存且超阈值才加话（测不出就不加），并顺手刷新一次测量。
        const isAuthErr = code === 401 || code === 105 || /login expired/i.test(String(e.message || ''));
        const clockHint = isAuthErr ? clock.annotate401(account.region) : '';
        if (isAuthErr) clock.measureSkew(account.region).catch(() => { /* 排障信息，失败不管 */ });
        markFailure(account, `${e.message}${clockHint}`);
      }
      // P1-3：诊断字段进尝试链，不进 message（也不记正文/凭证）。
      // upstreamRequestId 取不到留空，不拿本地 requestSetId 冒充——它不是上游回的。
      const diagName = account.nickname || account.uid || `账号 ${account.id}`;
      // 失败阶段（P1-3）：**我们**判定的「错在哪一步」，与上游给的码分开。
      //   auth     401/403/105（凭证或权限）
      //   throttle 429 或限流文案（上游让我们等）
      //   quota    额度类业务码（quotaKind 有值）
      //   network  statusCode 0（连接层失败/计时器掐断）
      //   model    模型级拒绝（404 Model not found / 403 + 模型文案）
      //   http     其它上游 HTTP 错误
      // 模型级拒绝的判据复用 classify（不另写正则）——它已经把 1005 /
      // 「订阅专享」/ Model not found 归成 kind:'model'。
      let clsKind = '';
      try { clsKind = classifyForTelemetry(e, model).kind || ''; } catch (e2) { clsKind = ''; }
      const stage = code === 401 || code === 403 ? 'auth'
        : throttled ? 'throttle'
          : e.quotaKind ? 'quota'
            : !code ? 'network'
              : clsKind === 'model' ? 'model'
                : 'http';
      const diag = {
        accountId: account.id, account: diagName, outcome: 'error', stage,
        reason: `upstream:${e.upstreamCode || code || 'network'}\n${String(e.message || '').slice(0, 60)}`.trim(),
      };
      if (e.upstreamCode) diag.upstreamCode = e.upstreamCode;
      if (e.upstreamRequestId) diag.upstreamRequestId = e.upstreamRequestId;
      const reqAttemptLog = opts.attempts || null;
      if (reqAttemptLog) reqAttemptLog.add(diag);
      errors.push({ account: account.nickname || account.uid || account.id, status: code || '网络错误', error: e.message, throttled, quotaKind: e.quotaKind || '', upstreamCode: e.upstreamCode || '', upstreamRequestId: e.upstreamRequestId || '' });
      if (e.sent) throw e; // 流式已吐帧，不能再换号
      if (!retryable(code, e.message, e.quotaKind)) throw e;
      sel = channelPool.pickCandidate(CHANNEL, usable, { exclude: tried, sessionKey, model, expiring, key: opts.key });
      if (!sel) {
        // 账号都轮过一遍了。
        //
        // **不再在网关里「耐心等窗口」**（2026-10-29 实测推翻了旧结论）：
        // 排队是请求级随机，照上游给的 retryAfterSeconds 等 30 秒**并不保证
        // 放行**——连测等 10s / 30s 仍全部 stillThrottled，而间隔 20 秒的
        // 单发请求 925ms 就成功。等待全部累加到用户感知上（实测首条请求因此
        // 耗到 27~35 秒），用户看到的就是「点了半天没反应」。
        //
        // 正确做法：**快速轮询几轮，仍不行就如实回 429 交还客户端**。
        // 拿到限流信封本身只要 150~1000ms，所以多试几次成本很低；而
        // Codex / Claude Code 对 429 会自动退避重试，用户还能看到明确提示，
        // 比网关静默空转透明得多。
        const transientOnly = errors.every((x) => x.throttled || x.status === '网络错误');
        if (transientOnly && i < maxAttempts - 1 && Date.now() - startedAt < patienceMs) {
          // 还有预算：等一个短间隔让上游侧翻页，再按可用列表轮转。
          // **绕过 pickCandidate 的冷却过滤**——冷却只是防打爆的观测，
          // 不是上游的判决，排队期间它会挡住本该发出去的尝试。
          await sleep(retryStepMs);
          tried.clear();
          // P8-E：重试仍经池选号（保留在途帽/选号记账/白名单），只绕过冷却过滤。
          // 旧实现手工构造 sel 不 acquire，finally 的 release 会误减并发名额。
          sel = channelPool.pickRetryCandidate(CHANNEL, usable, {
            startIndex: i % usable.length, sessionKey, key: opts.key,
          });
        }
        if (!sel) {
          const av2 = channelPool.availability(CHANNEL, usable, { model, key: opts.key });
          if (av2.softOnly && av2.nextInMs > 0 && errors.every((x) => x.throttled)) {
            // 所有账号都吃了上游限流（本次出了网）→ 'upstream'。
            throw throttleError(av2.nextInMs, 'upstream');
          }
          break;
        }
      }
    } finally {
      channelPool.release(uid);
    }
  }

  // 带上每个账号的失败原因：只给状态码时，`(500)` / `(网络错误)` 无法区分
  // 「上游限流」「provider 挂了」「凭证失效」——排障只能去翻日志。
  const brief = (x) => {
    const m = String(x.error || '').replace(/\s+/g, ' ').trim();
    return `${x.account}(${x.status}${m ? ': ' + m.slice(0, 120) : ''})`;
  };
  const err = new Error(`Qoder 所有账号均失败：${errors.map(brief).join('；')}`);
  // 额度类业务码的类别透传到聚合错误：换号全试过之后，「额度耗尽 / 每日次数 /
  // 试用受限」之间的区别对上层（埋点、客户端提示）仍然有意义，而在
  // `errors` 里被压成一段文案就再也取不回来了。
  const lastQuotaKind = errors.length ? errors[errors.length - 1].quotaKind : '';
  if (lastQuotaKind) err.quotaKind = lastQuotaKind;
  // 全部失败都是**瞬时类**（限流或网络错误）时回 429：客户端（Codex /
  // Claude Code）对 429 会自动退避重试，对 502 只当硬失败。判据与上面
  // transientOnly 同口径——实测 2026-10-28：5 次 403 排队后夹进 1 次 DNS
  // 解析失败，只认限流的旧判据把本该 429 的响应降级成 502，客户端不再重试；
  // 而网络抖动与排队同为「换一次也许就好」的瞬时类。
  if (errors.length && errors.every((x) => x.throttled || x.status === '网络错误')) {
    err.statusCode = 429;
    err.throttled = true;
  } else {
    // 状态码 0 = 网络层失败（连接被拒/中断/首字节超时）。映射成 502 让客户端
    // 知道是上游不可用，而不是把 0 原样回出去（0 会被某些客户端当成「无错误」）。
    err.statusCode = Number(errors[errors.length - 1].status) || 502;
  }
  throw err;
}

/**
 * 选不到账号时的错误。**限流软冷却要与「禁用/熔断/在途满」区分**：
 * 前者是上游让我们等几十秒（429 + 可重试），后者要人介入（503）。
 * 混成一句话时用户只看到「Qoder 没有可用账号」，而账号本身完全健康。
 */
function noAccountError(usable, model, opts = {}) {
  const av = channelPool.availability(CHANNEL, usable, { model, key: opts.key });
  if (!av.usable && av.softOnly && av.nextInMs > 0) {
    // 入口被冷却挡住时**直接报 429，不在入口 sleep**。
    //
    // 早先这里是「等掉 nextInMs 再送进主循环」，前提是「上游按时间窗口放行，
    // 等一等就能过」。实测 2026-10-29 推翻了它：排队是请求级随机，等 30 秒
    // 也不保证放行，而**在入口干等只是把这段时间加进用户等待**——实测首条
    // 请求因此耗到 27 秒。冷却本身已经降到 5 秒（QUEUE_THROTTLE_COOLDOWN_MS），
    // 客户端拿到 429 后自己的退避往往就跨过了它；真要等，交还客户端更透明。
    // 池选号失败，本次请求没出网、网关挡的 → 'gateway'（与上游限流区分）。
    return throttleError(av.nextInMs, 'gateway');
  }
  const err = new Error('Qoder 没有可用账号（全部处于冷却/禁用/在途满，可到管理端账号池复活）');
  err.statusCode = 503;
  return err;
}

/**
 * 429：上游在排队/限流，让客户端等一会儿重试。
 * Codex 与 Claude Code 对 429 会自动退避重试，对 403/502 只当硬失败，
 * 所以这个状态码本身就是「还可救」的信号。
 *
 * @param {number} nextInMs 冷却剩余毫秒
 * @param {'upstream'|'gateway'} [source] 429 的来源（issue #35）：
 *   'upstream' = 所有账号都吃了上游限流（本次出了网）；
 *   'gateway'  = 池选号失败，本次没出网、网关挡的。不标则与上游 429 无法区分。
 */
function throttleError(nextInMs, source = 'upstream') {
  const err = new Error(`Qoder 上游限流，全部账号排队中（${Math.ceil(nextInMs / 1000)} 秒后可重试）`);
  err.statusCode = 429;
  err.throttled = true;
  err.retryAfterMs = nextInMs;
  if (source === 'upstream' || source === 'gateway') err.rateLimitSource = source;
  return err;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

/**
 * 模型列表：问服务端，失败回落静态表。
 *
 * 复用 session.fetchModels（带 5 分钟缓存）——**不要在这里重写一遍拉取逻辑**，
 * 否则 model-info 与管理端会各拿一份形状不同的表。
 */
async function listModels() {
  const entries = await listModelEntries();
  return entries.map((e) => e.id.slice('qoder/'.length));
}

/**
 * `/v1/models` 的能力元数据：只给**所有声明过的账号都明确且一致**的值。
 *
 * 数据源是 session.fetchModels 的归一化字段：isReasoning / reasoningEfforts /
 * reasoningDefault / multimodal。maxOutputTokens 两个来源：上游模型表声称值
 * （m.maxOutputTokens / m.max_tokens，当前上游通常不给），以及撞过 400 后
 * max-output.js 的自学习值（按区域 + 模型 key）。
 *
 * **为什么按 key 聚合而不是按展示名**：同一展示名在不同账号/区域可能映射不同
 * key；把「同名不同能力」合并成一个条目等于编造。所以外层按 key 建组，
 * 任一键在某账号缺失或声明不同，就把该字段整项省略（不填 false/null）。
 * 这与 AI-Toolkit credits-proxy 的口径一致——「不知道」不能写成「没有」。
 *
 * `accountCount` 是声明过该模型的账号数（不含没有该模型的账号）。
 * 只有显式声明的数量与它相等，且所有声明一致，才输出字段。
 */
function buildModelCapability(modelsByAccount, { region, key, accountCount = 1 } = {}) {
  const cap = { present: 0 };
  const put = (field, value, equal) => {
    if (value === undefined || value === null) return;
    cap.present++;
    if (cap[field] === undefined) { cap[field] = { value, equal: true }; return; }
    cap[field].equal = cap[field].equal && equal(value, cap[field].value);
  };
  const samePrimitive = (a, b) => a === b;
  const sameArray = (a, b) => Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((x, i) => x === b[i]);

  for (const models of modelsByAccount || []) {
    const m = (models || []).find((x) => x && String(x.key || x.name || '') === String(key || ''));
    if (!m) continue; // 这个账号没该模型：不参与一致性判定
    cap.present++;
    put('supportsReasoning', m.isReasoning === true ? true : (m.isReasoning === false ? false : undefined), samePrimitive);
    put('multimodal', m.multimodal === true ? true : (m.multimodal === false ? false : undefined), samePrimitive);
    put('reasoningEfforts', Array.isArray(m.reasoningEfforts) ? [...m.reasoningEfforts] : undefined, sameArray);
    put('reasoningDefault', typeof m.reasoningDefault === 'string' && m.reasoningDefault ? m.reasoningDefault : undefined, samePrimitive);
    const claimed = Number(m.maxOutputTokens || m.max_tokens);
    put('maxOutputTokens', Number.isFinite(claimed) && claimed > 0 ? claimed : undefined, samePrimitive);
  }
  const learned = Number(maxOutput.get(region, key));
  if (Number.isFinite(learned) && learned > 0) {
    cap.present++;
    put('maxOutputTokens', learned, samePrimitive);
  }
  const out = {};
  const take = (field, target) => {
    if (cap[field] && cap[field].equal && cap.present >= accountCount) out[target] = cap[field].value;
  };
  take('supportsReasoning', 'supports_reasoning');
  take('reasoningEfforts', 'reasoning_effort_options');
  take('reasoningDefault', 'default_reasoning_effort');
  take('multimodal', 'multimodal');
  take('maxOutputTokens', 'maxOutputTokens');
  return out;
}

/**
 * 模型条目：**带真实显示名与上下文**。
 *
 * 为什么单独一个方法：`/v1/models` 要的不只是 id 列表——cc-switch 解析模型
 * 列表时读的是 `name` 字段（实测其二进制里与 `owned_by` 相邻的字段是
 * id / name / cost / contextWindow / maxContextWindow）。只给 `{id, owned_by}`
 * 的话客户端只能显示内部 key（`qoder/qfmodel`），看不出是哪个模型。
 *
 * 上下文也带上：cc-switch 会读它；声明虚高会让客户端到接近上限才压缩历史，
 * 而 Qoder 多数模型只有 180K。
 */
async function listModelEntries({ includeRetired = false } = {}) {
  try {
    const accounts = authStore.findUsable();
    const pref = authStore.preferred();
    if (pref) {
      const primary = await session.fetchModels(pref);
      if (primary.ok && primary.models.length) {
        // 顺手告诉 model-info 上游下发的完整表（带倍率），界面据此标「上游下发」
        try { require('../model-info').setQoderModels(primary.models); } catch (e) { /* 不影响返回 */ }
        // P0-3：能力字段跨账号「一致才返回」。只有主账号拉成功不够——第二个账号
        // 声明不同时，出口必须省略该字段而不是替它猜。没有该模型的账号不参与判定。
        // 逐账号读 5 分钟缓存（warmupModels 已预热），不是每请求打上游。
        // 两个账号列表形状不同：缓存命中对象有 data.models，fetch 结果是裸 models。
        const byAccount = [primary.models];
        const declaring = new Set();
        const markDeclaring = (models) => {
          for (const m of models || []) if (m && String(m.key || m.name || '') !== '') declaring.add(String(m.key || m.name));
        };
        markDeclaring(primary.models);
        for (const a of accounts) {
          if (a === pref || a.id === pref.id || a.uid === pref.uid) continue;
          const cached = session.cachedModels(a);
          const models = cached && cached.length ? cached : (cached && Array.isArray(cached.models) ? cached.models : null);
          if (models && models.length) { byAccount.push(models); markDeclaring(models); }
        }
        const region = constants.normalizeRegion(pref.region);
        // 活动模型补充（issue #9）：动态表不含官方限时活动模型（HungerG），
        // 追加以 key 去重——官方哪天把它放进动态表，动态条目优先。
        return require('./catalog').mergeSupplementEntries(primary.models
          // P0-2：上游 enable=false 的模型**不列进 /v1/models**（官方已禁用），
          // 但管理端仍可见（admin /qoder/models 与 model-info.qoderRows）。
          // 候选下线（retiredCandidate）是快照条目，不在这个分支（动态表里没有它们）。
          .filter((m) => m.enabled !== false)
          .map((m) => {
            const key = m.key || m.name;
            return {
              // **id 用真实模型名**（GLM-5.3-Flash），不用内部代号（gfmodel）：
              // cc-switch 里填的是这个字段，代号根本分不清是哪个模型。
              // 两种写法都能被 resolveModelKey 解析，旧配置不受影响。
              id: `qoder/${m.name || m.key}`,
              name: m.name || m.key,
              // cc-switch 用这个值决定何时压缩历史。给**最大档**而不是默认档：
              // 上游多数模型挂着 1M 档，声明 180K 会让长会话提前压缩。
              contextWindow: m.maxInputTokens || m.contextWindow || null,
              maxContextWindow: m.maxInputTokens || m.contextWindow || null,
              status: 'active',
              catalogSource: 'upstream',
              ...buildModelCapability(byAccount, { region, key, accountCount: declaring.size }),
            };
          }));
      }
    }
  } catch (e) { /* 拿不到就用兜底 */ }
  // P0-2：兜底走四级降级（磁盘缓存 → 客户端缓存 → 仓库快照）。
  // `includeRetired=false`（/v1/models 默认）不列疑似下线条目；
  // 管理端走 admin /qoder/models 或 model-info.qoderRows 拿全量 + 状态 + 原因。
  try {
    const cat = require('./catalog');
    const r = await cat.resolveCatalog({
      fetchUpstream: () => session.fetchModels(authStore.preferred() || { region: 'cn' }),
      allowSnapshot: true,
    });
    if (r.ok && r.models.length) {
      return cat.mergeSupplementEntries(r.models
        .filter((m) => includeRetired || !m.retiredCandidate)
        .map((m) => ({
          id: `qoder/${m.name || m.key}`,
          name: m.name || m.key,
          contextWindow: m.maxInputTokens || m.contextWindow || null,
          maxContextWindow: m.maxInputTokens || m.contextWindow || null,
          status: m.status || 'active',
          disabledReason: m.disabledReason || '',
          retiredCandidate: !!m.retiredCandidate,
          catalogSource: r.catalogSource,
        })));
    }
  } catch (e) { /* 继续用 constants 兜底 */ }
  return require('./catalog').mergeSupplementEntries(constants.FALLBACK_MODELS.map((k) => {
    const st = require('./catalog').statusOf(k);
    return {
      id: `qoder/${k}`, name: k, contextWindow: null, maxContextWindow: null,
      status: st.status, retiredCandidate: st.retiredCandidate, catalogSource: 'snapshot',
    };
  }));
}

/** 账号的额度与签到（管理端用） */
function checkin(account) {
  const a = account || pickAccount();
  return checkinAndSave(a);
}

/**
 * 签到并把结果落盘到账号（`lastCheckin`）。
 *
 * 为什么要这层包装：session.checkin 是纯网络动作，不认识本地存储。而界面
 * 要回答「上次什么时候签的」——这个上游不提供（campaigns 只给当前活动的
 * claimStatus，不给领取时刻），只能本地记。与 TRAE 的 checkinAndSave 同一定位。
 *
 * 失败不打 lastError：签到失败是**瞬时**结果，写进去会让账号永久带着一个
 * 已经自愈的错误（千问/搭子的 lastError 就是这个坑）。只有确实领到了才记时间。
 */
async function checkinAndSave(account) {
  let a = account || pickAccount();
  if (!a) return { ok: false, error: '没有可用账号', claimed: [] };
  // 签到要**新鲜** access token：管理端与 keepalive 拿的是落盘对象，
  // token 过期后签到必然 401，界面表现为「点了没反应、状态仍未查询」。
  // 聊天链路的 send() 会自己刷新，签到链路必须同样刷新——刷新是主流程，
  // 不能靠调用方各自记得。换票失败的原因（如 refresh token 失效）如实带回。
  try {
    a = await session.ensureAccount(authStore, a);
  } catch (e) {
    return { ok: false, error: e.message, claimed: [] };
  }
  let r;
  try {
    // 把账号传下去：签到成功时顺手写本地批次账本（过期提醒的数据源）
    r = await session.checkin(a.accessToken, a.region, { account: a });
  } catch (e) {
    return { ok: false, error: e.message, claimed: [] };
  }
  // P0-5：判定要「领取响应成功 + 实际到账 > 0」双证据。gained<=0 不写
  // lastCheckin，也不写 claim 行；已领过只写 already（不代表这次发放了积分）。
  const outcome = session.checkinOutcome(r);
  const got = outcome === 'claimed';
  try {
    const auth = require('./auth');
    if (got) auth.patch(a.id, { lastCheckin: Date.now() });
  } catch (e) { /* 落盘失败不影响本次签到结果 */ }
  // 签到账本：某天某账号签到了（按月/按年的签到详情用它）。
  // 今天已领过（一个活动都不可领）也算「这天签过」，如实记 already。
  if (got || outcome === 'already') {
    ledger.append({
      channel: 'qoder', account_id: a.id, account: a.nickname || a.uid || '',
      at: Date.now(), credits: got ? r.gained : null, source: got ? 'claim' : 'already',
    });
  }
  return { ...r, outcome, gained: got ? r.gained : null, measuredGained: r.gained == null ? null : r.gained };
}

function quota(account) {
  const a = account || pickAccount();
  let agent;
  try { agent = proxyAgent.getAgentFor(a); } catch (e) {
    return Promise.resolve({ ok: false, error: e.message });
  }
  return session.fetchQuota(a.accessToken, a.region, { agent });
}

module.exports = {
  warmupModels, status, send, listModels, listModelEntries, pickAccount, checkin, quota,
  chatCompletion: (p, opts) => send(p, undefined, opts),
  chatCompletionStream: (p, cb, opts) => send(p, cb, opts),
  // 额度类业务码的识别与处置（离线验证用：test/verify-qoder-throttle.js）
  quotaKindOfText, quotaFrameError, quotaFromBody, retryable, poolInfoOf,
  // FEFO 候选集推导（离线验证用：账本字段 accountId 的端到端回归）
  fefoUidSet,
  // 客户端渲染错误码（2026-11-01）：鉴权映射 / 无语义码 / statusCode 钳制
  httpStatusOf, frameThrown, thrownFrameErr, bizFrameError, bizFromBody, accountsForRegion,
  // /v1/models 能力元数据（P0-3）：单测直接打纯函数，不发网络
  internals: { buildModelCapability },
};
