// dumate2api - Main server: OpenAI pass-through + Anthropic translation
const http = require('http');
const { discoverPort, verifyPort } = require('./discovery');
const { mapModel, anthropicToOpenAI, openAIToAnthropic, mapFinishReason } = require('./anthropic');
const { anthErrorType, wantsAnthropicErrorShape } = require('./anthropic-error');
const { isAnthropicModelsRequest, toAnthropicModel, anthropicModelErrorBody, sliceAnthropicModels } = require('./anthropic-models');
const { estimateTokens, estimateAnthropicTokens } = require('./anthropic-count');
const { googleErrorBody, googleErrorStatus, isGooglePath, gatewayErrorBody, routeGroupErrorBody, upstreamErrorBody, rateLimitSourceHeaders } = require('./protocol-error');
const { buildKeyUsage } = require('./key-usage');
const { googleToOpenAI, openAIToGoogle, translateStreamToGoogle, estimateGoogleTokens,
  normalizeEmbedModel, parseGoogleEmbedRequest, openAIEmbedToGoogle, toGoogleModel } = require('./google');
const { responsesToOpenAI, openAIToResponse, translateStreamToResponses } = require('./responses');
// P21-1：首帧前的 1xx 保活（与 P20 在 google.js 的实现同一判据，共享 safeInfo）
const { startInfoKeepalive, startDeferredInfoKeepalive } = require('./sse-write');
const images = require('./images');
const dumateCaps = require('./dumate-caps');
// 搭子思考档位归一化（2026-11-15 融合 P0-2）：把 2026-10-30 起被剥掉的
// reasoning_effort 接回来，但只对同后端的白名单模型、且只认四档。
// 未命中的行为与改造前完全一致（见文件头三个边界）。
const dumateReasoning = require('./dumate-reasoning');
// G9 + G11（2026-12-30）：搭子出站请求体的两个**默认关**的可选抬头
// （extra_parameters / 自动路由默认关思考）。只对 needsModelMap 路径生效，
// 且必须在 dumateReasoning.apply 之前调用（它要看客户端是否显式给过档位）。
const dumateOutboundOptions = require('./dumate-outbound-options');
const promptGuard = require('./prompt-guard');
const media = require('./media');
// P46（2026-12-29）：OpenAI 标准 /v1/images/edits（multipart 参考图生图）
const mediaEdits = require('./media-edits');
const { cachedTokensOf } = require('./usage-norm');
const { resolveMaxTokens, resolveQwenMaxTokens, resolveTraeworkMaxTokens, resolveQoderMaxTokens, normalizeTokenFields } = require('./budget');
const webFallback = require('./fallback-web');
// dumate-points 伪模型（2026-11-07 融合项 P0-1）：网页池余额读数走 /v1 面，
// 让 Codex / Claude Code 这类只看得到网关的 Agent 能自己查「还能跑多少」
const dumatePoints = require('./dumate-points');
// 进程身份（2026-11-07 融合项 P1-6）：/health 的 role 字段 + X-Service 响应头
const serviceIdentity = require('./service-identity');
// 上游限流等待头（2026-12-17 P0-1）：guard-retry-after-ms / retry-after 单一解析
const { retryHeadersFromResponse } = require('./retry-after');
// 上游限流余量头（P33，2026-12-27）：x-ratelimit-* 只读采集，不参与任何限流判断
const ratelimit = require('./ratelimit');
// 直连通道失败的协议封套与安全发送（P16）：Anthropic/Google 各回自己的形状，
// 且已发头时不再 writeHead（旧的 sendJSON 会抛 ERR_HTTP_HEADERS_SENT）。
const { directErrorResponse, safeSendErrorJSON } = require('./direct-error');
// P18-3：上游 2xx + 合法 JSON 但没有内容载体字段的判据（P17 建，9084 与 fallback-web 已接）
const upstreamShape = require('./upstream-shape');
// 仅测试可用的直连失败注入（env 未设时零行为变化），见 src/direct-fail-inject.js
const directFailInject = require('./direct-fail-inject');
const { intEnv } = require('./env-num');

// 按通道选用预算策略。收敛在这里而不是在四个调用点各写一遍 if——
// 分开写必然漂移（曾经就漏了千问，导致小预算直接截断正文）。
// 千问与 TRAE 的下限都远低于搭子（16384 vs 32768），因为它们的
// reasoning 峰值比搭子小一个量级。
// 搭子（默认分支）带映射后的模型名取**按模型上限**（dumate-caps.js）：
// 全局 CEIL 来自 GLM 一家的范围，对 deepseek 低延迟/kimi-k3 是白压低。
function resolveBudget(target, requested, model) {
  const kind = target && target.budgetKind;
  if (kind === 'qwenwork') return resolveQwenMaxTokens(requested);
  if (kind === 'traework') return resolveTraeworkMaxTokens(requested);
  if (kind === 'qoder') return resolveQoderMaxTokens(requested);
  return resolveMaxTokens(requested, dumateCaps.capOf(model));
}
// 本次请求的搭子链路是否**云端**（网页凭证直打 dumate-svc）。只有云端链路
// 才认桌面模型清单里的路由名——桌面链路把那些名字发给 8980 只会 404
// （见 modelmap.mapModel 的注释）。
//
// 判据不能只看**配置**的来源（review #12）：`auto` 模式下桌面 8980 挂掉后
// 请求实际由网页池承接，若这里仍是 false，清单名会被提前改写成 model-text
// ——回落之后发出去的就是另一个模型，且 200 无从察觉。网页池可用即视为
// 云端可达：桌面回 4xx 时 forwardWithFallback 会用**原 body** 回落，清单名
// 在网页链路上再由 toCloudModel 原样放行。
const catalogLink = () => {
  if (router.dumateSource() === 'web') return true;
  try { return webFallback.available(); } catch (e) { return false; }
};

const reqlog = require('./reqlog');
const attemptsMod = require('./attempts');
const imageBudget = require('./image-budget');
// 首字标记归 reqlog 统一实现：三个协议翻译器（Responses / Anthropic / Google）
// 也在 reqlog 之外调用它，两处各写一份必然漂移。
const markFirstToken = reqlog.markFirstToken;
const pointsCursor = require('./points-cursor');
const cors = require('./cors');
const modelmap = require('./modelmap');
const keysvc = require('./keys');
const router = require('./upstream-router');
// 热配置（F5）：/v1/models 与 /v1beta/models 输出侧的 hiddenModels 过滤
const livecfg = require('./livecfg');
// TRAE 运行期配置（2026-11-08 调研 P2-20）：全站暂停是网关侧的统一闸门，
// 管理端进程可热改，网关按 mtime 重读，不需要重启。
const traeRuntime = require('./trae-runtime');
// 启动接线（集成阶段）：池状态机恢复 / 热配置 / 出站代理 / 计量挂钩探活。
// 保活排程不在这里启动——它由管理端进程经 task-scheduler 持有（见 boot.js）。
const boot = require('./boot');
// 启动前端口占用检查（调研 P2-10）：纯检测模块，不监听、不 kill
const portProbe = require('./port-probe');

const PROXY_PORT = parseInt(process.env.DUMATE2API_PORT || '9080', 10);
const PROXY_HOST = process.env.DUMATE2API_HOST || '127.0.0.1';
// 审计修复（P0-1）：DUMATE2API_KEY 此前定义后从未被使用——管理员设了这个
// 变量也不会有任何强制，是个配置陷阱。现在它与登记 key 体系并联：命中该
// env 密钥（或任一登记 key）才放行。
//
// **鉴权强制（2026-11-01 用户要求）**：「不鉴权」形态已删除——模型端点一律
// 要求 API key，没有 key 的调用一律 401，想用必须先在管理端创建 key。
// DUMATE_REQUIRE_KEY 因此成为死变量：设 0/1 都不再改变行为（显式设 0 时
// 启动日志告警，避免管理员误以为关掉了）。
const ENV_API_KEY = String(process.env.DUMATE2API_KEY || '').trim();
if (process.env.DUMATE_REQUIRE_KEY === '0') {
  console.warn('[dumate2api] DUMATE_REQUIRE_KEY=0 无效：鉴权已强制，无法通过环境变量关闭');
}

// 搭子桌面链路的 target 端口：**发现端口优先于 router 的 defaultPort**。
// router 的 defaultPort 是 8980（且 portOf() 保证恒有值），但 DuMate GUI
// 启动的 Go 后端会用随机端口；启动时 discoverPort() 探测到的真实端口以前
// 只写进 upstreamPort 供 /health 显示，四个协议入口转发时仍拿着 target.port=8980，
// 于是 ECONNREFUSED → 502 DuMate upstream unavailable（issue #8）。
// 这里按与 ensureUpstream() 相同的 30 秒窗口决定端口新鲜度：窗口内用发现值，
// 过期后不再用陈旧端口（让它走 8980 → 回落网页池，而不是把请求钉死在旧端口）。
// `DUMATE_UPSTREAM_PORT` 显式指定时以它为准（target.port 已是该值，不覆盖）。
function dumateTargetPort(t) {
  const envPort = parseInt(process.env.DUMATE_UPSTREAM_PORT, 10);
  const explicit = Number.isInteger(envPort) && envPort > 0 && envPort < 65536;
  if (explicit || !upstreamPort || Date.now() - lastDiscoveryTime >= DISCOVERY_INTERVAL) {
    return t.port;
  }
  return upstreamPort;
}

let upstreamPort = null;
let upstreamManaged = false;
let qwenworkUp = null; // 千问办公通道端口；null = 本次启动未就绪
let lastDiscoveryTime = 0;
const DISCOVERY_INTERVAL = 30000; // re-discover every 30s if port changes

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

/**
 * 从请求 URL 解析区域视图参数（2026-11-03）：'cn' / 'intl'，缺省/未知 = ''（全量）。
 * 区域视图是**整页切换**（顶栏「国内版/国际版」），各接口据此只返回该区域数据。
 */
function regionParamOf(req) {
  const m = String((req && req.url) || '').match(/[?&]region=([^&]*)/);
  if (!m) return '';
  const raw = decodeURIComponent(m[1]).toLowerCase();
  if (raw === 'cn') return 'cn';
  if (raw === 'intl' || raw === 'global') return 'intl';
  return '';
}

/**
 * 事件循环卡顿监控。
 *
 * **为什么需要**：网关里所有重活都是**同步**的（签名编码、翻译层解析），
 * 一段同步代码卡住就等于整个进程「假死」——`/health` 不响应、其他通道的
 * 请求全部排队，而进程 CPU 跑满却不崩、**一行日志都不打**。客户端表现为
 * 「一直转圈、没有任何输出」。2026-10-03 的 `cosy.encode` 就是这种
 * （64MB 要 15s、128MB OOM；靠 `process._debugProcess` + inspector
 * `Debugger.pause` 抓栈才定位到）。
 *
 * 这个探针用 setInterval 测「实际间隔 - 期望间隔」，卡顿超过阈值就打一条
 * 带**时间戳与时长**的日志。它不解决卡顿，但把「静默假死」变成「日志里
 * 有明确时间点与严重程度」——事后排查至少知道是哪一秒、卡了多久。
 *
 * 阈值取 2000ms：正常 GC 停顿与首个大请求的编码（几百 ms）都不报，
 * 只有真正的秒级卡顿才落日志。`DUMATE_LAG_MONITOR=0` 关闭。
 */
function startLagMonitor() {
  if (process.env.DUMATE_LAG_MONITOR === '0') return;
  const EXPECTED = 1000;
  const WARN_MS = intEnv('DUMATE_LAG_WARN_MS', 2000, { min: 1 });
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const lag = now - last - EXPECTED;
    last = now;
    if (lag >= WARN_MS) {
      log(`⚠ 事件循环卡顿 ${lag}ms（同步代码阻塞，期间 /health 与其他通道请求都不响应）`);
    }
  }, EXPECTED);
  if (timer.unref) timer.unref(); // 不因它而阻止进程退出
}

/**
 * 流式 SSE 的安全写入小工具（Anthropic 翻译器用；Responses 有等价的 send 守卫）。
 *
 * **存在的理由**：客户端中途断连、或上游出错后收尾逻辑仍想补发事件时，
 * `res.write()` 会抛 ERR_STREAM_WRITE_AFTER_END / ERR_STREAM_DESTROYED。
 * 流式 res 的 'error' 事件若没有监听者就是**未捕获异常，直接把网关进程打挂**
 * （9082 整个退出，不是单个请求失败；9082 为旧开发端口，2026-11 起统一
 * 9080/9081，下同不再标注）——这是踩过的坑，见 CLAUDE.md。
 * 所以所有写入都必须先查 `writableEnded/destroyed`。
 */
function makeSSEWriter(res) {
  const head = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    ...(res._cors || {}),
  };
  const flushHead = () => {
    if (res.headersSent) return;
    try { res.writeHead(200, head); } catch (e) { /* 已结束 */ }
  };
  const write = (chunk) => {
    if (res.writableEnded || res.destroyed) return false;
    flushHead();
    try { res.write(chunk); return true; } catch (e) { return false; }
  };
  return {
    flushHead,
    write,
    event: (type, payload) => write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`),
    data: (payload) => write(`data: ${JSON.stringify(payload)}\n\n`),
    end: () => { try { if (!res.writableEnded) res.end(); } catch (e) { /* 已结束 */ } },
  };
}

async function ensureUpstream() {
  const now = Date.now();
  if (upstreamPort && now - lastDiscoveryTime < DISCOVERY_INTERVAL) {
    return upstreamPort;
  }
  const port = await discoverPort();
  if (port) {
    if (port !== upstreamPort) {
      log(`Discovered DuMate main-server on port ${port}`);
    }
    upstreamPort = port;
    lastDiscoveryTime = now;
    return port;
  }
  // If we have a cached port, keep using it
  if (upstreamPort) return upstreamPort;
  throw new Error('DuMate main-server not found. Is DuMate running?');
}

/**
 * 直连通道（千问办公）的统一入口。
 *
 * 它不是「另一个本地 HTTP 上游」——没有端口，请求由 src/qwenwork/ 自己发到
 * gateway.qwenwork.cn。所以这里不能直接复用 forwardToUpstream。
 *
 * 流式路径刻意复用现有的三个翻译器（Anthropic / Responses / Google）：它们
 * 只需要一个会吐 `data:` 行的 EventEmitter，所以这里用 PassThrough 把
 * provider 的回调转成等价的流，而不是把三套 SSE 状态机各重写一遍。
 */
async function handleDirectChannel(req, res, payload, route, ctx) {
  const { startedAt, info, kind } = ctx;
  // 按通道选 provider：三条直连通道各有各的凭证与签名方式
  //   qwenwork → 官方 wasm 封装请求体（依赖客户端安装的 wasm）
  //   traework → 自持凭证，直接调上游
  //   qoder    → 纯本地签名（cosy.js），连 wasm 都不需要
  // G1（2026-11-27）：千问办公可选 MaaS 直连。默认关；开启且凭证可用时才
  // 切 provider，否则仍用应用链路（同一份 send/onChunk 接口，不动三套翻译器）。
  const maas = route.channel === 'qwenwork' ? require('./qwenwork/maas') : null;
  const useMaas = maas && maas.enabled() && maas.available();
  const provider = route.target.provider
    ? require(route.target.provider)
    : route.channel === 'traework'
      ? require('./traework')
      : route.channel === 'qoder'
        ? require('./qoder')
        : route.channel === 'workbuddy'
          ? require('./workbuddy')
          : (useMaas ? maas : require('./qwenwork'));
  const wantStream = !!payload.stream;

  // 请求 id 在这里就定下来：埋点与积分归因两边都要用同一个值才能配对。
  // 归因要等 1.5s 结算，时间戳对不上；靠时间猜会让同秒内的两条请求互相串账。
  if (!req._reqId) req._reqId = reqlog.newReqId();
  const reqId = req._reqId;

  // provider 在发请求前回调「这次实际用了哪个账号」，由它写进埋点。
  // 多账号轮询下（TRAE）只有 provider 知道选中的是哪一个——
  // 在埋点处猜一个必然会在轮询时记错。
  // 第二个参数是账号 id（2026-11-03）：请求日志按它回查账号区域，国内/国际
  // 的拆分（请求日志、用量）才有数据源。区域解析失败不影响请求。
  const onAccount = (name, id) => {
    if (name) req._upstreamAccount = String(name);
    // 账号 id 单独落一份（2026-11-08）：启用护栏要按 (通道, 账号 id) 聚合
    // 每日用量的 token，而 name 是显示名（可改、可重名、可空），按它聚合
    // 会把两个账号的用量并成一个桶。
    if (id != null && Number.isFinite(Number(id))) req._upstreamAccountId = Number(id);
    if (id != null && (route.channel === 'traework' || route.channel === 'qoder' || route.channel === 'workbuddy')) {
      try {
        const store = route.channel === 'qoder' ? require('./qoder/auth')
          : route.channel === 'workbuddy' ? require('./workbuddy/auth')
            : require('./traework/auth');
        const a = store.get(id);
        if (a) {
          const reg = String(a.region || '').toLowerCase();
          // 三通道的区域术语归一：qoder/workbuddy 内部用 global，日志统一 intl。
          // **缺省/空 region 一律按国内**——存量账号（区域字段上线前建的）没有
          // region，判成 intl 会把国内流量整批算进国际视图（2026-11-03 实测：
          // 10927 条国内行的 region 是空串，只有 210 条真是 intl，但……）
          // 所以「cn 或缺省 → cn」，「只有明确 global/intl → intl」
          req._upstreamRegion = (reg === 'global' || reg === 'intl') ? 'intl' : 'cn';
        }
      } catch (e) { /* 区域解析失败不影响请求 */ }
    }
  };
  // provider 解析出**实际发给上游的模型 key** 后回调（目前只有 Qoder 报）。
  // `route.model` 只是去掉前缀的调用方写法，显示名有没有解析成功看不出来。
  const onModel = (name) => { if (name) req._mappedModel = String(name); };
  // 上游真实模型的**指纹**（P1-3，目前只有 Qoder 报）：响应里的 model 恒为
  // "auto"，只有 system_fingerprint 能区分后端。它是哈希，不是模型名——
  // 单独一个字段，界面写「指纹」而不是冒充 resolved_model。
  const onFingerprint = (fp) => { if (fp && !req._upstreamFingerprint) req._upstreamFingerprint = String(fp); };
  // 链路上报（2026-11-06）：traework 的三条链路（utils_chat / remote / solo）
  // 实际走哪条只有通道知道——req 上存一下，logRequest 落 link 字段。
  // 没有「链路」概念的通道不上报，字段留空，前端不显示。
  const onLink = (link) => { if (link) req._link = String(link); };
  // 显式降级（调研 P0-3）：只由 TRAE provider 在降级成功后回调；网关统一
  // 把它写成响应头，四种协议入口（OpenAI / Responses / Anthropic / Google）
  // 都经过这里，不必各改一遍 writeHead。
  const onDegraded = (text) => {
    if (!text) return;
    req._degraded = String(text);
    // 降级只在**第二次尝试成功后**才确定，而三个翻译器有些一进函数就
    // writeHead(200)。所以头已发出时改用 SSE 注释帧把事实给客户端——
    // 注释帧是合法 no-op，四种协议入口都忽略它，排查仍能看到降级发生。
    if (!res.headersSent) res.setHeader('X-Trae-Degraded', req._degraded);
    else if (!res.writableEnded && !res.destroyed) {
      try { res.write(`: X-Trae-Degraded: ${req._degraded}\n\n`); } catch (e) { /* 连接已断 */ }
    }
  };

  // 模型降级事实（P66 ③，2026-12-31）：只有千问 provider 在「请求模型对所有
  // 账号都不可用」且开了降级链（默认关）时回调。与上面的 onDegraded 同一纪律
  // ——**事实必须可见**，绝不静默换模型；头已发出时退化成 SSE 注释帧。
  const onModelDegraded = (text) => {
    if (!text) return;
    req._modelDegraded = String(text);
    const header = route.channel === 'qwenwork' ? 'X-QwenWork-Degraded' : 'X-Model-Degraded';
    if (!res.headersSent) res.setHeader(header, req._modelDegraded);
    else if (!res.writableEnded && !res.destroyed) {
      try { res.write(`: ${header}: ${req._modelDegraded}\n\n`); } catch (e) { /* 连接已断 */ }
    }
  };

  // 跨区容灾事实（2026-11-16 P0-3）：只有 TRAE provider 在本区无可用账号、
  // 且运行态开关打开时才会回调。与降级同一条纪律——**绝不静默换区域**，
  // 头已发出时改用 SSE 注释帧（合法 no-op，四种协议入口都忽略）。
  // 默认思考档事实（2026-11-16 P0-4）：只有 provider 真的套了/尝试套过才回调。
  // 与降级、跨区同一纪律——**事实必须可见**：客户端与排查的人都要能回答
  // 「这一轮的 high 是我要的，还是网关的默认档」。
  // 尝试链（2026-11-16 P1-5）：只记判据不记报文。provider 往里追加
  // picked / skip / error / ok / failover，最后由 logRequest 落到请求日志。
  // **复用已存在的尝试链**：路由组换成员会再次进入本函数，若每次都新建实例，
  // 上一次写的 `failover` 判据会被后一次覆盖掉——链里只剩最后一段，
  // 「为什么换了成员」就查不到了（2026-11-17 实测踩到）。
  const attemptLog = req._attempts || attemptsMod.create({ t0: startedAt, limit: 8 });
  req._attempts = attemptLog;

  // 会话键（2026-11-16，P2-11 补）：provider 算出来的粘性键回传给网关，
  // 落进请求日志——**没有它就没法按会话分组看「这条会话为什么换号」**
  // （账号列只能前后对比，看不出是不是同一个会话）。键只在本地用，不进上游。
  const onSessionKey = (key) => {
    try { req._sessionKey = String(key || '').slice(0, 40); } catch (e) { /* 埋点失败不影响请求 */ }
  };

  const onReasoning = (res) => {
    if (!res) return;
    req._reasoning = {
      source: res.source || '', requested: res.requested || '',
      effective: res.effective || '', note: res.note || '',
    };
    let text = '';
    try { text = require('./reasoning-apply').summary(res); } catch (e) { text = ''; }
    if (!text) return;
    if (!res.headersSent) res.setHeader('X-Reasoning-Applied', text);
    else if (!res.writableEnded && !res.destroyed) {
      try { res.write(`: X-Reasoning-Applied: ${text}\n\n`); } catch (e) { /* 连接已断 */ }
    }
  };

  const onFailover = (text) => {
    if (!text) return;
    req._failover = String(text);
    if (!res.headersSent) res.setHeader('X-Traework-Failover', req._failover);
    else if (!res.writableEnded && !res.destroyed) {
      try { res.write(`: X-Traework-Failover: ${req._failover}\n\n`); } catch (e) { /* 连接已断 */ }
    }
  };

  try {
    // P16-1：仅测试可用的失败注入（env 未设时立即返回，生产行为不变）。
    // 必须在 provider 选号之前抛——测的是分发后的收尾，不是某个 provider 的凭证状态。
    directFailInject.maybeThrow(route, payload);
    // TRAE 宝身份标记（2026-11-03）：resolve() 把 `traebao/` 前缀剥掉后才到
    // provider 手里，send() 靠 payload.model 认不出身份——显式经 opts 传。
    if (route.personalAssistant) req._personalAssistant = true;
    const providerOpts = { reqId, onAccount, onModel, onFingerprint, onLink, onDegraded, onModelDegraded, onFailover, onReasoning, onSessionKey, attempts: attemptLog, startedAt, region: ctx.region || '', personalAssistant: !!route.personalAssistant, key: req._apiKey || null };
    if (!wantStream) {
      // traework 的 send 第二参是 onChunk；不传即为非流式聚合
      const result = await provider.send(payload, undefined, providerOpts);
      const out = kind === 'openai' ? result : result;
      // 降级头：非流式整包还没发头时补进真正的响应头（流式若已发头，
      // onDegraded 已改用 SSE 注释帧给出事实）。
      if (req._degraded && !res.headersSent) res.setHeader('X-Trae-Degraded', req._degraded);
      if (req._failover && !res.headersSent) res.setHeader('X-Traework-Failover', req._failover);
      if (kind === 'anthropic') {
        const anth = openAIToAnthropic(out, payload.model);
        logRequest(req, res, startedAt, info, 200, anth.usage || null);
        return sendJSON(res, 200, anth);
      }
      if (kind === 'google') {
        logRequest(req, res, startedAt, info, 200, out.usage || null);
        return sendJSON(res, 200, openAIToGoogle(out, payload.model));
      }
      // responses 路径：provider 返回的是 OpenAI chat 形状，
      // 必须再翻成 Responses 对象，否则 Codex 拿到 chat.completion 会解析失败。
      // （漏了这条分支时表现为「返回体字段全不认识」）
      if (kind === 'responses') {
        logRequest(req, res, startedAt, info, 200, out.usage || null);
        return sendJSON(res, 200, openAIToResponse(out, payload.model));
      }
      const usage = out.usage || {};
      logRequest(req, res, startedAt, info, 200, {
        input: usage.prompt_tokens || 0,
        output: usage.completion_tokens || 0,
        total: usage.total_tokens || 0,
      });
      return sendJSON(res, 200, out);
    }

    // ---- 流式：把 provider 回调桥接成等价的上游响应流 ----
    //
    // 三个翻译器的契约是「喂进来一个会吐 `data:` 行的上游响应，往 res 写」。
    // 所以这里只造一个 PassThrough 冒充上游响应，**res 原样传给翻译器**——
    // 它是真的 http.ServerResponse，writeHead/write/end 全都齐备，
    // 比手搓一个鸭子类型的 sink 稳得多（翻译器内部还会挂 'close' 之类的监听）。
    // 这样三套 SSE 状态机（Anthropic 的 block 顺序、Responses 的事件序列、
    // Google 的分片）都能原样复用，不必为直连通道各重写一遍。
    const { PassThrough } = require('stream');
    const shim = new PassThrough();

    // 流式累计正文，供结束时的埋点取 token（OpenAI 路径原本没有任何
    // 落埋点的地方——千问的流式请求因此从不出现在请求日志里）。
    // 只保留尾部窗口：usage 只在最后一两个块里，而流可以活很久。
    let seen = '';
    const TAIL = 32768;
    let logged = false;

    const done = (usage, status, extra) => {
      if (logged) return;
      logged = true;
      // 流式失败时翻译器会**同步**在它的 error 处理里 finish(502)：那次 done
      // 先到并把 logged 置位，外层再传 extra 就永远被丢掉（logRequest 按
      // res._logged 去重）。所以错误先挂到 req 上，让**第一次** done 就能带上。
      let merged = extra;
      if (req._streamError && !(extra && extra.error)) merged = { ...(extra || {}), error: req._streamError };
      let finalStatus = status || 200;
      // 翻译器的 error 路径硬编码 502；真实状态码（如 402）要还原回来，
      // 否则埋点里所有直连通道的失败都是 502，看不出是额度还是上游挂了。
      if (req._streamError && req._streamErrorStatus && finalStatus === 502) finalStatus = req._streamErrorStatus;
      logRequest(req, res, startedAt, info, finalStatus, usage || null, merged);
    };

    // OpenAI 路径专用的延迟响应头。翻译器分支各自会 writeHead，只有
    // OpenAI 分支没有翻译器，需要我们自己发头——且**必须推迟到第一帧**：
    // 上游错误（如 `403 Model is not available`）是在流里才暴露的，若一进来
    // 就 writeHead(200)，等发现是错误时头已发出，改不成 4xx，客户端只能看到
    // 一个空的 200 —— 静默失败，最难排查的那种。
    let writeSSEHead = null;
    // 是否有翻译器负责收尾。翻译器分支失败时会自己发终结事件；
    // OpenAI 分支没有翻译器，失败时只能自己关流（否则客户端永久挂起）。
    let translated = false;

    if (kind === 'anthropic') {
      translated = true;
      translateStreamToAnthropic(shim, res, payload.model, done);
    } else if (kind === 'responses') {
      translated = true;
      translateStreamToResponses(shim, res, payload.model, done);
    } else if (kind === 'google') {
      translated = true;
      translateStreamToGoogle(shim, res, payload.model, done);
    } else {
      // OpenAI 路径：无翻译，把 shim 直接接到 res。
      // pipe 不能漏——翻译器分支是「翻译器读 shim 写 res」，OpenAI 分支没有
      // 翻译器，不 pipe 就无人转发，客户端拿到 0 字节且流永不结束。
      writeSSEHead = () => {
        if (res.headersSent) return;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          ...(res._cors || {}),
        });
      };
      shim.once('data', writeSSEHead);
      shim.pipe(res);
    }

    // 流式等待期的 SSE 保活帧（2026-10-30，对齐官方客户端形态——qoder2api-hub
    // 逆向：官方在上游沉默期间按固定节奏发注释帧）。上游首字实测可长达
    // 40~70 秒（高思考档位 + 长上下文），期间 Codex / Claude Code 或中间代理
    // 会因空闲超时断连。每 5s 写一个 `: ping`——SSE 规范里冒号行是注释（合法
    // no-op），三套翻译器与 OpenAI 直通都按 `data: ` 前缀过滤、天然忽略。
    // OpenAI 分支的头必须推迟到真实首帧（上游错误在流里才暴露，要保住回
    // 4xx 的能力），所以头发出前不写 ping。
    let pingTimer = null;
    if (wantStream) {
      pingTimer = setInterval(() => {
        if (shim.writableEnded || shim.destroyed || res.writableEnded || res.destroyed) {
          clearInterval(pingTimer);
          return;
        }
        if (!res.headersSent) {
          // OpenAI 直通分支（2026-11-06 补）：首帧可能 14~70s 才到（ACP 实测
          // 14~35s、qoder 大上下文 30~70s），此前一条 ping 都发不出——中间
          // 代理的空闲超时照样断连，保活等于没做。改为：send 起跑 5s 仍无
          // 首帧，先发头放开 ping。5s 足够上游的快速错误（排队信封 ~0.5s、
          // 402/403）以 4xx 返回；5s 后失败走 catch 的流内错误帧路径（已
          // 实现），客户端照样能看到原因——静默窗口从 30s+ 压到 ≤10s。
          // 翻译器分支维持原语义：头由翻译器首帧触发，发出前不写。
          if (!translated) {
            if (Date.now() - startedAt >= Number(process.env.DUMATE_PING_QUIET_MS || 5000)) writeSSEHead();
            else return;
          } else return;
        }
        try { shim.write(': ping\n\n'); } catch (e) { clearInterval(pingTimer); }
      }, 5000);
    }

    (async () => {
      try {
        let doneSeen = false;
        await provider.send(payload, (inner) => {
          if (inner === '[DONE]') {
            // 按 OpenAI 规范补发结束标记再关流。千问应用链路本身不发
            // `data: [DONE]`（它用 event:finish 收尾），但 MaaS 会发。
            // 用 doneSeen 去重：重复结束标记会被部分客户端当成两段响应。
            if (doneSeen) return;
            doneSeen = true;
            if (pingTimer) clearInterval(pingTimer);
            writeSSEHead && writeSSEHead();
            shim.write('data: [DONE]\n\n');
            shim.end();
            return;
          }
          // 首帧到达，保活帧使命结束（间隔里的最后一帧是无害的 no-op）
          if (pingTimer) clearInterval(pingTimer);
          // 首字时刻：直连通道的 first_token_ms 全靠这里标，
          // 不标则请求日志里千问的「首字延迟」永远是空
          markFirstToken(res);
          // OpenAI 路径没有翻译器，得在这里自己扫 usage。
          // **必须补上 `data: ` 前缀**：inner 是解信封后的裸 JSON，
          // 而 usageFromSSE 按 `data:` 行扫描——不补前缀就永远扫不到，
          // 流式请求的 token 会一直记成 0。
          seen += `data: ${inner}\n`;
          if (seen.length > TAIL) seen = seen.slice(-TAIL);
          shim.write(`data: ${inner}\n\n`);
        }, { ...providerOpts });
        // traework 的 provider 回调不发 [DONE]（事件流用 event:done 收尾，
        // 已在 readStream 里吃掉），所以这里补一个再关流。
        // **顺序关键**：先补 [DONE]、再 end——直接 end 会让翻译器在
        // 没有收到任何帧的情况下看到流结束，报 upstream stream error。
        if (route.channel === 'traework' || !doneSeen) {
          writeSSEHead && writeSSEHead();
          shim.write('data: [DONE]\n\n');
        }
        shim.end();
        // OpenAI 路径的收尾埋点。翻译器分支各自在 done 里记，
        // 只有这里没有——不补上，千问的流式请求就不进请求日志。
        if (kind === 'openai') done(reqlog.usageFromSSE(seen), 200);
      } catch (e) {
        // 顺序很关键：**先 unpipe 再 end**。
        if (pingTimer) clearInterval(pingTimer);
        // shim 已经 pipe 到 res，若直接 shim.end()，pipe 会把 res 一并结束
        // （发成 200 空响应），等想回 4xx JSON 时头已发出、改不回来了。
        try { shim.unpipe(res); } catch (e2) { /* 未 pipe */ }
        const status = e.statusCode || 502;
        // 先挂到 req 上：翻译器会在下面的 emit('error') 里**同步**收尾并调用
        // done，那时再传 extra 已经晚了（见 done 的注释）。
        req._streamError = e.message;
        req._streamErrorStatus = status;
        // 已经吐过帧了：不能改状态码，也不能直接 res.end()——那会让客户端
        // 收到一个**没有终结事件的流**。Codex 对此报
        // `stream disconnected before completion: stream closed before response.completed`
        // （用户看到「思考很久然后失败」），且因为没收到任何 item 而
        // 记成 0 token 的一轮空转。
        //
        // 正确做法是让**翻译器自己**发它的失败终结事件（Responses 的
        // response.failed、Anthropic 的 message_delta+message_stop），
        // 再把错误透传给翻译器走它的 error 路径。
        //
        // **不能只 emit('error') 就完事**：若翻译器没有 'error' 监听者，
        // Node 会抛未捕获异常打挂进程。所以先补一个空监听兜底，
        // 再 emit——有监听者时它照常收尾，没有时至少不崩。
        if (!res.headersSent) {
          // 首帧前就失败：回正经的 4xx JSON，客户端能看懂
          try { shim.end(); } catch (e2) { /* 已结束 */ }
          // **extra 必须交给 done**：done 内部才调 logRequest，而 logRequest
          // 按 res._logged 去重——先 done 再单独调一次带 error 的 logRequest
          // 会被静默丢掉，于是所有直连通道的错误在埋点里都是 err 为空。
          done(null, status, { error: e.message });
          // P18-2：封套必须跟请求协议走。旧实现固定回 OpenAI 的 {error:{message,type}}，
          // Google 客户端拿不到数字 code / status（会当成不可重试），Anthropic 也少了
          // type:'error'。与 respondDirectError 同源（directErrorResponse 是唯一实现），
          // 顺带把 429 的 Retry-After 一起带上。
          try {
            const out = directErrorResponse(req, status, e.message, e.retryAfterMs);
            safeSendErrorJSON(res, out, sendJSON);
          } catch (e2) { /* 已结束 */ }
          return;
        }
        if (translated) {
          // 已经吐过帧、且有翻译器：把错误交给翻译器收尾，让它发**对应的
          // 失败终结事件**（Responses 的 response.failed、Anthropic 的
          // message_delta+message_stop、Google 的裸关流）。
          // **不能只 emit('error') 就完事**：若翻译器没有 'error' 监听者，
          // Node 会抛未捕获异常打挂进程。先补空监听兜底再 emit。
          try {
            if (shim.listenerCount('error') === 0) shim.on('error', () => { /* 兜底：无监听者时不崩 */ });
            shim.emit('error', e);
          } catch (e2) {
            try { shim.end(); } catch (e3) { /* 已结束 */ }
          }
        } else {
          // OpenAI 路径（无翻译器）：直接把错误帧按 OpenAI 规范写进流再关。
          // 头已发出改不成状态码，但客户端能从这个 error 帧知道失败原因；
          // 不写的话就是裸关闭，客户端只能报「响应未完成」。
          try {
            if (!res.writableEnded && !res.destroyed) {
              res.write(`data: ${JSON.stringify({ error: { message: e.message, type: 'api_error', code: status } })}\n\n`);
              res.write('data: [DONE]\n\n');
            }
          } catch (e2) { /* 写失败不打断收尾 */ }
          try { shim.end(); } catch (e2) { /* 已结束 */ }
          try { if (!res.writableEnded) res.end(); } catch (e2) { /* 已结束 */ }
        }
        // 同上一分支：错误必须交给 done，单独再调 logRequest 会被去重丢掉
        done(null, status, { error: e.message });
      }
    })();
  } catch (e) {
    // 捕获接缝（调研 P1-7 第二半）：**走到这个 catch 说明一个字节都还没写出去**
    // （流式分支自己处理了已发头的情况）。这条路径上的失败都是「分发前」的
    // ——模型不在该通道的能力表里、该区没有账号、provider 没就绪……
    // 它们正好是路由组最该换成员的一类：让调用方（`dispatchDirect`）决定
    // 是换下一个成员还是收尾，所以这里**不写响应**，把错误原样交出去。
    if (ctx && ctx.captureError) { ctx.capturedError = e; return; }
    return respondDirectError(req, res, startedAt, info, e);
  }
}

/**
 * 直连通道失败的统一收尾（从 `handleDirectChannel` 的 catch 抽出来）。
 *
 * 抽出来的理由：路由组换成员失败到底时要重放同一段收尾，两份实现必然漂移
 * ——尤其 `Retry-After` 这种「客户端据此退避」的头，漏一处就是一次盲退避。
 */
function respondDirectError(req, res, startedAt, info, e) {
  const status = (e && e.statusCode) || 502;
  const message = (e && e.message) || 'upstream error';
  // 429 的来源（issue #35）：直连通道的 429 有两种成因——池选号失败（本次没出网，
  // 网关挡的 → 'gateway'）与上游限流翻译（上游回了限流 → 'upstream'）。provider
  // 在构造 429 时已把 `rateLimitSource` 标在错误上，这里透传给封套与埋点。
  const rls = (status === 429 && e && e.rateLimitSource) ? e.rateLimitSource : '';
  logRequest(req, res, startedAt, info, status, null, {
    error: message,
    ...(rls ? { rate_limit_source: rls } : {}),
  });
  // 429 必须带 Retry-After：上游限流时**自己说了要等多久**
  // （retryAfterSeconds / waitTime，见 upstream-errors.throttleRetryMs）。
  // 不带给客户端，它就只能盲退避——退不够会再撞一次限流（加深冷却），
  // 退过头则白白拉长用户等待。Codex / Claude Code 都认这个头。
  // P16-1：封套必须跟请求协议走。旧实现固定回 OpenAI 形状，导致
  //   - Anthropic 路径（/v1/messages）没有 `type:'error'` 与 `error.type`，客户端无法判重试；
  //   - Google 路径（/v1beta）没有数字 `code` 与 `status`，Gemini SDK 无法判可重试。
  // 封套与 Retry-After 都走 protocol-error 的单一实现（与其它上游失败出口同源）。
  // P16-3：headersSent 后 safeSendErrorJSON 只收尾、不再 writeHead（旧代码在这里抛错）。
  const out = directErrorResponse(req, status, message, e && e.retryAfterMs, rls);
  return safeSendErrorJSON(res, out, sendJSON);
}

/**
 * 直连通道 + **路由组的运行时换成员**（调研 P1-7 第二半）。
 *
 * 第一批只做了「分发前按可用性择优」；这里补上「分发时失败也能换」。
 *
 * **只在能证明安全时才换**——判据是 `res.headersSent === false`：
 *   - 走到 `handleDirectChannel` 的外层 catch 意味着**一个字节都没写**，
 *     换成员不会让客户端收到两段拼接内容；
 *   - 一旦已经发过头（翻译器一进来就 `writeHead(200)`），绝不换成员：
 *     客户端会收到第二个 `response.created` / `message_start`，比直接失败更难查。
 *
 * **流式请求目前不换成员**（2026-11-17 实测结论）：在流式分支的
 * 「首帧前失败」处也加过同样接缝，结果整条请求挂死（客户端 120s 超时、
 * 响应 0 字节，伴随 2~5s 的事件循环卡顿）。原因没查清——流式分支在失败前
 * 已经建过 shim 并 pipe 到 res，换成员要重开一条 shim，谁持有 res 的收尾权
 * 说不清。**没查清就不上**：留一条明确的 400 比留一个偶发挂死好。
 * 非流式（`!wantStream`）走同一函数但只经过外层 catch，这条路径已验证可用。
 *
 * 换成员会在尝试链里留 `failover` 判据（`group:<name>→<member>`），
 * 与「选中」「跳过」同一套词汇——不静默换人。
 *
 * @returns {Promise<void>} 响应由内部写（成功或最终失败）
 */
async function dispatchDirect(req, res, payload, route, ctx) {
  const g = route && route.group;
  const members = g && Array.isArray(g.members) ? g.members : null;
  if (!members || members.length <= 1) return handleDirectChannel(req, res, payload, route, ctx);

  let last = null;
  // 从「第一批选中的那个」开始往后试；之前的成员在第一批已经按可用性跳过了
  const from = Math.max(0, (g.index || 1) - 1);
  for (let i = from; i < members.length; i++) {
    let r = route;
    if (i !== from) {
      r = router.resolve(members[i]);
      if (r.error) {
        noteGroupSkip(req, g.name, members[i], r.error);
        continue;
      }
      // P8-A：运行时换成员同样要过 Key 约束；非直连成员不能交给
      // handleDirectChannel（那边按 channel 选 provider，dumate 会兜底成
      // qwenwork——错通道 + 错模型名）。
      if (!r.target || r.target.direct !== true) {
        noteGroupSkip(req, g.name, members[i], '非直连成员，运行时换成员不支持');
        continue;
      }
      if (req._apiKey && !keysvc.keyAllowsTarget(req._apiKey, { model: members[i], channel: r.channel || '' })) {
        noteGroupSkip(req, g.name, members[i], `key_${keysvc.keyTargetReason(req._apiKey, { model: members[i], channel: r.channel || '' })}`);
        continue;
      }
      // **必须把 payload 的模型名也换掉**：入口在分发前已经把 payload.model
      // 写成第一个成员的模型名，provider 读的是 payload.model——只换 route
      // 会让第二次尝试仍然带着旧模型名打上游（实测：换成员后错误还是
      // 「__no_such_model__ 不在模型表中」）。
      if (payload && typeof payload === 'object') payload.model = r.model;
      req._mappedModel = r.model;
      // 跨通道的组：埋点里的通道也要跟着换，否则这条请求会记到上一个通道头上
      if (r.channel && r.channel !== req._channel) req._channel = r.channel;
      // 埋点里的组标签跟着走：仍写 1/N 会让人以为走的还是第一个成员
      req._routeGroup = `${g.name} ${i + 1}/${members.length}`;
      try { if (!res.headersSent) res.setHeader('X-Route-Group', req._routeGroup); } catch (e2) { /* 头已发 */ }
    }
    const c = { ...ctx, captureError: true, capturedError: null };
    await handleDirectChannel(req, res, payload, r, c);
    if (!c.capturedError) return;                 // 成功，或已在内部写成响应
    const e = c.capturedError;
    if (res.headersSent || res.writableEnded) {
      // 已经吐过东西：不能换，按普通失败收尾（这时响应通常已经写完，
      // respondDirectError 里的 sendJSON 会因为 headersSent 抛错——由它内部吞）
      return respondDirectError(req, res, ctx.startedAt, ctx.info, e);
    }
    last = e;
    if (i + 1 < members.length) {
      try {
        if (req._attempts) {
          req._attempts.add({ outcome: 'failover', reason: `group:${g.name}→${members[i + 1]}（第 ${i + 2}/${members.length} 个；前一个失败：${String(e.message).slice(0, 60)}）` });
        }
      } catch (e2) { /* 埋点失败不影响请求 */ }
    }
  }
  return respondDirectError(req, res, ctx.startedAt, ctx.info, last || new Error('route group exhausted'));
}

/** 组成员在运行时解析失败/不可用时的跳过判据（与第一批的 skip 同一套词汇） */
function noteGroupSkip(req, name, member, reason) {
  try {
    if (req._attempts) req._attempts.add({ outcome: 'skip', reason: `group:${name} 跳过 ${member}: ${String(reason || '').slice(0, 60)}` });
  } catch (e) { /* 埋点失败不影响请求 */ }
}

// Forward request to DuMate upstream
//
// callback 只允许被调用一次：上游 socket 出错（含客户端主动 destroy）时
// Node 会同时触发 error 与后续事件，重复调用会让响应被写两次、
// 客户端永久挂在半开的流上（表现为「输出突然停止」）。
const UPSTREAM_TIMEOUT_MS = intEnv('DUMATE_UPSTREAM_TIMEOUT_MS', 600000, { min: 1 });
// P22-2：客户端中途断开后「继续把上游读干净」的上限。读干净是为了拿到真实
// usage（上游已经按它扣过费，额度桶不能漏这一发）；但半开的上游不该被挂到
// 600s 的上游超时上，到点 destroy 会走既有的 aborted/error 收尾。
const CLIENT_GONE_DRAIN_MS = intEnv('DUMATE_CLIENT_GONE_DRAIN_MS', 60000, { min: 1000 });

function forwardToUpstream(portOrTarget, path, method, headers, body, callback) {
  let settled = false;
  const once = (arg) => { if (!settled) { settled = true; callback(arg); } };

  // 两种调用形态：
  //   forwardToUpstream(8980, ...)                 ← 老签名，等价于搭子 target
  //   forwardToUpstream({host,port,basePath,...})  ← 路由后的 target
  // 保留老签名是因为外部调用点都按数字端口写，改签名会波及
  // 到不该动的代码。归一化放在这里，调用方不用关心。
  const t = (typeof portOrTarget === 'object' && portOrTarget !== null)
    ? portOrTarget
    : { host: '127.0.0.1', port: portOrTarget, basePath: '/api/qianfanproxy/v1', authHeader: 'Bearer nokey' };
  const basePath = t.basePath || '/api/qianfanproxy/v1';

  const options = {
    host: t.host || '127.0.0.1',
    port: t.port,
    path: `${basePath}${path}`,
    method: method,
    timeout: UPSTREAM_TIMEOUT_MS,
    headers: {
      'Content-Type': 'application/json',
      // 千问通道要带它自己那把 Key；搭子是固定的 Bearer nokey。
      // authHeader 为 null 说明 key 文件缺失，此时不塞 Authorization，
      // 让上游回 401 —— 比在这里伪造一个空 Bearer 更容易定位。
      ...(t.authHeader ? { 'Authorization': t.authHeader } : {}),
      ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {})
    }
  };

  const req = http.request(options, (upstreamRes) => {
    // 上游响应中途断开时，把中断交给下游 handler 收尾（各 handler 都监听了
    // 'error' 或 'end'）。这里不能吞掉，否则客户端会挂在半开的流上。
    upstreamRes.on('error', () => {});
    once(upstreamRes);
  });

  req.on('error', (err) => {
    once({
      fakeResponse: true,
      statusCode: 502,
      headers: { 'Content-Type': 'application/json' },
      write: () => {},
      end: () => {}
    });
  });
  req.on('timeout', () => {
    req.destroy(new Error('upstream timeout after ' + UPSTREAM_TIMEOUT_MS + 'ms'));
  });
  if (body) req.write(body);
  req.end();
  return req;
}

/**
 * 与 forwardToUpstream 同签名，但桌面链路不可用时自动回落到网页凭证池。
 *
 * 只在**搭子通道**用（调用点自己判断 target.id）。
 *
 * **网页链路不是「缩水版」。** 早先这里写着「桌面链路独有 responses /
 * count_tokens / 前缀分流」，那是错的：回落把网页池包成伪上游响应，四个协议
 * 处理器原样复用，`responses`、`count_tokens`、前缀分流在网页链路上全部可用
 * （2026-10-14 实测）。真正缺 `responses` 的是 9084 那个独立网关
 * （`web-gateway.js`），两者别混为一谈。
 *
 * 凭证来源默认就是网页池（`router.dumateSource()`），桌面链路要显式
 * `DUMATE_DUMATE_SOURCE=auto` 才参与；本函数的回落分支于是成了那条路上的兜底。
 *
 * 回落时机严格限定为「还没交给回调」：后端连不上（fakeResponse）或回了
 * 4xx/5xx（凭证过期时后端以错误码回应）。一旦回调拿到响应开始写下游，
 * 就不再换链路——半截响应 + 换链路重来会让客户端收到两段拼接的内容。
 */
function forwardWithFallback(portOrTarget, path, method, headers, body, clientReq, callback) {
  const t = (typeof portOrTarget === 'object' && portOrTarget !== null)
    ? portOrTarget : null;
  // P21-1：**整段等待期**的 1xx 保活。这条路上首帧前的静默可能极长——桌面链路
  // 连不上（探测窗口）→ 回落网页凭证池 → 池里长思考/多账号轮换 → 上游首字节，
  // 期间一个字节都不写（回调要等 ready 才被调用）。客户端与中间代理按空闲超时
  // 断连时，网关连头都还没发，客户端只看到「空连接」。
  // P21 只在请求体声明 stream 时起，理由是「非流式客户端对 1xx 的兼容性不值得赌」。
  // P22-1 用实测把这条取舍改了一半：非流式同样整包等待，历史账本里有真实样本
  // ms=50641 / first_token_ms=50640（50.6 秒零字节），远超常见的 30–60s 头超时。
  // 于是非流式也补，但走 startDeferredInfoKeepalive 的**延迟窗口**（默认 3s）：
  // 快请求（实测 p50 1.4s / p90 3.7s）在窗口内就返回、一个 1xx 都不发，兼容性面
  // 收窄到「本来就要被超时掐断的那一小截」。
  // P38（2026-12-28）：python 栈把 102 当最终响应的风险胜过保活收益，owner 拍板
  // 非流式默认关——未显式设 DUMATE_INFO_KEEPALIVE_NONSTREAM=1|on|true|yes 时
  // startDeferredInfoKeepalive 返回 no-op 句柄，这里调用方式不变。
  // 自停由 startInfoKeepalive 内部判（headersSent / 连接已收 / HTTP/1.0），
  // 所以这里不必在每一条 callback 分支里收尾。
  if (clientReq && clientReq._res) {
    let wantsStream = false;
    try { wantsStream = !!(JSON.parse(body) || {}).stream; } catch (e) { wantsStream = false; }
    if (wantsStream) startInfoKeepalive(clientReq._res);
    else startDeferredInfoKeepalive(clientReq._res);
  }
  const isDumate = !t || t.id === 'dumate';

  const useWebFallback = (parsedBody) => {
    const { emitter, done, ready, flush } = webFallback.callWebPool(parsedBody, {
      // P8-C：账号白名单随请求下传到池
      ...(clientReq && clientReq._apiKey ? { key: clientReq._apiKey } : {}),
      // 账号在池子选中时就回填（早于流结束），供埋点记录「实际用了哪个」。
      // 多账号轮询下只有池子知道，在埋点处猜必然是错的。
      onAccount: (name) => { if (name && clientReq) clientReq._upstreamAccount = String(name); },
      // 云端网关回传的真实后端模型（响应头 X-Dumate-Gw-Realmodel），
      // 响应头一到就回填，赶在埋点落笔之前
      onRealModel: (m) => { if (m && clientReq) clientReq._realModel = String(m); },
      // P33：上游限流余量（x-ratelimit-*）。fallback-web 只在**流式**响应头
      // 里发现它们时才回调；这里原样挂到 req 上，logRequest 按需展开成字段。
      // 读数含义见 src/ratelimit.js 头注释（节点共享桶，不是账号配额）。
      onRateLimit: (rl) => { if (rl && clientReq) clientReq._upstreamRateLimit = rl; },
      // P1-1 会话归并：本仓跨协议稳定的 session_key（只读 hash 短键）送上游；
      // 仅 official 形状使用（web 形状忽略）。进站自带 x-dumate-session-id 优先。
      ...(clientReq && clientReq._sessionKey ? { sessionKey: clientReq._sessionKey } : {}),
      ...(clientReq && clientReq.headers && clientReq.headers['x-dumate-session-id']
        ? { clientSessionId: String(clientReq.headers['x-dumate-session-id']) } : {}),
    });
    // 标记这次走了回落——埋点与界面据此区分「用的是哪套凭证」
    if (clientReq) clientReq._credentialSource = 'web';
    // 状态码定下来再交出去：调用方拿到就 writeHead，
    // 晚一步失败就会被翻成「HTTP 200 + 空响应」
    ready.then(() => { callback(emitter); flush(); });
    return done;
  };

  const tryWebFallback = (why) => {
    if (!isDumate || !webFallback.available()) return false;
    let parsed;
    try { parsed = JSON.parse(body); } catch (e) { return false; }
    log(why === 'forced'
      ? '搭子凭证来源：网页池（桌面链路不参与），直接走网页凭证'
      : '桌面链路不可用，回落到网页凭证池');
    useWebFallback(parsed);
    return true;
  };

  // 只用网页凭证（**默认**）：跳过整个桌面链路（含端口探测与 PowerShell 查询）。
  // 池子可不可用由路由层（router.availability）先判，那里会给出明确原因。
  if (isDumate && router.dumateSource() === 'web') {
    if (tryWebFallback('forced')) return null;
    // 竞态：availability 通过之后池子变空。如实报 502，**不静默退回桌面链路**
    // ——用户明确要求走 web，偷偷换凭证来源等于瞒着他。
    callback({ fakeResponse: true, statusCode: 502, headers: {}, write() {}, end() {} });
    return null;
  }

  // 发现端口覆盖 / 回落。
  // 原 `!t.port` 分支走不到（router 的 defaultPort=8980 恒有值），真正的
  // 修复是转发前用启动时 discoverPort() 得到的 upstreamPort 覆盖 target.port
  // ——只在 desktop(auto) 来源、且没有显式 DUMATE_UPSTREAM_PORT 时覆盖。
  // 覆盖后仍走 startForward 的单一回落路径：连不上/4xx 时回落网页池，
  // 不会像 issue 评论里的补丁那样「回落成功却把请求挂住 / 硬回 502」。
  // 每次请求零额外探测；端口变化由 30 秒缓存窗口失效后的 ECONNREFUSED →
  // 回落兜底，下一次请求再重新发现。
  let forwardTarget = portOrTarget;
  if (isDumate && t && t.id === 'dumate' && router.dumateSource() !== 'web') {
    forwardTarget = { ...t, port: dumateTargetPort(t) };
  }

  return startForward(forwardTarget);

  function startForward(targetOrPort) {
    return forwardToUpstream(targetOrPort, path, method, headers, body, (upstreamRes) => {
      // 后端在跑但连不上（进程刚挂 / 端口被占），或它回了错误码（凭证过期）
      const dead = upstreamRes.fakeResponse;
      const badStatus = !dead && (!upstreamRes.statusCode || upstreamRes.statusCode >= 400);
      if (dead || badStatus) {
        if (tryWebFallback()) {
          if (!dead && upstreamRes.resume) upstreamRes.resume();  // 把失败的上游读干净
          return;
        }
      }
      // P33：桌面链路的上游限流余量（x-ratelimit-*）。只认流式响应——
      // P31 实测非流式一个都不带，用 content-type 把「非流式不产生这四个字段」
      // 变成结构性保证，而不是指望上游永远不带。网页链路由 fallback-web 采集。
      if (clientReq && upstreamRes && upstreamRes.headers
          && /text\/event-stream/i.test(String(upstreamRes.headers['content-type'] || ''))) {
        const rl = ratelimit.pick(upstreamRes.headers);
        if (rl) clientReq._upstreamRateLimit = rl;
      }
      callback(upstreamRes);
    });
  }
}

// 请求体上限与「超限先回 413 再限时排空」（审计 P1-1a + 调研 P1-7，hub #799）。
// 实现搬到 src/body-limit.js：那边是纯流逻辑、可离线测；这里只留一句转发。
//   默认 32MB（聊天请求带 base64 图片也有富余），`DUMATE_MAX_BODY_MB` 可调；
//   **超限当场 resolve(null)**，handler 立刻回 413，后台只排空 `DUMATE_BODY_DRAIN_MS`
//   （默认 5s）——原来的「读完才回」会让大包上传中的 RST 把 413 吞掉，客户端
//   当成瞬态错误重试/换号重放（Qoder 那条 RST → 整池熔断的同源坑）。
const bodyLimit = require('./body-limit');
const MAX_BODY_BYTES = bodyLimit.maxBodyBytes();

function readBody(req) {
  return bodyLimit.readBody(req, { maxBytes: MAX_BODY_BYTES });
}

// Buffer 版请求体读取（批次九）：ASR 的 multipart 是**二进制**，readBody 的
// utf8 字符串路径会把跨 chunk 的多字节序列打碎（音频字节损坏）。语义复刻
// body-limit：超限当场 resolve(null) + 后台限时排空，读与写分离。
function readBodyBuffer(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let drainTimer = null;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      if (drainTimer) clearTimeout(drainTimer);
      resolve(v);
    };
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > maxBytes) {
        req._bodyTooLarge = true;
        req._bodyBytesRead = size; // P14-2：413 前的等待预算要用（见 body-limit.tooLargeWaitMs）
        chunks.length = 0;
        finish(null);
        try { req.resume(); } catch (e) { /* 已结束 */ }
        const drainFor = bodyLimit.drainMs();
        if (drainFor > 0) {
          drainTimer = setTimeout(() => { try { req.destroy(); } catch (e) { /* 已销毁 */ } }, drainFor);
          if (drainTimer.unref) drainTimer.unref();
        } else {
          try { req.destroy(); } catch (e) { /* 已销毁 */ }
        }
        return;
      }
      chunks.push(c);
    });
    // P15-1：同 readBody，请求正常收尾后清掉后台排空计时器
    const clearDrain = () => { if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; } };
    req.on('end', () => { clearDrain(); finish(Buffer.concat(chunks)); });
    req.on('error', () => { clearDrain(); finish(Buffer.concat(chunks)); });
  });
}

// 请求体超限的统一出口。各端点正常错误形状不同，但 413 极少触发，
// 统一 OpenAI 形状即可（客户端只看状态码）。
// **多带 `Connection: close`**：超限时我们并不保证把上传读完（只排空很短一段），
// 长连接继续复用会让下一请求落在半截的流上；显式关闭最省事也最诚实。
async function sendBodyTooLarge(res, req, path) {
  // P15-1：**先补回请求对象与路径**——res.req 是 Node 自带的关联 IncomingMessage，
  // 漏传 req 的调用方（P14-2 只改了函数体，多个 sendBodyTooLarge(res) 调用点没传 req）
  // 会让 waitForTooLargeDrain(undefined) 立刻放行，等于回到「不等排空就 413 + 关连接」，
  // 客户端拿到 ECONNRESET 而不是 413。这里双保险：调用点全部显式传 req，函数内再兜底。
  if (!req && res && res.req) req = res.req;
  if (!path && req && req.url) path = String(req.url).split('?')[0];
  // P14-2：不再用固定 100ms —— 按 Content-Length 剩余量给预算（剩得少就等它推完，
  // 否则关连接时入站缓冲还有未读字节，内核 RST 会把 413 吞掉变 ECONNRESET）
  await bodyLimit.waitForTooLargeDrain(req);
  const message = 'Request body too large';
  if (req && path && wantsAnthropicErrorShape(req, path)) {
    return sendJSON(res, 413, {
      type: 'error',
      error: { type: anthErrorType(413, message), message },
    }, { Connection: 'close' });
  }
  if (isGooglePath(path)) {
    return sendJSON(res, 413, googleErrorBody(413, message), { Connection: 'close' });
  }
  return sendJSON(res, 413, { error: { message, type: 'invalid_request_error' } },
    { Connection: 'close' });
}

// 入站 JSON 统一解析（P1-2）：实现在 src/inbound-json.js（9080/9084 共用）。
const { parseJsonBody, invalidJsonMessage } = require('./inbound-json');
const { validateAnthropicBody, validateOpenAIBody, validateResponsesBody, validateGoogleBody } = require('./inbound-shape');

// 非流式上游响应的累积上限（审计 P1-1b）：上游半信任，流量不可控，
// 无限 `data += c` 等于把上游（或中间人）的输出全部吃进内存。
// 默认 64MB，DUMATE_MAX_UPSTREAM_MB 可调。超限后停止累积、继续读干净，
// 由调用方回 502。
const MAX_UPSTREAM_BYTES = bodyLimit.maxUpstreamBytes();

function sendUpstreamTooLarge(res, req, path) {
  const message = 'Upstream response too large';
  if (req && path && wantsAnthropicErrorShape(req, path)) {
    return sendJSON(res, 502, { type: 'error', error: { type: anthErrorType(502, message), message } });
  }
  if (isGooglePath(path)) return sendJSON(res, 502, googleErrorBody(502, message));
  return sendJSON(res, 502, { error: { message, type: 'api_error' } });
}

// 收全上游响应体后回调一次。end / aborted / error 三路都以同一入口收尾，
// 避免上游中途断开时下游永远等不到回调（「输出停止」类故障的根因之一）。
// 超限时 onComplete 收到 null（不是超长字符串）——调用方按「上游响应异常」处理。
function collectAndFinish(upstreamRes, onComplete, maxBytes = MAX_UPSTREAM_BYTES) {
  let data = '';
  let over = false;
  let done = false;
  const finish = () => { if (!done) { done = true; onComplete(over ? null : data); } };
  upstreamRes.on('data', (c) => {
    if (over) return;
    data += c;
    if (data.length > maxBytes) {
      over = true;
      data = '';
    }
  });
  upstreamRes.on('end', finish);
  upstreamRes.on('aborted', finish);
  upstreamRes.on('error', finish);
}

function sendJSON(res, statusCode, data, extraHeaders) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    ...(res._cors || {}),
    ...(extraHeaders || {}),
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

/**
 * 搭子路径的会话键（2026-12-16）。
 *
 * 为什么单独写而不是复用 provider 的回调：`onSessionKey` 随 `providerOpts` 只进
 * `dispatchDirect`，而搭子走 `forwardWithFallback` 直接转发、从不进 provider，
 * 于是四条通道里只有三条落得到键。实测后果是请求日志 76% 的行 session_key 为空，
 * 「按会话分组看这条会话为什么换号」这个界面在搭子（主力通道）上等于没数据。
 *
 * 键的推导刻意走 `sessionKeyOf` 同一个函数、同一份已翻译的 OpenAI 形状 payload——
 * 口径必须与粘性选号一致，否则日志里的「同一个会话」与选号眼里的不是同一个。
 * 这里**只算不上 sticky**：搭子的选号在 web-pool，粘性绑定不归本函数管，
 * 写进来只会造出一个没人读的绑定表条目。
 *
 * 埋点失败绝不影响转发：整段吞异常，算不出就留空。
 */
function noteSessionKey(req, payload) {
  if (req._sessionKey) return; // 显式键由调用方全权管理，不覆盖
  try {
    const key = require('./channel-pool').sessionKeyOf(payload);
    if (key) req._sessionKey = String(key).slice(0, 40);
  } catch (e) { /* 埋点失败不影响请求 */ }
}

// 埋点辅助：把一次请求的结局写进 requests.jsonl。
// 用 res 上的标记保证同一次请求只记一行——流式路径会同时挂 end/error/aborted
// 三个收尾点，不挡一下就会记出重复条目。
function logRequest(req, res, startedAt, info, status, usage, extra) {
  if (res._logged) return;
  res._logged = true;
  // P21-2：客户端主动中断的生命周期是「上游还在跑、下游已经走了」，流式翻译器
  // 收尾时会带着 200 来记一行。口径定为**单列**（499 + client_cancelled）：
  // 不进成功、也不进失败（客户端取消不是网关失败），计费仍按上游真实 usage。
  // 只改写「原本会被记成成功」的；已经是 4xx/5xx 的保持原样（失败原因更具体）。
  if (req._clientGone && !(Number(status) >= 400)) {
    status = 499;
    extra = { ...(extra || {}), error: 'client_cancelled' };
  }
  const u = usage || { input: 0, output: 0, total: 0 };
  const h = req.headers || {};
  const ts = Date.now();
  // req_id 优先取请求上已生成的（千问直连通道要把它传给积分归因，
  // 两边必须用同一个 id 才能配对），没有则现生成一个
  const reqId = req._reqId || reqlog.newReqId();
  req._reqId = reqId;
  reqlog.record({
    ts,
    req_id: reqId,
    ms: Date.now() - startedAt,
    // 首字延迟：从收到请求到上游吐出第一个字节。总耗时无法反映这一点——
    // 一个 30 秒的请求可能 0.5 秒就出字、也可能 20 秒才出字，
    // 后者才是用户感知到的「卡」。
    first_token_ms: res._firstTokenAt ? res._firstTokenAt - startedAt : null,
    path: req._logPath || '',
    // 通道：区分请求走的是搭子还是千问办公。不加这个字段，两侧的首字延迟
    // 会混在同一个均值里（千问首帧实测 6.7s，搭子不是），且无法归因。
    channel: req._channel || 'dumate',
    // 这条请求实际用的是哪套凭证。搭子有两条链路（桌面 / 网页回落），
    // 不记这个的话，排查「为什么这次走的账号不是桌面那个」时无从判断。
    // 只有真的回落了才有值，桌面链路不带这个字段。
    credential_source: req._credentialSource || '',
    // 思考档位的来源（2026-11-16 P0-4）：client=客户端给的 / default=网关默认档 /
    // 空=没档位。不记这个的话，「为什么这个模型今天思考变长了」无从回答。
    reasoning_source: req._reasoning ? req._reasoning.source : '',
    reasoning_requested: req._reasoning ? req._reasoning.requested : '',
    reasoning_effective: req._reasoning ? req._reasoning.effective : '',
    // 尝试链（2026-11-16 P1-5）：把「为什么是这个号 / 为什么跳过 / 为什么失败」
    // 变成可读的时间轴。只记判据，不记请求体与响应体。
    ...(req._attempts ? req._attempts.json() : {}),
    // 内联图片体量（P1-6）：count=全部图 part / inline=其中的 data URI 张数。
    // 不记这组数，「要不要压缩、压到多少」只能靠猜；external 是外链图，
    // 大小在上游手里，我们不假装量得出来（不计入 bytes）。
    image_count: req._imageStats ? req._imageStats.count : 0,
    image_inline: req._imageStats ? req._imageStats.dataCount : 0,
    image_bytes: req._imageStats ? req._imageStats.bytes : 0,
    image_max_bytes: req._imageStats ? req._imageStats.maxBytes : 0,
    image_format: req._imageStats ? req._imageStats.topFormat : '',
    // 压缩（P1-6b）：缩了几张、缩之前多大。没有这两个字段时「图变小了」
    // 这件事在日志里是不可见的，而它直接改变了客户端看到的请求体。
    image_compressed: req._imageCompressed ? req._imageCompressed.length : 0,
    image_cached: req._imageCached || 0,
    image_bytes_before: req._imageBytesBefore || 0,
    image_skip: req._imageSkipped ? req._imageSkipped.join(',') : '',
    // 路由组（P1-7）：命中的组与成员序号。空 = 这条请求没走组。
    route_group: req._routeGroup || '',
    // 会话粘性键（P2-11）：同一条会话的所有请求共享这个值，换号时前后行能对上。
    // 空 = 这条请求不粘（取不到首条 user / 显式键未给）。**四条通道都会落键**：
    // 直连通道由 provider 的 onSessionKey 回传，搭子由 noteSessionKey 在转发点算
    // （2026-12-16 前搭子路径恒空，占日志七成的行没有键，按会话分组等于没数据）。
    session_key: req._sessionKey || '',
    model: info.model || '',
    // 映射后的模型：客户端发来的名字经 modelmap 转换后实际打给上游的值。
    // 排查「为什么 glm-5 变成了 model-text」这类问题时要看它。
    mapped_model: req._mappedModel || '',
    // 上游真实执行的模型（网页链路云端网关回传 X-Dumate-Gw-Realmodel）。
    // 上游会按请求模型静默改路由（glm-5 预置展示 GLM-5.2），不记这个
    // 就只能靠猜。桌面链路拿不到这个头，如实留空。
    real_model: req._realModel || '',
    // 上游限流余量（P33，2026-12-27）：流式响应头 `x-ratelimit-*` **原样**落盘。
    // 由转发点按需填充（req._upstreamRateLimit），**有则记、无则无**——头不存在时
    // 这里一个键都不会多出来，不造 0 / -1；脏值也照记（不纠偏）。
    // 读数语义见 src/ratelimit.js 头注释：上游节点/共享桶的余量，**不是单账号配额**，
    // 观测用，任何限流判断都不该读它。
    ...(req._upstreamRateLimit || {}),
    // 上游真实模型的指纹（P1-3，Qoder 的 system_fingerprint）。与 real_model
    // 是两个来源：后者是 HTTP 头回显（只有搭子云端有），前者是响应帧。
    // 拿不到如实留空——不拿请求的模型名冒充「上游确认了」。
    upstream_fingerprint: req._upstreamFingerprint || '',
    stream: !!info.stream,
    messages: info.messages || 0,
    status: status || 0,
    input_tokens: u.input || 0,
    output_tokens: u.output || 0,
    total_tokens: u.total || 0,
    // 缓存命中与「上游是否回报了缓存字段」（hub v1.7.22 的 cached_reported
    // 口径）：reported=false 时 cached 恒 0 是「未知」，不是「确认零命中」——
    // 全价请求统计（usage-agg）只认前者，把没回报的算成零命中会虚增全价占比。
    cached_tokens: u.cached || 0,
    cached_reported: !!u.cachedReported,
    // 缓存写入（P2-13）：Anthropic 系的第三段。命中率分母要由它剔掉写入。
    cache_creation_tokens: u.creation || 0,
    cache_creation_reported: !!u.creationReported,
    // 官方逐请求积分（P1-6，R2 两本账）：上游 usage 帧带了 credit 就记。
    // **credit_reported=false 或 credit=0 是「这条记录没带」= 不知道，不是免费**——
    // 官方账本侧只累加有值的行，绝不拿 0 补。
    credit: u.credit != null ? u.credit : null,
    credit_reported: !!u.creditReported,
    // 计量口径（2026-11-06）：qwen-acp 的会话帧不带 token 计量（tokens 恒 0），
    // 扣费真实发生（三池差值实证）但逐笔金额网关侧拿不到——差值法每请求要
    // 多 2 次上游调用，不值得。标 wallet-delta 让界面显示「无计量」，
    // 否则 0 token 会被读成「没花钱」。
    metering: /^qwen-acp\//.test(info.model || '') ? 'wallet-delta' : '',
    ip: reqlog.clientIP(req),
    // 客户端标识：区分 Codex / Claude Code / 其它调用方，排查兼容问题时最先看这个
    ua: String(h['user-agent'] || '').slice(0, 200),
    // 记 id 而不是名字：名字可改，改名后按名字聚合的历史会全部对不上号。
    // 名称另存一份，便于日志直接可读。
    key_id: (req._apiKey && req._apiKey.id) || 0,
    // 子 Key 的父 id（2026-11-08）：reqlog.record 据此把 token 同时计入父
    // Key 的配额桶（家庭配额）。0 = 独立 Key
    key_parent_id: (req._apiKey && req._apiKey.parent_id) || 0,
    key: (req._apiKey && req._apiKey.name) || '',
    // 这条请求实际用了哪个上游账号。**权威来源是 provider 上报的**
    // （req._upstreamAccount，多账号轮询下「实际用的那个」只有它知道）；
    // provider 没报时按通道读当前凭证兜底。都没有就留空——
    // 界面显示「—」，而不是编一个名字。
    account: req._upstreamAccount || require('./upstream-account').fallback(req._channel || 'dumate'),
    // 账号 id（2026-11-08，护栏聚合键）：显示名可改可重名，按它算每日用量会串账。
    // provider 没上报 id 时留 null——护栏对 null 不做判断（不知道是谁就不拦）。
    account_id: req._upstreamAccountId ?? null,
    // 区域（2026-11-03 国际版）：traework/qoder 的直连请求随账号记录
    // cn/intl，请求日志与用量据此拆分。搭子/千问纯国内，不记（空串）。
    region: req._upstreamRegion || '',
    // 对话链路（2026-11-06）：traework 的 utils_chat / remote / solo——同一
    // 通道三条链路的上游端点、计费口径、能力都不同，排障先看这个。
    // 其他通道不上报，留空。
    link: req._link || '',
    ...(extra || {}),
  });

  // 余额游标：请求结束后记一次余额，与上一次的差值就是这条请求的实际扣费。
  // 上游账单归因不可靠（实测同一请求时间窗内有 1~3 条候选，无法唯一对应），
  // 所以改用实测余额差。不 await——采集在响应发出后进行，不占请求延迟。
  //
  // **只对搭子通道记**：这条游标读的是搭子账号的余额（桌面 8980 或网页凭证），
  // 直连通道（千问 / TRAE）的账在各自的池子里。早期无条件记录，导致
  // 搭子余额的差值被贴到直连通道的日志行上——界面上表现为 TRAE 请求
  // 显示 +1099.19 这种既不是它消耗、也无法解释的数字。
  const ch = req._channel || 'dumate';
  // 账号取自**权威来源**：`req._upstreamAccount` 由通道在选中账号时回填
  // （网页池多账号轮询下只有它知道实际用了哪个），`extra.account` 是翻译器
  // 回调带回来的，两条都要认。
  //
  // 这里曾经只读 `extra.account`，而网页回落只写 `req._upstreamAccount`，
  // 于是每条网页请求都拿空账号去走 `balanceDesktop()`：白跑一次 PowerShell
  // 探测（实测 1.3~2s），且游标一条都落不下来——`points_delta` 在全部
  // `dumate/web` 行上都是空的。别改回去。
  const cursorAccount = req._upstreamAccount || (extra && extra.account) || '';
  if (ch === 'dumate' && status && status < 500
      && (u.input || u.output || cursorAccount)) {
    pointsCursor.capture(ts, cursorAccount);
  }
}

/**
 * 路由闸门拒绝也要落日志（2026-11-16 P1-5）。
 *
 * 原来这四个分支直接 `sendJSON(503)` 就返回了：请求日志里**一条都没有**，
 * 于是「为什么这次 503」在管理端查不到（本轮冒烟就是这样：`requests.jsonl`
 * 里连行都没有）。现在记一行 + 一条 `gate:` 尝试链，原因与原响应文案同源。
 *
 * 注意 `res._logged` 由 logRequest 置位，后续真正的处理路径不会重复记。
 */
function logGateReject(req, res, startedAt, info, status, channel, reason) {
  try {
    if (!req._attempts) req._attempts = attemptsMod.create({ t0: startedAt || Date.now(), limit: 8 });
    req._attempts.add({ outcome: 'skip', reason: `gate: ${String(reason || '').slice(0, 90)}` });
    if (channel && !req._channel) req._channel = channel;
    logRequest(req, res, startedAt || Date.now(), info || {}, status, null);
  } catch (e) { /* 埋点失败绝不影响响应 */ }
}

/**
 * 路由组事实（调研 P1-7 第一批）：命中哪个组、用的是第几个成员、跳过了谁。
 *
 * 三条出口都写，因为它们回答的是不同人的问题：
 *   - 客户端：`X-Route-Group`（头已发就跳过——与 X-Trae-Failover 同一纪律）
 *   - 排查的人：尝试链（skip / failover 两条判据，最直观）
 *   - 统计：请求日志的 `route_group` 字段（能按组聚合）
 *
 * 埋点失败一律吞掉：路由组是锦上添花的能力，不能因为它把请求打挂。
 */
function noteRouteGroup(req, res, route) {
  const g = route && route.group;
  if (!g) return;
  const label = `${g.name} ${g.index}/${g.total}`;
  req._routeGroup = label;
  try {
    if (!req._attempts) req._attempts = attemptsMod.create({ t0: Date.now(), limit: 8 });
    for (const sk of g.skipped || []) {
      req._attempts.add({ outcome: 'skip', reason: `group:${g.name} 跳过 ${sk.member}: ${sk.reason}` });
    }
    if (g.index > 0) {
      req._attempts.add({ outcome: 'failover', reason: `group:${g.name}→${g.member}（第 ${g.index}/${g.total} 个）` });
    }
  } catch (e) { /* 埋点失败不影响请求 */ }
  try {
    if (!res.headersSent) res.setHeader('X-Route-Group', label);
  } catch (e) { /* 头发不出去不影响请求 */ }
}

/**
 * 内联图片上限（调研 P1-6 第一批：观测 + 守门，不做压缩）。
 *
 * 为什么放在「翻译之后、分流之前」：四个协议入口到这一步 payload 都已是
 * OpenAI 形状（图像统一成 image_url part），扫描只有一份实现。放在各协议
 * 入口之前就得为 Anthropic 的 source.data / Google 的 inlineData 各写一遍。
 *
 * 三条纪律：
 *   - **默认不限**（上限 0）：没有实测依据的阈值只会挡住能用的场景。
 *   - 统计**总是**记（`req._imageStats`），超限与否都能在请求日志里看到
 *     「这次带了几个图、多大」——不谈压缩，先有数。
 *   - 扫描/判定抛错**不阻断请求**：守门是附加能力，故障不能变成 503。
 *
 * @returns {boolean} true = 已回 413，调用方必须 return
 */
/**
 * 搭子出站请求的纯正向修形（P0-3 / P0-4）：
 *   · 严格网关需要的 tools schema / arguments / 消息 name 128 上限；
 *   · 远程 http(s) 图片内联为 data URI（失败保留原 URL）。
 * 只对 needsModelMap（搭子）路径调用；任何一步失败都保留原请求，不影响转发。
 */
async function fixDumateOutbound(req, payload, route) {
  if (!route || !route.target || !route.target.needsModelMap) return;
  try { require('./dumate-body-fix').apply(payload); } catch (e) { /* 修形失败保留原 body */ }
  try {
    const slim = require('./body-slim');
    if (slim.enabled()) {
      const r = slim.apply(payload);
      if (r.changed && req) req._bodySlimRemoved = r.removed;
    }
  } catch (e) { /* 去重失败保留原 body */ }
  try { await require('./image-inline').inlinePayloadImages(payload, {}); } catch (e) { /* 下载失败保留原 URL */ }
}

function enforceImageBudget(req, res, payload, ctx) {
  let verdict = null;
  // 压缩（默认关，P1-6 第二批）：超长边的内联 PNG 就地缩小重编码。
  // 放在判定之前——压完可能就不超限了，那这条请求就该正常走，而不是被拒。
  // 结果按原图指纹缓存（会话历史每轮都重发同一张图，没有缓存等于每轮重算）。
  let squeezed = null;
  try { squeezed = imageBudget.compressPayload(payload); } catch (e) { squeezed = null; }
  if (squeezed && squeezed.changed) {
    req._imageCompressed = squeezed.items;
    // 缓存命中也要单独记：`image_compressed=0 且字节数变小` 只有这一种解释，
    // 混在一起会让「压缩到底有没有发生」在日志里无法判断
    req._imageCached = squeezed.cacheHits;
    req._imageBytesBefore = squeezed.bytesBefore;
  } else if (squeezed && squeezed.bytesBefore) {
    // 未压缩但量到了：记下来，「为什么不缩」在日志里也查得到
    req._imageBytesBefore = squeezed.bytesBefore;
    if (squeezed.skipped.length) req._imageSkipped = squeezed.skipped.map((x) => x.reason);
  }
  try { verdict = imageBudget.apply(payload); } catch (e) { return false; }
  req._imageStats = verdict.stats;
  if (verdict.ok) return false;
  const { startedAt, info } = ctx || {};
  // 走同一套闸门埋点：客户端看到 413，日志里能看到「gate: 图片超限…」
  const lim = verdict.limits;
  const short = verdict.oversize.length
    ? `图片超限：第 ${verdict.oversize[0].n} 张 ${imageBudget.human(verdict.oversize[0].bytes)} > ${imageBudget.human(lim.maxBytes)}`
    : `图片超限：合计 ${imageBudget.human(verdict.stats.bytes)} > ${imageBudget.human(lim.maxTotalBytes)}`;
  logGateReject(req, res, startedAt, info, 413, req._channel || '', short);
  // P19-1：两处都是真缺陷。
  //   ① 封套必须跟请求协议走——旧实现固定回 OpenAI 的 {error:{message,type,...}}，
  //      Anthropic 客户端（Claude Code）读不到 type:'error' / error.type，判不出这
  //      不是「重试就好」的错；Google 客户端读不到数字 code/status。
  //      统一交给 protocol-error 的单一实现（与其它 413 出口同源）。
  //   ② **必须返回 true**：旧写法 return sendJSON(...) 返回的是 undefined，
  //      调用方的 if (enforceImageBudget(req, res, ...)) return; 判假 → 413 发出后
  //      请求继续打到上游、再写第二次响应。在 /v1/messages 非流式路径上第二次发送
  //      抛 ERR_HTTP_HEADERS_SENT，且它发生在 collectAndFinish 的回调里——
  //      同函数的 catch 又补发一次、再抛一次没人接，**整个网关进程退出**
  //      （2026-12-25 探针实测：一个超限图片请求之后，下一条请求拿到 ECONNRESET，
  //      子进程 exit 1）。其它协议路径同样是「双响应」，只是不崩。
  const out = gatewayErrorBody(req, req.url || '', 413, {
    message: verdict.message,
    code: verdict.code,
    oaiType: 'invalid_request_error',
    extra: {
      images: {
        count: verdict.stats.count,
        inline: verdict.stats.dataCount,
        external: verdict.stats.externalCount,
        bytes: verdict.stats.bytes,
        max_bytes: verdict.stats.maxBytes,
        limit_bytes: lim.maxBytes || null,
        limit_total_bytes: lim.maxTotalBytes || null,
      },
    },
  });
  sendJSON(res, out.status, out.body);
  return true;
}

// ==================== OpenAI Compatible Endpoints ====================

/**
 * Key 自查用量（M3）：GET /v1/usage。实现在共享模块 src/key-usage.js
 * （9080 / 9084 共用同一份聚合与额度视图，P13-1）。
 */
async function handleKeyUsage(req, res) {
  const out = await buildKeyUsage(req);
  return sendJSON(res, out.status, out.body);
}

// ==================== 模型清单（单一事实源）====================
//
// `/v1/models` 与 `/v1beta/models` 共用这一个构建函数。以前 /v1beta/models 是
// 硬编码的 4 个名字（`models/glm-5` + 三个 proxy 别名），而 /v1/models 那 300 行
// 已经把五通道、路由组、清单名、可用性探针判死、hiddenModels 全算过一遍——
// 两份清单各自维护的结果就是「Google 形态客户端（含 SDK 自动列模型）看到的
// 目录是错的」：实际能用的五通道一个不列，列出来的两个还只是别名。
//
// 刻意**不**在这里做的两件事：
//   - 不做协议形状转换（OpenAI 的 {id} / Google 的 {name:'models/x'} 各自在
//     handler 里转）。清单内容只有一份，形状由各协议的规范决定。
//   - 不裁字段。`realOf`/`dumate`/`metaSource` 这些是本仓给 cc-switch 加的
//     扩展字段，Google 侧用不到但不冲突，统一在出口映射时丢掉。
//
// @param {{apiKey?:object, apiKeyChannel?:string, dropIds?:Set<string>}} [opts]
//   `apiKey` = 当前请求的 key（P4 批 B 项）：按它的通道绑定 / model_allowlist /
//     region 过滤，与 keys.validate 同一判据——受限 key 不该在清单里看到选了必 403
//     的模型；单模型检索同口径（被过滤的名字取不到，回 404）。
//   `apiKeyChannel` = 兼容旧调用形态（只传通道）；`apiKey` 里的 channel 优先语义相同
//   `dropIds` = 显式不列的调用名（用于「本协议入口接不住」的伪模型）
async function buildModelRows(opts = {}) {
  // 条目来自 modelmap（可经管理端编辑），不再硬编码：
  // 之前这里的列表与 anthropic.js 的 MODEL_MAP 各写一份，会各自漂移。
  const cfg = modelmap.load();
  const created = Math.floor(Date.now() / 1000);
  const upstream = new Set(cfg.upstream_models);
  // 实测元数据（2026-11-07 融合项 P1-4）：上下文 / 输出上限按映射 target 查
  // DUMATE_REAL（与模型页同一份数据，单一来源）。**只在有实测依据时透出**——
  // 查不到就不带字段，而不是给个猜测值：搭子超限是整轮失败而非截断，
  // 客户端拿着编造的 128K 窗口把超长上下文发过来，比少一个字段害得多。
  // 取元数据的顺序是**实测优先**：DUMATE_REAL（真机错误体/二分夹逼）→ 清单元数据
  // （客户端配置声明）。反过来会让 model-text 报 384000（声明）而不是 393216（真值）。
  const realOf = (id) => {
    try {
      const mi = require('./model-info');
      // catalog 显式传：暴露列表里可能有清单路由名（glm-53 等）。不认它
      // 就会解析成 fallback（model-text），把 model-text 的实测窗口/输出
      // 上限挂到 glm-53 名下（review #8）。
      return mi.dumateRealOf(mi.dumateTargetOf(id, { catalog: catalogLink() })) || mi.dumateCatalogOf(id);
    } catch (e) { return null; }
  };
  let data = cfg.exposed.map((id) => {
    const real = realOf(id);
    return {
      id,
      object: 'model',
      created,
      // 分组按「映射后是否落到上游真名」判：暴露列表现在是**真实后端名**
      // （deepseek-v4.1-flash-low-latency 等，经别名映射到上游槽位），客户端
      // （cc-switch 按 owned_by 分组）看到的组名仍是 dumate；只有兜底型的
      // 名字才算 dumate-proxy。
      owned_by: upstream.has(modelmap.mapModel(id)) ? 'dumate' : 'dumate-proxy',
      // 可读名来自 modelmap.displayName：真实后端名的条目 name===id；
      // 带上 name 是为了与其它通道形状一致。
      name: modelmap.displayName(id),
      // contextWindow / maxContextWindow 与千问、TRAE 条目同形状
      // （cc-switch 读这两个字段）；maxOutputTokens 是上游实测输出上限
      // （网关的输出预算下限是另一回事，不在这声明）。
      ...(real ? {
        contextWindow: real.context,
        maxContextWindow: real.context,
        maxOutputTokens: real.maxTokens,
      } : {}),
    };
  });
  // 桌面端模型清单（2026-11-15 融合 P0-1）：客户端配置里有 22 个对话入口，
  // exposed 只覆盖 3 个。这里把差额补进来，让「选得到」与「真能路由」一致
  // （mapModel 已对清单名直传，不再静默兜底成 model-text）。
  //
  // `verified` 是本仓有没有实测依据：true = 本地 8980 或云端网关真机 200 过，
  // false = 只有客户端声明。**客户端配置里存在不等于账号有权限**，界面照实
  // 显示，别把 22 条都写成「可用」。`DUMATE_EXPOSE_CATALOG=0` 回到老行为。
  // 只在云端链路列出来：桌面链路下这些名字会被 mapModel 兜底成 model-text
  // （8980 不认识云端路由名），列出来等于让用户选一个「选了什么都不知道」的名字。
  for (const entry of (catalogLink() ? modelmap.catalogExposed() : [])) {
    const meta = entry.meta || {};
    const limit = meta.limit || {};
    data.push({
      id: entry.id,
      object: 'model',
      created,
      // 清单名是上游路由名，与 exposed 里的真名同一组（cc-switch 按 owned_by 分组）
      owned_by: 'dumate',
      name: modelmap.displayName(entry.id),
      ...(limit.context ? {
        contextWindow: limit.context,
        maxContextWindow: limit.context,
        maxOutputTokens: limit.output,
      } : {}),
      // 元数据来源：probe = 本仓实测，desktop = 客户端配置声明
      metaSource: entry.verified ? 'probe' : 'desktop',
      ...(meta.attachment ? { multimodal: true } : {}),
      dumate: {
        verified: entry.verified,
        toolCall: meta.tool_call !== false,
        reasoning: !!meta.reasoning,
        ...(meta.variants ? { reasoningVariants: Object.keys(meta.variants) } : {}),
      },
    });
  }

  // 模型可用性探针（2026-12-17 P1-3）：探针明确判定 dead / required_headers
  // 的搭子模型默认不暴露；没探测过/结果过期（7 天）一律照旧显示（不猜）。
  try {
    const avail = require('./dumate-availability');
    data = data.filter((m) => !avail.isHidden(m.id));
  } catch (e) { /* 读不到探针结果不影响列表 */ }

  // dumate-points 伪模型（2026-11-07 融合项 P0-1）：余额读数入口——列表里
  // 可发现才有人用。owned_by 用 dumate-proxy：它不是上游真名，也没有 chat
  // 语义，选中它只会拿到余额文本（零消耗、不打对话上游）。
  data.push({
    id: dumatePoints.NAME,
    object: 'model',
    created,
    owned_by: 'dumate-proxy',
    name: '积分余额查询（伪模型 · 零消耗 · 不打对话上游）',
  });

  // 路由组（P1-7）：组名必须能被发现，否则客户端只能靠口口相传配置。
  // owned_by 用 `dumate-proxy`：它不是上游真名，也没有固定后端——成员哪条可用
  // 就用哪条，**`route_group` 字段如实列出成员顺序**，让客户端知道这是「择优」。
  try {
    const routeGroups = require('./route-groups');
    const groupKey = opts.apiKey || null;
    for (const g of routeGroups.Load().groups) {
      let members = [...g.members];
      // P8-A：清单与鉴权同口径——按 Key 约束收窄组内成员；没有允许成员就不列。
      if (groupKey) {
        members = members.filter((member) => {
          try {
            const r = require('./upstream-router').resolve(member);
            if (r.error) return false;
            return keysvc.keyAllowsTarget(groupKey, { model: member, channel: r.channel || '' });
          } catch (e) { return false; }
        });
        if (!members.length) continue;
      }
      data.push({
        id: g.name,
        object: 'model',
        created,
        owned_by: 'dumate-proxy',
        name: `路由组（按可用性择优：${members.join(' → ')}）`,
        route_group: { members },
      });
    }
  } catch (e) { /* 组配置坏掉不能让列表失败 */ }

  // 千问办公的模型带 qwen/ 前缀列出来，否则客户端无从发现这个通道
  // （它们不在 modelmap 里——那套别名是搭子专用的）。
  // 列不出来时静默跳过：通道不可用不该让整个 /v1/models 失败。
  // **带 name**：cc-switch 解析模型列表读 `name` 字段，只给 {id} 只能显示内部 key。
  // 千问上游的模型列表接口是空的（回落到静态表 pro/flash），**没有显示名**——
  // 所以 name 就用 key 本身，不编一个上游没给的名字。
  if ((process.env.DUMATE_QWENWORK_AUTOSTART || 'auto') !== 'off') {
    try {
      const qw = require('./qwenwork');
      // 用带元数据的条目：倍率/上下文/多模态都是上游下发的（2026-10-31 起解析）
      const entries = await qw.listModelEntries();
      for (const e of entries) {
        data.push({
          id: `qwen/${e.key}`,
          object: 'model',
          created,
          owned_by: 'qwenwork',
          name: e.name || e.key,
          ...(e.contextWindow ? { contextWindow: e.contextWindow, maxContextWindow: e.contextWindow } : {}),
          ...(e.multimodal ? { multimodal: true } : {}),
        });
      }
      // ACP 会话通道（2026-11-04，P2-17）：agent 型会话，模型档位由账号/套餐
      // 决定（new_prompt 不接受逐轮指定），只列 auto 一个标签。凭证与千问
      // 同池——有可用账号才列。
      const acp = require('./qwenwork/acp');
      const acpSt = acp.status();
      if (acpSt.ready) {
        data.push({
          id: 'qwen-acp/auto',
          object: 'model',
          created,
          owned_by: 'qwenwork',
          name: '千问 ACP 会话（agent 型，档位随账号套餐）',
        });
      }
    } catch (e) { /* 通道不可用，不列 */ }
  }

  // TRAE Work 同理：模型名带 traework/ 前缀。凭证是我们自持的，
  // 没有账号时 listModels 仍返回静态表，但通道不可用就不列。
  // **带 name 与上下文**：TRAE 的上游模型表有完整元信息（display_name / 上下文），
  // 客户端据此显示真实模型名而不是内部 key。
  if ((process.env.DUMATE_TRAEWORK_AUTOSTART || 'auto') !== 'off') {
    try {
      const tw = require('./traework');
      if (tw.status().ready) {
        for (const m of tw.listModelEntries()) {
          data.push({
            id: `traework/${m.id}`,
            object: 'model',
            created,
            owned_by: 'traework',
            name: m.name,
            ...(m.contextWindow ? { contextWindow: m.contextWindow, maxContextWindow: m.maxContextWindow } : {}),
          });
        }
        // TRAE 宝（开发者个人助理，2026-11-03）：免费豁免（官方 11 月活动）
        // 绑定 function=personal_assistant，且**实测只有 deepseek-v4.1-flash
        // 一个模型可通**（20 个 remote 模型逐个验证，其余上游 4001）。
        // 所以这里只透 auto（服务端自选，即官方默认 deepseek-v4.1-flash__dev）
        // 与 deepseek-v4.1-flash 两条，不把模型表整体换前缀——列出去调不通
        // 的模型等于给客户端埋坑。
        data.push({
          id: 'traebao/auto',
          object: 'model',
          created,
          owned_by: 'traework',
          name: 'TRAE 宝自动档（deepseek-v4.1-flash，免费）',
          // 窗口实测 1M（2026-11-03：1,021,270 token 通过、~1.08M 拒 4026），
          // 与模型表标称一致。抓包 model_config 的 prompt_max_tokens:168000
          // 只是会话预算参数，不是输入硬限——别按它声明。
          contextWindow: 1000000,
          maxContextWindow: 1000000,
        });
        for (const m of tw.listModelEntries()) {
          if (m.id !== 'deepseek-v4.1-flash') continue;
          data.push({
            id: `traebao/${m.id}`,
            object: 'model',
            created,
            owned_by: 'traework',
            name: m.name,
            ...(m.contextWindow ? { contextWindow: m.contextWindow, maxContextWindow: m.maxContextWindow } : {}),
          });
        }
      }
    } catch (e) { /* 通道不可用，不列 */ }
  }

  // Qoder 同理：模型名带 qoder/ 前缀。签名纯本地、不需要客户端。
  // **带 name 与上下文**：cc-switch 解析模型列表读 `name` 字段
  // （实测其二进制里与 owned_by 相邻的字段是 id/name/cost/contextWindow/
  // maxContextWindow）。只给 {id, owned_by} 的话客户端只能显示内部 key
  // （`qoder/qfmodel`），看不出是哪个模型。
  if ((process.env.DUMATE_QODER_AUTOSTART || 'auto') !== 'off') {
    try {
      const qd = require('./qoder');
      if (qd.status().ready) {
        for (const m of await qd.listModelEntries()) {
          data.push({
            id: m.id,
            object: 'model',
            created,
            owned_by: 'qoder',
            name: m.name,
            ...(m.contextWindow ? { contextWindow: m.contextWindow, maxContextWindow: m.maxContextWindow } : {}),
            // P0-3：能力元数据「一致才返回」由 qoder 出口判定；这里只透传。
            // 缺失字段不填 false/null——cc-switch / 客户端应当成「未知」。
            ...(m.supports_reasoning !== undefined ? { supports_reasoning: m.supports_reasoning } : {}),
            ...(m.reasoning_effort_options ? { reasoning_effort_options: m.reasoning_effort_options } : {}),
            ...(m.default_reasoning_effort ? { default_reasoning_effort: m.default_reasoning_effort } : {}),
            ...(m.multimodal !== undefined ? { multimodal: m.multimodal } : {}),
            ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
            // P0-2：模型表来源（upstream / disk-cache / client-cache / snapshot）。
            // **不能省**——兜底时条目明显变少，不标来源会被当成网关故障排查。
            ...(m.catalogSource ? { catalogSource: m.catalogSource } : {}),
            ...(m.status && m.status !== 'active' ? { status: m.status } : {}),
          });
        }
      }
    } catch (e) { /* 通道不可用，不列 */ }
  }

  // WorkBuddy（第五通道，2026-11-03）：标准 OpenAI 协议，国内/国际两区账号。
  // 两区模型表不同，都列出来（前缀同名——调用名即 workbuddy/<id>，
  // 上游按账号区域路由到对应端点；两区都有的模型（glm-5.3）合并去重）
  try {
    const wb = require('./workbuddy');
    if (wb.status().ready) {
      const seen = new Set();
      for (const m of await wb.listModelEntries('cn')) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        data.push({
          id: m.id, object: 'model', created, owned_by: 'workbuddy', name: m.name,
          ...(m.contextWindow ? { contextWindow: m.contextWindow, maxContextWindow: m.maxContextWindow } : {}),
        });
      }
      for (const m of await wb.listModelEntries('global')) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        data.push({
          id: m.id, object: 'model', created, owned_by: 'workbuddy', name: `${m.name}（国际）`,
          ...(m.contextWindow ? { contextWindow: m.contextWindow, maxContextWindow: m.maxContextWindow } : {}),
        });
      }
    }
  } catch (e) { /* 通道不可用，不列 */ }

  // 千帆原生透传（qianfan/ 前缀）：只有这个端点支持 response_format。
  // 模型清单**静态**——上游没有模型列表接口（/gateway/v2/models 回 404），
  // 只列实测验证过的那个，其余名字原样透传由上游报错。
  try {
    const qr = require('./qianfan-raw');
    if (qr.status().ready) {
      for (const m of qr.listModels()) {
        data.push({ id: `qianfan/${m}`, object: 'model', created, owned_by: 'qianfan-raw', name: m });
      }
    }
  } catch (e) { /* 不可用不列 */ }

  // hiddenModels 热配置（F5）：输出侧过滤。管理端 PUT 后下一次列表即新口径。
  try {
    data = livecfg.applyHiddenModels(data);
  } catch (e) { /* 配置不可用按全量列表 */ }

  // Key 的通道绑定同样约束模型列表（2026-11-01）：绑定了通道的 key 只能看到
  // 该通道的模型——与对话侧的 channel_not_allowed 同一口径，否则客户端从
  // 列表里选了别的通道的模型，请求时才撞 403，体验割裂。未绑定/未开鉴权
  // 时维持全量（现状）。qianfan/ 的通道归属是 dumate（同一份凭证），所以
  // dumate key 的列表里带 qianfan-raw 分组。
  const key = opts.apiKey || null;
  const bound = opts.apiKeyChannel || (key && key.channel) || '';
  const allowlist = key && Array.isArray(key.model_allowlist)
    ? key.model_allowlist.map((s) => String(s).trim()).filter(Boolean) : [];
  const keyRegion = key && (key.region === 'intl' || key.region === 'cn') ? key.region : '';
  if (bound || allowlist.length || keyRegion) {
    const channels = require('./channels');
    data = data.filter((m) => {
      // 路由组行：构建时已按同一 Key 约束收窄成员（组名 resolve 会落 dumate，
      // 再按组名判一次会把 qoder key 可走的组误滤掉）。
      if (m.route_group) return true;
      let ch = null;
      try { ch = require('./upstream-router').resolve(m.id).channel || ''; }
      catch (e) { ch = null; }
      if (bound && ch !== bound) return false;
      // 模型白名单：复用 keys.modelMatches（* / ? 通配、大小写不敏感），
      // 与 validate 同一判据，不在这里再写一份 glob
      if (allowlist.length && !keysvc.modelMatches(allowlist, m.id)) return false;
      // 区域绑定：空 regions = 纯国内产品（intl key 用不了），与 validate 的
      // CN_ONLY_CHANNELS 同源；通道判不出时不按区域误杀（validate 同样跳过）
      if (keyRegion && ch) {
        const regs = channels.regionsOf(ch);
        if (keyRegion === 'intl' && !regs.includes('intl')) return false;
        if (keyRegion === 'cn' && regs.length && !regs.includes('cn')) return false;
      }
      return true;
    });
  }
  // 显式剔除：某些调用名在本协议入口没有对应处理器（见 buildModelRows 调用方）
  if (opts.dropIds && opts.dropIds.size) {
    data = data.filter((m) => !opts.dropIds.has(String(m.id)));
  }

  return data;
}

function sendAnthropicModelError(res, status, message) {
  return sendJSON(res, status, anthropicModelErrorBody(status, message));
}

async function handleOpenAIModels(req, res) {
  const data = await buildModelRows({
    apiKey: req._apiKey || null,
  });
  if (!isAnthropicModelsRequest(req)) {
    return sendJSON(res, 200, { object: 'list', data });
  }
  const r = sliceAnthropicModels(req, data);
  if (r.error) return sendAnthropicModelError(res, 400, r.error);
  return sendJSON(res, 200, r.page);
}

// 单模型检索（P3 批 B 项 + P4 批 A 项）：`GET /v1/models/{id}`。
// 返回的就是 /v1/models 清单里的同一条（同一个 buildModelRows 输出）——
// hiddenModels / 可用性判死 / key 通道绑定自然同口径，不另写一份判据。
// 带 `anthropic-version` 时回 Anthropic Model 形状 / Anthropic 错误封套。
async function handleOpenAIRetrieveModel(req, res, rawId) {
  const anth = isAnthropicModelsRequest(req);
  let id;
  try { id = decodeURIComponent(rawId); } catch (e) {
    if (anth) return sendAnthropicModelError(res, 400, '模型 id 的百分号编码不合法');
    return sendJSON(res, 400, {
      error: { message: '模型 id 的百分号编码不合法', type: 'invalid_request_error', code: 'invalid_model_id' },
    });
  }
  const rows = await buildModelRows({
    apiKey: req._apiKey || null,
  });
  const hit = rows.find((m) => String(m.id) === id);
  if (!hit) {
    if (anth) return sendAnthropicModelError(res, 404, `model: ${id}`);
    return sendJSON(res, 404, {
      error: {
        message: `The model '${id}' does not exist`,
        type: 'invalid_request_error',
        param: 'model',
        code: 'model_not_found',
      },
    });
  }
  return sendJSON(res, 200, anth ? toAnthropicModel(hit) : hit);
}

// ==================== 媒体端点（搭子的工具接口）====================
// 2026-10-31：生图与 TTS 走**同一份网页凭证**，端点挂在
// `dumate-svc.baidu.com/gateway/v2/tools/dumate/*`。四家上游里只有搭子有
// 这类工具，所以不做通道分流；请求体是标准 OpenAI 形状，翻译在 src/media.js。
async function handleImageGenerations(req, res) {
  const startedAt = Date.now();
  req._logPath = '/v1/images/generations';
  req._channel = 'dumate';
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  let body;
  const pb = parseJsonBody(bodyStr, { allowEmpty: true });
  if (pb.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pb), type: 'invalid_request_error' } });
  }
  body = pb.value;
  const model = body.model || media.DEFAULT_IMAGE_MODEL;
  const r = await media.generateImage({
    prompt: body.prompt,
    model,
    n: body.n,
    size: body.size,
    quality: body.quality,
    imageUrls: body.image_urls || body.imageUrls,
    responseFormat: body.response_format,
  });
  if (!r.ok) {
    const status = r.status || 502;
    logRequest(req, res, startedAt, { model, stream: false, messages: 0 }, status, null, { media: 'image', error: r.error });
    return sendJSON(res, status, { error: { message: r.error, type: 'api_error' } });
  }
  logRequest(req, res, startedAt, { model: r.model || model, stream: false, messages: 0 }, 200, null, { media: 'image' });
  return sendJSON(res, 200, { created: r.created, data: r.data });
}

/** 文生视频（搭子 dumate-video）。OpenAI 没有标准视频端点，形状按 images/generations
 *  同族给：{model, prompt} → {created, data:[{url}]}。视频是分钟级任务，
 *  轮询超时（DUMATE_MEDIA_VIDEO_POLL_TIMEOUT_MS，默认 15 分钟）时回 504 + taskId，
 *  调用方可拿 taskId 直接轮询上游（任务不会因超时取消）。 */
async function handleVideo(req, res) {
  const startedAt = Date.now();
  req._logPath = '/v1/videos/generations';
  req._channel = 'dumate';
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  let body;
  const pb = parseJsonBody(bodyStr, { allowEmpty: true });
  if (pb.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pb), type: 'invalid_request_error' } });
  }
  body = pb.value;
  const model = body.model || media.DEFAULT_VIDEO_MODEL;
  const r = await media.generateVideo({
    prompt: body.prompt,
    model,
  });
  if (!r.ok) {
    const status = r.status || 502;
    logRequest(req, res, startedAt, { model, stream: false, messages: 0 }, status, null, { media: 'video', error: r.error });
    const out = { error: { message: r.error, type: 'api_error' } };
    if (r.taskId) out.task_id = r.taskId;
    return sendJSON(res, status, out);
  }
  logRequest(req, res, startedAt, { model: r.model || model, stream: false, messages: 0 }, 200, null, { media: 'video' });
  return sendJSON(res, 200, { created: r.created, data: r.data });
}

async function handleSpeech(req, res) {
  const startedAt = Date.now();
  req._logPath = '/v1/audio/speech';
  req._channel = 'dumate';
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  let body;
  const pb = parseJsonBody(bodyStr, { allowEmpty: true });
  if (pb.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pb), type: 'invalid_request_error' } });
  }
  body = pb.value;
  // /v1/audio/speech 双通道分派（批次九）：hunyuan-tts / wb: 前缀 → WorkBuddy
  // TTS（上游写死模型），其余（tts-1 占位名、搭子模型、空）仍走搭子 media.js。
  const wbAudio = require('./workbuddy/audio');
  const ttsDispatch = wbAudio.resolveTTSDispatch(body.model);
  if (ttsDispatch.workbuddy) {
    return handleWorkbuddySpeech(req, res, body, startedAt, ttsDispatch.region);
  }
  const model = body.model || media.DEFAULT_TTS_MODEL;
  const r = await media.synthesizeSpeech({
    input: body.input,
    model,
    voice: body.voice,
    speed: body.speed,
    responseFormat: body.response_format,
  });
  if (!r.ok) {
    const status = r.status || 502;
    logRequest(req, res, startedAt, { model, stream: false, messages: 0 }, status, null, { media: 'tts', error: r.error });
    return sendJSON(res, status, { error: { message: r.error, type: 'api_error' } });
  }
  logRequest(req, res, startedAt, { model, stream: false, messages: 0 }, 200, null, { media: 'tts' });
  res.writeHead(200, {
    'Content-Type': r.contentType || 'audio/mpeg',
    'Content-Length': r.buffer.length,
    ...(res._cors || {}),
  });
  return res.end(r.buffer);
}

// WorkBuddy 音频端点（批次九，misakano speech.go 协议 + 真机探针定案）。
// 错误面与 media 同款：4xx → invalid_request_error，5xx → api_error。
async function handleWorkbuddySpeech(req, res, body, startedAt, regionOverride) {
  req._logPath = '/v1/audio/speech';
  req._channel = 'workbuddy';
  const region = regionOverride || (req._apiKeyRegion === 'intl' ? 'global' : 'cn');
  const format = String(body.response_format || 'wav').toLowerCase();
  if (!(format === '' || format === 'wav' || format === 'pcm')) {
    return sendJSON(res, 400, {
      error: { message: `response_format "${body.response_format}" 不支持：上游只产出 PCM，可选 wav / pcm`, type: 'invalid_request_error' },
    });
  }
  try {
    const r = await require('./workbuddy/audio').speechTTS({ input: body.input, voice: body.voice, region });
    const out = format === 'pcm' ? r.pcm : r.wav;
    logRequest(req, res, startedAt, { model: `workbuddy/tts`, stream: false, messages: 0 }, 200, null,
      { media: 'wb_tts', bytes: out.length, ms: r.ms });
    res.writeHead(200, {
      'Content-Type': format === 'pcm' ? 'audio/pcm' : 'audio/wav',
      'Content-Length': out.length,
      ...(res._cors || {}),
    });
    return res.end(out);
  } catch (e) {
    const status = e.statusCode || 502;
    logRequest(req, res, startedAt, { model: 'workbuddy/tts', stream: false, messages: 0 }, status, null,
      { media: 'wb_tts', error: e.message });
    return sendJSON(res, status, {
      error: { message: e.message, type: status < 500 ? 'invalid_request_error' : 'api_error' },
    });
  }
}

/**
 * /v1/audio/transcriptions 双通道分派（P1-4）：multipart 的 model 字段决定走哪家。
 * `dumate-asr` / `dumate/asr` / `dumate:asr` → 搭子 ASR；其余（缺省、whisper-1、
 * wb 前缀）仍走 WorkBuddy——保持既有调用方零改动。鉴权段同样按这个判据归通道
 * （见 reqChannel 分支：multipart 的 model 在鉴权段不可得，统一在读体后判定）。
 */
async function handleTranscriptionsDispatch(req, res) {
  const startedAt = Date.now();
  let part = req._multipart || null;
  if (!part) {
    const raw = await readBodyBuffer(req, Math.max(
      require('./workbuddy/audio').MAX_AUDIO_BYTES + require('./workbuddy/audio').ASR_BODY_SLACK,
      require('./dumate-audio').MAX_WAV_BYTES + 64 * 1024,
    ));
    if (raw == null) {
      await bodyLimit.waitForTooLargeDrain(req); // P14-2：先等请求体走完再关（同 sendBodyTooLarge）
      return sendJSON(res, 413, {
        error: { message: '音频超过上限', type: 'invalid_request_error', code: 'audio_too_large' },
      }, { Connection: 'close' });
    }
    try {
      part = require('./workbuddy/audio').parseMultipartAudio(raw, req.headers['content-type']);
    } catch (e) {
      return sendJSON(res, e.statusCode || 400, { error: { message: e.message, type: 'invalid_request_error' } });
    }
    req._multipart = part;
  }
  const model = String((part.fields && part.fields.model) || '').trim();
  if (isDumateAsrModel(model)) {
    return handleDumateTranscriptions(req, res, startedAt, part);
  }
  // WorkBuddy：把已读出的 part 直接传下去（不二次读流）
  return handleWorkbuddyTranscriptions(req, res, startedAt, part);
}

// 语音转文本（OpenAI /v1/audio/transcriptions 形状）。本项目此前完全没有 ASR
// 能力——这条是第一条。multipart 解析与上游转发都在 workbuddy/audio.js。
async function handleWorkbuddyTranscriptions(req, res, startedAtIn, parsedPart) {
  const startedAt = startedAtIn || Date.now();
  req._logPath = '/v1/audio/transcriptions';
  req._channel = 'workbuddy';
  const wbAudio = require('./workbuddy/audio');
  let part = parsedPart;
  if (!part) {
    // 3MB 上限在入口钳（读盘/转发之前）；Buffer 读——multipart 是二进制，
    // utf8 字符串路径会打碎音频字节
    const raw = await readBodyBuffer(req, wbAudio.MAX_AUDIO_BYTES + wbAudio.ASR_BODY_SLACK);
    if (raw == null) {
      await bodyLimit.waitForTooLargeDrain(req); // P14-2：同 sendBodyTooLarge
      return sendJSON(res, 413, {
        error: { message: '音频超过 3MB 上游上限（请求体含 multipart 分帧余量 64KiB）', type: 'invalid_request_error', code: 'audio_too_large' },
      }, { Connection: 'close' });
    }
    try {
      part = wbAudio.parseMultipartAudio(raw, req.headers['content-type']);
    } catch (e) {
      return sendJSON(res, e.statusCode || 400, { error: { message: e.message, type: 'invalid_request_error' } });
    }
  }
  // OpenAI 的 response_format：json（默认）/ text；srt/vtt/verbose_json 要时间戳，
  // 上游不返回，明确拒掉而不是静默回 json（panel 同口径）
  const fmt = String((part.fields && part.fields.response_format) || 'json').toLowerCase();
  if (!(fmt === '' || fmt === 'json' || fmt === 'text')) {
    return sendJSON(res, 400, {
      error: { message: `response_format "${part.fields.response_format}" 不支持：上游不返回时间戳，可选 json / text`, type: 'invalid_request_error' },
    });
  }
  const region = (part.fields && part.fields.realm === 'global') || req._apiKeyRegion === 'intl' ? 'global' : 'cn';
  try {
    const r = await wbAudio.transcribe({
      audio: part.bytes, filename: part.filename, contentType: part.contentType, region,
    });
    logRequest(req, res, startedAt, { model: 'workbuddy/asr', stream: false, messages: 0 }, 200, null,
      { media: 'wb_asr', chars: r.text.length, ms: r.ms });
    if (fmt === 'text') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', ...(res._cors || {}) });
      return res.end(r.text);
    }
    return sendJSON(res, 200, { text: r.text });
  } catch (e) {
    const status = e.statusCode || 502;
    logRequest(req, res, startedAt, { model: 'workbuddy/asr', stream: false, messages: 0 }, status, null,
      { media: 'wb_asr', error: e.message });
    return sendJSON(res, status, {
      error: { message: e.message, type: status < 500 ? 'invalid_request_error' : 'api_error' },
    });
  }
}

/**
 * 搭子 ASR（2026-12-17 P1-4）：OpenAI /v1/audio/transcriptions 形状，走
 * sessionToken → BOS 上传 → topspeed 识别（src/dumate-audio.js）。
 * 模型名以 `dumate-asr` 开头（或 `dumate:` 前缀）时分派到这里；默认仍走
 * WorkBuddy（handleWorkbuddyTranscriptions），保持旧行为。
 * 只接受 16k 单声道 PCM16 WAV ≤60s（上游约束），其它格式如实 415。
 */
function isDumateAsrModel(name) {
  const raw = String(name || '').trim().toLowerCase();
  return /^(dumate[:/-])?asr$/i.test(raw) || /^dumate[:/-]asr/i.test(raw);
}

async function handleDumateTranscriptions(req, res, startedAt, parsedPart) {
  const dumateAudio = require('./dumate-audio');
  req._logPath = '/v1/audio/transcriptions';
  req._channel = 'dumate';
  let part = parsedPart;
  if (!part) {
    const raw = await readBodyBuffer(req, dumateAudio.MAX_WAV_BYTES + 64 * 1024);
    if (raw == null) {
      await bodyLimit.waitForTooLargeDrain(req); // P14-2：同 sendBodyTooLarge
      return sendJSON(res, 413, {
        error: { message: '音频超过 60 秒上限（16k 单声道 PCM16 约 1.92MB）', type: 'invalid_request_error', code: 'audio_too_large' },
      }, { Connection: 'close' });
    }
    try {
      part = require('./workbuddy/audio').parseMultipartAudio(raw, req.headers['content-type']);
    } catch (e) {
      return sendJSON(res, e.statusCode || 400, { error: { message: e.message, type: 'invalid_request_error' } });
    }
  }
  const fmt = String((part.fields && part.fields.response_format) || 'json').toLowerCase();
  if (!(fmt === '' || fmt === 'json' || fmt === 'text')) {
    return sendJSON(res, 400, {
      error: { message: `response_format "${part.fields.response_format}" 不支持：上游不返回时间戳，可选 json / text`, type: 'invalid_request_error' },
    });
  }
  const wavCheck = dumateAudio.validateWav(part.bytes);
  if (!wavCheck.ok) {
    return sendJSON(res, 415, {
      error: { message: wavCheck.error, type: 'invalid_request_error', code: wavCheck.code },
    });
  }
  try {
    // 选账号：复用 web-pool 的 pick + getToken（同一套冷却/熔断），不另建 token 缓存
    const webPool = require('./web-pool');
    const picked = webPool.pick(new Set());
    if (!picked || !picked.account) {
      logRequest(req, res, startedAt, { model: 'dumate/asr', stream: false, messages: 0 }, 503, null,
        { media: 'dm_asr', error: '没有可用网页账号' });
      return sendJSON(res, 503, { error: { message: '搭子没有可用网页账号（或全部在冷却/禁用）', type: 'api_error' } });
    }
    const acc = picked.account;
    const tok = await webPool.getToken(acc, false);
    if (!tok.ok) {
      logRequest(req, res, startedAt, { model: 'dumate/asr', stream: false, messages: 0 }, 401, null,
        { media: 'dm_asr', error: tok.error });
      return sendJSON(res, 401, { error: { message: tok.error || '取网关 token 失败', type: 'authentication_error' } });
    }
    const r = await dumateAudio.transcribe({
      cookie: acc.cookie,
      wav: part.bytes,
      gatewayToken: tok.token,
      accountId: require('./client-shape').accountIdOf(acc),
    });
    if (!r.ok) {
      const status = r.statusCode || 502;
      logRequest(req, res, startedAt, { model: 'dumate/asr', stream: false, messages: 0 }, status, null,
        { media: 'dm_asr', error: r.error });
      return sendJSON(res, status, { error: { message: r.error || 'ASR 失败', type: status < 500 ? 'invalid_request_error' : 'api_error', code: r.code || undefined } });
    }
    logRequest(req, res, startedAt, { model: 'dumate/asr', stream: false, messages: 0 }, 200, null,
      { media: 'dm_asr', chars: String(r.text || '').length, ms: r.ms });
    if (fmt === 'text') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', ...(res._cors || {}) });
      return res.end(r.text);
    }
    return sendJSON(res, 200, { text: r.text });
  } catch (e) {
    const status = e.statusCode || 502;
    logRequest(req, res, startedAt, { model: 'dumate/asr', stream: false, messages: 0 }, status, null,
      { media: 'dm_asr', error: e.message });
    return sendJSON(res, status, { error: { message: e.message, type: status < 500 ? 'invalid_request_error' : 'api_error' } });
  }
}

// 千问搜索端点（2026-10-31）。两条都是**只读检索**，不消耗对话额度里的
// 输出预算，但走的是同一份账号凭证与出站代理。
//
// 响应刻意**不做 OpenAI 兼容包装**：搜索结果的形状与 chat completion 无关，
// 硬套一个 `choices` 只会让客户端去猜。直接给 `{items:[...]}`，字段名与
// 上游一致（title/link/snippet/publishedTime/hostname）。
async function handleWebSearch(req, res) {
  const startedAt = Date.now();
  req._logPath = '/v1/search/web';
  req._channel = 'qwenwork';
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  let body;
  const pb = parseJsonBody(bodyStr, { allowEmpty: true });
  if (pb.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pb), type: 'invalid_request_error' } });
  }
  body = pb.value;
  const search = require('./qwenwork/search');
  try {
    const r = await search.webSearch({
      query: body.query || body.q,
      allowedDomains: body.allowed_domains || body.allowedDomains,
      blockedDomains: body.blocked_domains || body.blockedDomains,
    });
    logRequest(req, res, startedAt, { model: 'qwenwork/web-search', stream: false, messages: 0 }, 200, null, { media: 'web_search', results: r.items.length });
    return sendJSON(res, 200, { object: 'search_result', items: r.items, request_id: r.requestId });
  } catch (e) {
    const status = Number(e.statusCode) || 502;
    logRequest(req, res, startedAt, { model: 'qwenwork/web-search', stream: false, messages: 0 }, status, null, { media: 'web_search', error: e.message });
    return sendJSON(res, status, { error: { message: e.message, type: 'api_error' } });
  }
}

/** 语音润色（千问 voice/polish）：把 ASR 转写文本润色成可直接发送的话。
 *  通道专属端点（千问能力，OpenAI 无对应标准接口），与 /v1/search/* 同族。 */
async function handleVoicePolish(req, res) {
  const startedAt = Date.now();
  req._logPath = '/v1/voice/polish';
  req._channel = 'qwenwork';
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  let body;
  const pb = parseJsonBody(bodyStr, { allowEmpty: true });
  if (pb.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pb), type: 'invalid_request_error' } });
  }
  body = pb.value;
  const voice = require('./qwenwork/voice');
  try {
    const r = await voice.polishVoiceText(body.text, { accountId: body.account_id });
    if (!r.ok) {
      logRequest(req, res, startedAt, { model: 'qwenwork/voice-polish', stream: false, messages: 0 }, r.status || 502, null, { media: 'voice_polish', error: r.error });
      return sendJSON(res, r.status || 502, { error: { message: r.error, type: 'api_error' } });
    }
    logRequest(req, res, startedAt, { model: 'qwenwork/voice-polish', stream: false, messages: 0 }, 200, null, { media: 'voice_polish' });
    return sendJSON(res, 200, { text: r.text });
  } catch (e) {
    const status = Number(e.statusCode) || 502;
    logRequest(req, res, startedAt, { model: 'qwenwork/voice-polish', stream: false, messages: 0 }, status, null, { media: 'voice_polish', error: e.message });
    return sendJSON(res, status, { error: { message: e.message, type: 'api_error' } });
  }
}

async function handleImageSearch(req, res) {
  const startedAt = Date.now();
  req._logPath = '/v1/search/images';
  req._channel = 'qwenwork';
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  let body;
  const pb = parseJsonBody(bodyStr, { allowEmpty: true });
  if (pb.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pb), type: 'invalid_request_error' } });
  }
  body = pb.value;
  const search = require('./qwenwork/search');
  try {
    const r = await search.imageSearch({ query: body.query || body.q, count: body.count });
    logRequest(req, res, startedAt, { model: 'qwenwork/image-search', stream: false, messages: 0 }, 200, null, { media: 'image_search', results: r.items.length });
    return sendJSON(res, 200, { object: 'image_search_result', items: r.items, request_id: r.requestId });
  } catch (e) {
    const status = Number(e.statusCode) || 502;
    logRequest(req, res, startedAt, { model: 'qwenwork/image-search', stream: false, messages: 0 }, status, null, { media: 'image_search', error: e.message });
    return sendJSON(res, status, { error: { message: e.message, type: 'api_error' } });
  }
}

// WorkBuddy agenttool 搜索/抓取 + 嵌入（批次八）。三条都是**只读端点**：
// 搜索/抓取不消耗模型额度，嵌入走独立注册表；都**不喂池**——检索失败与
// 对话可用性是两回事（dumate-web-api 只读端点同一纪律）。响应不做 OpenAI
// chat 包装：结果形状与 chat completion 无关（qwenwork /v1/search/* 同口径）。
async function handleWorkbuddySearch(req, res) {
  const startedAt = Date.now();
  req._logPath = '/v1/search/agenttool';
  req._channel = 'workbuddy';
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  const pb = parseJsonBody(bodyStr, { allowEmpty: true });
  if (pb.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pb), type: 'invalid_request_error' } });
  }
  const body = pb.value;
  const search = require('./workbuddy/search');
  const region = req._apiKeyRegion === 'intl' ? 'global' : (req._apiKeyRegion || 'cn');
  try {
    const r = await search.webSearch({
      query: body.query || body.q,
      blockedDomains: body.blocked_domains || body.blockedDomains,
    }, { region });
    logRequest(req, res, startedAt, { model: 'workbuddy/agenttool-search', stream: false, messages: 0 }, 200, null, { media: 'agenttool_search', results: r.items.length });
    return sendJSON(res, 200, { object: 'search_result', items: r.items, query: r.query, total_results: r.totalResults, response_time_ms: r.responseTimeMs });
  } catch (e) {
    const status = Number(e.statusCode) || 502;
    logRequest(req, res, startedAt, { model: 'workbuddy/agenttool-search', stream: false, messages: 0 }, status, null, { media: 'agenttool_search', error: e.message });
    return sendJSON(res, status, { error: { message: e.message, type: 'api_error' } });
  }
}

async function handleWorkbuddyFetch(req, res) {
  const startedAt = Date.now();
  req._logPath = '/v1/webfetch';
  req._channel = 'workbuddy';
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  const pb = parseJsonBody(bodyStr, { allowEmpty: true });
  if (pb.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pb), type: 'invalid_request_error' } });
  }
  const body = pb.value;
  const search = require('./workbuddy/search');
  const region = req._apiKeyRegion === 'intl' ? 'global' : (req._apiKeyRegion || 'cn');
  try {
    const r = await search.webFetch({ url: body.url, format: body.format }, { region });
    logRequest(req, res, startedAt, { model: 'workbuddy/webfetch', stream: false, messages: 0 }, 200, null, { media: 'webfetch', chars: r.content.length });
    return sendJSON(res, 200, { url: r.url, title: r.title, content: r.content });
  } catch (e) {
    const status = Number(e.statusCode) || 502;
    logRequest(req, res, startedAt, { model: 'workbuddy/webfetch', stream: false, messages: 0 }, status, null, { media: 'webfetch', error: e.message });
    return sendJSON(res, status, { error: { message: e.message, type: 'api_error' } });
  }
}

// 嵌入入口：搭子（qwen3-embedding-4b，2026-12-29 P50-G8 探针 200）与
// WorkBuddy（bge-m3）是**两套嵌入注册表**。模型名命中搭子注册表时走
// src/dumate-embeddings.js，其余保持 WorkBuddy——bge-m3 不能被搭子兜底吞掉。
// 鉴权段的通道归属用同一个判据（server.js 的 API Key 段），两处别各写一份。
async function handleEmbeddings(req, res) {
  const startedAt = Date.now();
  req._logPath = '/v1/embeddings';
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  const pb = parseJsonBody(bodyStr);
  if (pb.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pb), type: 'invalid_request_error' } });
  }
  const body = pb.value;

  const dumateEmb = require('./dumate-embeddings');
  if (dumateEmb.isDumateEmbeddingModel(body && body.model)) {
    req._channel = 'dumate';
    try {
      const r = await dumateEmb.sendEmbeddings({ input: body.input, model: body.model }, { key: req._apiKey || null });
      logRequest(req, res, startedAt, { model: `dumate/${r.model}`, stream: false, messages: 0 }, 200, null, {
        media: 'embeddings', items: r.data.length,
        prompt_tokens: r.usage ? r.usage.prompt_tokens : null,
      });
      return sendJSON(res, 200, r);
    } catch (e) {
      const status = Number(e.statusCode) || 502;
      logRequest(req, res, startedAt, { model: `dumate/${body.model || dumateEmb.DEFAULT_MODEL}`, stream: false, messages: 0 }, status, null, { media: 'embeddings', error: e.message });
      const type = status === 400 ? 'invalid_request_error' : (status === 413 ? 'invalid_request_error' : 'api_error');
      return sendJSON(res, status, { error: { message: e.message, type, ...(e.code ? { code: e.code } : {}) } });
    }
  }

  req._channel = 'workbuddy';
  const emb = require('./workbuddy/embeddings');
  const region = req._apiKeyRegion === 'intl' ? 'global' : (req._apiKeyRegion || 'cn');
  try {
    const r = await emb.sendEmbeddings({ input: body.input, model: body.model }, { region });
    logRequest(req, res, startedAt, { model: `workbuddy/${r.model}`, stream: false, messages: 0 }, 200, null, {
      media: 'embeddings', items: r.data.length,
      prompt_tokens: r.usage ? r.usage.prompt_tokens : null,
    });
    return sendJSON(res, 200, r);
  } catch (e) {
    const status = Number(e.statusCode) || 502;
    logRequest(req, res, startedAt, { model: `workbuddy/${body.model || 'bge-m3'}`, stream: false, messages: 0 }, status, null, { media: 'embeddings', error: e.message });
    const type = status === 400 ? 'invalid_request_error' : (status === 413 ? 'invalid_request_error' : 'api_error');
    return sendJSON(res, status, { error: { message: e.message, type, ...(e.code ? { code: e.code } : {}) } });
  }
}

async function handleFileUpload(req, res) {
  const startedAt = Date.now();
  req._logPath = '/v1/files/upload';
  req._channel = 'qwenwork';
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  let body;
  const pb = parseJsonBody(bodyStr, { allowEmpty: true });
  if (pb.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pb), type: 'invalid_request_error' } });
  }
  body = pb.value;
  // 请求体形状：{ name, content_base64, mime_type? }。用 base64 而不是
  // multipart，是因为网关没有 multipart 解析器（零第三方依赖），而文件
  // 上传是低频动作，客户端做一次 base64 编码完全可以接受。
  const name = String(body.name || body.path || '').trim();
  const b64 = String(body.content_base64 || body.data || '');
  if (!name || !b64) {
    return sendJSON(res, 400, { error: { message: '需要 name 与 content_base64', type: 'invalid_request_error' } });
  }
  let buf;
  try { buf = Buffer.from(b64, 'base64'); } catch (e) {
    return sendJSON(res, 400, { error: { message: 'content_base64 不是合法 base64', type: 'invalid_request_error' } });
  }
  const files = require('./qwenwork/files');
  try {
    const r = await files.uploadBytes(buf, { path: name, mimeType: body.mime_type || body.mimeType });
    logRequest(req, res, startedAt, { model: 'qwenwork/file-upload', stream: false, messages: 0 }, 200, null, { media: 'file_upload', bytes: r.size });
    return sendJSON(res, 200, {
      object: 'file',
      size: r.size,
      path: r.raw && r.raw.storage_path ? r.raw.storage_path : r.path,
      // 如实标注：file_uuid 由上游 ACP 会话下发，当前 HTTP 链路拿不到。
      // 不要把 session_id 当引用键回给客户端——它不是文件标识。
      file_uuid: r.fileUuid,
      reference_note: r.fileUuid ? null
        : '上游只回了 storage_path，file_uuid 由 ACP 会话下发；当前 HTTP 链路无法在对话里引用该文件',
    });
  } catch (e) {
    const status = Number(e.statusCode) || 502;
    logRequest(req, res, startedAt, { model: 'qwenwork/file-upload', stream: false, messages: 0 }, status, null, { media: 'file_upload', error: e.message });
    return sendJSON(res, status, { error: { message: e.message, type: 'api_error' } });
  }
}

/**
 * dumate-points 伪模型（2026-11-07 融合项 P0-1，思路来自 dumate-api）：
 * 网页池余额读数包装成 chat 响应。不路由到任何上游模型、token 全 0 是真实
 * 计量（没打模型）；查询本身打的是网页端读接口，零积分消耗。
 * OpenAI 与 Anthropic 两个入口共用；流式各自出标准事件序列。
 */
async function handlePointsModel(req, res, { protocol, stream, startedAt, info }) {
  req._channel = 'dumate';
  req._mappedModel = dumatePoints.NAME;
  let text;
  try {
    const s = await dumatePoints.summaryCached();
    text = dumatePoints.renderText(s);
  } catch (e) {
    // 读数整体挂了（如账号文件读不到）也要给调用方一个可读的答复——
    // 伪模型是信息入口，抛 5xx 只会让 Agent 把它当成通道故障重试
    text = `积分查询失败：${e.message}（本次请求零消耗）`;
  }
  const sseHeaders = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    ...(res._cors || {}),
  };
  if (protocol === 'anthropic') {
    if (stream) {
      res.writeHead(200, sseHeaders);
      for (const ev of dumatePoints.anthropicEvents(text)) {
        res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
      }
      res.end();
    } else {
      sendJSON(res, 200, dumatePoints.anthropicBody(text));
    }
  } else {
    if (stream) {
      res.writeHead(200, sseHeaders);
      for (const chunk of dumatePoints.openAIChunks(text)) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      sendJSON(res, 200, dumatePoints.openAIBody(text));
    }
  }
  logRequest(req, res, startedAt, info, 200, { input: 0, output: 0, total: 0 });
}

async function handleOpenAIChat(req, res) {
  const startedAt = Date.now();  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  let reqBody;
  const p = parseJsonBody(bodyStr);
  if (p.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(p), type: 'invalid_request_error' } });
  }
  reqBody = p.value;
  const shapeErr = validateOpenAIBody(reqBody);
  if (shapeErr) {
    return sendJSON(res, 400, { error: { message: shapeErr, type: 'invalid_request_error' } });
  }

  // 客户端 token 字段归一（实机原因见 src/budget.js:normalizeTokenFields）：
  // 上游只认 max_tokens——两个都发会被明文拒绝（400），只发
  // max_completion_tokens 则预算字段被整个丢弃。必须在 resolveMaxTokens 之前做，
  // 否则预算取的是默认值而不是客户端要的值。
  normalizeTokenFields(reqBody);

  const info = reqlog.describeRequest(reqBody);
  req._logPath = '/v1/chat/completions';

  // 通道分流：`qwen/xxx` 走千问办公，其余走搭子。
  // 必须在 mapModel 之前——千问的模型名（pro/flash）不在搭子的别名表里，
  // 先过 mapModel 会被兜底成 model-text，等于把请求打到错的模型上。
  // Claude Desktop 3p 直连的 claude-* 路由名按 key 通道重写（幂等：重写后的
  // 名字带通道前缀，不再是 claude-* 形状）；key 没绑通道时原样放行。
  const _cl = modelmap.normalizeIncomingModel(reqBody.model, req._apiKey && req._apiKey.channel);
  if (_cl) reqBody.model = _cl;
  const route = router.resolveWithGroup(reqBody.model, { key: req._apiKey || null });
  // 组的择优事实**先记**：全不可用时同样要留下「命中哪个组、跳过了谁」，
  // 否则那条 503 在日志里只剩一句被截断的文本（attempts 上限 90 字符）。
  noteRouteGroup(req, res, route);
  if (route.error) {
    // 未知前缀/未知通道也落一行：否则「这个模型名为什么 400」在日志里同样查不到
    logGateReject(req, res, startedAt, info, route.errorStatus || 400, route.channel || '', route.error);
    if (route.errorStatus === 503) return sendJSON(res, 503, routeGroupErrorBody(req, req.url, route.error));
    return sendJSON(res, route.errorStatus || 400, { error: { message: route.error, type: 'invalid_request_error', code: route.errorStatus || 400 } });
  }
  // dumate-points 伪模型（2026-11-07 融合项 P0-1）：拦截在 availability 之前
  // ——余额读数不依赖搭子通道的就绪状态（桌面没开、网页池整体冷却中，
  // 都不影响「看余额」这件事本身）。
  if (route.channel === 'dumate' && route.model === dumatePoints.NAME) {
    return await handlePointsModel(req, res, { protocol: 'openai', stream: !!reqBody.stream, startedAt, info });
  }
  // 内联图片上限（P1-6）：放在可用性闸门**之前**——图太大是客户端自己能修的问题，
  // 先回「没有可用账号」会把人带去查错方向；这条判定不需要账号，可离线验证。
  await fixDumateOutbound(req, reqBody, route);
  if (enforceImageBudget(req, res, reqBody, { startedAt, info })) return;

  const avail = router.availability(route.channel);
  if (!avail.ok) {
    logGateReject(req, res, startedAt, info, 503, route.channel, avail.reason);
    return sendJSON(res, 503, {
      error: { message: `channel ${route.channel} unavailable: ${avail.reason}`, type: 'api_error' }
    });
  }
  req._channel = route.channel;
  req._mappedModel = route.model;

  if (route.target.needsModelMap) {
    reqBody.model = mapModel(route.model, { catalog: catalogLink() });
    req._mappedModel = reqBody.model;
    // G9/G11 可选抬头（默认关）：必须在 dumateReasoning.apply 之前——
    // auto-nothink 要判客户端是否显式给过档位，而它会把不认识的档位剥掉。
    dumateOutboundOptions.apply(reqBody, route);
    // 思考档位：本路径是「最小干预透传」，所以白名单外**不剥**（传什么发什么，
    // 与改造前一致）；白名单内按搭子的四档归一化，含显式 thinking 开关。
    dumateReasoning.apply(reqBody, { mappedModel: reqBody.model, stripUnsupported: false });
    // 出站提示词卫生（两项都是默认关闭的选通开关，见 src/prompt-guard.js）：
    // 合规词零宽空格脱敏（DUMATE_DESENSITIZE=1）+ 超大工具输出截断（DUMATE_TOOL_OUTPUT_CAP）
    promptGuard.desensitizeBody(reqBody);
    promptGuard.capToolOutputs(reqBody, process.env.DUMATE_TOOL_OUTPUT_CAP);
  } else {
    reqBody.model = route.model;
  }

  // 预算统一由 budget.js 判定：glm 的 reasoning 与正文共用一个 max_tokens
  // 预算，小预算会让正文被 reasoning 吃光（实测 max_tokens<=1024 时正文为空，
  // finish_reason=length）。
  // 千问办公不套这一档：实测它的推理与正文分开流（reasoning 2060 字 / 正文
  // 96 字），机制不同，套上搭子的 32768 下限只会把小请求凭空撑大。
  if (route.target.needsBudget) {
    reqBody.max_tokens = resolveBudget(route.target, reqBody.max_tokens, reqBody.model);
  }

  const target = route.target;

  // 千问办公是直连通道（没有本地端口），走 provider 而不是转发。
  // 在 mapModel / 预算之后、转发之前分流——它的 body 构造与搭子不同，
  // 且要经官方 wasm 封装。
  if (target.direct) {
    return await dispatchDirect(req, res, reqBody, route, { startedAt, info, kind: 'openai', region: req._apiKeyRegion || '' })
  }

  // 云端网关（dumate-svc.baidu.com）只在被显式要求时才在流尾补一个 usage 帧；
  // 8980 桌面后端默认就发，所以缺了这行的症状只出现在网页凭证链路上——
  // 请求全部 200，token 全记 0。**必须放在 target.direct 之后**：直连通道的
  // buildBody 不认识这个字段。
  if (reqBody.stream) reqBody.stream_options = { include_usage: true };

  noteSessionKey(req, reqBody);
  const outBody = JSON.stringify(reqBody);

  const upstreamReq = forwardWithFallback(target, '/chat/completions', 'POST', {}, outBody, req, (upstreamRes) => {
    if (upstreamRes.fakeResponse) {
      logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_unavailable' });
      return sendJSON(res, 502, { error: { message: 'DuMate upstream unavailable', type: 'api_error' } });
    }

    // 上游错误（含 429 限流）：不管是流式还是非流式请求，都按 HTTP 状态 + 原错误体回给客户端，
    // 并带上 Retry-After（guard-retry-after-ms 换算）。流式请求若上游直接回 4xx，也不能
    // 用 text/event-stream 的壳子把 JSON 错误塞回去。
    if ((upstreamRes.statusCode || 0) >= 400) {
      return collectAndFinish(upstreamRes, (data) => {
        const status = upstreamRes.statusCode || 502;
        if (data == null) {
          logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_too_large' });
          return sendUpstreamTooLarge(res);
        }
        // 429 的来源（issue #35）：这条分支的 429 一定来自上游响应（错误体原样透传），
        // 体不动（P13-2 口径），来源由响应头与埋点表达，客户端与日志能与「网关自己挡的 429」区分。
        const rls = status === 429 ? 'upstream' : '';
        logRequest(req, res, startedAt, info, status, null, {
          error: 'upstream_error',
          ...(rls ? { rate_limit_source: rls } : {}),
        });
        res.writeHead(status, {
          'Content-Type': 'application/json',
          ...(res._cors || {}),
          ...retryHeadersFromResponse(upstreamRes),
          ...rateLimitSourceHeaders(rls),
          'Content-Length': Buffer.byteLength(data),
        });
        res.end(data);
      });
    }

    if (reqBody.stream) {
      // Pass-through streaming
      res.writeHead(upstreamRes.statusCode, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        ...(res._cors || {}),
      });
      // 上游中途断开时必须主动收尾，否则客户端挂在半开的流上
      // （表现为「输出写到一半就停住，一直不返回」）。
      // 顺路扫 SSE 取真实 usage：流式响应没有单一 usage 字段。
      // usage 只在最后一两个块里，所以只保留尾部固定窗口——原实现一直累积
      // 到 200KB 且从不截断，而流可以活 55 秒以上，并发流就是 N×200KB。
      let seen = '';
      const TAIL = 32768;
      // StringDecoder：跨 chunk 的汉字不能逐块解码（会变 U+FFFD），
      // 而这里要扫的是 SSE 文本里的 usage，乱码会让匹配失准
      const seenDec = new (require('string_decoder').StringDecoder)('utf8');
      upstreamRes.on('data', (c) => {
        markFirstToken(res);
        seen += seenDec.write(c);
        if (seen.length > TAIL) seen = seen.slice(-TAIL);
      });
      // P22-2：客户端中途断开后的**计费对账**。
      //
      // 症状（本项实测）：真流式走 upstreamRes.pipe(res)，客户端断开时 Node 的
      // pipe 只做 unpipe + pause——上游既不结束也不报错。于是 'end' 永远不到，
      // 这一发**不会落埋点**：请求日志里查无此行，key-quota 的 token 桶也漏掉它，
      // 而上游按真实 usage 已经把 token 消耗掉了（P21 定的「计费按上游真实 usage」
      // 在额度桶这一面因此不成立）。连接还会停在暂停态直到上游超时。
      //
      // 修法：客户端走了以后继续把上游读干净（只丢写入、不丢解析）——usage 帧
      // 照常进 seen，收尾照常 logRequest（req._clientGone 会把它归一成 499 +
      // client_cancelled，token 照实入桶）。读的上限由 CLIENT_GONE_DRAIN_MS 给。
      let drainTimer = null;
      const onClientGone = () => {
        if (res.writableEnded) return; // 正常收尾后的 close，不用管
        try { upstreamRes.unpipe(res); } catch (e) { /* 伪响应没有 pipe */ }
        try { upstreamRes.resume(); } catch (e) { /* 已结束 */ }
        if (drainTimer) return;
        drainTimer = setTimeout(() => {
          drainTimer = null;
          try { upstreamRes.destroy(); } catch (e) { /* 已销毁 */ }
        }, CLIENT_GONE_DRAIN_MS);
        if (drainTimer.unref) drainTimer.unref();
      };
      res.once('close', onClientGone);
      const finishStream = () => {
        if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
        logRequest(req, res, startedAt, info, upstreamRes.statusCode, reqlog.usageFromSSE(seen));
        // 已结束还写会抛 ERR_STREAM_WRITE_AFTER_END——同样是未捕获异常，
        // 一样能打挂进程。守卫与 send() 同款。
        if (!res.writableEnded && !res.destroyed) res.end();
      };
      upstreamRes.on('aborted', finishStream);
      upstreamRes.on('error', (e) => {
        // 流已开始后上游正文空闲超时（或被看门狗断开）：给客户端补一个合法
        // SSE 错误帧 + [DONE] 再收尾，不能静默截断成「正常结束」。
        if (!res.writableEnded && !res.destroyed && e
          && (e.code === 'sse_idle_timeout' || e.code === 'stream_idle_timeout')) {
          try {
            res.write(`data: ${JSON.stringify({ error: { message: e.message || 'upstream stream idle timeout', type: 'upstream_timeout', code: 'sse_idle_timeout' } })}\n\n`);
            res.write('data: [DONE]\n\n');
          } catch (err) { /* 写失败不影响收尾 */ }
        }
        finishStream();
      });

      // 网页回落返回的是**伪上游响应**（EventEmitter + statusCode/headers，
      // 见 fallback-web.js）——它没有 pipe 方法。原先这里无条件
      // `upstreamRes.pipe(res)`，回落时抛 `TypeError: upstreamRes.pipe is not
      // a function`：未捕获异常，**直接打挂整个网关进程**（不是单个请求失败，
      // 实测 9082 整个端口消失；9082 为旧开发端口，现统一 9080）。
      //
      // 桌面凭证可用时走的是真响应（IncomingMessage，有 pipe），所以这个洞
      // 只在回落路径上暴露——而卸载客户端后回落恰恰是唯一链路，必现。
      //
      // 真响应仍走 pipe（自带背压处理）；伪响应改为事件转发。两者的 chunk
      // 都是 string（真响应 setEncoding('utf8')，伪响应由 web-pool 透传），
      // res.write 与 StringDecoder 都能直接吃，不必转换。
      const canPipe = typeof upstreamRes.pipe === 'function';
      if (!canPipe) {
        upstreamRes.on('data', (c) => {
          if (res.writableEnded || res.destroyed) return;
          res.write(c);
        });
      }
      upstreamRes.on('end', () => {
        if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
        logRequest(req, res, startedAt, info, upstreamRes.statusCode, reqlog.usageFromSSE(seen));
        // pipe 会自动 end res；伪响应没有 pipe，不自己收尾的话客户端会
        // 永久挂在半开的流上（表现为「内容都到了但请求一直不返回」）。
        if (!canPipe && !res.writableEnded && !res.destroyed) res.end();
      });
      if (canPipe) upstreamRes.pipe(res);
    } else {
      // Pass-through non-streaming
      let data = '';
      let over = false;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        // 上游响应超限（审计 P1-1b）：不把超长体转发给客户端，回 502
        if (over) {
          logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_too_large' });
          return sendUpstreamTooLarge(res);
        }
        let usage = null;
        try {
          const j = JSON.parse(data);
          usage = reqlog.pickUsage(j.usage);
        } catch (e) { /* 非 JSON 就按 0 记 */ }
        logRequest(req, res, startedAt, info, upstreamRes.statusCode, usage);
        res.writeHead(upstreamRes.statusCode, {
          'Content-Type': 'application/json',
          ...(res._cors || {}),
        });
        res.end(data);
      };
      upstreamRes.on('data', (c) => {
        markFirstToken(res);
        if (over) return;
        data += c;
        if (data.length > MAX_UPSTREAM_BYTES) {
          over = true;
          data = '';
        }
      });
      upstreamRes.on('end', finish);
      upstreamRes.on('aborted', finish);
      upstreamRes.on('error', finish);
    }
  });
}

// Rough token estimate. DuMate exposes no tokenizer, so chars/4 is a
// deliberately conservative stand-in that keeps Claude Code happy.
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

// ==================== Google Generative Language (v1beta) Compatible Endpoints ====================

/** Google 路径里的模型名解码；坏百分号编码回 null（由调用方回 400，不能 500）。 */
function decodeGoogleModelPath(raw) {
  try { return decodeURIComponent(raw); } catch (e) { return null; }
}

function sendGoogleInvalidModel(res) {
  return sendJSON(res, 400, { error: { code: 400, message: '模型名百分号编码不合法', status: 'INVALID_ARGUMENT' } });
}

async function handleGoogleModels(req, res) {
  // 清单来自与 /v1/models **同一个构建函数**（P1-4）：五通道、路由组、桌面清单名、
  // 可用性探针判死、hiddenModels、key 通道绑定全部共用一份判据。
  // 以前这里是硬编码的 4 个名字——generateContent 早已支持五通道分流，
  // 而列表一个都不列，Google 形态客户端（含 SDK 的自动列模型）拿到的是错目录。
  //
  // dropIds 的原因：dumate-points 是「零消耗读余额」伪模型，只有 OpenAI 与
  // Anthropic 两个入口有拦截处理器（handlePointsModel）。列在这里而
  // generateContent 接不住，等于给客户端埋一个「选了必失败」的名字——
  // 与「只列调得通的」这条既有纪律（TRAE 宝只列两个实测可通模型）同一个标准。
  const rows = await buildModelRows({
    apiKey: req._apiKey || null,
    dropIds: new Set([dumatePoints.NAME]),
  });
  const models = rows.map(toGoogleModel);
  // hiddenModels 已在 buildModelRows 里按 {id} 形状过滤过（applyHiddenModels
  // 比对裸名），这里不再重复过滤——重复过滤本身无害，但两处口径迟早漂移。
  sendJSON(res, 200, { models });
}

// 单模型检索（P3 批 B 项）：`GET /v1beta/models/{name}`。
// 与清单同一份 buildModelRows（hiddenModels / 可用性判死 / key 通道绑定同口径）+
// 同一个 toGoogleModel 形状函数；dumate-points 与清单一样剔除（本入口接不住）。
async function handleGoogleRetrieveModel(req, res, rawName) {
  const id = decodeGoogleModelPath(rawName);
  if (id == null) return sendGoogleInvalidModel(res);
  const rows = await buildModelRows({
    apiKey: req._apiKey || null,
    dropIds: new Set([dumatePoints.NAME]),
  });
  const hit = rows.find((m) => String(m.id) === id);
  if (!hit) {
    return sendJSON(res, 404, {
      error: {
        code: 404,
        message: `models/${id} is not found for API version v1beta, or is not supported for generateContent.`,
        status: 'NOT_FOUND',
      },
    });
  }
  return sendJSON(res, 200, toGoogleModel(hit));
}

// Google `:countTokens`（P3 批 A 项）：Gemini SDK 的 `model.count_tokens()` 标配调用。
// 只做本地估算（estimateGoogleTokens，字符数/4），**零上游调用、零计费**，
// 与 Anthropic `/v1/messages/count_tokens` 同一口径；因此也不需要走通道路由，
// 任何模型名（含 `qwen/pro`、`%2F` 编码形态）都直接回 `{ totalTokens }`。
async function handleGoogleCountTokens(req, res) {
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req, '/v1beta:countTokens');
  const pg = parseJsonBody(bodyStr, { allowEmpty: true });
  if (pg.err) {
    return sendJSON(res, 400, { error: { code: 400, message: invalidJsonMessage(pg), status: 'INVALID_ARGUMENT' } });
  }
  const gctShapeErr = validateGoogleBody(pg.value);
  if (gctShapeErr) return sendGoogleError(res, 400, gctShapeErr);
  return sendJSON(res, 200, { totalTokens: estimateGoogleTokens(pg.value) });
}

// Google 错误封套（P5/P6-D）：{ error: { code, message, status } }，status 映射单一来源
// 在 src/protocol-error.js（9080/9084 同 require）。
function sendGoogleError(res, status, message) {
  const code = Number(status) || 500;
  return sendJSON(res, code, googleErrorBody(code, message));
}

// Google Embeddings（P5 批 B 项）：`:embedContent` / `:batchEmbedContents` 桥接 WorkBuddy
// 嵌入（bge-m3）——与 `/v1/embeddings` 同一条上游链路（src/workbuddy/embeddings.js），
// 只是把 Gemini 协议形状翻译进来/出去。模型名归一化/维度校验/响应映射在 src/google.js
// 纯函数里（parseGoogleEmbedRequest / openAIEmbedToGoogle），这里只管 I/O 与埋点。
async function handleGoogleEmbedContent(req, res, isBatch, pathModel) {
  const startedAt = Date.now();
  req._logPath = isBatch ? '/v1beta:batchEmbedContents' : '/v1beta:embedContent';
  req._channel = 'workbuddy';
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req, isBatch ? '/v1beta:batchEmbedContents' : '/v1beta:embedContent');
  const pb = parseJsonBody(bodyStr);
  if (pb.err) {
    const msg = invalidJsonMessage(pb);
    logRequest(req, res, startedAt, { model: `workbuddy/${normalizeEmbedModel(pathModel)}`, stream: false, messages: 0 },
      400, null, { media: 'embeddings', error: msg });
    return sendGoogleError(res, 400, msg);
  }
  const parsed = parseGoogleEmbedRequest(pb.value, pathModel, isBatch);
  if (parsed.error) {
    logRequest(req, res, startedAt, { model: `workbuddy/${normalizeEmbedModel(pathModel)}`, stream: false, messages: 0 },
      400, null, { media: 'embeddings', error: parsed.error });
    return sendGoogleError(res, 400, parsed.error);
  }
  const emb = require('./workbuddy/embeddings');
  const region = req._apiKeyRegion === 'intl' ? 'global' : (req._apiKeyRegion || 'cn');
  try {
    const r = await emb.sendEmbeddings({ input: parsed.inputs, model: parsed.model }, { region });
    const mapped = openAIEmbedToGoogle(r, { batch: isBatch, outputDimensionality: parsed.outputDimensionality });
    if (mapped.error) {
      logRequest(req, res, startedAt, { model: `workbuddy/${parsed.model}`, stream: false, messages: 0 },
        400, null, { media: 'embeddings', error: mapped.error });
      return sendGoogleError(res, 400, mapped.error);
    }
    logRequest(req, res, startedAt, { model: `workbuddy/${r.model}`, stream: false, messages: 0 }, 200, null, {
      media: 'embeddings', items: parsed.inputs.length,
      prompt_tokens: r.usage ? r.usage.prompt_tokens : null,
    });
    return sendJSON(res, 200, mapped.response);
  } catch (e) {
    const status = Number(e.statusCode) || 502;
    logRequest(req, res, startedAt, { model: `workbuddy/${parsed.model}`, stream: false, messages: 0 },
      status, null, { media: 'embeddings', error: e.message });
    return sendGoogleError(res, status, e.message);
  }
}

async function handleGoogleGenerateContent(req, res, isStream, pathModel) {
  const startedAt = Date.now();
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req, '/v1beta:generateContent');
  let googleReq;
  const pg = parseJsonBody(bodyStr);
  if (pg.err) {
    return sendJSON(res, 400, { error: { code: 400, message: invalidJsonMessage(pg), status: 'INVALID_ARGUMENT' } });
  }
  googleReq = pg.value;
  const gShapeErr = validateGoogleBody(googleReq);
  if (gShapeErr) return sendGoogleError(res, 400, gShapeErr);

  googleReq.stream = isStream;
  // Google 的模型名在 URL 路径上，body 里没有，埋点要显式带上
  const info = reqlog.describeRequest(googleReq, pathModel);
  req._logPath = '/v1beta:generateContent';

  // 把 URL 上的模型名落回 body 再转换：通道分流读的是 openaiReq.model，
  // 不落这一步它会一直是 undefined，`qwen/` / `traework/` 前缀随之丢失、
  // 静默判成搭子。转换层刻意不再自己 mapModel，映射交给下面的 needsModelMap。
  googleReq.model = pathModel;
  const openaiReq = googleToOpenAI(googleReq);
  req._mappedModel = openaiReq.model;

  // 通道分流：Google 路径的模型名来自 URL，googleToOpenAI 已把它落到
  // openaiReq.model，所以这里与 chat 路径共用同一套解析。claude-* 路由名
  // 按 key 通道重写，同 chat 路径。
  const _cl = modelmap.normalizeIncomingModel(openaiReq.model, req._apiKey && req._apiKey.channel);
  if (_cl) openaiReq.model = _cl;
  const route = router.resolveWithGroup(openaiReq.model, { key: req._apiKey || null });
  // 组的择优事实**先记**：全不可用时同样要留下「命中哪个组、跳过了谁」，
  // 否则那条 503 在日志里只剩一句被截断的文本（attempts 上限 90 字符）。
  noteRouteGroup(req, res, route);
  if (route.error) {
    logGateReject(req, res, startedAt, info, route.errorStatus || 400, route.channel || '', route.error);
    if (route.errorStatus === 503) return sendJSON(res, 503, routeGroupErrorBody(req, req.url, route.error));
    return sendJSON(res, route.errorStatus || 400, { error: { message: route.error, code: route.errorStatus || 400, status: 'INVALID_ARGUMENT' } });
  }
  const avail = router.availability(route.channel);
  if (!avail.ok) {
    logGateReject(req, res, startedAt, info, 503, route.channel, avail.reason);
    return sendJSON(res, 503, { error: { message: `channel ${route.channel} unavailable: ${avail.reason}`, code: 503, status: 'UNAVAILABLE' } });
  }
  req._channel = route.channel;

  if (route.target.needsModelMap) {
    openaiReq.model = mapModel(route.model, { catalog: catalogLink() });
    req._mappedModel = openaiReq.model;
    // G9/G11 可选抬头（默认关）：在 thinking 归一化之前（见 OpenAI 分支同款注释）
    dumateOutboundOptions.apply(openaiReq, route);
    // 思考档位同 chat 路径：透传语义，白名单外不剥；白名单内归一化
    dumateReasoning.apply(openaiReq, { mappedModel: openaiReq.model, stripUnsupported: false });
  } else {
    openaiReq.model = route.model;
    req._mappedModel = route.model;
  }
  if (route.target.needsBudget) {
    openaiReq.max_tokens = resolveBudget(route.target, openaiReq.max_tokens, openaiReq.model);
  }
  // 出站提示词卫生（搭子路径；默认关闭的选通开关，见 src/prompt-guard.js）
  if (route.target.needsModelMap) {
    promptGuard.desensitizeBody(openaiReq);
    promptGuard.capToolOutputs(openaiReq, process.env.DUMATE_TOOL_OUTPUT_CAP);
  }
  const target = route.target;
  // 内联图片上限（P1-6）：默认不限；超限时给一句能照做的错，并把它记进闸门日志
  await fixDumateOutbound(req, openaiReq, route);
  if (enforceImageBudget(req, res, openaiReq, { startedAt, info })) return;
  if (target.direct) {
    openaiReq.stream = isStream;
    return await dispatchDirect(req, res, openaiReq, route, { startedAt, info, kind: 'google', region: req._apiKeyRegion || '' })
  }
  // 同 handleOpenAIChat：云端只在被显式要求时回流 usage 帧。
  if (isStream) openaiReq.stream_options = { include_usage: true };
  noteSessionKey(req, openaiReq);
  const outBody = JSON.stringify(openaiReq);
  forwardWithFallback(target, '/chat/completions', 'POST', {}, outBody, req, (upstreamRes) => {
    if (upstreamRes.fakeResponse) {
      logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_unavailable' });
      return sendJSON(res, 502, { error: { code: 502, message: 'DuMate upstream unavailable', status: 'UNAVAILABLE' } });
    }

    // 上游报错时必须把状态码透出去。原实现在这里不检查 statusCode 就
    // writeHead(200)，于是 429/500 被翻译成「HTTP 200 + 空候选」，
    // 客户端以为成功、拿到的却是空回答。
    if (upstreamRes.statusCode >= 400) {
      return collectAndFinish(upstreamRes, (data) => {
        if (data == null) {
          logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_too_large' });
          return sendUpstreamTooLarge(res, req, '/v1beta:generateContent');
        }
        const status = upstreamRes.statusCode;
        // 429 的来源（issue #35）：这条分支的 429 来自上游响应 → 'upstream'。
        const rls = status === 429 ? 'upstream' : '';
        logRequest(req, res, startedAt, info, status, null, {
          error: 'upstream_error',
          ...(rls ? { rate_limit_source: rls } : {}),
        });
        // P16-2：与 9084 的 Google 上游失败同源（googleErrorBody + Retry-After）。
        // 手写体曾经把 502 映射成 UNKNOWN/INTERNAL，与 googleErrorStatus 的
        // 「5xx → UNAVAILABLE（可重试）」漂移。
        const out = upstreamErrorBody(req, req.url, status, 'Upstream error: ' + data.substring(0, 300), { source: rls });
        sendJSON(res, out.status, out.body, { ...retryHeadersFromResponse(upstreamRes), ...rateLimitSourceHeaders(rls) });
      });
    }

    if (isStream) {
      // Google streaming supports both ?alt=sse and bare streamGenerateContent.
      translateStreamToGoogle(upstreamRes, res, googleReq.model, (usage, status) => {
        logRequest(req, res, startedAt, info, status, usage);
      });
    } else {
      let data = '';
      let over = false;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        // 上游响应超限（审计 P1-1b）：回 502，不解析超长体
        if (over) {
          logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_too_large' });
          return sendUpstreamTooLarge(res, req, '/v1beta:generateContent');
        }
        try {
          const openaiResp = JSON.parse(data);
          // P18-3：上游 200 但一个内容载体字段都没有（空信封 / 被中间层清空 / 换字段名）。
          // 直接翻译会得到「200 + 正文为空 + finishReason STOP」的**伪成功**：客户端以为
          // 模型什么都没说，埋点却记一条成功。P17 只在 web-pool 那条链上补了这条判据，
          // 搭子/桌面链路（forwardWithFallback → 真上游）漏了，这里补上；文案与 9084 同源。
          if (!upstreamShape.usable(openaiResp)) {
            const out = upstreamErrorBody(req, req.url, 502, 'Upstream response missing required fields');
            logRequest(req, res, startedAt, info, out.status, null, { error: 'upstream_missing_fields' });
            return sendJSON(res, out.status, out.body, retryHeadersFromResponse(upstreamRes));
          }
          logRequest(req, res, startedAt, info, 200, reqlog.pickUsage(openaiResp.usage));
          res.writeHead(200, {
            'Content-Type': 'application/json',
            ...(res._cors || {}),
          });
          res.end(JSON.stringify(openAIToGoogle(openaiResp, googleReq.model)));
        } catch (e) {
          logRequest(req, res, startedAt, info, 502, null, { error: 'parse_error' });
          // P16-2：与 9084 的 sendUpstreamInvalidJson 同文案同形状。
          // 旧实现写 INTERNAL，Gemini SDK 视为不可重试；而「上游回 HTML 拦截页」恰是暂时性的。
          const out = upstreamErrorBody(req, req.url, 502, 'Upstream returned invalid JSON');
          sendJSON(res, out.status, out.body, retryHeadersFromResponse(upstreamRes));
        }
      };
      upstreamRes.on('data', (c) => {
        if (over) return;
        data += c;
        if (data.length > MAX_UPSTREAM_BYTES) {
          over = true;
          data = '';
        }
      });
      upstreamRes.on('end', finish);
      upstreamRes.on('aborted', finish);
      upstreamRes.on('error', finish);
    }
  });
}

// ==================== OpenAI Responses API (Codex CLI) ====================

async function handleOpenAIResponses(req, res) {
  const startedAt = Date.now();
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req);
  let reqBody;
  const pr = parseJsonBody(bodyStr);
  if (pr.err) {
    return sendJSON(res, 400, { error: { message: invalidJsonMessage(pr), type: 'invalid_request_error' } });
  }
  reqBody = pr.value;
  const rShapeErr = validateResponsesBody(reqBody);
  if (rShapeErr) {
    return sendJSON(res, 400, { error: { message: rShapeErr, type: 'invalid_request_error' } });
  }

  const isStream = reqBody.stream !== false; // Codex 默认流式
  const info = reqlog.describeRequest(reqBody);
  req._logPath = '/v1/responses';

  const openaiReq = responsesToOpenAI(reqBody, isStream);
  req._mappedModel = openaiReq.model;

  // 通道分流：Codex 的 responses 接口同样支持 qwen/ 前缀。claude-* 路由名
  //（Claude Desktop 3p 直连）按 key 通道重写，同 chat 路径。
  const _cl = modelmap.normalizeIncomingModel(openaiReq.model, req._apiKey && req._apiKey.channel);
  if (_cl) openaiReq.model = _cl;
  const route = router.resolveWithGroup(openaiReq.model, { key: req._apiKey || null });
  // 组的择优事实**先记**：全不可用时同样要留下「命中哪个组、跳过了谁」，
  // 否则那条 503 在日志里只剩一句被截断的文本（attempts 上限 90 字符）。
  noteRouteGroup(req, res, route);
  if (route.error) {
    logGateReject(req, res, startedAt, info, route.errorStatus || 400, route.channel || '', route.error);
    // P13-2：路由组全不可用 503 用服务端封套（P9-A 补齐 Responses 入口）。
    if (route.errorStatus === 503) return sendJSON(res, 503, routeGroupErrorBody(req, req.url, route.error));
    return sendJSON(res, route.errorStatus || 400, { error: { message: route.error, type: 'invalid_request_error', code: route.errorStatus || 400 } });
  }
  const avail = router.availability(route.channel);
  if (!avail.ok) {
    logGateReject(req, res, startedAt, info, 503, route.channel, avail.reason);
    return sendJSON(res, 503, { error: { message: `channel ${route.channel} unavailable: ${avail.reason}`, type: 'api_error' } });
  }
  req._channel = route.channel;

  if (route.target.needsModelMap) {
    openaiReq.model = mapModel(route.model, { catalog: catalogLink() });
    req._mappedModel = openaiReq.model;
    // G9/G11 可选抬头（默认关）：在 thinking 归一化之前（见 OpenAI 分支同款注释）
    dumateOutboundOptions.apply(openaiReq, route);
    // 思考档位：翻译层产出的是 reasoning_effort。白名单模型按搭子四档归一化
    // （含显式 thinking 开关）；其余模型仍剥掉——翻译层加的字段不进云端，
    // 与 2026-10-30 起的既有行为一致。
    dumateReasoning.apply(openaiReq, { mappedModel: openaiReq.model });
    // 图像保真透传（2026-10-31 真机实证）：搭子上游认 OpenAI 标准 image_url
    // part（data URI，网页凭证与桌面链路均 200 且能识别颜色），不再压回占位
    // 文本。此前「上游不支持图像」是能力边界误判
  } else {
    openaiReq.model = route.model;
    req._mappedModel = route.model;
  }
  if (route.target.needsBudget) {
    openaiReq.max_tokens = resolveBudget(route.target, openaiReq.max_tokens, openaiReq.model);
  }
  // 出站提示词卫生（搭子路径；默认关闭的选通开关，见 src/prompt-guard.js）
  if (route.target.needsModelMap) {
    promptGuard.desensitizeBody(openaiReq);
    promptGuard.capToolOutputs(openaiReq, process.env.DUMATE_TOOL_OUTPUT_CAP);
  }
  const target = route.target;
  // 内联图片上限（P1-6）：默认不限；超限时给一句能照做的错，并把它记进闸门日志
  await fixDumateOutbound(req, openaiReq, route);
  if (enforceImageBudget(req, res, openaiReq, { startedAt, info })) return;
  if (target.direct) {
    openaiReq.stream = isStream;
    return await dispatchDirect(req, res, openaiReq, route, { startedAt, info, kind: 'responses', region: req._apiKeyRegion || '' })
  }
  // 同 handleOpenAIChat：云端只在被显式要求时回流 usage 帧。
  if (isStream) openaiReq.stream_options = { include_usage: true };
  noteSessionKey(req, openaiReq);
  const outBody = JSON.stringify(openaiReq);
  forwardWithFallback(target, '/chat/completions', 'POST', {}, outBody, req, (upstreamRes) => {
    if (upstreamRes.fakeResponse) {
      logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_unavailable' });
      return sendJSON(res, 502, { error: { message: 'DuMate upstream unavailable', type: 'api_error' } });
    }
    if (!upstreamRes.statusCode || upstreamRes.statusCode >= 400) {
      return collectAndFinish(upstreamRes, (data) => {
        if (data == null) {
          logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_too_large' });
          return sendUpstreamTooLarge(res);
        }
        const status = upstreamRes.statusCode || 502;
        // 429 的来源（issue #35）：这条分支的 429 来自上游响应 → 'upstream'。
        const rls = status === 429 ? 'upstream' : '';
        logRequest(req, res, startedAt, info, status, null, {
          error: 'upstream_error',
          ...(rls ? { rate_limit_source: rls } : {}),
        });
        // P13-2：与 Anthropic 入口同一份消息提取与稳定 code（429→rate_limit_error）。
        let msg = 'Upstream error';
        try {
          const j = JSON.parse(data);
          const e = j && j.error;
          if (e && typeof e.message === 'string') msg = e.message;
          else if (e && typeof e === 'string') msg = e;
          else if (j && typeof j.message === 'string') msg = j.message;
        } catch (e) { /* 非 JSON 保留通用文案 + 截断原文 */ }
        if (msg === 'Upstream error' && data.trim()) msg = 'Upstream error: ' + data.trim().slice(0, 300);
        const out = upstreamErrorBody(req, req.url, status, msg, { source: rls });
        sendJSON(res, out.status, out.body, { ...retryHeadersFromResponse(upstreamRes), ...rateLimitSourceHeaders(rls) });
      });
    }

    if (isStream) {
      translateStreamToResponses(upstreamRes, res, reqBody.model, (usage, status, extra) => {
        logRequest(req, res, startedAt, info, status, usage, extra);
      });
    } else {
      collectAndFinish(upstreamRes, (data) => {
        if (data == null) {
          logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_too_large' });
          return sendUpstreamTooLarge(res);
        }
        try {
          const openaiResp = JSON.parse(data);
          logRequest(req, res, startedAt, info, 200, reqlog.pickUsage(openaiResp.usage));
          sendJSON(res, 200, openAIToResponse(openaiResp, reqBody.model));
        } catch (e) {
          logRequest(req, res, startedAt, info, 502, null, { error: 'parse_error' });
          // P16-2：与 9084 同封套（稳定 code=upstream_error），不再手写无 code 的 OpenAI 形状。
          const out = upstreamErrorBody(req, req.url, 502, 'Upstream returned invalid JSON');
          sendJSON(res, out.status, out.body, retryHeadersFromResponse(upstreamRes));
        }
      });
    }
  });
}

// ==================== Anthropic Compatible Endpoints ====================

async function handleAnthropicMessages(req, res) {
  const startedAt = Date.now();
  const bodyStr = await readBody(req);
  if (bodyStr == null) return sendBodyTooLarge(res, req, '/v1/messages');
  let anthropicReq;
  const pa = parseJsonBody(bodyStr);
  if (pa.err) {
    return sendJSON(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: invalidJsonMessage(pa) } });
  }
  anthropicReq = pa.value;
  const aShapeErr = validateAnthropicBody(anthropicReq);
  if (aShapeErr) {
    return sendJSON(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: aShapeErr } });
  }

  const info = reqlog.describeRequest(anthropicReq);
  req._logPath = '/v1/messages';

  // 通道分流**必须在转换之前**：工具模式按通道选（直连通道转发结构化工具、
  // 搭子保持文本降级），而模式要在调用转换时就定下来。模型名直接取
  // anthropicReq.model——转换不会改它（映射在下面的 needsModelMap 分支里做）。
  // Claude Desktop 3p 直连（Anthropic 协议）的 claude-* 路由名按 key 通道
  // 重写——这是 Desktop 直连的主路径，同 chat 路径的幂等重写。
  const _cl = modelmap.normalizeIncomingModel(anthropicReq.model, req._apiKey && req._apiKey.channel);
  if (_cl) anthropicReq.model = _cl;
  const route = router.resolveWithGroup(anthropicReq.model, { key: req._apiKey || null });
  // 组的择优事实**先记**：全不可用时同样要留下「命中哪个组、跳过了谁」，
  // 否则那条 503 在日志里只剩一句被截断的文本（attempts 上限 90 字符）。
  noteRouteGroup(req, res, route);
  if (route.error) {
    logGateReject(req, res, startedAt, info, route.errorStatus || 400, route.channel || '', route.error);
    if (route.errorStatus === 503) return sendJSON(res, 503, routeGroupErrorBody(req, req.url, route.error));
    return sendJSON(res, route.errorStatus || 400, { type: 'error', error: { type: 'invalid_request_error', message: route.error } });
  }
  // dumate-points 伪模型（2026-11-07 融合项 P0-1）：Claude Code 全程走本入口，
  // 不拦这里它就查不了余额。同样在 availability 之前（理由见 chat 路径）。
  if (route.channel === 'dumate' && route.model === dumatePoints.NAME) {
    return await handlePointsModel(req, res, { protocol: 'anthropic', stream: !!anthropicReq.stream, startedAt, info });
  }
  const avail = router.availability(route.channel);
  if (!avail.ok) {
    logGateReject(req, res, startedAt, info, 503, route.channel, avail.reason);
    // P19-1：补稳定 code（Anthropic 侧没有数字 code，字符串 code 是机器可判的那一位）
    return sendJSON(res, 503, { type: 'error', error: { type: 'api_error', code: 'channel_unavailable', message: `channel ${route.channel} unavailable: ${avail.reason}` } });
  }
  req._channel = route.channel;

  // Convert to OpenAI format。**四条通道一律开 nativeTools**：不开的话 Anthropic
  // 的 tools 会被整段丢弃，模型收不到工具定义，只能在正文里吐 `<seed:tool_call>`
  // 文本式调用——Claude Code 拿不到 tool_use 块，直接判定回合结束
  // （表现为「很快就输出、任务没做」）。
  //
  // 搭子（needsModelMap）原先保持文本降级，理由是「上游不支持 function calling」。
  // 2026-10-31 实测推翻：`glm-5` + tools 在应用链路 `/gateway/apis/v1/chat/completions`
  // 上非流式返回 tool_calls、流式返回完整 delta.tool_calls（id/name/arguments）
  // 与 finish_reason=tool_calls。降级只是历史能力误判，不是上游边界。
  const openaiReq = anthropicToOpenAI(anthropicReq, { nativeTools: true });
  req._mappedModel = openaiReq.model;

  if (route.target.needsModelMap) {
    openaiReq.model = mapModel(route.model, { catalog: catalogLink() });
    req._mappedModel = openaiReq.model;
    // G9/G11 可选抬头（默认关）：在 thinking 归一化之前（见 OpenAI 分支同款注释）
    dumateOutboundOptions.apply(openaiReq, route);
    // 思考档位：anthropicToOpenAI 已把 thinking.effort / budget_tokens 区间
    // 翻成 reasoning_effort（见 effort-passthrough 单测）。白名单模型按搭子
    // 四档归一化；其余仍剥掉，与既有行为一致。
    dumateReasoning.apply(openaiReq, { mappedModel: openaiReq.model });
    // 图像保真透传（同 Google 路径：搭子上游认 image_url part，2026-10-31 实测）
  } else {
    openaiReq.model = route.model;
    req._mappedModel = route.model;
  }
  if (route.target.needsBudget) {
    openaiReq.max_tokens = resolveBudget(route.target, openaiReq.max_tokens, openaiReq.model);
  }
  // 出站提示词卫生（搭子路径；默认关闭的选通开关，见 src/prompt-guard.js）
  if (route.target.needsModelMap) {
    promptGuard.desensitizeBody(openaiReq);
    promptGuard.capToolOutputs(openaiReq, process.env.DUMATE_TOOL_OUTPUT_CAP);
  }
  const target = route.target;
  // 内联图片上限（P1-6）：默认不限；超限时给一句能照做的错，并把它记进闸门日志
  await fixDumateOutbound(req, openaiReq, route);
  if (enforceImageBudget(req, res, openaiReq, { startedAt, info })) return;
  if (target.direct) {
    openaiReq.stream = !!anthropicReq.stream;
    return await dispatchDirect(req, res, openaiReq, route, { startedAt, info, kind: 'anthropic', region: req._apiKeyRegion || '' })
  }
  // Ask the upstream for a usage-bearing final chunk so we can report real
  // token counts instead of zeroes. Harmless if the upstream ignores it.
  if (anthropicReq.stream) openaiReq.stream_options = { include_usage: true };
  noteSessionKey(req, openaiReq);
  const outBody = JSON.stringify(openaiReq);

  forwardWithFallback(target, '/chat/completions', 'POST', {}, outBody, req, (upstreamRes) => {
    if (upstreamRes.fakeResponse) {
      logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_unavailable' });
      // P19-1：补稳定 code（与非流式 502 出口同一词汇，客户端不必按文案猜）
      return sendJSON(res, 502, { type: 'error', error: { type: 'api_error', code: 'upstream_unavailable', message: 'DuMate upstream unavailable' } });
    }

    // 上游错误必须先于翻译分支处理：429/4xx 的 JSON 错误体交给 Anthropic 翻译器
    // 只会被当成一帧没有 delta 的数据丢掉，客户端拿不到错误原因。
    if (!upstreamRes.statusCode || upstreamRes.statusCode >= 400) {
      return collectAndFinish(upstreamRes, (data) => {
        const status = upstreamRes.statusCode || 502;
        if (data == null) {
          logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_too_large' });
          return sendUpstreamTooLarge(res, req, '/v1/messages');
        }
        let msg = 'Upstream error';
        try {
          const j = JSON.parse(data);
          const e = j && j.error;
          if (e && typeof e.message === 'string') msg = e.message;
          else if (e && typeof e === 'string') msg = e;
          else if (j && typeof j.message === 'string') msg = j.message;
        } catch (e) { /* 非 JSON 保留通用文案 + 截断原文 */ }
        if (msg === 'Upstream error' && data.trim()) msg = 'Upstream error: ' + data.trim().slice(0, 300);
        // 429 的来源（issue #35）：这条分支的 429 来自上游响应 → 'upstream'。
        const rls = status === 429 ? 'upstream' : '';
        logRequest(req, res, startedAt, info, status, null, {
          error: 'upstream_error',
          ...(rls ? { rate_limit_source: rls } : {}),
        });
        // P13-2：三入口同一份封套 helper（补稳定 code）。
        const out = upstreamErrorBody(req, req.url || '/v1/messages', status, msg, { source: rls });
        sendJSON(res, out.status, out.body, { ...retryHeadersFromResponse(upstreamRes), ...rateLimitSourceHeaders(rls) });
      });
    }

    if (anthropicReq.stream) {
      // Translate OpenAI SSE stream to Anthropic SSE events
      translateStreamToAnthropic(upstreamRes, res, anthropicReq.model, (usage, status) => {
        logRequest(req, res, startedAt, info, status, usage);
      });
    } else {
      // Non-streaming: collect and translate
      collectAndFinish(upstreamRes, (data) => {
        if (data == null) {
          logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_too_large' });
          return sendUpstreamTooLarge(res, req, '/v1/messages');
        }
        try {
          const openaiResp = JSON.parse(data);
          // P19-1：上游 200 + 合法 JSON 但没有内容载体字段（{} / 只有 id+usage）时，
          // openAIToAnthropic 会把它翻成一条 content:[] 的**合法空消息**——客户端看到
          // 「模型什么都没说」并记一次成功。判据复用 src/upstream-shape.js（P17 已建，
          // 只看载体字段在不在），与 9084 三个 handler、9080 Google 非流式同一份。
          // 这是 P18-3 的漏网格：那批只接了 Google 非流式。
          if (!upstreamShape.usable(openaiResp)) {
            logRequest(req, res, startedAt, info, 502, null, { error: 'upstream_missing_fields' });
            const mo = upstreamErrorBody(req, req.url || '/v1/messages', 502, upstreamShape.MISSING_FIELDS_MESSAGE);
            sendJSON(res, mo.status, mo.body, retryHeadersFromResponse(upstreamRes));
            return;
          }
          const anthropicResp = openAIToAnthropic(openaiResp, anthropicReq.model);
          logRequest(req, res, startedAt, info, upstreamRes.statusCode, reqlog.pickUsage(openaiResp.usage));
          sendJSON(res, 200, anthropicResp);
        } catch (e) {
          // P16-2：Anthropic 路径的解析失败同样走稳定封套（code=upstream_error）；
          // 旧实现既没 code 也没埋点，客户端与排查都看不出是解析失败。
          logRequest(req, res, startedAt, info, 502, null, { error: 'parse_error' });
          const out = upstreamErrorBody(req, req.url || '/v1/messages', 502, 'Upstream returned invalid JSON');
          sendJSON(res, out.status, out.body, retryHeadersFromResponse(upstreamRes));
        }
      });
    }
  });
}

// Translate OpenAI SSE stream to Anthropic SSE stream
function translateStreamToAnthropic(upstreamRes, res, originalModel, onDone) {
  let finished = false;
  const finish = (status) => {
    if (finished) return;
    finished = true;
    if (onDone) onDone({ input: inputTokens, output: outputTokens, total: inputTokens + outputTokens }, status);
  };
  // 延迟发头 + 安全写：上游在流里报错（402/400）时头还没发，
  // catch 分支能回正经的 4xx JSON 而不是一个没有终结事件的空流。
  const w = makeSSEWriter(res);

  // Send message_start
  const msgId = 'msg_' + Date.now() + Math.random().toString(36).substring(2, 8);
  const sendEvent = (event, data) => w.event(event, data);

  sendEvent('message_start', {
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: originalModel || 'claude-3-5-sonnet-20241022',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 }
    }
  });

  let buffer = '';
  // StringDecoder：跨 chunk 的多字节汉字不能逐块解码，否则出现 U+FFFD
  const decoder = new (require('string_decoder').StringDecoder)('utf8');
  let blockIndex = -1;
  let currentBlockType = null; // 'thinking' or 'text'
  let hasText = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let cacheCreation = 0;
  let lastFinishReason = null;
  // P19-3：流式成功/失败判据。上游 SSE 里可能根本没有内容帧（零字节收尾），
  // 也可能把错误放在一帧 data: {"error":{...}} 里——旧实现两种都当没看见，
  // 收尾时补一个空 text 块 + message_stop，客户端把它当**合法空回合**（不重试）。
  //   sawFrame：见过任何一帧内容载体（choices 数组，含空数组 / usage 帧）
  //   streamErr：上游在流里明说的错误（code/message）
  let sawFrame = false;
  let streamErr = null;
  // Anthropic 的 usage 口径：input_tokens **不含**缓存，缓存单独报在
  // cache_read_input_tokens。上游的 prompt_tokens 含缓存，所以出口要减。
  const usageOut = () => ({
    input_tokens: Math.max(0, inputTokens - cachedTokens),
    output_tokens: outputTokens,
    cache_read_input_tokens: cachedTokens,
    cache_creation_input_tokens: cacheCreation,
  });
  // 工具调用缓冲。**刻意缓冲到流末再发**，两个理由：
  //   1. Anthropic 的 content block 是**顺序**的（必须关掉前一个才能开下一个），
  //      而上游的多个 tool_call 增量会按 index 交错到达。实时发块会让「往已关闭
  //      的块写 delta」必然发生。
  //   2. content_block_start 一旦发出就不能改 name，而实测上游的后续增量帧
  //      name 是空串、只有首帧带名。缓冲后流末一定拿得到名字。
  // 代价是工具调用不「流式」——它本身只有几十到几百 token，延迟可忽略。
  const toolBuf = new Map(); // tool_call index -> { id, name, args }

  upstreamRes.on('data', (chunk) => {
    // 首个上游字节到达即记首字（口径同另外两个翻译器）。
    markFirstToken(res);
    buffer += decoder.write(chunk);
    const lines = buffer.split('\n');
    buffer = lines.pop(); // keep incomplete line

    for (const line of lines) handleLine(line);
  });
  // P9-C：Anthropic 流式单行处理抽成函数，end 时对残留 buffer 再跑一次（末帧无尾换行不丢）
  function handleLine(line) {
    if (!line.startsWith('data: ')) return;
    const dataStr = line.substring(6).trim();
    if (dataStr === '[DONE]') return;

    try {
      const chunk = JSON.parse(dataStr);
      // P19-3：错误帧先认出来（形状：{"error":{"code":429,"message":"..."}} 或 {type:'error'}）。
      // 不能顺手当数据帧丢掉——那正是「上游明说限流、客户端却看到正常空回合」的成因。
      if (chunk && (chunk.error || chunk.type === 'error')) {
        if (!streamErr) {
          streamErr = (chunk.error && typeof chunk.error === 'object') ? chunk.error : { message: 'upstream error' };
        }
        return;
      }
      // 内容载体判据与 upstream-shape 同源：choices 在（哪怕空数组）= 上游确实回答了；
      // 只有元数据的帧不算。
      if (chunk && (Array.isArray(chunk.choices) || chunk.usage)) sawFrame = true;
      if (chunk.usage) {
        if (chunk.usage.prompt_tokens != null) inputTokens = chunk.usage.prompt_tokens;
        if (chunk.usage.completion_tokens != null) outputTokens = chunk.usage.completion_tokens;
        const c = cachedTokensOf(chunk.usage);
        if (c > 0) cachedTokens = c;
        const cc = Number(chunk.usage.cache_creation_input_tokens);
        if (Number.isFinite(cc) && cc > 0) cacheCreation = cc;
      }
      const delta = chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
      if (!delta) return;

      // Reasoning content -> thinking block
      if (delta.reasoning_content) {
        if (currentBlockType !== 'thinking') {
          // Close previous block
          if (blockIndex >= 0) {
            sendEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
          }
          blockIndex++;
          currentBlockType = 'thinking';
          sendEvent('content_block_start', {
            type: 'content_block_start',
            index: blockIndex,
            content_block: { type: 'thinking', thinking: '' }
          });
        }
        sendEvent('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'thinking_delta', thinking: delta.reasoning_content }
        });
      }

      // Content -> text block
      if (delta.content) {
        if (currentBlockType !== 'text') {
          if (blockIndex >= 0) {
            sendEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
          }
          blockIndex++;
          currentBlockType = 'text';
          sendEvent('content_block_start', {
            type: 'content_block_start',
            index: blockIndex,
            content_block: { type: 'text', text: '' }
          });
        }
        hasText = true;
        sendEvent('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'text_delta', text: delta.content }
        });
      }

      // 工具调用增量：只累积，流末统一发块（理由见 toolBuf 的声明处注释）。
      // 三种形状都认：OpenAI 的 function.name、TRAE 上游原生的 function_call.name、
      // 以及平铺在 tc 顶层的 name——直连通道的归一化程度不一，这里兜住。
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        for (const tc of delta.tool_calls) {
          const ti = tc.index != null ? tc.index : 0;
          let entry = toolBuf.get(ti);
          if (!entry) { entry = { id: '', name: '', args: '' }; toolBuf.set(ti, entry); }
          if (tc.id) entry.id = tc.id;
          const nm = (tc.function && tc.function.name)
            || (tc.function_call && tc.function_call.name) || tc.name || '';
          if (nm) entry.name = nm;
          const args = (tc.function && tc.function.arguments)
            || (tc.function_call && tc.function_call.arguments) || tc.arguments || '';
          if (args) entry.args += args;
        }
      }

      // Finish reason
      const finishReason = chunk.choices && chunk.choices[0] && chunk.choices[0].finish_reason;
      if (finishReason) lastFinishReason = finishReason;
    } catch (e) {
      // ignore parse errors
    }
  }


  upstreamRes.on('end', () => {
    buffer += decoder.end();
    if (buffer.trim()) { handleLine(buffer); buffer = ''; }
    // P19-3：一个内容块都没发出去时，先判上游到底有没有回答，再决定收尾方式。
    // 顺序不能反：只要已经吐过 block / 正文 / 工具调用，就按正常收尾（收不回去）。
    // 同理，错误帧只在「什么都没发」时才转成 error 事件——否则客户端会收到
    // 半截正文 + 一个错误，比直接中断更难查。
    const nothingSent = blockIndex < 0 && !toolBuf.size && !hasText;
    if (nothingSent && streamErr) {
      const sm = String(streamErr.message || streamErr.code || 'upstream error');
      const sc = Number(streamErr.code);
      const st = sc >= 400 && sc < 600 ? sc : 502;
      sendEvent('error', { type: 'error', error: { type: anthErrorType(st, sm), message: sm } });
      finish(st);
      w.end();
      return;
    }
    if (nothingSent && !sawFrame) {
      const mm = 'Upstream response missing required fields';
      sendEvent('error', { type: 'error', error: { type: anthErrorType(502, mm), message: mm } });
      finish(502);
      w.end();
      return;
    }
    // Close any open block
    if (blockIndex >= 0) {
      sendEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
    }
    // If no content was generated, add an empty text block
    // （有工具调用时不补：那会让客户端先看到一个空 text 块，
    //   某些实现据此判定「模型只是说了句空话」）
    if (!hasText && blockIndex < 0 && !toolBuf.size) {
      sendEvent('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' }
      });
      sendEvent('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '' }
      });
      sendEvent('content_block_stop', { type: 'content_block_stop', index: 0 });
    }
    // 工具块：按 index 顺序依次发 start + 完整 input_json_delta + stop。
    // 用 input_json_delta 而不是直接在 start 里塞 input——前者是各家客户端
    // 实现都吃的最标准形状。
    const toolEntries = [...toolBuf.entries()].sort((a, b) => a[0] - b[0]);
    let sentToolUse = false;
    for (const [, t] of toolEntries) {
      if (!t.name) {
        // 上游没给工具名：发出去客户端只会报 unknown tool，所以不发——
        // 但必须留痕，静默丢弃是最难排查的那种。
        console.warn('[anthropic] 丢弃一个没有名字的工具调用（上游未给 name）');
        continue;
      }
      blockIndex++;
      sendEvent('content_block_start', {
        type: 'content_block_start',
        index: blockIndex,
        content_block: {
          type: 'tool_use',
          id: t.id || ('toolu_' + Math.random().toString(36).slice(2, 10)),
          name: t.name,
          input: {},
        },
      });
      sendEvent('content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'input_json_delta', partial_json: t.args || '{}' },
      });
      sendEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
      sentToolUse = true;
    }
    // stop_reason：有工具调用**必须**是 tool_use，不能照搬上游的 finish_reason。
    // 实测 TRAE 在给出 tool_calls 的同时报的是 `stop`，照搬会被翻成 end_turn，
    // 而 Claude Code 看到 end_turn 就认为回合正常结束、**不去执行工具**——
    // 表现为「模型说要调工具，但什么都没发生」。
    sendEvent('message_delta', {
      type: 'message_delta',
      delta: {
        stop_reason: sentToolUse ? 'tool_use' : mapFinishReason(lastFinishReason),
        stop_sequence: null,
      },
      usage: usageOut()
    });
    sendEvent('message_stop', { type: 'message_stop' });
    finish(200);
    w.end();
  });

  upstreamRes.on('error', (e) => {
    // 一个内容块都没发出去 = 上游在出内容之前就死了（限流 / 额度 / 网关错）。
    // **不能**收成一个「正常但空」的 message_delta + message_stop：Claude Code
    // 会把它当成一次合法的空回合，不重试，用户看到的就是「模型什么都不回答」。
    // Anthropic 的 SSE 有专门的 `error` 事件，客户端据此抛错并按退避重试。
    const nothingSent = blockIndex < 0 && !toolBuf.size && !hasText;
    if (nothingSent) {
      const msg = String((e && e.message) || 'upstream error');
      sendEvent('error', {
        type: 'error',
        error: { type: anthErrorType(e && e.statusCode, msg), message: msg },
      });
      finish(Number(e && e.statusCode) || 502);
      w.end();
      return;
    }
    // 已经吐过内容：协议上收不回去了，只能按正常收尾（客户端已有部分输出）
    sendEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: mapFinishReason(lastFinishReason), stop_sequence: null },
      usage: usageOut()
    });
    sendEvent('message_stop', { type: 'message_stop' });
    finish(502);
    w.end();
  });
}

// anthErrorType / wantsAnthropicErrorShape 的单一来源（P4 批 C 项判据，9084 同 require 这一份）

/**
 * 网关自身产生的错误（鉴权失败 / 配额超限 / 全站暂停 / 未命中 / 兜底 500）。
 * Anthropic 路径用 `{type:'error', error:{type, message}}`（error.type 取
 * `anthErrorType`，客户端据此决定是否退避重试）；其它路径保持现有 OpenAI 形状。
 * `oaiType` 缺省按状态码取：429→rate_limit_error，401/403→authentication_error，
 * 其余→api_error（与原有各调用点逐字段一致）。
 */
function sendGatewayError(req, res, url, status, opts = {}) {
  // 封套判据单一来源：src/protocol-error.js 的 gatewayErrorBody（P7-D，9084 共用）。
  const out = gatewayErrorBody(req, url, status, opts);
  return sendJSON(res, out.status, out.body, opts.headers);
}

// ==================== Server ====================

const server = http.createServer(async (req, res) => {
  // CORS 白名单判定（fail-closed，见 cors.js）：入口算一次挂到 res 上，
  // sendJSON / SSE writeHead 统一取用。默认不发任何 CORS 头。
  res._cors = cors.headersFor(req);
  // P21：把 res 挂到 req 上——forwardWithFallback 的签名里只有 req（Node 的
  // IncomingMessage 没有反向引用），首帧前保活需要 res 才能发 1xx。
  req._res = res;
  // P21-2：客户端主动断开的判据。只置标志，不在这里写埋点——写行统一由
  // logRequest 归一（那里才有 info/usage，且 res._logged 保证一次请求一行）。
  res.once('close', () => { if (!res.writableEnded) req._clientGone = true; });
  // CORS preflight：仅白名单命中的 Origin 才回 ACAO，其余 204 但不带
  // 放行头——浏览器会拒绝后续实际请求，服务端不执行任何业务逻辑。
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...res._cors,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, anthropic-version, anthropic-beta, x-goog-api-key',
    });
    return res.end();
  }

  const url = req.url.split('?')[0];
  const startedAt = Date.now();
  // 失败请求落日志（P7-A，与 9084 P6-E 同形）：鉴权失败 / 全站暂停 / 404 /
  // 兜底 500 此前只设 req._logPath 不调用 logRequest，管理端看不到被拒原因。
  // path 用去 query 的 url（?key= 不落盘）；res._logged 防与 handler 重复。
  const logReject = (status, error) => {
    try {
      req._logPath = url;
      logRequest(req, res, startedAt, { model: '', stream: false, messages: 0 }, status, null, { error });
    } catch (e) { /* 埋点失败不影响响应 */ }
  };

  // 兜住异步 handler 的拒绝。原来只包了同步 try/catch，而 handler 是 async：
  // `await ensureUpstream()` 抛错时（例如网关先于 DuMate 启动——启动日志里
  // 明确提示「Will retry on first request」就是这条路径）拒绝会绕过同步
  // catch，既不写响应（客户端永久挂起），又变成 unhandledRejection 让进程退出。
  const fail = (err) => {
    log('Error:', err.message);
    if (!res.headersSent) {
      logReject(500, 'internal_error');
      sendGatewayError(req, res, url, 500, { message: err.message });
    } else {
      res.end();
    }
  };

  try {
    // Health check
    if (url === '/health' || url === '/ping') {
      // 进程身份（2026-11-07 融合项 P1-6）：service 是品牌级判据，role 区分
      // 入口（gateway / admin / web-gateway）。响应头同步带 X-Service——只看 JSON
      // 的探测方读字段，看头的负载均衡读头。强校验用带 Key 的 /v1/models，
      // 弱校验判 service 字段（与 workbuddy2api 面板同口径）。
      const identity = serviceIdentity.identity('gateway');
      return sendJSON(res, 200, {
        status: 'ok',
        service: identity.service,
        role: identity.role,
        upstream_port: upstreamPort,
        upstream_managed: upstreamManaged,
        // 鉴权强制开启（2026-11-01），恒 true。保留字段是为了管理端探测
        // 逻辑不变（它读不到网关进程的环境变量，只能读这里）。
        require_key: true,
        // 全站暂停状态（P37，与下方暂停闸门同一份热配置）：/health 只**如实
        // 报状态**，不改 status 也不改状态码——liveness 探针要能确认「进程在」，
        // 暂停是数据面的事（/v1 回 503 service_paused）。监控要告警暂停就自己
        // 读这个字段，别让探针把「暂停」当「进程死了」重启。
        // 每请求现读（trae-runtime 按 mtime 失效重读），不是启动快照。
        gatewayPaused: traeRuntime.Load().gatewayPaused === true,
        // 通道状态：搭子是主链路，千问是可选。分开报，便于一眼看出
        // 「qwen/ 请求会在哪一步失败」。千问是进程内直连，没有端口，
        // 所以报的是 wasm 版本与登录态而不是 port。
        channels: {
          dumate: (() => {
            let fb = { available: false, enabled: false };
            try { fb = { available: webFallback.available(), enabled: webFallback.enabled() }; }
            catch (e) { /* 池子读不到就按不可用报，别让 health 自己抛错 */ }
            // 凭证来源：web = 只用网页池（**默认**，桌面链路根本不参与）；
            // auto = 桌面优先、不可用时回落（DUMATE_DUMATE_SOURCE=auto）
            const source = router.dumateSource();
            return {
              port: upstreamPort,
              // ready 的语义是「这个通道现在能不能跑」：
              //   auto → 看桌面链路；web → 看网页池（桌面链路被跳过）。
              // 桌面 ready=false 且 fallback.available=true 时请求仍能成功，
              // 排障时不知道这点会看错方向（见 forwardWithFallback）。
              ready: source === 'web' ? fb.available : !!upstreamPort,
              source,
              fallback: fb,
            };
          })(),
          qwenwork: {
            direct: true,
            ready: !!(qwenworkUp && router.availability('qwenwork').ok),
            wasm: qwenworkUp || null,
            // 与 traework 对称：凭证自持后，可用性取决于池里有几个能用的账号
            accounts: (() => {
              try { return require('./qwenwork').status().accounts || 0; }
              catch (e) { return 0; }
            })(),
          },
          // TRAE Work：凭证自持（OAuth 换取），没有 wasm 依赖。
          // ready 取决于「有没有可用账号」——与千问的 wasm+登录态判定不同。
          // region（2026-11-03 区域视图）：顶栏切到国内/国际时，通道状态卡
          // 必须只显示该区域的账号，否则「国际视图里写着测150 等 3 个」
          // （bsk 真机点击切换时抓到的 bug）。'' = 全量。
          traework: (() => {
            try {
              const tw = require('./traework');
              const reg = regionParamOf(req);
              const st = tw.status();
              if (!reg) return { direct: true, ready: st.ready, accounts: st.accounts, error: st.error || '' };
              const rows = require('./traework/auth').list().filter((a) => (a.region || 'cn') === reg);
              const ready = rows.some((a) => a.enabled && a.hasAccess !== false);
              return {
                direct: true, ready,
                accounts: rows.length,
                region: reg,
                error: rows.length ? '' : (reg === 'intl' ? '没有国际版账号' : '没有国内账号'),
              };
            } catch (e) {
              return { direct: true, ready: false, accounts: 0, error: e.message };
            }
          })(),
          // Qoder：凭证自持（device flow 换取），**连 wasm 都不需要**
          // （签名是纯本地算法）。needsClient=false 明确表示不依赖任何客户端安装。
          //
          // telemetry（P1-11）：最近 10 分钟的排队/限流/拒绝计数。回答
          // 「Qoder 用不了是通道坏了，还是上游让我们等」——两者在客户端
          // 看起来完全一样（都要等），处置却完全不同（等 vs 换号/重登）。
          // 计数只用于观测，不参与选号。
          qoder: (() => {
            try {
              const reg = regionParamOf(req);
              const st = require('./qoder').status();
              let telemetry = null;
              let observations = null;
              try { telemetry = require('./qoder/telemetry').snapshot(); }
              catch (e2) { telemetry = null; }
              try { observations = require('./qoder/telemetry').observationSnapshot(); }
              catch (e2) { observations = null; }
              if (!reg) {
                return {
                  direct: true, ready: st.ready, needsClient: false,
                  accounts: st.accounts, error: st.error || '', telemetry, observations,
                };
              }
              const rows = require('./qoder/auth').list()
                .filter((a) => (String(a.region || 'cn').toLowerCase() === 'cn' ? 'cn' : 'intl') === reg);
              const ready = rows.some((a) => a.enabled);
              return {
                direct: true, ready, needsClient: false,
                accounts: rows.length, region: reg, telemetry, observations,
                error: rows.length ? '' : (reg === 'intl' ? '没有国际版账号' : '没有国内账号'),
              };
            } catch (e) {
              return { direct: true, ready: false, needsClient: false, accounts: 0, error: e.message };
            }
          })(),
          // WorkBuddy：第五通道（2026-11-03），标准 OpenAI 协议 + 双区域账号。
          // 凭证自持（登录流程后置期从客户端认证文件导入）。
          workbuddy: (() => {
            try {
              const reg = regionParamOf(req);
              const st = require('./workbuddy').status();
              if (!reg) return { direct: true, ready: st.ready, needsClient: false, accounts: st.accounts, error: st.error || '' };
              const rows = require('./workbuddy/auth').list()
                .filter((a) => (String(a.region || '').toLowerCase() === 'global' ? 'intl' : 'cn') === reg);
              const ready = rows.some((a) => a.enabled && a.hasAccess && a.hasRefresh);
              return {
                direct: true, ready, needsClient: false,
                accounts: rows.length, region: reg,
                error: rows.length ? '' : (reg === 'intl' ? '没有国际版账号' : '没有国内账号'),
              };
            } catch (e) {
              return { direct: true, ready: false, needsClient: false, accounts: 0, error: e.message };
            }
          })(),
        },
        service: identity.service,
        role: identity.role,
      }, { 'X-Service': identity.service });
    }

    // ==================== 全站暂停（调研 P2-20，默认关闭）====================
    // 只拦 `/v1` 数据面与管理端无关；/health /ping 继续可用（探活要能确认
    // 「服务在、只是被暂停」）。显式 503 + 可读原因，不伪装成上游故障。
    // 放在鉴权之前：暂停时连 key 都不该被消费/计数。
    if (url !== '/health' && url !== '/ping' && traeRuntime.Load().gatewayPaused) {
      logReject(503, 'service_paused');
      return sendGatewayError(req, res, url, 503, {
        message: '服务已暂停（管理端 → 运行时开关解除）',
        code: 'service_paused',
      });
    }

    // ==================== API Key 鉴权（强制，2026-11-01）====================
    // 「不鉴权」形态已删除：模型端点一律要求 key（/health /ping 豁免，探活
    // 需要）。鉴权在路由分发之前统一做，避免新增端点漏挂。
    if (url !== '/health' && url !== '/ping') {
      // 头优先于 query（?key= 是 Google REST 传法）；坏头不回落 query。
      const token = keysvc.tokenFromHeaders(req.headers) || keysvc.tokenFromQuery(req.url);
      let key = keysvc.resolve(token);
      // env 密钥兜底：与登记 key 体系并联，常时比较（keys.tokenMatches）
      if (!key && ENV_API_KEY && keysvc.tokenMatches(token, ENV_API_KEY)) {
        key = { id: 0, name: 'env:DUMATE2API_KEY', enabled: true };
      }

      // 模型白名单与通道绑定都需要知道请求的是哪个模型。只有 key 真的配了
      // 这两类规则时才预读请求体——否则给默认路径凭空加一次完整读取。
      // 预读的内容存到 req._rawBody，handler 里的 readBody 会直接取用，
      // 不会二次消费流。
      let model = null;
      const hasModelRule = key && Array.isArray(key.model_allowlist) && key.model_allowlist.length > 0;
      const hasChannelRule = key && !!key.channel;
      // P12-P10-1：仅配 region 的 key 也要预读 model——否则 reqChannel 推导为空，
      // keys.validate 的区域规则（要求 channel 非空才判）被跳过，放行后才在 handler
      // 里撞上 CN-only 通道报 503（与 9084 的 403 region_not_available 不一致）。
      const hasRegionRule = key && !!key.region;
      const isAudioTranscribePath = /^\/(v1\/)?audio\/transcriptions/.test(url);
      // P46：/v1/images/edits 是 multipart（图片是二进制），不能走 JSON 预读——
      // utf8 解码会打碎图片字节，且 JSON.parse 必失败。与 ASR 同口径单独处理。
      const isImageEditsPath = /^\/(v1\/)?images\/edits$/.test(url);
      if ((hasModelRule || hasChannelRule || hasRegionRule) && req.method === 'POST' && !isAudioTranscribePath && !isImageEditsPath) {
        // Google 的模型名在 URL 路径里，且**可能带通道前缀**（qwen/pro），
        // 所以不能排除 '/'——早期写成 [^:/?]+ 会把 qwen/pro 截断成匹配失败。
        const gm = url.match(/^\/v1beta\/models\/([^:?]+):/);
        if (gm) {
          // 坏百分号编码不能在这里抛 500：置 null 跳过模型规则，由路由分发处回 400
          try { model = decodeURIComponent(gm[1]); } catch (e) { model = null; }
        } else {
          const raw = await readBody(req);
          req._rawBody = raw;
          try {
            const parsed = JSON.parse(raw);
            model = parsed && parsed.model ? String(parsed.model) : null;
          } catch (e) { model = null; }
        }
      }
      // Claude Desktop 3p 直连只发 claude-* 路由名（无通道前缀），按 key 的
      // 通道解析成带前缀的网关模型名——否则无前缀名会被 router 归进搭子，
      // 再被下面的通道绑定判定 403。只在 key 绑了通道时解析（与
      // resolveClaudeRoute 的约定一致）；重写只影响这里的判定与后续 handler
      // 的 route 解析，handler 会做同样的重写（幂等），请求体原文不动。
      if (model && key && key.channel) {
        const cl = modelmap.normalizeIncomingModel(model, key.channel);
        if (cl) model = cl;
      }
      // 通道绑定判定：靠模型名前缀，与 upstream-router 的分流口径一致。
      // 解析不出来（如 GET /v1/models）就不传通道，validate 会跳过这条规则
      // ——不该因为「无法判定通道」把只读请求拒掉。
      let reqChannel = '';
      // 路由组（P8-A）：组名的通道/模型/区域约束按成员目标联合判定（见 keys.validate targets）
      let authTargets = null;
      if (req.method === 'POST' && /^\/v1beta\/models\/[^:?]+:(?:embedContent|batchEmbedContents)$/.test(url)) {
        // Google embeddings（P5 批 B 项）：模型名在 URL 路径里且是嵌入注册表名
        // （bge-m3），按它 resolve 会落 dumate 兜底把通道绑定 key 误杀 403。
        // 与 /v1/embeddings 同一归属：workbuddy（先于 body.model resolve）。
        reqChannel = 'workbuddy';
      } else if (req.method === 'POST' && /^\/(v1\/)?(search\/agenttool|webfetch|embeddings)/.test(url)) {
        // WorkBuddy agenttool（批次八）路径归通道，**优先于 body.model**：
        // /v1/embeddings 的 body 带 model:'bge-m3'（嵌入注册表的名字，不是
        // 对话模型），按它 resolve 会落 dumate 兜底，区域/通道绑定的 key
        // 就被 403 channel_not_allowed。
        // P50-G8：搭子嵌入（qwen3-embedding-4b）与 bge-m3 是两套注册表，
        // 只有命中搭子注册表才归 dumate；判据与 handler 同一函数。
        reqChannel = 'workbuddy';
        if (/^\/(v1\/)?embeddings\/?$/.test(url)) {
          let embModel = model;
          if (!embModel && req._rawBody) {
            try {
              const p = JSON.parse(req._rawBody);
              embModel = p && p.model ? String(p.model) : null;
            } catch (e) { embModel = null; }
          }
          if (require('./dumate-embeddings').isDumateEmbeddingModel(embModel)) reqChannel = 'dumate';
        }
      } else if (model) {
        try {
          const up = require('./upstream-router');
          const gTargets = up.groupTargets ? up.groupTargets(model) : null;
          if (gTargets && gTargets.length) {
            authTargets = gTargets;
            reqChannel = gTargets[0].channel || '';
          } else {
            const r = up.resolve(model);
            reqChannel = r.channel || '';
          }
        } catch (e) { reqChannel = ''; }
      } else if (req.method === 'POST' && isImageEditsPath) {
        // OpenAI /v1/images/edits：multipart 只支持搭子生图，默认归 dumate。
        // 只有 key 配了通道/模型/区域规则时才预读并轻解析 multipart 的 model
        // 字段——否则给默认路径凭空加一次完整读取（请求体是二进制，必须 Buffer 读）。
        reqChannel = 'dumate';
        if (hasChannelRule || hasModelRule || hasRegionRule) {
          const rawBuf = await readBodyBuffer(req, MAX_BODY_BYTES);
          if (rawBuf) {
            req._rawBodyBuf = rawBuf;
            try {
              const mp = mediaEdits.parseMultipartImages(rawBuf, req.headers['content-type']);
              req._multipartImages = mp;
              const m = String((mp.fields && mp.fields.model) || '').trim();
              if (m) {
                model = m;
                const rr = require('./upstream-router').resolve(String(m).replace(/^dumate\//i, ''));
                reqChannel = rr.channel || 'dumate';
              }
            } catch (e) { /* 解析失败保持 dumate 默认，由 handler 回 400 */ }
          }
        }
      } else if (req.method === 'POST' && isAudioTranscribePath) {
        // ASR 双通道（P1-4）：默认 WorkBuddy（保持旧行为）。model 字段在
        // multipart 里（鉴权段不解析 form-data）——只有当 key 配了通道绑定
        // 或模型白名单时才预读并轻解析 multipart 的 model 字段做判定，避免误判 403。
        reqChannel = 'workbuddy';
        if (hasChannelRule || hasModelRule) {
          const rawBuf = await readBodyBuffer(req, 2 * 1024 * 1024);
          if (rawBuf) {
            req._rawBodyBuf = rawBuf;
            try {
              const mp = require('./workbuddy/audio').parseMultipartAudio(rawBuf, req.headers['content-type']);
              const m = String((mp.fields && mp.fields.model) || '').trim();
              if (m) model = m;
              if (isDumateAsrModel(m)) reqChannel = 'dumate';
              req._multipart = mp;
            } catch (e) { /* 解析失败保持 workbuddy 默认 */ }
          }
        }
      } else if (req.method === 'POST' && /^\/(v1\/)?audio\/speech/.test(url)) {
        // TTS 双通道分派（批次九）：hunyuan-tts / wb: 前缀 → workbuddy；其余
        // （tts-1 占位名、搭子模型、无 model）仍归搭子。与 handleSpeech 的
        // handler 分派同一判据（resolveTTSDispatch 单一来源）。
        reqChannel = (model && require('./workbuddy/audio').resolveTTSDispatch(model).workbuddy)
          ? 'workbuddy' : 'dumate';
      } else if (req.method === 'POST') {
        // 无 model 字段的工具端点按路径归通道：搜索/语音润色/文件上传是千问
        // （纯国内），生图/视频是搭子。不映射的话，区域绑定的 key 打
        // 这些端点会绕过 validate 的区域判定（channel 未知即跳过）。
        // search 必须写全 web|images：search/agenttool 是 workbuddy 的，
        // 宽匹配会把它吞进千问。audio/speech 与 audio/transcriptions 已在
        // 上两个分支按模型/实现归通道，不再出现在这张路径表里。
        if (/^\/(v1\/)?(search\/(web|images)|voice\/polish|files\/upload)/.test(url)) reqChannel = 'qwenwork';
        else if (/^\/(v1\/)?(images\/(generations|edits)|videos\/generations)/.test(url)) reqChannel = 'dumate';
      }

      // P2-1：`GET /v1/usage` 豁免每日配额。它正是「我是不是被限流了、还剩多少」
      // 的唯一自助入口——不豁免就被自己拦在门外（超限的 key 查不到原因），
      // 而且每查一次还占一发配额。只豁免这一条只读路径，数据面照旧计数。
      const quotaExempt = url === '/v1/usage' && req.method === 'GET';
      const verdict = keysvc.validate(key, reqlog.clientIP(req), model, reqChannel, {
        quotaExempt,
        ...(authTargets ? { targets: authTargets } : {}),
      });
      if (!verdict.ok) {
        // 配额超限是 429（客户端自动退避，本地零点重置），不是 403——
        // 403 会让客户端当硬失败直接放弃。
        // 来源标记（issue #35）：这是本网关的 Key 每日配额闸门主动挡的，
        // 本次请求没有出网 → 'gateway'，与「上游来的 429」区分开。
        if (verdict.reason === 'quota_exceeded') {
          logReject(429, 'quota_exceeded');
          return sendGatewayError(req, res, url, 429, {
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
        const status = key ? 403 : 401;
        logReject(status, verdict.reason);
        return sendGatewayError(req, res, url, status, {
          message: verdict.reason === 'unknown_key'
            ? 'Invalid or missing API key'
            : `API key rejected: ${verdict.reason}`,
          code: verdict.reason,
        });
      }
      req._apiKey = key;
      // 区域约束（keys.region）：qoder/traework 的 send 用它过滤账号池
      req._apiKeyRegion = (key && key.region) || '';
    }

    // ==================== OpenAI compatible ====================
    // Models list
    if (url === '/v1/models' && req.method === 'GET') {
      return await handleOpenAIModels(req, res);
    }
    // 单模型检索：`/v1/models/{id}`（id 可能含 `/`，如 qwen/pro，原样或 %2F 编码）
    const openAIModel = url.match(/^\/v1\/models\/(.+)$/);
    if (openAIModel && req.method === 'GET') {
      return await handleOpenAIRetrieveModel(req, res, openAIModel[1]);
    }

    // Key 自查用量（M3，workbuddy-manager 出处）：下游 Key 使用方用自己的
    // key 查「这个 key 用了多少」——不持管理端登录态也能对账。走上面统一的
    // key 鉴权（无效/停用/过期 key 拿不到响应，与数据面同口径）。
    if (url === '/v1/usage' && req.method === 'GET') {
      return await handleKeyUsage(req, res);
    }

    // Chat completions (OpenAI format, pass-through with model mapping)
    if (url === '/v1/chat/completions' && req.method === 'POST') {
      return await handleOpenAIChat(req, res);
    }

    // 媒体端点（搭子工具接口）：生图 / 语音合成。标准 OpenAI 形状，
    // 凭证走网页池，与对话共用同一套账号冷却与熔断。
    if ((url === '/v1/images/generations' || url === '/images/generations') && req.method === 'POST') {
      return await handleImageGenerations(req, res);
    }
    // OpenAI 标准参考图生图（multipart）。鉴权/配额/通道前缀已在上面的统一
    // 鉴权段处理；这里只做 multipart → dataURL → media.generateImage。
    if ((url === '/v1/images/edits' || url === '/images/edits') && req.method === 'POST') {
      return await mediaEdits.handleImagesEdits(req, res, {
        sendJSON,
        sendBodyTooLarge: (resArg, reqArg) => sendBodyTooLarge(resArg, reqArg, '/v1/images/edits'),
        logRequest,
        readBodyBuffer,
        maxBodyBytes: MAX_BODY_BYTES,
      });
    }
    if ((url === '/v1/videos/generations' || url === '/videos/generations') && req.method === 'POST') {
      return handleVideo(req, res);
    }
    if ((url === '/v1/audio/speech' || url === '/audio/speech') && req.method === 'POST') {
      return await handleSpeech(req, res);
    }
    // 千问搜索端点（2026-10-31，解包 1.4.0 客户端挖到）。**通道专属**：
    // 只有千问有这两个能力，不做跨通道分流；路径刻意不占用 `/v1/images/...`
    // （那是搭子的生图，语义不同——生图是「生成」，图搜是「检索」）。
    if ((url === '/v1/search/web' || url === '/search/web') && req.method === 'POST') {
      return await handleWebSearch(req, res);
    }
    if ((url === '/v1/voice/polish' || url === '/voice/polish') && req.method === 'POST') {
      return handleVoicePolish(req, res);
    }
    if ((url === '/v1/search/images' || url === '/search/images') && req.method === 'POST') {
      return await handleImageSearch(req, res);
    }
    // 千问附件上传（barn，P2-17 的 HTTP 半边）。返回的 file_uuid 是**引用键**，
    // 但当前只能在上游 ACP 会话里用——我们还没有那条通道（见 docs 的缺口说明）。
    // 所以这个端点如实返回 `file_uuid: null` 时表示上游没下发引用键，
    // 调用方不要拿 session_id 当引用（它只是上传会话，不是文件标识）。
    if ((url === '/v1/files/upload' || url === '/files/upload') && req.method === 'POST') {
      return await handleFileUpload(req, res);
    }
    // WorkBuddy agenttool（批次八）：搜索/抓取/嵌入。路径不占用 qwenwork 的
    // /v1/search/web（那是千问联网搜索）与搭子的 /v1/images/*（生图）——
    // 各家语义独立，通道专属路径互不抢。
    if ((url === '/v1/search/agenttool' || url === '/search/agenttool') && req.method === 'POST') {
      return await handleWorkbuddySearch(req, res);
    }
    if ((url === '/v1/webfetch' || url === '/webfetch') && req.method === 'POST') {
      return await handleWorkbuddyFetch(req, res);
    }
    if ((url === '/v1/embeddings' || url === '/embeddings') && req.method === 'POST') {
      return await handleEmbeddings(req, res);
    }
    if ((url === '/v1/audio/transcriptions' || url === '/audio/transcriptions') && req.method === 'POST') {
      return await handleTranscriptionsDispatch(req, res);
    }

    // Responses API (Codex CLI 0.155+ 只认 wire_api="responses")
    if ((url === '/v1/responses' || url === '/responses') && req.method === 'POST') {
      return await handleOpenAIResponses(req, res);
    }

    // ==================== Google Generative Language compatible ====================
    const googleModels = url.match(/^\/v1beta\/models$/);
    const googleGenerate = url.match(/^\/v1beta\/models\/([^:?]+):(generateContent|streamGenerateContent)$/);
    const googleCountTokens = url.match(/^\/v1beta\/models\/([^:?]+):countTokens$/);
    const googleEmbed = url.match(/^\/v1beta\/models\/([^:?]+):(embedContent|batchEmbedContents)$/);
    if (googleModels && req.method === 'GET') {
      return await handleGoogleModels(req, res);
    }
    if (googleGenerate && req.method === 'POST') {
      const genModel = decodeGoogleModelPath(googleGenerate[1]);
      if (genModel == null) return sendGoogleInvalidModel(res);
      return await handleGoogleGenerateContent(req, res, googleGenerate[2] === 'streamGenerateContent', genModel);
    }
    if (googleCountTokens && req.method === 'POST') {
      // 与 :generateContent / 单模型检索同口径：坏编码 400，不在 handler 里 500
      if (decodeGoogleModelPath(googleCountTokens[1]) == null) return sendGoogleInvalidModel(res);
      return await handleGoogleCountTokens(req, res);
    }
    if (googleEmbed && req.method === 'POST') {
      // P5 批 B 项：与 :generateContent / :countTokens 同口径的路径解析（坏编码 400）
      const em = decodeGoogleModelPath(googleEmbed[1]);
      if (em == null) return sendGoogleInvalidModel(res);
      return await handleGoogleEmbedContent(req, res, googleEmbed[2] === 'batchEmbedContents', em);
    }
    const googleRetrieve = url.match(/^\/v1beta\/models\/([^:?]+)$/);
    if (googleRetrieve && req.method === 'GET') {
      return await handleGoogleRetrieveModel(req, res, googleRetrieve[1]);
    }

    // ==================== Anthropic compatible ====================
    // Messages (Anthropic format, full translation)
    // Some clients (Claude Code / cc-switch) hit the bare path, others the
    // /v1-prefixed one. Accept both.
    if ((url === '/v1/messages' || url === '/messages') && req.method === 'POST') {
      return await handleAnthropicMessages(req, res);
    }

    // Also support /v1/chat/completions for Anthropic-style path
    if (url === '/api/v1/messages' && req.method === 'POST') {
      return await handleAnthropicMessages(req, res);
    }

    if ((url === '/v1/messages/count_tokens' || url === '/messages/count_tokens' || url === '/api/v1/messages/count_tokens') && req.method === 'POST') {
      return await handleAnthropicCountTokens(req, res);
    }

    // 404 —— 其中「重复 /v1 前缀」单独给一条可执行的提示（P2-24，融合自
    // qoder2api-hub）。这是接入第一高频错误：base URL 已经带了 /v1，客户端
    // 又按自己的约定拼一次，于是打过来的是 /v1/v1/xxx。
    //
    // **不能只回一句 Not found**：用户看到的是「网关 404」，会去怀疑网关坏了/
    // 模型不存在，而真因是 base URL 写重了一段。提示里直接给出该改的地址形态，
    // 并且**不静默重写**（重写等于替用户猜意图，而他明明配错了）。
    const dupV1 = url.match(/^\/v1(\/v1)+(\/.*)?$/);
    if (dupV1) {
      const cleanUrl = `/v1${dupV1[2] || ''}`;
      // 日志留一条：这类错误靠自己发现很难，运维看日志能立刻定位
      console.warn(`[gateway] 检测到重复 /v1 前缀：${url} → 应改为 ${cleanUrl}`);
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
    if (isGooglePath(url)) return sendJSON(res, 404, googleErrorBody(404, 'Not found: ' + url));
    if (wantsAnthropicErrorShape(req, url)) {
      return sendJSON(res, 404, {
        type: 'error',
        error: { type: 'not_found_error', message: `Not found: ${url}` },
      });
    }
    sendJSON(res, 404, { error: { message: `Not found: ${url}`, type: 'invalid_request_error' } });
  } catch (err) {
    fail(err);
  }
});

// Initial discovery and start
async function start() {
  log('Starting dumate2api...');
  log(`Proxy will listen on ${PROXY_HOST}:${PROXY_PORT}`);

  // 启动前端口占用检查（调研 P2-10，hub `--probe-only`）：
  // **Windows 的 SO_REUSEADDR 允许重复监听**——旧实例卡死但仍绑着端口时，
  // 内核把新连接分给它，新起的进程永远收不到请求，表现是「看板一直是空的、
  // 接口返回旧数据」，进程活着日志干净。所以先探一次：能连上就算占用。
  // 只报告不自作主张 kill（杀进程是使用者的决定）。
  if (portProbe.enabled()) {
    const r = await portProbe.probe(PROXY_HOST, PROXY_PORT);
    if (r.occupied) {
      log(`✗ ${PROXY_HOST}:${PROXY_PORT} 已被占用：${r.note}`);
      log('  继续监听会变成重复绑定（Windows 允许，但内核可能把连接给旧实例）。');
      log('  处理：先 stop.bat / 托盘「关闭服务」再启动，或改 DUMATE2API_PORT。');
      process.exit(1);
    }
  }

  // 运行时模块启动接线（pool 恢复 / livecfg / 出站代理 / 计量探活），见 boot.js
  try { boot.init({ log }); } catch (e) { log(`⚠ 启动接线异常（不阻断监听）: ${e.message}`); }

  // 只用网页凭证（默认）时跳过初始发现——桌面链路根本不参与，
  // 这次探测（要跑 PowerShell 查询，实测约 3 秒）纯属浪费启动时间。
  const sourceEnv = String(process.env.DUMATE_DUMATE_SOURCE || '').trim();
  if (sourceEnv && !['web', 'auto', 'desktop'].includes(sourceEnv.toLowerCase())) {
    log(`⚠ DUMATE_DUMATE_SOURCE="${sourceEnv}" 无法识别，按默认（web）处理；可选值 web / auto / desktop`);
  }
  if (router.dumateSource() === 'web') {
    log('· 搭子凭证来源：网页池（默认，不探测桌面链路；设 DUMATE_DUMATE_SOURCE=auto 可启用桌面链路）');
  } else {
    try {
      const port = await discoverPort();
      if (port) {
        const valid = await verifyPort(port);
        if (valid) {
          upstreamPort = port;
          upstreamManaged = port === require('./discovery').MANAGED_PORT && (process.env.DUMATE_AUTOSTART || 'auto') !== 'off';
          lastDiscoveryTime = Date.now();
          log(`✓ DuMate main-server verified on port ${port}` + (upstreamManaged ? ' (headless, no DuMate GUI needed)' : ''));
        } else {
          log(`⚠ Found dumate-main-server on port ${port} but endpoint verification failed`);
          upstreamPort = port; // still try to use it
          lastDiscoveryTime = Date.now();
        }
      } else {
        log('⚠ DuMate main-server not detected. Will retry on first request.');
        log('  Make sure DuMate desktop app is running and logged in.');
      }
    } catch (e) {
      log('⚠ Initial discovery failed:', e.message);
    }
  }
  // 千问办公通道：进程内直连，**不需要拉起任何外部服务、也不需要客户端**。
  // 签名默认走本地算法（见 qwenwork/cosy-sign.js）；只有
  // DUMATE_QWENWORK_USE_WASM=1 时才需要官方 wasm（保留为退路）。
  // 早期版本走 Buddy2api（8787）中转，后来发现它的 wasm_helper.mjs 本身就是
  // 纯 Node 脚本、Python 只是一层壳，改为直连后少一个进程、少一层鉴权。
  // 预热失败不阻断启动：搭子是主链路，千问只是可选通道。
  if ((process.env.DUMATE_QWENWORK_AUTOSTART || 'auto') !== 'off') {
    try {
      const qwmod = require('./qwenwork');
      qwmod.warmup();
      const st = qwmod.status();
      // 签名方式如实上报给 /health（前端三处展示位读这个字段）。
      // 原来恒为 'ready' 是 wasm 单路径时代的写法，现在有 local/wasm 两种。
      const mode = st.signer === 'wasm'
        ? `wasm ${(st.wasm && st.wasm.version) || ''}`.trim()
        : 'local';
      qwenworkUp = st.ready ? mode : null;
      // 「有没有账号」与「签名能不能用」是两回事，日志要能一眼分清是哪一种
      log(st.ready
        ? `✓ QwenWork 通道就绪（签名 ${mode}，账号 ${st.accounts} 个）`
        : `· QwenWork 通道未就绪：${st.error || '尚未添加账号（到管理端用浏览器登录一次即可，不需要开千问客户端）'}`);
    } catch (e) {
      log('⚠ QwenWork 通道不可用（搭子链路不受影响）:', e.message);
      qwenworkUp = null;
    }
  } else {
    log('· QwenWork 通道已关闭（DUMATE_QWENWORK_AUTOSTART=off）');
  }

  // TRAE Work 通道：同样进程内直连，凭证自持（不依赖 TRAE 客户端）。
  // 这里预热**模型表**：/v1/models 与 upstream-router 都是同步取列表，
  // 不预热就只能拿到静态兜底里的那一个模型。失败不阻断启动。
  // **与 /v1/models 的 DUMATE_TRAEWORK_AUTOSTART 判定保持一致**：关闭的通道
  // 不该在启动时打网络、也不该在日志里报「就绪」（2026-10-22 修）。
  if ((process.env.DUMATE_TRAEWORK_AUTOSTART || 'auto') !== 'off') {
    try {
      const twmod = require('./traework');
      const st = twmod.status();
      if (st.ready) {
        twmod.warmupModels().then((m) => {
          if (m && m.ok) log(`✓ TRAE Work 模型表就绪（${m.models.length} 个模型）`);
          else log(`⚠ TRAE Work 模型表拉取失败（回落静态表）: ${(m && m.error) || 'unknown'}`);
        });
        log(`✓ TRAE Work 通道就绪（账号 ${st.accounts} 个）`);
      } else {
        log(`· TRAE Work 通道未就绪：${st.error}`);
      }
    } catch (e) {
      log('⚠ TRAE Work 通道不可用（搭子链路不受影响）:', e.message);
    }
  } else {
    log('· TRAE Work 通道已关闭（DUMATE_TRAEWORK_AUTOSTART=off）');
  }

  // Qoder 通道：签名纯本地，不需要任何客户端。同样要预热**模型表**——
  // resolveModelKey 靠它把显示名（GLM-5.3-Flash）映射成上游 key（gfmodel）。
  // 漏了预热时网关进程里的缓存恒为空，客户端写显示名会被原样当 key 发出去，
  // 上游回 provider_error，用户拿到 200 + 空回答。
  // **与 /v1/models 的 DUMATE_QODER_AUTOSTART 判定保持一致**：关闭的通道
  // 不该在启动时打网络、也不该在日志里报「就绪」（2026-10-22 修）。
  if ((process.env.DUMATE_QODER_AUTOSTART || 'auto') !== 'off') {
    try {
      const qd = require('./qoder');
      const st = qd.status();
      if (st.ready) {
        qd.warmupModels().then((m) => {
          if (m && m.ok) log(`✓ Qoder 模型表就绪（${m.models.length} 个模型）`);
          else log(`⚠ Qoder 模型表拉取失败（显示名将无法解析，只能用内部 key）: ${(m && m.error) || 'unknown'}`);
        });
        log(`✓ Qoder 通道就绪（账号 ${st.accounts} 个）`);
      } else {
        log(`· Qoder 通道未就绪：${st.error}`);
      }
    } catch (e) {
      log('⚠ Qoder 通道不可用（搭子链路不受影响）:', e.message);
    }
  } else {
    log('· Qoder 通道已关闭（DUMATE_QODER_AUTOSTART=off）');
  }

  // WorkBuddy 6004 窗口探针循环（批次十）：登记侧在 workbuddy/index.js 的
  // model_cap 分支，执行侧在这里——冷却与选号状态都在网关进程里，探针循环
  // 必须跟它们同进程。独立开关 DUMATE_WORKBUDDY_WINDOW_PROBE=0 关闭；
  // 无登记窗口时只是 30s 一次的空转检查，不产生任何上游请求。
  try {
    require('./workbuddy/windowprobe').startLoop();
  } catch (e) {
    log(`⚠ WorkBuddy 窗口探针启动失败（不影响对话链路）: ${e.message}`);
  }



  server.listen(PROXY_PORT, PROXY_HOST, () => {
    log(`✓ dumate2api listening on http://${PROXY_HOST}:${PROXY_PORT}`);
    // 同步代码卡住时打日志，把「静默假死」变成可排查的痕迹（见函数注释）
    startLagMonitor();
    // 鉴权态势（2026-11-01 起强制）：没有「不鉴权」形态。原「未开鉴权且
    // 监听非回环」的安全警告随之失去存在场景——现在任何监听地址都要求 key。
    log(ENV_API_KEY
      ? '✓ 鉴权强制开启：模型端点要求 Bearer / x-api-key（管理端登记 key 或 DUMATE2API_KEY）'
      : '✓ 鉴权强制开启：模型端点要求管理端登记的 API key（DUMATE_REQUIRE_KEY 已废除，无需设置）');
    try {
      if (!keysvc.list().length) {
        // 首启自举（2026-11-08，调研 P2-9）：监听非回环地址时自动签发一把，
        // 明文只在这里打印一次——否则「端口暴露 + 空 key 集合」等于所有模型
        // 请求 401，用户手里没有任何可用凭证。
        const boot = keysvc.ensureFirstRun(PROXY_HOST);
        if (boot) {
          log(`⚠ 监听 ${PROXY_HOST}（非回环）且没有任何 Key——已自动生成首启凭证`);
          log(`  Key: ${boot.token}`);
          log('  该明文只在这里打印一次；管理端「API Key」页可随时查看复制。');
        } else {
          log('⚠ 当前没有任何登记 key：所有模型请求都会 401。到管理端「API Key」页创建一把再使用。');
        }
      }
    } catch (e) { /* keys.json 读不到不影响启动 */ }
    if (!cors.allowlistSize()) {
      log('· CORS 默认关闭（浏览器跨域请求将在 preflight 被拒）；如需放行请设 DUMATE_CORS_ORIGINS=http://localhost:xxxx（逗号分隔，支持 *.example.com）');
    }
    log('');
    log('Endpoints:');
    log('  OpenAI:    http://127.0.0.1:' + PROXY_PORT + '/v1/chat/completions');
    log('  Models:    http://127.0.0.1:' + PROXY_PORT + '/v1/models');
    log('  Anthropic: http://127.0.0.1:' + PROXY_PORT + '/v1/messages');
    log('  Health:    http://127.0.0.1:' + PROXY_PORT + '/health');
    log('');
    log('cc-switch configuration:');
    log('  Claude Code: Base URL = http://127.0.0.1:' + PROXY_PORT + ', API Key = <管理端登记的 key 或 DUMATE2API_KEY>');
    log('  Codex:       Base URL = http://127.0.0.1:' + PROXY_PORT + '/v1, API Key = <管理端登记的 key 或 DUMATE2API_KEY>');
  });
}

// 优雅停止（集成阶段）：信号到来时把池状态与计量分桶刷盘再退。
// SIGINT/SIGTERM 被接管后默认的立即退出没有了，shutdown 里显式 exit。
process.once('SIGINT', () => { log('收到 SIGINT，刷盘退出…'); boot.shutdown('SIGINT', true); });
process.once('SIGTERM', () => { log('收到 SIGTERM，刷盘退出…'); boot.shutdown('SIGTERM', true); });
process.once('exit', () => { try { boot.shutdown('exit'); } catch (e) { /* 退出路径不再抛 */ } });

start().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
