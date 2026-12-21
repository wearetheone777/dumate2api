// test/unit/image-inline.test.js - 远程图片内联（P0-4）
const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const inline = require('../../src/image-inline');

const PNG_1X1 = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c636000000200000001e221bc330000000049454e44ae426082', 'hex');

function fakeRes({ status = 200, headers = {}, body = Buffer.alloc(0) } = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    status, ok: status >= 200 && status < 300,
    headers: { get: (k) => (map.has(String(k).toLowerCase()) ? map.get(String(k).toLowerCase()) : null) },
    body: null,
    arrayBuffer: async () => body,
  };
}

const savedEnv = { ...process.env };
afterEach(() => {
  for (const k of ['DUMATE_IMAGE_INLINE', 'DUMATE_IMAGE_INLINE_ALLOW_PRIVATE']) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

test('inlinePayloadImages：http 图片转 data URI；失败/非图/超限保留原 URL；同 URL 去重', async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    if (url === 'https://img.test/ok.png') {
      return fakeRes({ headers: { 'content-type': 'image/png', 'content-length': String(PNG_1X1.length) }, body: PNG_1X1 });
    }
    if (url === 'https://img.test/html') return fakeRes({ headers: { 'content-type': 'text/html' }, body: Buffer.from('<html>') });
    if (url === 'https://img.test/big') return fakeRes({ headers: { 'content-type': 'image/png', 'content-length': '999999999' }, body: PNG_1X1 });
    throw new Error('network');
  };
  const payload = { messages: [
    { role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'https://img.test/ok.png' } },
      { type: 'image_url', image_url: { url: 'https://img.test/ok.png' } },
      { type: 'image_url', image_url: { url: 'https://img.test/html' } },
      { type: 'image_url', image_url: { url: 'https://img.test/big' } },
      { type: 'image_url', image_url: { url: 'https://img.test/404' } },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ] },
  ] };
  const r = await inline.inlinePayloadImages(payload, { fetchImpl, allowPrivate: true });
  const parts = payload.messages[0].content;
  assert.ok(parts[1].image_url.url.startsWith('data:image/png;base64,'));
  assert.equal(parts[2].image_url.url, parts[1].image_url.url, '同 URL 内容一致');
  assert.equal(parts[3].image_url.url, 'https://img.test/html');
  assert.equal(parts[4].image_url.url, 'https://img.test/big');
  assert.equal(parts[5].image_url.url, 'https://img.test/404');
  assert.equal(parts[6].image_url.url, 'data:image/png;base64,AAAA', '已内联不动');
  assert.equal(r.inlined, 2);
  assert.equal(r.failed, 3);
  assert.equal(calls, 4, '同 URL 只下载一次（ok 两次 + html + big + 404 共 4 次）');
});

test('SSRF：默认拒绝私网/环回（不发起 fetch）；allowPrivate 可放行', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return fakeRes({ headers: { 'content-type': 'image/png' }, body: PNG_1X1 }); };
  assert.equal(await inline.toDataUri('http://127.0.0.1/a.png', { fetchImpl, allowPrivate: false }), null);
  assert.equal(await inline.toDataUri('http://localhost/a.png', { fetchImpl, allowPrivate: false }), null);
  assert.equal(await inline.toDataUri('http://169.254.169.254/latest', { fetchImpl, allowPrivate: false }), null);
  assert.equal(await inline.toDataUri('http://[::1]/a.png', { fetchImpl, allowPrivate: false }), null);
  assert.equal(await inline.toDataUri('http://10.0.0.5/a.png', { fetchImpl, allowPrivate: false }), null);
  assert.equal(calls, 0, '私网 URL 不应发起 fetch');
  assert.ok(await inline.toDataUri('http://127.0.0.1/a.png', { fetchImpl, allowPrivate: true }));
  assert.equal(calls, 1);
});

test('重定向逐跳复检并跟随（最多 3 跳）；带凭据 URL 拒绝', async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    if (url === 'https://img.test/redir') {
      return { status: 302, ok: false, headers: { get: (k) => (k.toLowerCase() === 'location' ? '/final.png' : null) }, body: { cancel: () => {} } };
    }
    return fakeRes({ headers: { 'content-type': 'image/png' }, body: PNG_1X1 });
  };
  const uri = await inline.toDataUri('https://img.test/redir', { fetchImpl, allowPrivate: true });
  assert.ok(uri && uri.startsWith('data:image/png;base64,'));
  assert.equal(calls, 2);
  assert.equal(await inline.toDataUri('https://user:pass@img.test/a.png', { fetchImpl, allowPrivate: true }), null);
});

test('DUMATE_IMAGE_INLINE=0 时整段跳过', async () => {
  process.env.DUMATE_IMAGE_INLINE = '0';
  const payload = { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://img.test/a.png' } }] }] };
  const r = await inline.inlinePayloadImages(payload, { fetchImpl: async () => { throw new Error('should not fetch'); }, allowPrivate: true });
  assert.equal(r.changed, false);
  assert.equal(payload.messages[0].content[0].image_url.url, 'https://img.test/a.png');
});
