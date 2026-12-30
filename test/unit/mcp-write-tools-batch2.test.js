// test/unit/mcp-write-tools-batch2.test.js - MCP 写入侧第二批（P58）离线测试
//
// 锁的能力面（任务拍板 + docs/DESIGN-MCP-WRITE-2026-12-30.md §2.2/§3.3/§4.1/§5/§6）：
//   - 白名单：`checkin-all` / `pool` / `schedule` 被接受；`config`（update_config）
//     仍是未知 token（启动失败）；不带 --mcp-allow 时 tools/list 逐字不变；
//   - `checkin_all`：复用 doCheckinAll/doRewardsAll（并发 ≤4、逐条兜底），两批各写审计，
//     输出只有 id/name/ok/error，不含 cookie/uid；
//   - `pool_control`：confirm 必填、单账号（无 all）、action 白名单、freeze 钳到 24h、
//     balance 打上游并把余额写回（上游失败如实 upstream_error）；
//   - `get_schedule` 只读、`set_schedule` 拒绝一切 rate+monitor 参数、`run_keepalive` 单飞；
//   - 审计 actor='mcp'，成功与失败都留痕且不含凭证。
// 全部离线：doCheckin/doRewards、pool 的运维方法、keepalive/autotask/alerts 的
// 配置读写、dumate-web 的 quotaOverview 全部打桩，零真实上游。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');

const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('dumate-mcp-b2');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');

const ROOT = path.resolve(__dirname, '..', '..');
const mcp = require('../../src/mcp-server');
const accounts = require('../../src/accounts');
const routes = require('../../src/admin/routes/accounts');
const keepalive = require('../../src/keepalive');
const autotask = require('../../src/admin/routes/autotask');
const alertsRoute = require('../../src/admin/routes/alerts');
const poolApi = require('../../src/pool').pool;
const dumateWeb = require('../../src/dumate-web');
const balanceHist = require('../../src/balance-hist');
const rateProbe = require('../../src/dumate-rate-probe');

// 被替换的每一项都记下原值，afterEach 全部复位（模块是单例）
const ORIG = {
  getRaw: accounts.getRaw,
  load: accounts.load,
  patchInternal: accounts.patchInternal,
  doCheckin: routes.doCheckin,
  doRewards: routes.doRewards,
  doCheckinAll: routes.doCheckinAll,
  doRewardsAll: routes.doRewardsAll,
  poolFreeze: poolApi.freeze,
  poolRevive: poolApi.revive,
  poolPause: poolApi.pause,
  poolResume: poolApi.resume,
  poolStatus: poolApi.status,
  poolSetCredits: poolApi.setCredits,
  poolReenable: poolApi.reenableIfCredits,
  kaConfig: keepalive.config,
  kaPreview: keepalive.previewConfig,
  kaWrite: keepalive.writeConfigFile,
  kaRun: keepalive.runOnce,
  kaSnapshot: keepalive.snapshot,
  kaRunning: keepalive.state.running,
  atConfig: autotask.config,
  atPreview: autotask.previewConfig,
  atWrite: autotask.writeConfigFile,
  alertsConfig: alertsRoute.config,
  alertsPreview: alertsRoute.previewConfig,
  alertsSave: alertsRoute.saveConfig,
  probeLoad: rateProbe.loadConfig,
  agentFor: dumateWeb.agentFor,
  quotaOverview: dumateWeb.api.quotaOverview,
  observe: balanceHist.observe,
};
function restore() {
  accounts.getRaw = ORIG.getRaw;
  accounts.load = ORIG.load;
  accounts.patchInternal = ORIG.patchInternal;
  routes.doCheckin = ORIG.doCheckin;
  routes.doRewards = ORIG.doRewards;
  routes.doCheckinAll = ORIG.doCheckinAll;
  routes.doRewardsAll = ORIG.doRewardsAll;
  poolApi.freeze = ORIG.poolFreeze;
  poolApi.revive = ORIG.poolRevive;
  poolApi.pause = ORIG.poolPause;
  poolApi.resume = ORIG.poolResume;
  poolApi.status = ORIG.poolStatus;
  poolApi.setCredits = ORIG.poolSetCredits;
  poolApi.reenableIfCredits = ORIG.poolReenable;
  keepalive.config = ORIG.kaConfig;
  keepalive.previewConfig = ORIG.kaPreview;
  keepalive.writeConfigFile = ORIG.kaWrite;
  keepalive.runOnce = ORIG.kaRun;
  keepalive.snapshot = ORIG.kaSnapshot;
  keepalive.state.running = ORIG.kaRunning;
  autotask.config = ORIG.atConfig;
  autotask.previewConfig = ORIG.atPreview;
  autotask.writeConfigFile = ORIG.atWrite;
  alertsRoute.config = ORIG.alertsConfig;
  alertsRoute.previewConfig = ORIG.alertsPreview;
  alertsRoute.saveConfig = ORIG.alertsSave;
  rateProbe.loadConfig = ORIG.probeLoad;
  dumateWeb.agentFor = ORIG.agentFor;
  dumateWeb.api.quotaOverview = ORIG.quotaOverview;
  balanceHist.observe = ORIG.observe;
}
test.afterEach(restore);

function auditRows() {
  const p = path.join(TMP, 'admin-audit.jsonl');
  let txt = '';
  try { txt = fs.readFileSync(p, 'utf8'); } catch (e) { return []; }
  return txt.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function lastAudit(action) {
  const rows = auditRows().filter((r) => r.actor === 'mcp' && r.action === action);
  return rows[rows.length - 1] || null;
}
function callTool(srv, name, args, id = 1) {
  return srv.handleRpc({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
}
function parse(out) {
  return JSON.parse(out.result.content[0].text);
}
function serverFor(...tokens) {
  return mcp.createServer({ allow: new Set(tokens) });
}
async function toolNames(srv) {
  const list = await srv.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  return list.result.tools.map((t) => t.name);
}

// -------------------- 白名单与工具注册 --------------------

test('parseAllowlist：checkin-all/pool/schedule 被接受，config 仍是未知 token', () => {
  assert.deepStrictEqual(
    [...mcp.parseAllowlist(['--mcp-allow=checkin-all,pool,schedule'])],
    ['checkin-all', 'pool', 'schedule'],
  );
  assert.throws(() => mcp.parseAllowlist(['--mcp-allow=config']), /未知的 --mcp-allow 能力: config/);
  assert.throws(() => mcp.parseAllowlist(['--mcp-allow=checkin-all,update_config']),
    /本版可用：checkin, rewards, checkin-all, pool, schedule/);
});

test('默认只读 tools/list 逐字不变；三个 token 各注册自己的工具，互不多给', async () => {
  assert.deepStrictEqual(await toolNames(mcp.createServer()), ['chat', 'list_models', 'get_status']);
  assert.deepStrictEqual(await toolNames(serverFor('checkin-all')),
    ['chat', 'list_models', 'get_status', 'checkin_all']);
  assert.deepStrictEqual(await toolNames(serverFor('pool')),
    ['chat', 'list_models', 'get_status', 'pool_control']);
  assert.deepStrictEqual(await toolNames(serverFor('schedule')),
    ['chat', 'list_models', 'get_status', 'get_schedule', 'set_schedule', 'run_keepalive']);
  assert.deepStrictEqual(await toolNames(serverFor('checkin-all', 'pool', 'schedule')), [
    'chat', 'list_models', 'get_status',
    'checkin_all', 'pool_control', 'get_schedule', 'set_schedule', 'run_keepalive',
  ]);
  // config 刻意不实现：没有任何名为 update_config 的工具
  assert.ok(!Object.values(mcp.WRITE_TOOL_DEFS).some((d) => d.name === 'update_config'));
});

test('未启用时直接 tools/call 回 write_tool_disabled，且不执行、留审计', async () => {
  let called = 0;
  routes.doCheckinAll = async () => { called += 1; return { results: [], ok_count: 0, fail_count: 0 }; };
  poolApi.freeze = () => { called += 1; return true; };
  keepalive.runOnce = async () => { called += 1; return { ok: true }; };

  const srv = mcp.createServer();   // 只读实例
  const outs = [
    await callTool(srv, 'checkin_all', {}),
    await callTool(srv, 'pool_control', { confirm: true, action: 'freeze', account: 1, ms: 1000 }),
    await callTool(srv, 'set_schedule', { confirm: true, auto_checkin: { enabled: false } }),
    await callTool(srv, 'run_keepalive', {}),
  ];
  for (const out of outs) {
    assert.strictEqual(out.result.isError, true);
    assert.strictEqual(parse(out).error_code, 'write_tool_disabled');
  }
  assert.strictEqual(called, 0, '未启用工具不得执行');
  assert.ok(lastAudit('mcp_checkin_all').detail.startsWith('error:write_tool_disabled'));
  assert.ok(lastAudit('mcp_pool').detail.startsWith('error:write_tool_disabled'));
});

// -------------------- checkin_all --------------------

test('doCheckinAll / doRewardsAll：并发上限 4，单条 reject 不拖垮整批', async () => {
  const list = [1, 2, 3, 4, 5].map((id) => ({
    id, name: `a${id}`, nickname: `a${id}`, enabled: true,
  }));
  accounts.load = () => ({ accounts: list });

  let inFlight = 0;
  let peak = 0;
  const makeRunner = (failIds) => async (a) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1;
    if (failIds.includes(a.id)) throw new Error('boom');
    return { id: a.id, name: a.name, ok: true };
  };

  const cin = await routes.doCheckinAll({ doCheckin: makeRunner([2, 5]) });
  assert.strictEqual(cin.results.length, 5);
  assert.strictEqual(cin.ok_count, 3);
  assert.strictEqual(cin.fail_count, 2);
  assert.ok(peak <= 4, `并发不得超 4，实测峰值 ${peak}`);
  assert.deepStrictEqual(cin.results.filter((r) => !r.ok).map((r) => r.id).sort(), [2, 5]);

  const rw = await routes.doRewardsAll({
    doRewards: async (a) => ({
      id: a.id, name: a.name, ok: true,
      newbie: a.id === 3 ? { state: 'manual' } : null,
    }),
  });
  assert.strictEqual(rw.ok_count, 5);
  assert.strictEqual(rw.manual_count, 1, 'manual 单独计数，不算失败');
});

test('checkin_all：两批都跑、各写一行审计，输出只含 id/name/ok/error（无 cookie/uid）', async () => {
  const raws = {
    1: { id: 1, name: '号一', cookie: 'SECRET_COOKIE_1', uid: 'UID_SECRET_1' },
    2: { id: 2, name: '号二', cookie: 'SECRET_COOKIE_2' },
    3: { id: 3, name: '号三', cookie: 'SECRET_COOKIE_3' },
  };
  accounts.getRaw = (id) => raws[id] || null;
  let cinCalls = 0;
  let rwCalls = 0;
  routes.doCheckinAll = async () => {
    cinCalls += 1;
    return {
      ok_count: 1,
      fail_count: 1,
      results: [
        { id: 1, name: '号一', ok: true, web: { state: 'claimed' }, cookie: 'SECRET_COOKIE_1' },
        { id: 2, ok: false, error: 'boom' },
      ],
    };
  };
  routes.doRewardsAll = async () => {
    rwCalls += 1;
    return {
      ok_count: 1, fail_count: 0, manual_count: 1,
      results: [{ id: 3, name: '号三', ok: true, share: { state: 'claimed' }, newbie: { state: 'manual' }, uid: 'UID_SECRET_3' }],
    };
  };

  const out = await callTool(serverFor('checkin-all'), 'checkin_all', {});
  assert.strictEqual(cinCalls, 1);
  assert.strictEqual(rwCalls, 1);
  const body = parse(out);
  assert.strictEqual(out.result.isError, true, '有账号失败 → isError');
  assert.strictEqual(body.ok, false);
  assert.strictEqual(body.error_code, 'partial_failure', '批量部分失败给稳定码，逐条原因在 results');
  assert.deepStrictEqual(body.checkin.results[0], { id: 1, name: '号一', ok: true, error: '' });
  // 失败项没有 name 时按 id 从本地账号表解析（仍不暴露 cookie/uid）
  assert.strictEqual(body.checkin.results[1].name, '号二');
  assert.strictEqual(body.checkin.fail_count, 1);
  assert.strictEqual(body.rewards.manual_count, 1);

  const text = out.result.content[0].text;
  for (const leak of ['SECRET_COOKIE', 'UID_SECRET', '"cookie"', '"uid"', '"share"', '"web"']) {
    assert.ok(!text.includes(leak), `输出不得含 ${leak}`);
  }
  const a1 = lastAudit('mcp_checkin_all');
  const a2 = lastAudit('mcp_rewards_all');
  assert.ok(a1 && a1.detail.includes('1/2'), a1 && a1.detail);
  assert.ok(a2 && a2.detail.includes('1/1'), a2 && a2.detail);
  assert.strictEqual(a1.actor, 'mcp');
  assert.strictEqual(a2.actor, 'mcp');
});

test('checkin_all：批内异常只回 internal_error 通用文案，不泄栈', async () => {
  routes.doCheckinAll = async () => { throw new Error('STACK-SECRET'); };
  let rwCalls = 0;
  routes.doRewardsAll = async () => { rwCalls += 1; return { results: [], ok_count: 0, fail_count: 0 }; };
  const out = await callTool(serverFor('checkin-all'), 'checkin_all', {});
  assert.strictEqual(out.result.isError, true);
  assert.strictEqual(parse(out).error_code, 'internal_error');
  assert.ok(!out.result.content[0].text.includes('STACK-SECRET'));
  assert.strictEqual(rwCalls, 0, '签到批炸了就不该再跑奖励批');
});

// -------------------- pool_control --------------------

test('pool_control：缺 confirm / 非白名单 action / 非单账号都拒绝且不执行', async () => {
  let called = 0;
  poolApi.freeze = () => { called += 1; return true; };
  poolApi.revive = () => { called += 1; return true; };
  accounts.getRaw = (id) => ({ id, name: '号' });
  const srv = serverFor('pool');

  const noConfirm = await callTool(srv, 'pool_control', { action: 'freeze', account: 1, ms: 1000 });
  assert.strictEqual(parse(noConfirm).error_code, 'confirm_required');
  assert.strictEqual(noConfirm.result.isError, true);

  const badAction = await callTool(srv, 'pool_control', { confirm: true, action: 'freeze-all', account: 1 });
  assert.strictEqual(parse(badAction).error_code, 'invalid_action');

  for (const account of ['all', 0, -1, 1.5, { all: true }, null]) {
    const out = await callTool(srv, 'pool_control', { confirm: true, action: 'revive', account });
    assert.strictEqual(parse(out).error_code, 'invalid_args', JSON.stringify(account));
  }
  const allFlag = await callTool(srv, 'pool_control', { confirm: true, action: 'revive', account: 1, all: true });
  assert.strictEqual(parse(allFlag).error_code, 'invalid_args', '不提供 all 参数');
  const msOnRevive = await callTool(srv, 'pool_control', { confirm: true, action: 'revive', account: 1, ms: 1000 });
  assert.strictEqual(parse(msOnRevive).error_code, 'invalid_args');

  assert.strictEqual(called, 0, '参数不合法 / 缺 confirm 时不得执行');
  const rows = auditRows().filter((r) => r.actor === 'mcp' && r.action === 'mcp_pool');
  assert.ok(rows.some((r) => r.detail.startsWith('error:confirm_required')), '缺 confirm 要留痕');
  assert.ok(rows.some((r) => r.detail.startsWith('error:invalid_action')), '非法 action 要留痕');
  assert.strictEqual(lastAudit('mcp_pool_freeze-all'), null, '非法 action 不落按动作细分的审计');
});

test('pool_control freeze：时长钳到 24h、minutes 写法可用、返回白名单不含凭证', async () => {
  accounts.getRaw = (id) => ({ id, name: '号A', cookie: 'SECRET_COOKIE', uid: 'UID_SECRET' });
  const captured = [];
  poolApi.freeze = (id, ms, reason) => { captured.push({ id, ms, reason }); return true; };
  poolApi.status = () => ({
    state: 'cooling', cooling: true, cool_remaining_s: 86400, paused: false, disabled: false,
    credits: null, credits_total: null, last_error: 'SECRET_COOKIE', cookie: 'SECRET_COOKIE',
  });
  const srv = serverFor('pool');

  const out = await callTool(srv, 'pool_control', {
    confirm: true, action: 'freeze', account: 7, ms: 7 * 24 * 3600 * 1000, reason: '测试',
  });
  assert.strictEqual(out.result.isError, false);
  assert.strictEqual(captured[0].id, 7);
  assert.strictEqual(captured[0].ms, mcp.FREEZE_MAX_MS, '超上限必须钳到 24h');
  assert.strictEqual(captured[0].reason, '测试');
  const body = parse(out);
  assert.deepStrictEqual(body.account, { id: 7, name: '号A' });
  assert.strictEqual(body.state.state, 'cooling');
  assert.ok(!out.result.content[0].text.includes('SECRET_COOKIE'));
  assert.ok(!out.result.content[0].text.includes('UID_SECRET'));

  await callTool(srv, 'pool_control', { confirm: true, action: 'freeze', account: 7, minutes: 30 });
  assert.strictEqual(captured[1].ms, 30 * 60000);

  const noDuration = await callTool(srv, 'pool_control', { confirm: true, action: 'freeze', account: 7 });
  assert.strictEqual(parse(noDuration).error_code, 'invalid_args');
  const zero = await callTool(srv, 'pool_control', { confirm: true, action: 'freeze', account: 7, ms: 0 });
  assert.strictEqual(parse(zero).error_code, 'invalid_args');

  const okRow = auditRows().find((r) => r.action === 'mcp_pool_freeze' && r.detail.startsWith('ok '));
  assert.ok(okRow, '成功的 freeze 要留审计');
  assert.strictEqual(okRow.target, '号A');
  assert.ok(okRow.detail.includes('clamped'), okRow.detail);
});

test('pool_control revive/pause/resume 调对应方法；unknown_account 如实回错误', async () => {
  accounts.getRaw = (id) => (id === 5 ? { id: 5, name: '号五' } : null);
  const calls = [];
  poolApi.revive = (id) => { calls.push(['revive', id]); return true; };
  poolApi.pause = (id) => { calls.push(['pause', id]); return true; };
  poolApi.resume = (id) => { calls.push(['resume', id]); return true; };
  poolApi.status = () => ({ state: 'healthy', cooling: false, cool_remaining_s: 0, paused: false, disabled: false, credits: 1, credits_total: 2 });
  const srv = serverFor('pool');

  for (const action of ['revive', 'pause', 'resume']) {
    const out = await callTool(srv, 'pool_control', { confirm: true, action, account: 5 });
    assert.strictEqual(out.result.isError, false);
    assert.strictEqual(parse(out).action, action);
  }
  assert.deepStrictEqual(calls, [['revive', 5], ['pause', 5], ['resume', 5]]);

  const unknown = await callTool(srv, 'pool_control', { confirm: true, action: 'revive', account: 99 });
  assert.strictEqual(unknown.result.isError, true);
  assert.strictEqual(parse(unknown).error_code, 'unknown_account');
  assert.ok(lastAudit('mcp_pool_revive').detail.startsWith('error:unknown_account'));
});

test('pool_control balance：上游成功写回余额；上游失败回 upstream_error（不打真上游）', async () => {
  accounts.getRaw = (id) => ({ id, name: '号B', cookie: 'SECRET_COOKIE' });
  const writes = [];
  poolApi.setCredits = (id, left, total) => { writes.push(['credits', id, left, total]); return true; };
  poolApi.reenableIfCredits = () => ({ unfrozen: true });
  poolApi.status = () => ({ state: 'healthy', cooling: false, cool_remaining_s: 0, paused: false, disabled: false, credits: 500, credits_total: 1000 });
  accounts.patchInternal = (id, patch) => { writes.push(['patch', id, patch]); };
  balanceHist.observe = () => { writes.push(['observe']); };
  dumateWeb.agentFor = () => null;
  dumateWeb.api.quotaOverview = async () => ({ ok: true, left: 500, total: 1000, used: 500 });
  const srv = serverFor('pool');

  const out = await callTool(srv, 'pool_control', { confirm: true, action: 'balance', account: 9 });
  assert.strictEqual(out.result.isError, false);
  const body = parse(out);
  assert.deepStrictEqual(body.balance, { left: 500, total: 1000, unfrozen: true });
  assert.ok(writes.some((w) => w[0] === 'credits' && w[2] === 500), '余额必须写回池');
  assert.ok(writes.some((w) => w[0] === 'patch'), '余额必须回写账号记录');
  assert.ok(!out.result.content[0].text.includes('SECRET_COOKIE'));

  dumateWeb.api.quotaOverview = async () => ({ ok: false, error: '登录态已失效' });
  const failed = await callTool(srv, 'pool_control', { confirm: true, action: 'balance', account: 9 });
  assert.strictEqual(failed.result.isError, true);
  assert.strictEqual(parse(failed).error_code, 'upstream_error');
  assert.ok(lastAudit('mcp_pool_balance').detail.startsWith('error:upstream_error'));
});

// -------------------- schedule --------------------

function stubScheduleConfigs() {
  keepalive.config = () => ({
    enabled: true, hour: 22, minute: 30, jitter_minutes: 30, warn_hours: 24,
    sem_cap: 3, per_account_delay_ms: 2000, balance_threshold: 0, checkin: true,
  });
  autotask.config = () => ({ enabled: true, hour: 9, minute: 17, rewards: false });
  alertsRoute.config = () => ({ minUsable: 1, taskFailStreak: 2, windowMs: 3600000 });
  rateProbe.loadConfig = () => ({ enabled: false, intervalDays: 7, hour: 3, minute: 0 });
}

test('get_schedule：读四类落盘配置，倍率监控只读；成功不写审计', async () => {
  stubScheduleConfigs();
  const out = await callTool(serverFor('schedule'), 'get_schedule', {});
  assert.strictEqual(out.result.isError, false);
  const body = parse(out);
  assert.strictEqual(body.keepalive.hour, 22);
  assert.strictEqual(body.auto_checkin.minute, 17);
  assert.strictEqual(body.alerts.minUsable, 1);
  assert.deepStrictEqual(body.rate_monitor,
    { enabled: false, interval_days: 7, hour: 3, minute: 0, read_only: true });
  assert.ok(typeof body.note === 'string' && body.note.includes('dumate-rate-monitor'));
  const okRows = auditRows().filter((r) => r.action === 'mcp_get_schedule' && r.detail.startsWith('ok'));
  assert.strictEqual(okRows.length, 0, '只读成功不写审计');
});

test('set_schedule：任何 rate+monitor 参数一律 rate_monitor_not_allowed，且不写盘', async () => {
  stubScheduleConfigs();
  let wrote = 0;
  keepalive.writeConfigFile = () => { wrote += 1; return {}; };
  autotask.writeConfigFile = () => { wrote += 1; return {}; };
  alertsRoute.saveConfig = () => { wrote += 1; return {}; };
  const srv = serverFor('schedule');

  const cases = [
    { confirm: true, rate_monitor: { enabled: true } },
    { confirm: true, 'dumate-rate-monitor': { enabled: true } },
    { confirm: true, dumate_rate_monitor: {} },
    { confirm: true, rateMonitorEnabled: true },
    { confirm: true, keepalive: { enabled: false }, dumate_rate_monitor_enabled: true },
    { confirm: true, alerts: { rateMonitorThreshold: 1 } },
  ];
  for (const args of cases) {
    const out = await callTool(srv, 'set_schedule', args);
    assert.strictEqual(out.result.isError, true, JSON.stringify(args));
    assert.strictEqual(parse(out).error_code, 'rate_monitor_not_allowed', JSON.stringify(args));
  }
  assert.strictEqual(wrote, 0, '拒绝倍率监控时不得写任何配置');
  assert.ok(lastAudit('mcp_set_schedule').detail.startsWith('error:rate_monitor_not_allowed'));

  // 告警里的 rateDrift 阈值不是计费排程（它只读本地缓存），允许设置
  alertsRoute.previewConfig = (p) => p;
  alertsRoute.saveConfig = (p) => { wrote += 1; return p; };
  const drift = await callTool(srv, 'set_schedule', { confirm: true, alerts: { rateDriftEnabled: 1 } });
  assert.strictEqual(parse(drift).ok, true);
  assert.strictEqual(wrote, 1);
});

test('set_schedule：三节分别校验、任一非法一条也不写；合法时三节都写并留审计', async () => {
  stubScheduleConfigs();
  keepalive.previewConfig = (p, base) => {
    if (p.hour !== undefined && (p.hour < 0 || p.hour > 23)) throw new Error('hour 需为 0-23 的整数');
    return { ...base, ...p };
  };
  autotask.previewConfig = (p, base) => ({ ...base, ...p });
  alertsRoute.previewConfig = (p) => {
    if (p.minUsable !== undefined && p.minUsable < 0) throw new Error('minUsable 必须是非负数字');
    return p;
  };
  const wrote = [];
  keepalive.writeConfigFile = (p) => { wrote.push(['keepalive', p]); return {}; };
  autotask.writeConfigFile = (p) => { wrote.push(['auto_checkin', p]); return {}; };
  alertsRoute.saveConfig = (p) => { wrote.push(['alerts', p]); return {}; };
  const srv = serverFor('schedule');

  const unknownKey = await callTool(srv, 'set_schedule', { confirm: true, keepalive: { bogus: 1 } });
  assert.strictEqual(parse(unknownKey).error_code, 'invalid_args');
  const badValue = await callTool(srv, 'set_schedule', {
    confirm: true, keepalive: { hour: 99 }, auto_checkin: { enabled: true },
  });
  assert.strictEqual(parse(badValue).error_code, 'invalid_args');
  const nothing = await callTool(srv, 'set_schedule', { confirm: true });
  assert.strictEqual(parse(nothing).error_code, 'invalid_args');
  assert.strictEqual(wrote.length, 0, '任一非法时不得部分写盘');

  const ok = await callTool(srv, 'set_schedule', {
    confirm: true, keepalive: { hour: 23 }, auto_checkin: { enabled: true }, alerts: { minUsable: 2 },
  });
  assert.strictEqual(ok.result.isError, false);
  assert.deepStrictEqual(parse(ok).applied, ['keepalive', 'auto_checkin', 'alerts']);
  assert.deepStrictEqual(wrote.map((w) => w[0]), ['keepalive', 'auto_checkin', 'alerts']);
  const row = lastAudit('mcp_set_schedule');
  assert.ok(row.detail.startsWith('ok '), row.detail);
  assert.ok(row.detail.includes('keepalive'));
});

test('run_keepalive：已在跑时如实 skipped 不触发；空闲时触发一次', async () => {
  let calls = 0;
  keepalive.runOnce = async () => { calls += 1; return { ok: true }; };
  keepalive.snapshot = () => ({
    enabled: true, running: keepalive.state.running, next_run_at: 123, last_run_at: 100,
  });
  const srv = serverFor('schedule');

  keepalive.state.running = true;
  let out = await callTool(srv, 'run_keepalive', {});
  let body = parse(out);
  assert.strictEqual(body.started, false);
  assert.strictEqual(body.skipped, 'already_running');
  assert.strictEqual(calls, 0);

  keepalive.state.running = false;
  out = await callTool(srv, 'run_keepalive', {});
  body = parse(out);
  assert.strictEqual(out.result.isError, false);
  assert.strictEqual(body.started, true);
  assert.strictEqual(calls, 1);
  const row = lastAudit('mcp_run_keepalive');
  assert.ok(row.detail.includes('started'), row.detail);
});

// -------------------- 子进程（stdio 冒烟 / 启动失败） --------------------

function startMcp(args) {
  const child = spawn(process.execPath, [path.join(ROOT, 'src/mcp-server.js'), ...args], {
    cwd: ROOT,
    env: { ...process.env, DUMATE_ADMIN_DATA: TMP, DUMATE_POOL_STATE: path.join(TMP, 'pool-state.json') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const pending = [];
  const waiters = [];
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (l) => {
    let msg;
    try { msg = JSON.parse(l); } catch (e) { return; }
    if (waiters.length) waiters.shift()(msg); else pending.push(msg);
  });
  const exit = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return {
    child,
    exit,
    get stderr() { return stderr; },
    send(msg) { child.stdin.write(JSON.stringify(msg) + '\n'); },
    next(timeoutMs = 8000) {
      if (pending.length) return Promise.resolve(pending.shift());
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`等待 MCP 响应超时；stderr=${stderr}`)), timeoutMs);
        waiters.push((m) => { clearTimeout(t); resolve(m); });
      });
    },
  };
}

test('子进程：--mcp-allow=checkin-all,pool,schedule 注册全部工具并可零上游调用', async () => {
  const s = startMcp(['--mcp', '--mcp-allow=checkin-all,pool,schedule']);
  try {
    s.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test-host' } } });
    await s.next();
    s.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const list = await s.next();
    assert.deepStrictEqual(list.result.tools.map((t) => t.name), [
      'chat', 'list_models', 'get_status',
      'checkin_all', 'pool_control', 'get_schedule', 'set_schedule', 'run_keepalive',
    ]);

    // 空库：checkin_all 两批都 0 号，零上游
    s.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'checkin_all', arguments: {} } });
    const cin = await s.next();
    const cinBody = JSON.parse(cin.result.content[0].text);
    assert.strictEqual(cinBody.checkin.total, 0);
    assert.strictEqual(cinBody.rewards.total, 0);

    // 未知账号：pool_control 回 unknown_account，零上游
    s.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'pool_control', arguments: { confirm: true, action: 'revive', account: 999 } } });
    const poolOut = await s.next();
    assert.strictEqual(JSON.parse(poolOut.result.content[0].text).error_code, 'unknown_account');

    // get_schedule 读空库默认值（零上游）
    s.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_schedule', arguments: {} } });
    const sched = await s.next();
    const schedBody = JSON.parse(sched.result.content[0].text);
    assert.strictEqual(sched.result.isError, false);
    assert.strictEqual(schedBody.rate_monitor.read_only, true);
  } finally {
    s.child.stdin.end();
  }
  const { code } = await s.exit;
  assert.strictEqual(code, 0, `stderr=${s.stderr}`);
});

test('子进程：config token 启动失败（update_config 不实现）', async () => {
  const s = startMcp(['--mcp', '--mcp-allow=config']);
  s.child.stdin.end();
  const { code } = await s.exit;
  assert.strictEqual(code, 1);
  assert.ok(/未知的 --mcp-allow 能力: config/.test(s.stderr), s.stderr);
  assert.ok(s.stderr.includes('checkin, rewards, checkin-all, pool, schedule'), s.stderr);
});
