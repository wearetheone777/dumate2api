// src/dumate-web.js - 百度搭子网页端接口封装（签到 / 抽奖 / 任务 / 积分）
//
// 这些接口是网页端（dumate.baidu.com）与桌面端内嵌 H5 共用的一套，
// 从客户端 app.asar 与网页 bundle 里提取，两端常量完全一致：
//
//   base = /api/dumate/activity   (growth_plan_2026)
//     签到      POST /api/dumate/points/loginBonus
//     签到信息  GET  /api/dumate/points/loginBonusInfo
//     抽奖状态  GET  /api/dumate/activity/growth-plan/draw/status
//     抽奖      POST /api/dumate/activity/growth-plan/draw
//     领奖      POST /api/dumate/activity/growth-plan/prize/claim
//     任务列表  GET  /api/dumate/activity/growth-plan/tasks
//     完成任务  POST /api/dumate/activity/growth-plan/task/complete
//     积分明细  GET  /api/dumate/points/quota_overview
//     发放记录  GET  /api/dumate/points/records/charge
//     消耗记录  GET  /api/dumate/points/records/usage
//
// 认证：浏览器同源 cookie（BDUSS 等）。桌面端把请求交给 Go 后端的
// cookie-proxy 转发，我们这里直接带 cookie 请求云端。
const https = require('https');
const cookieUtil = require('./cookie');
const clientShape = require('./client-shape');
const audio = require('./dumate-audio');

const BASE = process.env.DUMATE_WEB_BASE || 'https://www.dumate.cn';
const TIMEOUT = parseInt(process.env.DUMATE_WEB_TIMEOUT || '20000', 10);

// 2026-12-03 issue #19：`www.dumate.cn` 上 growth-plan 的 tasks / draw/status
// 固定回 403 `{"error":"forbidden"}`（无 logId/code/message，不是业务层返回），
// 同一 Cookie 换 `dumate.baidu.com` 全部 200——本文件头部记录的网页端本来就是
// dumate.baidu.com，两个域是同一套接口的两条入口。生产域下加一条容灾候选；
// 自建/测试 base 不追加生产域（凭证不能跨环境重放，与 web-pool TOKEN_HOSTS 同纪律）。
const PROD_WEB_HOSTS = new Set(['www.dumate.cn', 'dumate.cn']);
const PROD_FALLBACK_BASE = 'https://dumate.baidu.com';

// 2026-12-29 P45 双端签到：PC/客户端端（console.bce.baidu.com）是与网页端
// （dumate.baidu.com）**彼此独立**的第二条签到通道，两端每天各能领一次
// （网页端约 200 分、PC 端约 300 分，实测以服务端为准）。请求形状与网页端
// 同一套 loginBonusInfo / loginBonus 端点，但 origin 换到 console 域、出站带
// 客户端形状头（desktopActivityHeaders，csrftoken 取 bce-user-info）。
// 凭证复用现有网页账号 cookie（同一账号的 cookie 同时含 bce-sessionid 与
// bce-user-info），**不新建 cookie 池**。
const PC_BASE = process.env.DUMATE_PC_BASE || 'https://console.bce.baidu.com';

/**
 * 该响应是否值得换另一条生产域重试。两种都是「网关层换域有意义」的情形：
 *  - 裸 403（issue #19）：www.dumate.cn 对 growth-plan 动作固定 403，
 *    dumate.baidu.com 同源 cookie 200。
 *  - GET 空 200（issue #26）：www.dumate.cn 对 quota_overview 返回
 *    content-length:0，另一条域有完整 JSON。判据限「生产域 + GET 空 200」，
 *    POST/204/自建 base 都不换，避免把副作用动作重放两次或把凭证发到别处。
 */
function shouldFailover(res, method) {
  if (!res) return false;
  if (isBareForbidden(res)) return true;
  return method === 'GET' && res.status === 200 && res.empty === true;
}

function baseCandidates() {
  const base = String(BASE || '').replace(/\/+$/, '');
  const out = [base];
  try {
    const u = new URL(base);
    if (PROD_WEB_HOSTS.has(u.hostname) && base !== PROD_FALLBACK_BASE) {
      out.push(PROD_FALLBACK_BASE);
    }
  } catch (e) {
    // base 非法时保持单候选，requestOnce 里的 URL 构造会给出原有错误
  }
  return out.filter((v, i, a) => v && a.indexOf(v) === i);
}

/** 网关层裸 403：只有 {"error":"forbidden"}，没有业务 code/message */
function isBareForbidden(r) {
  if (!r || r.status !== 403) return false;
  const d = r.data;
  return !!d && typeof d === 'object' && d.error === 'forbidden' &&
    d.code === undefined && !d.message && !d.msg;
}

/**
 * 把一次 HTTP 响应归一化成调用方拿到的形状（纯函数，便于离线钉住判据）。
 *
 * 2026-12-11 起 `www.dumate.cn` 的 `quota_overview` 变成 HTTP 200 +
 * `content-length: 0`（同一 Cookie 换 `dumate.baidu.com` 拿到完整 JSON）。
 * GET 空 200 不能再判成功：那样下游会把「查不到」当成余额 0 显示——
 * 与「余额 null ≠ 0」是同一类静默故障。204 是合法的无内容，不按异常处理。
 * POST 有副作用（签到/抽奖/任务），空 body 保持原判据，避免误改动作语义。
 */
function normalizeResult(statusCode, data, method) {
  const text = typeof data === 'string' ? data : String(data == null ? '' : data);
  const empty = text.trim() === '';
  let parsed = null;
  if (!empty) {
    try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
  }
  // 3xx（重定向到登录页）= 会话失效（社区 2026-12 真机：失效会话 302）
  const redirect = statusCode >= 300 && statusCode < 400;
  const expired = statusCode === 401 || redirect ||
    (parsed && (parsed.code === 10001 || parsed.code === 10006));
  const emptyGet = method === 'GET' && statusCode === 200 && empty;
  const ok = statusCode >= 200 && statusCode < 300 &&
    (!parsed || parsed.code === 0 || parsed.success !== false) && !emptyGet;
  return {
    ok,
    status: statusCode,
    expired: !!expired,
    redirect,
    data: parsed,
    raw: parsed ? null : text.slice(0, 300),
    empty,
    error: emptyGet ? `上游返回空响应（HTTP ${statusCode}）` : undefined,
  };
}

/**
 * 严格数字解析（P1-6，与社区 `strictCount` 同口径）：null/undefined/布尔/对象/
 * 空白串一律返回 null——`Number(null)===0` 会把「上游没报剩余次数」读成
 * 「抽完了」，当天还有免费次数却提前停抽。
 */
function strictCount(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'object') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 业务信封判定（P1-6）：`{code, success, message, result}` 形状。
 * 社区实测陷阱：`code:null + message:"系统繁忙"` 不能因 Number(null)===0 当成功；
 * `code:"0"` / `200` 是合法成功码；`410121` / `1000` 等数字码要原样带出给调用方
 * 按幂等/跳过语义处理（不能折叠成通用失败）。
 */
function bizOutcome(res) {
  const env = res && res.data && typeof res.data === 'object' && !Array.isArray(res.data)
    ? res.data : {};
  const message = String(env.message || env.msg || env.error_message || '').trim();
  const raw = env.code;
  const codeAbsent = raw === undefined;
  const codeEmpty = raw === null || raw === '';
  let code = null;
  if (!codeAbsent && !codeEmpty) {
    if (typeof raw === 'number' && Number.isFinite(raw)) code = raw;
    else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) code = Number(raw.trim());
  }
  const result = ('result' in env) ? env.result : (('data' in env) ? env.data : undefined);
  if (env.success === false) {
    return { ok: false, code, message: message || (code != null ? `业务错误 ${code}` : '业务失败'), result };
  }
  if (codeEmpty && message) return { ok: false, code: null, message, result };
  if (!codeAbsent && !codeEmpty && code === null) {
    return { ok: false, code: null, message: message || '业务码格式异常', result };
  }
  if (code != null && code !== 0 && code !== 200) {
    return { ok: false, code, message: message || `业务错误 ${code}`, result };
  }
  if (codeAbsent && env.success !== true && result === undefined && message) {
    return { ok: false, code: null, message, result };
  }
  return { ok: true, code: code === null ? 0 : code, message, result };
}

/**
 * 活动页状态是否开放（pageStatus 的 data）：显式 `enabled===false` 或
 * `growth_plan_enable/growthPlanEnable===false` 才判否；缺字段按开放（不猜）。
 */
function pageOpen(pageRes) {
  if (!pageRes || !pageRes.ok) return null;
  const d = pageRes.data && typeof pageRes.data === 'object' && !Array.isArray(pageRes.data)
    ? pageRes.data : {};
  const gp = d.growth_plan_enable !== undefined ? d.growth_plan_enable : d.growthPlanEnable;
  if (d.enabled === false || gp === false) return false;
  return true;
}

/**
 * 活动/签到写端点的桌面形状头（issue #30，2026-12-22 真机 A/B 定案）。
 *
 * 真机实测（两个账号、dumate.baidu.com）：
 *   · web 头 POST /api/dumate/points/loginBonus → HTTP 200 + code 410105
 *     「您当前版本无法参加此活动，请更新成最新版本」；
 *   · 同一请求换整套 desktop 头（本函数返回的 6 个）→ 签到成功（+500 分）；
 *   · **单变量隔离**逐个只加 version / UA / type / X-Requested-With /
 *     device / csrftoken 任一 → 全部仍 410105，必须成套。
 * 只加在**签到**上（真机实证的就这一个端点）；其他活动写动作（draw /
 * claimPrize / completeTask）未做对照、保持 web 头不动，别顺手扩过去——
 * 只读端点在 web 头下实测 200，同样不改。完整探针见
 * test/probe-dumate-checkin-30.js。
 * 值与 dumate-audio.js 的桌面 console 头同一份来源，不另抄常量。
 * 调用方经 eopts.account 传原始账号记录以便带上持久化的 X-Dumate-Device-Id
 * （缺账号时省略该头，其余照发——离线测试走这条）。
 */
function desktopActivityHeaders(cookie, opts = {}) {
  const h = {
    'X-Dumate-Client-Type': 'desktop',
    'dumate-version': audio.DUMATE_VERSION,
    'User-Agent': audio.DESKTOP_UA,
    'X-Requested-With': 'XMLHttpRequest',
  };
  const csrf = cookieUtil.extractCsrfToken(cookie);
  if (csrf) h.csrftoken = csrf;
  const account = opts && opts.account;
  if (account) {
    const deviceId = clientShape.ensureDeviceId(account);
    if (deviceId) h['X-Dumate-Device-Id'] = deviceId;
  }
  return h;
}

/**
 * 签到失败时的**已知业务码 → 可操作提示**（issue #34，2026-12-27）。
 *
 * 410105 是实测的「客户端版本闸门」：web 形状头 POST loginBonus → HTTP 200 +
 * 410105「您当前版本无法参加此活动，请更新成最新版本」；换成整套桌面头 → 成功。
 * 依据见 `test/probe-dumate-checkin-30.js` 与本地实测快照
 * `data/probe-dumate-checkin-30.json`（2026-12-21，web/单变量/desktop 三组对照）。
 *
 * 上游那句话是对**客户端**说的，而报障用户跑的是本网关；不把「要升级的是网关」
 * 说清楚，用户会去更新搭子客户端，问题不会消失。只登记实测确认过的码——没测到的
 * 码原样透出上游 message，不替它编解释。
 */
const CHECKIN_ERROR_HINTS = {
  410105: '上游按客户端版本拒绝了该请求（v2.4.0 起已改为桌面形状头）：请把本网关升级到 v2.4.0+，或把 DUMATE_DESKTOP_VERSION 调到上游要求的新版本',
};

/**
 * 从上游响应里取业务码，仅当**上游真给了 JSON 信封**时返回数字。
 *
 * `bizOutcome({})` 对空信封会判 `ok:true / code:0`（它只看业务层）；transport
 * 错误（超时/断连/非 JSON）没有信封，必须返回 null——否则「没响应」会被记录成
 * 「业务码 0」。
 */
function bizCodeOf(res) {
  if (!res || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) return null;
  const b = bizOutcome(res);
  return b && b.code != null ? b.code : null;
}

function requestOnce(cookie, method, urlPath, body, opts, base) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(urlPath.startsWith('http') ? urlPath : base + urlPath);
    } catch (e) {
      return resolve({ ok: false, error: `URL 非法: ${urlPath}` });
    }

    const payload = body === undefined || body === null ? null : JSON.stringify(body);
    const headers = {
      Cookie: cookie,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      // 网页端请求带这个头，缺了会被当成非浏览器来源
      'X-Dumate-Client-Type': 'web',
      // PC 端（绝对 URL 调用）用 opts.origin 覆盖 Origin/Referer——默认值
      // 取的是 base 候选（网页域），绝对 URL 的 base 仍是 BASE，不覆盖会把
      // console 域的请求标成网页域来源
      Referer: (opts && opts.referer) || base + '/app',
      Origin: (opts && opts.origin) || base,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      // 调用方可带自定义头（目前用于 draw 的 X-Bce-Request-Id）
      ...((opts && opts.headers) || {}),
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method,
        timeout: TIMEOUT,
        headers,
        // 出站代理（E 包收口补点）：网页端动作（签到/抽奖/任务/积分）与网关
        // 对话同出口——per-account proxy 字段就配在这类账号上，绕过等于白配
        ...(opts.agent ? { agent: opts.agent } : {}),
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          const out = normalizeResult(res.statusCode, data, method);
          const sc = res.headers && res.headers['set-cookie'];
          if (sc) out.set_cookies = Array.isArray(sc) ? sc : [sc];
          resolve(out);
        });
      }
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    if (payload) req.write(payload);
    req.end();
  });
}

async function request(cookie, method, urlPath, body, opts = {}) {
  // 绝对 URL 自带目标，不走 base 候选
  const candidates = urlPath.startsWith('http') ? [BASE] : baseCandidates();
  let res;
  let curCookie = cookie;
  let rotated = '';
  for (let i = 0; i < candidates.length; i += 1) {
    res = await requestOnce(curCookie, method, urlPath, body, opts, candidates[i]);
    // 302 + Set-Cookie 轮换（2026-12-17 P1-2）：只对只读 GET（或显式放行）
    // 合并新 cookie 后**同域**重试一次；POST 有副作用不重放。302 仍不算
    // 换域信号（shouldFailover 只认裸 403 / GET 空 200）。
    if (res && res.status >= 300 && res.status < 400 && Array.isArray(res.set_cookies)
      && res.set_cookies.length && (method === 'GET' || opts.allowCookieRotation)) {
      const merged = cookieUtil.mergeSetCookies(curCookie, res.set_cookies);
      if (merged && merged !== curCookie) {
        curCookie = merged;
        rotated = merged;
        res = await requestOnce(curCookie, method, urlPath, body, opts, candidates[i]);
      }
    }
    // 裸 403 与 GET 空 200 才换域；两域候选只在生产 base 下存在，
    // 自建 base 只有一个候选，不会把凭证发到未配置的域（见 baseCandidates）。
    if (!shouldFailover(res, method) || i === candidates.length - 1) break;
  }
  if (res && rotated) res.rotated_cookie = rotated;
  return res;
}

// 统一取结果体：云端有的包在 result，有的包在 data，有的直接顶层
function pick(res) {
  if (!res.ok) return null;
  const d = res.data;
  if (!d || typeof d !== 'object') return d;
  if ('result' in d) return d.result;
  if ('data' in d) return d.data;
  return d;
}

function errOf(res) {
  if (res.error) return res.error;
  if (res.expired) return '登录态已失效，请重新登录';
  const d = res.data || {};
  return d.message || d.msg || d.error_message || `HTTP ${res.status}`;
}

/**
 * 积分钱包分池（2026-11-15 融合 P0-3，数据面）。
 *
 * 分成三桶，**互不合并**：
 *   dumate        上游明确标了 product:"dumate" 的包
 *   unspecified   上游没给 product 字段的包（多数账号只有这一桶）
 *   others        明确标了其他产品的包（实例：product:"comate"，另一个百度产品
 *                 共用同一钱包——社区实测 5,000 分，被算进搭子余额就是虚报）
 *
 * 另按 `status` 标出可花费的部分：`active`（或上游没给 status）才算；
 * `inactive` 是排队的未来期，计入会成倍虚报。
 *
 * 只做汇总，不改变调用方对 total/used/left 的使用——口径切换要等真机字段核对。
 */
function splitPools(packages) {
  /** 空桶 / 分组累加器。unknown 计数让「不知道」不被写成 0（review #10） */
  const bucket = () => ({ total: 0, used: 0, packs: 0, packsUnknown: 0, partial: false });
  const acc = { dumate: bucket(), unspecified: bucket(), others: [] };
  const otherByIdx = new Map();
  const active = bucket();
  // 缺失 / 空串 / 非数值 → null（**不是 0**）。0 会被下游读成「余额用完」，
  // 与「上游没给这个字段」是两件事（CLAUDE.md：余额 null ≠ 0）。
  const num = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const add = (b, t, u) => {
    b.packs += 1;
    if (t == null || u == null) { b.packsUnknown += 1; b.partial = true; return; }
    b.total += t;
    b.used += u;
  };
  for (const p of Array.isArray(packages) ? packages : []) {
    if (!p || typeof p !== 'object') continue;
    const t = num(p.total);
    const u = num(p.used);
    const spendable = !p.status || p.status === 'active';
    if (spendable) add(active, t, u);
    if (!p.product) {
      add(acc.unspecified, t, u);
    } else if (p.product === 'dumate') {
      add(acc.dumate, t, u);
    } else {
      let row = otherByIdx.get(p.product);
      if (!row) { row = { product: p.product, ...bucket() }; otherByIdx.set(p.product, row); acc.others.push(row); }
      add(row, t, u);
    }
  }
  // left：只有该桶的每个包都读到了数字才给精确值；有一个未知就如实 null
  // （部分和不是余额——把它当余额会在界面上少报，且无法解释差额）。
  const finish = (b) => {
    b.left = b.partial ? null : Math.max(0, b.total - b.used);
    if (b.partial && b.packs === b.packsUnknown) {
      // 整桶都读不到数字：0 是编的，null 才如实
      b.total = null;
      b.used = null;
    }
    return b;
  };
  for (const row of acc.others) finish(row);
  finish(acc.dumate);
  finish(acc.unspecified);
  finish(active);
  acc.active = active;
  acc.note = acc.others.length
    ? 'others 是共用同一钱包的其他产品积分，不可用于搭子模型'
    : (acc.dumate.total ? '' : '上游没有 product 字段，全部落在 unspecified——不要当成搭子专属额度');
  return acc;
}

// 出站 agent 解析（E 包收口补点）：调用方持有**原始账号记录**（load()/getRaw()
// 的元素，proxy 字段全量可用）时用它把本次动作挂到账号自己的代理上。
// 无代理返回 null（直连）；配置非法**抛错**——调用方让本次操作以失败收场，
// 绝不静默回退直连（与 proxy-agent.getAgentFor 同一契约）。
function agentFor(account) {
  return require('./proxy-agent').getAgentFor(account);
}

const api = {
  // ---- 账号信息 ----
  async userInfo(cookie, eopts = {}) {
    const res = await request(cookie, 'GET', '/api/dumate/user/info', undefined, eopts);
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    // 身份 uid 优先 bceAccountId（社区真机实测 user/info 返回它，桌面 auth.json
    // 与网页 cookie 的 bce-login-accountid 是同一个值）——旧写法只有 r.uid/r.userId。
    const uid = String(r.bceAccountId || r.bceAccountID || r.uid || r.userId || '').trim();
    const out = { ok: true, uid, nickname: r.nickname || r.displayName || r.name || '', raw: r };
    if (res.rotated_cookie) out.cookie = res.rotated_cookie;
    return out;
  },

  // ---- 签到 ----
  async loginBonusInfo(cookie, eopts = {}) {
    const res = await request(cookie, 'GET', '/api/dumate/points/loginBonusInfo', undefined, eopts);
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    return {
      ok: true,
      // 上游字段名以实测为准，这里做兼容取值
      has_issued: !!(r.hasIssued ?? r.has_issued),
      total_points: r.totalPoints ?? r.total_points ?? null,
      total_times: r.totalTimes ?? r.total_times ?? null,
      sign_in_days: r.signInDays ?? r.sign_in_days ?? [],
      month_points: r.monthPoints ?? r.month_points ?? null,
      raw: r,
    };
  },

  async claimLoginBonus(cookie, eopts = {}) {
    // 签到是活动写动作，必须带桌面形状头（issue #30，见 desktopActivityHeaders）
    const headers = { ...desktopActivityHeaders(cookie, eopts), ...((eopts && eopts.headers) || {}) };
    const res = await request(cookie, 'POST', '/api/dumate/points/loginBonus', undefined, { ...eopts, headers });
    if (!res.ok) {
      // 失败不只留一句上游 message：业务码原样带出（区分版本闸门/额度/其它），
      // 已知码再给一条可操作提示（issue #34；见 CHECKIN_ERROR_HINTS）。
      const code = bizCodeOf(res);
      return {
        ok: false, error: errOf(res), code, expired: res.expired,
        hint: (code != null && CHECKIN_ERROR_HINTS[code]) || '',
      };
    }
    return { ok: true, result: pick(res) };
  },

  // ---- PC 端签到（2026-12-29 P45 双端签到）----
  //
  // 与网页端同一套 loginBonusInfo / loginBonus 端点，但 origin 是
  // console.bce.baidu.com（PC/客户端端）。社区口径（dsh-checkin-all /
  // magpie-comate）是两端各自独立、每天各领一次、has_issued 只代表当前这一端；
  // **本仓真机观察（2026-12-29，见 docs/LANDING-2026-12-29-P45.md）**：服务端
  // 在 00:00 北京时间自动发一笔 500 的 login_bonus，两端 has_issued 同时为 true，
  // 已领端补发 POST 余额差额为 0——「两端各加 200/300」在本仓账号上暂无可测证据，
  // 待某端未领的日子复测。签名与出站形状照社区口径实现（分段尝试、幂等无害）。
  //
  // 出站形状：客户端形状头（desktopActivityHeaders——client-type=desktop +
  // dumate-version + 桌面 UA + X-Requested-With + csrftoken + device id），
  // 与网页端 claimLoginBonus 同一套（issue #30 的 410105 版本闸门同样适用，
  // 失败面同口径：业务码原样带出 + CHECKIN_ERROR_HINTS 提示）。
  // 失败与网页端互不连累：调用方（doCheckin）两端各出结果、各记各的账。
  //
  // **不换域重试**：PC 端请求走绝对 URL，request() 的候选只有 BASE 一条，
  // shouldFailover 不会把凭证发到别的域（自建/测试 base 同理）。
  async pcLoginBonusInfo(cookie, eopts = {}) {
    const headers = { ...desktopActivityHeaders(cookie, eopts), ...((eopts && eopts.headers) || {}) };
    const res = await request(cookie, 'GET', `${PC_BASE}/api/dumate/points/loginBonusInfo`, undefined, { ...eopts, headers, origin: PC_BASE, referer: `${PC_BASE}/app` });
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    return {
      ok: true,
      // 上游字段名以实测为准，这里做兼容取值（与网页端同口径）
      has_issued: !!(r.hasIssued ?? r.has_issued),
      total_points: r.totalPoints ?? r.total_points ?? null,
      total_times: r.totalTimes ?? r.total_times ?? null,
      sign_in_days: r.signInDays ?? r.sign_in_days ?? [],
      month_points: r.monthPoints ?? r.month_points ?? null,
      raw: r,
    };
  },

  async pcClaimLoginBonus(cookie, eopts = {}) {
    // PC 端签到同样是活动写动作，必须带客户端形状头（同 issue #30 判据）
    const headers = { ...desktopActivityHeaders(cookie, eopts), ...((eopts && eopts.headers) || {}) };
    const res = await request(cookie, 'POST', `${PC_BASE}/api/dumate/points/loginBonus`, undefined, { ...eopts, headers, origin: PC_BASE, referer: `${PC_BASE}/app` });
    if (!res.ok) {
      // 失败面与网页端同口径：业务码原样带出，已知码给可操作提示
      const code = bizCodeOf(res);
      return {
        ok: false, error: errOf(res), code, expired: res.expired,
        hint: (code != null && CHECKIN_ERROR_HINTS[code]) || '',
      };
    }
    return { ok: true, result: pick(res) };
  },

  // ---- 新手引导任务（2026-12-29 P47）----
  //
  // 端点按开源实现 L0NE-6/DuMate-Daily（dumate_daily.py）确证，走 **console
  // 域**（与 P45 PC 端签到同一个 base）：
  //   GET  /api/ai_apaas/console/dumate/user_tasks/status?task_type=newbie_task
  //   GET  /api/ai_apaas/console/dumate/user_tasks/options?task_type=newbie_task
  //   POST /api/ai_apaas/console/dumate/user_tasks/progress
  //   POST /api/ai_apaas/console/dumate/user_tasks/action
  //
  // **它不是「任务列表」**：status 只回一个 stage（not_started → get_to_know →
  // install_skill → start_task → completed），options 回的是**用户偏好选项**
  // （人设 / 风格 / 称呼 / 技能包），progress 是把选中的偏好推进到某个 stage，
  // action 的 `task_complete` 是完成引导并领取奖励。真机 2026-12-29 只读实测：
  // status 200 + stage=not_started，options 200 且五类选项各有 5~6 个
  // `option_key`；progress/action 未在真机执行（偏好选择属于用户决定，见
  // src/dumate-rewards.js 的分类）。
  //
  // 出站形状：与 PC 端签到同一套桌面头（含 csrftoken）；写动作的失败面同口径
  // （业务码原样带出 + 已知码给 CHECKIN_ERROR_HINTS 提示）。
  async newbieTaskStatus(cookie, eopts = {}) {
    const headers = { ...desktopActivityHeaders(cookie, eopts), ...((eopts && eopts.headers) || {}) };
    const res = await request(cookie, 'GET', `${PC_BASE}/api/ai_apaas/console/dumate/user_tasks/status?task_type=newbie_task`, undefined, { ...eopts, headers, origin: PC_BASE, referer: `${PC_BASE}/` });
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    return {
      ok: true,
      // 上游字段名以真机为准，这里做兼容取值
      stage: String(r.stage || '').trim().toLowerCase(),
      popup_closed: !!(r.popup_closed ?? r.popupClosed),
      personas: r.personas ?? [],
      styles: r.styles ?? [],
      titles: r.titles ?? [],
      skill_packs: r.skill_packs ?? r.skillPacks ?? [],
      // 有的账号 status 里会带 totalPoints（当前实现没观测到，缺失即 null，不回填 0）
      total_points: strictCount(r.totalPoints ?? r.total_points),
      raw: r,
    };
  },

  async newbieTaskOptions(cookie, eopts = {}) {
    const headers = { ...desktopActivityHeaders(cookie, eopts), ...((eopts && eopts.headers) || {}) };
    const res = await request(cookie, 'GET', `${PC_BASE}/api/ai_apaas/console/dumate/user_tasks/options?task_type=newbie_task`, undefined, { ...eopts, headers, origin: PC_BASE, referer: `${PC_BASE}/` });
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    return {
      ok: true,
      personas: r.personas ?? [],
      styles: r.styles ?? [],
      titles: r.titles ?? [],
      skill_packs: r.skill_packs ?? r.skillPacks ?? [],
      raw: r,
    };
  },

  async newbieTaskProgress(cookie, body, eopts = {}) {
    const headers = { ...desktopActivityHeaders(cookie, eopts), ...((eopts && eopts.headers) || {}) };
    const res = await request(cookie, 'POST', `${PC_BASE}/api/ai_apaas/console/dumate/user_tasks/progress`, body || {}, { ...eopts, headers, origin: PC_BASE, referer: `${PC_BASE}/` });
    if (!res.ok) {
      const code = bizCodeOf(res);
      return {
        ok: false, error: errOf(res), code, expired: res.expired,
        hint: (code != null && CHECKIN_ERROR_HINTS[code]) || '',
      };
    }
    return { ok: true, result: pick(res) };
  },

  async newbieTaskAction(cookie, body, eopts = {}) {
    const headers = { ...desktopActivityHeaders(cookie, eopts), ...((eopts && eopts.headers) || {}) };
    const res = await request(cookie, 'POST', `${PC_BASE}/api/ai_apaas/console/dumate/user_tasks/action`, body || {}, { ...eopts, headers, origin: PC_BASE, referer: `${PC_BASE}/` });
    if (!res.ok) {
      const code = bizCodeOf(res);
      return {
        ok: false, error: errOf(res), code, expired: res.expired,
        hint: (code != null && CHECKIN_ERROR_HINTS[code]) || '',
      };
    }
    return { ok: true, result: pick(res) };
  },

  // ---- 分享广场每日奖励（2026-12-29 P47）----
  //
  // 开源依据同上：GET /api/dumate/share/square/user/profile（role /
  // firstReward / dailyReward）、POST /api/dumate/share/square/reward/claim
  // （body {}）→ `{rewardCount, totalPoints}`。真机 2026-12-29：profile 200
  // （role=creator, firstReward=100, dailyReward=10）；claim 200 但
  // `rewardCount=0 / totalPoints=0`（当天无可领奖励，未产生积分变化）。
  // **totalPoints 是本次响应里的值、不能当账户总额**：积分变化一律用
  // loginBonusInfo 前后差测量（见 src/dumate-rewards.js）。
  async shareProfile(cookie, eopts = {}) {
    const headers = { ...desktopActivityHeaders(cookie, eopts), ...((eopts && eopts.headers) || {}) };
    const res = await request(cookie, 'GET', `${PC_BASE}/api/dumate/share/square/user/profile`, undefined, { ...eopts, headers, origin: PC_BASE, referer: `${PC_BASE}/` });
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    return {
      ok: true,
      role: String(r.role || ''),
      daily_reward: strictCount(r.dailyReward ?? r.daily_reward),
      first_reward: strictCount(r.firstReward ?? r.first_reward),
      raw: r,
    };
  },

  async shareRewardClaim(cookie, eopts = {}) {
    const headers = { ...desktopActivityHeaders(cookie, eopts), ...((eopts && eopts.headers) || {}) };
    const res = await request(cookie, 'POST', `${PC_BASE}/api/dumate/share/square/reward/claim`, {}, { ...eopts, headers, origin: PC_BASE, referer: `${PC_BASE}/` });
    if (!res.ok) {
      const code = bizCodeOf(res);
      return {
        ok: false, error: errOf(res), code, expired: res.expired,
        hint: (code != null && CHECKIN_ERROR_HINTS[code]) || '',
      };
    }
    const r = pick(res) || {};
    return {
      ok: true,
      // 严格解析：缺失即 null（不是 0）——0 是「本次没有奖励」的真实读数
      reward_count: strictCount(r.rewardCount ?? r.reward_count),
      total_points: strictCount(r.totalPoints ?? r.total_points),
      raw: r,
    };
  },

  // ---- 积分 ----
  //
  // 2026-11-15 融合 P0-3（数据面）：社区 2026-11-13 实测发现 quota_overview 的
  // `totalPoints` 把**别的百度产品**的包也算进来了（他们的账号里有一个 5,000 分
  // 的 `product:"comate"` 包），另外排队的月度授予是 `status:"inactive"`（未来期，
  // 计入会虚报数倍余额）。
  //
  // 本轮**只加字段、不改口径**：顶层 total/used/left 一字不动（既有消费方
  // ——dumate-points 伪模型、额度总览、FEFO 快照——行为零变化），另给
  // `packages[].product/status/points_expire_at` 与 `pools` 分组。
  //
  // 为什么先不改口径：那三个字段名是**别人账号**上的实测，本仓从未在自己账号上
  // 见过（`product` 可能根本不存在）。按「没测到不许写成通过」，先用
  // `node test/probe-dumate-points.js` 落 raw 核对字段名，再动展示——
  // 否则会把「字段不存在」误判成「余额为 0」（CLAUDE.md：余额 null ≠ 0）。
  async quotaOverview(cookie, eopts = {}) {
    const res = await request(cookie, 'GET', '/api/dumate/points/quota_overview?clientType=desktop&timezone=Asia%2FShanghai', undefined, eopts);
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    // 缺失 / 非数值 → null，**不回填 0**（review #10）。0 会被下游读成
    // 「额度用完了」：dumate-points 会报 0 余额、FEFO 会把账号当耗尽、
    // 余额曲线会记一笔假跌破。上游偶发少字段时这是真实会发生的事。
    const num = (v) => {
      if (v === undefined || v === null || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const total = num(r.totalPoints);
    const used = num(r.usedPoints);
    const left = total != null && used != null ? Math.max(0, total - used) : null;
    const subs = Array.isArray(r.subscription) ? r.subscription : [];
    const incs = Array.isArray(r.incremental) ? r.incremental : [];
    const packages = [].concat(subs, incs).map((p) => {
      const t = num(p.totalPoints);
      const u = num(p.usedPoints);
      return {
        kind: subs.includes(p) ? 'subscription' : 'incremental',
        package_type: p.packageType || '',
        source: p.source || '',
        total: t,
        used: u,
        left: t != null && u != null ? Math.max(0, t - u) : null,
        granted_at: p.startDate ? p.startDate * 1000 : null,
        expire_at: p.expireDate ? p.expireDate * 1000 : null,
        // —— P0-3 新增（上游没给就是空，**不猜成 'dumate'**）——
        product: p.product !== undefined && p.product !== null ? String(p.product) : '',
        status: p.status !== undefined && p.status !== null ? String(p.status) : '',
        // 积分什么时候死（与 expireDate「订阅什么时候到期」是两个口径）
        points_expire_at: p.pointsExpireDate ? Number(p.pointsExpireDate) * 1000 : null,
      };
    });
    return {
      ok: true,
      total,
      used,
      left,
      // 顶层余额是否可信（三个字段要么全有值，要么 left 为 null）。调用方
      // 聚合时据此区分「0」与「不知道」，不必自己判 `left === null`。
      balanceKnown: left != null,
      subscribed: !!r.isSubscribed,
      throttled: !!(r.modelThrottleInfo && r.modelThrottleInfo.throttled),
      packages,
      // 分池汇总。`unspecified` 是「上游没给 product 字段」的那一桶——
      // 与 `dumate` 分开，因为把 unspecified 当 dumate 正是社区那次虚报的成因。
      pools: splitPools(packages),
      raw: r,
    };
  },

  /**
   * 只读限流诊断（2026-12-17 P2-4）：GET /api/dumate/user/rate_limit/check
   * （带 clientType=desktop&enableTimer=true，社区 2026-12 真机实测的端点）。
   * **注意语义**：它回答的是模型降级（modelThrottleInfo.throttled），不是
   * 用户级交互窗口（user_rate_limit_exceeded）——界面必须如实区分，别把它
   * 读成「没被限流」。失败不喂池、不消耗积分、不改账号状态。
   */
  async rateLimitCheck(cookie, eopts = {}) {
    const res = await request(cookie, 'GET',
      '/api/dumate/user/rate_limit/check?clientType=desktop&enableTimer=true',
      undefined, eopts);
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    const mti = (r.modelThrottleInfo && typeof r.modelThrottleInfo === 'object') ? r.modelThrottleInfo : null;
    return {
      ok: true,
      throttled: !!(mti && mti.throttled),
      model_throttle_info: mti,
      raw: r,
    };
  },

  // 积分消耗记录。实测必须带 startAt/endAt，否则报「参数错误:StartAt」。
  // 返回里最有价值的是 consumedPoints（窗口内总扣费）与 totalCount，
  // 计费规则在上游，本地无法从 token 数推算。
  async usageRecords(cookie, opts = {}) {
    const q = new URLSearchParams();
    if (opts.startAt) q.set('startAt', String(opts.startAt));
    if (opts.endAt) q.set('endAt', String(opts.endAt));
    if (opts.page) q.set('page', String(opts.page));
    if (opts.limit) q.set('limit', String(opts.limit));
    const res = await request(cookie, 'GET', '/api/dumate/points/records/usage?' + q.toString(), undefined, { agent: opts.agent });
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    return {
      ok: true,
      consumed_points: r.consumedPoints !== undefined ? Number(r.consumedPoints) : 0,
      total_count: r.totalCount !== undefined ? Number(r.totalCount) : 0,
      list: r.list || [],
    };
  },

  // 积分充值/发放记录。参数同上。
  async chargeRecords(cookie, opts = {}) {
    const q = new URLSearchParams();
    if (opts.startAt) q.set('startAt', String(opts.startAt));
    if (opts.endAt) q.set('endAt', String(opts.endAt));
    if (opts.page) q.set('page', String(opts.page));
    if (opts.limit) q.set('limit', String(opts.limit));
    const res = await request(cookie, 'GET', '/api/dumate/points/records/charge?' + q.toString(), undefined, { agent: opts.agent });
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    return {
      ok: true,
      total_count: r.totalCount !== undefined ? Number(r.totalCount) : 0,
      list: r.list || [],
    };
  },

  // ---- 抽奖 ----
  async drawStatus(cookie, eopts = {}) {
    const res = await request(cookie, 'GET', '/api/dumate/activity/growth-plan/draw/status', undefined, eopts);
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    return {
      ok: true,
      // 严格解析：上游没报剩余次数 → null（不是 0）。原来 ?? 0 会让 draw-all
      // 在 remaining_draws:null 时直接停抽（社区 R9-15 同款误判）。
      remaining_draws: strictCount(r.remaining_draws ?? r.remainingDraws),
      prizes: r.prizes ?? [],
      my_prizes: r.my_prizes ?? [],
      winning_records: r.winning_records ?? [],
      raw: r,
    };
  },

  // 抽奖需要幂等键：客户端用 randomUUID 生成，服务端据此防重复扣次数。
  // 必须每次生成新的，复用同一个值会让第二次抽奖被当成重复请求。
  // 2026-12-17 P1-6：对齐社区实锤的请求形状——body 带 `x-bce-request-id`
  // 与 `source:"pc"`、头带 `X-Bce-Request-Id`；旧的 `request_id` 保留同值
  // （两者都带不产生额外副作用，且兼容本仓此前一直工作的形状）。
  async draw(cookie, requestId, eopts = {}) {
    const headers = { ...((eopts && eopts.headers) || {}), 'X-Bce-Request-Id': requestId };
    const res = await request(cookie, 'POST', '/api/dumate/activity/growth-plan/draw', {
      'x-bce-request-id': requestId,
      request_id: requestId,
      source: 'pc',
    }, { ...eopts, headers });
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    return {
      ok: true,
      remaining_draws: strictCount(r.remaining_draws ?? r.remainingDraws),
      result: r,
    };
  },

  // 领奖。注意：实测积分与会员类奖品抽到即 status=SUCCESS，自动到账，
  // 不需要调这个接口；只有需要填联系方式的实物奖品才用得上。
  // 对已 SUCCESS 的记录调用会报「参数错误:DrawRecordID」。
  async claimPrize(cookie, drawRecordId, contact, eopts = {}) {
    const res = await request(cookie, 'POST', '/api/dumate/activity/growth-plan/prize/claim', {
      draw_record_id: drawRecordId,
      ...(contact ? { contact } : {}),
    }, eopts);
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    return { ok: true, result: pick(res) };
  },

  // ---- 任务 ----
  // 实测返回结构是 { groups: [{ group_code, group_name, tasks: [...] }] }，
  // 不是平铺数组。任务是否完成看 completed_count >= repeat_count——
  // 这是客户端 completedIds 的判定口径（bundle 里就是这么算的）。
  async tasks(cookie, eopts = {}) {
    const res = await request(cookie, 'GET', '/api/dumate/activity/growth-plan/tasks', undefined, eopts);
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    const r = pick(res) || {};
    const groups = Array.isArray(r.groups) ? r.groups : [];
    const flat = [];
    for (const g of groups) {
      for (const t of (g.tasks || [])) {
        flat.push({
          task_id: t.task_id,
          task_type: t.task_type,
          title: t.title,
          sub_title: t.sub_title || '',
          // query 是 QUERY_INPUT 类任务要发的内容；服务端据此校验
          query: t.query || '',
          reward_count: t.reward_count || 0,
          reward_points: t.reward_points || 0,
          repeat_count: t.repeat_count || 1,
          completed_count: t.completed_count || 0,
          done: (t.completed_count || 0) >= (t.repeat_count || 1),
          group_code: g.group_code,
          group_name: g.group_name,
          display_terminal: t.display_terminal || [],
        });
      }
    }
    return { ok: true, groups, tasks: flat };
  },

  async completeTask(cookie, taskId, eopts = {}) {
    const res = await request(cookie, 'POST', '/api/dumate/activity/growth-plan/task/complete', {
      task_id: taskId,
      source: 'pc',
    }, eopts);
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    // 业务信封严格判定（P1-6）：字符串码 / code:null / 布尔码都按同一口径；
    // 410121 该任务次数已发放仍作为 code 带出（调用方按幂等「已完成」处理）。
    const biz = bizOutcome(res);
    if (!biz.ok) {
      // 1000 + GrowthPlanTask/NotInCurrentWindow = 任务不在时间窗：跳过、不重试、
      // 不计失败（社区 2026-12-01 实测）。
      const notInWindow = /NotInCurrentWindow/i.test(biz.message || '');
      return {
        ok: false, code: biz.code, error: biz.message || `业务错误 ${biz.code}`,
        notInWindow, result: biz.result,
      };
    }
    return { ok: true, code: biz.code, result: biz.result };
  },

  async pageStatus(cookie, eopts = {}) {
    const res = await request(cookie, 'GET', '/api/dumate/activity/growth-plan/page/status', undefined, eopts);
    if (!res.ok) return { ok: false, error: errOf(res), expired: res.expired };
    return { ok: true, data: pick(res) };
  },
};

module.exports = {
  BASE, PC_BASE, request, pick, errOf, agentFor, splitPools, api, normalizeResult, shouldFailover,
  strictCount, bizOutcome, pageOpen,
};
