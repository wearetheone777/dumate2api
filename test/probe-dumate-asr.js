// test/probe-dumate-asr.js - 搭子 ASR 真机探针（2026-12-17，P1-4 验证）
//
// ⚠ 会向搭子上游发真实请求（sessionToken / BOS 上传 / topspeed 识别），会消耗
// 少量存储/可能的额度。**必须用户授权后**加 `--yes` 才执行：
//   node test/probe-dumate-asr.js --yes                 # 全流程（一小段静音 WAV）
//   node test/probe-dumate-asr.js --yes --step=session  # 只测 sessionToken（只读）
//
// 输出全部脱敏（密钥/token/签名只显示长度与前缀）。它只回答「协议是否照
// 调研所述工作」，失败时打印 HTTP 状态与错误体（截断）供修正模块。
if (!process.argv.includes('--yes')) {
  console.error('拒绝执行：该探针会向搭子上游发真实请求（可能消耗少量额度）。确认已获授权后加 --yes。');
  process.exit(2);
}
const crypto = require('crypto');
const accounts = require('../src/accounts');
const webPool = require('../src/web-pool');
const dumateAudio = require('../src/dumate-audio');
const cookieUtil = require('../src/cookie');

function argValue(flag) {
  const hit = process.argv.find((a) => a.startsWith(`${flag}=`));
  return hit ? hit.slice(flag.length + 1) : '';
}
const STEP = argValue('--step') || 'all';

function makeSilenceWav(seconds = 1) {
  const dataBytes = 16000 * 2 * seconds;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataBytes, 40);
  return buf;
}
const mask = (s) => {
  const v = String(s || '');
  if (!v) return '(空)';
  return `${v.slice(0, 6)}…(${v.length})`;
};
const short = (b) => String(b || '').replace(/\s+/g, ' ').slice(0, 300);

(async () => {
  const snap = webPool.snapshot().filter((a) => a.enabled && !a.cooling && !a.disabled);
  if (!snap.length) { console.error('没有可用网页账号'); process.exit(1); }
  const acc = accounts.getRaw(snap[0].id);
  const csrf = cookieUtil.extractCsrfToken(acc.cookie);
  const deviceId = require('../src/client-shape').ensureDeviceId(acc);
  console.log(`账号 #${acc.id} ${acc.name} accountId=${mask(require('../src/client-shape').accountIdOf(acc))} csrf=${mask(csrf)} device=${mask(deviceId)}`);

  // ① sessionToken（只读）
  const sess = await dumateAudio.fetchSessionToken({
    cookie: acc.cookie, csrfToken: csrf, deviceId, http: dumateAudio.defaultHttp,
  });
  if (!sess.ok) {
    console.log(`① sessionToken 失败: status=${sess.status} error=${short(sess.error)}`);
    process.exit(1);
  }
  const bs = sess.bosSession;
  console.log(`① sessionToken OK: bucket=${bs.bucket} endpoint=${bs.endpoint} uniq=${mask(bs.sessionUniqId)} ak=${mask(bs.accessKeyId)} sk=${mask(bs.secretAccessKey)} token=${mask(bs.sessionToken)}`);
  if (STEP === 'session') process.exit(0);

  // ② BOS 上传
  const wav = makeSilenceWav(1);
  const up = await dumateAudio.uploadToBos({ bosSession: bs, wav, http: dumateAudio.defaultHttp, now: Date.now() });
  if (!up.ok) {
    console.log(`② BOS 上传失败: status=${up.status} error=${short(up.error)}`);
    process.exit(1);
  }
  console.log(`② BOS 上传 OK: host=${up.host} key=${mask(up.key)} etag=${mask(up.etag)}`);
  if (STEP === 'upload') process.exit(0);

  // ③ 预签名 GET URL（不打印完整签名，只打印路径与参数名）
  const speechUrl = dumateAudio.buildPresignedGetUrl({ bosSession: bs, key: up.key, now: Date.now() });
  const su = new URL(speechUrl);
  console.log(`③ presigned GET: ${su.protocol}//${su.host}${su.pathname}?${[...su.searchParams.keys()].join('&')}`);

  // ③b 先 GET 一下预签名 URL，确认签名被 BOS 接受（返回音频字节）
  const getRes = await new Promise((resolve) => {
    const https = require('https');
    const req = https.get(speechUrl, { timeout: 15000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, len: Buffer.concat(chunks).length, ct: res.headers['content-type'] || '', body: short(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: 'timeout' }); });
  });
  console.log(`③b 预签名 GET: status=${getRes.status} bytes=${getRes.len} ct=${getRes.ct}${getRes.status !== 200 ? ' body=' + getRes.body : ''}`);
  if (STEP === 'presign') process.exit(0);

  // ④ topspeed 识别
  const tok = await webPool.getToken(acc, false);
  if (!tok.ok) { console.log(`④ 取 gateway token 失败: ${short(tok.error)}`); process.exit(1); }
  const rec = await dumateAudio.recognize({
    gatewayToken: tok.token, speechUrl, accountId: require('../src/client-shape').accountIdOf(acc),
    http: dumateAudio.defaultHttp,
  });
  if (!rec.ok) {
    console.log(`④ topspeed 失败: status=${rec.status} errorCode=${rec.errorCode || ''} error=${short(rec.error)}`);
    process.exit(1);
  }
  console.log(`④ topspeed OK: text=${JSON.stringify(rec.text)}`);
  process.exit(0);
})().catch((e) => { console.error('probe error:', e && e.message); process.exit(1); });
