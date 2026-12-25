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

module.exports = { safeWriteHead, safeWrite, safeEnd, safeInfo };
