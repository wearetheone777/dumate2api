// test/unit/dumate-audio.test.js - 搭子 ASR 协议模块离线测试（2026-12-17，P1-4）
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const a = require('../../src/dumate-audio');

function makeWav({ rate = 16000, ch = 1, bits = 16, seconds = 1, fmt = 1 } = {}) {
  const dataBytes = rate * ch * (bits / 8) * seconds;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(fmt, 20); buf.writeUInt16LE(ch, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * ch * (bits / 8), 28);
  buf.writeUInt16LE(ch * (bits / 8), 32); buf.writeUInt16LE(bits, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataBytes, 40);
  return buf;
}
function makeWavWithDataBytes(dataBytes, { rate = 16000, ch = 1, bits = 16 } = {}) {
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(ch, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * ch * (bits / 8), 28);
  buf.writeUInt16LE(ch * (bits / 8), 32); buf.writeUInt16LE(bits, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

test('validateWav：合法 16k 单声道 PCM16 通过；时长/dataBytes 正确', () => {
  const r = a.validateWav(makeWav({ seconds: 2 }));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.sampleRate, 16000);
  assert.strictEqual(r.channels, 1);
  assert.strictEqual(r.bitsPerSample, 16);
  assert.strictEqual(r.durationSec, 2);
  assert.strictEqual(r.dataBytes, 64000);
});

test('validateWav：拒绝非 WAV/立体声/非 16k/非 PCM16/超 60 秒/空数据', () => {
  assert.strictEqual(a.validateWav(Buffer.from('not wav')).code, 'wav_too_short');
  assert.strictEqual(a.validateWav(Buffer.alloc(100)).code, 'wav_bad_header');
  assert.strictEqual(a.validateWav(makeWav({ ch: 2 })).code, 'wav_not_mono');
  assert.strictEqual(a.validateWav(makeWav({ rate: 8000 })).code, 'wav_bad_rate');
  assert.strictEqual(a.validateWav(makeWav({ bits: 8 })).code, 'wav_not_pcm16');
  assert.strictEqual(a.validateWav(makeWav({ fmt: 3 })).code, 'wav_not_pcm');
  const long = makeWavWithDataBytes(16000 * 2 * 61);
  assert.strictEqual(a.validateWav(long).code, 'wav_too_long');
  assert.strictEqual(a.validateWav(makeWavWithDataBytes(0)).code, 'wav_empty');
  // 恰好 60s 通过
  assert.strictEqual(a.validateWav(makeWavWithDataBytes(16000 * 2 * 60)).ok, true);
});

test('bceDate：固定 epoch → 固定 UTC 格式', () => {
  assert.strictEqual(a.bceDate(Date.UTC(2026, 11, 17, 1, 2, 3)), '2026-12-17T01:02:03Z');
});

test('bceAuthorization：固定向量（BCE V1 规范，确定性），授权串结构正确', () => {
  const params = {
    accessKeyId: 'AKID',
    secretAccessKey: 'SECRET',
    method: 'PUT',
    path: '/prefix/voice-1.wav',
    query: '',
    headers: {
      host: 'bucket.bj.bcebos.com',
      'content-type': 'audio/wav',
      'content-length': '44',
      'x-bce-date': '2026-12-17T00:00:00Z',
      'x-bce-security-token': 'tok-1',
    },
    signedHeaders: ['host', 'content-type', 'content-length', 'x-bce-date', 'x-bce-security-token'],
    timestamp: '2026-12-17T00:00:00Z',
    expirationSeconds: 1800,
  };
  const r1 = a.bceAuthorization(params);
  const r2 = a.bceAuthorization(params);
  assert.strictEqual(r1.authorization, r2.authorization, '确定性');
  const parts = r1.authorization.split('/');
  assert.strictEqual(parts[0], 'bce-auth-v1');
  assert.strictEqual(parts[1], 'AKID');
  assert.strictEqual(parts[2], '2026-12-17T00:00:00Z');
  assert.strictEqual(parts[3], '1800');
  // signedKey 按字典序：content-length;content-type;host;...
  assert.strictEqual(parts[4], 'content-length;content-type;host;x-bce-date;x-bce-security-token');
  assert.match(parts[5], /^[0-9a-f]{64}$/);
  // 独立复算签名（规范公式）
  const canonicalHeaders = [
    'content-length:44', 'content-type:audio%2Fwav', 'host:bucket.bj.bcebos.com',
    'x-bce-date:2026-12-17T00%3A00%3A00Z', 'x-bce-security-token:tok-1',
  ].join('\n');
  const canonical = `PUT\n/prefix/voice-1.wav\n\n${canonicalHeaders}`;
  const signingKey = crypto.createHmac('sha256', 'SECRET').update('bce-auth-v1/AKID/2026-12-17T00:00:00Z/1800').digest('hex');
  const expected = crypto.createHmac('sha256', signingKey).update(canonical).digest('hex');
  assert.strictEqual(parts[5], expected);
  // 不同 secret 签名不同
  assert.notStrictEqual(a.bceAuthorization({ ...params, secretAccessKey: 'OTHER' }).authorization, r1.authorization);
});

test('presignedGetQuery：x-bce-date + x-bce-security-token + authorization，各值 URI 编码', () => {
  const q = a.presignedGetQuery({ timestamp: '2026-12-17T00:00:00Z', securityToken: 'tok', authorization: 'bce-auth-v1/a/b/c/d/e' });
  assert.strictEqual(q, 'x-bce-date=2026-12-17T00%3A00%3A00Z&x-bce-security-token=tok&authorization=bce-auth-v1%2Fa%2Fb%2Fc%2Fd%2Fe');
  assert.strictEqual(a.presignedGetQuery({ authorization: 'x' }), 'authorization=x');
});

test('buildPresignedGetUrl：/v1/<key> 路径 + x-bce-date/security-token/authorization 查询', () => {
  const url = a.buildPresignedGetUrl({
    bosSession: { endpoint: 'bj.bcebos.com', bucket: 'bkt', accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'tok' },
    key: 'uniq/voice-abc.wav', now: Date.UTC(2026, 11, 17),
  });
  assert.ok(url.startsWith('https://bkt.bj.bcebos.com/v1/uniq/voice-abc.wav?'));
  assert.ok(url.includes('x-bce-date=2026-12-17T00%3A00%3A00Z'));
  assert.ok(url.includes('x-bce-security-token=tok'));
  assert.ok(url.includes('authorization=bce-auth-v1%2FAK%2F'));
  // 预签名 GET 只签 host（BOS 实测 2026-12-17：把 date/token 当规范头一起签会 403）
  const authPart = decodeURIComponent(url.split('authorization=')[1]);
  assert.ok(authPart.endsWith('/host/' + authPart.split('/').pop()), 'signedHeaders 只有 host');
});

test('pickBosSession / pickGatewayResult：包装层与 result 数组拼接', () => {
  // 2026-12-17 真机：result 直接带 bos 字段（没有 bosSession 包层）
  assert.strictEqual(a.pickBosSession({ code: 0, success: true, result: { bucket: 'b', accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't', endpoint: 'e', sessionUniqId: 'u' } }).bucket, 'b');
  assert.strictEqual(a.pickBosSession({ result: { bosSession: { accessKeyId: 'a' } } }).accessKeyId, 'a');
  assert.strictEqual(a.pickBosSession({ data: { bosSession: { accessKeyId: 'b' } } }).accessKeyId, 'b');
  assert.strictEqual(a.pickBosSession({}), null);
  assert.deepStrictEqual(a.pickGatewayResult({ result: ['你好', '世界'], error_code: 0 }), { errorCode: 0, text: '你好世界', message: '' });
  assert.strictEqual(a.pickGatewayResult({ result: 'ok', error_code: 0 }).text, 'ok');
  assert.strictEqual(a.pickGatewayResult({ result: { text: '嵌套' } }).text, '嵌套');
  assert.strictEqual(a.pickGatewayResult({ error_code: 3, error_message: 'bad audio' }).errorCode, 3);
});

test('transcribe 端到端（注入 http）：三步请求形状、头与 body', async () => {
  const calls = [];
  const fakeHttp = async (opts) => {
    const body = opts.body ? String(opts.body) : '';
    calls.push({ host: opts.hostname, path: opts.path, method: opts.method, headers: opts.headers, body });
    if (opts.method === 'GET' && opts.path.includes('/system/sessionToken')) {
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ code: 0, result: { bosSession: {
        accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'BOS-TOK', endpoint: 'bj.bcebos.com', bucket: 'bkt', sessionUniqId: 'uniq1',
      } } })) };
    }
    if (opts.method === 'PUT') return { status: 200, headers: { etag: '"e"' }, body: Buffer.from('') };
    if (opts.path.includes('/asr/topspeed')) {
      const sent = JSON.parse(body);
      assert.ok(sent.speech_url.startsWith('https://bkt.bj.bcebos.com/v1/uniq1/voice-'));
      assert.strictEqual(sent.rate, 16000);
      assert.strictEqual(sent.dev_pid, 200001);
      assert.ok(sent.cuid);
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ result: ['你', '好'], error_code: 0 })) };
    }
    return { status: 500, headers: {}, body: Buffer.from('unexpected') };
  };
  const r = await a.transcribe({ cookie: 'BDUSS=x', wav: makeWav(), gatewayToken: 'gw-tok', accountId: 'acc-1', http: fakeHttp, now: Date.UTC(2026, 11, 17) });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.text, '你好');
  assert.strictEqual(r.durationSec, 1);
  assert.strictEqual(calls.length, 3);
  // 1) sessionToken：桌面头
  assert.strictEqual(calls[0].method, 'GET');
  assert.strictEqual(calls[0].headers['X-Dumate-Client-Type'], 'desktop');
  assert.ok(calls[0].headers['dumate-version']);
  assert.ok(calls[0].headers['X-Requested-With']);
  // 2) BOS PUT：签名头
  assert.strictEqual(calls[1].method, 'PUT');
  assert.ok(calls[1].host.startsWith('bkt.'));
  assert.ok(calls[1].path.startsWith('/uniq1/voice-'));
  assert.ok(calls[1].path.endsWith('.wav'));
  assert.match(calls[1].headers.Authorization, /^bce-auth-v1\/AK\//);
  assert.strictEqual(calls[1].headers['x-bce-security-token'], 'BOS-TOK');
  // 3) topspeed：Bearer + 账号头
  assert.strictEqual(calls[2].host, 'dumate-svc.baidu.com');
  assert.ok(calls[2].path.endsWith('/asr/topspeed'));
  assert.strictEqual(calls[2].headers.Authorization, 'Bearer gw-tok');
  assert.strictEqual(calls[2].headers['X-Dumate-Account-Id'], 'global');
  assert.strictEqual(calls[2].headers['X-Appbuilder-Dumate-Account-Id'], 'acc-1');
});

test('transcribe 错误面：非法 WAV→415；sessionToken 非 200→502/401；ASR error_code→502 带码', async () => {
  const noHttp = async () => { throw new Error('不应发请求'); };
  const bad = await a.transcribe({ cookie: 'c', wav: Buffer.from('x'), http: noHttp });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.statusCode, 415);
  assert.strictEqual(bad.code, 'wav_too_short');

  const sess401 = await a.transcribe({
    cookie: 'c', wav: makeWav(),
    http: async () => ({ status: 401, headers: {}, body: Buffer.from('{"message":"login"}') }),
  });
  assert.strictEqual(sess401.ok, false);
  assert.strictEqual(sess401.statusCode, 401);

  const bosFail = await a.transcribe({
    cookie: 'c', wav: makeWav(),
    http: async (opts) => opts.method === 'GET'
      ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ bosSession: { accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't', endpoint: 'e.bcebos.com', bucket: 'b', sessionUniqId: 'u' } })) }
      : { status: 403, headers: {}, body: Buffer.from('denied') },
  });
  assert.strictEqual(bosFail.ok, false);
  assert.strictEqual(bosFail.statusCode, 502);

  const asrErr = await a.transcribe({
    cookie: 'c', wav: makeWav(), gatewayToken: 'gt',
    http: async (opts) => {
      if (opts.method === 'GET') return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ bosSession: { accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't', endpoint: 'e.bcebos.com', bucket: 'b', sessionUniqId: 'u' } })) };
      if (opts.method === 'PUT') return { status: 200, headers: {}, body: Buffer.from('') };
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ error_code: 3301, error_message: 'audio format error' })) };
    },
  });
  assert.strictEqual(asrErr.ok, false);
  assert.strictEqual(asrErr.statusCode, 502);
  assert.strictEqual(asrErr.errorCode, 3301);
  assert.ok(/audio format error/.test(asrErr.error));
});
