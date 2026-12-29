// src/dumate-rewards.js - 搭子每日奖励：分享广场 + 新手引导任务（2026-12-29 P47）
//
// 上游接口来自开源实现 L0NE-6/DuMate-Daily（dumate_daily.py），本仓只取
// **端点契约**，不照抄它的业务流程。真机只读取证见
// docs/LANDING-2026-12-29-P47.md。
//
// 两个奖励的性质完全不同，分类必须诚实：
//
//   分享广场每日奖励（POST /api/dumate/share/square/reward/claim）
//     纯领取动作，**可自动**。上游按天幂等：当天已领/无奖励时
//     `rewardCount=0`（真机实测），不会重复发。
//
//   新手引导任务（/api/ai_apaas/console/dumate/user_tasks/*）
//     **不是任务列表，而是一段引导流程**：stage 从 not_started →
//     get_to_know → install_skill → start_task → completed 推进；options 是
//     **用户偏好选项**（人设 / 风格 / 称呼 / 技能包），progress 把用户选中的
//     偏好写进账号，action 的 `task_complete` 才是「完成并领奖」。
//     分类：
//       start_task → **可自动**（偏好已选完，只剩领取）
//       not_started / get_to_know / install_skill → **需手动**：推进它们要先
//         替用户选定人设/风格/称呼/技能包，这是用户的配置决定，网关不代为
//         选择（不伪造行为）；用户在客户端完成引导后再来领取。
//       completed → 已完成，无事可做。
//
// 记账口径：
//   - 领取前后各读一次 loginBonusInfo，用 **totalPoints 差额**记实际所得
//     （与 P45 双端签到同一条口径；分享奖励响应里的 totalPoints 不是账户
//     总额——真机实测返回 0，不能当余额用）。
//   - 差额测不到记 null，不记 0；新手引导 stage 已 completed 但积分未变化
//     时，如实标 `points_confirmed:false`（引导奖励可能不是积分或延迟到账）。
//   - 账本按 `channel|account|day|kind` 幂等（reward-ledger），同一天重复领
//     不重复入账、也不吞掉第一次的记录。
const web = require('./dumate-web');
const records = require('./records');
const ledger = require('./reward-ledger');
const accounts = require('./accounts');

const NEWBIE_TASK_TYPE = 'newbie_task';

// stage 表（与开源实现一致），分类判据只认这几个键
const NEWBIE_STAGES = [
  { key: 'not_started', index: 0, label: '未开始' },
  { key: 'get_to_know', index: 1, label: '认识搭子' },
  { key: 'install_skill', index: 2, label: '安装技能包' },
  { key: 'start_task', index: 3, label: '已就绪待领取' },
  { key: 'completed', index: 4, label: '已完成' },
];
const STAGE_BY_KEY = new Map(NEWBIE_STAGES.map((s) => [s.key, s]));

// 推进引导前必须先做**用户偏好选择**（人设/风格/称呼/技能包）。
// 这些 stage 一律不自动推进——替用户挑偏好就是替他做配置决定。
const PREFERENCE_STAGES = new Set(['not_started', 'get_to_know', 'install_skill']);

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'boolean' || typeof v === 'object') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 上游可能把 body 包在 result / data 里（一层），与 open() 同口径 */
function unwrap(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  for (const key of ['result', 'data']) {
    const inner = payload[key];
    if (inner && typeof inner === 'object' && !Array.isArray(inner) && Object.keys(payload).length <= 3) {
      return inner;
    }
  }
  return payload;
}

/** 归一 stage：大小写/空白/`done` 别名；未知返回 ''（不猜） */
function normalizeStage(value) {
  const s = String(value == null ? '' : value).trim().toLowerCase();
  if (!s) return '';
  if (s === 'done' || s === 'finished') return 'completed';
  return STAGE_BY_KEY.has(s) ? s : '';
}

/**
 * 把上游 status 解析成奖励流程要的形状。**任何字段缺失都不猜**：
 * stage 缺失 → 'unknown'，由调用方按「需手动」处理。
 */
function parseNewbieStatus(payload) {
  const body = unwrap(payload);
  const rawStage = normalizeStage(body.stage || body.status);
  const stage = rawStage || 'unknown';
  return {
    stage,
    stage_label: (STAGE_BY_KEY.get(stage) || {}).label || '未知阶段',
    completed: stage === 'completed',
    claimable: stage === 'start_task',
    // 未知阶段也按「需手动」——不给自动路径，避免对没识别的状态空打写接口
    manual: PREFERENCE_STAGES.has(stage) || stage === 'unknown',
    manual_reason: PREFERENCE_STAGES.has(stage)
      ? '需要先选择助手偏好（人设 / 风格 / 称呼 / 技能包），这是用户决定，网关不代为选择'
      : (stage === 'unknown' ? '上游返回了未识别的阶段，不猜测也不代为推进' : ''),
    popup_closed: !!(body.popup_closed ?? body.popupClosed),
    total_points: numOrNull(body.totalPoints ?? body.total_points),
    raw: body,
  };
}

/** 选项列表里取第一个可用的 option_key（缺失/空列表返回 ''） */
function firstOptionKey(list) {
  if (!Array.isArray(list)) return '';
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const key = String(item.option_key || item.key || '').trim();
    if (key) return key;
  }
  return '';
}

/**
 * 解析 options 并给出「首个可用选项」的组合。
 *
 * 注意：这个 picks 只用于**用户明确要求**推进引导时构造 progress body，
 * `runNewbieReward` 在偏好阶段不会调用它（那是替用户选偏好）。
 */
function parseNewbieOptions(payload) {
  const body = unwrap(payload);
  const personas = Array.isArray(body.personas) ? body.personas : [];
  const styles = Array.isArray(body.styles) ? body.styles : [];
  const titles = Array.isArray(body.titles) ? body.titles : [];
  const skills = Array.isArray(body.skill_packs || body.skillPacks) ? (body.skill_packs || body.skillPacks) : [];
  return {
    personas, styles, titles, skill_packs: skills,
    picks: {
      persona: firstOptionKey(personas),
      style: firstOptionKey(styles),
      title: firstOptionKey(titles),
      skill: firstOptionKey(skills),
    },
    raw: body,
  };
}

/** progress 请求体（纯函数，便于离线钉住形状） */
function buildProgressBody(stage, picks = {}) {
  return {
    task_type: NEWBIE_TASK_TYPE,
    stage: Number(stage),
    personas: picks.persona ? [picks.persona] : [],
    styles: picks.style ? [picks.style] : [],
    titles: picks.title ? [picks.title] : [],
    skills: picks.skill ? [picks.skill] : [],
  };
}

function parseShareProfile(payload) {
  const body = unwrap(payload);
  return {
    role: String(body.role || ''),
    daily_reward: numOrNull(body.dailyReward ?? body.daily_reward),
    first_reward: numOrNull(body.firstReward ?? body.first_reward),
    raw: body,
  };
}

/** 领取响应解析：rewardCount 缺失 = null（不是 0），totalPoints 同理 */
function parseShareClaim(payload) {
  const body = unwrap(payload);
  return {
    reward_count: numOrNull(body.rewardCount ?? body.reward_count),
    total_points: numOrNull(body.totalPoints ?? body.total_points),
    raw: body,
  };
}

/** 业务失败文案：message + 业务码 + 已知码的可操作提示（与签到同口径） */
function failureText(prefix, r) {
  let text = `${prefix}：${(r && r.error) || '上游错误'}`;
  if (r && r.code != null) text += `；上游业务码 ${r.code}`;
  if (r && r.hint) text += `；${r.hint}`;
  return text;
}

function nameOf(account) {
  try { return accounts.displayName(account); } catch (e) { return account && (account.name || `账号 ${account.id}`) || ''; }
}

function totalOf(info) {
  return info && info.ok ? numOrNull(info.total_points) : null;
}

// ---------------------------------------------------------------------------
// 分享广场每日奖励
// ---------------------------------------------------------------------------

/**
 * 领取分享广场每日奖励，严格回读。
 *
 * 流程：今日账本已有 → done（不打上游）；否则 loginBonusInfo（前置总额）
 * → POST claim → rewardCount>0 时 loginBonusInfo 回读 → totalPoints 正差额
 * 才算 claimed。rewardCount=0 是「今日没有可领奖励」，记 done 不记分。
 */
async function runShareReward(account, { agent } = {}) {
  const base = { kind: 'share', state: 'failed', points: null, reward_count: null, points_confirmed: false, error: '' };
  const day = ledger.dayOf();
  if (ledger.claimedToday('dumate', account.id, 'share', day)) {
    return { ...base, state: 'done', already: true, points: ledger.pointsToday('dumate', account.id, 'share', day), error: '', note: '今日已领到过分享广场奖励（本地账本）' };
  }

  const before = await web.api.loginBonusInfo(account.cookie, { agent });
  const beforeTotal = totalOf(before);
  if (!before.ok) {
    return { ...base, error: failureText('读取积分失败，未领取', before) };
  }
  if (beforeTotal == null) {
    // 总额不可测就不发领取：发了也确认不了到账，等于制造一笔无法核对的记录
    return { ...base, error: '积分总额不可测（loginBonusInfo 未返回 totalPoints），未领取' };
  }

  const claim = await web.api.shareRewardClaim(account.cookie, { agent, account });
  if (!claim.ok) {
    return { ...base, error: failureText('分享广场奖励领取失败', claim), error_code: claim.code == null ? null : claim.code };
  }
  const rc = numOrNull(claim.reward_count);
  if (rc == null) {
    return { ...base, error: '领取响应缺少 rewardCount，无法确认是否到账', points_before: beforeTotal };
  }
  if (rc <= 0) {
    return {
      ...base, state: 'done', reward_count: rc,
      points_before: beforeTotal, points_after: beforeTotal,
      note: '今日没有可领的分享广场奖励（rewardCount=0，上游按天幂等）',
    };
  }

  const after = await web.api.loginBonusInfo(account.cookie, { agent });
  const afterTotal = totalOf(after);
  if (!after.ok || afterTotal == null) {
    return {
      ...base, reward_count: rc, points_before: beforeTotal,
      error: `领取成功但积分回读失败，无法确认到账：${(after && after.error) || 'totalPoints 缺失'}`,
    };
  }
  const delta = Math.round((afterTotal - beforeTotal) * 100) / 100;
  if (!(delta > 0)) {
    return {
      ...base, reward_count: rc, points_before: beforeTotal, points_after: afterTotal,
      error: `领取返回有奖励（rewardCount=${rc}）但 totalPoints 未增加（${beforeTotal} → ${afterTotal}），不记账`,
    };
  }

  const name = nameOf(account);
  ledger.append({
    channel: 'dumate', account_id: account.id, account: name, at: Date.now(),
    kind: 'share', credits: delta, source: 'claim',
  });
  records.append({
    type: 'reward', kind: 'share', account_id: account.id, account: name, ok: true,
    result: 'claimed', reward_count: rc,
    points_delta: delta, points_before: beforeTotal, points_after: afterTotal,
    note: '分享广场每日奖励',
  });
  return {
    ...base, state: 'claimed', points: delta, points_confirmed: true,
    reward_count: rc, points_before: beforeTotal, points_after: afterTotal,
    error: '', note: '分享广场每日奖励已领取',
  };
}

// ---------------------------------------------------------------------------
// 新手引导任务
// ---------------------------------------------------------------------------

/**
 * 处理新手引导奖励。
 *
 * 只有 `start_task`（偏好已选完、只等领取）才发写动作；更早的阶段是
 * **用户偏好选择**，返回 state='manual' 让界面告诉用户去客户端完成。
 */
async function runNewbieReward(account, { agent } = {}) {
  const base = { kind: 'newbie', state: 'failed', points: null, points_confirmed: false, stage_before: '', stage_after: '', error: '' };
  // 今天已领过就先看账本，不再打上游（重复点击不该反复打 status/action）
  if (ledger.claimedToday('dumate', account.id, 'newbie', ledger.dayOf())) {
    return { ...base, state: 'done', already: true, stage_after: 'completed', points: ledger.pointsToday('dumate', account.id, 'newbie'), note: '今日已记录过新手引导奖励（本地账本）' };
  }
  const status = await web.api.newbieTaskStatus(account.cookie, { agent, account });
  if (!status.ok) {
    return { ...base, error: failureText('读取新手引导状态失败', status) };
  }
  const st = parseNewbieStatus(status);
  base.stage_before = st.stage;

  if (st.completed) {
    return { ...base, state: 'done', stage_after: 'completed', note: '新手引导已完成' };
  }
  if (st.manual) {
    // 不调用 options / progress / action：替用户挑人设/风格/技能包属于代做决定
    return { ...base, state: 'manual', stage_after: st.stage, error: st.manual_reason, note: '需用户在客户端完成新手引导的偏好选择后再领取' };
  }
  if (!st.claimable) {
    return { ...base, state: 'manual', stage_after: st.stage, error: st.manual_reason || '当前阶段不可自动领取' };
  }

  const before = await web.api.loginBonusInfo(account.cookie, { agent });
  const beforeTotal = totalOf(before);
  if (!before.ok) return { ...base, error: failureText('读取积分失败，未领取', before) };

  const act = await web.api.newbieTaskAction(account.cookie, {
    task_type: NEWBIE_TASK_TYPE,
    action: 'task_complete',
  }, { agent, account });
  if (!act.ok) {
    return { ...base, error: failureText('新手引导领取失败', act), error_code: act.code == null ? null : act.code };
  }

  const verify = await web.api.newbieTaskStatus(account.cookie, { agent, account });
  if (!verify.ok) {
    return { ...base, error: `领取已提交但状态回读失败，无法确认：${verify.error || '上游错误'}` };
  }
  const afterSt = parseNewbieStatus(verify);
  base.stage_after = afterSt.stage;
  if (afterSt.stage !== 'completed') {
    return { ...base, error: `task_complete 已提交但 stage 仍为 ${afterSt.stage}，不记账` };
  }

  // stage 已是权威的「完成」；积分差额是附加确认，测不到不编数
  let delta = null;
  let afterTotal = null;
  let pointsConfirmed = false;
  const after = await web.api.loginBonusInfo(account.cookie, { agent });
  if (after.ok) {
    afterTotal = totalOf(after);
    if (beforeTotal != null && afterTotal != null) {
      const d = Math.round((afterTotal - beforeTotal) * 100) / 100;
      if (d > 0) { delta = d; pointsConfirmed = true; }
    }
  }

  const name = nameOf(account);
  ledger.append({
    channel: 'dumate', account_id: account.id, account: name, at: Date.now(),
    kind: 'newbie', credits: delta, source: pointsConfirmed ? 'claim' : 'completed-unconfirmed',
    note: pointsConfirmed ? '' : '阶段已完成，积分差额未观测到',
  });
  records.append({
    type: 'reward', kind: 'newbie', account_id: account.id, account: name, ok: true,
    result: 'claimed', stage_before: st.stage, stage_after: afterSt.stage,
    points_delta: delta, points_before: beforeTotal, points_after: afterTotal,
    points_confirmed: pointsConfirmed,
    note: pointsConfirmed ? '新手引导奖励' : '新手引导已完成；积分差额未观测到（可能不是积分奖励或延迟到账）',
  });
  return {
    ...base, state: 'claimed', points: delta, points_confirmed: pointsConfirmed,
    points_before: beforeTotal, points_after: afterTotal,
    error: '',
    note: pointsConfirmed ? '新手引导奖励已领取' : '新手引导已完成；上游 totalPoints 未观测到变化，积分如实记为未知',
  };
}

// ---------------------------------------------------------------------------
// 账号级编排
// ---------------------------------------------------------------------------

const KINDS = ['share', 'newbie'];

/**
 * 跑一个账号的每日奖励。两类奖励**失败互不连累**：
 * 分享失败不影响新手引导，反之亦然。
 */
async function runForAccount(account, { kinds = KINDS } = {}) {
  const out = { id: account.id, name: nameOf(account), ok: true, error: '' };
  let agent;
  try {
    agent = web.agentFor(account);
  } catch (e) {
    out.ok = false;
    out.error = e.message;
    out.share = null;
    out.newbie = null;
    return out;
  }
  const want = (Array.isArray(kinds) ? kinds : KINDS).filter((k) => KINDS.includes(k));
  for (const kind of want.length ? want : KINDS) {
    let r;
    try {
      r = kind === 'share'
        ? await runShareReward(account, { agent })
        : await runNewbieReward(account, { agent });
    } catch (e) {
      r = { kind, state: 'failed', points: null, points_confirmed: false, error: e.message };
    }
    out[kind] = r;
    if (r.state === 'failed') {
      out.ok = false;
      if (!out.error) out.error = r.error;
    }
  }
  return out;
}

module.exports = {
  NEWBIE_TASK_TYPE,
  NEWBIE_STAGES,
  KINDS,
  normalizeStage,
  parseNewbieStatus,
  parseNewbieOptions,
  firstOptionKey,
  buildProgressBody,
  parseShareProfile,
  parseShareClaim,
  runShareReward,
  runNewbieReward,
  runForAccount,
};
