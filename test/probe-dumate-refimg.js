// test/probe-dumate-refimg.js - 搭子生图「参考图（图生图）」真机探针（2026-12-29，P42）
//
// 回答两条路（按任务给定顺序，前一条成立即停）：
//   A) image_generate_v3 是否直接接受 imageUrls 里放 dataURL
//      （data:image/...;base64,...）—— 1 次真实生图请求；
//   B) 若不接受，走 BOS：sessionToken（只读）→ BOS PUT 图片 → 预签名 GET URL
//      → 用该 URL 打一次生图，端到端验证 —— 1 次真实生图请求 + 2 次零计费请求。
//
// ⚠ 会向搭子上游发真实请求（生图消耗积分；sessionToken/BOS PUT/预签名 GET
// 零计费）。**必须授权后**加 `--yes` 才执行：
//   node test/probe-dumate-refimg.js --yes                 # 先 A，失败自动转 B
//   node test/probe-dumate-refimg.js --yes --step=dataurl  # 只测 A
//   node test/probe-dumate-refimg.js --yes --step=bos      # 只测 B
//   node test/probe-dumate-refimg.js --yes --out r.json    # 结果另存（脱敏）
//
// 隔离口径（与 P31/P41 一致）：DUMATE_ADMIN_DATA / DUMATE_POOL_STATE 指向
// /tmp 下的账号文件**副本**，真实 data/ 只读一次、零写入；只取 token、不喂池
// （不调 markSuccess/markFailure），不触发本地冷却/熔断。输出全部脱敏
// （cookie/token/uid/accountId/deviceId/签名只显示长度与前缀）。
if (!process.argv.includes('--yes')) {
  console.error('拒绝执行：该探针会向搭子上游发真实请求（生图消耗积分）。确认已获授权后加 --yes。');
  process.exit(2);
}
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

// ---- 临时数据目录：复制真实账号文件，真实 data/ 零写入 ----
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p42-refimg-'));
// 账号文件：默认本仓 data/（gitignore，工作树可能没有），可用 --accounts= 显式指定；
// 找不到时回落到主检出（工作树是副本，凭证只在主检出）。
let SRC_ACCOUNTS = argValue('--accounts')
  || path.join(__dirname, '..', 'data', 'web-accounts.json');
if (!fs.existsSync(SRC_ACCOUNTS)) {
  const fallback = '/home/zhou/code/claude/demo/dumate2api/data/web-accounts.json';
  if (fs.existsSync(fallback)) SRC_ACCOUNTS = fallback;
}
if (!fs.existsSync(SRC_ACCOUNTS)) {
  console.error('找不到 web-accounts.json（尝试 --accounts=<path>）');
  process.exit(1);
}
fs.copyFileSync(SRC_ACCOUNTS, path.join(TMP, 'web-accounts.json'));
try { fs.chmodSync(path.join(TMP, 'web-accounts.json'), 0o600); } catch (e) { /* 尽力 */ }
// 账号文件已落盘加密（P56）：源目录若有本机密钥 .creds.key，一并复制到临时目录，
// 否则（迁移过的真实账号）拷过去的密文解不开。未迁移的明文源没有这个文件。
const SRC_KEY = path.join(path.dirname(SRC_ACCOUNTS), '.creds.key');
if (fs.existsSync(SRC_KEY)) {
  fs.copyFileSync(SRC_KEY, path.join(TMP, '.creds.key'));
  try { fs.chmodSync(path.join(TMP, '.creds.key'), 0o600); } catch (e) { /* 尽力 */ }
}
process.env.DUMATE_ADMIN_DATA = TMP;
process.env.DUMATE_POOL_STATE = path.join(TMP, 'pool-state.json');

const accounts = require('../src/accounts');
const webPool = require('../src/web-pool');
const media = require('../src/media');
const mediaBos = require('../src/media-bos');
const dumateAudio = require('../src/dumate-audio');
const cookieUtil = require('../src/cookie');

function argValue(flag) {
  const hit = process.argv.find((a) => a.startsWith(`${flag}=`));
  return hit ? hit.slice(flag.length + 1) : '';
}
const STEP = argValue('--step') || 'all';

// ---- 脱敏 ----
const mask = (s) => {
  const v = String(s || '');
  if (!v) return '(空)';
  return `${v.slice(0, 6)}…(${v.length})`;
};
const short = (b) => String(b || '').replace(/\s+/g, ' ').slice(0, 300);

// ---- 生成一张 64x64 纯色 PNG（纯 zlib + 手算 CRC32，无外部依赖）----
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (~c) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function makePng(w = 64, h = 64) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // 8bit RGB
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    raw[row] = 0; // filter 0
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = 200; raw[row + 2 + x * 3] = 120; raw[row + 3 + x * 3] = 40;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 打一次生图并轮询到终态（复用 media 的提交形状，轮询逻辑内联）。 */
async function runImageGen(token, imageUrls) {
  const built = media.buildImagePayload({
    prompt: '保持参考图的构图与主体，把整体色调改成冷蓝色，扁平插画风格',
    model: 'dumate-image2.2',
    n: 1,
    imageUrls,
  });
  const sub = await media.requestJson(token, 'POST', built.path, built.payload, 60000);
  if (sub.status !== 200 || !sub.json) {
    return { ok: false, stage: 'submit', status: sub.status || 502, error: sub.error || short(sub.raw) };
  }
  if (sub.json.code != null && String(sub.json.code) !== '0' && sub.json.code !== 0) {
    return { ok: false, stage: 'submit', status: 400, error: sub.json.message || `upstream code ${sub.json.code}` };
  }
  const taskId = sub.json.task_id;
  if (!taskId) return { ok: false, stage: 'submit', status: 502, error: '上游未返回 task_id' };
  const deadline = Date.now() + 120000;
  let last = null;
  while (Date.now() < deadline) {
    const q = await media.requestJson(token, 'GET', built.path + '?task_id=' + encodeURIComponent(taskId), null, 30000);
    if (q.status === 200 && q.json) {
      last = q.json;
      const urls = Array.isArray(q.json.imageUrls) ? q.json.imageUrls.filter(Boolean) : [];
      const st = String(q.json.status || '').toLowerCase();
      if (urls.length) return { ok: true, stage: 'poll', taskId, imageUrls: urls };
      if (/fail|error|reject/.test(st)) {
        return { ok: false, stage: 'poll', taskId, status: 400, error: `生图失败: ${q.json.message || st}` };
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return { ok: false, stage: 'poll', taskId, status: 504, error: `生图超时，最后状态: ${JSON.stringify(last || {}).slice(0, 120)}` };
}

(async () => {
  const snap = webPool.snapshot().filter((a) => a.enabled && !a.cooling && !a.disabled);
  if (!snap.length) { console.error('没有可用网页账号'); process.exit(1); }
  const acc = accounts.getRaw(snap[0].id);
  const csrf = cookieUtil.extractCsrfToken(acc.cookie);
  const deviceId = require('../src/client-shape').ensureDeviceId(acc);
  const tok = await webPool.getToken(acc, false);
  if (!tok.ok) { console.error(`取 gateway token 失败: ${short(tok.error)}`); process.exit(1); }
  console.log(`账号 #${acc.id} ${acc.name} accountId=${mask(require('../src/client-shape').accountIdOf(acc))} csrf=${mask(csrf)} device=${mask(deviceId)} token=${mask(tok.token)}`);

  const png = makePng();
  const dataUrl = 'data:image/png;base64,' + png.toString('base64');
  console.log(`参考图: ${png.length}B PNG → dataURL ${dataUrl.length} 字符`);

  const result = { step: STEP, pngBytes: png.length, dataUrlChars: dataUrl.length, paths: {} };

  // ---------- A：dataURL 直传 ----------
  let a = { skipped: STEP !== 'all' && STEP !== 'dataurl' };
  if (!a.skipped) {
    console.log('\n[A] image_generate_v3 + imageUrls=[dataURL]');
    a = await runImageGen(tok.token, [dataUrl]);
    result.paths.A = a;
    if (a.ok) {
      result.verdict = 'A';
      console.log(`[A] 成功：taskId=${a.taskId} 图片 ${a.imageUrls.length} 张（dataURL 直传可用）`);
    } else {
      console.log(`[A] 失败：stage=${a.stage} status=${a.status} error=${short(a.error)}`);
    }
  }

  // ---------- B：BOS 上传 → 预签名 URL → 生图 ----------
  if (result.verdict !== 'A' && (STEP === 'all' || STEP === 'bos')) {
    console.log('\n[B] sessionToken → BOS PUT → 预签名 GET → 生图');
    const sess = await dumateAudio.fetchSessionToken({
      cookie: acc.cookie, csrfToken: csrf, deviceId, http: dumateAudio.defaultHttp,
    });
    if (!sess.ok) {
      result.paths.B = { ok: false, stage: 'session', status: sess.status, error: short(sess.error) };
    } else {
      const bs = sess.bosSession;
      console.log(`[B] sessionToken OK: bucket=${bs.bucket} endpoint=${bs.endpoint} uniq=${mask(bs.sessionUniqId)}`);
      const up = await mediaBos.uploadReferenceImage({
        cookie: acc.cookie, csrfToken: csrf, deviceId, image: png,
        http: dumateAudio.defaultHttp,
      });
      if (!up.ok) {
        result.paths.B = { ok: false, stage: 'upload', status: up.status || 0, error: short(up.error) };
      } else {
        console.log(`[B] BOS 上传 OK: key=${mask(up.key)} ${up.bytes}B ${up.format}`);
        // 预签名 URL 自检：GET 一次确认签名被 BOS 接受（零计费）
        const getRes = await new Promise((resolve) => {
          const https = require('https');
          const req = https.get(up.url, { timeout: 15000 }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, len: Buffer.concat(chunks).length }));
          });
          req.on('error', (e) => resolve({ status: 0, error: e.message }));
          req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: 'timeout' }); });
        });
        console.log(`[B] 预签名 GET 自检: status=${getRes.status} bytes=${getRes.len || 0}${getRes.status !== 200 ? ' error=' + getRes.error : ''}`);
        const gen = await runImageGen(tok.token, [up.url]);
        result.paths.B = { ok: gen.ok, stage: gen.stage, status: gen.status, error: gen.error, taskId: gen.taskId, imageUrls: gen.ok ? gen.imageUrls : undefined, presignGetStatus: getRes.status };
        if (gen.ok) {
          result.verdict = 'B';
          console.log(`[B] 成功：taskId=${gen.taskId} 图片 ${gen.imageUrls.length} 张（BOS 预签名 URL 端到端可用）`);
        } else {
          console.log(`[B] 失败：stage=${gen.stage} status=${gen.status} error=${short(gen.error)}`);
        }
      }
    }
  }

  result.verdict = result.verdict || (STEP === 'all' ? 'none' : STEP);
  const out = argValue('--out');
  if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2));
  console.log('\n=== 探针结论 ===');
  console.log(JSON.stringify({ verdict: result.verdict, A: result.paths.A || 'skipped', B: result.paths.B || 'skipped' }, null, 2));
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error('probe error:', e && e.message); process.exit(1); });
