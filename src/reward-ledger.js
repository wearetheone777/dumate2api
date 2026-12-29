// src/reward-ledger.js - 搭子每日奖励账本（分享广场 / 新手引导）
//
// 与 checkin-ledger 分开记：签到日历的「这天签到了」语义不能被奖励领取污染。
// 这里只记**真的领到了**（claimed）的奖励，按 `channel|account|day|kind` 幂等：
// 同一天重复点、或「先领后回读」被反复触达，都只留一条，积分不重复入账。
//
// `credits` 允许 null：上游确认了动作（如新手引导阶段已完成）但 totalPoints
// 差额不可测时，如实记 null —— 0 会被读成「这次没给积分」，与「没测到」是
// 两件事（CLAUDE.md：余额 null ≠ 0）。
const fs = require('fs');
const path = require('path');

const FILE = 'daily-rewards.jsonl';

function dataDir() {
  return process.env.DUMATE_ADMIN_DATA || path.resolve(__dirname, '..', 'data');
}

function filePath() {
  return path.join(dataDir(), FILE);
}

// 日期口径与签到账本一致：本机时区（东八区），不能用 UTC 日期
function dayOf(ts = Date.now()) {
  return require('./checkin-ledger').dayOf(ts);
}

function readAll() {
  try {
    return fs.readFileSync(filePath(), 'utf8')
      .split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch (e) { return null; } })
      .filter(Boolean);
  } catch (e) {
    return [];
  }
}

function keyOf(channel, accountId, day, kind) {
  return `${channel}|${Number(accountId)}|${day}|${kind}`;
}

/** @returns {boolean} 是否新写入 */
function append(entry) {
  return appendMany([entry]) > 0;
}

/** @returns {number} 实际新增条数 */
function appendMany(entries) {
  try {
    const list = (entries || []).filter((e) => e && e.channel && e.account_id != null && e.kind);
    if (!list.length) return 0;
    const seen = new Set(readAll().map((r) => keyOf(r.channel, r.account_id, r.day, r.kind)));
    const fresh = [];
    for (const e of list) {
      const at = Number(e.at) || Date.now();
      const day = e.day || dayOf(at);
      const k = keyOf(e.channel, e.account_id, day, e.kind);
      if (seen.has(k)) continue;
      seen.add(k);
      fresh.push({
        channel: e.channel,
        account_id: e.account_id,
        account: e.account || '',
        day,
        at,
        kind: e.kind,
        credits: e.credits == null ? null : e.credits,
        source: e.source || '',
        note: e.note || '',
      });
    }
    if (!fresh.length) return 0;
    fs.mkdirSync(dataDir(), { recursive: true });
    require('./jsonl').append(filePath(), fresh.map((r) => `${JSON.stringify(r)}\n`).join(''));
    return fresh.length;
  } catch (e) {
    // 记账失败不影响领取本身，但历史会缺一条——返回 0 让调用方知道
    return 0;
  }
}

function rowsInRange({ channel, fromDay, toDay }) {
  return readAll().filter((r) => r
    && r.channel === channel
    && (!fromDay || r.day >= fromDay)
    && (!toDay || r.day <= toDay));
}

/** 今天该账号该奖励是否已经领到（有 claimed 态记账） */
function claimedToday(channel, accountId, kind, day = dayOf()) {
  return readAll().some((r) => r
    && r.channel === channel
    && Number(r.account_id) === Number(accountId)
    && r.kind === kind
    && r.day === day);
}

/** 今天该账号该奖励已记的积分（null = 没记过或记的是未确认） */
function pointsToday(channel, accountId, kind, day = dayOf()) {
  const row = readAll().find((r) => r
    && r.channel === channel
    && Number(r.account_id) === Number(accountId)
    && r.kind === kind
    && r.day === day);
  return row ? (row.credits == null ? null : Number(row.credits)) : null;
}

module.exports = { FILE, dataDir, filePath, dayOf, append, appendMany, readAll, rowsInRange, claimedToday, pointsToday };
