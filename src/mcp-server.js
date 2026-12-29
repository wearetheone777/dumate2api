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
//   node src/mcp-server.js cli "问题"                               单次问答（可接管道）
//   node src/mcp-server.js cli                                      交互式 REPL
//
// 写工具权限（P54，2026-12-30；设计稿 docs/DESIGN-MCP-WRITE-2026-12-30.md）：
//   默认**只读**——不带 --mcp-allow 时 tools/list 与历史逐字一致，写工具**根本不注册**。
//   授权只认启动参数 --mcp-allow（不读环境变量；未知/拼错 token 启动即失败，避免
//   「以为开了其实没开」）。写工具成功与失败都落 data/admin-audit.jsonl
//   （actor='mcp'、action='mcp_*'），管理端既有审计页即可回看，不新增读接口。
//   返回值只给白名单字段——不透传上游原始对象，凭证/uid/cookie 永不出现。
const readline = require('readline');
const pool = require('./web-pool');
const modelmap = require('./modelmap');
const { resolveMaxTokens } = require('./budget');

const SERVER_INFO = { name: 'dumate2api-mcp', version: '1.1.0' };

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
// token 是**能力名**，不是工具名：一个 token 对应一组工具（目前一组一个），
// 后续加同能力工具也要同步改这张表（`test/unit/mcp-write-tools.test.js` 锁）。
// 本版只认 checkin / rewards；pool / config / schedule 等仍在 BACKLOG 候选，
// 传进来会被当作未知 token 启动失败——这就是 fail-closed。
const WRITE_CAPABILITIES = Object.freeze({
  checkin: { token: 'checkin', tool: 'checkin', audit: 'mcp_checkin' },
  rewards: { token: 'rewards', tool: 'claim_rewards', audit: 'mcp_rewards' },
});
const ALLOW_TOKENS = Object.keys(WRITE_CAPABILITIES);
// 与 src/dumate-rewards.js 的 KINDS 同源；单测断言两者一致（防两份清单漂移）。
const REWARD_KINDS = ['share', 'newbie'];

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
  const cap = WRITE_CAPABILITIES.checkin;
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
  const cap = WRITE_CAPABILITIES.rewards;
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

// 写工具声明（按 --mcp-allow 选通，默认不注册）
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
  rewards: {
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
};

function capabilityOfTool(name) {
  return Object.values(WRITE_CAPABILITIES).find((c) => c.tool === name) || null;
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
    ALLOW_TOKENS.filter((t) => allow.has(t)).map((t) => WRITE_TOOL_DEFS[t]),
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
        writeAudit(ctx, cap, name, false, 'write_tool_disabled', '', undefined);
        return jsonResult({
          ok: false,
          error: `写工具 ${name} 未启用：启动参数 --mcp-allow 未包含 ${cap.token}`,
          error_code: 'write_tool_disabled',
        }, true);
      }
      return cap.tool === 'checkin' ? callCheckin(args, ctx) : callClaimRewards(args, ctx);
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
  REWARD_KINDS,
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
    console.log('用法: node src/mcp-server.js --mcp [--mcp-allow=checkin,rewards] | cli ["问题"]');
    process.exit(argv.length ? 1 : 0);
  }
}
