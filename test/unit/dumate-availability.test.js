// test/unit/dumate-availability.test.js - 模型可用性探针结果存储与分类（2026-12-17，P1-3）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('dumate-avail');
process.env.DUMATE_ADMIN_DATA = TMP;

const avail = require('../../src/dumate-availability');

test('classifyProbe：ok / required_headers / dead / error 四态，不把未知错误判死', () => {
  assert.strictEqual(avail.classifyProbe({
    ok: true, status: 200, json: {}, headers: { 'x-dumate-gw-realmodel': 'glm-5.2' },
  }).status, 'ok');
  assert.strictEqual(avail.classifyProbe({
    ok: true, status: 200, headers: { 'x-dumate-gw-realmodel': 'glm-5.2' },
  }).real_model, 'glm-5.2');
  assert.strictEqual(avail.classifyProbe({
    ok: false, status: 400, json: { error: { message: 'required headers invalid' } },
  }).status, 'required_headers');
  assert.strictEqual(avail.classifyProbe({
    ok: false, status: 404, json: { error: { message: 'api not registered' } },
  }).status, 'dead');
  assert.strictEqual(avail.classifyProbe({
    ok: false, status: 400, json: { error: { message: 'invalid_model: 模型不存在' } },
  }).status, 'dead');
  assert.strictEqual(avail.classifyProbe({
    ok: false, status: 429, json: { error: { message: 'rate limited' } },
  }).status, 'error', '429 是限流不是模型死');
  assert.strictEqual(avail.classifyProbe({
    ok: false, status: 500, json: { error: { message: 'boom' } },
  }).status, 'error');
  assert.strictEqual(avail.classifyProbe({
    ok: false, status: 403, json: { error: { message: 'model_access_denied. 无权访问' } },
  }).status, 'denied', '403 access denied = 头校验过了但账号无权限，不判死');
  assert.strictEqual(avail.classifyProbe({
    ok: false, status: 0, error: 'ECONNRESET',
  }).status, 'error');
});

test('record/load/statusOf：落盘、合并、TTL 7 天过期、isHidden 只认真实不可用', () => {
  const t0 = Date.parse('2026-12-17T00:00:00Z');
  avail.record({
    'gpt-6-1-sol': { status: 'required_headers', http: 400, message: 'required headers invalid', checked_at: t0 },
    'minimax-m4': { status: 'dead', http: 404, message: 'api not registered', checked_at: t0 },
    'qwen4-max': { status: 'ok', http: 200, real_model: 'qwen4-max', checked_at: t0 },
    'flaky-model': { status: 'error', http: 500, message: 'boom', checked_at: t0 },
  }, { now: t0 });
  const file = path.join(TMP, 'dumate-availability.json');
  assert.ok(fs.existsSync(file), '结果落盘到 DUMATE_ADMIN_DATA');

  const now = t0 + 1000;
  assert.strictEqual(avail.statusOf('gpt-6-1-sol', { now }).status, 'required_headers');
  assert.strictEqual(avail.isHidden('gpt-6-1-sol', { now }), true);
  assert.strictEqual(avail.isHidden('minimax-m4', { now }), true);
  assert.strictEqual(avail.isHidden('qwen4-max', { now }), false);
  assert.strictEqual(avail.isHidden('flaky-model', { now }), false, '未知错误不隐藏');
  assert.strictEqual(avail.isHidden('never-probed', { now }), false, '没探过不隐藏');
  // 探针结果绑定形状：web 形状的 dead 不影响 official 默认形状
  avail.record({ 'web-only-dead': { status: 'dead', http: 404, message: 'not found', checked_at: t0 } }, { now: t0, shape: 'web' });
  assert.strictEqual(avail.statusOf('web-only-dead', { now, shape: 'web' }).status, 'dead');
  assert.strictEqual(avail.isHidden('web-only-dead', { now, shape: 'web' }), true);
  assert.strictEqual(avail.statusOf('web-only-dead', { now, shape: 'official' }), null);
  assert.strictEqual(avail.isHidden('web-only-dead', { now, shape: 'official' }), false);
  avail.record({ 'denied-model': { status: 'denied', http: 403, message: 'model_access_denied', checked_at: t0 } }, { now: t0 });
  assert.strictEqual(avail.isHidden('denied-model', { now }), true, 'denied（账号无权限）与 dead 同样默认不暴露；7 天 TTL 过期或换号重探可恢复');
  assert.deepStrictEqual(Object.keys(avail.load({ now, shape: 'official' }).models).sort(),
    ['denied-model', 'flaky-model', 'gpt-6-1-sol', 'minimax-m4', 'qwen4-max']);

  // 追加记录合并旧条目
  avail.record({ 'glm-54': { status: 'dead', http: 404, message: 'not found', checked_at: t0 } }, { now: t0 });
  assert.strictEqual(avail.statusOf('glm-54', { now }).status, 'dead');
  assert.strictEqual(avail.statusOf('gpt-6-1-sol', { now }).status, 'required_headers');

  // 7 天后过期 → 不隐藏、statusOf null
  const later = t0 + avail.TTL_MS + 1;
  assert.strictEqual(avail.statusOf('gpt-6-1-sol', { now: later }), null);
  assert.strictEqual(avail.isHidden('gpt-6-1-sol', { now: later }), false);
  assert.deepStrictEqual(avail.load({ now: later }).models, {});
});

test('损坏的结果文件从容起步（不抛错）', () => {
  fs.writeFileSync(path.join(TMP, 'dumate-availability.json'), '{not json', 'utf8');
  assert.deepStrictEqual(avail.load({ now: Date.now() }).models, {});
  assert.strictEqual(avail.statusOf('anything'), null);
});
