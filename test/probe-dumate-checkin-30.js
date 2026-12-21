// test/probe-dumate-checkin-30.js —— issue #30 取证探针（2026-12-21）
//
// 报障原文：签到失败「您当前版本无法参加此活动，请更新成最新版本」
// 评论推测：bd 增加了 riskContext 风控令牌 [存疑——措辞说的是「版本」，不是风控]
//
// 本探针回答三件事，**默认只跑只读**（GET，不签到、不抽奖、不花积分）：
//   A. 闸门范围：只有 points/loginBonus 被挡，还是整个 activity 域都不放行？
//   B. 域差异：www.dumate.cn vs dumate.baidu.com（issue #19/#26 都是换域就好）。
//      本仓 shouldFailover 只认「裸 403」和「GET 空 200」——「403/200 + 业务
//      message」这种形态**不会换域重试**，所以必须逐域手工打才看得见。
//   C. 头形状：web（现状，无版本号 + Chrome/120 UA）vs desktop（dumate-version）
//      vs official（client-shape）。上游说「版本」，我们**根本没发任何版本头**，
//      所以版本门槛是比 riskContext 更靠前的假设。
//
// 写操作（POST loginBonus / draw / task/complete / tasks 查询型 POST）
// 需要显式授权：node test/probe-dumate-checkin-30.js --post --yes
// 且**一旦某个变体签到成功就立刻停后续 POST**——当天只能签一次，
// 让第二个变体去打只会拿到「已签到」，把取证结果自污染成无法归因。
//
// 运行：
//   node test/probe-dumate-checkin-30.js                 # 只读矩阵（2 域 × 3 形状 × 4 GET）
//   node test/probe-dumate-checkin-30.js --shapes web,desktop
//   node test/probe-dumate-checkin-30.js --account 2
//   node test/probe-dumate-checkin-30.js --post --yes    # 加写操作（授权后）
//
// 落盘：data/probe-dumate-checkin-30.json（含 raw body，**不含 Cookie**）
'use strict';

const https = require('https');
const path = require('path');
const fs = require('fs');

const web = require('../src/dumate-web');
const accounts = require('../src/accounts');
const cookieUtil = require('../src/cookie');
const clientShape = require('../src/client-shape');
const audio = require('../src/dumate-audio');

const HOSTS = [
  { name: 'www.dumate.cn', base: 'https://www.dumate.cn' },
  { name: 'dumate.baidu.com', base: 'https://dumate.baidu.com' },
];

// 只读端点：活动页/签到信息/任务列表/抽奖状态
const GETS = [
  { key: 'loginBonusInfo', method: 'GET', path: '/api/dumate/points/loginBonusInfo', why: '签到状态（报障的那条链路）' },
  { key: 'pageStatus', method: 'GET', path: '/api/dumate/activity/growth-plan/page/status', why: '活动域总开关：区分「只挡签到」与「整个活动不放行」' },
  { key: 'tasks', method: 'GET', path: '/api/dumate/activity/growth-plan/tasks', why: '任务列表（本仓用 GET）' },
  { key: 'drawStatus', method: 'GET', path: '/api/dumate/activity/growth-plan/draw/status', why: '抽奖状态（同活动域的另一入口）' },
];

// 写端点：只在 --post --yes 下打
const POSTS = [
  { key: 'loginBonus', method: 'POST', path: '/api/dumate/points/loginBonus', body: undefined, why: '真正的签到动作', stops: true },
  { key: 'tasks_post', method: 'POST', path: '/api/dumate/activity/growth-plan/tasks', body: { device: 'pc', version: audio.DUMATE_VERSION }, why: '社区用 POST 版任务列表（查询型，用来对照 GET/POST 冲突）', stops: false },
];

// 「版本闸门」文案判据：命中即支持 issue #30 的「版本」说法，不支持 riskContext 猜测
const VERSION_HINTS = ['版本', '无法参加', '更新', '最新', 'upgrade', 'version'];
const RISK_HINTS = ['risk', '风控', '验证', 'captcha', '滑块', 'banti'];

const mask = (s) => {
  const v = String(s == null ? '' : s);
  if (v.length <= 6) return v ? '***' : '';
  return `${v.slice(0, 3)}…${v.slice(-3)}`;
};
const hintsOf = (text, words) => words.filter((w) => text.includes(w));

/** 逐 (host, shape) 构造出站头——不复用 web.request()，因为它会自动换域、会把两次结果揉成一条 */
function headersFor(shape, host, account) {
  const base = {
    Cookie: account.cookie,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: `${host.base}/app`,
    Origin: host.base,
  };
  if (shape === 'web') {
    // 现状：src/dumate-web.js 的 requestOnce 硬编码这套
    return {
      ...base,
      'X-Dumate-Client-Type': 'web',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
    };
  }
  if (shape === 'desktop') {
    // 真机 P1-4 用过的桌面 console 头组合（含 dumate-version）
    const csrf = cookieUtil.extractCsrfToken(account.cookie);
    return {
      ...base,
      'X-Requested-With': 'XMLHttpRequest',
      'X-Dumate-Client-Type': 'desktop',
      'dumate-version': audio.DUMATE_VERSION,
      'User-Agent': audio.DESKTOP_UA,
      'X-Dumate-Device-Id': clientShape.ensureDeviceId(account),
      ...(csrf ? { csrftoken: csrf } : {}),
    };
  }
  if (shape === 'official') {
    // 聊天链路的官方形状（client-shape），看版本门槛是否也认这套
    return { ...base, ...clientShape.dumateChatHeaders(account) };
  }
  // 单变量隔离形状：--isolate 用，基础 = web，只加 opts 指定的那一项
  if (shape.startsWith('iso:')) {
    const webHd = headersFor('web', host, account);
    const csrf = cookieUtil.extractCsrfToken(account.cookie);
    const items = shape.slice(4).split('+').filter(Boolean);
    const out = { ...webHd };
    for (const it of items) {
      if (it === 'version') out['dumate-version'] = audio.DUMATE_VERSION;
      else if (it === 'ua') out['User-Agent'] = audio.DESKTOP_UA;
      else if (it === 'type') out['X-Dumate-Client-Type'] = 'desktop';
      else if (it === 'xrw') out['X-Requested-With'] = 'XMLHttpRequest';
      else if (it === 'device') out['X-Dumate-Device-Id'] = clientShape.ensureDeviceId(account);
      else if (it === 'csrf' && csrf) out.csrftoken = csrf;
      else throw new Error(`未知隔离项 ${it}`);
    }
    return out;
  }
  throw new Error(`未知形状 ${shape}`);
}

function rawRequest(account, method, urlStr, headers, body, timeout = 20000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return resolve({ error: `URL 非法: ${e.message}` }); }
    const payload = body === undefined || body === null ? null : JSON.stringify(body);
    const h = { ...headers };
    if (payload) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(payload);
    }
    const started = Date.now();
    const req = https.request(
      {
        hostname: u.hostname,
        port: 443,
        path: u.pathname + u.search,
        method,
        timeout,
        headers: h,
        ...(account.proxy ? { agent: web.agentFor(account) } : {}),
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({
          status: res.statusCode,
          body: data,
          headers: res.headers,
          ms: Date.now() - started,
        }));
      }
    );
    req.on('error', (e) => resolve({ error: e.message, ms: Date.now() - started }));
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout', ms: Date.now() - started }); });
    if (payload) req.write(payload);
    req.end();
  });
}

/** 一次调用的取证记录：状态、业务码、原文、文案命中判据、可关联的响应头 */
function recordOf(label, ep, host, shape, r) {
  const out = {
    label, endpoint: ep.key, method: ep.method, path: ep.path, host: host.name, shape,
    why: ep.why,
  };
  if (r.error) {
    out.transport_error = r.error;
    out.verdict = 'transport';
    return out;
  }
  const norm = web.normalizeResult(r.status, r.body, ep.method);
  const biz = web.bizOutcome(norm);
  const message = String((norm.data && (norm.data.message || norm.data.msg || norm.data.error_message)) || norm.error || '');
  out.status = r.status;
  out.ms = r.ms;
  out.empty = !!norm.empty;
  out.redirect = !!norm.redirect;
  out.biz_code = biz.code === null || biz.code === undefined ? null : biz.code;
  out.biz_ok = biz.ok;
  out.message = message.slice(0, 240);
  out.http_ok = !!norm.ok;
  // 结果摘要：成功时给关键字段，让「签到已开/活动关闭」看得见而不是只有 200
  if (norm.ok) {
    const p = web.pick(norm) || {};
    if (ep.key === 'loginBonusInfo') {
      out.summary = {
        hasIssued: p.hasIssued ?? p.has_issued ?? null,
        totalPoints: p.totalPoints ?? p.total_points ?? null,
        totalTimes: p.totalTimes ?? p.total_times ?? null,
        keys: Object.keys(p).slice(0, 20),
      };
    } else if (ep.key === 'pageStatus') out.summary = { data: p };
    else out.summary = { keys: Array.isArray(p) ? `array(${p.length})` : Object.keys(p).slice(0, 20) };
  }
  const low = message.toLowerCase();
  const blob = `${message} ${out.raw_head || ''}`.toLowerCase();
  out.version_hint = hintsOf(blob, VERSION_HINTS.map((w) => w.toLowerCase()));
  out.risk_hint = hintsOf(blob, RISK_HINTS.map((w) => w.toLowerCase()));
  const hid = r.headers['x-logs-trace-id'] || r.headers['x-request-id'] || r.headers['x-bce-request-id'] || r.headers['x-logid'] || '';
  if (hid) out.trace_id = String(hid);
  if (!norm.ok) out.raw_head = String(r.body || '').slice(0, 300);
  out.verdict = norm.ok ? 'open'
    : (norm.expired || norm.redirect) ? 'session_expired'
    : out.version_hint.length ? 'VERSION_GATE'
    : out.risk_hint.length ? 'RISK_GATE'
    : biz.ok ? 'envelope_ok_http_err' : 'rejected';
  return out;
}

(async () => {
  const argv = process.argv.slice(2);
  const wantPost = argv.includes('--post');
  const authorized = argv.includes('--yes');
  if (wantPost && !authorized) {
    console.error('拒绝执行：--post 会真打签到（当天只有一次机会，成功即消耗）。');
    console.error('确认已获用户授权后加 --yes。只读取证不需要这两个参数。');
    process.exit(2);
  }
  const argOf = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : '';
  };
  const isolate = argv.includes('--isolate');
  const shapes = (argOf('shapes') || (argv.includes('--isolate')
    ? 'iso:version,iso:ua,iso:type,iso:xrw,iso:device,iso:csrf,desktop,web'
    : 'web,desktop,official')).split(',').map((s) => s.trim()).filter(Boolean);
  const hostFilter = (argOf('hosts') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const wantAccount = argOf('account');

  const all = accounts.list().filter((a) => a.enabled !== false);
  if (!all.length) { console.error('data/ 里没有启用的网页账号，探针无法取证'); process.exit(1); }
  const meta = wantAccount ? all.find((a) => String(a.id) === String(wantAccount)) : all[0];
  if (!meta) { console.error(`找不到账号 id=${wantAccount}；现有：${all.map((a) => a.id).join(',')}`); process.exit(1); }
  const account = accounts.getRaw(meta.id);
  if (!account || !account.cookie) { console.error(`账号 #${meta.id} 没有 cookie（getRaw 失败）`); process.exit(1); }

  console.log(`账号 #${account.id} ${accounts.displayName(account)}  accountId=${mask(clientShape.accountIdOf(account))}`);
  console.log(`形状=${shapes.join(',')}  域=${(hostFilter.length ? HOSTS.filter((h) => hostFilter.includes(h.name)) : HOSTS).map((h) => h.name).join(',')}`);
  console.log(`矩阵形状: ${shapes.length} 个 × 域 ${(hostFilter.length ? HOSTS.filter((h) => hostFilter.includes(h.name)) : HOSTS).length} × GET ${GETS.length}`);

  const hosts = hostFilter.length ? HOSTS.filter((h) => hostFilter.includes(h.name)) : HOSTS;
  const rows = [];

  // 0) cookie 存活前置检查：失效时所有失败都是 expired，矩阵白跑
  const alive = await rawRequest(account, 'GET', hosts[0].base + '/api/dumate/user/info', headersFor('web', hosts[0], account));
  const aliveRec = recordOf('preflight', { key: 'userInfo', method: 'GET', path: '/api/dumate/user/info', why: 'cookie 是否还活着' }, hosts[0], 'web', alive);
  rows.push(aliveRec);
  console.log(`\n[前置] userInfo → HTTP ${aliveRec.status || '-'} verdict=${aliveRec.verdict} ${aliveRec.message || aliveRec.transport_error || ''}`);
  if (aliveRec.verdict === 'session_expired') {
    console.error('\n会话已失效（302/401/code 10001|10006）：先重新登录拿 cookie，否则本次取证无法区分「版本闸门」与「没登录」。');
    process.exit(3);
  }

  // 1) 只读矩阵
  for (const host of hosts) {
    for (const shape of shapes) {
      const hd = headersFor(shape, host, account);
      for (const ep of GETS) {
        const r = await rawRequest(account, ep.method, host.base + ep.path, hd);
        const rec = recordOf('read', ep, host, shape, r);
        rows.push(rec);
        const flag = rec.verdict === 'open' ? 'ok  ' : rec.verdict === 'VERSION_GATE' ? 'VER ' : rec.verdict === 'RISK_GATE' ? 'RISK' : 'ERR ';
        console.log(`[${flag}] ${host.name.padEnd(17)} ${shape.padEnd(9)} ${ep.key.padEnd(15)} HTTP ${String(rec.status).padEnd(3)} code=${String(rec.biz_code).padEnd(6)} ${rec.verdict.padEnd(15)} ${String(rec.message || rec.transport_error || JSON.stringify(rec.summary || '').slice(0, 60))}`);
      }
    }
  }

  // 2) 写操作（授权后）
  if (wantPost) {
    console.log('\n--- 写操作（消耗当天唯一一次签到机会；首个成功即停） ---');
    outer:
    for (const shape of shapes) {
      for (const host of hosts) {
        const hd = headersFor(shape, host, account);
        for (const ep of POSTS) {
          const r = await rawRequest(account, ep.method, host.base + ep.path, hd, ep.body);
          const rec = recordOf('write', ep, host, shape, r);
          rows.push(rec);
          console.log(`[${rec.verdict}] ${host.name.padEnd(17)} ${shape.padEnd(9)} ${ep.key.padEnd(12)} HTTP ${String(rec.status).padEnd(3)} ${rec.message || rec.transport_error || ''}`);
          if (ep.stops && rec.biz_ok && rec.status === 200) {
            console.log('  ↑ 该形状签到成功，停止后续写操作（当天只有一次）');
            break outer;
          }
        }
      }
    }
  } else {
    // 只读模式：若用户要的是隔离实验，在隔离形状上打一次 loginBonus POST 也不会
    // 消耗今天的机会（失败不消耗；成功即停）——但仍要显式 --post --yes。
  }

  // 3) 判据汇总
  const reads = rows.filter((x) => x.label === 'read');
  const byVerdict = {};
  reads.forEach((x) => { byVerdict[x.verdict] = (byVerdict[x.verdict] || 0) + 1; });
  const versionRows = reads.filter((x) => x.verdict === 'VERSION_GATE');
  const riskRows = reads.filter((x) => x.risk_hint && x.risk_hint.length);
  console.log('\n--- 判据 ---');
  console.log(`只读调用 ${reads.length} 个：${JSON.stringify(byVerdict)}`);
  if (versionRows.length) {
    const eps = [...new Set(versionRows.map((x) => x.endpoint))];
    const hs = [...new Set(versionRows.map((x) => x.host))];
    const ss = [...new Set(versionRows.map((x) => x.shape))];
    console.log(`「版本」文案命中：端点=${eps.join(',')} 域=${hs.join(',')} 形状=${ss.join(',')}`);
    if (eps.length > 1) console.log('  → 闸门覆盖多个活动端点（含非签到端点）：这是活动域按版本收口，不是单接口 bug');
    const shapesOpen = [...new Set(reads.filter((x) => x.verdict === 'open').map((x) => x.shape))];
    const shapesGated = [...new Set(versionRows.map((x) => x.shape))];
    const unlocked = shapesOpen.filter((s) => !shapesGated.includes(s));
    if (unlocked.length) console.log(`  → 换形状就放行：${unlocked.join(',')}（修法方向，需 --post 复核真到账）`);
    else console.log('  → 没有任何形状放行：与请求头无关，方向是账号资格/上游活动开关');
  } else {
    console.log('本次未复现「版本」文案（本机两个账号可能是会员号或不在活动窗口）——结论只能用于排除，不能替报障账号说话');
  }
  console.log(`风控/riskContext 文案命中：${riskRows.length ? riskRows.map((x) => `${x.shape}/${x.endpoint}`).join(',') : '无（评论的 riskContext 猜测在本机账号上没有证据）'}`);
  const hostDiff = {};
  reads.forEach((x) => { const k = x.endpoint; hostDiff[k] = hostDiff[k] || {}; (hostDiff[k][x.host] = hostDiff[k][x.host] || new Set()).add(x.verdict); });
  Object.entries(hostDiff).forEach(([ep, m]) => {
    const vs = Object.entries(m).map(([h, s]) => `${h}:${[...s].join('|')}`);
    if (new Set(Object.values(m).map((s) => [...s].sort().join(','))).size > 1) console.log(`域差异 ${ep} → ${vs.join('  ')}`);
  });

  const out = path.join(process.env.DUMATE_ADMIN_DATA || path.join(__dirname, '..', 'data'), 'probe-dumate-checkin-30.json');
  try {
    fs.writeFileSync(out, JSON.stringify({
      at: new Date().toISOString(),
      account: { id: account.id, name: accounts.displayName(account), accountId: mask(clientShape.accountIdOf(account)) },
      dumate_version_used: audio.DUMATE_VERSION,
      flags: { post: wantPost, shapes, hosts: hosts.map((h) => h.name) },
      rows,
    }, null, 2) + '\n', 'utf8');
    console.log(`\n落盘（不含 Cookie）：${out}`);
  } catch (e) { console.log(`落盘失败：${e.message}`); }
})().catch((e) => {
  console.error('probe error:', (e && e.stack) || e);
  process.exit(1);
});
