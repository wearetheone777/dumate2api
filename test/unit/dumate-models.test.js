// test/unit/dumate-models.test.js - 网页凭据云端模型目录解析（离线）
const { test } = require('node:test');
const assert = require('node:assert');
const { parseModels, toProviderConfig, MODELS_PATH } = require('../../src/dumate-models');

test('parseModels：云端 /gateway/apis/v1/models 形状转成 catalog 过滤结果', () => {
  const payload = {
    object: 'list',
    data: [
      { id: 'model-text', limit: { input: 1000000, output: 384000 }, modalities: { input: ['text'] } },
      { id: 'BG-5.6-S', limit: { input: 1050000, output: 128000 }, modalities: { input: ['text', 'image'] }, thinking: { mode: 'never' } },
      { id: 'model-routing', limit: { input: 100000, output: 10000 } },
      { id: 'dumate-image0.1', limit: { input: 100000, output: 10000 } },
      { id: 'missing-limit' },
    ],
  };
  const { imported, rawCount } = parseModels(payload);
  assert.equal(rawCount, 5);
  assert.deepEqual(Object.keys(imported.models).sort(), ['BG-5.6-S', 'model-text']);
  assert.equal(imported.models['BG-5.6-S'].limit.context, 1050000);
  assert.equal(imported.models['BG-5.6-S'].limit.output, 128000);
  assert.equal(imported.models['BG-5.6-S'].attachment, true);
  assert.equal(imported.models['model-text'].tool_call, true);
});

test('toProviderConfig：limit.context 取 input，thinking.mode 映射 reasoning', () => {
  const cfg = toProviderConfig([
    { id: 'deepseek-v41-flash', limit: { input: 1000000, output: 384000 }, modalities: { input: ['text', 'image'] }, thinking: { mode: 'auto' } },
    { id: 'glm-53', limit: { input: 1000000, output: 128000 }, modalities: { input: ['text'] }, thinking: { mode: 'never' } },
  ]);
  const m = cfg.provider.QianfanPersonalQuota.models;
  assert.equal(m['deepseek-v41-flash'].limit.context, 1000000);
  assert.equal(m['deepseek-v41-flash'].reasoning, true);
  assert.equal(m['glm-53'].reasoning, false);
});

test('MODELS_PATH 是相对 GATEWAY_PREFIX 的路径', () => {
  assert.equal(MODELS_PATH, '/models');
});
