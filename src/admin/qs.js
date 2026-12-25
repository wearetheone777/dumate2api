// src/admin/qs.js - 管理端 query/path 参数的**安全解码**（P26-1）
//
// 背景：管理端有四十多处「把 URL 里的原始字符串直接交给 decodeURIComponent」。
// decodeURIComponent 对残缺百分号编码（%zz、末尾一个 %、截断的多字节序列 %E0%A4%A）
// 会抛 URIError: URI malformed；handler 不接就是 rejection → admin/server.js 的
// catch → 500 {error:"internal_error"}。触发条件是**未认证也能构造**的输入：
// 一个客户端输入错误被报成服务端内部错误。
//
// 两个口径，按用途分（不要合并成一个）：
//   - safeDecode：宽松解码，永不抛。null/undefined → ''；解码失败 → **原样返回**。
//     给「结果直接参与字符串运算」的调用点用（region= 后接 .toLowerCase()、
//     model= 后接 .replace()）：返回类型不变成 null，语义只从「抛错」变「不抛」。
//     坏值于是落进各 handler 已有的「未知值 → 缺省」分支（channel 归一化后为空
//     = 全部通道、region 不匹配 = 全量），与 P25 的「坏值视同未给」同一效果。
//   - decodeParam：分页/枚举参数用，缺失或解码失败一律 null（= 该参数没给）。
//     P25 在 reqlogs 里定下这个语义，这里收口成唯一实现。
'use strict';

function safeDecode(raw) {
  if (raw === undefined || raw === null) return '';
  const s = String(raw);
  try {
    return decodeURIComponent(s);
  } catch (e) {
    return s;
  }
}

function decodeParam(raw) {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch (e) {
    return null;
  }
}

module.exports = { safeDecode, decodeParam };
