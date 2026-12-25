// src/key-quota.js - 单 Key 每日配额（2026-11-07 清单项 9）
//
// 需求：keys.json 里每把 key 可配 daily_limit（每日请求数 / token 数），
// 超限后该 key 的请求一律 429，本地零点重置。
//
// 三个设计决策：
//   1. **独立内存计数器**，不查 requests.jsonl——那是 11MB+ 的账本，每次
//      请求读一遍不可接受。内存 Map 是权威，5 秒防抖落盘 data/key-quota.json；
//      重启丢当日末尾几秒的计数，对软限制可接受（账本仍在，可对账）。
//   2. **按本地日期分桶**：{"2026-11-07": {keyId: {requests, tokens}}}。
//      启动只恢复今天桶，昨日桶自动作废（跨零点同理）——与项目「冷却到
//      本地 0 点」口径一致。
//   3. **请求数在请求前计数，token 在响应后累加**（reqlog.record 挂钩）。
//      token 超限的判定落在「下一请求的检查」上——本请求不会中途被掐
//      （掐半截响应比超一点额度更伤客户端）。
//
// 关停：DUMATE_KEY_QUOTA=0 整体关闭（validate 恒通过，计数器不累加）。
const fs = require('fs');
const path = require('path');
const filelock = require('./filelock');

const DATA_DIR = process.env.DUMATE_ADMIN_DATA || path.resolve(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'key-quota.json');
const FLUSH_MS = 5000;

function enabled() {
  return process.env.DUMATE_KEY_QUOTA !== '0';
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 本地零点（重置时刻，429 响应里给客户端算退避用） */
function nextMidnight() {
  const d = new Date();
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

// ── 内存态 ──
const state = { day: today(), buckets: {} }; // buckets[keyId] = { requests, tokens }
// P8-B：本进程自上次成功落盘后的增量（跨进程锁内合并到磁盘，避免整份覆盖）。
// 内存 state 仍是本进程判额的权威；磁盘是跨进程/重启后的账本。
let pending = { day: state.day, buckets: {} };
let dirty = false;
let flushTimer = null;

function pendingBucket(keyId) {
  const k = String(keyId);
  if (!pending.buckets[k]) pending.buckets[k] = { requests: 0, tokens: 0 };
  return pending.buckets[k];
}
function pendingAdd(kind, keyId, n) {
  if (!(Number(n) > 0)) return;
  pendingBucket(keyId)[kind] += n;
}
function hasPending() {
  return Object.values(pending.buckets).some((b) => b.requests > 0 || b.tokens > 0);
}

// 启动恢复：只认今天桶（读到旧日期的整份丢弃——跨天语义就是清零）
try {
  const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (j && j.day === state.day && j.buckets && typeof j.buckets === 'object') {
    state.buckets = j.buckets;
  }
} catch (e) { /* 首日无文件 */ }

function bucketOf(keyId) {
  if (state.day !== today()) {
    state.day = today();
    state.buckets = {};
    pending = { day: state.day, buckets: {} };
    dirty = true;
  }
  const k = String(keyId);
  if (!state.buckets[k]) {
    state.buckets[k] = { requests: 0, tokens: 0 };
    dirty = true;
  }
  return state.buckets[k];
}

/**
 * 落盘（P8-B）：锁内读磁盘 → 同一天则把本进程 pending 增量加到磁盘桶 →
 * 唯一临时文件原子替换 → 成功后清空 pending。两个进程（9080/9084）并发写
 * 时是「合并」而不是「后写者整份覆盖先写者」，磁盘不会丢计数。
 */
// P9-B：清理崩溃/磁盘满残留的陈旧 tmp。flushPending 用 `${FILE}.${pid}.tmp`
// 原子替换主账本，主账本不会损坏；但进程被杀或磁盘满时 writeFileSync 失败/
// 中断，tmp 残留且原实现永不清理，长期累积。写前在锁内清掉**非本进程**的
// 陈旧 tmp（pid 不存活，或 mtime 超过 STALE_TMP_MS），本进程正在写的不动。
const STALE_TMP_MS = 10000;
function cleanupStaleTmp() {
  let names = [];
  try { names = fs.readdirSync(DATA_DIR); } catch (e) { return; }
  const prefix = path.basename(FILE) + '.';
  const suffix = '.tmp';
  for (const n of names) {
    if (!n.startsWith(prefix) || !n.endsWith(suffix)) continue;
    const mid = n.slice(prefix.length, n.length - suffix.length);
    if (!/^\d+$/.test(mid)) continue;
    const pid = Number(mid);
    if (pid === process.pid) continue;
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    let old = false;
    try { old = (Date.now() - fs.statSync(path.join(DATA_DIR, n)).mtimeMs) > STALE_TMP_MS; } catch (e) { old = true; }
    if (!alive || old) {
      try { fs.unlinkSync(path.join(DATA_DIR, n)); } catch (e) { /* 已被清 */ }
    }
  }
}

function flushPending() {
  if (!dirty && !hasPending()) return false;
  const dayNow = today();
  if (pending.day !== dayNow) {
    // 跨过零点：旧日的未落盘增量不进入新日桶（新日从 0 起，与内存同口径）
    pending = { day: dayNow, buckets: {} };
    dirty = false;
    return false;
  }
  if (!hasPending()) { dirty = false; return false; }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  filelock.withLock(FILE, () => {
    cleanupStaleTmp();
    let disk = { day: dayNow, buckets: {} };
    try {
      const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      if (j && j.day === dayNow && j.buckets && typeof j.buckets === 'object') {
        disk = { day: dayNow, buckets: j.buckets };
      }
    } catch (e) { /* 首日无文件 / 坏文件按空账本重建 */ }
    for (const [id, d] of Object.entries(pending.buckets)) {
      const b = disk.buckets[id] || { requests: 0, tokens: 0 };
      b.requests = (Number(b.requests) || 0) + (Number(d.requests) || 0);
      b.tokens = (Number(b.tokens) || 0) + (Number(d.tokens) || 0);
      disk.buckets[id] = b;
    }
    const tmp = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(disk), 'utf8');
    filelock.renameAtomic(tmp, FILE);
  });
  pending = { day: dayNow, buckets: {} };
  dirty = false;
  return true;
}

function scheduleFlush() {
  if (flushTimer || !dirty) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    try { flushPending(); } catch (e) { /* 落盘失败下轮再试，内存仍权威 */ }
  }, FLUSH_MS);
  if (flushTimer.unref) flushTimer.unref();
}

/** 立即落盘（幂等；测试与进程退出前用）：有增量返回 true，无增量返回 false */
function flushNow() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  try { return flushPending(); } catch (e) { return false; }
}

/**
 * 请求前调用：+1 请求数并判额。
 *
 * 家庭桶（2026-11-08 子 Key）：opts.familyId / opts.familyLimits 存在时，
 * 同一个请求也计入父 Key 的桶并判父的限制——子 Key 的消耗占用父 Key 的
 * 配额（「父这一份额度，无论被多少子 Key 瓜分」）。父子各自的上限都要满足。
 *
 * @param {number} keyId 请求所用 key 的 id
 * @param {{requests?:number,tokens?:number}} limits 自身限制（可为 {}）
 * @param {{familyId?:number,familyLimits?:{requests?:number,tokens?:number}}} [opts]
 * @returns {{ok:boolean, detail?:string, reset_at?:number}}
 */
function check(keyId, limits, opts = {}) {
  if (!enabled()) return { ok: true };
  const limit = limits || {};
  const famId = opts.familyId != null && String(opts.familyId) !== String(keyId)
    ? opts.familyId
    : null;
  const b = bucketOf(keyId);
  const fam = famId != null ? bucketOf(famId) : null;
  // 判额在**自增加 1 之前**，并且判据直接取 `evaluate()`——同一份实现服务
  // 两个视图（这里的 429 与 /v1/usage 的自查剩余）。写成两份的话，「界面说还剩
  // 1 次、下一个请求吃 429」这种自相矛盾迟早出现，而且没人会当 bug 查。
  // 等价性：请求数原判据 `post > lim` ⟺ `pre >= lim`；token 判据本就是 `>= lim`。
  const preUsed = { requests: b.requests, tokens: b.tokens };
  const preFam = fam ? { requests: fam.requests, tokens: fam.tokens } : null;
  const v = evaluate(keyId, limit, {
    familyId: famId,
    familyLimits: opts.familyLimits,
    used: preUsed,
    familyUsed: preFam,
  });
  // 无论超限与否，这一发都已发生（原口径：请求数在 validate 内即时 +1）
  b.requests += 1;
  if (fam) fam.requests += 1;
  pendingAdd('requests', keyId, 1);
  if (famId != null) pendingAdd('requests', famId, 1);
  dirty = true;
  scheduleFlush();
  const reset_at = nextMidnight();
  if (v.requests && v.requests.blocked_by === 'self') {
    return { ok: false, detail: `今日请求数 ${b.requests - 1}/${limit.requests} 已达上限`, reset_at };
  }
  if (v.tokens && v.tokens.blocked_by === 'self') {
    return { ok: false, detail: `今日 token ${b.tokens}/${limit.tokens} 已达上限`, reset_at };
  }
  if (v.requests && v.requests.blocked_by === 'family') {
    return { ok: false, detail: `所属主 Key 今日请求数 ${fam.requests - 1}/${(opts.familyLimits || {}).requests} 已达上限`, reset_at };
  }
  if (v.tokens && v.tokens.blocked_by === 'family') {
    return { ok: false, detail: `所属主 Key 今日 token ${fam.tokens}/${(opts.familyLimits || {}).tokens} 已达上限`, reset_at };
  }
  return { ok: true };
}

/**
 * 响应后调用：累加 token 计量（reqlog.record 挂钩喂入）。只计不判。
 * 子 Key 的 token 同时计入父 Key 的桶（与 check 的家庭桶同一口径）。
 */
function addTokens(keyId, tokens, opts = {}) {
  if (!enabled()) return;
  const n = Number(tokens);
  if (!Number.isFinite(n) || n <= 0) return;
  const v = Math.round(n);
  const b = bucketOf(keyId);
  b.tokens += v;
  pendingAdd('tokens', keyId, v);
  const famId = opts.familyId != null && String(opts.familyId) !== String(keyId)
    ? opts.familyId
    : null;
  if (famId != null) {
    bucketOf(famId).tokens += v;
    pendingAdd('tokens', famId, v);
  }
  dirty = true;
  scheduleFlush();
}

/** 管理端展示：某 key 的当日用量（无记录 = 0/0） */
function todayOf(keyId) {
  if (state.day !== today()) return { requests: 0, tokens: 0 };
  const b = state.buckets[String(keyId)];
  return b ? { requests: b.requests, tokens: b.tokens } : { requests: 0, tokens: 0 };
}

/**
 * 当日额度视图（**只读**，不改计数器）——P2-1：`GET /v1/usage` 自查回填额度。
 *
 * 为什么放在本文件而不是各调用方自己算：超限判据有两条**不对称**的规则，
 * 抄第二遍迟早和 `check()` 漂移（漂移的后果是「界面说还剩 3 次、下一个请求
 * 却吃 429」，正是本项要消灭的那种自相矛盾）：
 *   - 请求数：`check()` 先 +1 再判 `> limit`。所以对**下一次**请求而言，
 *     拦人条件是「已累计 >= limit」→ 剩余 = max(0, limit - used)。
 *   - token：`check()` 判 `>= limit`（本请求的 token 尚未产生，掐半截响应
 *     比超一点更伤客户端）。剩余同样是 max(0, limit - used)。
 * 两条规则在同一维度上收敛成同一个 `blocked` 条件，这里就是那份实现。
 *
 * 三态口径（本仓 null≠0 铁律）：
 *   - `null` 的维度 = **没设这条限额**（不限），不是「用完了」；
 *   - `used: 0` 且设了限额 = 真的还没用；
 *   - `disabled: true` = 配额面被 `DUMATE_KEY_QUOTA=0` 整体关闭，此时
 *     计数器不再累加，任何 used 数字都不可信——必须显式说出来，
 *     否则界面会拿一个停在关机时刻的数字说「还剩很多」。
 *
 * @param {number|string} keyId
 * @param {{requests?:number,tokens?:number}} [limits] 该 key 自己的 daily_limit
 * @param {{familyId?:number|null,familyLimits?:{requests?:number,tokens?:number},
 *          used?:{requests?:number,tokens?:number}}} [opts]
 *        familyId/familyLimits 同 `check()`（子 Key 占用父 Key 的桶）；
 *        `used` 允许调用方传入**跨进程读盘**得到的用量（管理端进程内存计数器
 *        是空的），缺省读本进程内存。
 * @returns {{disabled:boolean, unlimited:boolean, resets_at:number|null,
 *            requests:object|null, tokens:object|null, blocked_by:string[]}}
 */
function evaluate(keyId, limits, opts = {}) {
  const on = enabled();
  const own = limits || {};
  const famId = opts.familyId != null && String(opts.familyId) !== String(keyId)
    ? opts.familyId
    : null;
  const fam = opts.familyLimits || {};
  const used = opts.used || todayOf(keyId);
  const famUsed = famId != null
    ? (opts.familyUsed || todayOf(famId))
    : { requests: 0, tokens: 0 };
  const unlimited = !((Number(own.requests) > 0) || (Number(own.tokens) > 0)
    || (famId != null && ((Number(fam.requests) > 0) || (Number(fam.tokens) > 0))));

  // 维度构造函数：limit<=0 视为未设（返回 null）。blocked 需要看**家庭桶**——
  // 子 Key 自己被挡不叫「超限」，父桶满了同样吃 429，自查时说不清就是这个端点
  // 最没用的地方。
  const dim = (kind) => {
    const lim = Number(own[kind]) > 0 ? Number(own[kind]) : null;
    const flim = famId != null && Number(fam[kind]) > 0 ? Number(fam[kind]) : null;
    if (lim == null && flim == null) return null;
    const selfUsed = Number(used && used[kind]) || 0;
    const famUse = famId != null ? (Number(famUsed && famUsed[kind]) || 0) : 0;
    // 关停态：闸门不在跑，任何维度都不会真的挡人 → blocked 一律 false。
    // 数字照实回（停在关机时刻的计数），由 disabled 标志说明它不可信。
    const selfBlocked = on && lim != null && selfUsed >= lim;
    const famBlocked = on && flim != null && famUse >= flim;
    const out = {
      limit: lim,
      used: selfUsed,
      remaining: lim == null ? null : Math.max(0, lim - selfUsed),
      blocked: selfBlocked || famBlocked,
      blocked_by: selfBlocked ? 'self' : (famBlocked ? 'family' : null),
    };
    if (flim != null) {
      out.family = {
        key_id: famId,
        limit: flim,
        used: famUse,
        remaining: Math.max(0, flim - famUse),
        blocked: famBlocked,
      };
    }
    return out;
  };

  const requests = dim('requests');
  const tokens = dim('tokens');
  const blocked_by = [];
  if (requests && requests.blocked) blocked_by.push(`requests:${requests.blocked_by}`);
  if (tokens && tokens.blocked) blocked_by.push(`tokens:${tokens.blocked_by}`);

  return {
    disabled: !on,
    unlimited,
    // 关闭态不报重置时刻：那一刻到了也不会重置任何东西（闸门本身不在跑）
    resets_at: on ? nextMidnight() : null,
    requests,
    tokens,
    blocked_by,
  };
}

/**
 * 管理端进程专用：从**落盘文件**读当日用量。计数器的内存权威在网关进程
 * （reqlog.record 挂钩发生在那边），管理端进程的内存 Map 永远是空的——
 * 两个进程共用 data/key-quota.json（网关 5 秒防抖落盘）才是跨进程正确读法。
 */
function readTodayFromDisk(keyId) {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!j || j.day !== today()) return { requests: 0, tokens: 0 };
    const b = j.buckets && j.buckets[String(keyId)];
    return b ? { requests: b.requests, tokens: b.tokens } : { requests: 0, tokens: 0 };
  } catch (e) {
    return { requests: 0, tokens: 0 };
  }
}

/**
 * 跨进程合并读数（P25-2）：磁盘当日桶 + 本进程尚未落盘的 pending 增量。
 *
 * 为什么需要它：内存 state 是每进程一份。9080 与 9084 各跑一份，GET /v1/usage
 * 原先只读本进程内存（evaluate 缺省 todayOf），于是没跑过流量的那个端口把用量
 * 报成 0 —— 同一把 key、同一时刻，两个端口给出两个数。
 *
 * 为什么「磁盘 + pending」就是全量：key-quota.json 自 P8-B 起是锁内增量合并的
 * 跨进程账本（磁盘 = 启动快照 + 两进程已落盘增量），pending = 本进程未落盘增量，
 * 相加即「本进程全部 + 另一进程已落盘」。整段同步执行，没有「写完盘还没清
 * pending」的窗口，所以单进程稳态下与 todayOf 逐字相等（回归测试锁这一条）。
 *
 * 逐维 max 是防倒退的保险：账本被运行期删掉时「磁盘 + pending」会低于内存真值，
 * 取 max 就退回改动前的数字，而不是把一个更小的用量报出去。
 *
 * 残余缺口（如实写进 quota_note）：另一进程最近一个防抖周期（5 秒）内还没落盘的
 * 增量看不到。要彻底消除得让两进程共享内存/实时 IPC，收益远小于引入的复杂度与
 * 故障面 —— 登记在 BACKLOG，本批不做。
 *
 * @param {number|string} keyId
 * @returns {{requests:number, tokens:number}}
 */
function readTodayMerged(keyId) {
  const disk = readTodayFromDisk(keyId);
  const mem = todayOf(keyId);
  let pend = { requests: 0, tokens: 0 };
  if (pending.day === today()) {
    const p = pending.buckets[String(keyId)];
    if (p) pend = { requests: Number(p.requests) || 0, tokens: Number(p.tokens) || 0 };
  }
  const merged = {
    requests: (Number(disk.requests) || 0) + pend.requests,
    tokens: (Number(disk.tokens) || 0) + pend.tokens,
  };
  return {
    requests: Math.max(merged.requests, Number(mem.requests) || 0),
    tokens: Math.max(merged.tokens, Number(mem.tokens) || 0),
  };
}
module.exports = { check, addTokens, todayOf, readTodayFromDisk, readTodayMerged, enabled, nextMidnight, evaluate, flushNow, FILE };
