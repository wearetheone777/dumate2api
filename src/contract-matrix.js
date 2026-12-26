// src/contract-matrix.js - 跨协议契约矩阵的纯数据与断言辅助（P10，仅测试使用）
//
// 本模块只服务 test/contract-matrix.test.js：
//   - ENTRIES / PROTOCOL_IDS / EXPECTED_CATALOG / GOOGLE_DROP_IDS：矩阵维度与默认目录
//   - KNOWN_DIVERGENCE_TODO：只测不修批次的 4 个已知不一致格（严格断言，默认以 todo 展示）
//   - cellId / withCell：矩阵格命名与失败定位
//   - assertEnvelope / assertModelList / assertRetrieveModel / stableListSignature / assertRecentIso：
//     协议封套与清单字段的纯断言辅助
// 不含业务逻辑、不 require 运行时模块、不读盘、不发请求；不得被 src 运行时引用。
'use strict';
const assert = require('node:assert');

const ENTRIES = Object.freeze([{ id: '9080' }, { id: '9084' }]);
const PROTOCOL_IDS = Object.freeze(['openai', 'anthropic', 'google']);

const EXPECTED_CATALOG = Object.freeze({
  '9080': Object.freeze({
    ids: Object.freeze(['model-text', 'model-artifact-validate', 'glm-5', 'dumate-points']),
    ownedBy: (id) => (id === 'dumate-points' ? 'dumate-proxy' : 'dumate'),
  }),
  '9084': Object.freeze({
    ids: Object.freeze(['model-text', 'kimi-k31', 'glm-53', 'glm-53-flash', 'deepseek-v4-pro', 'deepseek-v41-flash', 'qwen38-flash']),
    ownedBy: () => 'dumate-web',
  }),
});

const GOOGLE_DROP_IDS = Object.freeze({
  '9080': Object.freeze(['dumate-points']),
  '9084': Object.freeze([]),
});

function cellId(entryId, protocolId, scenario) {
  return `[${entryId} × ${protocolId} × ${scenario}]`;
}

// P12 批：P10-1（9080 region key 误返 503）与 P10-2（9084 重复 /v1 缺 code/hint）
// 已修复，4 个已知不一致格移除，默认模式严格断言。见 docs/LANDING-2026-12-25-P12.md。
const KNOWN_DIVERGENCE_TODO = Object.freeze({});

function withCell(cell, fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      if (err && typeof err === 'object' && typeof err.message === 'string' && !err.message.includes(cell)) {
        err.message = `${cell} ${err.message}`;
      }
      throw err;
    }
  };
}

function shapeFor(protocol, status) {
  if (protocol === 'anthropic') return 'anthropic';
  if (protocol === 'google') {
    // P5 锁定：Google 路径的鉴权类错误（401/403/429）保持 OpenAI 形状
    return (status === 401 || status === 403 || status === 429) ? 'openai' : 'google';
  }
  return 'openai';
}

function assertEnvelope(protocol, res, spec) {
  assert.ok(res && typeof res === 'object', '响应对象缺失');
  const label = `${protocol}/${spec.status}`;
  assert.strictEqual(res.status, spec.status, `${label}: HTTP 状态码（body=${typeof res.text === 'string' ? res.text.slice(0, 300) : ''}）`);
  const body = res.json;
  assert.ok(body && typeof body === 'object' && !Array.isArray(body), `${label}: 响应体必须是 JSON 对象`);
  const shape = shapeFor(protocol, spec.status);
  const checkMessage = (msg) => {
    if (spec.message instanceof RegExp) assert.match(String(msg || ''), spec.message, `${label}: message 应匹配 ${spec.message}`);
    else assert.strictEqual(msg, spec.message, `${label}: message 不匹配`);
  };
  if (shape === 'anthropic') {
    assert.deepStrictEqual(Object.keys(body).sort(), ['error', 'type'], `${label}: Anthropic 顶层键`);
    assert.strictEqual(body.type, 'error', `${label}: Anthropic type`);
    const e = body.error;
    assert.ok(e && typeof e === 'object', `${label}: Anthropic error 对象缺失`);
    const expectKeys = ['message', 'type'];
    if (spec.code !== undefined) expectKeys.push('code');
    if (spec.resetAt) expectKeys.push('reset_at');
    // 429 的来源标记（issue #35）：只在 spec.source 给了时才允许该键出现。
    if (spec.source) expectKeys.push('source');
    assert.deepStrictEqual(Object.keys(e).sort(), expectKeys.sort(), `${label}: Anthropic error 键集合`);
    assert.strictEqual(e.type, spec.anthType, `${label}: Anthropic error.type`);
    checkMessage(e.message);
    if (spec.code !== undefined) assert.strictEqual(e.code, spec.code, `${label}: Anthropic error.code`);
    if (spec.resetAt) assert.ok(Number.isFinite(e.reset_at) && e.reset_at > Date.now(), `${label}: reset_at 应为未来时间戳`);
    if (spec.source) assert.strictEqual(e.source, spec.source, `${label}: Anthropic error.source`);
    return body;
  }
  if (shape === 'google') {
    assert.deepStrictEqual(Object.keys(body).sort(), ['error'], `${label}: Google 顶层键`);
    const e = body.error;
    const expectKeys = ['code', 'message', 'status'];
    if (spec.source) expectKeys.push('source');
    assert.deepStrictEqual(Object.keys(e).sort(), expectKeys.sort(), `${label}: Google error 键集合`);
    assert.strictEqual(e.code, spec.status, `${label}: Google error.code`);
    assert.strictEqual(e.status, spec.googleStatus, `${label}: Google error.status`);
    checkMessage(e.message);
    if (spec.source) assert.strictEqual(e.source, spec.source, `${label}: Google error.source`);
    return body;
  }
  assert.strictEqual(body.type, undefined, `${label}: OpenAI 形状不得带顶层 type`);
  assert.deepStrictEqual(Object.keys(body).sort(), ['error'], `${label}: OpenAI 顶层键`);
  const e = body.error;
  assert.ok(e && typeof e === 'object', `${label}: OpenAI error 对象缺失`);
  const expectKeys = ['message', 'type'];
  if (spec.code !== undefined) expectKeys.push('code');
  if (spec.resetAt) expectKeys.push('reset_at');
  if (spec.source) expectKeys.push('source');
  assert.deepStrictEqual(Object.keys(e).sort(), expectKeys.sort(), `${label}: OpenAI error 键集合`);
  assert.strictEqual(e.type, spec.oaiType, `${label}: OpenAI error.type`);
  checkMessage(e.message);
  if (spec.code !== undefined) assert.strictEqual(e.code, spec.code, `${label}: OpenAI error.code`);
  if (spec.resetAt) assert.ok(Number.isFinite(e.reset_at) && e.reset_at > Date.now(), `${label}: reset_at 应为未来时间戳`);
  if (spec.source) assert.strictEqual(e.source, spec.source, `${label}: OpenAI error.source`);
  return body;
}

function assertRecentIso(iso, label) {
  assert.strictEqual(typeof iso, 'string', `${label || 'created_at'} 应为 ISO 字符串`);
  const ms = Date.parse(iso);
  assert.ok(Number.isFinite(ms), `${label || 'created_at'} 应可解析：${iso}`);
  assert.ok(Math.abs(Date.now() - ms) <= 60000, `${label || 'created_at'} 应接近当前时间：${iso}`);
}

function assertRecentEpoch(seconds, label) {
  assert.ok(Number.isInteger(seconds), `${label || 'created'} 应为整数秒`);
  assert.ok(Math.abs(seconds - Math.floor(Date.now() / 1000)) <= 60, `${label || 'created'} 应接近当前时间：${seconds}`);
}

function assertModelList(protocol, body, entryId) {
  const spec = EXPECTED_CATALOG[entryId];
  assert.ok(spec, '未知入口：' + entryId);
  if (protocol === 'openai') {
    assert.deepStrictEqual(Object.keys(body).sort(), ['data', 'object']);
    assert.strictEqual(body.object, 'list');
    assert.ok(Array.isArray(body.data));
    assert.deepStrictEqual(body.data.map((m) => m.id), spec.ids);
    for (const row of body.data) {
      assert.strictEqual(row.object, 'model');
      assert.strictEqual(row.type, undefined);
      assertRecentEpoch(row.created, `${entryId} openai ${row.id} created`);
      assert.strictEqual(row.owned_by, spec.ownedBy(row.id), `${entryId} openai ${row.id} owned_by`);
    }
    return;
  }
  if (protocol === 'anthropic') {
    assert.deepStrictEqual(Object.keys(body).sort(), ['data', 'first_id', 'has_more', 'last_id']);
    assert.ok(Array.isArray(body.data));
    assert.deepStrictEqual(body.data.map((m) => m.id), spec.ids);
    for (const row of body.data) {
      assert.deepStrictEqual(Object.keys(row).sort(), ['created_at', 'display_name', 'id', 'type']);
      assert.strictEqual(row.type, 'model');
      assert.ok(typeof row.display_name === 'string' && row.display_name.length > 0);
      assertRecentIso(row.created_at, `${entryId} anthropic ${row.id} created_at`);
    }
    assert.strictEqual(body.has_more, false);
    assert.strictEqual(body.first_id, spec.ids[0]);
    assert.strictEqual(body.last_id, spec.ids[spec.ids.length - 1]);
    return;
  }
  assert.deepStrictEqual(Object.keys(body), ['models']);
  assert.ok(Array.isArray(body.models));
  const drop = new Set(GOOGLE_DROP_IDS[entryId] || []);
  const expectedGoogleIds = spec.ids.filter((id) => !drop.has(id));
  assert.deepStrictEqual(body.models.map((m) => m.model_call_name), expectedGoogleIds);
  for (const row of body.models) {
    assert.deepStrictEqual(Object.keys(row).sort(), ['displayName', 'model_call_name', 'name', 'owned_by', 'supportedGenerationMethods']);
    assert.strictEqual(row.name, 'models/' + row.model_call_name);
    assert.ok(typeof row.displayName === 'string' && row.displayName.length > 0);
    assert.deepStrictEqual(row.supportedGenerationMethods, ['generateContent', 'streamGenerateContent']);
    assert.strictEqual(row.owned_by, spec.ownedBy(row.model_call_name), `${entryId} google ${row.model_call_name} owned_by`);
  }
}

function assertRetrieveModel(protocol, body, entryId, modelId) {
  const spec = EXPECTED_CATALOG[entryId];
  assert.ok(spec, '未知入口：' + entryId);
  if (protocol === 'openai') {
    assert.strictEqual(body.id, modelId);
    assert.strictEqual(body.object, 'model');
    assert.strictEqual(body.type, undefined);
    assertRecentEpoch(body.created, `${entryId} openai retrieve created`);
    assert.strictEqual(body.owned_by, spec.ownedBy(modelId));
    assert.ok(!body.name || (typeof body.name === 'string' && body.name.length > 0));
    return;
  }
  if (protocol === 'anthropic') {
    assert.deepStrictEqual(Object.keys(body).sort(), ['created_at', 'display_name', 'id', 'type']);
    assert.strictEqual(body.type, 'model');
    assert.strictEqual(body.id, modelId);
    assert.ok(typeof body.display_name === 'string' && body.display_name.length > 0);
    assertRecentIso(body.created_at, `${entryId} anthropic retrieve created_at`);
    return;
  }
  assert.deepStrictEqual(Object.keys(body).sort(), ['displayName', 'model_call_name', 'name', 'owned_by', 'supportedGenerationMethods']);
  assert.strictEqual(body.model_call_name, modelId);
  assert.strictEqual(body.name, 'models/' + modelId);
  assert.ok(typeof body.displayName === 'string' && body.displayName.length > 0);
  assert.deepStrictEqual(body.supportedGenerationMethods, ['generateContent', 'streamGenerateContent']);
  assert.strictEqual(body.owned_by, spec.ownedBy(modelId));
}

function stableListSignature(protocol, body) {
  if (protocol === 'openai') {
    const data = (body.data || []).map((row) => {
      const copy = { ...row };
      delete copy.created;
      return copy;
    });
    return { object: body.object, ids: data.map((r) => r.id), data };
  }
  if (protocol === 'anthropic') {
    const data = (body.data || []).map((row) => {
      const copy = { ...row };
      delete copy.created_at;
      return copy;
    });
    return { ids: data.map((r) => r.id), data, has_more: body.has_more, first_id: body.first_id, last_id: body.last_id };
  }
  const models = body.models || [];
  return { ids: models.map((m) => m.model_call_name), models };
}

module.exports = {
  ENTRIES,
  PROTOCOL_IDS,
  EXPECTED_CATALOG,
  GOOGLE_DROP_IDS,
  KNOWN_DIVERGENCE_TODO,
  cellId,
  withCell,
  shapeFor,
  assertEnvelope,
  assertModelList,
  assertRetrieveModel,
  assertRecentIso,
  assertRecentEpoch,
  stableListSignature,
};
