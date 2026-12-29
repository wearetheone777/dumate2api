// src/admin/server.js - 管理系统入口：管理 API + 静态前端托管
//
// 独立进程、独立端口（默认 9081）。它不代理任何模型协议——网关 9080 已经
// 在做那件事，再代理一次只会多一跳延迟和一个故障点。
const http = require('http');
const fs = require('fs');
const path = require('path');
// 运行日志环形缓冲（调研 P1-9）：必须在任何 require 打第一条日志之前安装，
// 否则启动横幅、模块加载警告都进不了 /logs 的回放窗口。
const logbuffer = require('./logbuffer');
logbuffer.shared.install();
// 每日 JSONL 归档（批次十八）：sink 管道不占 SSE 订阅者名额；启动横幅之前的
// 行不在（attach 在 require 之后就位，与 install 同一时刻），漏的只是安装前
// 那几行 require 日志。
try { require('./logarchive').attach(logbuffer.shared); } catch (e) {
  console.warn('[logarchive] 归档管道挂载失败（不影响日志查看）:', e.message);
}

const router = require('./router');
const auth = require('./auth');
const cors = require('../cors');
const { ensureDir } = require('./store');
const { routes: authRoutes } = require('./routes/auth');
const { routes: systemRoutes } = require('./routes/system');
const { routes: keepaliveRoutes } = require('./routes/keepalive');
const { routes: pointsRoutes } = require('./routes/points');
const { routes: statsRoutes } = require('./routes/stats');
const { routes: usageRoutes } = require('./routes/usage');
const { routes: reqlogRoutes } = require('./routes/reqlogs');
const { routes: chatlabRoutes } = require('./routes/chatlab');
const { routes: modelsRoutes } = require('./routes/models');
const { routes: qwenworkRoutes } = require('./routes/qwenwork');
const { routes: traeworkRoutes } = require('./routes/traework');
const { routes: qoderRoutes } = require('./routes/qoder');
const { routes: workbuddyRoutes } = require('./routes/workbuddy');
const { routes: keysRoutes } = require('./routes/keys');
const { routes: ccswitchRoutes } = require('./routes/ccswitch');
const { routes: accountRoutes } = require('./routes/account');
const { routes: webAccountsRoutes } = require('./routes/accounts');
const { routes: accountsImportRoutes } = require('./routes/accounts-import');
const { routes: accountTransferRoutes } = require('./routes/account-transfer');
const { routes: checkinRoutes } = require('./routes/checkin');
const { routes: dumateRoutes } = require('./routes/dumate');
const autotask = require('./routes/autotask');
const taskScheduler = require('../task-scheduler');
// 启动接线（集成阶段）：池状态机 / 热配置 / 计量挂钩与本进程优雅停止。
// 保活排程随下方 taskScheduler.schedule() 在本进程唤醒（task-scheduler.js 内部
// 调 keepalive.schedule()），网关进程不排——见 ../boot.js 文件头。
const boot = require('../boot');

const PORT = parseInt(process.env.DUMATE_ADMIN_PORT || '9081', 10);
const HOST = process.env.DUMATE_ADMIN_HOST || '127.0.0.1';
const DIST = path.resolve(__dirname, '..', '..', 'web', 'dist');
const PREFIX = '/api/admin';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.map': 'application/json; charset=utf-8',
};

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

// 安全响应头（P2-21，docs/QODER-GATEWAY-FEATURE-MERGE.md）。
//
// 清单里其余各项此前已逐项落地：登录失败指数退避+IP 限流（audit P1-5）、
// 恒定时间比较（verifyPwd / session 校验都用 timingSafeEqual）、Cookie
// HttpOnly+SameSite=Lax（Secure 由 DUMATE_ADMIN_SECURE_COOKIE 控）、请求体
// 上限先回 413（body-limit.js）、静态路径穿越防护（serveStatic 的 inside
// 判定）、CORS fail-closed（cors.js）、前端无 v-html（Vue 默认
// textContent 渲染）。这里补最后一块：**安全响应头**。
//
// CSP 的取舍（实测调出来的，别「收紧」）：
//   script-src 'self' 'sha256-gvo7…'  Vite 的 chunk 全是同源文件；但 index.html
//                                 的 head 里有一个**防白闪主题判定内联脚本**
//                                 （首帧同步执行，不能外链）。P2-21 加固时漏算
//                                 了它——CSP 拦截后脚本从未执行，深色用户每次
//                                 进页白闪（探针每页必刷 CSP 报错才暴露）。
//                                 **改 index.html 那段脚本必须同步换这里的
//                                 hash**，test/unit/admin-security-headers.test.js
//                                 有断言锁（从 dist/index.html 现算比对）。
//   style-src 'self' 'unsafe-inline'  Vue 的 :style 绑定与 ECharts 的内联
//                                 样式都是 style 属性（style-src-attr 继承
//                                 style-src），不放开页面会裸奔
//   img-src 'self' data:          antd 图标走内嵌 svg data:
//   connect-src 'self'            管理端只打自己的 /api
//   frame-ancestors 'none'        等价 X-Frame-Options: DENY，防点击劫持
//   object-src 'none'; base-uri 'none'  收窄插件与 <base> 注入面
// 管理端只绑 127.0.0.1，CSP 是纵深防御而不是唯一防线——但「公网化之前
// 必须做」的就是这一块，现在补齐后公网化只剩改监听地址一件事。
const THEME_SCRIPT_HASH = 'sha256-gvo7ZKLQWWMvSrWrCbJGRqP0hvg7pmArJf1p048VL9E=';
const CSP_HTML = [
  "default-src 'self'",
  `script-src 'self' '${THEME_SCRIPT_HASH}'`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self' data:",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

/** 给响应补安全头。kind: 'html'（完整 CSP）/ 'json'（API 最小集）。
 *  返回头对象，由调用方并入 writeHead（sendFile/sendJSON 都走 writeHead）。 */
function applySecurityHeaders(kind) {
  const headers = {
    // nosniff：防「Content-Type 写错被浏览器猜成 html/script」的 MIME 混淆
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    // 管理端公网化前置（P3 noindex）：整个面板不许被搜索引擎收录——
    // 页面里是账号名、余额、密钥形态的运营数据
    'X-Robots-Tag': 'noindex, nofollow',
  };
  if (kind === 'html') headers['Content-Security-Policy'] = CSP_HTML;
  return headers;
}

function serveStatic(req, res, urlPath) {
  // 去掉查询串，规范化成 dist 内的相对路径；若越界则回退 index.html。
  // decodeURIComponent 对非法百分号转义会抛 URIError，而本函数由
  // http.createServer 回调直接调用、不在 router.handle 的 catch 之内——
  // 未捕获异常会直接结束进程，且触发条件是未认证的（`/%ZZ` 即可）。
  let clean;
  try {
    clean = decodeURIComponent(urlPath.split('?')[0]);
  } catch (e) {
    return sendFile(req, res, path.join(DIST, 'index.html'));
  }
  let rel = clean.replace(/^\/+/, '');
  const target = path.resolve(DIST, rel);
  const inside = target === DIST || target.startsWith(DIST + path.sep);
  const candidate = inside && rel ? target : path.join(DIST, 'index.html');

  fs.stat(candidate, (err, st) => {
    if (err || !st.isFile()) {
      // vue-router 走 history 模式：未知路径交回 index.html 由前端路由解析
      return sendFile(req, res, path.join(DIST, 'index.html'));
    }
    return sendFile(req, res, candidate);
  });
}

function sendFile(req, res, file) {
  const ext = path.extname(file).toLowerCase();
  const isEntry = ext === '.html';
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    // 静态资源的缓存策略分两类，**不能一视同仁**（2026-11-08 踩过）：
    //   index.html      必须 no-cache —— 它是入口清单，写死了本次构建的
    //                   chunk hash。让浏览器启发式缓存它，用户就一直加载旧
    //                   hash 的 js；新构建又删了旧文件，结果是「后端明明加了
    //                   功能，界面上一个都没有」，且普通刷新也不会好。
    //   带 hash 的资源  immutable 长缓存 —— 内容变文件名就变，缓存越久越好。
    // ETag 用长度+内容哈希：不 stat 文件（statSync 在异步回调里会阻塞事件
    // 循环，且文件被外部删掉时会抛），内容变了 ETag 必变。
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': buf.length,
      // 安全头（P2-21）：HTML 是唯一可执行上下文，给它完整 CSP；
      // 其余静态资源（js/css/图片）至少带 nosniff/DENY/no-referrer
      ...applySecurityHeaders(isEntry ? 'html' : 'static'),
    };
    if (isEntry) {
      const etag = `"${require('crypto').createHash('sha1').update(buf).digest('hex').slice(0, 16)}"`;
      headers['ETag'] = etag;
      // no-cache = 可以用缓存副本，但每次必须回源校验。不是 no-store：
      // 那会让每次刷新整包重下 index.html。
      headers['Cache-Control'] = 'no-cache';
      if (String((req && req.headers && req.headers['if-none-match']) || '') === etag) {
        res.writeHead(304, headers);
        return res.end();
      }
    } else {
      headers['Cache-Control'] = 'public, max-age=31536000, immutable';
    }
    res.writeHead(200, headers);
    res.end(buf);
  });
}

function sendJSON(res, status, data, extraHeaders) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    // CORS fail-closed（P0-1）：见 ../cors.js；默认不发 ACAO
    ...(res._cors || {}),
    // 管理端接口是实时数据（模型表、账号、埋点）。浏览器/中间层一旦缓存
    // 就会把「上游已更新」看成「界面还是旧的」，且普通刷新也不会重新请求。
    'Cache-Control': 'no-store',
    // 安全头（P2-21）：API 的最小集（HTML 那套 CSP 对 JSON 无意义）
    ...applySecurityHeaders('json'),
    ...(extraHeaders || {}),
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

router.mount(PREFIX + '/auth', authRoutes.map((r) => ({ ...r, path: r.path.replace(/^\/auth/, '') })));
router.mount(PREFIX + '/system', systemRoutes);
router.mount(PREFIX + '/keepalive', keepaliveRoutes);
router.mount(PREFIX + '/billing', require('./routes/billing').routes);
router.mount(PREFIX + '/points', pointsRoutes);
router.mount(PREFIX + '/stats', statsRoutes);
router.mount(PREFIX + '/usage', usageRoutes);
router.mount(PREFIX + '/reqlogs', reqlogRoutes);
router.mount(PREFIX + '/chatlab', chatlabRoutes);
// 媒体与搜索（生图 / TTS / 视频 / 联网搜索 / 图搜）：此前只有 OpenAI 协议入口，
// 管理端没有任何页面——进程内直调 media.js 与 qwenwork/search.js（chatlab 同模式）
router.mount(PREFIX + '/media', require('./routes/media').routes);
router.mount(PREFIX + '/models', modelsRoutes);
// 路由组（P1-7）：只读观测面（当前会走谁 / 跳过了谁 / 配置里被丢弃的条目）
router.mount(PREFIX + '/route-groups', require('./routes/route-groups').routes);
router.mount(PREFIX + '/qwenwork', qwenworkRoutes);
router.mount(PREFIX + '/traework', traeworkRoutes);
// 调研融合批次（2026-11-08）：TRAE 运行期开关 / 运维告警 / 日志 / 指标 / 月度账单
router.mount(PREFIX + '/trae-runtime', require('./routes/trae-runtime').routes);
router.mount(PREFIX + '/alerts', require('./routes/alerts').routes);
router.mount(PREFIX + '/logs', require('./routes/logs').routes);
router.mount(PREFIX + '/metrics', require('./routes/metrics').routes);
router.mount(PREFIX + '/monthly-billing', require('./routes/monthly-billing').routes);
router.mount(PREFIX + '/qoder', qoderRoutes);
// Qoder 运行期配置 + 自动签到排程（P0-3 / P0-1，docs/QODER-GATEWAY-FEATURE-MERGE.md）
router.mount(PREFIX + '/qoder-runtime', require('./routes/qoder-runtime').routes);
router.mount(PREFIX + '/workbuddy', workbuddyRoutes);
// 备份分区表（批次十四）：导出勾选 / 导入合并读同一张 SECTION_TABLE，预览零写盘
router.mount(PREFIX + '/backup', require('./routes/backup').routes);
// 存储管理（批次十七）：data/ 四类视图 + 先预览再确认的清理 + 60s 快照
router.mount(PREFIX + '/storage', require('./routes/storage').routes);
// 账号凭据落盘加密（G12 / P56）：状态只读 + 明文一键迁移（显式动作）
router.mount(PREFIX + '/creds', require('./routes/creds').routes);
// 临期快照只读出仓（批次二十一）：账号卡角标的数据源，快照本身由各 /credits 写方维护
router.mount(PREFIX + '/expiring', require('./routes/expiring').routes);
router.mount(PREFIX + '/keys', keysRoutes);
router.mount(PREFIX + '/cc-switch', ccswitchRoutes);
router.mount(PREFIX + '/agent-setup', require('./routes/agent-setup').routes);
router.mount(PREFIX + '/channel-balance', require('./routes/channel-balance').routes);
router.mount(PREFIX + '/account', accountRoutes);
router.mount(PREFIX + '/web-accounts', webAccountsRoutes);
// 上传 auth.json + .cookie-key 导入（P48）：Docker/服务器无法本机直读时用；
// 同账号更新不重复新建，响应与审计不回显凭证。桌面同步开关也在这组（默认关）。
router.mount(PREFIX + '/accounts', accountsImportRoutes);
// 账号导入/导出（跨通道搬凭证）：与 /system/backup 分工不同——那个搬配置，
// 这个搬账号。导出是敏感 GET，路由内自己判 admin（GET 默认对 viewer 放行）。
router.mount(PREFIX + '/account-transfer', accountTransferRoutes);
router.mount(PREFIX + '/checkin', checkinRoutes);
router.mount(PREFIX + '/dumate', dumateRoutes);
router.mount(PREFIX + '/auto-checkin', autotask.routes);
// 实测倍率自动重测（P1-2 / #32）：本体 src/dumate-rate-probe.js，这里只挂端点
router.mount(PREFIX + '/dumate-rate-monitor', require('./routes/dumate-rate').routes);

const server = http.createServer((req, res) => {
  // 整个回调包一层：静态分支与同步抛错都不在 router.handle 的 catch 之内，
  // 一个未捕获异常会让管理端整个进程退出（界面、key、审计全下线）
  try {
    handleRequest(req, res);
  } catch (err) {
    log('request error:', err.message);
    // P26-2：分类出口在 router.sendError（请求错 4xx + code；未知异常仍是 500 internal_error）
    if (!res.headersSent) router.sendError(res, err);
    else res.end();
  }
});

function handleRequest(req, res) {
  // CORS 白名单判定（fail-closed，P0-1）：入口算一次挂到 res 上，
  // router/admin 的 sendJSON 与下面的 preflight 统一取用。
  res._cors = cors.headersFor(req);
  // CORS preflight：仅白名单命中的 Origin 才回 ACAO。开发期 Vite(5173) 直连
  // 本端口需在 DUMATE_CORS_ORIGINS 里显式列出；生产同源不需要 CORS。
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...res._cors,
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    return res.end();
  }

  const url = req.url.split('?')[0];

  // Prometheus 抓取入口（调研 P2-17）：根路径 /metrics，与 /api/admin/metrics
  // 同一渲染。可选 DUMATE_METRICS_TOKEN；未配时允许匿名——标签是低基数的
  // channel/model/status/state，没有账号 id、key、req_id。
  if (url === '/metrics') {
    return require('./routes/metrics').handleMetrics(req, res);
  }

  if (url === PREFIX + '/healthz') {
    // 进程身份（2026-11-07 融合项 P1-6）：与网关 /health 同口径——service 是
    // 品牌级判据，role 区分入口。管理端没有独立的 X-Service 探测需求，
    // 头也一并带上，四个进程口径完全一致。
    const identity = require('../service-identity').identity('admin');
    return sendJSON(res, 200, {
      status: 'ok',
      service: identity.service,
      role: identity.role,
    }, { 'X-Service': identity.service });
  }

  if (url.startsWith(PREFIX + '/')) {
    // 异步链上的拒绝也要收在这里：router.handle 内部对 JSON 解析失败等
    // 会 reject，不加 catch 就是 unhandledRejection → 进程退出
    return router.handle(req, res, url).catch((err) => {
      log('route error:', err.message);
      if (!res.headersSent) router.sendError(res, err);
      else res.end();
    });
  }

  return serveStatic(req, res, url);
}

function start() {
  ensureDir();
  // 定时器只在进程内，重启后按保存的配置重新排期
  autotask.schedule();
  // 任务轮询定时器同样只活在进程内，重启后按保存的配置重新排期
  taskScheduler.schedule();
  // WorkBuddy 自动签到排程（P0-1）：开关默认关，配置落盘后重启自恢复。
  // 与上面两个排程同进程（管理端）——两个进程各排一份会把上游请求翻倍。
  try { require('../workbuddy/autocheckin').schedule(); } catch (e) { log(`⚠ WorkBuddy 自动签到排程异常（不阻断启动）: ${e.message}`); }
  // Qoder 自动签到排程（P0-1）：开关默认关，配置落盘后重启自恢复。
  // Qoder 零额度时聊天是**挂起**而不是报错——漏签等于通道不可用，所以这条与
  // WorkBuddy 那条同优先级。同样只在管理端进程排一份（两进程各排会翻倍上游请求）。
  try { require('../qoder/autocheckin').schedule(); } catch (e) { log(`⚠ Qoder 自动签到排程异常（不阻断启动）: ${e.message}`); }
  // 低频余额刷新（2026-11-07 融合项 P1-5）：默认关闭，配置落盘后重启自恢复
  try { require('../balance-refresh').schedule(); } catch (e) { log(`⚠ 余额刷新排程异常（不阻断启动）: ${e.message}`); }
  // 运维告警规则评估（2026-11-08 调研 P1-6）：默认关闭，环境变量显式开启
  try { require('./routes/alerts').schedule(); } catch (e) { log(`⚠ 告警排程异常（不阻断启动）: ${e.message}`); }
  // 实测倍率自动重测（2026-12-24 P1-2 / #32）：**只在管理端进程排这一份**——
  // 探针是计费请求，网关进程再排一份等于把上游请求（和积分消耗）翻倍。
  // 开关出厂为关，配置落盘后重启自恢复；开启只能走 PUT /dumate-rate-monitor/config。
  try { require('../dumate-rate-probe').schedule(); } catch (e) { log(`⚠ 倍率重测排程异常（不阻断启动）: ${e.message}`); }
  // 账号回收站留存清扫（批次十六）：boot 一轮 + 每小时。删除/恢复/清空全部只发生在
  // 管理端进程，网关进程从不写回收站文件——单进程写就单进程清，不引入跨进程写竞争
  try { require('./trash').startSweep(); } catch (e) { log(`⚠ 回收站清扫异常（不阻断启动）: ${e.message}`); }
  // 桌面 auth.json 自动同步（P48）：开关默认关；关闭时每轮只读一次小配置，
  // 不 stat auth.json、不碰账号文件。只在管理端进程排（账号写盘方）。
  try { require('../desktop-auth-sync').start(); } catch (e) { log(`⚠ 桌面 auth.json 自动同步排程异常（不阻断启动）: ${e.message}`); }
  // 运行时模块接线（池恢复 / livecfg / 计量探活），失败不阻断管理端启动
  try { boot.init({ log }); } catch (e) { log(`⚠ 启动接线异常（不阻断启动）: ${e.message}`); }
  // 优雅停止：保活排程与进行中的一轮、池状态、计量分桶落盘后再退
  process.once('SIGINT', () => {
    log('收到 SIGINT，刷盘退出…');
    try { require('../balance-refresh').stop(); } catch (e) { /* 停不掉就随进程退 */ }
    try { require('./routes/alerts').stop(); } catch (e) { /* 同上 */ }
    boot.shutdown('SIGINT', true);
  });
  process.once('SIGTERM', () => {
    log('收到 SIGTERM，刷盘退出…');
    try { require('../balance-refresh').stop(); } catch (e) { /* 同上 */ }
    try { require('./routes/alerts').stop(); } catch (e) { /* 同上 */ }
    boot.shutdown('SIGTERM', true);
  });
  process.once('exit', () => { try { boot.shutdown('exit'); } catch (e) { /* 退出路径不再抛 */ } });
  log('dumate2api admin starting...');

  if (process.argv.includes('--reset-admin')) {
    // 支持 --password=xxx：默认随机串要手抄，输错一个字符就白跑一轮
    const arg = process.argv.find((a) => a.startsWith('--password='));
    const plain = arg ? arg.slice('--password='.length) : null;
    if (plain !== null && plain.length < 6) {
      log('  ✗ 密码至少 6 位，未做修改');
      process.exit(1);
    }
    const pwd = auth.resetAdminPassword(plain);
    log('');
    log('  管理员密码已重设');
    log(`    用户名: admin`);
    log(`    密码:   ${pwd}`);
    log('  旧会话已全部失效。');
    log('');
  } else {
    const { created } = auth.bootstrapUsers();
    if (created) {
      // 只在首次启动出现一次：写进文件等于在磁盘上留一份明文口令。
      // 丢了就用 `node src/admin/server.js --reset-admin` 重设。
      log('');
      log('  初始管理员已创建');
      log(`    用户名: admin`);
      log(`    密码:   ${created}`);
      log('  请登录后立即修改，此密码不会再显示。');
      log('');
    }
  }

  server.listen(PORT, HOST, () => {
    log(`✓ admin listening on http://${HOST}:${PORT}`);
    if (!fs.existsSync(path.join(DIST, 'index.html'))) {
      log('⚠ web/dist/index.html missing — run `cd web && npm run build` to serve the UI');
    }
  });
}

start();

module.exports = { server };
