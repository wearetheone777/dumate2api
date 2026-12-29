// test/probe-dumate-dual-checkin.js —— 双端签到（2026-12-29 P45）真机探针
//
// 验证搭子双端签到（网页端 dumate.baidu.com + PC 端 console.bce.baidu.com）
// 在真实上游上是否成立、两端各领到多少积分。**只读优先**：默认只打两个
// loginBonusInfo GET；写动作（两端的 POST claim）需要显式授权 `--yes`。
//
// 硬纪律：
//   - 真实请求预算 ≤ 8 次（拿凭证 0 次——凭证直接读 web-accounts.json，
//     不另发请求；两端 GET ×2 + 两端 POST ×≤2 + 两端回读 GET ×≤2 = ≤6）。
//   - **真实 data/ 零写入**：只调 src/dumate-web.js 的 api 函数（纯出站，
//     不碰 accounts 存储/账本/活动记录），账号对象直接从 web-accounts.json
//     读出来用（deviceId 已存在，ensureDeviceId 不会落盘）。
//   - 输出里无 Cookie / token / uid / deviceId 明文（一律掩码）。
//   - 某端已领（has_issued=true）就跳过该端的 POST——不重复领取。
//
// 用法：
//   node test/probe-dumate-dual-checkin.js --account 2            # 只读：两端状态
//   node test/probe-dumate-dual-checkin.js --account 2 --yes      # 授权写：两端各签一次
//   node test/probe-dumate-dual-checkin.js --data <数据目录> --yes
'use strict';

const fs = require('fs');
const path = require('path');

const web = require('../src/dumate-web');

const REAL_REQUEST_BUDGET = 8;
const DEFAULT_DATA = '/home/zhou/code/claude/demo/dumate2api/data';

function arg(name, dflt) {
  const m = process.argv.slice(2).join(' ').match(new RegExp(`--${name}(?:=| )(\\S+)`));
  return m ? m[1] : dflt;
}
const DATA_DIR = arg('data', DEFAULT_DATA);
const ACCOUNT_ID = Number(arg('account', '2'));
const YES = process.argv.includes('--yes');

let requests = 0;
function count(label) {
  requests += 1;
  if (requests > REAL_REQUEST_BUDGET) {
    console.error(`[STOP] 真实请求超过预算 ${REAL_REQUEST_BUDGET}：${label}`);
    process.exit(2);
  }
}

const mask = (s) => {
  const v = String(s == null ? '' : s);
  if (v.length <= 6) return v ? '***' : '';
  return `${v.slice(0, 3)}…${v.slice(-3)}`;
};

function readAccount(id) {
  const file = path.join(DATA_DIR, 'web-accounts.json');
  const raw = require('../src/creds-crypto').readJSON(file).data;
  const a = raw.accounts.find((x) => Number(x.id) === id);
  if (!a) throw new Error(`账号 ${id} 不在 ${file}`);
  if (!a.enabled) throw new Error(`账号 ${id} 已停用`);
  return a;
}

/** 单端一次「查状态 → （未领则）领取 → 回读」的流程，返回可打印的行 */
async function probeEnd(account, end) {
  const isWeb = end === 'web';
  const fnInfo = isWeb ? web.api.loginBonusInfo : web.api.pcLoginBonusInfo;
  const fnClaim = isWeb ? web.api.claimLoginBonus : web.api.pcClaimLoginBonus;
  const base = isWeb ? web.BASE : web.PC_BASE;
  const rows = [];
  const before = { total_points: null };

  count(`${end} GET loginBonusInfo`);
  const info = await fnInfo(account.cookie, { agent: web.agentFor(account), account });
  rows.push({
    end, method: 'GET', url: `${base}/api/dumate/points/loginBonusInfo`,
    ok: info.ok, status: info.status || '-', error: info.error || '',
    has_issued: info.ok ? info.has_issued : null,
    total_points: info.ok ? info.total_points : null,
  });
  if (!info.ok) {
    rows.push({ end, method: '—', note: `状态查询失败：${info.error}` });
    return rows;
  }
  before.total_points = info.total_points;

  if (info.has_issued) {
    rows.push({ end, method: '—', note: '已领（has_issued=true），跳过 POST' });
    return rows;
  }

  if (!YES) {
    rows.push({ end, method: '—', note: '未领，但未授权 --yes，跳过 POST' });
    return rows;
  }

  count(`${end} POST loginBonus`);
  const claim = await fnClaim(account.cookie, { agent: web.agentFor(account), account });
  rows.push({
    end, method: 'POST', url: `${base}/api/dumate/points/loginBonus`,
    ok: claim.ok, status: claim.status || '-', error: claim.error || '',
    code: claim.code == null ? null : claim.code,
  });
  if (!claim.ok) {
    rows.push({ end, method: '—', note: `领取失败，跳过回读：${claim.error}（code ${claim.code}）` });
    return rows;
  }

  count(`${end} GET loginBonusInfo（回读）`);
  const verify = await fnInfo(account.cookie, { agent: web.agentFor(account), account });
  const delta = (verify.ok && verify.total_points != null && before.total_points != null)
    ? Number(verify.total_points) - Number(before.total_points) : null;
  rows.push({
    end, method: 'GET', url: `${base}/api/dumate/points/loginBonusInfo`,
    ok: verify.ok, status: verify.status || '-', error: verify.error || '',
    has_issued: verify.ok ? verify.has_issued : null,
    total_points: verify.ok ? verify.total_points : null,
    points_delta: delta,
  });
  return rows;
}

(async () => {
  const account = readAccount(ACCOUNT_ID);
  console.log(`== 双端签到探针 == 账号 id=${account.id}（${mask(account.name)}）`);
  console.log(`数据目录（只读）：${DATA_DIR}`);
  console.log(`授权写动作：${YES ? '是（--yes）' : '否（只读）'}　真实请求预算：${REAL_REQUEST_BUDGET}`);
  console.log(`网页端 base：${web.BASE}　PC 端 base：${web.PC_BASE}`);
  console.log('');

  const [webRows, pcRows] = await Promise.all([
    probeEnd(account, 'web'),
    probeEnd(account, 'pc'),
  ]);

  const all = [...webRows, ...pcRows];
  console.log('逐请求：');
  for (const r of all) {
    const parts = [`[${r.end}]`, r.method, r.url || r.note || ''];
    if (r.ok != null) parts.push(`ok=${r.ok}`, `http=${r.status}`);
    if (r.has_issued != null) parts.push(`has_issued=${r.has_issued}`);
    if (r.total_points != null) parts.push(`totalPoints=${r.total_points}`);
    if (r.points_delta != null) parts.push(`差额=${r.points_delta}`);
    if (r.code != null) parts.push(`code=${r.code}`);
    if (r.error) parts.push(`error=${r.error}`);
    console.log('  ' + parts.filter(Boolean).join(' '));
  }

  const webInfo = webRows.find((r) => r.method === 'GET' && r.ok) || {};
  const pcInfo = pcRows.find((r) => r.method === 'GET' && r.ok) || {};
  const webClaim = webRows.find((r) => r.method === 'POST');
  const pcClaim = pcRows.find((r) => r.method === 'POST');
  const webDelta = webRows.find((r) => r.points_delta != null);
  const pcDelta = pcRows.find((r) => r.points_delta != null);

  console.log('');
  console.log(`== 汇总（真实请求 ${requests}/${REAL_REQUEST_BUDGET}）==`);
  console.log(`网页端：查询 ok=${webInfo.ok === true}，已领=${webInfo.has_issued}，`
    + `${webClaim ? (webClaim.ok ? '领取请求成功' : `领取失败 code=${webClaim.code}`) : '未发领取请求'}，`
    + `积分差额=${webDelta ? webDelta.points_delta : '（未测）'}`);
  console.log(`PC 端：查询 ok=${pcInfo.ok === true}，已领=${pcInfo.has_issued}，`
    + `${pcClaim ? (pcClaim.ok ? '领取请求成功' : `领取失败 code=${pcClaim.code}`) : '未发领取请求'}，`
    + `积分差额=${pcDelta ? pcDelta.points_delta : '（未测）'}`);
  if (webClaim && !webClaim.ok) console.log(`  网页端失败原因：${webClaim.error}`);
  if (pcClaim && !pcClaim.ok) console.log(`  PC 端失败原因：${pcClaim.error}`);

  if (requests > REAL_REQUEST_BUDGET) {
    console.error(`[FAIL] 超出真实请求预算（${requests} > ${REAL_REQUEST_BUDGET}）`);
    process.exit(2);
  }
  console.log(`[OK] 真实请求 ${requests} 次，未超预算`);
  process.exit(0);
})().catch((e) => {
  console.error(`[ERROR] ${e.message}`);
  process.exit(1);
});
