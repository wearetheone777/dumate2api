// src/mcp-server.js - MCP stdio 服务 + CLI 交互模式（零运行时依赖）
//
// 来源（2026-11-06，清单项「MCP stdio 模式 + CLI 模式」）：融合自社区项目
// Alphaxiaoteng/dumate2api 的 `--mcp` 与 `cli` 子命令形态——让 Claude Desktop
// 等 MCP 宿主与终端管道免配 OpenAI 端点直接用搭子。
//
// 与参考实现的差异：chat 链路走 **web-pool（云端网关）** 而不是本地 8980——
// 不依赖桌面客户端在跑，多账号轮询 + token 生命周期与故障转移全套复用
// （注意：这是 web-pool **模块**的链路，与 9084 遗留独立入口 src/web-gateway.js 无关）。stdio 边界即信任边界：本机进程直接进程内调 web-pool，
// **不经** keys.js 鉴权（HTTP 鉴权对 stdio 无意义）。
//
// 协议：MCP 2024-11-05 的 stdio 传输——**newline-delimited JSON**（一行一条
// JSON-RPC 消息，消息内不得有裸换行）。只实现核心面：
//   initialize / notifications/initialized / ping / tools/list / tools/call
// 其余方法（resources/prompts/logging）如实回 -32601，不编空实现。
//
// 用法：
//   node src/mcp-server.js --mcp                                   MCP stdio 模式（只读，现状不变）
//   node src/mcp-server.js --mcp --mcp-allow=checkin               开启单账号签到
//   node src/mcp-server.js --mcp --mcp-allow=checkin,rewards       开启第一批全部写工具
//   node src/mcp-server.js --mcp --mcp-allow=checkin-all,pool,schedule  第二批全部
//   node src/mcp-server.js cli "问题"                               单次问答（可接管道）
//   node src/mcp-server.js cli                                      交互式 REPL
//
// 写工具权限（P54/P58，2026-12-30；设计稿 docs/DESIGN-MCP-WRITE-2026-12-30.md）：
//   默认**只读**——不带 --mcp-allow 时 tools/list 与历史逐字一致，写工具**根本不注册**。
//   授权只认启动参数 --mcp-allow（不读环境变量；未知/拼错 token 启动即失败，避免
//   「以为开了其实没开」）。写工具成功与失败都落 data/admin-audit.jsonl
//   （actor='mcp'、action='mcp_*'），管理端既有审计页即可回看，不新增读接口。
//   返回值只给白名单字段——不透传上游原始对象，凭证/uid/cookie 永不出现。
//
// 能力表（第二批 P58）：`checkin-all` → checkin_all；`pool` → pool_control（confirm+冻结钳制）；
//   `schedule` → get_schedule / set_schedule / run_keepalive（变更类需 confirm，倍率监控不可改）；
//   `config`（update_config）**刻意不实现**，仍是未知 token。排程类工具只写共享配置文件、
//   不在 MCP 进程里架定时器（排程只由管理端进程持有，详见 docs/LANDING-2026-12-30-P58.md）。
const readline = require('readline');
const pool = require('./web-pool');
const modelmap = require('./modelmap');
const { resolveMaxTokens } = require('./budget');

const SERVER_INFO = { name: 'dumate2api-mcp', version: '1.2.0' };

// -------------------- 链路（chat / 状态） --------------------

/** 单轮问答：走 web-pool 故障转移，非流式聚合。返回 { ok, text, usage, model, error } */
async function chatOnce({ prompt, messages, model }) {
  const list = Array.isArray(messages) && messages.length
    ? messages
    : [{ role: 'user', content: String(prompt == null ? '' : prompt) }];
  if (!list.length) return { ok: false, error: 'prompt 或 messages 至少给一个' };
  const body = {
    model: modelmap.toCloudModel(model || 'model-text'),
    messages: list.map((m) => ({
      role: m && m.role ? String(m.role) : 'user',
      content: m && m.content != null
        ? (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
        : '',
    })),
    max_tokens: resolveMaxTokens(undefined),
    stream: false,
  };
  const r = await pool.callWithFailover('/chat/completions', 'POST', body, { timeout: 300000 });
  if (!r.ok) {
    return { ok: false, error: r.error || `HTTP ${r.status}`, status: r.status };
  }
  const choice = (r.json && r.json.choices || [])[0] || {};
  const msg = choice.message || {};
  const parts = [];
  if (msg.reasoning_content) parts.push(`<think>\n${msg.reasoning_content}\n</think>`);
  parts.push(msg.content == null ? '' : String(msg.content));
  return {
    ok: true,
    text: parts.join(''),
    finish_reason: choice.finish_reason || null,
    usage: r.json && r.json.usage ? r.json.usage : null,
    realModel: (r.headers && r.headers['x-dumate-gw-realmodel']) || '',
  };
}

/** 状态摘要：账号健康 + token 余量，管理端快照的只读切片 */
function statusSummary() {
  const snap = pool.snapshot();
  const now = Date.now();
  return {
    accounts: snap.map((a) => ({
      // 非敏感的账号 id：写工具据此定位账号（名字可改、可重复，不能当键）。
      // 仍不返回 cookie / uid / nickname 之外的任何凭证字段。
      id: a.id,
      name: a.name,
      enabled: a.enabled,
      state: a.state,
      cooling: a.cooling,
      cooldown_remaining_s: a.cooling ? a.cool_remaining_s : 0,
      token_expires_in_s: a.token_expire_at
        ? Math.max(0, Math.round((a.token_expire_at - now) / 1000))
        : null,
      ok_count: a.ok_count,
      fail_count: a.fail_count,
    })),
    ready: snap.filter((a) => a.enabled && !a.cooling && !a.disabled).length,
    total: snap.length,
    gateway: `${pool.GATEWAY_HOST}${pool.GATEWAY_PREFIX}`,
  };
}

/** 可用模型清单（云端名空间 + 实测身份标注） */
function listModels() {
  return modelmap.load().cloud_upstream.map((id) => ({
    id,
    name: modelmap.displayName(id),
  }));
}

// -------------------- 写工具授权（allowlist） --------------------
//
// token 是**能力名**，不是工具名：一个 token 对应一组工具（P58 起 `schedule`
// 一组三只）。新增能力只改这张表 + `WRITE_TOOL_DEFS` + 分发 switch 三处，
// 单测锁「表 ↔ 实际注册的工具」一致。
// 本版认 checkin / rewards / checkin-all / pool / schedule；`config`（update_config）
// 仍是未知 token，传进来启动失败——这就是 fail-closed（P58 起 config 明确不实现）。
const WRITE_CAPABILITIES = Object.freeze({
  checkin: { token: 'checkin', tools: ['checkin'] },
  rewards: { token: 'rewards', tools: ['claim_rewards'] },
  'checkin-all': { token: 'checkin-all', tools: ['checkin_all'] },
  pool: { token: 'pool', tools: ['pool_control'] },
  schedule: { token: 'schedule', tools: ['get_schedule', 'set_schedule', 'run_keepalive'] },
});
const ALLOW_TOKENS = Object.keys(WRITE_CAPABILITIES);

// 工具名 → 审计 action（actor 恒 'mcp'）。pool_control 实际按动作细分为
// mcp_pool_<action>，这里给的是「未启用被直接调用」时的兜底名与授权判定无关。
const TOOL_AUDIT = Object.freeze({
  checkin: 'mcp_checkin',
  claim_rewards: 'mcp_rewards',
  checkin_all: 'mcp_checkin_all',
  pool_control: 'mcp_pool',
  get_schedule: 'mcp_get_schedule',
  set_schedule: 'mcp_set_schedule',
  run_keepalive: 'mcp_run_keepalive',
});

// 与 src/dumate-rewards.js 的 KINDS 同源；单测断言两者一致（防两份清单漂移）。
const REWARD_KINDS = ['share', 'newbie'];

// pool_control 的动作白名单与冻结上限（P58 拍板：冻结时长必须钳上限）。
// 24 小时的依据：freeze 是 hard 冷却，用于「号出问题了先停一天」；再长的
// 停用应当走后台人工处置，不该由模型一次调用决定。
const POOL_ACTIONS = Object.freeze(['freeze', 'revive', 'pause', 'resume', 'balance']);
const FREEZE_MAX_MS = 24 * 60 * 60 * 1000;
// set_schedule 的键白名单（与各模块 configure 接受的键同源；单测锁）。
const KEEPALIVE_KEYS = ['enabled', 'hour', 'minute', 'jitter_minutes', 'warn_hours',
  'sem_cap', 'per_account_delay_ms', 'balance_threshold', 'checkin'];
const AUTO_CHECKIN_KEYS = ['enabled', 'hour', 'minute', 'rewards'];

/**
 * 解析 --mcp-allow 白名单（纯函数，启动时只跑一次）。
 *
 * 认 `--mcp-allow=a,b` 与 `--mcp-allow a` 两种写法；重复出现合并、空白与空项
 * 容错。`--mcp-allow=`（显式空值）按「只读」处理——与设计稿「未给 / 值为空 →
 * 只读」一致。未知 token / 未知 `--mcp-*` 参数一律抛错（由调用方 stderr 报错
 * 并非零退出），不静默降级——否则用户会以为写能力开了。
 *
 * @param {string[]} argv 应为 process.argv.slice(2) 中 `--mcp` 之后的参数
 * @returns {Set<string>} 启用的能力 token
 */
function parseAllowlist(argv) {
  const args = (Array.isArray(argv) ? argv : []).map(String);
  let raw = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--mcp-allow') {
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('--mcp-allow 缺少值（示例：--mcp-allow=checkin,rewards）');
      }
      raw = raw == null ? next : `${raw},${next}`;
      i += 1;
    } else if (a.startsWith('--mcp-allow=')) {
      const v = a.slice('--mcp-allow='.length);
      raw = raw == null ? v : `${raw},${v}`;
    } else if (a.startsWith('--mcp-')) {
      throw new Error(`未知启动参数 ${a.split('=')[0]}（本版只认 --mcp-allow）`);
    }
  }
  const tokens = new Set();
  for (const token of String(raw == null ? '' : raw).split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!Object.prototype.hasOwnProperty.call(WRITE_CAPABILITIES, token)) {
      throw new Error(`未知的 --mcp-allow 能力: ${token}（本版可用：${ALLOW_TOKENS.join(', ')}）`);
    }
    tokens.add(token);
  }
  return tokens;
}

// -------------------- 写工具：结果整形与审计 --------------------

function jsonResult(body, isError) {
  return { isError: !!isError, text: JSON.stringify(body, null, 2) };
}

/** 审计里 clientInfo.name 只作备注、不可信：剔掉控制字符并截断 */
function auditClient(ctx) {
  const raw = String((ctx && ctx.clientName) || '').replace(/[^\w.@+-]/g, '').slice(0, 48);
  return raw || 'unknown';
}

/** 业务码（410105）与 MCP 错误码在审计里统一成 `upstream_<code>` / `<code>` */
function auditCodeLabel(code) {
  if (typeof code === 'number' && Number.isFinite(code)) return `upstream_${code}`;
  return String(code || 'error');
}

/** 写一行审计（actor 固定 mcp）。审计失败不影响动作本身，但 stderr 留痕。 */
function writeAudit(ctx, cap, target, ok, code, extra, ms) {
  const bits = [ok ? 'ok' : `error:${auditCodeLabel(code)}`, `pid=${process.pid}`];
  if (Number.isFinite(ms)) bits.push(`ms=${ms}`);
  bits.push(`client=${auditClient(ctx)}`);
  if (extra) bits.push(String(extra));
  // 账号名/摘要长度都受上游与调用方影响，写审计前统一截断（detail 只作备注）
  const t = target ? String(target).slice(0, 200) : '';
  const d = bits.join(' ').slice(0, 500);
  try {
    require('./admin/auth').audit('mcp', cap.audit, t, d);
  } catch (e) {
    console.error(`[mcp] 审计写入失败（不影响工具结果）: ${e.message}`);
  }
}

function checkArgs(args, allowed) {
  if (args == null || typeof args !== 'object' || Array.isArray(args)) return 'arguments 必须是对象';
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  if (extra.length) return `不支持的参数：${extra.join(', ').slice(0, 120)}`;
  return '';
}

function invalidArgs(msg, ctx, cap, t0) {
  writeAudit(ctx, cap, '', false, 'invalid_args', '', Date.now() - t0);
  return jsonResult({ ok: false, error: msg, error_code: 'invalid_args' }, true);
}

function invalidKinds(msg, ctx, cap, t0) {
  writeAudit(ctx, cap, '', false, 'invalid_kinds', '', Date.now() - t0);
  return jsonResult({ ok: false, error: msg, error_code: 'invalid_kinds' }, true);
}

/** 未预期异常：只回通用文案，细节（栈）进 stderr，不把内部栈交给模型。 */
function internalError(ctx, cap, target, t0) {
  writeAudit(ctx, cap, target, false, 'internal_error', '', Date.now() - t0);
  return jsonResult({ ok: false, error: '内部错误；细节见服务端 stderr', error_code: 'internal_error' }, true);
}

function unknownAccount(id, ctx, cap, t0, withRewards) {
  const body = {
    ok: false,
    account: { id, name: '' },
    error: `账号 ${id} 不存在`,
    error_code: 'unknown_account',
  };
  if (withRewards) {
    body.share = null;
    body.newbie = null;
  }
  writeAudit(ctx, cap, `id:${id}`, false, 'unknown_account', '', Date.now() - t0);
  return jsonResult(body, true);
}

/** 变更类工具缺 confirm:true（防误触，不是授权；见设计稿 §3.1）。 */
function confirmRequired(ctx, cap, t0) {
  writeAudit(ctx, cap, '', false, 'confirm_required', '', Date.now() - t0);
  return jsonResult({
    ok: false,
    error: '该操作需要显式传 confirm:true（防误触；它不是授权，授权只认启动参数 --mcp-allow）',
    error_code: 'confirm_required',
  }, true);
}

function invalidAction(ctx, cap, action, t0) {
  const shown = (typeof action === 'string' ? `"${action}"` : JSON.stringify(action)).slice(0, 80);
  writeAudit(ctx, cap, '', false, 'invalid_action', '', Date.now() - t0);
  return jsonResult({
    ok: false,
    error: `action 只接受 ${POOL_ACTIONS.join(' / ')}，收到 ${shown}`,
    error_code: 'invalid_action',
  }, true);
}

/** set_schedule 试图触碰计费倍率监控：一律拒绝，不静默忽略后回成功。 */
function rateMonitorNotAllowed(ctx, cap, t0) {
  writeAudit(ctx, cap, 'dumate-rate-monitor', false, 'rate_monitor_not_allowed', '', Date.now() - t0);
  return jsonResult({
    ok: false,
    error: '计费倍率监控（dumate-rate-monitor）不能经 MCP 修改：开启后会周期性发出计费探针。请到管理端设置。',
    error_code: 'rate_monitor_not_allowed',
  }, true);
}

function poolUnknownAccount(id, action, ctx, cap, t0) {
  writeAudit(ctx, cap, `id:${id}`, false, 'unknown_account', '', Date.now() - t0);
  return jsonResult({
    ok: false,
    action,
    account: { id, name: '' },
    state: null,
    error: `账号 ${id} 不存在`,
    error_code: 'unknown_account',
  }, true);
}

/**
 * doCheckin 的单端结果整形：内部 state 是 claimed/done/failed，
 * 对外按字段名 `result` 并保留已有口径（done → already）。
 */
function shapeCheckinEnd(end) {
  if (!end || typeof end !== 'object') return null;
  const result = end.state === 'claimed' ? 'claimed' : end.state === 'done' ? 'already' : 'failed';
  return {
    result,
    points: end.points == null ? null : end.points,
    error: typeof end.error === 'string' ? end.error : '',
  };
}

/** 奖励结果整形：只给白名单字段；`manual` 原样透出（不算失败）。 */
function shapeReward(r, withNote) {
  if (!r || typeof r !== 'object') return null;
  const out = {
    state: String(r.state || 'failed'),
    points: r.points == null ? null : r.points,
    points_confirmed: r.points_confirmed === true,
    error: typeof r.error === 'string' ? r.error : '',
  };
  if (withNote) out.note = typeof r.note === 'string' ? r.note : '';
  return out;
}

// -------------------- 写工具实现 --------------------

async function callCheckin(args, ctx) {
  const cap = { audit: TOOL_AUDIT.checkin };
  const t0 = Date.now();
  const bad = checkArgs(args, ['account']);
  if (bad) return invalidArgs(bad, ctx, cap, t0);
  const id = args.account;
  if (!Number.isInteger(id) || id <= 0) {
    return invalidArgs('account 必须是正整数账号 id（来自 get_status 的 accounts[].id）', ctx, cap, t0);
  }

  let accounts;
  try { accounts = require('./accounts'); } catch (e) {
    console.error(`[mcp] 账号模块不可用: ${e.message}`);
    return internalError(ctx, cap, `id:${id}`, t0);
  }
  const acc = accounts.getRaw(id);
  if (!acc) return unknownAccount(id, ctx, cap, t0, false);
  const target = accounts.displayName(acc);

  // 与 keepalive 同款惰性 require：只读模式（不带 --mcp-allow）根本不会加载
  // 管理端路由依赖；这里只在真正调用写工具时才拉起。
  let doCheckin;
  try { ({ doCheckin } = require('./admin/routes/accounts')); } catch (e) {
    console.error(`[mcp] 签到模块不可用: ${e.message}`);
    return internalError(ctx, cap, target, t0);
  }
  let r;
  try { r = await doCheckin(acc); } catch (e) {
    console.error(`[mcp] checkin 未预期异常: ${e && e.stack ? e.stack : e}`);
    return internalError(ctx, cap, target, t0);
  }
  if (!r || typeof r !== 'object' || Array.isArray(r)) {
    console.error('[mcp] doCheckin 返回形状非法');
    return internalError(ctx, cap, target, t0);
  }

  const web = shapeCheckinEnd(r.web);
  const pc = shapeCheckinEnd(r.pc);
  const ok = r.ok === true;
  // 上游业务码（如 410105 版本闸门）优先；没有业务码时回稳定码 upstream_error。
  const code = ok ? null : (r.error_code == null ? 'upstream_error' : r.error_code);
  const body = {
    ok,
    account: { id: acc.id, name: target },
    already: r.already === true,
    web,
    pc,
    points_delta: r.points_delta == null ? null : r.points_delta,
    error: typeof r.error === 'string' ? r.error : '',
    error_code: code,
  };
  writeAudit(ctx, cap, target, ok, code,
    `web=${web ? web.result : '?'} pc=${pc ? pc.result : '?'}`, Date.now() - t0);
  return jsonResult(body, !ok);
}

async function callClaimRewards(args, ctx) {
  const cap = { audit: TOOL_AUDIT.claim_rewards };
  const t0 = Date.now();
  const bad = checkArgs(args, ['account', 'kinds']);
  if (bad) return invalidArgs(bad, ctx, cap, t0);
  const id = args.account;
  if (!Number.isInteger(id) || id <= 0) {
    return invalidArgs('account 必须是正整数账号 id（来自 get_status 的 accounts[].id）', ctx, cap, t0);
  }
  let kinds;
  if (args.kinds !== undefined) {
    if (!Array.isArray(args.kinds)) return invalidKinds('kinds 必须是数组', ctx, cap, t0);
    if (!args.kinds.length) return invalidKinds('kinds 不能为空数组（缺省即两类都试）', ctx, cap, t0);
    const badKind = args.kinds.find((k) => typeof k !== 'string' || !REWARD_KINDS.includes(k));
    if (badKind !== undefined) {
      const shown = (typeof badKind === 'string' ? `"${badKind}"` : JSON.stringify(badKind)).slice(0, 80);
      return invalidKinds(`kinds 只接受 ${REWARD_KINDS.join(' / ')}，收到 ${shown}`, ctx, cap, t0);
    }
    kinds = [...new Set(args.kinds)];
  }

  let accounts;
  try { accounts = require('./accounts'); } catch (e) {
    console.error(`[mcp] 账号模块不可用: ${e.message}`);
    return internalError(ctx, cap, `id:${id}`, t0);
  }
  const acc = accounts.getRaw(id);
  if (!acc) return unknownAccount(id, ctx, cap, t0, true);
  const target = accounts.displayName(acc);

  let doRewards;
  try { ({ doRewards } = require('./admin/routes/accounts')); } catch (e) {
    console.error(`[mcp] 奖励模块不可用: ${e.message}`);
    return internalError(ctx, cap, target, t0);
  }
  let r;
  try { r = await doRewards(acc, kinds); } catch (e) {
    console.error(`[mcp] claim_rewards 未预期异常: ${e && e.stack ? e.stack : e}`);
    return internalError(ctx, cap, target, t0);
  }
  if (!r || typeof r !== 'object' || Array.isArray(r)) {
    console.error('[mcp] doRewards 返回形状非法');
    return internalError(ctx, cap, target, t0);
  }

  const ok = r.ok === true;
  const body = {
    ok,
    account: { id: acc.id, name: target },
    share: shapeReward(r.share, false),
    newbie: shapeReward(r.newbie, true),
    error: typeof r.error === 'string' ? r.error : '',
  };
  if (!ok) body.error_code = 'upstream_error';
  const extra = `${body.share ? `share=${body.share.state}` : 'share=-'} `
    + `${body.newbie ? `newbie=${body.newbie.state}` : 'newbie=-'}`;
  writeAudit(ctx, cap, target, ok, ok ? null : 'upstream_error', extra, Date.now() - t0);
  return jsonResult(body, !ok);
}

// -------------------- 第二批写工具实现（P58） --------------------

/** 批量结果白名单整形：只给 id/name/ok/error，绝不带 cookie/uid/上游原文。 */
function shapeBatchResult(r, nameOf) {
  const id = r && Number.isInteger(r.id) ? r.id : null;
  const name = (r && typeof r.name === 'string' && r.name) || (id != null ? nameOf(id) : '') || '';
  return {
    id,
    name: String(name).slice(0, 120),
    ok: !!(r && r.ok === true),
    error: r && typeof r.error === 'string' ? String(r.error).slice(0, 400) : '',
  };
}

/**
 * `checkin_all`：一键签到所有启用账号，并接着一键领取每日奖励。
 * 复用 admin/routes/accounts 的 `doCheckinAll` / `doRewardsAll`（并发上限 4 +
 * 逐条兜底都在这两个函数里，MCP 不新写并发）；两批各写一行审计。
 */
async function callCheckinAll(args, ctx) {
  const t0 = Date.now();
  const cap = { audit: TOOL_AUDIT.checkin_all };
  const bad = checkArgs(args, []);
  if (bad) return invalidArgs(bad, ctx, cap, t0);

  let accounts, routes;
  try {
    accounts = require('./accounts');
    routes = require('./admin/routes/accounts');
  } catch (e) {
    console.error(`[mcp] 批量签到模块不可用: ${e.message}`);
    return internalError(ctx, cap, '', t0);
  }
  const nameOf = (id) => {
    const raw = accounts.getRaw(id);
    return raw ? accounts.displayName(raw) : '';
  };

  let cin;
  try { cin = await routes.doCheckinAll(); } catch (e) {
    console.error(`[mcp] checkin_all 未预期异常: ${e && e.stack ? e.stack : e}`);
    return internalError(ctx, cap, '', t0);
  }
  const cinRes = (Array.isArray(cin && cin.results) ? cin.results : []).map((r) => shapeBatchResult(r, nameOf));
  const cinOk = cinRes.filter((r) => r.ok).length;
  writeAudit(ctx, cap, '', cinOk === cinRes.length, cinOk === cinRes.length ? null : 'partial_failure',
    `checkin ${cinOk}/${cinRes.length}`, Date.now() - t0);

  let rw;
  try { rw = await routes.doRewardsAll(); } catch (e) {
    console.error(`[mcp] rewards_all 未预期异常: ${e && e.stack ? e.stack : e}`);
    return internalError(ctx, { audit: 'mcp_rewards_all' }, '', Date.now() - t0);
  }
  const rwRes = (Array.isArray(rw && rw.results) ? rw.results : []).map((r) => shapeBatchResult(r, nameOf));
  const rwOk = rwRes.filter((r) => r.ok).length;
  const manual = Number.isInteger(rw && rw.manual_count) ? rw.manual_count : 0;
  writeAudit(ctx, { audit: 'mcp_rewards_all' }, '', rwOk === rwRes.length,
    rwOk === rwRes.length ? null : 'partial_failure',
    `rewards ${rwOk}/${rwRes.length} manual=${manual}`, Date.now() - t0);

  const ok = cinOk === cinRes.length && rwOk === rwRes.length;
  const body = {
    ok,
    checkin: { total: cinRes.length, ok_count: cinOk, fail_count: cinRes.length - cinOk, results: cinRes },
    rewards: {
      total: rwRes.length, ok_count: rwOk, fail_count: rwRes.length - rwOk,
      manual_count: manual, results: rwRes,
    },
  };
  // 批量「部分失败」不是单一错误能表达的：顶层给稳定码，逐条原因在 results[].error
  if (!ok) body.error_code = 'partial_failure';
  return jsonResult(body, !ok);
}

/** 账号池状态的返回白名单（pool.status 行很宽，只挑非敏感的几项）。 */
function shapePoolState(st) {
  if (!st || typeof st !== 'object') return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    state: String(st.state || ''),
    cooling: st.cooling === true,
    cool_remaining_s: num(st.cool_remaining_s),
    paused: st.paused === true,
    disabled: st.disabled === true,
    credits: num(st.credits),
    credits_total: num(st.credits_total),
  };
}

/**
 * `pool_control`：单账号的 freeze/revive/pause/resume/balance。
 * 必须 `confirm:true`（变更类）；freeze 时长服务端钳到 ≤ FREEZE_MAX_MS；
 * 不提供 all（一次只作用一个账号，设计稿 §4.1 的缓解要求）。
 */
async function callPoolControl(args, ctx) {
  const t0 = Date.now();
  const bad = checkArgs(args, ['confirm', 'action', 'account', 'ms', 'minutes', 'reason']);
  if (bad) return invalidArgs(bad, ctx, { audit: TOOL_AUDIT.pool_control }, t0);
  if (args.confirm !== true) return confirmRequired(ctx, { audit: TOOL_AUDIT.pool_control }, t0);
  const action = args.action;
  if (typeof action !== 'string' || !POOL_ACTIONS.includes(action)) {
    return invalidAction(ctx, { audit: TOOL_AUDIT.pool_control }, action, t0);
  }
  const cap = { audit: `mcp_pool_${action}` };
  const id = args.account;
  if (!Number.isInteger(id) || id <= 0) {
    return invalidArgs('account 必须是正整数账号 id（单账号；不支持 all）', ctx, cap, t0);
  }
  if (action !== 'freeze' && (args.ms !== undefined || args.minutes !== undefined || args.reason !== undefined)) {
    return invalidArgs('ms / minutes / reason 只用于 action=freeze', ctx, cap, t0);
  }
  let requestedMs = null;
  if (action === 'freeze') {
    const raw = args.ms !== undefined
      ? Number(args.ms)
      : (args.minutes !== undefined ? Number(args.minutes) * 60000 : null);
    if (raw === null || !Number.isFinite(raw) || raw <= 0) {
      return invalidArgs('freeze 需要 ms 或 minutes（正数）', ctx, cap, t0);
    }
    requestedMs = Math.round(raw);
  }

  let accounts, poolApi;
  try {
    accounts = require('./accounts');
    poolApi = require('./pool').pool;
  } catch (e) {
    console.error(`[mcp] 账号池模块不可用: ${e.message}`);
    return internalError(ctx, cap, `id:${id}`, t0);
  }
  const acc = accounts.getRaw(id);
  if (!acc) return poolUnknownAccount(id, action, ctx, cap, t0);
  const name = accounts.displayName(acc);

  let extra = '';
  let balance = null;
  try {
    if (action === 'freeze') {
      const ms = Math.min(requestedMs, FREEZE_MAX_MS);
      const clamped = ms !== requestedMs;
      poolApi.freeze(acc.id, ms, String(args.reason || 'MCP 冻结').slice(0, 120));
      extra = `freeze ${Math.round(ms / 60000)}min${clamped ? ` (clamped from ${Math.round(requestedMs / 60000)}min)` : ''}`;
    } else if (action === 'revive') {
      poolApi.revive(acc.id);
      extra = 'revive';
    } else if (action === 'pause') {
      poolApi.pause(acc.id);
      extra = 'pause';
    } else if (action === 'resume') {
      poolApi.resume(acc.id);
      extra = 'resume';
    } else {
      // balance：打上游的只读刷新（打桩/失败路径都在这里收口）
      let web, balanceHist;
      try {
        web = require('./dumate-web');
        balanceHist = require('./balance-hist');
      } catch (e) {
        console.error(`[mcp] 余额刷新模块不可用: ${e.message}`);
        return internalError(ctx, cap, name, Date.now() - t0);
      }
      let agent;
      try { agent = web.agentFor(acc); } catch (e) {
        writeAudit(ctx, cap, name, false, 'upstream_error', '', Date.now() - t0);
        return jsonResult({
          ok: false, action, account: { id: acc.id, name },
          state: shapePoolState(poolApi.status(acc.id)), balance: null,
          error: e.message, error_code: 'upstream_error',
        }, true);
      }
      const r = await web.api.quotaOverview(acc.cookie, { agent });
      if (!r || !r.ok) {
        const err = (r && typeof r.error === 'string' && r.error) || '余额刷新失败';
        writeAudit(ctx, cap, name, false, 'upstream_error', '', Date.now() - t0);
        return jsonResult({
          ok: false, action, account: { id: acc.id, name },
          state: shapePoolState(poolApi.status(acc.id)), balance: null,
          error: err, error_code: 'upstream_error',
        }, true);
      }
      poolApi.setCredits(acc.id, r.left, r.total);
      const re = poolApi.reenableIfCredits(acc.id, r.left, r.total);
      try { balanceHist.observe({ account: String(acc.id), channel: 'web', balance: r.left, source: 'manual' }); } catch (e) { /* 记账失败不影响刷新 */ }
      accounts.patchInternal(acc.id, {
        points: { left: r.left, total: r.total, used: r.used },
        points_at: Date.now(),
        last_error: '',
      });
      balance = { left: r.left, total: r.total, unfrozen: !!(re && re.unfrozen === true) };
      extra = `balance left=${r.left}${balance.unfrozen ? ' 解冻' : ''}`;
    }
  } catch (e) {
    console.error(`[mcp] pool_control ${action} 未预期异常: ${e && e.stack ? e.stack : e}`);
    return internalError(ctx, cap, name, t0);
  }
  const state = shapePoolState(poolApi.status(acc.id));
  writeAudit(ctx, cap, name, true, null, extra, Date.now() - t0);
  const body = { ok: true, action, account: { id: acc.id, name }, state, error: '' };
  if (balance) body.balance = balance;
  return jsonResult(body, false);
}

/**
 * 读四类排程的**落盘**配置。
 * MCP 进程看不到管理端的内存运行态（running / next_run_at），只读文件——
 * 这正是「改了会不会生效」的真相：下次管理端启动/重排才采用。
 */
function readSchedule() {
  const keepalive = require('./keepalive');
  const autotask = require('./admin/routes/autotask');
  const alertsRoute = require('./admin/routes/alerts');
  const probe = require('./dumate-rate-probe');
  const ka = keepalive.config();
  const ac = autotask.config();
  const al = alertsRoute.config();
  const rm = probe.loadConfig();
  return {
    keepalive: {
      enabled: ka.enabled, hour: ka.hour, minute: ka.minute,
      jitter_minutes: ka.jitter_minutes, warn_hours: ka.warn_hours, sem_cap: ka.sem_cap,
      per_account_delay_ms: ka.per_account_delay_ms, balance_threshold: ka.balance_threshold,
      checkin: ka.checkin,
    },
    auto_checkin: { enabled: ac.enabled, hour: ac.hour, minute: ac.minute, rewards: ac.rewards },
    alerts: al,
    rate_monitor: {
      enabled: rm.enabled, interval_days: rm.intervalDays,
      hour: rm.hour, minute: rm.minute, read_only: true,
    },
  };
}

function scheduleNote() {
  return '排程配置是落盘共享的：MCP 进程只写配置文件、不持有定时器，管理端进程（唯一持有排程的进程）'
    + '在下次启动/重排时采用。倍率监控（dumate-rate-monitor）只读展示，不能经 MCP 修改。';
}

async function callGetSchedule(args, ctx) {
  const t0 = Date.now();
  const cap = { audit: TOOL_AUDIT.get_schedule };
  const bad = checkArgs(args, []);
  if (bad) return invalidArgs(bad, ctx, cap, t0);
  try {
    return jsonResult({ ok: true, ...readSchedule(), note: scheduleNote() }, false);
  } catch (e) {
    console.error(`[mcp] get_schedule 读取失败: ${e && e.stack ? e.stack : e}`);
    return internalError(ctx, cap, '', t0);
  }
}

/** 递归找「同时含 rate 与 monitor 的键」——任何试图设置计费排程的参数都拦掉。 */
function scanForRateMonitor(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return null;
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k).toLowerCase();
    if (key.includes('rate') && key.includes('monitor')) return k;
    if (v && typeof v === 'object') {
      const hit = scanForRateMonitor(v, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/** 只挑白名单键；出现不认识的键直接抛错（不静默丢弃，避免「以为改了其实没改」）。 */
function pickSection(section, keys, name) {
  const out = {};
  for (const k of Object.keys(section)) {
    if (!keys.includes(k)) throw new Error(`${name} 不支持的键: ${k}（可用：${keys.join(', ')}）`);
    out[k] = section[k];
  }
  return out;
}

/**
 * `set_schedule`：改保活 / 自动签到 / 告警的开关与时刻（写共享配置文件）。
 * - 必须 confirm:true；
 * - 任何 rate+monitor 键 → `rate_monitor_not_allowed`（不静默忽略后回成功）；
 * - 先全量校验（三个模块的 previewConfig），任一非法一条也不写；
 * - 不调用各模块的 configure（那会在这条 stdio 进程里架定时器并可能补跑）。
 */
async function callSetSchedule(args, ctx) {
  const t0 = Date.now();
  const cap = { audit: TOOL_AUDIT.set_schedule };
  // 计费排程检测**先于**参数白名单：任何 rate+monitor 键都要明确回
  // rate_monitor_not_allowed，不能因为「不认识这个参数」被笼统记成 invalid_args。
  if (scanForRateMonitor(args)) return rateMonitorNotAllowed(ctx, cap, t0);
  const bad = checkArgs(args, ['confirm', 'keepalive', 'auto_checkin', 'alerts']);
  if (bad) return invalidArgs(bad, ctx, cap, t0);
  if (args.confirm !== true) return confirmRequired(ctx, cap, t0);
  if (args.keepalive === undefined && args.auto_checkin === undefined && args.alerts === undefined) {
    return invalidArgs('至少要给 keepalive / auto_checkin / alerts 之一', ctx, cap, t0);
  }

  let keepalive, autotask, alertsRoute;
  try {
    keepalive = require('./keepalive');
    autotask = require('./admin/routes/autotask');
    alertsRoute = require('./admin/routes/alerts');
  } catch (e) {
    console.error(`[mcp] 排程模块不可用: ${e.message}`);
    return internalError(ctx, cap, '', t0);
  }

  // 先全量校验（不写盘）：任一非法则一条也不写，避免「部分生效」
  const patches = {};
  try {
    if (args.keepalive !== undefined) {
      if (!args.keepalive || typeof args.keepalive !== 'object' || Array.isArray(args.keepalive)) {
        throw new Error('keepalive 必须是对象');
      }
      patches.keepalive = pickSection(args.keepalive, KEEPALIVE_KEYS, 'keepalive');
      keepalive.previewConfig(patches.keepalive, keepalive.config());
    }
    if (args.auto_checkin !== undefined) {
      if (!args.auto_checkin || typeof args.auto_checkin !== 'object' || Array.isArray(args.auto_checkin)) {
        throw new Error('auto_checkin 必须是对象');
      }
      patches.auto_checkin = pickSection(args.auto_checkin, AUTO_CHECKIN_KEYS, 'auto_checkin');
      autotask.previewConfig(patches.auto_checkin, autotask.config());
    }
    if (args.alerts !== undefined) {
      if (!args.alerts || typeof args.alerts !== 'object' || Array.isArray(args.alerts)) {
        throw new Error('alerts 必须是对象');
      }
      patches.alerts = args.alerts;
      alertsRoute.previewConfig(patches.alerts);
    }
  } catch (e) {
    return invalidArgs(`排程参数不合法：${e.message}`, ctx, cap, t0);
  }

  const applied = [];
  try {
    if (patches.keepalive) { keepalive.writeConfigFile(patches.keepalive); applied.push('keepalive'); }
    if (patches.auto_checkin) { autotask.writeConfigFile(patches.auto_checkin); applied.push('auto_checkin'); }
    if (patches.alerts) { alertsRoute.saveConfig(patches.alerts); applied.push('alerts'); }
  } catch (e) {
    console.error(`[mcp] set_schedule 写盘失败: ${e.message}`);
    return internalError(ctx, cap, '', Date.now() - t0);
  }
  writeAudit(ctx, cap, applied.join(','), true, null, `sections=${applied.join(',')}`, Date.now() - t0);
  return jsonResult({
    ok: true, applied, schedule: readSchedule(), note: scheduleNote(),
  }, false);
}

async function callRunKeepalive(args, ctx) {
  const t0 = Date.now();
  const cap = { audit: TOOL_AUDIT.run_keepalive };
  const bad = checkArgs(args, []);
  if (bad) return invalidArgs(bad, ctx, cap, t0);
  let keepalive;
  try { keepalive = require('./keepalive'); } catch (e) {
    console.error(`[mcp] 保活模块不可用: ${e.message}`);
    return internalError(ctx, cap, '', t0);
  }
  // 单飞：已有一轮在跑就如实回 skipped，不再触发（与 HTTP /keepalive/run 同口径）
  if (keepalive.state && keepalive.state.running) {
    const s = keepalive.snapshot();
    writeAudit(ctx, cap, '', true, null, 'skipped=already_running', Date.now() - t0);
    return jsonResult({
      ok: true, started: false, skipped: 'already_running',
      running: true, next_run_at: s.next_run_at || null, last_run_at: s.last_run_at || null,
    }, false);
  }
  // 触发式而非等待式：一轮可能跑几十秒到几分钟，工具调用不能挂到超时。
  keepalive.runOnce('manual').then((r) => {
    if (r && r.skipped) console.error(`[mcp] 保活轮被跳过: ${r.skipped}`);
  }).catch(() => { /* 轮内失败已落 last_result */ });
  const s = keepalive.snapshot();
  writeAudit(ctx, cap, '', true, null, 'started', Date.now() - t0);
  return jsonResult({
    ok: true, started: true, skipped: null,
    running: !!s.running, next_run_at: s.next_run_at || null, last_run_at: s.last_run_at || null,
  }, false);
}

// -------------------- MCP 工具声明 --------------------

const TOOLS = [
  {
    name: 'chat',
    description: '向百度搭子（云端网关，多账号自动轮询）提问。给 prompt 做单轮问答，或给 messages 做多轮对话。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '单轮提问（与 messages 二选一）' },
        messages: {
          type: 'array',
          description: '多轮对话（与 prompt 二选一）',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['user', 'assistant', 'system'] },
              content: { type: 'string' },
            },
            required: ['role', 'content'],
          },
        },
        model: { type: 'string', description: `模型名，默认 model-text。可用：${modelmap.DEFAULT_CLOUD_UPSTREAM.join(' / ')}` },
      },
    },
  },
  {
    name: 'list_models',
    description: '列出云端网关接受的模型（含实测身份标注）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_status',
    description: '账号池健康状态：启用数、冷却、token 余量、成败计数。',
    inputSchema: { type: 'object', properties: {} },
  },
];

// 写工具声明（按 --mcp-allow 选通，默认不注册）。**键是工具名**（不是 token）：
// 一个 token 可带多只工具（`schedule` → get/set_schedule + run_keepalive）。
const WRITE_TOOL_DEFS = {
  checkin: {
    name: 'checkin',
    description: '为单个搭子账号执行每日签到（网页端 + PC 端各签一次，按天幂等；已签端不会重复发放）。需要以 --mcp-allow=checkin 启动。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'integer', minimum: 1, description: '账号 id（来自 get_status 的 accounts[].id）' },
      },
      required: ['account'],
      additionalProperties: false,
    },
  },
  claim_rewards: {
    name: 'claim_rewards',
    description: '领取单个搭子账号的每日奖励（分享广场 + 新手引导；按天+种类幂等）。新手引导若需用户先在客户端选偏好，返回 state=manual 并带说明，不算失败。需要以 --mcp-allow=rewards 启动。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'integer', minimum: 1, description: '账号 id（来自 get_status 的 accounts[].id）' },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: REWARD_KINDS },
          description: '缺省 = 两类都试；可选 share / newbie',
        },
      },
      required: ['account'],
      additionalProperties: false,
    },
  },
  checkin_all: {
    name: 'checkin_all',
    description: '一键签到所有启用账号，并接着一键领取每日奖励（分享广场 + 新手引导）。两批各并发上限 4、逐条兜底；按天幂等。返回每批的 ok_count/fail_count 与逐账号 {id,name,ok,error}。需要以 --mcp-allow=checkin-all 启动。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  pool_control: {
    name: 'pool_control',
    description: '账号池运维（单账号）：freeze 冻结（hard 冷却，时长服务端钳到 ≤24 小时）/ revive 复活 / pause 暂停选号 / resume 解除暂停 / balance 刷新余额（打上游，会把余额写回账号记录）。必须显式传 confirm:true。需要以 --mcp-allow=pool 启动。',
    inputSchema: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: '必须显式 true（防误触；不是授权）' },
        action: { type: 'string', enum: POOL_ACTIONS },
        account: { type: 'integer', minimum: 1, description: '账号 id（单账号；不支持 all）' },
        ms: { type: 'integer', minimum: 1, description: 'freeze 时长（毫秒），与 minutes 二选一；超过上限按上限钳制' },
        minutes: { type: 'number', exclusiveMinimum: 0, description: 'freeze 时长（分钟），与 ms 二选一' },
        reason: { type: 'string', description: 'freeze 原因（可选，仅用于 freeze）' },
      },
      required: ['confirm', 'action', 'account'],
      additionalProperties: false,
    },
  },
  get_schedule: {
    name: 'get_schedule',
    description: '读取保活 / 自动签到 / 告警 / 倍率监控的落盘排程配置（只读；倍率监控只展示、不可经 MCP 修改）。需要以 --mcp-allow=schedule 启动。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  set_schedule: {
    name: 'set_schedule',
    description: `修改保活 / 自动签到 / 告警的开关与时刻（写入共享配置文件；MCP 进程不持有定时器，管理端下次启动/重排时采用）。必须显式传 confirm:true。倍率监控（dumate-rate-monitor）不可经 MCP 修改。需要以 --mcp-allow=schedule 启动。`,
    inputSchema: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: '必须显式 true（防误触；不是授权）' },
        keepalive: { type: 'object', description: `保活排程，可用键：${KEEPALIVE_KEYS.join(' / ')}` },
        auto_checkin: { type: 'object', description: `自动签到排程，可用键：${AUTO_CHECKIN_KEYS.join(' / ')}` },
        alerts: { type: 'object', description: '告警阈值（键见 alerts.defaults()，值必须是非负数字）' },
      },
      required: ['confirm'],
      additionalProperties: false,
    },
  },
  run_keepalive: {
    name: 'run_keepalive',
    description: '立即触发一轮保活（保活刷新 → 签到 → 查余额 → 解冻；免费链路，已有 already_running 单飞）。触发式返回，跑完的状态看管理端。需要以 --mcp-allow=schedule 启动。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
};

function capabilityOfTool(name) {
  for (const cap of Object.values(WRITE_CAPABILITIES)) {
    if (cap.tools.includes(name)) return cap;
  }
  return null;
}

// -------------------- server（按 allowlist 生成工具与分发） --------------------

/**
 * 建一个 MCP 服务实例。allow 为空 = 只读（默认形态）。
 * 导出工厂而不是全局可变状态：测试与主入口各自一份，互不污染。
 */
function createServer(opts = {}) {
  const allow = new Set(opts.allow || []);
  // clientInfo 不可信，只作审计备注，不参与授权（设计稿 §3.1）
  const ctx = { clientName: '' };
  const tools = TOOLS.concat(
    ALLOW_TOKENS.filter((t) => allow.has(t))
      .flatMap((t) => WRITE_CAPABILITIES[t].tools.map((n) => WRITE_TOOL_DEFS[n])),
  );

  async function callTool(name, args) {
    if (name === 'chat') {
      const r = await chatOnce(args || {});
      return r.ok
        ? { isError: false, text: r.text + (r.realModel ? `\n\n[realmodel: ${r.realModel}]` : '') }
        : { isError: true, text: `chat 失败: ${r.error}` };
    }
    if (name === 'list_models') {
      return { isError: false, text: JSON.stringify(listModels(), null, 2) };
    }
    if (name === 'get_status') {
      return { isError: false, text: JSON.stringify(statusSummary(), null, 2) };
    }
    const cap = capabilityOfTool(name);
    if (cap) {
      // 防御性兜底：正常 tools/list 已不列未启用工具；直接 tools/call 也要拒绝，
      // 并给出可区分的 write_tool_disabled（不是「未知工具」）。
      if (!allow.has(cap.token)) {
        writeAudit(ctx, { audit: TOOL_AUDIT[name] || 'mcp_tool' }, name, false, 'write_tool_disabled', '', undefined);
        return jsonResult({
          ok: false,
          error: `写工具 ${name} 未启用：启动参数 --mcp-allow 未包含 ${cap.token}`,
          error_code: 'write_tool_disabled',
        }, true);
      }
      switch (name) {
        case 'checkin': return callCheckin(args, ctx);
        case 'claim_rewards': return callClaimRewards(args, ctx);
        case 'checkin_all': return callCheckinAll(args, ctx);
        case 'pool_control': return callPoolControl(args, ctx);
        case 'get_schedule': return callGetSchedule(args, ctx);
        case 'set_schedule': return callSetSchedule(args, ctx);
        case 'run_keepalive': return callRunKeepalive(args, ctx);
        default: break;
      }
    }
    return { isError: true, text: `未知工具: ${name}` };
  }

  /** 处理一条 MCP 消息。返回要写回 stdio 的对象；通知类返回 null。 */
  async function handleRpc(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const isNotification = msg.id === undefined || msg.id === null;
    try {
      if (msg.method === 'initialize') {
        const info = msg.params && msg.params.clientInfo;
        if (info && info.name) ctx.clientName = String(info.name);
        // protocolVersion 回显客户端的（2024-11-05 规范：server 响应 client 支持的版本）
        return {
          jsonrpc: '2.0', id: msg.id,
          result: {
            protocolVersion: msg.params && msg.params.protocolVersion
              ? String(msg.params.protocolVersion) : '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        };
      }
      if (msg.method === 'ping') {
        return isNotification ? null : { jsonrpc: '2.0', id: msg.id, result: {} };
      }
      if (msg.method === 'tools/list') {
        return { jsonrpc: '2.0', id: msg.id, result: { tools } };
      }
      if (msg.method === 'tools/call') {
        const p = msg.params || {};
        const out = await callTool(String(p.name || ''), p.arguments || {});
        return {
          jsonrpc: '2.0', id: msg.id,
          result: { content: [{ type: 'text', text: out.text }], isError: out.isError },
        };
      }
      // notifications/initialized 等通知：静默收下
      if (isNotification) return null;
      return {
        jsonrpc: '2.0', id: msg.id,
        error: { code: -32601, message: `method not found: ${msg.method}` },
      };
    } catch (e) {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0', id: msg.id,
        error: { code: -32603, message: `internal error: ${e.message}` },
      };
    }
  }

  return { allow, tools, callTool, handleRpc };
}

// 默认实例：只读（现有测试与 `--mcp` 不带参数时都用它）
const DEFAULT = createServer();

function startMcpStdio(server = DEFAULT) {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const s = String(line || '').trim();
    if (!s) return;
    let msg;
    try { msg = JSON.parse(s); } catch (e) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: null,
        error: { code: -32700, message: 'parse error' },
      }) + '\n');
      return;
    }
    server.handleRpc(msg).then((out) => {
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    }).catch(() => { /* handleRpc 已兜内错误 */ });
  });
  // stdin 关闭即退出（MCP 宿主断开）
  rl.on('close', () => process.exit(0));
  console.error(`[mcp] dumate2api MCP server ready (${SERVER_INFO.name})`);
}

// -------------------- CLI 模式 --------------------

async function cliOnce(text) {
  const r = await chatOnce({ prompt: text });
  if (!r.ok) {
    console.error(`✗ ${r.error}`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(r.text + '\n');
  if (r.realModel) console.error(`[realmodel: ${r.realModel}]`);
}

async function cliRepl() {
  console.error(`dumate2api REPL（${listModels().map((m) => m.id).join(' / ')}）— Ctrl+C 退出`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  for await (const line of rl) {
    const s = String(line || '').trim();
    if (!s) continue;
    await cliOnce(s);
  }
}

async function cli(args) {
  // 管道输入：stdin 非 TTY 且有内容时拼进 prompt（git diff | cli "review this"）
  if (!process.stdin.isTTY) {
    const piped = await new Promise((resolve) => {
      const chunks = [];
      let total = 0;
      process.stdin.on('data', (c) => { total += c.length; if (total <= 4 * 1024 * 1024) chunks.push(c); });
      process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').trim()));
      process.stdin.on('error', () => resolve(''));
      // TTY 挂起时 end 不会来——3 秒兜底放行
      setTimeout(() => resolve(Buffer.concat(chunks).toString('utf8').trim()), 3000).unref();
    });
    if (piped) {
      const q = args.join(' ');
      return cliOnce(q ? `${q}\n\n<input>\n${piped}\n</input>` : piped);
    }
  }
  const q = args.join(' ').trim();
  if (q) return cliOnce(q);
  return cliRepl();
}

module.exports = {
  handleRpc: DEFAULT.handleRpc,
  chatOnce,
  statusSummary,
  listModels,
  callTool: DEFAULT.callTool,
  TOOLS,
  WRITE_CAPABILITIES,
  WRITE_TOOL_DEFS,
  TOOL_AUDIT,
  REWARD_KINDS,
  POOL_ACTIONS,
  FREEZE_MAX_MS,
  KEEPALIVE_KEYS,
  AUTO_CHECKIN_KEYS,
  ALLOW_TOKENS,
  parseAllowlist,
  createServer,
  startMcpStdio,
  cli,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv[0] === '--mcp') {
    let allow;
    try {
      allow = parseAllowlist(argv.slice(1));
    } catch (e) {
      // fail-closed：拼错/未知 token 直接退出，不静默降级成只读
      console.error(`[mcp] ${e.message}`);
      process.exit(1);
    }
    console.error(`[mcp] allowlist: ${allow.size ? [...allow].join(',') : '(只读，写工具未注册)'}`);
    startMcpStdio(createServer({ allow }));
  } else if (argv[0] === 'cli') {
    cli(argv.slice(1)).catch((e) => { console.error(e.message); process.exit(1); });
  } else {
    console.log('用法: node src/mcp-server.js --mcp [--mcp-allow=checkin,rewards,checkin-all,pool,schedule] | cli ["问题"]');
    process.exit(argv.length ? 1 : 0);
  }
}
