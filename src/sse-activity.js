// src/sse-activity.js - SSE 流的「真实正文」活动识别（2026-12-17，P0-2）
//
// 背景（nircikt/magpie-dumate 2026-12-08 作者实测）：搭子被限流时上游可能先回
// HTTP 200 + text/event-stream，随后只发 `: keepalive` 注释心跳（甚至空 `data:`
// 行），正文永不出现——只看 socket 是否有包会被心跳无限续期，客户端要挂到
// 70~90 秒甚至更久，整条串行队列也被堵死。
//
// 本模块是有状态的跨分片行状态机（不是逐块正则）：
//   - `:` 注释行、空行、空白、`data:` 后只有空白/直接换行的空事件 → 不算正文；
//   - 真正的 `data: {...}` / `event:` / 其它字段行 → 算正文；
//   - 标签/前缀可能被拆在两个 chunk 里，状态跨 feed 保持；
//   - 只做判定，不改写/不缓存字节（调用方决定是否扣住前导心跳）。
'use strict';

function createSseActivityTracker() {
  let atLineStart = true;
  let inComment = false;
  let inData = false;
  let prefixIdx = 0;
  const DATA_PREFIX = 'data:';

  /** 喂一个 chunk（string），返回本块里是否出现了真实正文 */
  function feed(chunk) {
    const s = String(chunk == null ? '' : chunk);
    let real = false;
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (inComment) {
        if (ch === '\n') {
          inComment = false;
          atLineStart = true;
          prefixIdx = 0;
        }
        continue;
      }
      if (atLineStart) {
        if (ch === '\n') continue;        // 空行（帧分隔）
        if (ch === '\r') continue;        // CRLF 的 CR
        if (ch === ' ' || ch === '\t') continue; // 容忍行首空白
        if (prefixIdx === 0 && ch === ':') {
          inComment = true;
          atLineStart = false;
          prefixIdx = 0;
          continue;
        }
        if (prefixIdx < DATA_PREFIX.length && ch === DATA_PREFIX[prefixIdx]) {
          prefixIdx += 1;
          if (prefixIdx === DATA_PREFIX.length) {
            inData = true;
            atLineStart = false;
            prefixIdx = 0;
          }
          continue;
        }
        // 不是 data: 前缀（可能是 event:/id:/retry:，也可能是残缺的 data 前缀后接别的字符）
        prefixIdx = 0;
        if (ch === ':' || ch === '\n' || ch === '\r') continue;
        real = true;
        atLineStart = false;
        inData = false;
        continue;
      }
      // 行中
      if (ch === '\n') {
        atLineStart = true;
        inData = false;
        prefixIdx = 0;
        continue;
      }
      if (ch === '\r') continue;
      if (inData) {
        if (!/\s/.test(ch)) real = true;
      } else {
        real = true;
      }
    }
    return real;
  }

  return { feed };
}

module.exports = { createSseActivityTracker };
