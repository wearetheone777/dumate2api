// test/unit/client-shape.test.js - 搭子请求头形状与每账号虚拟设备（2026-12-17，P1-1）
// 全离线：纯头构造 + 临时账号库的设备持久化。
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('../helpers/tmpdir');

const TMP = tmpDir('client-shape');
process.env.DUMATE_ADMIN_DATA = TMP;
delete process.env.DUMATE_CLIENT_SHAPE;
// 真实设备来源默认关闭；本文件只显式在对应用例里打开
delete process.env.DUMATE_DEVICE_ID;
delete process.env.DUMATE_DEVICE_ID_FILE;
delete process.env.DUMATE_USER_DATA_DIR;

const accounts = require('../../src/accounts');
const cs = require('../../src/client-shape');

let seq = 0;
function newAccount(uidTag) {
  seq += 1;
  const tail = String(730000 + seq);
  return accounts.getRaw(accounts.create({
    cookie: `BDUSS=bd-${tail}; bce-login-accountid=uid-${uidTag}-${seq}`,
    name: `形状号${seq}`,
  }).id);
}

test('web 形状（显式 DUMATE_CLIENT_SHAPE=web）：与旧头逐字段一致，不受 sessionKey 影响', () => {
  process.env.DUMATE_CLIENT_SHAPE = 'web';
  try {
    const acc = newAccount('web');
    const h = cs.dumateChatHeaders(acc, { sessionKey: 'm:0123456789abcdef0123' });
    assert.deepStrictEqual(h, {
      'X-Dumate-Client-Type': 'web',
      'X-Dumate-Account-Id': 'global',
    });
    assert.strictEqual(cs.clientShape(), 'web');
    assert.strictEqual(cs.clientShape('web'), 'web');
  } finally { delete process.env.DUMATE_CLIENT_SHAPE; }
  // 2026-12-17 真机 A/B 后默认 official（显式 web 才回旧形状）
  assert.strictEqual(cs.clientShape(), 'official');
  assert.strictEqual(cs.clientShape(''), 'official');
  assert.strictEqual(cs.clientShape('nonsense'), 'official');
  assert.strictEqual(cs.clientShape('official'), 'official');
});

test('deriveDeviceIdFromGuid：HMAC-SHA256(key=guid, msg="qianfan")，形状 1|windows.<64hex>', () => {
  const guid = '11111111-2222-4333-8444-555555555555';
  const expected = `1|windows.${crypto.createHmac('sha256', guid).update('qianfan').digest('hex')}`;
  assert.strictEqual(cs.deriveDeviceIdFromGuid(guid), expected);
  assert.ok(cs.DEVICE_ID_RE.test(expected));
  assert.throws(() => cs.deriveDeviceIdFromGuid(''), /guid/);
});

test('official 形状：官方 UA/账号头/请求追踪/设备/会话归并字段齐备', () => {
  const acc = newAccount('official');
  const sid = 'm:0123456789abcdef0123';
  const h = cs.dumateChatHeaders(acc, { shape: 'official', sessionKey: sid });
  assert.strictEqual(h['User-Agent'], cs.OFFICIAL_CHAT_UA);
  assert.strictEqual(h['X-Dumate-Account-Id'], acc.uid);
  assert.strictEqual(h['X-Appbuilder-Dumate-Account-Id'], acc.uid);
  assert.strictEqual(h['X-Dumate-Prd-Source'], 'personal');
  assert.match(h['X-Dumate-Request-Id'], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.match(h.Traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.ok(cs.DEVICE_ID_RE.test(h[cs.DEVICE_HEADER]), '设备头形状 1|windows.<64hex>');
  assert.strictEqual(h['X-Dumate-Session-Id'], sid);
  assert.strictEqual(
    h.Baggage,
    `dumate.request_id=${h['X-Dumate-Request-Id']},dumate.session_id=${sid},dumate.uid=${acc.uid}`,
  );
  assert.strictEqual(h['X-Dumate-Client-Type'], undefined, 'official 形状不带 web 标记');

  // 每次调用新 request-id / traceparent；设备同一账号稳定复用
  const h2 = cs.dumateChatHeaders(acc, { shape: 'official', sessionKey: sid });
  assert.notStrictEqual(h2['X-Dumate-Request-Id'], h['X-Dumate-Request-Id']);
  assert.notStrictEqual(h2.Traceparent, h.Traceparent);
  assert.strictEqual(h2[cs.DEVICE_HEADER], h[cs.DEVICE_HEADER]);
  assert.strictEqual(h2['User-Agent'], cs.OFFICIAL_CHAT_UA);
});

test('设备 ID 按账号生成并持久化到账号记录：不同账号不同、重读仍在', () => {
  const a = newAccount('devA');
  const b = newAccount('devB');
  const ha = cs.dumateChatHeaders(a, { shape: 'official' });
  const hb = cs.dumateChatHeaders(b, { shape: 'official' });
  const da = ha[cs.DEVICE_HEADER];
  const db = hb[cs.DEVICE_HEADER];
  assert.ok(cs.DEVICE_ID_RE.test(da) && cs.DEVICE_ID_RE.test(db));
  assert.notStrictEqual(da, db, '账号之间设备不共享');
  assert.strictEqual(accounts.getRaw(a.id).deviceId, da, '设备写入账号记录');
  const raw = require('../../src/creds-crypto').readJSON(path.join(TMP, 'web-accounts.json')).data;
  assert.strictEqual(raw.accounts.find((x) => x.id === a.id).deviceId, da);
  // 第二次直接读记录上的 deviceId 复用
  assert.strictEqual(cs.ensureDeviceId(accounts.getRaw(a.id)), da);
});

test('会话 id：进站客户端头优先；不安全/过长值哈希截断；空值不输出', () => {
  assert.strictEqual(cs.sessionIdOf({}), '');
  assert.strictEqual(cs.sessionIdOf({ sessionKey: 'm:abc' }), 'm:abc');
  assert.strictEqual(cs.sessionIdOf({ clientSessionId: 'client-sid-1', sessionKey: 'm:abc' }), 'client-sid-1');
  const long = cs.sessionIdOf({ sessionKey: 'x'.repeat(200) });
  assert.match(long, /^[0-9a-f]{24}$/, '过长值 → sha256 截 24 位，不原样上送');
  const bad = cs.sessionIdOf({ clientSessionId: 'has space and 中文' });
  assert.match(bad, /^[0-9a-f]{24}$/);
  const acc = newAccount('sess');
  const h = cs.dumateChatHeaders(acc, { shape: 'official' });
  assert.strictEqual(h['X-Dumate-Session-Id'], undefined);
  assert.ok(!String(h.Baggage).includes('session_id'));
});

test('clientShape 环境变量现读：web 可一键退回，删除后回默认 official', () => {
  const acc = newAccount('env');
  process.env.DUMATE_CLIENT_SHAPE = 'web';
  try {
    const h = cs.dumateChatHeaders(acc);
    assert.deepStrictEqual(h, { 'X-Dumate-Client-Type': 'web', 'X-Dumate-Account-Id': 'global' });
  } finally {
    delete process.env.DUMATE_CLIENT_SHAPE;
  }
  const back = cs.dumateChatHeaders(acc);
  assert.strictEqual(back['User-Agent'], cs.OFFICIAL_CHAT_UA);
  assert.strictEqual(back['X-Dumate-Session-Id'], undefined);
});

test('accountIdOf：cookie 的 bce-login-accountid 优先于旧记录上的 userId UUID', () => {
  const acc = newAccount('idpriority');
  // 模拟存量记录：uid 是旧版 userInfo 落的 userId（UUID），cookie 带 bceAccountId
  accounts.patchInternal(acc.id, { uid: '11111111-2222-4333-8444-555555555555' });
  const fresh = accounts.getRaw(acc.id);
  const cid = accounts.cookieSummary(fresh.cookie).account_id;
  assert.ok(cid && cid !== '11111111-2222-4333-8444-555555555555');
  assert.strictEqual(cs.accountIdOf(fresh), cid);
  const h = cs.dumateChatHeaders(fresh, { shape: 'official' });
  assert.strictEqual(h['X-Dumate-Account-Id'], cid);
});

// 2026-12-30 P51 / G6：可选真实设备 ID（显式 env / 桌面 device_id.json）。
// 真实值整机共享、不落账号库；未配置时上面的虚拟设备用例逐字不变。
test('真实设备 ID（DUMATE_DEVICE_ID）：所有账号同一个，只换设备头，其它头逐字段不变', () => {
  const a = newAccount('realA');
  const b = newAccount('realB');
  const fixed = {
    shape: 'official',
    sessionKey: 'm:fixed',
    accountId: 'acc-fixed',
    requestId: '00000000-0000-4000-8000-000000000001',
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
  };
  const baseline = cs.dumateChatHeaders(a, fixed);
  assert.ok(cs.DEVICE_ID_RE.test(baseline[cs.DEVICE_HEADER]), '未配置真实来源时仍是虚拟设备');
  const virtualA = accounts.getRaw(a.id).deviceId;
  const real = '1|windows.' + 'c'.repeat(64);
  process.env.DUMATE_DEVICE_ID = real;
  try {
    const ha = cs.dumateChatHeaders(a, fixed);
    const hb = cs.dumateChatHeaders(b, fixed);
    assert.strictEqual(ha[cs.DEVICE_HEADER], real);
    assert.strictEqual(hb[cs.DEVICE_HEADER], real, '整机共享：不同账号拿到同一个真实设备 ID');
    // 除设备头外逐字段不变（请求 ID/Traceparent/账号头/Baggage/会话头都没被波及）
    const strip = (h) => {
      const { [cs.DEVICE_HEADER]: _ignored, ...rest } = h;
      return rest;
    };
    assert.deepStrictEqual(strip(ha), strip(baseline));
    // 不写回账号库、不改账号对象上的虚拟 ID
    assert.strictEqual(accounts.getRaw(a.id).deviceId, virtualA);
    assert.strictEqual(a.deviceId, virtualA);
    assert.notStrictEqual(virtualA, real);
  } finally { delete process.env.DUMATE_DEVICE_ID; }
  // 撤掉配置后回到原来的虚拟设备（已落盘值继续复用）
  assert.strictEqual(cs.dumateChatHeaders(a, fixed)[cs.DEVICE_HEADER], virtualA);
});

test('真实设备 ID 文件来源：DUMATE_DEVICE_ID_FILE 优先于账号已落盘的虚拟值，且不写回', () => {
  const acc = newAccount('realfile');
  const virtual = cs.ensureDeviceId(acc);
  assert.ok(cs.DEVICE_ID_RE.test(virtual));
  const real = '1|windows.' + 'd'.repeat(64);
  const file = path.join(TMP, 'device_id.json');
  fs.writeFileSync(file, JSON.stringify({ device_id: real }));
  process.env.DUMATE_DEVICE_ID_FILE = file;
  try {
    const h = cs.dumateChatHeaders(acc, { shape: 'official' });
    assert.strictEqual(h[cs.DEVICE_HEADER], real);
    assert.strictEqual(accounts.getRaw(acc.id).deviceId, virtual, '真实值不落账号库');
  } finally { delete process.env.DUMATE_DEVICE_ID_FILE; }
  assert.strictEqual(cs.dumateChatHeaders(acc, { shape: 'official' })[cs.DEVICE_HEADER], virtual);
});

test('web 形状不受真实设备 ID 影响（本就不发设备头）', () => {
  const acc = newAccount('realweb');
  process.env.DUMATE_DEVICE_ID = '1|windows.' + 'e'.repeat(64);
  try {
    const h = cs.dumateChatHeaders(acc, { shape: 'web' });
    assert.deepStrictEqual(h, {
      'X-Dumate-Client-Type': 'web',
      'X-Dumate-Account-Id': 'global',
    });
  } finally { delete process.env.DUMATE_DEVICE_ID; }
});
