// tools/xingtan.js - 百度搭子「星探计划」（自媒体创作大赛）每日上传领积分
//
// 活动本体不在 growth-plan 任务列表里，接口是从 dumate 前端 bundle 挖出来的
// （app.c4e5114b.js 里 class tX / let tW="self_media_competition_2026"）：
//
//   GET  /api/dumate/activity/status?activity_id=...              活动起止 + 主题
//   GET  /api/dumate/activity/self-media-contest/submissions?...   今日状态 + 投稿列表
//   POST /api/dumate/activity/self-media-contest/submissions      {activity_id, content}
//   GET  /api/dumate/activity/self-media-contest/likes?...         获赞档位（每 400 赞 +4000）
//   GET  /api/dumate/activity/self-media-contest/rewards/summary   已领/待领积分
//   POST /api/dumate/activity/self-media-contest/rewards/claim     {activity_id, reward_type}
//   GET  /api/dumate/activity/self-media-contest/leaderboard?...    榜单
//   GET  /api/dumate/invitation_code/get                           专属邀请码（文案带上加分）
//
// 实测确认的边界（不是推测）：
//   1. content 必须是**小红书或抖音的分享链接 + #百度搭子 话题**，服务端校验：
//        https://www.xiaohongshu.com/explore/<id>  ✅ platform=xiaohongshu
//        https://v.douyin.com/<id>/                ✅ platform=douyin
//        http://xhslink.com/...                    ❌ 410200 分享链接不符合活动要求
//        https://www.iesdouyin.com/share/video/... ❌ 410200
//      短链要先展开成 explore 长链再提交。
//   2. 提交后 machineStatus/operationStatus = pending，**次日 18:00 前人工审核**；
//      审核通过才有 1000 分可领（rewards/summary 的 pendingPoints）。
//      审核没过就 claim，服务端回 rewardPoints:0 —— 白点一次，不扣分。
//   3. 每日一次：todayStatus not_uploaded → pending → approved/rejected。
//      同一天重复提交会被拒（今日已上传）。
//   4. claim 的 reward_type 只有 post / like_tier 两个有效值，
//      student_auth / invite_friend 回 410202 积分奖励类型无效（那两项自动到账）。
//
// 用法：
//   node tools/xingtan.js status                 # 今日状态 + 待领积分 + 获赞档位
//   node tools/xingtan.js submit <分享链接>       # 提交推文（自动补 #百度搭子 话题）
//   node tools/xingtan.js claim [post|like_tier|all]   # 领积分
//   node tools/xingtan.js copy --file <正文文件>  # 生成带话题+邀请码的发布文案
//   node tools/xingtan.js list [--account 1]      # 历史投稿
//   node tools/xingtan.js rank                    # 榜单与我的名次
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const web = require(path.join(ROOT, 'src/dumate-web.js'));
const accounts = require(path.join(ROOT, 'src/accounts.js'));

const ACTIVITY_ID = 'self_media_competition_2026';
const THEME = '搭子创作PPT';
const TOPIC = '#百度搭子';
const DAILY_POINTS = 1000;

// ---- 链接校验（与服务端同口径，本地先拦，省一次无效提交） ----
const LINK_PATTERNS = [
  { name: 'xiaohongshu', re: /https?:\/\/(?:www\.)?xiaohongshu\.com\/explore\/[0-9a-zA-Z]+/i },
  { name: 'xiaohongshu', re: /https?:\/\/(?:www\.)?xiaohongshu\.com\/discovery\/item\/[0-9a-zA-Z]+/i },
  { name: 'xiaohongshu', re: /https?:\/\/(?:www\.)?xiaohongshu\.com\/user\/(?:profile|me)\/[0-9a-zA-Z]+/i },
  { name: 'douyin', re: /https?:\/\/v\.douyin\.com\/[0-9a-zA-Z_\-]+\/?/i },
  { name: 'douyin', re: /https?:\/\/www\.douyin\.com\/(?:video|note)\/\d+/i },
  { name: 'douyin', re: /https?:\/\/www\.douyin\.com\/user\/[0-9a-zA-Z_\-]+/i },
];

function extractLink(text) {
  for (const p of LINK_PATTERNS) {
    const m = String(text || '').match(p.re);
    if (m) return { platform: p.name, url: m[0] };
  }
  return null;
}

// 短链不是服务端认可的格式，提示先展开
const SHORT_LINK_RE = /https?:\/\/xhslink\.com\/\S+|https?:\/\/www\.iesdouyin\.com\/\S+/i;

function buildContent(rawLink, opts = {}) {
  const link = String(rawLink || '').trim();
  if (SHORT_LINK_RE.test(link)) {
    throw new Error(
      '看起来是短链/内页链（xhslink、iesdouyin），服务端不认。' +
      '请在浏览器打开后复制地址栏的长链（xiaohongshu.com/explore/... 或 v.douyin.com/xxx/）再提交。'
    );
  }
  const found = extractLink(link);
  if (!found) throw new Error(`链接格式不符合活动要求（只认小红书 explore 长链 / 抖音 v.douyin.com 短链）：${link}`);
  let content = found.url;
  if (!content.includes(TOPIC)) content = `${content} ${TOPIC}`;
  if (opts.theme && !content.includes(`#${opts.theme}`)) content = `${content} #${opts.theme}`;
  if (opts.invite) content = `${content} 邀请码 ${opts.invite}`;
  return { content, platform: found.platform };
}

// ---- 账号 ----
// 必须走 load() 拿**原始记录**：list()/get() 出的是 toPublic 形状，cookie 已抹掉、
// proxy 已脱敏，拿去请求与挂代理都不对（与 proxy-agent.js 同一纪律）。
//
// 默认参与账号：2026-12-07 起是 id=2（usecanwe777，小红书号「进击的程序员」发的推文
// 挂在这个号上）。旧 id=1「我谁敌」的 12-06 抖音投稿仍在它自己名下。
// 换号用 `--account <id>`，或改这里。
const DEFAULT_ACCOUNT_ID = 2;

function pickAccount(id) {
  const all = accounts.load().accounts.filter((a) => a.cookie);
  if (!all.length) throw new Error('没有带 cookie 的搭子账号，先在管理端导入');
  const want = id || DEFAULT_ACCOUNT_ID;
  const hit = all.find((a) => String(a.id) === String(want));
  if (!hit) throw new Error(`账号 ${want} 不存在或没有 cookie（现有：${all.map((a) => `${a.id}:${a.name}`).join('、')}）`);
  return hit;
}

function api(account) {
  const agent = web.agentFor(account);
  const call = (method, p, body) => web.request(account.cookie, method, p, body, { agent });
  return {
    status: () => call('GET', `/api/dumate/activity/status?activity_id=${ACTIVITY_ID}`),
    submissions: () => call('GET', `/api/dumate/activity/self-media-contest/submissions?activity_id=${ACTIVITY_ID}&page_num=1&page_size=100`),
    submit: (content) => call('POST', '/api/dumate/activity/self-media-contest/submissions', { activity_id: ACTIVITY_ID, content }),
    likes: () => call('GET', `/api/dumate/activity/self-media-contest/likes?activity_id=${ACTIVITY_ID}`),
    rewards: () => call('GET', `/api/dumate/activity/self-media-contest/rewards/summary?activity_id=${ACTIVITY_ID}`),
    claim: (rewardType) => call('POST', '/api/dumate/activity/self-media-contest/rewards/claim', { activity_id: ACTIVITY_ID, reward_type: rewardType }),
    leaderboard: () => call('GET', `/api/dumate/activity/self-media-contest/leaderboard?activity_id=${ACTIVITY_ID}`),
    inviteCode: () => call('GET', '/api/dumate/invitation_code/get'),
  };
}

function unwrap(r) {
  // request() 把「HTTP 2xx 但业务 code≠0」也标成 ok=false，此时 r.error 是空的、
  // r.status 还是 200——照原样抛会只剩「HTTP 200」，把真正的拒绝原因（如 410201
  // 该作品已经投稿过）抹掉。所以先取业务 message，再退回网络 error，最后才是状态码。
  const d = r.data || {};
  const bizMsg = d.message || d.msg || d.error_message;
  if (!r.ok) {
    if (bizMsg) throw new Error(`${bizMsg} (code ${d.code ?? r.status})`);
    throw new Error(r.error || `HTTP ${r.status}`);
  }
  if (d.success === false || (typeof d.code === 'number' && d.code !== 0)) {
    throw new Error(`${bizMsg || '业务错误'} (code ${d.code})`);
  }
  return d.result ?? d;
}

const TODAY_STATUS = {
  not_uploaded: '今日待上传',
  pending: '审核中',
  approved: '已通过',
  rejected: '未通过',
};

// ---- 命令 ----
async function cmdStatus(account) {
  const a = api(account);
  const [st, sub, like, rew] = await Promise.all([
    a.status().then(unwrap), a.submissions().then(unwrap), a.likes().then(unwrap), a.rewards().then(unwrap),
  ]);
  const fmt = (s) => new Date(s).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  console.log(`账号：${account.name || account.id}   活动：${st.config?.theme || THEME}`);
  console.log(`投稿期：${fmt(st.start_time)} ~ ${fmt(st.end_time)}   领取截止：${fmt(st.config?.award_deadline)}`);
  console.log(`今日状态：${TODAY_STATUS[sub.todayStatus] || sub.todayStatus}` +
    `   累计审核通过 ${sub.approvedCount} 篇   每日上传奖励 ${sub.dailyUploadRewardPoints ?? DAILY_POINTS} 分/篇`);
  console.log(`待领积分：${rew.pendingPoints ?? 0}   已领：${rew.claimedPoints ?? 0}`);
  if (Array.isArray(rew.details) && rew.details.length) {
    for (const d of rew.details) console.log(`  - ${d.rewardType || d.type} ${d.rewardPoints ?? d.points ?? 0} 分 ${d.status || ''}`);
  }
  console.log(`累计获赞：${like.totalLikeCount ?? 0}   下一档 ${like.nextLikeThreshold} 赞 → +${like.nextRewardPoints} 分（还差 ${like.nextNeedLikeCount}）`);
  const claimable = (like.tiers || []).filter((t) => !t.claimed && (like.totalLikeCount ?? 0) >= t.likeThreshold);
  if (claimable.length) console.log(`可领获赞档位：${claimable.map((t) => `${t.likeThreshold}赞/+${t.rewardPoints}`).join('、')}`);
  if (sub.pendingRewardPoints) console.log(`投稿待发放：${sub.pendingRewardPoints} 分`);
  return { st, sub, like, rew };
}

async function cmdSubmit(account, link, opts) {
  const a = api(account);
  let invite = '';
  if (opts.invite) {
    try { invite = (await a.inviteCode().then(unwrap)).invitationCode || ''; } catch (e) { console.log(`（邀请码取不到：${e.message}）`); }
  }
  const { content, platform } = buildContent(link, { theme: opts.theme, invite });
  console.log(`识别平台：${platform}`);
  console.log(`提交内容：${content}`);
  const r = unwrap(await a.submit(content));
  console.log(`✅ 已提交，submissionId=${r.submissionId}，machineStatus=${r.machineStatus}，operationStatus=${r.operationStatus}`);
  console.log(`次日 18:00 前审核；通过后运行 \`node tools/xingtan.js claim post\` 领 ${DAILY_POINTS} 分。`);
  return r;
}

async function cmdClaim(account, which) {
  const a = api(account);
  const types = which === 'all' ? ['post', 'like_tier'] : [which];
  for (const t of types) {
    try {
      const r = unwrap(await a.claim(t));
      const pts = r.rewardPoints ?? 0;
      console.log(`${pts > 0 ? '✅' : '⚪'} ${t}：到账 ${pts} 分（status=${r.status}${r.claimedCount ? `, 共 ${r.claimedCount} 次` : ''}）`);
      if (pts === 0) console.log(`   ↳ 没有可领的 ${t} 奖励：投稿可能还在审核中，先跑 status 看 todayStatus。`);
    } catch (e) {
      console.log(`❌ ${t}：${e.message}`);
    }
  }
}

async function cmdList(account) {
  const a = api(account);
  const r = unwrap(await a.submissions());
  console.log(`共 ${r.total} 条投稿   今日：${TODAY_STATUS[r.todayStatus] || r.todayStatus}`);
  for (const it of r.items) {
    console.log(`  #${it.submissionId} ${it.submitTime?.slice(0, 16)} [${it.platform}] ${it.machineStatus}/${it.operationStatus}` +
      ` 赞${it.currentLikeCount ?? 0} ${it.normalizedUrl || ''}${it.operationReason ? ` 原因:${it.operationReason}` : ''}`);
  }
}

async function cmdRank(account) {
  const a = api(account);
  const r = unwrap(await a.leaderboard());
  console.log(`榜单更新：${r.updatedAt}`);
  for (const it of r.items) console.log(`  ${String(it.rank).padStart(2)} ${it.userName} ${it.likeCount} 赞`);
  console.log(`我：${r.myUserName}  第 ${r.myRank} 名  ${r.myLikeCount} 赞   前十现金 ${r.top10CashReward}`);
}

// 发布文案：正文 + 话题 + 邀请码，直接粘到小红书/抖音
async function cmdCopy(account, opts) {
  let body = '';
  if (opts.file) body = fs.readFileSync(opts.file, 'utf8').trim();
  else if (opts.text) body = opts.text;
  else { console.log('用法：node tools/xingtan.js copy --file 正文.txt   （或 --text "..."）'); return; }
  const a = api(account);
  let invite = '';
  try { invite = (await a.inviteCode().then(unwrap)).invitationCode || ''; } catch (e) { /* 文案没邀请码也能发 */ }
  const out = [
    body,
    '',
    `${TOPIC} #${THEME}`,
    invite ? `搭子专属邀请码 ${invite}，新用户注册你我各领 2000 积分` : '',
  ].filter(Boolean).join('\n');
  console.log(out);
  if (opts.out) { fs.writeFileSync(opts.out, out); console.log(`\n（已写入 ${opts.out}）`); }
}

function argFlag(name) { return process.argv.includes(`--${name}`); }
function argVal(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? def : process.argv[i + 1];
}

(async () => {
  const cmd = process.argv[2] || 'status';
  const account = pickAccount(argVal('account'));
  const opts = {
    theme: argFlag('theme') ? argVal('theme', THEME) : THEME,
    invite: argFlag('no-invite') ? false : true,
    file: argVal('file'),
    text: argVal('text'),
    out: argVal('out'),
  };
  try {
    if (cmd === 'status') await cmdStatus(account);
    else if (cmd === 'submit') await cmdSubmit(account, process.argv[3], opts);
    else if (cmd === 'claim') await cmdClaim(account, process.argv[3] || 'all');
    else if (cmd === 'list') await cmdList(account);
    else if (cmd === 'rank') await cmdRank(account);
    else if (cmd === 'copy') await cmdCopy(account, opts);
    else { console.log(`未知命令 ${cmd}\n可用：status | submit <链接> | claim [post|like_tier|all] | list | rank | copy --file <正文>`); process.exitCode = 2; }
  } catch (e) {
    console.error(`❌ ${e.message}`);
    process.exitCode = 1;
  }
})();

module.exports = { ACTIVITY_ID, TOPIC, THEME, extractLink, buildContent, api, unwrap, LINK_PATTERNS };
