// src/anthropic-models.js - Anthropic Models API 形状/分页的共享纯函数
//
// 9080（src/server.js）与 9084 遗留入口（src/web-gateway.js）共用同一份：
// `/v1/models` 与 `/v1/models/{id}` 靠 **anthropic-version 请求头**区分
// Anthropic / OpenAI 形状（不能按 x-api-key 判断——本仓 keys.tokenFromHeaders
// 本来就接受 x-api-key 给 OpenAI 兼容客户端）。
//
// 口径（P4 批 A 项定案，P6 抽成共享模块，逐字段保持不变）：
//   - Anthropic Model 对象只保留协议定义的四个字段：type/id/display_name/created_at
//   - list：limit 默认 20 / 上限 1000（超限夹取，非法值 400）；after_id / before_id
//     游标找不到回 400（不静默从头开始）；has_more 反向翻页口径
//   - 错误体：400→invalid_request_error，404→not_found_error，其它→api_error
'use strict';

function isAnthropicModelsRequest(req) {
  return !!(req && req.headers && req.headers['anthropic-version']);
}

/** OpenAI 模型行 → Anthropic Model 对象（只保留协议定义的四个字段，不塞扩展字段） */
function toAnthropicModel(m) {
  const created = Number(m && m.created);
  const created_at = Number.isFinite(created) && created > 0
    ? new Date(created * 1000).toISOString()
    : new Date().toISOString();
  const id = String(m.id);
  return { type: 'model', id, display_name: m.name || id, created_at };
}

/** Anthropic Models 路径的 400/404 错误体（与 9080 P4 的 sendAnthropicModelError 同形） */
function anthropicModelErrorBody(status, message) {
  return {
    type: 'error',
    error: {
      type: status === 400 ? 'invalid_request_error' : (status === 404 ? 'not_found_error' : 'api_error'),
      message,
    },
  };
}

// Anthropic 清单分页：`limit` 默认 20 / 上限 1000（超限夹取，非法值 400）；
// `after_id` / `before_id` 是模型 id 游标，不存在回 400（不静默从头开始）。
// `has_more`：before_id 单独使用时表示「游标之前还有更多」（反向翻页），其余按
// 正向切片尾部是否还有剩余判。顺序 = 传入 rows 的顺序（与 OpenAI 清单一致）。
function sliceAnthropicModels(req, rows) {
  let sp;
  try { sp = new URL(req.url || '/v1/models', 'http://localhost').searchParams; }
  catch (e) { sp = new URLSearchParams(); }
  const bad = (message) => ({ error: message });
  let limit = 20;
  if (sp.has('limit')) {
    const raw = sp.get('limit');
    if (!/^\d+$/.test(raw) || Number(raw) < 1) return bad('limit 必须是正整数');
    limit = Math.min(1000, Number(raw));
  }
  const afterId = sp.get('after_id');
  const beforeId = sp.get('before_id');
  let start = 0;
  let end = rows.length;
  if (afterId) {
    const idx = rows.findIndex((m) => String(m.id) === afterId);
    if (idx < 0) return bad(`after_id: 找不到模型 ${afterId}`);
    start = idx + 1;
  }
  if (beforeId) {
    const idx = rows.findIndex((m) => String(m.id) === beforeId);
    if (idx < 0) return bad(`before_id: 找不到模型 ${beforeId}`);
    end = idx;
  }
  if (end < start) end = start;
  const slice = rows.slice(start, Math.min(end, start + limit));
  const pageEnd = start + slice.length;
  const hasMore = beforeId && !afterId ? start > 0 : pageEnd < end;
  return {
    page: {
      data: slice.map(toAnthropicModel),
      has_more: hasMore,
      first_id: slice.length ? String(slice[0].id) : null,
      last_id: slice.length ? String(slice[slice.length - 1].id) : null,
    },
  };
}

module.exports = {
  isAnthropicModelsRequest,
  toAnthropicModel,
  anthropicModelErrorBody,
  sliceAnthropicModels,
};
