// src/sse-write.js - 流式/响应写入安全守卫（P7-E，9084 与 google.js 共用）
//
// 背景：客户端中途断开或上游错误后收尾逻辑仍想补发事件时，直接 res.writeHead /
// res.write / res.end 会抛 ERR_STREAM_WRITE_AFTER_END / ERR_STREAM_DESTROYED；
// 流式 res 的 'error' 无监听就是未捕获异常，会把整个网关进程打挂（CLAUDE.md 踩过）。
//
// 口径：writableEnded / destroyed 时跳过；headersSent 后不再 writeHead；写操作
// try/catch 吞掉并返回 false；假 res 缺标志位（undefined）视为可写，兼容单测桩。
'use strict';

function canWrite(res) {
  return !!res && !res.writableEnded && !res.destroyed;
}

function safeWriteHead(res, statusCode, headers) {
  if (!canWrite(res) || res.headersSent) return false;
  try {
    res.writeHead(statusCode, headers);
    return true;
  } catch (e) { return false; }
}

function safeWrite(res, chunk) {
  if (!canWrite(res)) return false;
  try {
    res.write(chunk);
    return true;
  } catch (e) { return false; }
}

function safeEnd(res, chunk) {
  if (!canWrite(res)) return false;
  try {
    if (chunk === undefined) res.end();
    else res.end(chunk);
    return true;
  } catch (e) { return false; }
}

/**
 * 1xx 过渡响应（默认 102 Processing）：**最终状态码之前**唯一合法的「往连接上喂字节」手段。
 *
 * 背景（P20-2）：SSE 的 `: ping` 是**响应体**里的注释行，必须先发 200 头才能写；而一旦
 * 发了 200，上游随后给不出任何东西就只能回「200 + 0 字节」——正是 P18 要消灭的那一格。
 * 102 不提交最终状态码，零字节收尾仍可改回 502；HTTP/1.1 客户端按规范忽略 1xx
 * （Node 的 `information` 事件 / undici / Go net/http 都不把它当最终响应）。
 * HTTP/1.0 不许 1xx，直接不发。
 */
function safeInfo(res, statusCode = 102) {
  if (!canWrite(res) || res.headersSent) return false;
  const req = res.req;
  if (req && req.httpVersionMajor === 1 && req.httpVersionMinor === 0) return false;
  try {
    if (statusCode === 102) {
      if (typeof res.writeProcessing !== 'function') return false;
      res.writeProcessing();
      return true;
    }
    if (statusCode === 103) {
      if (typeof res.writeEarlyHints !== 'function') return false;
      res.writeEarlyHints({});
      return true;
    }
    return false;
  } catch (e) { return false; }
}

/**
 * 首帧前的 1xx 保活（P21-1）：把「等上游首字节」这段静默用 102 Processing 填住。
 *
 * 判据与 P20 的 google.js 一致（见 docs/superpowers/specs/2026-12-25-p21-*.md）：
 *   - **最终状态码之前**唯一合法的「往连接上喂字节」手段是 1xx；
 *   - 102 不提交最终状态码（Node 的 writeProcessing 之后 headersSent 仍是 false），
 *     所以零字节收尾照样能回 4xx/5xx 封套——不会退回 P18 要消灭的「200 空体」。
 *
 * 自停条件（任一命中即停，不再空转）：
 *   - headersSent（最终头已发，再发 1xx 是协议违规）；
 *   - writableEnded / destroyed（连接已收）；
 *   - safeInfo 返回 false（HTTP/1.0 不许 1xx、无 writeProcessing、写失败）。
 *
 * @param {object} res http.ServerResponse（或带同名字段的测试桩）
 * @param {{ms?:number,statusCode?:number}} [opts] ms 缺省读 DUMATE_INFO_KEEPALIVE_MS（默认 5000）
 * @returns {{stop:function, ms:number}}
 */
function startInfoKeepalive(res, opts = {}) {
  const raw = opts.ms != null ? opts.ms : process.env.DUMATE_INFO_KEEPALIVE_MS;
  const ms = Math.max(10, Number(raw) > 0 ? Number(raw) : 5000);
  // P22-1：延迟启动窗口（毫秒）。0（缺省）= 立刻起，P20/P21 的流式口径逐字不变；
  // 非流式由 startDeferredInfoKeepalive 给窗口（默认 3s，且 P38 起默认整体关闭），
  // 见该函数注释。
  const graceRaw = opts.graceMs != null ? opts.graceMs : 0;
  const graceMs = Math.max(0, Number(graceRaw) > 0 ? Number(graceRaw) : 0);
  const statusCode = opts.statusCode || 102;
  let timer = null;
  let graceTimer = null;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    if (timer) { clearInterval(timer); timer = null; }
  };
  const tick = () => {
    if (stopped) return;
    if (!canWrite(res) || res.headersSent) return stop();
    if (!safeInfo(res, statusCode)) return stop();
  };
  const startTicking = () => {
    timer = setInterval(tick, ms);
    if (timer.unref) timer.unref();
  };
  if (graceMs > 0) {
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (stopped) return;
      tick();
      // tick 里可能已经自停（headersSent / 连接已收 / HTTP/1.0），那就不要再起间隔
      if (!stopped) startTicking();
    }, graceMs);
    if (graceTimer.unref) graceTimer.unref();
  } else {
    startTicking();
  }
  if (typeof res.once === 'function') res.once('close', stop);
  return { stop, ms, graceMs };
}

/** 非流式保活的延迟窗口：默认 3000ms，显式 0 = 不延迟（退回流式口径） */
function infoKeepaliveGraceMs() {
  const n = Number(process.env.DUMATE_INFO_KEEPALIVE_GRACE_MS);
  return Number.isFinite(n) && n >= 0 ? n : 3000;
}

/**
 * 非流式 1xx 保活的开关（P23-1 引入，P38 默认值翻转）。
 *
 * 为什么需要开关：2026-12-25 用**真实客户端**逐个实测验出 python 那一栈
 * （标准库 http.client → urllib3 2.x → requests 2.31）把 **102 当成最终响应**：
 * 200~300ms 就返回 status=102 + 空正文，请求等于失败。这是客户端违反 RFC 9110
 * （1xx 必须忽略、不得当最终响应），不是网关违反协议——curl 8.5 / GNU wget /
 * Node http / undici 全部正常（证据见 docs/LANDING-2026-12-25-P23.md）。
 *
 * 「降低频率」救不了它（只要发过一个 1xx 就够它提前结束），所以只有一个能整段
 * 开关的选择；2026-12-27 owner 拍板**默认关**（P38）：
 *
 *   DUMATE_INFO_KEEPALIVE_NONSTREAM=1|on|true|yes → 非流式发 102（显式开）
 *   未设置 / 空值 / 0|off|false|no / 其它任何值 → 不发（默认关；非法值 fail-safe 关）
 *
 * 注意语义是**白名单开**：写错值（如 enabled、truee）只会保持关闭，不会反过来
 * 打开。作用域只到 startDeferredInfoKeepalive（非流式）；流式那份
 * startInfoKeepalive 是 P20/P21 的既定口径（客户端本来就在吃 SSE），不受这个
 * 开关管。
 */
const NONSTREAM_KEEPALIVE_ON = new Set(['1', 'on', 'true', 'yes']);
function nonStreamKeepaliveEnabled() {
  const raw = process.env.DUMATE_INFO_KEEPALIVE_NONSTREAM;
  const v = String(raw == null ? '' : raw).trim().toLowerCase();
  return NONSTREAM_KEEPALIVE_ON.has(v);
}

/**
 * P22-1：**非流式**长等待的 1xx 保活。判据、自停条件与流式那份完全一致（同一个
 * startInfoKeepalive），只多一个「延迟启动」窗口：
 *
 *   - 非流式请求要等上游整包返回才发头，静默时长 = 整个上游耗时；
 *   - 但 1xx 在非流式客户端上的兼容性不如 SSE 客户端那样被充分验证过（P21 因此
 *     刻意只给流式补）。折中办法是不赌兼容性：**快请求根本收不到 1xx**。
 *     历史账本实测非流式 p50 1.4s / p90 3.7s，3s 窗口内绝大多数请求已经返回；
 *     只有真慢的（实测有过 50.6s 的零字节静默）才吃到保活。
 *
 * 窗口内请求正常结束 → stop() 清掉刚起的定时器，一个字节都不多发。
 *
 * P38（2026-12-28）：整段开关默认改为**关**——本函数在未显式打开时直接返回
 * no-op 句柄，下面的窗口与时序只在 DUMATE_INFO_KEEPALIVE_NONSTREAM 显式开时生效。
 */
function startDeferredInfoKeepalive(res, opts = {}) {
  // P23-1：整段关掉时返回**同形状的 no-op 句柄**（stop 可随时调、graceMs 照报），
  // 调用点（9080 一处 + 9084 三处）不需要知道开关存在。P38 起缺省即走这条。
  if (!nonStreamKeepaliveEnabled()) return { stop() {}, ms: 0, graceMs: 0, disabled: true };
  return startInfoKeepalive(res, Object.assign({}, opts, {
    graceMs: opts.graceMs != null ? opts.graceMs : infoKeepaliveGraceMs(),
  }));
}

module.exports = {
  safeWriteHead, safeWrite, safeEnd, safeInfo,
  startInfoKeepalive, infoKeepaliveGraceMs, startDeferredInfoKeepalive,
  nonStreamKeepaliveEnabled,
};
