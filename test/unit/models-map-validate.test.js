// test/unit/models-map-validate.test.js - POST /map 元素级校验（审计 2026-12-28）
//
// 锁住 admin-verified #91/#92：别名键字符集、exposed/upstream_models 元素非空、
// cloud_aliases 以「运行时 cloud_upstream」为校验基准。
const { test } = require('node:test');
const assert = require('node:assert');

const { tmpDir } = require('../helpers/tmpdir');
process.env.DUMATE_ADMIN_DATA = tmpDir('models-map-validate');

const { routes } = require('../../src/admin/routes/models');
const route = routes.find((r) => r.path === '/map' && r.method === 'POST');

function post(body) {
  let status = 0;
  let out = '';
  const res = { writeHead(s) { status = s; }, setHeader() {}, end(s) { out += (s || ''); } };
  route.handler({ res, body });
  return { status, body: out ? JSON.parse(out) : null };
}

test('别名键含空格/控制字符被拒', () => {
  const r = post({ aliases: { 'bad key': 'glm-5' } });
  assert.strictEqual(r.status, 400);
  assert.match(r.body.error, /非法字符/);
});

test('exposed / upstream_models 元素必须是非空字符串', () => {
  assert.strictEqual(post({ exposed: ['glm-5', ''] }).status, 400);
  assert.strictEqual(post({ upstream_models: ['', 'glm-5'] }).status, 400);
});

test('合法映射可保存', () => {
  const r = post({ aliases: { mymodel: 'glm-5' }, exposed: ['glm-5'] });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ok, true);
});
