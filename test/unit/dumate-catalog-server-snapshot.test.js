// test/unit/dumate-catalog-server-snapshot.test.js
// 锁定：桌面链路（branch ①）读取清单时**不能覆盖**网页凭据同步来的 server 快照。
// 背景：saveIfChanged 原实现无条件把桌面读到的清单写回 data/dumate-catalog.json，
// 而客户端每次启动都会重写 opencode.json（mtime 变新），导致 source=server 的
// 云端目录快照连同其中「云端独有模型」被静默覆盖，客户端卸载后只剩桌面子集。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 必须在 require dumate-catalog 之前钉住数据目录（DATA_DIR 在模块加载时读 env）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-cat-server-'));
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_USER_DATA_DIR = path.join(TMP, 'appdata');

const catalog = require('../../src/dumate-catalog');

const APPDATA = process.env.DUMATE_USER_DATA_DIR;
const ACCOUNT = 'acct-9';
const SRC = path.join(APPDATA, 'qianfan_desk_xdg', ACCOUNT, 'config', 'opencode', 'opencode.json');

function writeDesktop(models) {
  fs.mkdirSync(path.dirname(SRC), { recursive: true });
  fs.writeFileSync(path.join(APPDATA, 'auth.json'), JSON.stringify({
    activeProfileId: 'p1',
    accountProfiles: [{ profileId: 'p1', bceAccountId: ACCOUNT, displayName: '测试账号' }],
  }), 'utf8');
  fs.writeFileSync(SRC, JSON.stringify({ provider: { QianfanPersonalQuota: { models } } }), 'utf8');
}

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 占用忽略 */ } });

test('桌面读取不覆盖 server 快照：source 仍为 server，云端独有模型保留', () => {
  // 1) 先写一份 server 快照（fetchedAt 早于即将创建的桌面配置 mtime → 桌面应优先）
  const srv = catalog.importModels({ provider: { QianfanPersonalQuota: { models: {
    'srv-only': { id: 'srv-only', limit: { context: 100, output: 50 }, modalities: { input: ['text'] } },
    'shared': { id: 'shared', limit: { context: 100, output: 50 }, modalities: { input: ['text'] } },
  } } } });
  catalog.saveCatalog(srv, { source: 'server', fetchedAt: Date.now() - 60000 });

  // 2) 桌面配置（模型集合与 server 不同，且 mtime 更新）
  writeDesktop({
    'desk-only': { id: 'desk-only', limit: { context: 10, output: 5 }, modalities: { input: ['text'] } },
    'shared': { id: 'shared', limit: { context: 20, output: 8 }, modalities: { input: ['text'] } },
  });

  catalog.resetCache();
  const l1 = catalog.load();
  assert.equal(l1.source, 'desktop', '桌面配置更新后应走 desktop');
  assert.ok(l1.models['desk-only'], '桌面模型应在');

  // 3) 关键断言：快照没有被桌面数据覆盖，仍是 server 来源、仍含 srv-only
  const snap = JSON.parse(fs.readFileSync(catalog.filePath(), 'utf8'));
  assert.equal(snap.source, 'server', 'server 快照被桌面覆盖了');
  assert.ok(snap.models['srv-only'], '云端独有模型 srv-only 丢失');

  // 4) 桌面配置消失 → 回落到 server 快照（而不是被覆盖后的桌面子集）
  fs.rmSync(SRC);
  catalog.resetCache();
  const l2 = catalog.load();
  assert.equal(l2.source, 'server', '桌面配置消失后应回落到 server 快照');
  assert.ok(l2.models['srv-only'], '回落层应保留云端独有模型');
});
