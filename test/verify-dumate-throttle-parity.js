// test/verify-dumate-throttle-parity.js - 搭子纳入统一风控闸门（P1-1）的离线验收锚
//
// ============================================================
// 为什么要有这个脚本
//
// issue #32「百度搭子积分烧得快」的结论是上游暗改倍率无法从协议层阻止，唯一
// 可操作面是把消耗**摊平**。此前搭子是唯一没有可调节奏的通道：在途帽写死池
// 默认 4（`pool.js:DEFAULTS.inFlightMax`）、没有间隔闸门、风控面板不含搭子
// （旧 `throttle.js:29` 的注释明写「dumate 走 web-pool，不在此列」），用户只能改代码。
//
// 但改动落在 src/web-pool.js 的 pick() 上，而它同时服务网关 9080、遗留 9084、
// MCP、生图/TTS/视频、chatlab 与可用性探针（`grep "require './web-pool'"` 命中 18 处）——
// 改选号路径等于改全通道命脉。所以本脚本锁的**首要**一件事不是「新闸门能用」，
// 而是「不调面板时行为与改前逐字节等价」（开发计划 D4 的定案：出厂默认与现网
// 等价，调参交给用户在面板上做）。
//
// 六条不变量（改这里之前先读）：
//   1. parity：knob 全未设时 pool.pick 收到的参数里**没有** inFlightMax 覆盖、
//      exclude 原样透传、选号顺序不变（rr 下是候选列表的循环移位）、
//      单号第 5 个并发才拿不到号（仍是池默认 4）。
//   2. 优先级：面板 > env（source='panel'），且**现读**——写完下一次 pick 就生效，
//      重置后立刻回到现网等价（锚法照 test/verify-qoder-read-idle.js）。
//   3. 间隔只**延后选号**：不产生 429、不写惩罚（soft_streak / cooldown /
//      breaker / disabled 一律不动）。带 exclude 的换号轮**完全不看间隔**。
//   4. 「全部候选都在间隔内」时**刻意放宽一次**（pick 的注释写了取舍理由）：
//      搭子常只有 1~2 个号，硬拦会把「慢一点发」变成用户看得见的 503。
//      这条与直连通道（channel-pool 全忙返回 null）**不同**，所以单独钉住——
//      谁把它改回硬拦，这里会红，而 503 的回归在界面上是「搭子突然用不了」。
//      反向对照：真·没号（冷却）时仍然返回 null，间隔不污染这个语义。
//   5. dumate 没有 retryMax：knob() → null、resolve().source === 'unsupported'；
//      写面板时 strict 抛错、非 strict 丢弃（后端不消费的旋钮不许落盘）。
//   6. GET /throttle 形状：dumate 行在、knobs 是带 supported 的数组、
//      knobLabels / knobHint 随响应下发（表头文案不硬编码进 Vue）；
//      POST /pool-revive channel=dumate 按 web-pool 匹配裸数字 id。
//
// 手法：全部离线，零上游调用。DUMATE_ADMIN_DATA + DUMATE_POOL_STATE 钉到临时目录
// （本仓纪律，见 docs/TEST-INDEX.md 开头的 ⚠）；账号直接经 accounts.save 写文件
// （不走 create() 的 BDUSS/查重校验——本脚本不测那个）；拦截 pool.pick 记录入参
// 时**必须还原**原函数（web-pool 与这里 require 的是同一个单例）。
//
// 用法：node test/verify-dumate-throttle-parity.js
// ============================================================
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

// 必须在 require pool 之前设：单例与 DEFAULTS 都是模块加载时定值的
const TMP = path.join(os.tmpdir(), `dumate-dumate-throttle-${process.pid}`);
fs.mkdirSync(TMP, { recursive: true });
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');
// 清掉宿主带进来的旋钮 env：否则「默认 = 现网等价」的断言会看到本机面板/变量
for (const k of Object.keys(process.env)) {
  if (/^DUMATE_.*(INFLIGHT_MAX|MIN_INTERVAL_MS|REPAIR_RETRY|THROTTLE_MAX_MS|POOL_PICK_GAP_MS|POOL_PICK_MODE)$/.test(k)) {
    delete process.env[k];
  }
}
// 选号随机性与防撞号窗口钉死：weighted 抽签是随机的、pickGapMs 默认 100ms 会把
// 同毫秒的第二次选号兜底成「最久未选」——两者都会让「顺序不变」这条断言不稳。
// 这是**测试装置**，不是被测行为；parity 锁的是入参形状与候选集合，与策略无关。
process.env.DUMATE_POOL_PICK_MODE = 'rr';
process.env.DUMATE_POOL_PICK_GAP_MS = '0';

const livecfg = require('../src/livecfg');
const throttle = require('../src/throttle');
const accounts = require('../src/accounts');
const pool = require('../src/pool').pool;
const webPool = require('../src/web-pool');

let failures = 0;
let checks = 0;
function check(label, fn) {
  checks++;
  try {
    fn();
    console.log(`  PASS  ${label}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL  ${label}\n        ${e.message}`);
  }
}

/** 重置面板与旋钮 env（每个用例从干净状态出发） */
function reset() {
  for (const k of Object.keys(process.env)) {
    if (/^DUMATE_.*(INFLIGHT_MAX|MIN_INTERVAL_MS|REPAIR_RETRY|THROTTLE_MAX_MS)$/.test(k)) delete process.env[k];
  }
  try { fs.rmSync(path.join(TMP, livecfg.FILE), { force: true }); } catch (e) { /* 不存在即目的达成 */ }
  livecfg._resetForTest();
}

/** 造账号：直接落 web-accounts.json（accounts.save 会同步它的 mtime 缓存） */
function writeAccounts(ids) {
  accounts.save({
    accounts: ids.map((id) => ({
      id, name: `账号 ${id}`, nickname: `测试${id}`, cookie: 'BDUSS=x',
      enabled: true, created_at: 1, updated_at: 1,
    })),
  });
  for (const id of ids) pool.revive(id);
}

/** 拦截 pool.pick 记录入参（finally 还原——漏还原会让后续用例全瞎） */
function capturePick(fn) {
  const real = pool.pick;
  const calls = [];
  pool.pick = (ids, opts) => {
    calls.push({
      ids: [...ids].map(String),
      exclude: opts && opts.exclude ? [...opts.exclude].map(String) : null,
      hasInFlightMax: !!(opts && 'inFlightMax' in opts && opts.inFlightMax != null),
      inFlightMax: opts ? opts.inFlightMax : undefined,
      model: opts ? opts.model : undefined,
      paid: opts ? opts.paid : undefined,
    });
    return real(ids, opts);
  };
  try { return { calls: (fn(), calls) }; } finally { pool.pick = real; }
}

/** 该账号在池里的惩罚面快照——用来断言「节奏没顺手写惩罚」 */
function punishView(id) {
  const st = pool.status(id);
  return {
    soft_streak: st.soft_streak,
    cooldown_until: st.cooldown_until,
    cooldown_kind: st.cooldown_kind,
    breaker_fails: st.breaker_fails,
    breaker_until: st.breaker_until,
    session_dead_fails: st.session_dead_fails,
    err_total: st.err_total,
    disabled: st.disabled,
    state: st.state,
  };
}

/** 该账号占用在途名额（真实链路由 callModel 做，这里按同样姿势模拟） */
function occupy(id) { return pool.acquire(id, undefined); }

console.log('\nverify-dumate-throttle-parity: 搭子节奏闸门（P1-1）\n');

// ---------------------------------------------------------------------------
// 1. parity —— 本项最重要的护栏：不填 knob 时与现网等价
// ---------------------------------------------------------------------------
check('parity: knob 全未设 → pool.pick 不收 inFlightMax 覆盖，exclude/model 原样透传', () => {
  reset();
  writeAccounts([101, 102, 103]);
  const { calls } = capturePick(() => {
    const a = webPool.pick(new Set());
    if (a) pool.release(a.account.id);
    const b = webPool.pick(new Set([102]));
    if (b) pool.release(b.account.id);
    const c = webPool.pick(new Set([101, 103]), { model: 'glm-5', paid: true });
    if (c) pool.release(c.account.id);
  });
  assert.strictEqual(calls.length, 3);
  for (const c of calls) {
    assert.strictEqual(c.hasInFlightMax, false, '未设时不能塞 inFlightMax（形状一变，池的默认路径就没被锁住了）');
    assert.deepStrictEqual(c.ids, ['101', '102', '103'], '候选集不受闸门影响');
  }
  assert.deepStrictEqual(calls[1].exclude, ['102'], 'exclude 原样交给池——换号语义不得被间隔改写');
  assert.strictEqual(calls[2].model, 'glm-5', 'model 透传（模型级负缓存判据）');
  assert.strictEqual(calls[2].paid, true, 'paid 透传（积分保底判据）');
  assert.strictEqual(throttle.knob('dumate', 'inflightMax'), null, '未设 → null → 消费方回池默认');
  assert.strictEqual(throttle.knob('dumate', 'minIntervalMs'), null, '未设 → null → 消费方按 0（关）');
});

check('parity: 连续选号顺序不变（rr 下仍是候选列表的循环移位，非随机也非偏置）', () => {
  reset();
  writeAccounts([111, 112, 113]);
  const got = [];
  for (let i = 0; i < 6; i++) {
    const item = webPool.pick(new Set());
    got.push(item ? item.account.id : null);
    if (item) pool.release(item.account.id);
  }
  assert.deepStrictEqual(got.slice(0, 3).sort(), [111, 112, 113], `一轮内应覆盖全部号：${got.join(',')}`);
  // 循环移位：前后两轮顺序一致（rr 的确定性），且相邻两次不重复
  assert.deepStrictEqual(got.slice(0, 3), got.slice(3), `两轮顺序应相同：${got.join(',')}`);
  for (let i = 1; i < got.length; i++) {
    assert.notStrictEqual(got[i], got[i - 1], '轮询不应连续给同一个号');
  }
});

check('parity: 未设并发帽时仍是池默认 4 —— 第 4 个并发可选、第 5 个才没号', () => {
  reset();
  writeAccounts([121]);
  let got = 0;
  for (let i = 0; i < 6; i++) {
    const item = webPool.pick(new Set());
    if (!item) break;
    if (occupy(item.account.id)) got++;
  }
  assert.strictEqual(got, 4, `未设 knob 时应按池默认 4 打住，实际 ${got}`);
  assert.strictEqual(pool.status(121).in_flight, 4, '在途计数停在帽上');
  for (let i = 0; i < 4; i++) pool.release(121);
});

check('并发帽 env 生效：DUMATE_DUMATE_INFLIGHT_MAX=1 时只拿到 1 个名额', () => {
  reset();
  writeAccounts([131]);
  process.env.DUMATE_DUMATE_INFLIGHT_MAX = '1';
  let got = 0;
  for (let i = 0; i < 3; i++) {
    const item = webPool.pick(new Set());
    if (!item) break;
    if (occupy(item.account.id)) got++;
  }
  assert.strictEqual(got, 1, `帽 1 时只该拿到 1 个名额，实际 ${got}`);
  const probe = capturePick(() => webPool.pick(new Set()));
  assert.strictEqual(probe.calls[0].inFlightMax, 1, 'env 值要按次覆盖下去');
  assert.deepStrictEqual(probe.calls[0].exclude, [], '被帽挡住时不许往 exclude 里塞东西（那会被池当成已试过）');
  pool.release(131);
});

// ---------------------------------------------------------------------------
// 2. 面板优先 env + 现读
// ---------------------------------------------------------------------------
check('面板值优先 env（source=panel），env 值仍报出来供界面解释', () => {
  reset();
  writeAccounts([141]);
  process.env.DUMATE_DUMATE_INFLIGHT_MAX = '9';
  livecfg.Store({ throttle: { dumate: { inflightMax: 2 } } });
  const r = throttle.resolve('dumate', 'inflightMax');
  assert.strictEqual(r.value, 2, '面板优先');
  assert.strictEqual(r.source, 'panel');
  assert.strictEqual(r.envValue, 9, 'env 值要一并报出来（回答「为什么不是 9」）');
  const probe = capturePick(() => webPool.pick(new Set()));
  assert.strictEqual(probe.calls[0].hasInFlightMax, true);
  assert.strictEqual(probe.calls[0].inFlightMax, 2);
  pool.release(141);
});

check('热改现读：面板改值后**下一次 pick** 即生效（不重启进程），重置即回现网等价', () => {
  reset();
  writeAccounts([151]);
  let c = capturePick(() => webPool.pick(new Set()));
  assert.strictEqual(c.calls[0].hasInFlightMax, false, '初始未设 → 不覆盖');
  pool.release(151);

  livecfg.Store({ throttle: { dumate: { inflightMax: 3 } } });
  c = capturePick(() => webPool.pick(new Set()));
  assert.strictEqual(c.calls[0].inFlightMax, 3, '写完即生效（无需重启网关/管理端）');
  pool.release(151);

  livecfg.Store({ throttle: { dumate: { inflightMax: 1 } } });
  c = capturePick(() => webPool.pick(new Set()));
  assert.strictEqual(c.calls[0].inFlightMax, 1, '连续热改要连续生效');
  pool.release(151);

  livecfg.Store({ throttle: { dumate: null } });
  c = capturePick(() => webPool.pick(new Set()));
  assert.strictEqual(c.calls[0].hasInFlightMax, false, '重置整条通道后立即回到现网等价');
  pool.release(151);
});

// ---------------------------------------------------------------------------
// 3. 间隔闸门：只延后选号，不产生 429、不写惩罚
// ---------------------------------------------------------------------------
check('间隔只延后首轮选号：刚发射过的号让位给另一个，且完全不写惩罚', () => {
  reset();
  writeAccounts([161, 162]);
  const a = webPool.pick(new Set());
  assert.ok(a, '首次应有号');
  pool.release(a.account.id);
  const other = a.account.id === 161 ? 162 : 161;
  const beforeA = punishView(a.account.id);
  const beforeB = punishView(other);
  process.env.DUMATE_DUMATE_MIN_INTERVAL_MS = '60000';

  const b = webPool.pick(new Set());
  assert.ok(b, '另一个号不在间隔内，应被选中');
  assert.strictEqual(b.account.id, other, `间隔内的号不该再被选中（${a.account.id}）`);
  pool.release(other);

  assert.deepStrictEqual(punishView(a.account.id), beforeA, '间隔不是惩罚：soft_streak/cooldown/breaker 一律不许动');
  assert.deepStrictEqual(punishView(other), beforeB, '接手的那个也不该被动到');
  // 间隔命中的号是**并入 exclude 交给池**的（池只认 exclude 这一种排除方式），
  // 但除它以外的判据（model/paid/expiring）必须原样，否则选号策略就被改了。
  // 此刻两个号都发射过了（选中即 markPick），所以间隔排除含两个号 → 走放宽兜底。
  const probe = capturePick(() => {
    const it = webPool.pick(new Set());
    if (it) pool.release(it.account.id);
  });
  assert.deepStrictEqual(probe.calls[0].exclude.slice().sort(), [String(a.account.id), String(other)].sort(),
    `首轮排除的应只是「间隔内的号」，实际 ${JSON.stringify(probe.calls[0].exclude)}`);
  assert.strictEqual(probe.calls[0].model, undefined, '不许偷加 model 判据');
  assert.strictEqual(probe.calls[0].paid, undefined, '不许偷加 paid 判据');
  assert.strictEqual(probe.calls[0].hasInFlightMax, false, '间隔不该顺带改并发帽参数');
});

check('带 exclude 的换号轮完全不看间隔（故障转移不被节奏误伤）', () => {
  reset();
  writeAccounts([171, 172]);
  // 先把两个号都「发射」过一遍（无间隔时各选一次）
  for (let i = 0; i < 2; i++) {
    const it = webPool.pick(new Set());
    assert.ok(it);
    pool.release(it.account.id);
  }
  process.env.DUMATE_DUMATE_MIN_INTERVAL_MS = '60000';
  // 此时两个号都在间隔内。换号轮排除已试过的 171 → 必须还能拿到 172
  const c = capturePick(() => webPool.pick(new Set([171])));
  assert.deepStrictEqual(c.calls[0].exclude, ['171'],
    '换号轮的 exclude 只能含已试过的号——间隔不得混进去（混进去=换号路径被节奏拦死）');
  const r = webPool.pick(new Set([171]));
  assert.ok(r, '换号轮必须能拿到剩下的号');
  assert.strictEqual(r.account.id, 172);
  pool.release(172);
});

check('全候选都在间隔内时放宽一次：不返回 null、不 429、不写惩罚（刻意取舍，改硬拦会红）', () => {
  reset();
  writeAccounts([181]);
  const first = webPool.pick(new Set());
  assert.ok(first);
  pool.release(181);
  const before = punishView(181);
  process.env.DUMATE_DUMATE_MIN_INTERVAL_MS = '60000';
  const again = webPool.pick(new Set());
  // 直连通道（channel-pool）全忙时返回 null，这里刻意不同：搭子常只有 1~2 个号，
  // 硬拦会让 callWithFailover 走到「无尝试 + 未冷却」→ failoverSummary 的 503。
  assert.ok(again, '只有一个号时按放宽兜底仍给号（宁可少摊平，也不报「没有可用账号」）');
  assert.strictEqual(again.account.id, 181);
  pool.release(181);
  assert.deepStrictEqual(punishView(181), before, '放宽也不写惩罚');
  assert.strictEqual(pool.status(181).disabled, false, '间隔绝不产生禁用');
});

check('反向对照：真·没号（冷却）时仍返回 null——间隔不污染这个语义', () => {
  reset();
  writeAccounts([182]);
  process.env.DUMATE_DUMATE_MIN_INTERVAL_MS = '60000';
  pool.noteError(182, { kind: 'soft', retryAfterMs: 60000, message: '限流' });
  assert.strictEqual(webPool.pick(new Set()), null, '冷却才是真没号');
  // 429 由 failoverSummary 在「全池 soft 冷却」时给，而不是 pick 编造
  const st = pool.status(182);
  assert.strictEqual(st.cooling, true);
  assert.strictEqual(st.cool_kind, 'soft');
  pool.revive(182);
});

check('间隔的面板值同样被消费；填 0 = 显式关断（穿透 env）', () => {
  reset();
  writeAccounts([191, 192]);
  process.env.DUMATE_DUMATE_MIN_INTERVAL_MS = '60000';
  const a = webPool.pick(new Set());
  pool.release(a.account.id);
  const other = a.account.id === 191 ? 192 : 191;
  assert.strictEqual(webPool.pick(new Set()).account.id, other, 'env 间隔生效');
  pool.release(other);

  livecfg.Store({ throttle: { dumate: { minIntervalMs: 0 } } });
  const c = capturePick(() => webPool.pick(new Set()));
  assert.deepStrictEqual(c.calls[0].exclude, [], '面板 0 = 关断，不拦任何号（穿透 env）');
  pool.release(191);
  livecfg.Store({ throttle: { dumate: null } });
});

check('pick 仍是同步签名（qianfan-raw.js 的 status 探测是同步调用方）', () => {
  reset();
  writeAccounts([201]);
  const r = webPool.pick(new Set());
  assert.ok(r && typeof r === 'object' && typeof r.then !== 'function', '返回账号对象而不是 Promise');
  assert.strictEqual(webPool.pick.name, 'pick');
  assert.ok(!/^async/.test(webPool.pick.toString()), 'pick 不能变成 async（同步调用方会拿到 Promise 而误判无号）');
  pool.release(201);
});

// ---------------------------------------------------------------------------
// 4. dumate 不支持 retryMax
// ---------------------------------------------------------------------------
check('dumate.retryMax → knob()=null 且 source=unsupported（不能用 0 表达）', () => {
  reset();
  process.env.DUMATE_DUMATE_REPAIR_RETRY = '5';
  assert.strictEqual(throttle.knob('dumate', 'retryMax'), null,
    '搭子链路没有 repair 环节，env 填了也不生效——返回 null 让消费方用自己的默认');
  const r = throttle.resolve('dumate', 'retryMax');
  assert.strictEqual(r.source, 'unsupported');
  assert.strictEqual(r.supported, false);
  assert.strictEqual(r.value, null, '不支持 ≠ 已关断：0 在 minIntervalMs 上是「显式关断」，拿来表达不存在必然误导');
  assert.strictEqual(r.panel, null);
  assert.strictEqual(r.envValue, null, 'unsupported 时不读 env，否则界面会显示「env=5」这种假事实');
  assert.strictEqual(r.env, 'DUMATE_DUMATE_REPAIR_RETRY', 'env 名照规则算出来并给出（排查时能对上，命名不自创）');
  // 对照：其余通道同一旋钮仍支持，证明这条不是「整个解析读挂了」
  assert.strictEqual(throttle.resolve('qoder', 'retryMax').supported, true);
  assert.strictEqual(throttle.knob('qoder', 'retryMax'), null, 'qoder 未设时也是 null（区别在 supported）');
});

check('写面板时 retryMax 被拦：strict 抛错、非 strict 丢弃，都不落盘', () => {
  reset();
  assert.throws(() => livecfg.Store({ throttle: { dumate: { retryMax: 3 } } }), /dumate 不支持 retryMax/);
  assert.deepStrictEqual(livecfg.sanitize({ throttle: { dumate: { retryMax: 3 } } }).throttle.dumate, {},
    '非 strict：丢弃但不写入');
  // 落盘文件里也不许留下 retryMax（strict 抛错必须发生在写盘之前）
  assert.ok(!fs.existsSync(path.join(TMP, livecfg.FILE))
    || !JSON.parse(fs.readFileSync(path.join(TMP, livecfg.FILE), 'utf8')).throttle?.dumate?.retryMax,
    '抛错时不得半途写入');
  // 同通道支持的旋钮要能正常写——别把整条通道一起拦死
  livecfg.Store({ throttle: { dumate: { inflightMax: 2, minIntervalMs: 1000 } } });
  assert.strictEqual(throttle.knob('dumate', 'inflightMax'), 2);
  assert.strictEqual(throttle.knob('dumate', 'minIntervalMs'), 1000);
  livecfg.Store({ throttle: { dumate: null } });
});

// ---------------------------------------------------------------------------
// 5. 管理端形状
// ---------------------------------------------------------------------------
/** sendJSON 只用得到 writeHead/end（见 src/admin/router.js） */
function fakeRes() {
  const out = { status: 0, body: null };
  return {
    out,
    writeHead(code) { out.status = code; },
    setHeader() {},
    end(buf) { try { out.body = JSON.parse(buf); } catch (e) { out.body = buf; } },
  };
}

function routeOf(method, p) {
  const { routes } = require('../src/admin/routes/system.js');
  return routes.find((r) => r.method === method && r.path === p);
}

check('GET /throttle：dumate 行 + knobs 数组带 supported + knobLabels/knobHint', () => {
  reset();
  process.env.DUMATE_DUMATE_MIN_INTERVAL_MS = '2500';
  const res = fakeRes();
  routeOf('GET', '/throttle').handler({ res });
  assert.strictEqual(res.out.status, 200);
  const body = res.out.body;
  assert.deepStrictEqual(body.channels.map((c) => c.channel), throttle.CHANNELS, '通道顺序 = throttle.CHANNELS');
  const d = body.channels.find((c) => c.channel === 'dumate');
  assert.ok(d, '搭子要出现在风控面板（P1-1 的立项理由）');
  assert.ok(Array.isArray(d.knobs), 'knobs 是数组主形状（前端照它渲染表头）');
  assert.deepStrictEqual(d.knobs.map((k) => k.name), ['inflightMax', 'minIntervalMs', 'retryMax']);
  const byName = Object.fromEntries(d.knobs.map((k) => [k.name, k]));
  assert.strictEqual(byName.inflightMax.supported, true);
  assert.strictEqual(byName.inflightMax.source, 'default');
  assert.strictEqual(byName.inflightMax.effective, 4, '未设时兜底 = DEFAULTS.inFlightMax（不是写死的 4）');
  assert.strictEqual(byName.minIntervalMs.source, 'env');
  assert.strictEqual(byName.minIntervalMs.effective, 2500);
  assert.strictEqual(byName.minIntervalMs.env, 'DUMATE_DUMATE_MIN_INTERVAL_MS');
  assert.strictEqual(byName.retryMax.supported, false);
  assert.strictEqual(byName.retryMax.source, 'unsupported');
  assert.strictEqual(byName.retryMax.effective, null, '不支持 → 不报生效值（报数字=宣称它在生效）');
  assert.strictEqual(byName.retryMax.fallback, 1, 'fallback 按旋钮名取（repair.DEFAULT_REPAIR_MAX）');
  assert.strictEqual(d.byName.inflightMax.effective, byName.inflightMax.effective, 'byName 与数组是同一批对象');
  assert.strictEqual(body.knobLabels.inflightMax, '在途并发帽（每账号）');
  assert.strictEqual(body.knobLabels.minIntervalMs, '账号最小间隔（ms）');
  assert.strictEqual(body.knobLabels.retryMax, '短故障重试次数');
  assert.match(body.knobHint.dumate, /新会话首轮/);
  assert.match(body.knobHint.dumate, /无短故障重试/);
  assert.strictEqual(d.hint, body.knobHint.dumate, '行内 hint 与全局映射同源');
  assert.strictEqual(body.knobs.join(','), 'inflightMax,minIntervalMs,retryMax');
  // 其余通道三列仍全 supported——别因为加了 dumate 把老通道也裁了
  const q = body.channels.find((c) => c.channel === 'qoder');
  assert.ok(q.knobs.every((k) => k.supported === true), '四直连通道仍三条全允许');
  assert.strictEqual(q.byName.retryMax.effective, 1);
  assert.strictEqual(q.hint, '', '无特殊说明的通道不给 hint');
});

check('POST /pool-revive channel=dumate：按 web-pool 匹配裸数字 id，不误伤直连通道', () => {
  reset();
  pool.disable('211', '测试禁用');
  pool.disable('qoder:212', '测试禁用');
  pool.disable('traework:213', '测试禁用');
  const res = fakeRes();
  routeOf('POST', '/pool-revive').handler({ res, body: { channel: 'dumate' } });
  assert.strictEqual(res.out.status, 200, 'dumate 现在要通过校验（旧实现 400）');
  assert.strictEqual(res.out.body.scope, 'web-pool', '如实说明用了哪种匹配');
  const st = Object.fromEntries((pool.snapshot() || []).map((r) => [String(r.id), r.state]));
  assert.strictEqual(st['211'], 'healthy', '网页池账号要能被复位（按 dumate: 前缀永远匹配 0 行）');
  assert.strictEqual(st['qoder:212'], 'disabled', '别的通道不该被顺手复位');
  assert.strictEqual(st['traework:213'], 'disabled');
  assert.strictEqual(res.out.body.revived, 1);
  // total 是**池里所有网页池行的数量**（同一台共享池里前面用例留下的裸 id 也算），
  // 关键是它不含任何 `qoder:` / `traework:` 行——那才是「误伤别的通道」
  assert.ok(res.out.body.total >= 1);
  assert.ok(!res.out.body.detail.some((r) => String(r.id).includes(':')), '复位明细里不许出现直连通道的 uid');
  pool.revive('qoder:212');
  pool.revive('traework:213');
});

check('pool.status/lastPickAt 暴露 last_pick_at（间隔判据的单一数据源）', () => {
  reset();
  writeAccounts([221]);
  const before = pool.lastPickAt(221);
  const item = webPool.pick(new Set());
  assert.ok(item);
  pool.release(221);
  const after = pool.lastPickAt(221);
  assert.ok(after > before, `选中后 last_pick_at 要前进（${before} → ${after}）`);
  assert.strictEqual(pool.status(221).last_pick_at, after,
    'status 与 lastPickAt 必须同源（两处各算就会漂移，间隔判定跟着错）');
  // 只读辅助不许给不存在的账号凭空建条目：status() 走 ensure()，snapshot 会多出幽灵行
  const n1 = (pool.snapshot() || []).length;
  assert.strictEqual(pool.lastPickAt(999999), 0);
  assert.strictEqual((pool.snapshot() || []).length, n1, 'lastPickAt 必须只读');
});

check('last_pick_at 是瞬态（不落盘）：重启语义 = 第一次选号不受间隔约束', () => {
  reset();
  writeAccounts([231]);
  process.env.DUMATE_DUMATE_MIN_INTERVAL_MS = '60000';
  const a = webPool.pick(new Set());
  assert.ok(a);
  pool.release(231);
  assert.ok(pool.lastPickAt(231) > 0, '选过就有时刻');
  pool.flush();
  const doc = JSON.parse(fs.readFileSync(process.env.DUMATE_POOL_STATE, 'utf8'));
  const rec = doc.accounts ? doc.accounts['231'] : doc['231'];
  assert.ok(!rec || rec.last_pick_at === undefined,
    'last_pick_at 不该落盘（它是运行态观测，与 in_flight/pick_seq 同一口径）');
});

// ---------------------------------------------------------------------------
const dropped = checks - failures;
console.log(`\nverify-dumate-throttle-parity: ${dropped}/${checks} passed`);
fs.rmSync(TMP, { recursive: true, force: true });
if (failures) {
  console.log(`${failures} FAILED\n`);
  process.exit(1);
}
console.log('ALL PASSED\n');
