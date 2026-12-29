// test/unit/mcp-write-tools.test.js - MCP 写入侧第一批（P54）离线测试
//
// 锁的能力面（设计稿 docs/DESIGN-MCP-WRITE-2026-12-30.md §6）：
//   - --mcp-allow 解析：默认空、合法 token、未知 token 抛错、重复/空白容错；
//   - 默认只读：tools/list 仍是三只读工具，直接 tools/call 写工具回
//     write_tool_disabled，且**不加载**管理端写依赖（子进程验证 require 闭包）；
//   - checkin：成功/已签/unknown_account/invalid_args/上游 410105；
//   - claim_rewards：成功/manual 不算失败/invalid_kinds/unknown_account；
//   - get_status 补了非敏感 id，且仍无 cookie/uid；
//   - 审计：成功与失败都落 admin-audit.jsonl（actor='mcp'），detail 不含凭证；
//   - 子进程 stdio 冒烟：initialize → tools/list → tools/call，未知 token 启动失败。
// 全部离线：doCheckin / doRewards / accounts.getRaw 打桩，零真实上游。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');

const { tmpDir } = require('../helpers/tmpdir');
const TMP = tmpDir('dumate-mcp-write');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');

const ROOT = path.resolve(__dirname, '..', '..');
const mcp = require('../../src/mcp-server');
const pool = require('../../src/web-pool');
const accounts = require('../../src/accounts');
const routes = require('../../src/admin/routes/accounts');
const rewards = require('../../src/dumate-rewards');

const ORIG = {
  getRaw: accounts.getRaw,
  doCheckin: routes.doCheckin,
  doRewards: routes.doRewards,
  snapshot: pool.snapshot,
};
function restore() {
  accounts.getRaw = ORIG.getRaw;
  routes.doCheckin = ORIG.doCheckin;
  routes.doRewards = ORIG.doRewards;
  pool.snapshot = ORIG.snapshot;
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

function checkinServer() {
  return mcp.createServer({ allow: mcp.parseAllowlist(['--mcp-allow=checkin']) });
}
function rewardsServer() {
  return mcp.createServer({ allow: mcp.parseAllowlist(['--mcp-allow=rewards']) });
}

// -------------------- allowlist 解析 --------------------

test('parseAllowlist：默认只读、合法 token、重复/空白容错、显式空值只读', () => {
  assert.strictEqual(mcp.parseAllowlist([]).size, 0);
  assert.strictEqual(mcp.parseAllowlist(['--mcp']).size, 0, '非 --mcp-* 参数被忽略');
  assert.deepStrictEqual([...mcp.parseAllowlist(['--mcp-allow=checkin,rewards'])], ['checkin', 'rewards']);
  assert.deepStrictEqual([...mcp.parseAllowlist(['--mcp-allow', 'checkin'])], ['checkin'], '空格分隔写法');
  assert.deepStrictEqual(
    [...mcp.parseAllowlist(['--mcp-allow= checkin , rewards '])],
    ['checkin', 'rewards'],
    '空白与逗号容错',
  );
  assert.strictEqual(mcp.parseAllowlist(['--mcp-allow=checkin', '--mcp-allow=checkin']).size, 1, '重复合并');
  assert.strictEqual(mcp.parseAllowlist(['--mcp-allow=']).size, 0, '显式空值 = 只读');
});

test('parseAllowlist：未知 token / 缺值 / 未知 --mcp-* 参数都抛错（fail-closed）', () => {
  // config（update_config）是**刻意不实现**的候选：每版都必须仍是未知 token
  assert.throws(() => mcp.parseAllowlist(['--mcp-allow=config']), /未知的 --mcp-allow 能力: config/);
  assert.throws(() => mcp.parseAllowlist(['--mcp-allow=checkin,nope']),
    /本版可用：checkin, rewards, checkin-all, pool, schedule/);
  assert.throws(() => mcp.parseAllowlist(['--mcp-allow']), /缺少值/);
  assert.throws(() => mcp.parseAllowlist(['--mcp-alow=checkin']), /未知启动参数 --mcp-alow/);
});

test('allow token 表与本版实现一致；奖励 kinds 与 dumate-rewards.KINDS 同源', () => {
  assert.deepStrictEqual([...mcp.ALLOW_TOKENS], ['checkin', 'rewards', 'checkin-all', 'pool', 'schedule']);
  assert.deepStrictEqual(
    Object.values(mcp.WRITE_CAPABILITIES).flatMap((c) => c.tools),
    ['checkin', 'claim_rewards', 'checkin_all', 'pool_control', 'get_schedule', 'set_schedule', 'run_keepalive'],
  );
  // 单一来源守卫：schema enum 不能与上游实现漂移
  assert.deepStrictEqual(
    mcp.WRITE_TOOL_DEFS.claim_rewards.inputSchema.properties.kinds.items.enum,
    rewards.KINDS,
  );
  assert.deepStrictEqual(mcp.REWARD_KINDS, rewards.KINDS);
});

// -------------------- 默认只读 --------------------

test('默认只读：tools/list 仍三项；直接调写工具回 write_tool_disabled 并落审计', async () => {
  const list = await mcp.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepStrictEqual(list.result.tools.map((t) => t.name), ['chat', 'list_models', 'get_status']);

  // 打桩确保「未启用」路径根本不会走到 doCheckin
  let called = 0;
  accounts.getRaw = () => ({ id: 1, name: 'x', cookie: 'SECRET_COOKIE' });
  routes.doCheckin = async () => { called += 1; return { ok: true }; };

  const out = await callTool(mcp, 'checkin', { account: 1 });
  assert.strictEqual(out.result.isError, true);
  const body = parse(out);
  assert.strictEqual(body.ok, false);
  assert.strictEqual(body.error_code, 'write_tool_disabled');
  assert.strictEqual(called, 0, '未启用的写工具不得执行');
  assert.ok(!out.result.content[0].text.includes('SECRET_COOKIE'));

  const row = lastAudit('mcp_checkin');
  assert.ok(row, '未授权调用也要留审计');
  assert.ok(row.detail.startsWith('error:write_tool_disabled'), row.detail);
});

test('启用 checkin 后 tools/list 才出现；启用 rewards 后才有 claim_rewards', async () => {
  const onlyCheckin = await checkinServer().handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepStrictEqual(
    onlyCheckin.result.tools.map((t) => t.name),
    ['chat', 'list_models', 'get_status', 'checkin'],
  );
  const both = await mcp.createServer({ allow: mcp.parseAllowlist(['--mcp-allow=checkin,rewards']) })
    .handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepStrictEqual(
    both.result.tools.map((t) => t.name),
    ['chat', 'list_models', 'get_status', 'checkin', 'claim_rewards'],
  );
});

// -------------------- checkin --------------------

test('checkin：成功返回白名单字段，不透传 info/上游对象，审计记 ok', async () => {
  accounts.getRaw = (id) => ({ id, name: '测试号', cookie: 'SECRET_COOKIE', uid: 'UID-SECRET' });
  routes.doCheckin = async () => ({
    id: 1, name: '测试号', ok: true, already: false,
    web: { end: 'web', state: 'claimed', points: 500, error: '', info: { cookie: 'SECRET_COOKIE' } },
    pc: { end: 'pc', state: 'done', points: null, error: '', info: { raw: 'UPSTREAM-RAW' } },
    error: '', error_code: null, points_delta: 500,
    info: { cookie: 'SECRET_COOKIE', nested: 'UPSTREAM-RAW' },
  });
  const out = await callTool(checkinServer(), 'checkin', { account: 1 });
  assert.strictEqual(out.result.isError, false);
  const body = parse(out);
  assert.deepStrictEqual(
    Object.keys(body).sort(),
    ['account', 'already', 'error', 'error_code', 'ok', 'pc', 'points_delta', 'web'],
  );
  assert.deepStrictEqual(body.account, { id: 1, name: '测试号' });
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.already, false);
  assert.deepStrictEqual(body.web, { result: 'claimed', points: 500, error: '' }, 'done→already、claimed 原样');
  assert.deepStrictEqual(body.pc, { result: 'already', points: null, error: '' });
  assert.strictEqual(body.points_delta, 500);
  assert.strictEqual(body.error_code, null);

  const text = out.result.content[0].text;
  for (const secret of ['SECRET_COOKIE', 'UID-SECRET', 'UPSTREAM-RAW', '"info"']) {
    assert.ok(!text.includes(secret), `输出不得含 ${secret}`);
  }

  const row = lastAudit('mcp_checkin');
  assert.ok(row.detail.startsWith('ok '), row.detail);
  assert.strictEqual(row.target, '测试号');
  assert.ok(row.detail.includes('web=claimed'));
  assert.ok(row.detail.includes('pc=already'));
  for (const secret of ['SECRET_COOKIE', 'UID-SECRET']) assert.ok(!row.detail.includes(secret));
});

test('checkin：已签（两端 done）如实 already=true，points_delta=null 不编 0', async () => {
  accounts.getRaw = (id) => ({ id, name: '已签号' });
  routes.doCheckin = async () => ({
    ok: true, already: true,
    web: { state: 'done', points: null, error: '' },
    pc: { state: 'done', points: null, error: '' },
    error: '', error_code: null, points_delta: null,
  });
  const out = await callTool(checkinServer(), 'checkin', { account: 2 });
  const body = parse(out);
  assert.strictEqual(out.result.isError, false);
  assert.strictEqual(body.already, true);
  assert.strictEqual(body.points_delta, null);
});

test('checkin：unknown_account / invalid_args 都回错误码并落审计，不触发上游', async () => {
  accounts.getRaw = () => null;
  let called = 0;
  routes.doCheckin = async () => { called += 1; return { ok: true }; };

  const unknown = await callTool(checkinServer(), 'checkin', { account: 42 });
  assert.strictEqual(unknown.result.isError, true);
  assert.strictEqual(parse(unknown).error_code, 'unknown_account');
  assert.strictEqual(called, 0);
  assert.ok(lastAudit('mcp_checkin').detail.startsWith('error:unknown_account'));

  const srv = checkinServer();
  for (const args of [{ account: 0 }, { account: -3 }, { account: '1' }, { account: 1.5 }, {}, { account: 1, extra: true }]) {
    const out = await callTool(srv, 'checkin', args);
    assert.strictEqual(out.result.isError, true, `应拒绝 ${JSON.stringify(args)}`);
    assert.strictEqual(parse(out).error_code, 'invalid_args', JSON.stringify(args));
  }
  const notObject = await srv.handleRpc({
    jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'checkin', arguments: [] },
  });
  assert.strictEqual(parse(notObject).error_code, 'invalid_args');
  assert.strictEqual(called, 0, '参数不合法时不得打上游');
});

test('checkin：上游失败带业务码 410105（isError + error_code + 审计 upstream_410105）', async () => {
  accounts.getRaw = (id) => ({ id, name: '闸门号' });
  routes.doCheckin = async () => ({
    ok: false, already: false,
    web: { state: 'failed', points: null, error: '您当前版本无法参加此活动；上游业务码 410105', error_code: 410105, info: { raw: 'x' } },
    pc: { state: 'failed', points: null, error: '您当前版本无法参加此活动；上游业务码 410105', error_code: 410105 },
    error: '您当前版本无法参加此活动；上游业务码 410105',
    error_code: 410105,
    points_delta: null,
    info: { raw: 'x' },
  });
  const out = await callTool(checkinServer(), 'checkin', { account: 3 });
  assert.strictEqual(out.result.isError, true);
  const body = parse(out);
  assert.strictEqual(body.ok, false);
  assert.strictEqual(body.error_code, 410105);
  assert.strictEqual(body.error, '您当前版本无法参加此活动；上游业务码 410105');
  assert.strictEqual(body.web.result, 'failed');
  assert.strictEqual(body.points_delta, null);
  assert.ok(!out.result.content[0].text.includes('"info"'));
  const row = lastAudit('mcp_checkin');
  assert.ok(row.detail.startsWith('error:upstream_410105'), row.detail);
  assert.strictEqual(row.target, '闸门号');
});

test('checkin：doCheckin 抛错时只回 internal_error 通用文案，细节不进入返回体', async () => {
  accounts.getRaw = (id) => ({ id, name: '炸号' });
  routes.doCheckin = async () => { throw new Error('STACK-DETAIL-SECRET'); };
  const out = await callTool(checkinServer(), 'checkin', { account: 4 });
  assert.strictEqual(out.result.isError, true);
  const body = parse(out);
  assert.strictEqual(body.error_code, 'internal_error');
  assert.ok(!out.result.content[0].text.includes('STACK-DETAIL-SECRET'));
  assert.ok(lastAudit('mcp_checkin').detail.startsWith('error:internal_error'));
});

// -------------------- claim_rewards --------------------

test('claim_rewards：成功含 share/newbie 白名单字段，manual 不算失败，不透传原始对象', async () => {
  accounts.getRaw = (id) => ({ id, name: '奖励号', cookie: 'SECRET_COOKIE' });
  let capturedKinds;
  routes.doRewards = async (acc, kinds) => {
    capturedKinds = kinds;
    return {
      id: acc.id, name: '奖励号', ok: true, error: '',
      share: {
        kind: 'share', state: 'claimed', points: 10, reward_count: 1,
        points_confirmed: true, error: '', note: '内部备注', raw: 'UPSTREAM-RAW',
      },
      newbie: {
        kind: 'newbie', state: 'manual', points: null, points_confirmed: false,
        stage_before: 'not_started', stage_after: 'not_started',
        error: '需用户在客户端完成新手引导的偏好选择后再领取',
        note: '请在客户端选完偏好',
      },
    };
  };
  const out = await callTool(rewardsServer(), 'claim_rewards', { account: 5 });
  assert.strictEqual(out.result.isError, false, 'manual 不算失败');
  const body = parse(out);
  assert.deepStrictEqual(Object.keys(body).sort(), ['account', 'error', 'newbie', 'ok', 'share']);
  assert.strictEqual(body.ok, true);
  assert.deepStrictEqual(body.account, { id: 5, name: '奖励号' });
  assert.deepStrictEqual(body.share, { state: 'claimed', points: 10, points_confirmed: true, error: '' });
  assert.deepStrictEqual(body.newbie, {
    state: 'manual',
    points: null,
    points_confirmed: false,
    error: '需用户在客户端完成新手引导的偏好选择后再领取',
    note: '请在客户端选完偏好',
  });
  assert.strictEqual(typeof capturedKinds, 'undefined', '缺省 kinds 原样透传（由 doRewards 取两类）');
  const text = out.result.content[0].text;
  for (const leak of ['SECRET_COOKIE', 'UPSTREAM-RAW', 'reward_count', 'stage_before', 'kind']) {
    assert.ok(!text.includes(leak), `输出不得含 ${leak}`);
  }
  const row = lastAudit('mcp_rewards');
  assert.ok(row.detail.startsWith('ok '), row.detail);
  assert.ok(row.detail.includes('share=claimed'));
  assert.ok(row.detail.includes('newbie=manual'));
});

test('claim_rewards：kinds 白名单校验（invalid_kinds 不打上游）、指定单类时另一类为 null', async () => {
  accounts.getRaw = (id) => ({ id, name: '奖励号' });
  let called = 0;
  let capturedKinds;
  routes.doRewards = async (acc, kinds) => {
    called += 1;
    capturedKinds = kinds;
    return { id: acc.id, name: '奖励号', ok: true, error: '', share: { state: 'done', points: 0, points_confirmed: false, error: '' } };
  };
  const srv = rewardsServer();
  for (const kinds of [['draw'], ['share', 'nope'], [1], [], 'share']) {
    const out = await callTool(srv, 'claim_rewards', { account: 1, kinds });
    assert.strictEqual(out.result.isError, true, JSON.stringify(kinds));
    assert.strictEqual(parse(out).error_code, 'invalid_kinds', JSON.stringify(kinds));
  }
  assert.strictEqual(called, 0, '非法 kinds 不得打上游');
  assert.ok(lastAudit('mcp_rewards').detail.startsWith('error:invalid_kinds'));

  const out = await callTool(srv, 'claim_rewards', { account: 1, kinds: ['share'] });
  assert.strictEqual(out.result.isError, false);
  assert.deepStrictEqual(capturedKinds, ['share']);
  assert.strictEqual(parse(out).newbie, null, '未请求的种类如实 null');
});

test('claim_rewards：unknown_account / invalid_args 回错误码并落审计', async () => {
  accounts.getRaw = () => null;
  let called = 0;
  routes.doRewards = async () => { called += 1; return { ok: true }; };

  const unknown = await callTool(rewardsServer(), 'claim_rewards', { account: 77 });
  assert.strictEqual(unknown.result.isError, true);
  assert.strictEqual(parse(unknown).error_code, 'unknown_account');
  assert.strictEqual(parse(unknown).share, null);
  assert.strictEqual(called, 0);
  assert.ok(lastAudit('mcp_rewards').detail.startsWith('error:unknown_account'));

  const bad = await callTool(rewardsServer(), 'claim_rewards', { account: 1, confirm: true });
  assert.strictEqual(parse(bad).error_code, 'invalid_args');
});

test('claim_rewards：上游失败 ok=false + upstream_error，仍带两端状态', async () => {
  accounts.getRaw = (id) => ({ id, name: '失败号' });
  routes.doRewards = async () => ({
    id: 1, name: '失败号', ok: false, error: '网络错误',
    share: { state: 'failed', points: null, points_confirmed: false, error: '网络错误' },
    newbie: { state: 'done', points: null, points_confirmed: false, error: '', note: '今日已领' },
  });
  const out = await callTool(rewardsServer(), 'claim_rewards', { account: 1 });
  assert.strictEqual(out.result.isError, true);
  const body = parse(out);
  assert.strictEqual(body.ok, false);
  assert.strictEqual(body.error_code, 'upstream_error');
  assert.strictEqual(body.share.state, 'failed');
  assert.strictEqual(body.newbie.state, 'done');
  assert.ok(lastAudit('mcp_rewards').detail.startsWith('error:upstream_error'));
});

// -------------------- get_status --------------------

test('get_status：accounts[] 带非敏感 id，仍不含 cookie/uid', async () => {
  pool.snapshot = () => [{
    id: 7, name: '状态号', enabled: true, state: 'healthy', cooling: false,
    cool_remaining_s: 0, token_expire_at: null, ok_count: 3, fail_count: 1,
    // 池快照里本来还有这些字段，输出侧必须按白名单裁掉
    nickname: 'nick', cookie: 'SECRET_COOKIE', uid: 'UID-SECRET',
  }];
  const out = await mcp.handleRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_status', arguments: {} },
  });
  const body = parse(out);
  assert.strictEqual(body.accounts[0].id, 7);
  assert.deepStrictEqual(
    Object.keys(body.accounts[0]).sort(),
    ['cooldown_remaining_s', 'cooling', 'enabled', 'fail_count', 'id', 'name', 'ok_count', 'state', 'token_expires_in_s'].sort(),
  );
  assert.ok(!out.result.content[0].text.includes('SECRET_COOKIE'));
  assert.ok(!out.result.content[0].text.includes('UID-SECRET'));
});

// -------------------- 子进程（stdio 冒烟 / 启动失败 / 只读依赖闭包） --------------------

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

test('子进程：--mcp-allow 注册写工具，initialize→tools/list→tools/call 全通（零上游）', async () => {
  const s = startMcp(['--mcp', '--mcp-allow=checkin,rewards']);
  try {
    s.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test-host' } } });
    const init = await s.next();
    assert.strictEqual(init.id, 1);
    assert.strictEqual(init.result.serverInfo.name, 'dumate2api-mcp');

    s.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const list = await s.next();
    assert.deepStrictEqual(
      list.result.tools.map((t) => t.name),
      ['chat', 'list_models', 'get_status', 'checkin', 'claim_rewards'],
    );

    s.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'checkin', arguments: { account: 999 } } });
    const call = await s.next();
    assert.strictEqual(call.result.isError, true);
    assert.strictEqual(JSON.parse(call.result.content[0].text).error_code, 'unknown_account');
  } finally {
    s.child.stdin.end();
  }
  const { code } = await s.exit;
  assert.strictEqual(code, 0, `stderr=${s.stderr}`);
});

test('子进程：未知 / 未实现 token（config）启动即失败（非零退出并写明可用 token）', async () => {
  for (const bad of ['--mcp-allow=config', '--mcp-allow=checkin,config', '--mcp-allow']) {
    const s = startMcp(['--mcp', bad]);
    s.child.stdin.end();
    const { code } = await s.exit;
    assert.strictEqual(code, 1, `${bad} 应非零退出`);
    assert.ok(/--mcp-allow|未知/.test(s.stderr), `stderr 应写明原因：${s.stderr}`);
    if (bad !== '--mcp-allow') {
      assert.ok(s.stderr.includes('checkin, rewards, checkin-all, pool, schedule'), `应列出可用 token：${s.stderr}`);
    }
  }
});

test('子进程：只读模式不加载管理端写依赖（require 闭包静态断言）', async () => {
  const script = `
    const mcp = require('./src/mcp-server');
    (async () => {
      await mcp.handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'probe' } } });
      await mcp.handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      await mcp.handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_status', arguments: {} } });
      const bad = Object.keys(require.cache)
        .map((p) => p.split(pathSep).join('/'))
        .filter((p) => /\\/src\\/admin\\//.test(p) || /\\/src\\/(records|dumate-rewards|reward-ledger)\\.js$/.test(p));
      process.stdout.write(JSON.stringify(bad));
    })().catch((e) => { console.error(e); process.exit(2); });
  `.replace('pathSep', JSON.stringify(path.sep));
  const child = spawn(process.execPath, ['-e', script], {
    cwd: ROOT,
    env: { ...process.env, DUMATE_ADMIN_DATA: TMP, DUMATE_POOL_STATE: path.join(TMP, 'pool-state.json') },
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { err += c; });
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.strictEqual(code, 0, err);
  assert.deepStrictEqual(JSON.parse(out), [], '只读模式不得拉起 admin/routes/accounts、records、dumate-rewards');
});
