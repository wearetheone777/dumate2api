// test/unit/upstream-errors-403-model.test.js - 403 model_access_denied 归模型级（2026-12-17）
const test = require('node:test');
const assert = require('node:assert');
const ue = require('../../src/upstream-errors');

test('403 model_access_denied → kind:model（换模型即可用、不罚账号/不进熔断）', () => {
  const c = ue.classify({ status: 403, message: 'model_access_denied. 无权访问', model: 'glm-53' });
  assert.strictEqual(c.kind, 'model');
  assert.strictEqual(c.model, 'glm-53');
});

test('403 中文「无权访问/无权限」也归模型级；裸 403 仍走 breaker（语义未知不猜）', () => {
  assert.strictEqual(ue.classify({ status: 403, message: '模型无权访问', model: 'x' }).kind, 'model');
  assert.strictEqual(ue.classify({ status: 403, message: 'Forbidden' }).kind, 'breaker');
});
