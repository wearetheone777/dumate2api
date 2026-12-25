// src/direct-error.js - 直连通道失败的封套选择与安全发送（P16）
//
// 背景：`respondDirectError` 曾经不管请求路径，一律回 OpenAI 形状
// `{error:{message,type:'api_error'}}`——Anthropic 客户端（Claude Code）读不到
// `error.type` 就无法判重试，Google 客户端（Gemini SDK）读不到数字 `code`/`status`
// 就无法判可重试。四条直连通道（qianfan/qwenwork/traework/qoder/workbuddy）共用
// 这一个收尾，所以错一次就是「三个协议同时错」。
//
// 这里只做两件事，且都不含业务判断：
//   1. directErrorResponse：封套交给 protocol-error.upstreamErrorBody（与 9080 其它
//      上游失败出口、9084 全部失败出口**同一份**），Retry-After 交给 retryAfterHeaders。
//   2. safeSendErrorJSON：headersSent 后不得再 writeHead。旧代码直接调 sendJSON，
//      dispatchDirect 的注释却写着「由它内部吞」——实际会抛 ERR_HTTP_HEADERS_SENT。
'use strict';
const { upstreamErrorBody, retryAfterHeaders } = require('./protocol-error');

/**
 * 直连通道失败的响应描述。
 * @param {object} req 入站请求（取 url / headers 判协议封套）
 * @param {number} status 上游给出的状态码（缺省 502）
 * @param {string} message 上游错误文案
 * @param {number} [retryAfterMs] 上游给的等待时长（仅 429/503 常见）
 * @returns {{status:number, body:object, headers:object|null}}
 */
function directErrorResponse(req, status, message, retryAfterMs) {
  const url = (req && req.url) || '';
  const out = upstreamErrorBody(req, url, status, message);
  return { status: out.status, body: out.body, headers: retryAfterHeaders(retryAfterMs) };
}

/**
 * 已发头/已结束的响应不能再写状态码与 body，但必须收尾——否则客户端会挂在
 * 半开的连接上（表现为「请求永远不结束」）。
 * @returns {*} sendJSON 的返回值；发生了不能写的情况时为 false
 */
function safeSendErrorJSON(res, out, sendJSON) {
  if (res && (res.headersSent || res.writableEnded)) {
    if (res.headersSent && !res.writableEnded) {
      try { res.end(); } catch (e) { /* 已结束 / 已销毁 */ }
    }
    return false;
  }
  return sendJSON(res, out.status, out.body, out.headers);
}

module.exports = { directErrorResponse, safeSendErrorJSON };
