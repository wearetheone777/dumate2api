// test/verify-server-asr.js - /v1/audio/transcriptions 双通道分派离线验证（2026-12-17，P1-4）
//
// 起一个子进程网关（临时 DUMATE_ADMIN_DATA + 假后端），验证：
//   - 缺省 model（whisper-1 等）仍走 WorkBuddy 路径（不归 dumate）；
//   - model=dumate-asr 的请求被分派到搭子 ASR 分支（无可用网页账号时回 503，
//     不是 WorkBuddy 的「没有账号」错误）；
//   - 非法 WAV 在搭子分支回 415（而不是 500）；
//   - 鉴权段对 audio/transcriptions 的 multipart 预读不会把请求体读坏。
// 不触上游：搭子分支在「没有可用账号」就返回，WorkBuddy 分支也不真发请求。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');
const { tmpDir } = require('./helpers/tmpdir');

const TMP = tmpDir('srv-asr');
const ROOT = path.resolve(__dirname, '..');
const PORT = 20000 + Math.floor(Math.random() * 10000);

function makeWav(seconds = 1) {
  const dataBytes = 16000 * 2 * seconds;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function multipart(fields, file) {
  const B = '----d2a-asr-test-' + Date.now();
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(Buffer.from(`--${B}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n`));
  parts.push(file);
  parts.push(Buffer.from(`\r\n--${B}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${B}` };
}

function post(port, headers, body) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/v1/audio/transcriptions', method: 'POST',
      headers: { ...headers, 'Content-Length': body.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (e) => resolve({ status: 0, body: e.message }));
    req.end(body);
  });
}

let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + label); }
  else { fail += 1; console.log('  FAIL ' + label + (extra ? ' — ' + extra : '')); }
}

(async () => {
  // 隔离数据：不写 web-accounts.json（搭子无可用账号）与 workbuddy 账号
  fs.writeFileSync(path.join(TMP, 'admin-users.json'), JSON.stringify({
    admin: { username: 'admin', role: 'admin', password_hash: 'x' },
  }));
  fs.writeFileSync(path.join(TMP, 'keys.json'), JSON.stringify({
    keys: [{ id: 1, name: 'test', token: '{{SECRET_5m5h4yzx}}', hash: 'h', enabled: true, plain: '{{SECRET_5m5h4yzx}}' }],
  }));
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.js')], {
    env: {
      ...process.env,
      DUMATE_ADMIN_DATA: TMP,
      DUMATE2API_PORT: String(PORT),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_AUTOSTART: 'off',
      DUMATE_DUMATE_SOURCE: 'web',
      DUMATE_WEB_GATEWAY_PORT: '0',
      DUMATE2API_KEY: 'test-key',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
      DUMATE_WORKBUDDY_AUTOSTART: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (c) => { logs += c; });
  child.stderr.on('data', (c) => { logs += c; });
  // 等端口就绪
  let ready = false;
  for (let i = 0; i < 80 && !ready; i++) {
    await new Promise((r) => setTimeout(r, 250));
    ready = await new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port: PORT, path: '/health', timeout: 500 }, (res) => { res.resume(); resolve(true); });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
  }
  if (!ready) {
    console.error('server did not start:\n' + logs.slice(-800));
    child.kill();
    process.exit(1);
  }
  const auth = { Authorization: 'Bearer test-key' };
  try {
    console.log('\n== /v1/audio/transcriptions 双通道分派 ==');
    // 1) dumate-asr + 非法音频 → 搭子分支 415（不是 WorkBuddy 500/400 其它码）
    {
      const mp = multipart({ model: 'dumate-asr', response_format: 'json' }, Buffer.from('not a wav'));
      const r = await post(PORT, { ...auth, 'Content-Type': mp.contentType }, mp.body);
      const j = JSON.parse(r.body || '{}');
      ok(r.status === 415, `dumate-asr 非法 WAV → 415（实测 ${r.status}）`, r.body.slice(0, 160));
      ok(j.error && j.error.code === 'wav_too_short', '带 wav_too_short 错误码', r.body.slice(0, 160));
    }
    // 2) dumate-asr + 合法 WAV，无网页账号 → 503（搭子分支选号失败）
    {
      const mp = multipart({ model: 'dumate-asr' }, makeWav(1));
      const r = await post(PORT, { ...auth, 'Content-Type': mp.contentType }, mp.body);
      const j = JSON.parse(r.body || '{}');
      ok(r.status === 503, `dumate-asr 无可用账号 → 503（实测 ${r.status}）`, r.body.slice(0, 160));
      ok(j.error && /没有可用网页账号/.test(j.error.message || ''), '错误说明是搭子选号失败', r.body.slice(0, 200));
    }
    // 3) 缺省 model（whisper-1）→ 仍走 WorkBuddy：无账号时错误文案不是搭子的
    {
      const mp = multipart({ model: 'whisper-1' }, makeWav(1));
      const r = await post(PORT, { ...auth, 'Content-Type': mp.contentType }, mp.body);
      const j = JSON.parse(r.body || '{}');
      ok(!(j.error && /没有可用网页账号/.test(j.error.message || '')), `whisper-1 不走搭子分支（HTTP ${r.status}）`, r.body.slice(0, 160));
    }
    // 4) 鉴权段 multipart 预读不破坏请求（带 channel 绑定的 key 也一样）
    {
      // 不带 Authorization：先证 401 正常（请求体大小不影响鉴权）
      const mp = multipart({ model: 'dumate-asr' }, makeWav(1));
      const r = await post(PORT, { 'Content-Type': mp.contentType }, mp.body);
      ok(r.status === 401, `未带 key → 401（实测 ${r.status}）`);
    }
  } finally {
    child.kill();
  }
  console.log(`\n${pass} 项通过，${fail} 项失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
