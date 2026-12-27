// src/web-pool.js - 网页凭证账号池（token 管理 + 轮询 + 故障转移）
//
// 与本地后端链路的区别：那条路依赖 dumate-main-server.exe 且它同一时刻只有
// 一份登录态；这条路用网页 cookie 直接换 token 调云端网关，可以多账号并存。
//
// 实测（2026-09-22）：
//   GET  https://www.dumate.cn/api/dumate/app/token/get   → { token, expired_at }
//   POST https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions
//        Authorization: Bearer <token>
//   流式与非流式都可用，token 有效期约 1 小时，服务端会缓存（同一 token 同一过期时间）。
//
// 调度策略选「轮询 + 故障转移」而不是参考项目那套三因子加权随机：那套是为
// 几十上百个账号打散热点设计的，这里账号数是个位数，可预测性比打散更重要。
//
// 惩罚-恢复状态机（GAP F1,施工包 A）：冷却/熔断/防误杀/保底/在途帽全部收口到
// src/pool.js（落盘 data/pool-state.json,重启恢复）。本模块只保留 token 缓存
// 这个纯网关运行态,每次调用结果按 upstream-errors.classify 的类别喂给池：
//   成功      → pool.noteSuccess（清熔断/软退避/防误杀计数）
//   429       → 软冷却（P34 容忍口径：首次不冷却，之后 30s 起指数退避、封顶
//               5min、0~10% 抖动；冷却中不叠加。策略在 src/soft-429.js）
//   401       → session_dead 连续计数,达阈才禁用（防误杀）
//   402/余额  → 硬冷却到下一次签到窗口（B 包签到→解冻闭环可自动恢复）
//   403+模型  → (账号,模型) 级负缓存
//   5xx/网络  → 熔断计数（连续失败指数退避）
//   其余 4xx  → 不惩罚（请求本身的问题,故障转移直接终止）
// 在途帽在 callModel/callModelStream 内 acquire/release；超限返回 busy 标记,
// 故障转移据此换号而不惩罚该账号。帽值可按 knob 覆盖（P1-1：面板/env 的
// dumate.inflightMax），未设时用池默认 4 —— 与加这个闸门之前逐字节等价。
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { parseRetryAfterMs } = require('./retry-after');
const { createSseActivityTracker } = require('./sse-activity');
const { mergeSetCookies } = require('./cookie');
const { dumateChatHeaders } = require('./client-shape');
const accounts = require('./accounts');
// 节奏旋钮的唯一解析点（面板 > env > 默认）。依赖方向 web-pool → throttle → livecfg，
// 与直连通道那侧（channel-pool → throttle）同一条，无环。
const throttle = require('./throttle');
const { classify } = require('./upstream-errors');
const pool = require('./pool').pool;
// FEFO 数据源（写方是管理端 /web-accounts 的临期快照）
const expiringSnap = require('./expiring');
// per-account 出站代理（施工包 E 接线）：getAgentFor 按账号 proxy 字段 > 全局
// DUMATE_PROXY 解析，无代理返回 null（直连）。账号配了代理就绝不回退直连——
// 解析失败抛错走请求失败路径进冷却，静默回退等于把真实出口 IP 裸奔出去。
const proxyAgent = require('./proxy-agent');

const WEB_BASE = process.env.DUMATE_WEB_BASE || 'https://www.dumate.cn';

/**
 * 把 base URL 拆成 token 请求需要的主机信息。**不能只留 hostname**：
 * DUMATE_WEB_BASE 指向自建/反代环境时（实例 https://staging:8443/console），
 * 丢掉端口会 ENOTFOUND、丢掉路径前缀会把请求打到站点根拿回登录页 HTML。
 */
function hostOf(raw) {
  const s = String(raw || '').trim();
  const withScheme = /^[a-z]+:\/\//i.test(s) ? s : `https://${s}`;
  try {
    const u = new URL(withScheme);
    const basePath = u.pathname.replace(/\/+$/, '');
    return {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || '',
      basePath,
      label: u.host + basePath,
    };
  } catch (e) {
    return null;
  }
}

// 签 token 的候选域。2026-11-15 真机实测（账号 1 / 我谁敌，同一份 cookie）：
//   www.dumate.cn/api/dumate/app/token/get        → 200，token 长度 36，expired_at 19:38:34Z
//   console.bce.baidu.com/api/dumate/app/token/get → 200，**同一个 token、同一个 expired_at**
//   用 console 域签的 token 打 /gateway/apis/v1/chat/completions → 200
// 结论：两个域是同一签发服务的两条入口，token 与域无关。所以多域只是**容灾**
// ——某域挂掉/被墙/换域名时切另一条，不改变凭证语义。
//
// **生产域候选只在 base 也属于生产域时才追加**：用户把 DUMATE_WEB_BASE 指到
// 自建/测试环境后，容灾回落到 console.bce.baidu.com 等于把测试环境的 Cookie
// 发给生产租户。凭证不能跨环境重放，所以自建 base 只有它自己一个候选。
// dumate.baidu.com 是同一套网页接口的另一条生产入口（2026-12-03 issue #19：
// growth-plan 端点只在该域可用）。用户把 BASE 指到它时也要能用 console 容灾。
const PROD_WEB_HOSTS = new Set(['www.dumate.cn', 'dumate.cn', 'dumate.baidu.com']);
const WEB_ORIGIN = hostOf(WEB_BASE) || hostOf('https://www.dumate.cn');
const TOKEN_HOSTS = [
  WEB_ORIGIN,
  ...(PROD_WEB_HOSTS.has(WEB_ORIGIN.hostname) ? [hostOf('https://console.bce.baidu.com')] : []),
].filter((v, i, a) => v && a.findIndex(
  (x) => x.hostname === v.hostname && x.port === v.port && x.basePath === v.basePath,
) === i);
const GATEWAY_HOST = process.env.DUMATE_GATEWAY_HOST || 'dumate-svc.baidu.com';
const GATEWAY_PREFIX = '/gateway/apis/v1';
const TOKEN_TIMEOUT = 15000;

// token 提前刷新的余量：留 5 分钟，避免请求刚好压在过期点上
const REFRESH_SKEW_MS = 5 * 60 * 1000;

// 每个账号的 token 缓存（纯网关运行态,不落盘）。惩罚态/计数在 src/pool.js。
const runtime = new Map();

function stateOf(id) {
  const key = String(id);
  if (!runtime.has(key)) {
    runtime.set(key, {
      token: null,
      token_expire_at: 0,
      last_error: '',
      refreshing: null,
    });
  }
  return runtime.get(key);
}

// 上游 JSON 响应的累积上限（审计 P1-1b）：token / JSON 接口的响应都很小，
// 不设限等于把上游（或中间人）的输出全部吃进内存。超限按连接失败处理。
const MAX_JSON_RESP_BYTES = 8 * 1024 * 1024;

/**
 * 这一域是不是「本身不通」（值得换下一个候选）。
 * 判据刻意窄：网络错误 / 5xx / 2xx 非 JSON。其余（含 401、404、429、3xx）
 * 都不是域健康问题——换域不解决问题，只有副作用。
 */
function isDomainDown(r) {
  if (!r) return false;
  if (r.status === 0) return true;                       // 网络错误 / 超时
  if (r.status >= 500 && r.status < 600) return true;    // 服务端故障
  if (r.status >= 200 && r.status < 300 && !r.json) return true; // 被墙/登录页 HTML
  return false;
}

// agent 参数：出站代理接线（proxy-agent.getAgentFor 的产物）。null/undefined
// = 直连（Node 用默认全局 agent），传了就走 CONNECT 隧道。
//
// host 可以是字符串（只有 hostname）或 hostOf() 的产物（带 protocol/port）。
// 端口必须原样带上——自建 base 常在 8443 这类非默认端口上，丢掉就 ENOTFOUND。
function httpsJSON(host, path, method, headers, body, timeout = 30000, agent = null) {
  const info = typeof host === 'object' && host !== null
    ? host : { protocol: 'https:', hostname: String(host || ''), port: '' };
  const lib = info.protocol === 'http:' ? http : https;
  return new Promise((resolve) => {
    const payload = body === undefined || body === null ? null : JSON.stringify(body);
    const req = lib.request(
      {
        hostname: info.hostname,
        ...(info.port ? { port: Number(info.port) } : {}),
        path,
        method,
        timeout,
        ...(agent ? { agent } : {}),
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          data += c;
          if (data.length > MAX_JSON_RESP_BYTES) {
            data = '';
            req.destroy();
            resolve({ status: 0, headers: null, json: null, raw: 'upstream response too large' });
          }
        });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch (e) { json = null; }
          resolve({ status: res.statusCode, headers: res.headers, json, raw: json ? null : data.slice(0, 300) });
        });
      }
    );
    req.on('error', (e) => resolve({ status: 0, headers: null, json: null, raw: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, headers: null, json: null, raw: 'timeout' }); });
    if (payload) req.write(payload);
    req.end();
  });
}

// 账号生效的出站 agent（null = 直连）。代理配置非法时抛错，调用方各自转成
// status 0 的请求失败——走既有失败路径进熔断，绝不静默回退直连（E 包契约）。
// 注意入参必须是**原始记录**（getRaw），toPublic 的 proxy 已脱敏连不了。
function agentFor(account) {
  return proxyAgent.getAgentFor(account);
}

// 取（或复用）某账号的 token。并发调用共享同一次刷新，避免同时打多个
// token 请求——服务端虽然会缓存，但并发刷新没有意义。
async function getToken(account, force = false, agent = null) {
  const st = stateOf(account.id);
  const now = Date.now();

  if (!force && st.token && st.token_expire_at - REFRESH_SKEW_MS > now) {
    return { ok: true, token: st.token, cached: true };
  }

  if (st.refreshing) return st.refreshing;

  st.refreshing = (async () => {
    let ag = agent;
    if (ag === null) {
      try { ag = agentFor(account); } catch (e) {
        return { ok: false, error: `出站代理配置错误: ${e.message}`, expired: false };
      }
    }
    // 按候选域依次尝试；只有「这一域明显不通」才换下一个（见 TOKEN_HOSTS 注释）
    let r = null;
    const tried = [];
    for (const host of TOKEN_HOSTS) {
      r = await httpsJSON(host, host.basePath + '/api/dumate/app/token/get',
        'GET', { Cookie: account.cookie }, null, TOKEN_TIMEOUT, ag);
      // 302 + Set-Cookie 轮换（2026-12-17 P1-2）：token/get 是只读 GET，合并
      // 新 cookie 后同域重试一次（不换域：302 不是「域挂了」），并把新 cookie
      // 写回账号记录。
      const sc = r && r.headers && r.headers['set-cookie'];
      if (r && r.status >= 300 && r.status < 400 && sc) {
        const merged = mergeSetCookies(account.cookie, sc);
        if (merged && merged !== account.cookie) {
          account.cookie = merged;
          try { accounts.patchInternal(account.id, { cookie: merged }); } catch (e) { /* 写回失败仍用内存新 cookie */ }
          r = await httpsJSON(host, host.basePath + '/api/dumate/app/token/get',
            'GET', { Cookie: account.cookie }, null, TOKEN_TIMEOUT, ag);
        }
      }
      tried.push(`${host.label}=${r.status || 'net-err'}`);
      const okNow = r.status === 200 && r.json && r.json.result && r.json.result.token;
      if (okNow) break;
      // **只有「这一域本身不通」才换域**：网络错误（status 0）、5xx、
      // 以及 2xx 却不是 JSON（被墙/被跳登录页）。其余状态一律不换——
      // 401/403 是凭证问题，400/404 是请求/配置问题，429 是限流，3xx 是
      // 重定向：换域都不会变好，只会把同一份 Cookie 多报给一个域（用户把
      // base 指到自建环境时还可能是跨环境重放），并把失败路径拉长。
      if (!isDomainDown(r)) break;
    }

    if (!r || r.status !== 200 || !r.json || !r.json.result || !r.json.result.token) {
      const msg = (r && r.json && r.json.message) ? r.json.message : ((r && r.raw) || `HTTP ${r && r.status}`);
      st.last_error = `取 token 失败：${msg}${tried.length > 1 ? `（尝试过 ${tried.join('、')}）` : ''}`;
      // token/get 回 401 = cookie 已失效，旧票随之必死——当场清缓存。不清的话
      // 后续请求会先拿僵尸票打模型网关吃 401、再触发强刷回到 token/get 再失败
      // 一次，每个请求都两连败；清了之后失败路径缩短为一次 token/get。
      if (r && r.status === 401) {
        st.token = null;
        st.token_expire_at = 0;
      }
      return { ok: false, error: st.last_error, expired: r.status === 401 };
    }

    const res = r.json.result;
    st.token = res.token;
    // expired_at 是 ISO 时间；解析失败就按 50 分钟兜底，宁可早刷不要晚刷
    const t = res.expired_at ? Date.parse(res.expired_at) : NaN;
    st.token_expire_at = Number.isFinite(t) ? t : now + 50 * 60 * 1000;
    st.last_error = '';
    return { ok: true, token: st.token, cached: false };
  })();

  try {
    return await st.refreshing;
  } finally {
    st.refreshing = null;
  }
}

/**
 * 搭子节奏旋钮（开发计划 P1-1）。
 *
 * 解析优先级（面板 > env > 默认）只在 src/throttle.js 里实现一份，本文件只消费：
 *   - inflightMax    null = 不覆盖，用池默认 4（现网行为）
 *   - minIntervalMs  null/0 = 关（现网行为）
 * **每次现读**，不缓存也不在模块加载时定值——管理端 PUT /system/config 落盘后
 * 下一次选号就该按新值走（热生效锚法照 test/verify-qoder-read-idle.js）。
 * 搭子没有 retryMax（链路里没有播报修复），throttle 对它返回 unsupported → knob()
 * 给 null，所以这里也不需要处理它。
 */
function inflightMaxOf() {
  const v = throttle.knob('dumate', 'inflightMax');
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function minIntervalMsOf() {
  const v = throttle.knob('dumate', 'minIntervalMs');
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/** acquire 的按次覆盖入参：未设 knob 时传 undefined（= 池默认，现网等价） */
function acquireOpts() {
  const n = inflightMaxOf();
  return n ? { inFlightMax: n } : undefined;
}

/** 候选里「距上次发射不足最小间隔」的 id。
 *  读池的 lastPickAt 而不是本进程另建一张 Map：判据与 pool.pick 里的 markPick
 *  **同一个写入点**（选中即记），再加一份等于两处时刻会漂移；且管理端 snapshot
 *  能看见这个字段（排查「为什么轮到这个号」用得上）。
 *  注意 last_pick_at 与 pick_seq 一样是**瞬态**（不落盘，见 serializeEntry）：
 *  重启后从 0 起算 = 第一次选号不受间隔约束，这是可接受的（间隔窗本来就短）。
 *  不要为了「持久」把它写进池状态文件——那会让每个进程的 pick 节奏互相拉扯，
 *  而真正的并发闸门是在途帽（in_flight 也是瞬态，同一口径）。 */
function withinGapIds(ids, minMs, now) {
  const out = [];
  for (const id of ids) {
    const last = pool.lastPickAt(id) || 0;
    if (now - last < minMs) out.push(id);
  }
  return out;
}

// FEFO：优先消耗临期积分的账号集合（快照由管理端 /web-accounts 顺带写，
// 读的时候陈旧/为空即返回 null——走普通轮询，行为回到加这个功能之前）。
// 快照里的账号 id 是字符串（JSON 对象键），pool.pick 的候选是数字 id，转换。
function fefoIdSet() {
  const ids = expiringSnap.accountIds('dumate');
  if (!ids) return null;
  return new Set([...ids].map(Number));
}

/**
 * 选下一个账号。exclude 用于故障转移时跳过本次已试过的；
 * model/paid 透传给池做模型级负缓存与积分保底判据。
 * 惩罚态判定（冷却/熔断/禁用/暂停/在途满/保底）全在 pool.pick,这里只提供
 * 「启用账号」这个候选集。
 *
 * 节奏闸门（P1-1）：minIntervalMs 只约束**新会话首轮**（exclude 为空）——
 * 它要摊平的是「同一时刻向同一账号猛发」的消耗，而故障转移/换号重试是在
 * **已经试过并排除了**的号之外找下一个，若也受间隔限制，两个号的场景会变成
 * 「第一个刚发过 → 间隔挡住 → 第二个也在 exclude 里」直接报「没有可用账号」，
 * 把换号路径误伤成不可用。间隔命中的号并入 exclude 交给池，因此**不产生 429、
 * 不写惩罚**（与 channel-pool 的 busy 同语义：节奏不是账号的错）。
 *
 * 与直连通道刻意不同的一点：channel-pool 全忙时返回 null，这里**放宽为不排除
 * 再试一次**。理由是搭子只有个位数账号（issue #32 的用户常只有 2 个号），硬拦
 * 会把「慢一点发」变成用户看得见的 503，而池自身的 pickGapMs 与在途帽仍在生效——
 * 放宽一次等于退化成加闸门之前的行为，不会放大消耗到危险程度。
 *
 * 发射时刻不需要本函数另记：pool.pick 命中时 markPick 已写 last_pick_at。
 */
/** Key 是否配了 account_allowlist（空数组 = 不限） */
function hasAccountAllowlist(key) {
  return !!(key && Array.isArray(key.account_allowlist)
    && key.account_allowlist.some((x) => String(x == null ? '' : x).trim()));
}

/** 该账号是否在 Key 的账号白名单里（搭子通道 id = 'dumate'） */
function keyAllowsAccount(key, account) {
  if (!hasAccountAllowlist(key)) return true;
  const keysvc = require('./keys');
  return keysvc.accountAllowed(key, 'dumate', account && account.id);
}

/** 白名单把所有启用账号挡空 → true（调用方回 403 而不是去撞上游/报没有账号） */
function keyAllowlistBlocked(key) {
  if (!hasAccountAllowlist(key)) return false;
  try {
    return !accounts.load().accounts.some((a) => a && a.enabled && keyAllowsAccount(key, a));
  } catch (e) { return false; }
}

function pick(exclude = new Set(), opts = {}) {
  const ids = accounts.load().accounts
    .filter((a) => a && a.enabled && keyAllowsAccount(opts.key, a))
    .map((a) => a.id);
  const inFlightMax = inflightMaxOf();
  const minMs = minIntervalMsOf();
  const firstRound = !exclude || exclude.size === 0;
  const gap = (firstRound && minMs) ? withinGapIds(ids, minMs, Date.now()) : [];
  const optsPick = {
    exclude, model: opts.model, paid: opts.paid,
    // 集合非空时候选被限制在临期账号内（pool.pick 的 expiring 语义）；
    // 临期号不健康时池自动退回全量候选
    expiring: fefoIdSet(),
    // 面板/env 设了才覆盖，未设时不传 → 池默认 4（与现网等价）
    ...(inFlightMax ? { inFlightMax } : {}),
  };
  let id = pool.pick(ids, gap.length
    ? { ...optsPick, exclude: new Set([...(exclude || []), ...gap]) }
    : optsPick);
  if (id == null && gap.length) {
    // 间隔把候选挡空 → 放宽闸门重试一次（取舍见上方注释），不新增 429 分支
    id = pool.pick(ids, optsPick);
  }
  if (id == null) return null;
  return { account: accounts.getRaw(id), st: stateOf(id) };
}

// 成功即最强恢复证据：清熔断、软退避计数、401 防误杀计数。
function markSuccess(id) {
  pool.noteSuccess(id);
}

// 失败入池。info 可以是字符串（网络/未知类 → 熔断计数）或
// { status, code, message, model } —— 类别判据统一在 upstream-errors.classify,
// 类别决定池动作（软冷却/硬冷却/模型负缓存/防误杀计数/熔断）。
// 返回 true 表示本次触发了禁用（session_dead 达阈）。
//
// 两条 P34 纪律（只改 429 的冷却口径，不动并发/选号）：
//   1. **网关侧 429 绝不冷却账号**：Key 每日配额、直连通道选号失败、全池软冷却
//      短路这些 429 是本地闸门造的，不是账号的事实。它们本来就不经过这里；
//      `rateLimitSource: 'gateway'` 的守卫是第二道网——未来某条路径把它们喂进来
//      时，也不会写冷却、不会把 err_total（拒绝次数）算到账号头上。
//   2. **上游 429 走容忍口径**：`softPolicy: 'tolerant'` 让 pool.js 用
//      src/soft-429.js（首次容忍、之后 30s 起指数退避、封顶 5min、0~10% 抖动）
//      取代旧的「首次就 5 分钟」。直连四通道经 channel-pool 调 pool.noteError
//      时不带这个标记，保持旧口径不变。
function markFailure(id, info) {
  if (info && typeof info === 'object' && info.rateLimitSource === 'gateway') return false;
  const cls = (typeof info === 'string' || info instanceof Error)
    ? classify({ status: 0, message: info instanceof Error ? info.message : info })
    : classify(info);
  return pool.noteError(id, cls, { softPolicy: 'tolerant' });
}

// 流式正文空闲看门狗阈值（ms）：上游可能先回 200 SSE 再只发 `: keepalive`，
// socket 不会空闲所以 req timeout 永不触发。0 = 关闭（不推荐）。
// 读环境变量每次现读，测试与运行期可调；默认 90s（nircikt 用 45s 更激进，
// 本仓思考模型可能先静默较久，取宽松值）。
const DEFAULT_STREAM_IDLE_MS = 90000;
function streamIdleMs() {
  const raw = process.env.DUMATE_DUMATE_STREAM_IDLE_MS;
  if (raw === undefined || raw === '') return DEFAULT_STREAM_IDLE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_STREAM_IDLE_MS;
}

/** 某账号当前软冷却剩余毫秒（用于把真实冷却时长回给客户端）；不冷却返回 0 */
function softRemainingMs(id) {
  try {
    const st = pool.status(id);
    if (st && st.cooling && st.cool_kind === 'soft' && Number(st.until) > 0) {
      return Math.max(0, Number(st.until) - Date.now());
    }
  } catch (e) { /* 状态读不到就退回上游给的时长 */ }
  return 0;
}

/**
 * 池子当前是否处于「所有启用账号都在软冷却（429 限流）」——这时没有发起
 * 任何尝试就 pick 不到账号，对客户端应当回 429 + Retry-After 而不是 503。
 */
function allCoolingInfo() {
  try {
    const list = accounts.load().accounts.filter((a) => a.enabled !== false);
    if (!list.length) return null;
    let minRemain = Infinity;
    for (const a of list) {
      const st = pool.status(a.id);
      if (!st || !st.cooling || st.cool_kind !== 'soft') return null;
      const remain = Math.max(0, Number(st.until) - Date.now());
      if (remain < minRemain) minRemain = remain;
    }
    if (!Number.isFinite(minRemain)) return null;
    return { retryAfterMs: Math.max(1000, Math.floor(minRemain)) };
  } catch (e) { return null; }
}

/**
 * 故障转移全失败时的统一结果：
 *   - 全部 429 → 429（不再折叠成 502）+ 最早可重试时长；
 *   - 全部流式空闲超时 → 504（让客户端知道是超时，不是坏网关）；
 *   - 其余保持旧口径 502 / 503。
 *
 * **429 的来源标记（issue #35）**：两种 429 的成因不同，必须分开——
 *   - `errors` 为空 + 全池软冷却短路：**本次请求一个字节都没发给上游**，
 *     是本网关的闸门挡的 → `rateLimitSource: 'gateway'`；
 *   - `errors` 全为 429：每个账号都真打了上游、上游回了 429 → `rateLimitSource: 'upstream'`。
 * 不标记时，用户与日志分不清「上游限我」还是「我自己拦的」（issue #35 的根因）。
 */
function failoverSummary(errors, triedSize) {
  if (!errors.length) {
    const cooling = allCoolingInfo();
    if (cooling) {
      return {
        ok: false, status: 429,
        error: '没有可用账号（全部处于限流冷却中）',
        retryAfterMs: cooling.retryAfterMs,
        errors, attempts: triedSize,
        rateLimitSource: 'gateway',
      };
    }
    return { ok: false, status: 503, error: '没有可用账号（全部禁用或冷却中）', errors, attempts: triedSize };
  }
  const all429 = errors.every((e) => e.status === 429);
  if (all429) {
    const list = errors.map((e) => Number(e.retryAfterMs)).filter((n) => Number.isFinite(n) && n > 0);
    return {
      ok: false, status: 429,
      error: '所有账号均被限流',
      ...(list.length ? { retryAfterMs: Math.min(...list) } : {}),
      errors, attempts: triedSize,
      rateLimitSource: 'upstream',
    };
  }
  const allTimeout = errors.every((e) => e.idleTimeout || e.status === 504);
  if (allTimeout) {
    return {
      ok: false, status: 504,
      error: '上游流式响应超时（长时间无正文）',
      ...(errors.every((e) => e.idleTimeout) ? { idleTimeout: true } : {}),
      errors, attempts: triedSize,
    };
  }
  return { ok: false, status: 502, error: '所有账号均调用失败', errors, attempts: triedSize };
}

// 调云端模型网关。返回 { ok, status, json, raw, account }。
// 在途帽：并发超限 fast-fail（busy 标记让故障转移换号而不惩罚该账号）。
async function callModel(account, path, method, body, opts = {}) {
  // 在途帽现读 knob（面板 > env > 池默认 4）。不缓存：面板热改要下一次调用即生效
  if (!pool.acquire(account.id, acquireOpts())) {
    return { ok: false, status: 0, error: '账号在途请求已达上限', busy: true, account };
  }
  try {
    let agent;
    try { agent = agentFor(account); } catch (e) {
      return { ok: false, status: 0, error: `出站代理配置错误: ${e.message}`, account };
    }
    const t = await getToken(account, opts.forceToken, agent);
    if (!t.ok) return { ok: false, status: 401, error: t.error, expired: t.expired, account };

    const r = await httpsJSON(GATEWAY_HOST, GATEWAY_PREFIX + path, method, {
      Authorization: `Bearer ${t.token}`,
      // 形状单一构造点（P1-1，默认 web 与旧行为一致；official 待 A/B 探针）
      ...dumateChatHeaders(account, {
        sessionKey: opts.sessionKey, clientSessionId: opts.clientSessionId,
      }),
    }, body, opts.timeout || 600000, agent);

    // 云端网关回传的真实后端模型（X-Dumate-Gw-Realmodel）。响应头一到就
    // 回调——埋点在响应结束时落笔，等返回值链路传下去就赶不上了
    const realModel = (r.headers && r.headers['x-dumate-gw-realmodel']) || '';
    if (realModel && typeof opts.onRealModel === 'function') {
      try { opts.onRealModel(realModel); } catch (e) { /* 埋点失败不影响转发 */ }
    }

    // token 失效：强制刷一次再重试一次。不无限重试——真失效（cookie 过期）
    // 时重试再多次也没用，只会放大延迟。
    if (r.status === 401 && !opts._retried) {
      return callModel(account, path, method, body, { ...opts, forceToken: true, _retried: true });
    }

    const retryAfterMs = parseRetryAfterMs(r.headers);
    return {
      ok: r.status >= 200 && r.status < 300, status: r.status, json: r.json, raw: r.raw,
      headers: r.headers, account, ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
    };
  } finally {
    pool.release(account.id);
  }
}

// 流式单次尝试（不含 401 编排与在途帽，外部请走 callModelStream）。
// opts._swallow401 = true 时把 401 错误体吞掉不上 onChunk——错误体一旦进了
// 调用方的嗅探层（fallback-web 首块嗅探 / guardedChunk 的 committed 置位），
// 包装层的强刷重试与故障转移就全被短路了。
async function streamOnce(account, path, method, body, onChunk, agent, opts) {
  return await new Promise((resolve) => {
    let settled = false;
    let req = null;
    let idleTimer = null;
    let idleMs = streamIdleMs();
    if (Number.isFinite(Number(opts && opts.streamIdleMs)) && Number(opts.streamIdleMs) >= 0) {
      idleMs = Number(opts.streamIdleMs);
    }
    const clearIdle = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearIdle();
      resolve(r);
    };
    const armIdle = () => {
      if (!(idleMs > 0)) return;
      clearIdle();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        try { if (req) req.destroy(); } catch (e) { /* 已断开 */ }
        finish({
          ok: false, status: 504, account, idleTimeout: true, code: 'sse_idle_timeout',
          error: `上游 ${Math.max(1, Math.round(idleMs / 1000))} 秒无正文响应（疑似限流挂起）`,
        });
      }, idleMs);
      if (idleTimer.unref) idleTimer.unref();
    };

    getToken(account, opts.forceToken, agent).then((t) => {
      if (settled) return;
      if (!t.ok) return finish({ ok: false, status: 401, error: t.error, expired: t.expired, account });

      const payload = JSON.stringify(body);
      req = https.request(
        {
          hostname: GATEWAY_HOST,
          path: GATEWAY_PREFIX + path,
          method,
          timeout: opts.timeout || 600000,
          ...(agent ? { agent } : {}),
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            Authorization: `Bearer ${t.token}`,
            // 与 callModel 共用同一构造点（P1-1）
            ...dumateChatHeaders(account, {
              sessionKey: opts.sessionKey, clientSessionId: opts.clientSessionId,
            }),
            'Content-Length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          if (settled) { try { res.resume(); } catch (e) { /* 已断开 */ } return; }
          // 401 拦截（仅首次尝试）：token 可能在本地 expired_at 之前被服务端
          // 作废（同账号在别处重新登录会顶掉旧票）。丢弃错误体、交包装层强刷
          // 重试——这次尝试对外不存在，onStatus/onChunk 都不触发。
          if (res.statusCode === 401 && opts._swallow401) {
            res.resume();
            return finish({ ok: false, status: 401, swallowed: true, account });
          }
          const retryAfterMs = parseRetryAfterMs(res.headers);
          // 响应头一到就回调：调用方要在「还没转发任何内容」时决定
          // 是否接受这次响应（否则只能等整条流结束，那就没法做故障转移了）
          if (typeof opts.onStatus === 'function') {
            try { opts.onStatus(res.statusCode, res.headers); } catch (e) { /* 忽略 */ }
          }
          // 云端网关回传的真实后端模型（X-Dumate-Gw-Realmodel）。响应头
          // 一到就上报——埋点在流结束时落笔，晚一步就赶不上
          const realModel = (res.headers && res.headers['x-dumate-gw-realmodel']) || '';
          if (realModel && typeof opts.onRealModel === 'function') {
            try { opts.onRealModel(realModel); } catch (e) { /* 忽略 */ }
          }
          // text 只用于日志/usage 扫描（usage 在流的最后），转发走 onChunk。
          // 原实现全量累积（审计 P1-1c：号称「不缓冲」实际整条 SSE 又存一份），
          // 这里改为尾部固定窗口——语义不变，内存有界。
          const TEXT_TAIL = 1024 * 1024;
          let text = '';
          const is2xx = res.statusCode >= 200 && res.statusCode < 300;
          const tracker = is2xx ? createSseActivityTracker() : null;
          let seenReal = !is2xx; // 非 2xx 的错误体不抑制（原有行为）
          let held = '';
          const forward = (c) => {
            text += c;
            if (text.length > TEXT_TAIL) text = text.slice(-TEXT_TAIL);
            try { onChunk(c); } catch (e) { /* 下游写失败不影响上游读取 */ }
          };
          res.setEncoding('utf8');
          res.on('data', (c) => {
            if (settled) return;
            const chunk = String(c);
            if (is2xx) {
              const real = tracker.feed(chunk);
              if (real) armIdle();
              if (!seenReal) {
                if (!real) {
                  // 前导 keepalive/空 data 行先扣住：不喂 onChunk（否则 committed
                  // 被置位 / fallback-web 先 settle(200) 发头，watchdog 触发后状态
                  // 就改不了），也不续期空闲计时器。
                  if (held.length < 64 * 1024) held += chunk;
                  else { seenReal = true; forward(held + chunk); held = ''; }
                  return;
                }
                seenReal = true;
                const out = held + chunk;
                held = '';
                forward(out);
              } else {
                forward(chunk);
              }
            } else {
              armIdle(); // 错误体的任何字节也算活跃（错误体小，主要防挂死）
              forward(chunk);
            }
          });
          res.on('end', () => {
            clearIdle();
            if (held) { forward(held); held = ''; } // 仅心跳就正常结束：按旧行为交出
            const ok = is2xx;
            let json = null;
            if (!is2xx && text) { try { json = JSON.parse(text); } catch (e) { json = null; } }
            finish({
              ok, status: res.statusCode, text, account, streamed: true,
              realModel: (res.headers && res.headers['x-dumate-gw-realmodel']) || '',
              // 非 2xx 错误体随结果带出：失败尝试不再进 onChunk（否则会污染
              // failover / fallback 首块嗅探），由上层从结果里取原文
              ...(!is2xx && text ? { raw: text, ...(json ? { json } : {}) } : {}),
              ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
            });
          });
          res.on('aborted', () => {
            finish({ ok: false, status: 0, error: 'upstream aborted', account, ...(retryAfterMs > 0 ? { retryAfterMs } : {}) });
          });
          res.on('error', (e) => {
            finish({ ok: false, status: 0, error: e.message, account, ...(retryAfterMs > 0 ? { retryAfterMs } : {}) });
          });
          armIdle();
        },
      );
      req.on('error', (e) => {
        finish({ ok: false, status: 0, error: e.message, account });
      });
      req.on('timeout', () => {
        try { req.destroy(); } catch (e) { /* 已断开 */ }
        finish({ ok: false, status: 0, error: 'timeout', account });
      });
      armIdle(); // 等响应头期间也受限（限流时上游有时连头都不回）
      req.write(payload);
      req.end();
    }).catch((e) => finish({ ok: false, status: 0, error: e.message, account }));
  });
}

// 流式调用：把上游的 SSE 原样透传给调用方，不缓冲。
// 与 callModel 的区别是这里不做 JSON 解析——流式响应的价值就在于
// 首字能尽早到达，整体缓冲会把它变成非流式。
//
// onChunk(text) 每收到一段就回调一次（同时用于转发和累计 usage）；
// 返回 { ok, status, text, account }，text 是完整响应文本。
//
// 成败标记不在本函数做：旧实现在这里与故障转移循环各记一次，同一次失败
// 被计两遍；现在统一由带故障转移语义的调用方（callStreamWithFailover/probe）
// 喂池，直连调用方（chatlab 实验）不污染账号状态。
//
// 401 自愈（与 callModel 对齐，2026-11-06）：首次尝试的 401 错误体被
// streamOnce 吞掉（不喂 onChunk、不触发 onStatus），这里强刷 token 重试一次；
// 重试仍 401 时错误体按原样经 onChunk 交给调用方（真失效重试也没用，不无限循环）。
async function callModelStream(account, path, method, body, onChunk, opts = {}) {
  if (!pool.acquire(account.id, acquireOpts())) {
    return { ok: false, status: 0, error: '账号在途请求已达上限', busy: true, account, streamed: true };
  }
  try {
    let agent;
    try { agent = agentFor(account); } catch (e) {
      return { ok: false, status: 0, error: `出站代理配置错误: ${e.message}`, account, streamed: true };
    }
    const first = await streamOnce(account, path, method, body, onChunk, agent,
      { ...opts, _swallow401: !opts._retried });
    if (first.swallowed && !opts._retried) {
      return await streamOnce(account, path, method, body, onChunk, agent,
        { ...opts, forceToken: true, _retried: true });
    }
    return first;
  } finally {
    pool.release(account.id);
  }
}

// 带故障转移的调用：从轮询位置起依次尝试，直到成功或全部失败。
async function callWithFailover(path, method, body, opts = {}) {
  const tried = new Set();
  const errors = [];
  const maxAttempts = Math.max(1, opts.maxAttempts || 3);
  let lastRaw = '';
  let lastJson = null;
  // 模型名/收费标记随选号下传：模型级负缓存与积分保底都要按 (账号,模型) 判
  const model = body && body.model ? String(body.model) : (opts.model || '');
  // P8-C：Key 账号白名单把所有启用账号挡空 → 403（不调用上游、不伪装 503）
  if (keyAllowlistBlocked(opts.key)) {
    return {
      ok: false, status: 403, attempts: 0, account_allowlist_blocked: true,
      error: '该 API Key 的账号白名单（account_allowlist）里没有可用的账号——名单里配的账号不存在、被停用或不在本区域',
    };
  }

  for (let i = 0; i < maxAttempts; i++) {
    const item = pick(tried, { model, paid: opts.paid, key: opts.key });
    if (!item) break;
    tried.add(item.account.id);

    const r = await callModel(item.account, path, method, body, opts);
    if (r.ok) {
      markSuccess(item.account.id);
      return { ...r, attempts: i + 1 };
    }

    // 保留末次尝试的上游错误体，供 fallback-web 原样透传真实原因
    if (r.json) { lastJson = r.json; lastRaw = r.raw || JSON.stringify(r.json); }
    else if (typeof r.raw === 'string' && r.raw) lastRaw = r.raw;

    const status = r.status || 0;
    // 在途满：不是账号的错，换下一个但不惩罚
    if (r.busy) {
      errors.push({ account: accounts.displayName(item.account), status, error: r.error });
      continue;
    }

    // 4xx（除 401/402/429）是请求本身的问题，换账号也一样失败——直接返回，
    // 不要为了一个必然失败的请求把所有账号都试一遍。
    // 402（余额耗尽）与 429（限流）是账号级状态，换号有意义，且各自进冷却域。
    if (status >= 400 && status < 500 && status !== 401 && status !== 402 && status !== 429) {
      // 400 里可能带 max_tokens 范围声明（上游按模型转发，各家不同）——
      // 顺手学习（dumate-caps.js）：认不出格式就丢弃，不影响转发
      if (status === 400) {
        try {
          require('./dumate-caps').learn(body && body.model,
            (r.json && r.json.error && r.json.error.message) || r.raw || r.error || '');
        } catch (e) { /* 学习失败不影响主流程 */ }
      }
      return { ...r, attempts: i + 1, no_retry: true };
    }

    // markFailure 是写型惩罚（冷却/负缓存）。**探针模式（opts.probe）跳过**：
    // billing-check 是观测动作，撞限流把账号写进冷却等于健康检查伤号
    // （hub v1.7.20 #134 的教训）。错误照常进 errors 如实返回。
    if (!opts.probe) {
      markFailure(item.account.id, {
        status,
        code: r.json && r.json.error && r.json.error.code,
        message: r.error || (r.json && r.json.error && r.json.error.message) || `HTTP ${status}`,
        model,
        ...(Number(r.retryAfterMs) > 0 ? { retryAfterMs: Number(r.retryAfterMs) } : {}),
      });
    }
    const remain = (!opts.probe && softRemainingMs(item.account.id)) || Number(r.retryAfterMs) || 0;
    errors.push({
      account: accounts.displayName(item.account), status, error: r.error || r.last_error,
      ...(remain > 0 ? { retryAfterMs: remain } : {}),
    });
  }

  const summary = failoverSummary(errors, tried.size);
  if (lastRaw) {
    summary.raw = lastRaw;
    if (lastJson) summary.json = lastJson;
  }
  return summary;
}

// 带故障转移的流式调用。
//
// 与 callWithFailover 的关键差别：**故障转移只能在「还没转发任何内容」时做**。
// 一旦首块已经交给客户端，就不能换账号重来——那会让客户端收到两段拼接的
// 回答。所以这里靠 opts.onStatus 在响应头到达时先判断状态码：非 2xx 就换下
// 一个账号，此时还没有 data 流过，是安全的。
//
// onChunk 一旦被调用过就视为「已提交」，后续失败只上报不重试。
async function callStreamWithFailover(path, method, body, onChunk, opts = {}) {
  const tried = new Set();
  const errors = [];
  const maxAttempts = Math.max(1, opts.maxAttempts || 3);
  const model = body && body.model ? String(body.model) : (opts.model || '');
  if (keyAllowlistBlocked(opts.key)) {
    return {
      ok: false, status: 403, attempts: 0, account_allowlist_blocked: true,
      error: '该 API Key 的账号白名单（account_allowlist）里没有可用的账号——名单里配的账号不存在、被停用或不在本区域',
    };
  }
  let committed = false;
  let lastRaw = '';
  let lastJson = null;
  const guardedChunk = (c) => { committed = true; onChunk(c); };

  for (let i = 0; i < maxAttempts; i++) {
    const item = pick(tried, { model, paid: opts.paid, key: opts.key });
    if (!item) break;
    tried.add(item.account.id);

    let accepted = false;
    // 长度截断无缝续写（批次二十三）：闸门在**响应头被接受之后**才创建——
    // 失败尝试的错误体不能进闸门（会被解析成帧再透传出去，还污染段状态）。
    // 闸门扣住每段的收尾三件套（finish/usage/[DONE]），finish_reason=length
    // 且纯文本时同账号补发续写、帧接进同一条流；细节与边界见 src/continue.js。
    let gate = null;
    const r = await callModelStream(item.account, path, method, body, (c) => {
      // 非 2xx 的响应体是错误体，绝不交给终端，也不算「已提交」——
      // 否则 HTTP 429/400 的 body 会置位 committed 并把 failover 短路，
      // 或者混进 fallback 缓冲与下一次成功尝试的流拼在一起。
      if (!accepted) return;
      if (gate) gate.onChunk(c); else guardedChunk(c);
    }, {
      ...opts,
      onStatus: (code, headers) => {
        accepted = code >= 200 && code < 300;
        if (accepted && !gate) {
          try {
            const cont = require('./continue');
            if (cont.enabled() && cont.maxSegments() > 0) {
              gate = cont.createGate((c) => guardedChunk(c), { body });
            }
          } catch (e) { /* 闸门建不起来就按旧行为透传 */ }
        }
        if (typeof opts.onStatus === 'function') {
          try { opts.onStatus(code, headers); } catch (e) { /* 忽略 */ }
        }
      },
    });

    if (r.ok && accepted) {
      markSuccess(item.account.id);
      let result = { ...r, attempts: i + 1 };
      if (gate) {
        // 续写循环：同一账号补发，直到自然收尾 / 达段数上限 / 续写失败。
        // 失败降级——finalize 放出已完成的最后一段的收尾帧，客户端拿到
        // 与旧行为一致「截断但完整收口」的回答。
        let seg = gate.segmentDone();
        let guard = 0;
        while (seg && seg.continue && guard < 10) {
          guard++;
          const cr = await callModelStream(item.account, path, method, seg.body, (c) => gate.onChunk(c), { ...opts, onStatus: undefined });
          if (!cr.ok) { gate.restoreFallback(); break; } // 降级：恢复上一段收尾帧并吞掉失败段残余
          seg = gate.segmentDone();
        }
        const fin = gate.finalize();
        if (fin.usage) result = { ...result, usage: fin.usage };
        if (fin.segments > 1) result = { ...result, continued: true, segments: fin.segments };
      }
      return result;
    }

    const status = r.status || 0;
    const failInfo = () => ({
      status, message: r.error || `HTTP ${status}`, model,
      ...(Number(r.retryAfterMs) > 0 ? { retryAfterMs: Number(r.retryAfterMs) } : {}),
    });

    // 已经吐过内容就不能重试了——客户端已经收到半截回答
    if (committed) {
      if (!r.busy) markFailure(item.account.id, failInfo());
      return { ...r, attempts: i + 1, committed: true };
    }

    // 在途满：不是账号的错，换下一个但不惩罚
    if (r.busy) {
      errors.push({ account: accounts.displayName(item.account), status, error: r.error });
      continue;
    }

    // 4xx（除 401/402/429）是请求本身的问题，换账号也一样失败
    if (status >= 400 && status < 500 && status !== 401 && status !== 402 && status !== 429) {
      // 与 callWithFailover 同款学习：流式失败体在 r.text 尾部窗口里
      if (status === 400) {
        try {
          require('./dumate-caps').learn(body && body.model, r.text || r.error || '');
        } catch (e) { /* 学习失败不影响主流程 */ }
      }
      return { ...r, attempts: i + 1, no_retry: true };
    }
    markFailure(item.account.id, failInfo());
    if (r.raw) { lastRaw = r.raw; lastJson = r.json || null; }
    const remain = softRemainingMs(item.account.id) || Number(r.retryAfterMs) || 0;
    errors.push({
      account: accounts.displayName(item.account), status, error: r.error || `HTTP ${status}`,
      ...(remain > 0 ? { retryAfterMs: remain } : {}),
      ...(r.idleTimeout ? { idleTimeout: true } : {}),
    });
  }

  const summary = failoverSummary(errors, tried.size);
  // 把末次失败尝试的上游错误体带出去：fallback-web 非流式/未提交失败分支
  // 依赖 r.raw && r.json.error 原样透传真实原因（此前靠 onChunk 泄漏，
  // 会破坏 failover；现在只从最终结果取）。
  if (lastRaw) {
    summary.raw = lastRaw;
    if (lastJson) summary.json = lastJson;
  }
  return summary;
}

// 池状态快照，供管理端展示。惩罚态/计数从 src/pool.js 读（落盘、重启恢复），
// token 缓存仍在本进程内存。旧字段（cooldown_until/fail_count/consecutive_fails）
// 按新口径继续填充,管理端展示不需要改。
function snapshot() {
  const now = Date.now();
  return accounts.load().accounts.map((a) => {
    const st = stateOf(a.id);
    const ps = pool.status(a.id);
    return {
      id: a.id,
      // 显示名统一走 displayName：占位名「账号 N」会被真实昵称顶掉
      name: accounts.displayName(a),
      nickname: a.nickname || '',
      enabled: a.enabled,
      has_token: !!st.token,
      token_expire_at: st.token_expire_at || null,
      token_expires_in_s: st.token_expire_at ? Math.max(0, Math.round((st.token_expire_at - now) / 1000)) : null,
      // 状态机视图（state: healthy|cooling|paused|disabled）
      state: ps.state,
      cooling: ps.cooling,
      cool_kind: ps.cool_kind,
      cool_remaining_s: ps.cool_remaining_s,
      // P34：容忍口径的连续 429 计数（0 = 没有连续限流；1 = 首次已容忍）。
      // 只读观测，判断「为什么还没冷却 / 退避到第几档」时看它。
      soft_429_streak: ps.soft_429_streak,
      cooldown_until: ps.until || 0,
      cooldown_reason: ps.cooling ? ps.cooldown_reason : '',
      disabled: ps.disabled,
      disabled_reason: ps.disabled_reason,
      paused: ps.paused,
      breaker_fails: ps.breaker_fails,
      breaker_retry_count: ps.breaker_retry_count,
      session_dead_fails: ps.session_dead_fails,
      credits: ps.credits,
      floor_blocked: ps.floor_blocked,
      in_flight: ps.in_flight,
      ok_count: ps.ok_count,
      fail_count: ps.err_total,
      consecutive_fails: ps.breaker_fails,
      last_used_at: ps.last_used_at || null,
      last_error: ps.last_error || st.last_error || '',
    };
  });
}

// 探测某个账号是否可用（管理端「测试」按钮）
async function probe(id) {
  const a = accounts.load().accounts.find((x) => x.id === Number(id));
  if (!a) return { ok: false, error: '账号不存在' };
  const t = await getToken(a, true);
  if (!t.ok) {
    // 取 token 失败也进状态机：401 类走防误杀连续计数，网络类走熔断
    markFailure(a.id, { status: t.expired ? 401 : 0, message: t.error });
    return { ok: false, error: t.error };
  }
  const r = await callModel(a, '/chat/completions', 'POST',
    { model: 'model-text', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 });
  if (r.ok) markSuccess(a.id);
  else markFailure(a.id, { status: r.status || 0, message: r.error || `HTTP ${r.status}`, model: 'model-text' });
  return { ok: r.ok, status: r.status, error: r.error, model: r.json && r.json.model };
}

// 清掉某账号的运行态（删除账号时调用，避免 Map 泄漏）
function forget(id) {
  runtime.delete(String(id));
}

module.exports = {
  getToken, callWithFailover, callStreamWithFailover, callModel, callModelStream,
  pick, snapshot, probe, forget,
  hasAccountAllowlist, keyAllowsAccount, keyAllowlistBlocked,
  // 状态机喂入（task-runner 等绕过故障转移层的直连调用方也要喂,漏喂=状态机失明）
  markSuccess, markFailure,
  GATEWAY_HOST, GATEWAY_PREFIX, stateOf,
  // 供离线验证检查候选域与端口/路径前缀（只读；运行期不要改写）
  TOKEN_HOSTS,
};
