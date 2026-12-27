// src/admin/routes/system.js - 网关与上游状态
const http = require('http');
const discovery = require('../../discovery');
const launcher = require('../../upstream-launcher');
const livecfg = require('../../livecfg');
const { safeDecode } = require('../qs');

// 要观察的网关端口。默认 9080（对外网关，2026-11 端口统一后只有这一套），
// 并行跑第二个实例时通过 DUMATE_ADMIN_GATEWAY_PORT 指过去——管理端与网关是
// 两个独立进程，各自监听不同端口，不能让管理端写死去看 9080，
// 否则并行实例会显示另一套实例的数字。
const PROXY_PORT = parseInt(
  process.env.DUMATE_ADMIN_GATEWAY_PORT || process.env.DUMATE2API_PORT || '9080',
  10,
);

function probeJSON(port, path, method = 'GET', body = null) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        timeout: 3000,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try { resolve({ ok: true, status: res.statusCode, data: JSON.parse(data) }); }
          catch (e) { resolve({ ok: true, status: res.statusCode, data: data }); }
        });
      }
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    if (payload) req.write(payload);
    req.end();
  });
}

// 复用发现链路即可，不另造一套判定：三级降级各查一次，
// 让界面能回答「端口是怎么找到的」，而不只是报一个数字。
// 全部走异步版本——PowerShell 冷启动 5 秒以上，同步调用会把管理端
// 整个事件循环卡住，期间所有页面都无响应。
async function discoveryTrail() {
  const cli = await discovery.discoverViaCommandLineAsync();
  const sockets = await discovery.discoverViaListeningSocketsAsync();
  const trail = [];
  if (cli) trail.push({ method: 'command-line --port', port: cli, hit: false });
  for (const p of sockets) trail.push({ method: 'listening socket', port: p, hit: false });
  return { trail, cli };
}

/** 区域视图参数（2026-11-03）：'cn' / 'intl'，缺省 = ''（全量，行为不变） */
function regionOf(url) {
  const m = String(url || '').match(/[?&]region=([^&]*)/);
  if (!m) return '';
  const raw = safeDecode(m[1]).toLowerCase();
  if (raw === 'cn') return 'cn';
  if (raw === 'intl' || raw === 'global') return 'intl';
  return '';
}

/** 账号的区域归一：只有明确 global/intl 才是国际，其余（含缺省）一律国内 */
function normRegion(v) {
  const s = String(v || '').toLowerCase();
  return (s === 'global' || s === 'intl') ? 'intl' : 'cn';
}

const routes = [
  {
    // 热配置读（F5/F6c）。返回当前生效的快照与落盘文件名——界面上
    // 「这个开关到底存在哪」要能被回答。只有白名单字段，见 src/livecfg.js。
    method: 'GET',
    path: '/config',
    handler: async ({ res }) => {
      require('../router').sendJSON(res, 200, {
        ok: true,
        file: livecfg.FILE,
        fields: livecfg.FIELDS,
        config: livecfg.Load(),
      });
    },
  },
  {
    // 热配置写。patch 语义：只传要改的键；未知键 400（白名单外不收，
    // 手滑写错键名让它静默无效比报错更伤）。写完立即生效：网关进程按
    // mtime 重读，不需要重启。
    method: 'PUT',
    path: '/config',
    handler: async ({ res, body }) => {
      try {
        const config = livecfg.Store(body || {});
        require('../router').sendJSON(res, 200, { ok: true, config });
      } catch (e) {
        require('../router').sendJSON(res, 400, { ok: false, error: e.message });
      }
    },
  },
  {
    method: 'GET',
    path: '/status',
    handler: async ({ req, res }) => {
      const proxy = await probeJSON(PROXY_PORT, '/health');

      let upstreamPort = proxy.ok && proxy.data ? proxy.data.upstream_port : null;
      let upstreamManaged = proxy.ok && proxy.data ? proxy.data.upstream_managed : false;
      let source = proxy.ok ? 'gateway /health' : 'unavailable';

      // 网关起了就直接用它的答案，不再跑发现链路：那两次 PowerShell 探测
      // 在本机实测合计要 20 秒以上，而结果对界面只是「端口是怎么找到的」
      // 这句说明——为一个展示字段付 20 秒延迟不值得。
      // 只有网关不可用时才真的需要自己去发现。
      let trail = [];
      if (proxy.ok) {
        trail = [{ method: 'gateway /health', port: upstreamPort, hit: true }];
      } else {
        const found = await discoveryTrail();
        trail = found.trail;
        const port = await discovery.discoverPort();
        if (port) {
          upstreamPort = port;
          source = 'admin direct discovery';
          upstreamManaged = port === discovery.MANAGED_PORT;
        }
        for (const step of trail) {
          if (step.port === upstreamPort) step.hit = true;
        }
      }

      const install = {
        dir: launcher.installRoot(),
        exe_exists: require('fs').existsSync(launcher.exePath()),
        config_exists: require('fs').existsSync(launcher.configPath()),
      };

      const profile = launcher.activeProfile();

      require('../router').sendJSON(res, 200, {
        admin: { port: req.socket.localPort, pid: process.pid },
        gateway: {
          port: PROXY_PORT,
          online: proxy.ok,
          // 数据面是否被全站暂停（P37）：以网关 /health 的 gatewayPaused 为准
          // （同一份热配置，网关每请求现读）。网关不在线时给 null——没有数据面
          // 可谈暂停；也不在管理端自己解析配置文件，两边 DUMATE_ADMIN_DATA 配错
          // 时那会把网关的实际行为说反。
          paused: proxy.ok && proxy.data && typeof proxy.data.gatewayPaused === 'boolean'
            ? proxy.data.gatewayPaused
            : null,
          upstream_port: upstreamPort,
          upstream_managed: upstreamManaged,
          source,
        },
        upstream: {
          port: upstreamPort,
          managed: upstreamManaged,
          managed_port: discovery.MANAGED_PORT,
          discovery: trail,
        },
        install,
        account: profile ? { name: profile.name, user_id: profile.userId } : null,
        versions: { node: process.version, admin: 'module-2' },
        // 两个上游通道并列报出。搭子是本地 HTTP 上游（有端口），
        // 千问办公是进程内直连（无端口，靠 wasm + 登录态）。
        // 分开报是为了让界面能回答「qwen/ 请求会在哪一步失败」。
        channels: (() => {
          // 搭子的账号信息与回落状态。
          //
          // 为什么必须报这两样：桌面凭证不可用时网关会**自动回落到网页凭证池**
          // （fallback-web.js），此时 ready=false 但请求仍然成功——界面若只看
          // ready，会把「正在用网页池」说成「凭证坏了」；而桌面凭证失效且回落
          // 也不可用时请求是真的全失败，此时又必须能说出来。
          // 网关的 /health 已经有 channels.dumate.fallback，这里补上同一口径。
          const dumateExtra = (() => {
            const out = { fallback: null, account: null, accounts: 0 };
            try {
              const launcher = require('../../upstream-launcher');
              const p = launcher.activeProfile();
              if (p) out.account = p.name || p.userId || '';
            } catch (e) { /* 读不到就留 null */ }
            try {
              // 网页凭证池：可用账号数 + 回落开关。回落可用性看「有没有可用账号」
              // 与开关状态，与网关 /health 的 fallback.available 同口径
              const pool = require('../../web-pool');
              const state = pool.snapshot ? pool.snapshot() : [];
              out.accounts = state.filter((a) => a.enabled).length;
              out.fallback = {
                enabled: process.env.DUMATE_WEB_FALLBACK !== '0',
                available: state.some((a) => a.enabled),
              };
            } catch (e) { /* 池读不到就留 null */ }
            return out;
          })();
          const out = {
            dumate: {
              ...require('../../channels').publicOf('dumate'),
              port: upstreamPort, ready: !!upstreamPort, managed: upstreamManaged,
              ...dumateExtra,
            },
          };
          try {
            const qw = require('../../qwenwork');
            const st = qw.status();
            const authStore = require('../../qwenwork/auth');
            // 账号信息必须从**账号池**读（自持凭证），不是客户端的 auth-v2.dat。
            // 早先这里读 credentials.decryptAuth()，那条链路在改成账号池后就废弃了，
            // 结果是：报出来的名字是旧文件的残留（可能根本不是主账号），
            // 且 refreshExpiresAt 取的是客户端那份早已过期的值，
            // 界面因此常驻「refresh token 已过期」的假告警。
            let acct = {};
            try {
              const a = authStore.preferred();
              if (a) {
                acct = {
                  account: a.nickname || a.username || String(a.id),
                  tier: a.tier || '',
                  // 多账号：报账号数，顶栏与仪表盘据此提示「池里还有几个」
                  accounts: st.accounts || 0,
                  tokenExpiresAt: a.expiresAt || null,
                  refreshExpiresAt: a.refreshExpiresAt || null,
                  refreshExpired: !!(a.refreshExpiresAt && Date.now() >= a.refreshExpiresAt),
                  // <24h 临期预警：过期即必须重新 device flow，提前亮牌
                  refreshExpiringSoon: !!(a.refreshExpiresAt && a.refreshExpiresAt > Date.now()
                    && a.refreshExpiresAt - Date.now() < 24 * 3600 * 1000),
                };
              }
            } catch (e) { /* 账号池读不到就只报通道状态 */ }
            out.qwenwork = {
              ...require('../../channels').publicOf('qwenwork'),
              ready: st.ready, wasm: st.wasm ? st.wasm.version : null,
              loggedIn: !!st.loggedIn, error: st.error || '',
              // ACP 链路上游实定档位（最近一次建会话的 extra_data.mode）
              acpMode: st.acpMode || null,
              ...acct,
            };
          } catch (e) {
            out.qwenwork = { ...require('../../channels').publicOf('qwenwork'), ready: false, error: e.message };
          }
          try {
            const tw = require('../../traework');
            const st = tw.status();
            const authStore = require('../../traework/auth');
            // TRAE 是多账号自持凭证：报账号数与最早到期的 token，
            // 顶栏徽标与仪表盘据此提示「要不要重新登录」。
            // 区域视图（2026-11-03）：顶栏切国内/国际时只报该区域的账号——
            // 否则国际视图的通道状态卡会写着国内账号名（bsk 真机抓到）
            const reg = regionOf(req.url || '');
            const usableAll = authStore.findUsable();
            const usable = reg ? usableAll.filter((a) => normRegion(a.region) === reg) : usableAll;
            const soonest = usable.reduce((m, a) => {
              const t = a.expiresAt || Infinity;
              return t < m ? t : m;
            }, Infinity);
            const refreshSoonest = usable.reduce((m, a) => {
              const t = a.refreshExpiresAt || Infinity;
              return t < m ? t : m;
            }, Infinity);
            out.traework = {
              ...require('../../channels').publicOf('traework'),
              // 区域视图下 ready 按该区域重算：该区没账号就是不可用
              ready: reg ? usable.length > 0 : st.ready,
              loggedIn: reg ? usable.length > 0 : !!st.loggedIn,
              accounts: reg ? usable.length : (st.accounts || 0),
              region: reg || undefined,
              account: usable[0] ? (usable[0].nickname || usable[0].uid || `账号 ${usable[0].id}`) : '',
              tokenExpiresAt: Number.isFinite(soonest) ? new Date(soonest).toISOString() : null,
              refreshExpiresAt: Number.isFinite(refreshSoonest) ? new Date(refreshSoonest).toISOString() : null,
              refreshExpired: Number.isFinite(refreshSoonest) ? Date.now() >= refreshSoonest : false,
              error: reg && !usable.length ? (reg === 'intl' ? '没有国际版账号' : '没有国内账号') : (st.error || ''),
            };
          } catch (e) {
            out.traework = { ...require('../../channels').publicOf('traework'), ready: false, error: e.message };
          }
          // Qoder：与 TRAE 同构（多账号自持凭证），但没有 wasm 依赖——
          // 签名纯本地，所以顶栏徽标不该显示「wasm 未知」。
          try {
            const qoder = require('../../qoder');
            const authStore = require('../../qoder/auth');
            const st = qoder.status();
            const usableAll = authStore.findUsable();
            // 区域视图：qoder 内部 global → 日志/界面统一 intl
            const reg = regionOf(req.url || '');
            const usable = reg ? usableAll.filter((a) => (String(a.region || 'cn').toLowerCase() === 'cn' ? 'cn' : 'intl') === reg) : usableAll;
            const soonest = usable.reduce((m, a) => {
              const t = a.expiresAt || Infinity;
              return t < m ? t : m;
            }, Infinity);
            const refreshSoonest = usable.reduce((m, a) => {
              const t = a.refreshExpiresAt || Infinity;
              return t < m ? t : m;
            }, Infinity);
            out.qoder = {
              ...require('../../channels').publicOf('qoder'),
              ready: reg ? usable.length > 0 : st.ready,
              loggedIn: usable.length > 0,
              accounts: reg ? usable.length : (st.accounts || 0),
              region: reg || undefined,
              // 明确标记：不需要任何客户端（与千问的 wasm 依赖形成对照）
              needsClient: false,
              account: usable[0] ? (usable[0].nickname || usable[0].uid || `账号 ${usable[0].id}`) : '',
              tokenExpiresAt: Number.isFinite(soonest) ? new Date(soonest).toISOString() : null,
              refreshExpiresAt: Number.isFinite(refreshSoonest) ? new Date(refreshSoonest).toISOString() : null,
              refreshExpired: Number.isFinite(refreshSoonest) ? Date.now() >= refreshSoonest : false,
              error: reg && !usable.length ? (reg === 'intl' ? '没有国际版账号' : '没有国内账号') : (st.error || ''),
            };
          } catch (e) {
            out.qoder = { ...require('../../channels').publicOf('qoder'), ready: false, needsClient: false, error: e.message };
          }
          // WorkBuddy：第五通道（双区域）
          try {
            const wb = require('../../workbuddy');
            const authStore = require('../../workbuddy/auth');
            const st = wb.status();
            const usableAll = authStore.findUsable();
            const reg = regionOf(req.url || '');
            const usable = reg ? usableAll.filter((a) => (String(a.region || '').toLowerCase() === 'global' ? 'intl' : 'cn') === reg) : usableAll;
            out.workbuddy = {
              ...require('../../channels').publicOf('workbuddy'),
              ready: reg ? usable.length > 0 : st.ready,
              loggedIn: usable.length > 0,
              accounts: reg ? usable.length : (st.accounts || 0),
              region: reg || undefined,
              needsClient: false,
              account: usable[0] ? (usable[0].nickname || usable[0].uid || `账号 ${usable[0].id}`) : '',
              error: reg && !usable.length ? (reg === 'intl' ? '没有国际版账号' : '没有国内账号') : (st.error || ''),
            };
          } catch (e) {
            out.workbuddy = { ...require('../../channels').publicOf('workbuddy'), ready: false, needsClient: false, error: e.message };
          }
          return out;
        })(),
      });
    },
  },
  {
    // ── 运维动作（2026-11-07 清单项 11）──三个写操作都是 admin-only
    //（router 层对非 GET 统一强制），每个都落审计。

    // 池一键复活：把所有非健康账号（冷却/熔断/禁用/暂停）逐个 revive。
    // 用途：明确知道是「误伤」（比如限流被放大成熔断的那次教训）后的快速复位，
    // 不是日常操作——日常恢复走 keepalive 的余额解冻闭环。
    method: 'POST',
    path: '/pool-revive-all',
    handler: ({ res }) => {
      const { pool } = require('../../pool');
      const rows = pool.snapshot() || [];
      const sick = rows.filter((r) => r.state !== 'healthy');
      const revived = [];
      for (const r of sick) {
        try { pool.revive(String(r.id)); revived.push({ id: r.id, uid: r.uid || String(r.id) }); } catch (e) { /* 单个失败不影响其余 */ }
      }
      require('../../admin/auth').audit('admin', 'pool_revive_all', '', `${revived.length}/${sick.length} 复位`);
      return require('../router').sendJSON(res, 200, { ok: true, revived: revived.length, sick: sick.length, detail: revived });
    },
  },
  {
    // 通道级风控参数（P1-9，P1-1 起含搭子）。返回**当前生效值 + 来源**，而不只是
    // 面板里填的数字：同一个旋钮有 env、面板、内置默认三个来源，界面上看不到
    // 「到底谁在生效」时，改面板没效果就无从归因（本项目一贯的判据：每个事实
    // 必须可观测）。解析单一实现是 src/throttle.js。
    //
    // 旋钮**按通道声明可用性**（throttle.KNOBS_BY_CHANNEL）：搭子没有 retryMax
    // （链路里没有播报修复）。界面要照 `knobs[].supported` 渲染，不能自己写死
    // 三列——否则「界面能填、后端不消费」的假旋钮又回来了。表头文案与通道
    // 提示也从这里给（knobLabels / knobHint），别硬编码进 Vue。
    method: 'GET',
    path: '/throttle',
    handler: ({ res }) => {
      const throttle = require('../../throttle');
      const channelsMod = require('../../channels');
      const repair = require('../../repair');
      const { DEFAULTS } = require('../../pool');
      // 未设时的兜底值（来源分三种，界面上要能说清「3 是面板填的还是环境变量的」）
      const FALLBACK = {
        inflightMax: Number(DEFAULTS && DEFAULTS.inFlightMax) || 4,
        minIntervalMs: 0,
        retryMax: Number(repair.DEFAULT_REPAIR_MAX) || 0,
      };
      // 文案的单一来源：表头与通道提示。前端只兜底，不在 Vue 里另写一份口径。
      const KNOB_LABELS = {
        inflightMax: '在途并发帽（每账号）',
        minIntervalMs: '账号最小间隔（ms）',
        retryMax: '短故障重试次数',
      };
      const KNOB_HINT = {
        dumate: '搭子走网页凭证池：间隔只约束新会话首轮，换号重试不受限；'
          + '本通道无短故障重试（链路里没有播报修复）',
      };
      // 内联图片上限（P1-6）也放这个响应里：同一份 livecfg、同一个页面，
      // 多开一个端点只是多一次往返，而「风控」在界面上是一件事。
      const imageBudget = require('../../image-budget');
      return require('../router').sendJSON(res, 200, {
        ok: true,
        file: livecfg.FILE,
        throttleMaxMs: throttle.throttleMaxMs(),
        throttleMaxMsEnv: 'DUMATE_THROTTLE_MAX_MS',
        fallback: FALLBACK,
        knobs: throttle.KNOBS,
        knobLabels: KNOB_LABELS,
        knobHint: KNOB_HINT,
        imageBudget: {
          ...imageBudget.limits(),
          panel: livecfg.Load().imageBudget || { maxBytes: 0, maxTotalBytes: 0, maxEdge: 0 },
          env: {
            maxBytes: imageBudget.ENV_MAX_MB,
            maxTotalBytes: imageBudget.ENV_TOTAL_MB,
            maxEdge: imageBudget.ENV_MAX_EDGE,
          },
          // 压缩缓存的可观测面：命中率低说明「同图重复发送」的假设不成立，
          // 那缓存就是在白占内存；命中率高说明每一轮都在省一次缩放。
          cache: imageBudget.cacheStats(),
        },
        channels: throttle.all().map((row) => {
          // `knobs` 是**数组主形状**（前端照它渲染表头与 supported；顺序即
          // throttle.KNOBS 顺序）。`byName` 是给只想按名取值的调用方的便捷映射，
          // 与数组里是同一批对象，不会漂移。
          const knobs = throttle.KNOBS.map((k) => {
            const v = row.knobs[k];
            const supported = v.supported !== false;
            return {
              ...v,
              name: k,
              supported,
              fallback: FALLBACK[k],
              // 不支持的旋钮**不报生效值**：给它一个数字（哪怕是 fallback）就等于
              // 宣称「这个值在生效」，而消费点根本不存在——那正是本仓最忌的
              // 静默不一致。界面按 supported 渲染成「—」。
              effective: supported ? (v.value == null ? FALLBACK[k] : v.value) : null,
            };
          });
          const byName = Object.fromEntries(knobs.map((it) => [it.name, it]));
          return {
            channel: row.channel,
            label: channelsMod.label(row.channel),
            knobs,
            byName,
            hint: KNOB_HINT[row.channel] || '',
          };
        }),
      });
    },
  },
  {
    // 图片压缩缓存（P1-6b）：只读统计在 GET /throttle 里，这里只负责清。
    // 什么时候需要清：改了 maxEdge 之后旧结果仍按原图指纹命中（键不含参数），
    // 于是「改了没效果」——这是缓存的键设计带来的，必须给一个显式出口。
    method: 'POST',
    path: '/image-cache/clear',
    handler: ({ res }) => {
      const imageBudget = require('../../image-budget');
      const before = imageBudget.cacheStats();
      imageBudget.cacheClear();
      require('../../admin/auth').audit('admin', 'image_cache_clear', '', `${before.entries} 条`);
      return require('../router').sendJSON(res, 200, { ok: true, cleared: before.entries, before });
    },
  },
  {
    // 通道级人工恢复（P1-9 的「提供人工恢复入口」）：只 revive 该通道的账号，
    // 不动其它通道的状态。省略 channel = 全池（等价 /pool-revive-all）。
    //
    // 为什么按通道分：五通道共用一台池，但故障原因是各自上游给的——Qoder
    // 排队被放大成熔断时，没有理由顺手把 TRAE 的凭证失效状态一起复位。
    //
    // uid 键位**两套**（见 src/channel-pool.js）：直连四通道是 `${channel}:${id}`，
    // 网页池（搭子）账号是**裸数字 id**。所以 dumate 不能按 `${channel}:` 前缀
    // 过滤（那样永远匹配 0 行、界面显示「已复位 0 个」而实际什么都没做）——
    // 它按「不属于任何已知直连通道前缀」过滤，响应里的 scope 如实说明用了哪种匹配。
    method: 'POST',
    path: '/pool-revive',
    handler: ({ res, body }) => {
      const throttle = require('../../throttle');
      const channelsMod = require('../../channels');
      const raw = String((body && body.channel) || '').trim().toLowerCase();
      if (raw && !throttle.CHANNELS.includes(raw)) {
        return require('../router').sendJSON(res, 400, {
          ok: false,
          error: `未知通道: ${raw}（可用: ${throttle.CHANNELS.join(', ')}）`,
        });
      }
      const { pool } = require('../../pool');
      const rows = pool.snapshot() || [];
      // 网页池账号 = **裸数字 id**，所以「不属于任何已知直连通道前缀」即它。
      // 已知前缀取自 throttle.CHANNELS（含本行以外的通道），加通道不会漏。
      const otherPrefixes = throttle.CHANNELS.filter((c) => c !== raw).map((c) => `${c}:`);
      const isWebPool = (r) => !otherPrefixes.some((p) => String(r.id || '').startsWith(p));
      const mine = !raw ? rows : raw === 'dumate' ? rows.filter(isWebPool)
        : rows.filter((r) => String(r.id || '').startsWith(`${raw}:`));
      const scope = !raw ? 'all' : (raw === 'dumate' ? 'web-pool' : `prefix:${raw}:`);
      const sick = mine.filter((r) => r.state !== 'healthy');
      const revived = [];
      for (const r of sick) {
        try { pool.revive(String(r.id)); revived.push({ id: r.id, uid: r.uid || String(r.id) }); } catch (e) { /* 单个失败不影响其余 */ }
      }
      require('../../admin/auth').audit('admin', 'pool_revive', raw || 'all', `${revived.length}/${sick.length} 复位`);
      return require('../router').sendJSON(res, 200, {
        ok: true, channel: raw || '', label: raw ? channelsMod.label(raw) : '全部通道',
        scope,
        revived: revived.length, sick: sick.length, total: mine.length, detail: revived,
      });
    },
  },
  {
    // 上游拉起：8980 活着就不动（already_running）；死了 spawn 一个新的并等端口。
    // launcher 是无条件 spawn + 钉死 -port 8980（见 upstream-launcher.js 注释），
    // 所以「重拉」的正确语义是先探测再决定，不是无脑 spawn（端口被占时新进程
    // 绑定失败白死一个）。
    method: 'POST',
    path: '/upstream-relaunch',
    handler: async ({ res }) => {
      const launcher = require('../../upstream-launcher');
      const alive = await launcher.waitForPort(8980, '127.0.0.1', 1500).catch(() => false);
      if (alive) {
        return require('../router').sendJSON(res, 200, { ok: true, action: 'already_running', detail: '8980 已在监听，未动它' });
      }
      try {
        const { pid } = await launcher.ensureUpstreamProcess(8980);
        const up = await launcher.waitForPort(8980, '127.0.0.1', 20000).catch(() => false);
        require('../../admin/auth').audit('admin', 'upstream_relaunch', '8980', up ? 'spawned' : 'spawn 后端口未就绪');
        return require('../router').sendJSON(res, 200, {
          ok: up, action: 'spawned', pid,
          detail: up ? '已拉起并确认 8980 就绪' : '进程已 spawn 但 20 秒内端口未就绪——看登录态是否有效（launcher 需要 auth.json 有已登录账号）',
        });
      } catch (e) {
        require('../../admin/auth').audit('admin', 'upstream_relaunch', '8980', `失败: ${e.message}`);
        return require('../router').sendJSON(res, 200, { ok: false, action: 'failed', detail: e.message });
      }
    },
  },
  {
    // 配置备份导出（2026-11-07 清单项 14）：**配置类**文件合并成单 JSON 下载；
    // 账本（requests/credits 等，最大的 11MB+）不进包，只给行数清单——
    // 备份的目的是「换机/重装时把配置带走」，账本要整目录拷贝。
    //
    // **安全口径（审计 2026-12-28，admin-verified #82）**：
    //   1. 改成 **POST**——GET 会被跨站顶层导航 / 预取触发，且此前对 viewer 放行；
    //   2. handler 内显式 **admin-only**（router 只拦非 GET，GET 不拦；改 POST 后
    //      虽已被 router 拦，这里仍再判一次，避免日后 route 加 write 白名单时漏掉）；
    //   3. 每次导出**落审计**（此前无任何痕迹）；
    //   4. 默认**输出脱敏**：keys.json 的 plain（明文 API key）与 admin-users.json
    //      的 hash（口令哈希）替换成占位符；确需可恢复的完整备份时由请求体
    //      `{ includeSecrets: true }` 显式索取（迁移场景，仍限 admin）。脱敏后的
    //      包仍能恢复大部分配置，但不含可用的明文 key / 口令哈希。
    method: 'POST',
    path: '/backup',
    handler: async ({ res, body, user }) => {
      // admin 闸门：不被 router 的「非 GET 即 admin」默认规则兜底，显式判一次
      if (!(user && user.role === 'admin')) {
        return require('../router').sendJSON(res, 403, { error: 'admin_only' });
      }
      const includeSecrets = !!(body && body.includeSecrets === true);
      const fs = require('fs');
      const path = require('path');
      const { DATA_DIR } = require('../store');
      // livecfg.json 是真正的运行期热配置（throttle / imageBudget / hiddenModels /
// recordClientInfo / retention）。旧的 hot-config.json 在本仓库没有任何
// 读取方，留着只会在备份里带出一份永远不生效的文件；仍保留它以便恢复旧备份。
      const CONFIG_FILES = ['model-map.json', 'keepalive.json', 'notify.json', 'keys.json', 'livecfg.json', 'hot-config.json', 'admin-users.json'];
      const REDACTED = '(已脱敏)';
      const redactConfig = (name, data) => {
        if (includeSecrets || !data || typeof data !== 'object') return data;
        if (name === 'keys.json' && Array.isArray(data.keys)) {
          // hash 是 sha256，可直接用于鉴权校验、无法离线爆破出原 key，保留；
          // plain 才是可被直接拿来用的明文 key，抹掉
          return { ...data, keys: data.keys.map((k) => (k && k.plain ? { ...k, plain: REDACTED } : k)) };
        }
        if (name === 'admin-users.json') {
          // 口令哈希可离线爆破；脱敏后这份备份无法用于恢复登录，需含凭据版
          const out = {};
          for (const [u, rec] of Object.entries(data)) {
            out[u] = rec && typeof rec === 'object' && rec.hash ? { ...rec, hash: REDACTED } : rec;
          }
          return out;
        }
        return data;
      };
      const config = {};
      for (const f of CONFIG_FILES) {
        const p = path.join(DATA_DIR, f);
        if (fs.existsSync(p)) {
          try { config[f] = redactConfig(f, JSON.parse(fs.readFileSync(p, 'utf8'))); } catch (e) { config[f] = { __error: e.message }; }
        }
      }
      const ledgers = {};
      for (const f of fs.readdirSync(DATA_DIR).filter((x) => x.endsWith('.jsonl'))) {
        try {
          ledgers[f] = fs.readFileSync(path.join(DATA_DIR, f), 'utf8').split('\n').filter(Boolean).length;
        } catch (e) { ledgers[f] = -1; }
      }
      // 审计：只记条目数与是否含凭据，不记任何内容
      try {
        require('../auth').audit(user.username, 'config_backup', includeSecrets ? '含凭据' : '脱敏', `${Object.keys(config).length} 个文件`);
      } catch (e) { /* 审计失败不影响导出 */ }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="dumate2api-backup-${new Date().toISOString().slice(0, 10)}.json"`,
        'Cache-Control': 'no-store',
        'Pragma': 'no-cache',
      });
      return res.end(JSON.stringify({
        exported_at: new Date().toISOString(),
        redacted: !includeSecrets,
        note: includeSecrets
          ? '本文件含 API key 明文与 admin-users.json 口令哈希——请按敏感凭据保管；账本（jsonl）请直接拷贝 data/ 目录'
          : '本文件已脱敏（key 明文与口令哈希替换为占位符），不可用于恢复登录/密钥；需要完整备份请显式 includeSecrets=true。账本（jsonl）请直接拷贝 data/ 目录',
        config,
        ledgers,
      }, null, 2));
    },
  },
  {
    // 桌面客户端版本（2026-11-07 清单项 13）：从注册表 Uninstall 键读
    // DisplayVersion。客户端自动升级会改变端点行为（社区实测的端口漂移
    // 就是升级带来的），管理端先要能「看见当前装的是哪个版本」。
    // reg query 走异步 exec + 5 秒超时——PowerShell 冷启动 5 秒以上的教训
    // 在 system.js 头注释里写着，绝不能同步 exec 卡事件循环。
    method: 'GET',
    path: '/dumate-version',
    handler: async ({ res }) => {
      const { exec } = require('child_process');
      const version = await new Promise((resolve) => {
        const cmd = 'reg query HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall /s /f "DuMate" /d';
        const t = setTimeout(() => resolve(null), 5000);
        exec(cmd, { timeout: 4500 }, (err, stdout) => {
          clearTimeout(t);
          if (err) return resolve(null);
          const m = String(stdout || '').match(/DuMate\s+([\d.]+)/);
          resolve(m ? m[1] : null);
        });
      });
      return require('../router').sendJSON(res, 200, { ok: true, version, hint: version ? null : '注册表查询失败或未安装（5 秒超时也可能只是机器忙）' });
    },
  },
  {
    // 配置恢复（调研 P1-8）：与 /backup 成对。恢复前自动把当前配置打进
    // data/config-backup/，逐文件原子写，非法整包一口拒掉（不做半恢复）。
    // 响应带 no-store——备份/恢复体含 key 明文与口令哈希。
    method: 'POST',
    path: '/restore',
    // 配置恢复体里可能含整份 keys.json / livecfg（含明文），默认 1MB 不够
    maxBody: 16 * 1024 * 1024,
    handler: ({ res, body, user }) => {
      const out = require('../../config-restore').restore(body);
      if (!out.ok) return require('../router').sendJSON(res, 400, out);
      try {
        require('../auth').audit(user && user.username, 'config_restore', out.backup, `${out.restored.length} 个文件`);
      } catch (e) { /* 审计失败不影响已完成的恢复 */ }
      return require('../router').sendJSON(res, 200, {
        ...out,
        note: '已恢复配置类文件；账本 jsonl 与账号凭证不在恢复范围，需整目录拷贝。其他进程按 mtime 热读，无需重启。',
      });
    },
  },
];

module.exports = { routes };
