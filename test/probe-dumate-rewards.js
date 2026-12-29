// test/probe-dumate-rewards.js - 每日奖励真机探针（2026-12-29 P47）
//
// 验证开源实现（L0NE-6/DuMate-Daily）确证的两条上游链路在真实账号上的形状：
//   - 新手引导任务：GET user_tasks/status + options（只读；**不发 progress/action**，
//     偏好选择属于用户决定，探针不代做）
//   - 分享广场每日奖励：GET share/square/user/profile（只读）→ 可选 POST claim
//     → loginBonusInfo 前后差（严格回读）
//
// 硬纪律：
//   - 真实请求预算 ≤ 6 次：status + options + profile + claim + 前后两次
//     loginBonusInfo = 6；已读到的状态会跳过重复请求。
//   - 写动作（share claim）必须显式 `--yes`；默认只读。
//   - **真实 data/ 零写入**：凭证直接从 web-accounts.json 读，只调
//     src/dumate-web.js 的 api（纯出站）。
//   - 输出里无 Cookie / token / uid / deviceId 明文（一律掩码）。
//
// 用法：
//   node test/probe-dumate-rewards.js --account 2          # 只读
//   node test/probe-dumate-rewards.js --account 2 --yes    # 授权领取分享奖励
'use strict';

const fs = require('fs');
const path = require('path');

const web = require('../src/dumate-web');

const REAL_REQUEST_BUDGET = 6;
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

(async () => {
  const account = readAccount(ACCOUNT_ID);
  const opts = { agent: web.agentFor(account), account };
  console.log(`== 每日奖励探针 == 账号 id=${account.id}（${mask(account.name)}）`);
  console.log(`数据目录（只读）：${DATA_DIR}`);
  console.log(`授权写动作：${YES ? '是（--yes）' : '否（只读）'}　真实请求预算：${REAL_REQUEST_BUDGET}`);
  console.log(`console base：${web.PC_BASE}`);
  console.log('');

  // 1) 新手引导状态（只读）
  count('newbie status');
  const st = await web.api.newbieTaskStatus(account.cookie, opts);
  console.log(`[newbie] GET status ok=${st.ok}${st.ok ? ` stage=${st.stage} popup_closed=${st.popup_closed}` : ` error=${st.error}`}`);

  // 2) 偏好选项（只读；只在未完成时看，已完成的账号没有意义）
  let opt = null;
  if (st.ok && st.stage !== 'completed') {
    count('newbie options');
    opt = await web.api.newbieTaskOptions(account.cookie, opts);
    console.log(`[newbie] GET options ok=${opt.ok}`
      + (opt.ok ? ` personas=${opt.personas.length} styles=${opt.styles.length} titles=${opt.titles.length} skill_packs=${opt.skill_packs.length}` : ` error=${opt.error}`));
  } else if (st.ok) {
    console.log('[newbie] stage=completed，跳过 options');
  }

  // 3) 分享广场资料（只读）
  count('share profile');
  const profile = await web.api.shareProfile(account.cookie, opts);
  console.log(`[share] GET profile ok=${profile.ok}`
    + (profile.ok ? ` role=${profile.role} dailyReward=${profile.daily_reward} firstReward=${profile.first_reward}` : ` error=${profile.error}`));

  if (!YES) {
    console.log('');
    console.log('[share] 未授权 --yes，跳过领取与回读');
    console.log(`[OK] 真实请求 ${requests}/${REAL_REQUEST_BUDGET}（只读）`);
    return;
  }

  // 4) 领取前总额
  count('loginBonusInfo before');
  const before = await web.api.loginBonusInfo(account.cookie, { agent: opts.agent });
  console.log(`[share] GET loginBonusInfo(before) ok=${before.ok} totalPoints=${before.total_points}`);
  if (!before.ok) {
    console.log('[FAIL] 领取前总额读取失败，停止（不在测不到差额时领）');
    process.exit(1);
  }

  // 5) 领取
  count('share claim');
  const claim = await web.api.shareRewardClaim(account.cookie, opts);
  console.log(`[share] POST claim ok=${claim.ok}`
    + (claim.ok ? ` rewardCount=${claim.reward_count} totalPoints=${claim.total_points}` : ` error=${claim.error} code=${claim.code}`));

  // 6) 领取后总额
  count('loginBonusInfo after');
  const after = await web.api.loginBonusInfo(account.cookie, { agent: opts.agent });
  const delta = (before.total_points != null && after.ok && after.total_points != null)
    ? Number(after.total_points) - Number(before.total_points) : null;
  console.log(`[share] GET loginBonusInfo(after) ok=${after.ok} totalPoints=${after.total_points} 差额=${delta == null ? '（不可测）' : delta}`);
  console.log('');
  console.log(`== 汇总（真实请求 ${requests}/${REAL_REQUEST_BUDGET}）==`);
  console.log(`新手引导：stage=${st.ok ? st.stage : '读取失败'}`
    + (opt && opt.ok ? `；选项 persona[0]=${(opt.personas[0] || {}).option_key || ''}` : ''));
  console.log(`分享广场：profile ${profile.ok ? 'ok' : '失败'}；claim ${claim.ok ? `rewardCount=${claim.reward_count}` : `失败 code=${claim.code}`}；积分差额 ${delta == null ? '不可测' : delta}`);
  if (claim.ok && claim.reward_count > 0 && !(delta > 0)) {
    console.log('[WARN] 上游说发了奖励但 totalPoints 未增加——按本仓口径不记账，需人工核对');
  }
  console.log(`[OK] 真实请求 ${requests}/${REAL_REQUEST_BUDGET}`);
})().catch((e) => {
  console.error(`[ERROR] ${e.message}`);
  process.exit(1);
});
