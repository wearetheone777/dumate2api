// src/admin/routes/stats.js - 用量统计（数据源：data/requests.jsonl）
const reqlog = require('../../reqlog');
const timeValue = require('../../time-value');
const { sendJSON } = require('../router');

// 解析并钳制查询参数。下界同样重要：days=0 会让窗口从「现在」开始、
// 结果恒为空，界面显示「还没有请求记录」，看起来像没有数据而不是参数错。
function clampInt(raw, def, min, max) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

// 本地时区的 YYYY-MM-DD：用 UTC 会把晚上的请求算到第二天。
// 坏 ts 回 `null`（P67）——`new Date('garbage')` 不抛错，但会拼出
// `NaN-NaN-NaN` 日期桶；按天循环遇到 null 直接跳过，那条坏日志不归任何一天。
function dayKey(ts) {
  return timeValue.localDayKey(ts);
}

function load(days = 30) {
  const since = Date.now() - days * 86400000;
  const { rows } = reqlog.read({ limit: 0, filter: (r) => r.ts >= since });
  return rows;
}

// P26-3：499 = 客户端主动中断（client_cancelled，口径见 LANDING-2026-12-25-P21.md）。
// 请求日志页（reqlogs 的 type=cancel / cancelled）与 GET /v1/usage（P22-3）早就是
// 「499 单列、不进 ok 也不进 err」，这里原先仍按「非 2xx/3xx 即 failed」——
// 用户按一次 Esc，失败数就往上跳一格，且与另两页对不上。本批与它们同判。
function isCancelled(r) { return Number(r.status) === 499; }
function isFailed(r) { return (Number(r.status) >= 400 || Number(r.status) === 0) && !isCancelled(r); }

function summarize(rows) {
  const ok = rows.filter((r) => r.status >= 200 && r.status < 400);
  const cancelled = rows.filter(isCancelled).length;
  return {
    requests: rows.length,
    ok: ok.length,
    // 旧口径是 rows.length - ok.length；减去单列的 cancelled 后，无 499 时数值逐字相同
    failed: rows.length - ok.length - cancelled,
    cancelled,
    input_tokens: rows.reduce((a, r) => a + (r.input_tokens || 0), 0),
    output_tokens: rows.reduce((a, r) => a + (r.output_tokens || 0), 0),
    total_tokens: rows.reduce((a, r) => a + (r.total_tokens || 0), 0),
    avg_ms: rows.length ? Math.round(rows.reduce((a, r) => a + (r.ms || 0), 0) / rows.length) : 0,
  };
}

const routes = [
  {
    method: 'GET',
    path: '/summary',
    handler: ({ res, req }) => {
      const today = dayKey(Date.now());
      // 窗口可配：之前写死 30，而前端标签跟着这个值走，
      // 想改成 7 天就得同时改前后端两处，容易对不上
      const days = clampInt((req.url.match(/[?&]days=(\d+)/) || [])[1], 30, 1, 90);
      const all = load(days);
      const todayRows = all.filter((r) => dayKey(r.ts) === today);
      return sendJSON(res, 200, {
        today: summarize(todayRows),
        days,
        total: summarize(all),
      });
    },
  },
  {
    method: 'GET',
    path: '/daily',
    handler: ({ res, req }) => {
      const days = clampInt((req.url.match(/[?&]days=(\d+)/) || [])[1], 14, 1, 90);
      const rows = load(days);
      const buckets = {};
      for (const r of rows) {
        const k = dayKey(r.ts);
        if (!k) continue; // 坏 ts 不归任何一天（见 dayKey）
        if (!buckets[k]) buckets[k] = { day: k, requests: 0, total_tokens: 0, failed: 0, cancelled: 0 };
        buckets[k].requests++;
        buckets[k].total_tokens += r.total_tokens || 0;
        if (isFailed(r)) buckets[k].failed++;
        if (isCancelled(r)) buckets[k].cancelled++;
      }
      // 补齐没有请求的日期，否则折线图会把空档连成直线
      const out = [];
      for (let i = days - 1; i >= 0; i--) {
        const k = dayKey(Date.now() - i * 86400000);
        out.push(buckets[k] || { day: k, requests: 0, total_tokens: 0, failed: 0, cancelled: 0 });
      }
      return sendJSON(res, 200, { days, rows: out });
    },
  },
  {
    method: 'GET',
    path: '/by-model',
    handler: ({ res, req }) => {
      const days = clampInt((req.url.match(/[?&]days=(\d+)/) || [])[1], 30, 1, 90);
      const buckets = {};
      for (const r of load(days)) {
        const k = r.model || '(未知)';
        if (!buckets[k]) buckets[k] = { model: k, requests: 0, total_tokens: 0, failed: 0, cancelled: 0 };
        buckets[k].requests++;
        buckets[k].total_tokens += r.total_tokens || 0;
        if (isFailed(r)) buckets[k].failed++;
        if (isCancelled(r)) buckets[k].cancelled++;
      }
      const rows = Object.values(buckets).sort((a, b) => b.total_tokens - a.total_tokens);
      return sendJSON(res, 200, { days, rows });
    },
  },
  {
    method: 'GET',
    path: '/by-path',
    handler: ({ res, req }) => {
      const days = clampInt((req.url.match(/[?&]days=(\d+)/) || [])[1], 30, 1, 90);
      const buckets = {};
      for (const r of load(days)) {
        const k = r.path || '(未知)';
        if (!buckets[k]) buckets[k] = { path: k, requests: 0, total_tokens: 0, failed: 0, cancelled: 0 };
        buckets[k].requests++;
        buckets[k].total_tokens += r.total_tokens || 0;
        if (isFailed(r)) buckets[k].failed++;
        if (isCancelled(r)) buckets[k].cancelled++;
      }
      const rows = Object.values(buckets).sort((a, b) => b.requests - a.requests);
      return sendJSON(res, 200, { days, rows });
    },
  },
  {
    method: 'GET',
    path: '/recent',
    handler: ({ res, req }) => {
      const limit = clampInt((req.url.match(/[?&]limit=(\d+)/) || [])[1], 50, 1, 200);
      const status = (req.url.match(/[?&]status=(\d+)/) || [])[1];
      const filter = status ? (r) => String(r.status) === status : null;
      const { rows, total } = reqlog.read({ limit, filter });
      return sendJSON(res, 200, { rows, total });
    },
  },
];

// dayKey 一并导出供单测直测（P67；与 accounts.aggregateExpiring 同一处置，无行为变化）
module.exports = { routes, dayKey };
