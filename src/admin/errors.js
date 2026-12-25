// src/admin/errors.js - 管理端「请求错 / 服务错」的分类（P26-2）
//
// 改前：admin/server.js 的两个 catch 把**任何**异常都收成 500 {error:"internal_error"}，
// 调用方分不清「我传错了」与「服务炸了」。
//
// 本批口径（最小改动，只分类、不改字段形状）：
//   RequestError(status, code)  调用方明确抛出的请求错 → 原状态码 + {error: code}
//   URIError                    decodeURIComponent 的 URI malformed → 400 invalid_encoding
//   其它                         未知异常 → 调用方沿用旧行为 500 internal_error
//
// 为什么用 instanceof 而不是读 err.status：admin 的异常全部同进程抛出，
// 不跨进程/不跨序列化边界；读 err.status 会让任何第三方库里带 status 字段的
// 错误（比如 fetch 的错误对象）被误判成 4xx。
// 形状约束：响应体仍是 { error: <string> }，不新增 message/detail 字段——
// 已有 4xx/5xx 的字段形状与前端解析不能变。
'use strict';

class RequestError extends Error {
  constructor(status, code, detail) {
    super(detail || code);
    this.name = 'RequestError';
    this.status = status;
    this.code = code;
  }
}

function requestError(status, code, detail) {
  return new RequestError(status, code, detail);
}

/** 把异常归成 {status, body}；null = 调用方按旧行为回 500 internal_error */
function classifyError(err) {
  if (err instanceof RequestError) {
    const status = Number(err.status);
    if (status >= 400 && status < 600) {
      return { status, body: { error: String(err.code || 'bad_request') } };
    }
  }
  if (err instanceof URIError) {
    return { status: 400, body: { error: 'invalid_encoding' } };
  }
  return null;
}

module.exports = { RequestError, requestError, classifyError };
