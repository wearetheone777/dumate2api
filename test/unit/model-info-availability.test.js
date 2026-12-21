// test/unit/model-info-availability.test.js - 探针死模型不进自动选档 + 行带 availability（2026-12-17，P1-3/P2-4）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('mi-avail');
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_EXPOSE_CATALOG = '1';
delete process.env.DUMATE_CLIENT_SHAPE;

// 把 qwen4-max 放进 exposed（显式暴露行没有 verified 字段，visibleOnly 只看探针结论）
fs.writeFileSync(`${TMP}/model-map.json`, JSON.stringify({
  aliases: { 'model-text': 'model-text' },
  upstream_models: ['model-text'],
  exposed: ['model-text', 'qwen4-max'],
  fallback: 'model-text',
}));

const modelmap = require('../../src/modelmap');
const catalog = require('../../src/dumate-catalog');
const avail = require('../../src/dumate-availability');
const mi = require('../../src/model-info');

// 造一份带可路由模型的小目录
const imported = catalog.importModels({
  provider: { QianfanPersonalQuota: { models: {
    'model-text': { id: 'model-text', limit: { context: 1000, output: 100 }, modalities: { input: ['text'] } },
    'qwen4-max': { id: 'qwen4-max', limit: { context: 1000, output: 100 }, modalities: { input: ['text'] } },
    'minimax-m4': { id: 'minimax-m4', limit: { context: 1000, output: 100 }, modalities: { input: ['text'] } },
    'gpt-6-1-sol': { id: 'gpt-6-1-sol', limit: { context: 1000, output: 100 }, modalities: { input: ['text'] } },
  } } },
});
catalog.saveCatalog(imported, { source: 'server' });
catalog.resetCache();

test('dumateRows：行带 availability（无探针记录 = null）；visibleOnly 排除 dead/denied/required_headers', async () => {
  // 访问一下让 modelmap 初始化；确保不会读到真实 data
  assert.ok(modelmap.load());
  const before = mi.dumateRows();
  const row = before.find((r) => r.id === 'minimax-m4');
  assert.ok(row, '目录行存在');
  assert.strictEqual(row.availability, null, '未探针 → null（不冒充可用）');

  const t0 = Date.now();
  avail.record({
    'minimax-m4': { status: 'denied', http: 403, message: 'model_access_denied', checked_at: t0 },
    'gpt-6-1-sol': { status: 'dead', http: 404, message: 'api not registered', checked_at: t0 },
    'qwen4-max': { status: 'ok', http: 200, real_model: 'qwen4-max', checked_at: t0 },
  });

  const rows = mi.dumateRows();
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.strictEqual(byId['minimax-m4'].availability.status, 'denied');
  assert.strictEqual(byId['gpt-6-1-sol'].availability.status, 'dead');
  assert.strictEqual(byId['qwen4-max'].availability.status, 'ok');

  const all = (await mi.rowsFor('dumate')).rows;
  const visible = (await mi.rowsFor('dumate', { visibleOnly: true })).rows;
  assert.ok(all.some((r) => r.id === 'minimax-m4'), '管理端表格仍列出（便于排查）');
  assert.ok(!visible.some((r) => r.id === 'minimax-m4'), 'denied 不进自动选档');
  assert.ok(!visible.some((r) => r.id === 'gpt-6-1-sol'), 'dead 不进自动选档');
  assert.ok(visible.some((r) => r.id === 'qwen4-max'), 'ok 的 exposed 模型仍可见');

  fs.rmSync(avail.filePath(), { force: true });
});
