// src/body-limit.js - 请求体超限的「先回 413、再限时排空」（P1-7）
//
// 出处：docs/WORKBUDDY-FUSION.md P1-7（hub #799：「先返回 413，再在有限时间内
// 排空上传，避免连接重置吞掉响应」）。原实现（server.js 的 readBody）是
// **读完才回**：超过上限时把 chunks 丢掉、`req.resume()` 继续读，但要等 'end'
// 才 resolve——客户端若在传一个 100MB 的大包，413 会被拖到整个上传结束，
// 而中途的 RST 会让客户端只看到「连接被重置」，**看不到那句 413**，于是把它
// 当瞬态网络错误重试/换号重放（Qoder 那条「RST 放大成整池熔断」的教训同源）。
//
// 本模块的口径：
//   1. 一超限就 **立刻 resolve(null)**，handler 当场回 413（带 `Connection: close`
//      让客户端知道别再传了）；
//   2. 后台**限时**排空（默认 5s，`DUMATE_BODY_DRAIN_MS` 可调），到期直接
//      destroy——排空只是为了让内核缓冲与响应有机会送出去，不是义务读完；
//   3. 缓存语义保持原样：`req._rawBody`（鉴权阶段预读）优先返回，`req._bodyTooLarge`
//      短路（同一流只能消费一次）。
//
// 为什么单独成模块：server.js 是「一 require 就监听端口」的脚本，逻辑留在里面
// 就没法离线测。这里只做流的读法与超限处置，不碰响应对象。
const { intEnv } = require('./env-num');
const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_DRAIN_MS = 5000;

/** 请求体上限（`DUMATE_MAX_BODY_MB`，与 server.js 历史口径一致；非法值回落 32MB） */
function maxBodyBytes() {
  return intEnv('DUMATE_MAX_BODY_MB', 32, { min: 1 }) * 1024 * 1024;
}

/** 非流式上游响应体上限（`DUMATE_MAX_UPSTREAM_MB`，非法值回落 64MB，不能变 NaN） */
function maxUpstreamBytes() {
  return intEnv('DUMATE_MAX_UPSTREAM_MB', 64, { min: 1 }) * 1024 * 1024;
}

/** 排空时限（ms）：0 = 不排空，立即 destroy */
function drainMs() {
  // P9-D：与 maxBodyBytes/maxUpstreamBytes 同口径，用 intEnv 严格解析——
  // parseInt('12abc')=12、parseInt('1.5')=1 会静默取错值，这里非法值一律回落默认。
  return intEnv('DUMATE_BODY_DRAIN_MS', DEFAULT_DRAIN_MS, { min: 0 });
}

/**
 * 读请求体。
 * @param {import('http').IncomingMessage} req
 * @param {{maxBytes?:number, drain?:number, onTooLarge?:Function}} [opts]
 *   onTooLarge(size) 超限时同步回调一次（调用方可在此埋点；不要在里面写响应，
 *   响应由 handler 拿 null 之后发——保持「读」与「写」分离）
 * @returns {Promise<string|null>} null = 超限（或鉴权阶段已判超限）
 */
function readBody(req, opts = {}) {
  const cacheKey = '_rawBody';
  if (req._bodyTooLarge) return Promise.resolve(null);
  if (typeof req[cacheKey] === 'string') return Promise.resolve(req[cacheKey]);

  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : maxBodyBytes();
  const drainFor = Number.isFinite(opts.drain) ? opts.drain : drainMs();

  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let drainTimer = null;
    const finish = (v) => { if (!settled) { settled = true; if (drainTimer) clearTimeout(drainTimer); resolve(v); } };

    req.on('data', (c) => {
      if (settled) return;                       // 已判超限：后台排空阶段不再累积
      size += c.length;
      if (size > maxBytes) {
        req._bodyTooLarge = true;
        // P14-2：记下超限点已读到的字节数——413 前的等待预算按「还剩多少」给
        req._bodyBytesRead = size;
        chunks.length = 0;
        // 1) 立刻让 handler 拿到 null → 当场回 413
        finish(null);
        // 2) 后台限时排空：读掉内核里已到的数据，让响应有机会送出去
        try { req.resume(); } catch (e) { /* 已结束 */ }
        if (typeof opts.onTooLarge === 'function') {
          try { opts.onTooLarge(size); } catch (e) { /* 埋点失败不影响请求 */ }
        }
        if (drainFor > 0) {
          drainTimer = setTimeout(() => {
            try { req.destroy(); } catch (e) { /* 已销毁 */ }
          }, drainFor);
          if (drainTimer.unref) drainTimer.unref();
        } else {
          try { req.destroy(); } catch (e) { /* 已销毁 */ }
        }
        return;
      }
      chunks.push(c);
    });
    // P15-1：后台排空计时器必须在请求正常收尾时清掉——finish(null) 在超限当场就 resolve 了，
    // 排空计时器是之后才挂的，旧实现只有「超限 5s 后 destroy」这一条路，请求早已读完也仍
    // 挂着定时器；若 socket 被复用/长时间挂起，5s 后的 destroy 会砸在已收尾的请求上。
    const clearDrain = () => { if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; } };
    const finishPartial = () => {
      clearDrain();
      finish(req._bodyTooLarge ? null : Buffer.concat(chunks).toString('utf8'));
    };
    req.on('end', () => {
      clearDrain();
      if (req._bodyTooLarge) return finish(null);
      finish(Buffer.concat(chunks).toString('utf8'));
    });
    // 与 9084 P6-E 同口径：error / aborted 也收尾，避免客户端中途断开时 handler 悬挂
    req.on('error', finishPartial);
    req.on('aborted', finishPartial);
  });
}

// ==================== 413 前的等待预算（P14-2）====================
//
// P7-C 用**固定 100ms** 等「请求体走完再回 413」，堵的是「关连接时入站缓冲还有
// 未读字节 → 内核 RST → 客户端只看到 ECONNRESET、收不到 413」这条竞态（body-limit.js
// 头部引的 hub #799）。但它是时间常数：客户端被 CPU 饥饿时，超出上限后那截尾巴
// 可能 >100ms 才推完，服务端照样提前关连接，413 又被吞掉——2026-12-25 实测
// 4 路并发跑契约矩阵，12 次里 6 次在 [9080 × openai × body-too-large-413] 拿到
// `read ECONNRESET`，该格耗时 180ms（正好越过 100ms 窗口）。
//
// 现在的口径：按 **Content-Length 剩余量**给预算——
//   - 剩得少（≤8MB）：等到请求体真正走完（end/aborted/error/close），上限
//     min(DUMATE_BODY_DRAIN_MS, 2500ms)。这时客户端马上就能推完，等它 = 干净关闭。
//   - 剩得多：等也白等（100MB 上传不会在几百毫秒内结束），保持最小窗口先回 413。
//   - 没有 Content-Length（chunked）或没记到已读字节：不知道还剩多少，不赌，最小窗口。
// 仍是有界等待：最坏 2.5s 且不超过后台排空预算，大包上传不会退化成「读完才回」。
//
// **凡是回 413 + Connection: close 的出口都要先走这一步**（9080 的请求体与三个音频
// 上限、9084 的请求体与 countTokens，P14-2 起全部接上）——漏一个出口就等于留一条
// 「413 被 RST 吞掉」的路，而漏掉的表现只是偶发 ECONNRESET，不会报错。
const TOO_LARGE_TAIL_BYTES = 8 * 1024 * 1024;
const TOO_LARGE_WAIT_MIN_MS = 100;
const TOO_LARGE_WAIT_MAX_MS = 2500;

/**
 * 413 前允许等多久。
 * @param {import('http').IncomingMessage} req
 * @param {{tailBytes?:number, minMs?:number, maxMs?:number}} [opts]
 * @returns {number} 毫秒
 */
function tooLargeWaitMs(req, opts = {}) {
  const minMs = Number.isFinite(opts.minMs) ? opts.minMs : TOO_LARGE_WAIT_MIN_MS;
  const declared = Number(req && req.headers && req.headers['content-length']);
  const read = Number(req && req._bodyBytesRead);
  if (!Number.isFinite(declared) || declared <= 0) return minMs;
  if (!Number.isFinite(read) || read < 0) return minMs;
  const tailBytes = Number.isFinite(opts.tailBytes) ? opts.tailBytes : TOO_LARGE_TAIL_BYTES;
  if (declared - read > tailBytes) return minMs;
  const cap = Number.isFinite(opts.maxMs) ? opts.maxMs : Math.min(drainMs(), TOO_LARGE_WAIT_MAX_MS);
  return Math.max(minMs, cap);
}

/** 413 前等请求体走完（预算见 tooLargeWaitMs）。返回 Promise<void>。 */
function waitForTooLargeDrain(req, opts = {}) {
  return waitForBodyEnd(req, tooLargeWaitMs(req, opts));
}

/**
 * 回 413 前的短等待（P7-C）：超限判定后请求体可能还有在途字节，立刻关连接会让
 * 内核用 RST 丢弃尚未读走的缓冲，客户端只看到 ECONNRESET、收不到 413（实测 1.2MB
 * 载荷约 1/4 概率）；等请求 end / 上限（默认 100ms）再回响应，既不让大上传无限等，
 * 又能让 413 稳定送达。
 */
function waitForBodyEnd(req, maxMs = 100) {
  return new Promise((resolve) => {
    if (!req || typeof req.once !== 'function') return resolve();
    if (req.complete || req.readableEnded || req.destroyed) return resolve();
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(finish, Math.max(0, Number(maxMs) || 0));
    if (timer.unref) timer.unref();
    req.once('end', finish);
    req.once('aborted', finish);
    req.once('error', finish);
    req.once('close', finish);
  });
}

/** 读干净（不需要内容时用）：超限/正常都只关心「流走完了」 */
function drain(req) {
  return new Promise((resolve) => {
    try { req.resume(); } catch (e) { return resolve(); }
    req.on('end', resolve);
    req.on('aborted', resolve);
  });
}

module.exports = {
  DEFAULT_MAX_BODY_BYTES, DEFAULT_DRAIN_MS,
  TOO_LARGE_TAIL_BYTES, TOO_LARGE_WAIT_MIN_MS, TOO_LARGE_WAIT_MAX_MS,
  maxBodyBytes, maxUpstreamBytes, drainMs,
  readBody, drain, waitForBodyEnd, tooLargeWaitMs, waitForTooLargeDrain,
};
