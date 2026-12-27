// src/task-caps.js - 任务/抽奖的每账号每日上限（2026-12-17，P1-6）
//
// 背景（MYCF711/magpie-dumate-plus 2026-12 实测与用户裁定）：任务结果不看
// 「每日重置」，但接口有交互频率限制；按**北京时间日界**给每账号设日上限
// 防跑飞/撞 429：complete ≤ 10、QUERY_INPUT 提问 ≤ 3、抽奖 ≤ 3。
//
// 状态落盘 `data/task-caps.json`（原子写 + 文件锁，跨进程安全）：
//   { accounts: { "<accountId>": { day: "YYYY-MM-DD", complete, query, draw } } }
// 只保留当天的条目——过日自动归零，不积累历史。
'use strict';

const filelock = require('./filelock');
const store = require('./admin/store');

const FILE = 'task-caps.json';
const BJ_OFFSET_MS = 8 * 3_600_000; // UTC+8（1991 年后无 DST）
const DAY_MS = 86_400_000;

const LIMITS = Object.freeze({
  complete: 10,
  query: 3,
  draw: 3,
});
const KINDS = Object.keys(LIMITS);

// 毫秒参数守卫（P35，与 P32 的 Number.isFinite 同口径）：`Number(坏值)` 是
// NaN，交给 `new Date(NaN).toISOString()` 直接抛 RangeError；`dayStartMs` 则
// 把 NaN 静默带进比较（`now >= NaN` 恒 false，日志按日过滤会悄悄全漏）。
// 非有限值回落到函数本来就有、也被调用方默认使用的「当前时刻」；显式 0 仍是
// 合法时刻（1970），不当成「没给」。
function finiteMs(ms) {
  const t = Number(ms);
  return Number.isFinite(t) ? t : Date.now();
}

/** 北京时间日期键（YYYY-MM-DD） */
function beijingDay(ms = Date.now()) {
  return new Date(finiteMs(ms) + BJ_OFFSET_MS).toISOString().slice(0, 10);
}

/** 当天北京时间 00:00 的毫秒时间戳（日志按日过滤用） */
function dayStartMs(ms = Date.now()) {
  return (Math.floor((finiteMs(ms) + BJ_OFFSET_MS) / DAY_MS)) * DAY_MS - BJ_OFFSET_MS;
}

function readAll() {
  const j = store.readJSON(FILE, null);
  if (!j || typeof j !== 'object' || !j.accounts || typeof j.accounts !== 'object') {
    return { accounts: {} };
  }
  return j;
}

function entryOf(state, accountId, now) {
  const key = String(accountId);
  const day = beijingDay(now);
  const cur = state.accounts[key];
  if (!cur || cur.day !== day || typeof cur !== 'object') {
    return { day, complete: 0, query: 0, draw: 0 };
  }
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  return { day, complete: num(cur.complete), query: num(cur.query), draw: num(cur.draw) };
}

function assertKind(kind) {
  if (!KINDS.includes(kind)) throw new Error(`未知的每日上限类型: ${kind}`);
}

/** 某账号当天的计数快照（自动按北京日界归零） */
function get(accountId, now = Date.now()) {
  return entryOf(readAll(), accountId, now);
}

/** 某账号某类动作当天还剩多少次（≥0） */
function remaining(accountId, kind, now = Date.now()) {
  assertKind(kind);
  const cur = get(accountId, now);
  return Math.max(0, LIMITS[kind] - cur[kind]);
}

/**
 * 消耗一次额度（动作发起**前**调用：失败尝试也计数，防失败重试刷爆限额）。
 * 返回消耗后的当日计数快照。
 */
function consume(accountId, kind, now = Date.now(), n = 1) {
  assertKind(kind);
  const add = Number.isFinite(Number(n)) && Number(n) > 0 ? Math.floor(Number(n)) : 1;
  const target = store.dataPath(FILE);
  return filelock.withLock(target, () => {
    const state = readAll();
    const cur = entryOf(state, accountId, now);
    cur[kind] += add;
    const today = beijingDay(now);
    // 清掉过期日条目，文件有界
    for (const k of Object.keys(state.accounts)) {
      if (!state.accounts[k] || state.accounts[k].day !== today) delete state.accounts[k];
    }
    state.accounts[String(accountId)] = cur;
    store.writeJSON(FILE, state);
    return cur;
  });
}

module.exports = { FILE, LIMITS, KINDS, beijingDay, dayStartMs, get, remaining, consume };
