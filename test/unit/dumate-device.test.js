// test/unit/dumate-device.test.js - 搭子可选真实设备 ID 来源（2026-12-30，P51 / G6）
// 全离线：只有读临时文件，不触网、不打上游。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../helpers/tmpdir');

const dev = require('../../src/dumate-device');

const ID_A = '1|windows.' + 'a'.repeat(64);
const ID_B = '1|windows.' + 'b'.repeat(64);

const TMP = tmpDir('dumate-device');
let seq = 0;
function writeDeviceFile(content) {
  seq += 1;
  const file = path.join(TMP, `device-${seq}.json`);
  fs.writeFileSync(file, content);
  return file;
}

test('normalizeDeviceId：只收非空字符串，剥成对引号，拒绝空白/换行/超长/非字符串', () => {
  assert.strictEqual(dev.normalizeDeviceId(ID_A), ID_A);
  assert.strictEqual(dev.normalizeDeviceId(`  ${ID_A}  `), ID_A);
  assert.strictEqual(dev.normalizeDeviceId(`"${ID_A}"`), ID_A);
  assert.strictEqual(dev.normalizeDeviceId(`'${ID_A}'`), ID_A);
  assert.strictEqual(dev.normalizeDeviceId(''), '');
  assert.strictEqual(dev.normalizeDeviceId('   '), '');
  assert.strictEqual(dev.normalizeDeviceId('1|windows.abc def'), '');
  assert.strictEqual(dev.normalizeDeviceId('1|windows.abc\n123'), '');
  assert.strictEqual(dev.normalizeDeviceId('x'.repeat(257)), '');
  assert.strictEqual(dev.normalizeDeviceId(123), '', '非字符串一律不认');
  assert.strictEqual(dev.normalizeDeviceId({ device_id: ID_A }), '');
  assert.strictEqual(dev.normalizeDeviceId(null), '');
});

test('parseDeviceIdFile：桌面 {device_id} / JSON 串 / 纯文本 / 包层都认', () => {
  assert.strictEqual(dev.parseDeviceIdFile(JSON.stringify({ device_id: ID_A })), ID_A);
  assert.strictEqual(dev.parseDeviceIdFile(JSON.stringify({ deviceId: ID_B })), ID_B);
  assert.strictEqual(dev.parseDeviceIdFile(JSON.stringify({ data: { device_id: ID_B } })), ID_B);
  assert.strictEqual(dev.parseDeviceIdFile(JSON.stringify(ID_A)), ID_A);
  assert.strictEqual(dev.parseDeviceIdFile(ID_A + '\n'), ID_A);
  assert.strictEqual(dev.parseDeviceIdFile(`\uFEFF  ${ID_A}  `), ID_A);
});

test('parseDeviceIdFile：坏 JSON / 无有效字段 / 数组 / 空文件 → 空串（不拿垃圾进头）', () => {
  assert.strictEqual(dev.parseDeviceIdFile('{nope'), '');
  assert.strictEqual(dev.parseDeviceIdFile('{"device_id": '), '');
  assert.strictEqual(dev.parseDeviceIdFile('{"other":"x"}'), '');
  assert.strictEqual(dev.parseDeviceIdFile('{}'), '');
  assert.strictEqual(dev.parseDeviceIdFile(JSON.stringify([ID_A])), '');
  assert.strictEqual(dev.parseDeviceIdFile(''), '');
  assert.strictEqual(dev.parseDeviceIdFile('   \n '), '');
});

test('deviceFilePath：未设 DUMATE_DEVICE_ID_FILE 时为空（默认不读任何文件）', () => {
  assert.strictEqual(dev.deviceFilePath({}), '');
  assert.strictEqual(dev.deviceFilePath({ DUMATE_DEVICE_ID: ID_A }), '');
  assert.strictEqual(dev.deviceFilePath({ DUMATE_DEVICE_ID_FILE: '   ' }), '');
});

test('deviceFilePath：显式路径原样返回；auto/desktop/default 用 DUMATE_USER_DATA_DIR 或 APPDATA 推导', () => {
  assert.strictEqual(dev.deviceFilePath({ DUMATE_DEVICE_ID_FILE: '/x/y/device_id.json' }), '/x/y/device_id.json');
  const rel = path.join('qianfan_desk_xdg', 'data', 'sts', 'device_id.json');
  assert.strictEqual(
    dev.deviceFilePath({ DUMATE_DEVICE_ID_FILE: 'auto', DUMATE_USER_DATA_DIR: '/data-root' }),
    path.join('/data-root', rel),
  );
  assert.strictEqual(
    dev.deviceFilePath({ DUMATE_DEVICE_ID_FILE: 'AUTO', APPDATA: '/appdata' }),
    path.join('/appdata', 'qianfan-desktop-app', rel),
  );
  // DUMATE_USER_DATA_DIR 优先于 APPDATA（与 dumate-catalog 同口径）
  assert.strictEqual(
    dev.deviceFilePath({ DUMATE_DEVICE_ID_FILE: 'desktop', DUMATE_USER_DATA_DIR: '/u', APPDATA: '/a' }),
    path.join('/u', rel),
  );
  // 开关写法：1/true/on 视为 auto，0/false/off 视为未设（不当相对路径）
  assert.strictEqual(
    dev.deviceFilePath({ DUMATE_DEVICE_ID_FILE: '1', DUMATE_USER_DATA_DIR: '/u' }),
    path.join('/u', rel),
  );
  assert.strictEqual(dev.deviceFilePath({ DUMATE_DEVICE_ID_FILE: '0', DUMATE_USER_DATA_DIR: '/u' }), '');
  assert.strictEqual(dev.deviceFilePath({ DUMATE_DEVICE_ID_FILE: 'off' }), '');
});

test('来源优先级：DUMATE_DEVICE_ID > device_id.json > 虚拟（空）', () => {
  const file = writeDeviceFile(JSON.stringify({ device_id: ID_B }));
  // env 覆盖文件
  let r = dev.resolveRealDeviceId({ env: { DUMATE_DEVICE_ID: ID_A, DUMATE_DEVICE_ID_FILE: file } });
  assert.deepStrictEqual(r, { id: ID_A, source: 'env' });
  // env 缺失 → 文件
  r = dev.resolveRealDeviceId({ env: { DUMATE_DEVICE_ID_FILE: file } });
  assert.deepStrictEqual(r, { id: ID_B, source: 'file' });
  // env 非法（含空格）→ 不覆盖，落到文件
  r = dev.resolveRealDeviceId({ env: { DUMATE_DEVICE_ID: 'bad value', DUMATE_DEVICE_ID_FILE: file } });
  assert.deepStrictEqual(r, { id: ID_B, source: 'file' });
  // 都没有 → 虚拟
  r = dev.resolveRealDeviceId({ env: {} });
  assert.deepStrictEqual(r, { id: '', source: 'virtual' });
});

test('文件不存在 / 坏 JSON / 无有效字段 → 静默回退（source=virtual，不抛错）', () => {
  let r = dev.resolveRealDeviceId({ env: { DUMATE_DEVICE_ID_FILE: path.join(TMP, 'missing.json') } });
  assert.deepStrictEqual(r, { id: '', source: 'virtual' });
  r = dev.resolveRealDeviceId({ env: { DUMATE_DEVICE_ID_FILE: writeDeviceFile('{nope') } });
  assert.deepStrictEqual(r, { id: '', source: 'virtual' });
  r = dev.resolveRealDeviceId({ env: { DUMATE_DEVICE_ID_FILE: writeDeviceFile('{"other":"x"}') } });
  assert.deepStrictEqual(r, { id: '', source: 'virtual' });
});

test('默认路径逐字不变：DUMATE_DEVICE_ID_FILE 未设时，桌面位置存在合法文件也不读', () => {
  const root = path.join(TMP, 'desktop-auto');
  const file = path.join(root, 'qianfan_desk_xdg', 'data', 'sts', 'device_id.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ device_id: ID_A }));
  const env = { DUMATE_USER_DATA_DIR: root }; // 只给根，不给 DUMATE_DEVICE_ID_FILE
  assert.strictEqual(dev.deviceFilePath(env), '', '未显式开启时不解析默认路径');
  assert.deepStrictEqual(dev.resolveRealDeviceId({ env }), { id: '', source: 'virtual' });
  // 显式 auto 后才读
  const auto = dev.resolveRealDeviceId({ env: { ...env, DUMATE_DEVICE_ID_FILE: 'auto' } });
  assert.deepStrictEqual(auto, { id: ID_A, source: 'file' });
});
