// src/admin/routes/bulk.js - 批量打上游的并发闸 + 每条超时 + 整体截止（审计 2026-12-28）
//
// 为什么集中在这里：账号一多，对全量账号 `Promise.all` 或串行遍历有两类问题——
//   ① `Promise.all` 把所有账号同时打向同一上游：瞬间并发爆炸，触发风控/限流，
//      反而更慢、更容易失败；
//   ② 串行遍历时单条上游挂起没有上限，整个请求无限期悬着（客户端一直转圈）。
// 统一给「并发上限 + 单条超时 + 整体截止时刻」三件套，各路由只描述单条任务，
// 不再各写一份 `Promise.all` / 裸 `for`。
//
// **不取消上游**：底层 API 大多没有 AbortController，超时只能说「不再等它」，
// 无法真正中止。调用方要按「超时 = 该条如实失败」处置，不要补 0/编数。

/**
 * 在 items 上跑 fn，同时最多 limit 条并发；结果按入参顺序返回。
 * 单条 fn 抛出会冒到 mapLimit 的 Promise——需要逐条兜底的调用方自己 try/catch。
 */
async function mapLimit(items, limit, fn) {
  const arr = Array.from(items || []);
  const out = new Array(arr.length);
  const n = Math.max(1, Math.min(Number(limit) || 1, arr.length || 1));
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= arr.length) return;
      out[i] = await fn(arr[i], i);
    }
  }
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

/**
 * 跑一条任务并加超时。返回统一形状 `{ ok, value }` 或 `{ ok:false, error, timedOut }`，
 * **永不 reject**（超时/异常都收进返回体），调用方只需判 `ok`。
 *
 * 用 `fn`（工厂）而非现成 promise：超时胜出后底层 promise 仍会自然结束，
 * 其 reject 已被内部 catch 吞掉，不会变成未处理拒绝。
 */
function runBounded(fn, ms) {
  const p = Promise.resolve().then(fn);
  const settle = p.then((value) => ({ ok: true, value })).catch((error) => ({ ok: false, error }));
  const t = Number(ms);
  if (!(t > 0)) return settle;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: new Error('timeout'), timedOut: true }), t);
    if (timer.unref) timer.unref();
  });
  return Promise.race([settle, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 整体截止时刻（默认 30s）。每条用 `dl.bounded(fn)` 起时，超时预算取
 * 「剩余到截止时刻」——先跑完的条目越快，后面条目拿到的预算越多；到点后
 * 新起的条目立刻判超时（remaining≈0）。
 */
function deadline(ms = 30000) {
  const end = Date.now() + Math.max(0, Number(ms) || 0);
  return {
    expired: () => Date.now() >= end,
    remaining: () => Math.max(0, end - Date.now()),
    bounded: (fn) => runBounded(fn, Math.max(1, end - Date.now())),
  };
}

module.exports = { mapLimit, runBounded, deadline };
