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

module.exports = { safeWriteHead, safeWrite, safeEnd };
