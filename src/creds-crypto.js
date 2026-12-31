// src/creds-crypto.js - 账号凭据落盘加密（G12 / P56；P69 纳入回收站文件）
//
// 背景：data/ 下的五个账号文件（web / qwenwork / traework / qoder / workbuddy）
// 与五个账号回收站文件（`*-accounts-trash.json`，凭据原样保留）存的都是能直接
// 调上游的凭证（cookie / refresh token），原来是明文 JSON——
// accounts.js 文件头自己写着「data/ 目录的权限就是这些账号的权限边界」。
// 本模块把落盘换成 AES-256-GCM 信封，权限边界不再是「目录权限」，
// 而是「目录权限 + 密钥文件」。
//
// 设计取舍（全文见 docs/LANDING-2026-12-30-P56.md）：
//   - **本机密钥文件，不用 Windows DPAPI**：DPAPI 只有 Windows、且绑定用户
//     登录态；本仓网关在 Linux / WSL / Docker 都要跑。所以密钥是 data 目录下
//     的 `.creds.key`（或 `DUMATE_CREDS_KEY_FILE` 指向的文件），32 字节、0600。
//   - **加密只防「磁盘备份 / 云端同步 / 误传」拿到文件**，防不了本机被读：
//     进程 Running 时验证密钥总在内存里、明文字符串也总在内存里。别把它当
//     「本机隔离」的替代品。
//   - **信封可自描述**：`{ enc:'v1', alg:'aes-256-gcm', iv, tag, data }`。
//     认不出的版本/算法**如实拒绝**，不猜、不回落明文。
//
// 三条硬约束（写错会静默毁账号）：
//   1. **解不开绝不当空数据**：读失败（错 key / 坏信封 / 缺 key / 坏 JSON）一律
//      抛 `CredsError`，让上层 load() 抛出去；RMW 的 save() 因此根本走不到，
//      文件不会被 `{accounts:[]}` 覆盖。
//   2. **缺 key 时不生成新 key**：只有当目标文件不存在、或仍是明文时才生成；
//      目标已是信封又缺 key → 抛 `creds_key_missing`（生成新 key 等于把旧密文
//      永久废掉）。
//   3. **密钥永不进备份 / 日志**：本模块不打印密钥；备份分区表也不收录它。
//
// 读兼容：旧明文文件照读（附一条一次性告警），用 `migrateFile()` / 管理端
// `POST /api/admin/creds/migrate` 显式迁移到信封。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const filelock = require('./filelock');
const fileperm = require('./fileperm');

const ENC_VERSION = 'v1';
const ALG = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

// 五个账号凭据文件（保持「五个账号文件」口径）。新增通道账号文件时加一行。
// shape:'accounts' 表示顶层是 { accounts: [...] }。
const ACCOUNT_FILES = [
  { file: 'web-accounts.json', label: '搭子网页账号', shape: 'accounts' },
  { file: 'qwenwork-accounts.json', label: '千问办公账号', shape: 'accounts' },
  { file: 'traework-accounts.json', label: 'TRAE Work 账号', shape: 'accounts' },
  { file: 'qoder-accounts.json', label: 'Qoder 账号', shape: 'accounts' },
  { file: 'workbuddy-accounts.json', label: 'WorkBuddy 账号', shape: 'accounts' },
];

// 五个账号回收站文件（P69）：同样是凭据文件（记录里内嵌 cookie / token），
// 顶层形状是**数组**而不是 { accounts: [] }。
const TRASH_FILES = [
  { file: 'web-accounts-trash.json', label: '搭子网页账号回收站', shape: 'array' },
  { file: 'qwenwork-accounts-trash.json', label: '千问办公账号回收站', shape: 'array' },
  { file: 'traework-accounts-trash.json', label: 'TRAE Work 账号回收站', shape: 'array' },
  { file: 'qoder-accounts-trash.json', label: 'Qoder 账号回收站', shape: 'array' },
  { file: 'workbuddy-accounts-trash.json', label: 'WorkBuddy 账号回收站', shape: 'array' },
];

// 全部凭据文件清单（迁移与状态接口用）：账号 5 + 回收站 5。
const CRED_FILES = [...ACCOUNT_FILES, ...TRASH_FILES];

class CredsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CredsError';
    this.code = code;
  }
}

function credsError(code, message) { return new CredsError(code, message); }

function dataDir() {
  return process.env.DUMATE_ADMIN_DATA || path.resolve(__dirname, '..', 'data');
}

function keyFilePath() {
  const explicit = String(process.env.DUMATE_CREDS_KEY_FILE || '').trim();
  if (explicit) return path.resolve(explicit);
  return path.join(dataDir(), '.creds.key');
}

function fileLabel(filePath) { return path.basename(String(filePath || '')); }

// ---------------------------------------------------------------------------
// 密钥：读 / 生成
// ---------------------------------------------------------------------------

/** 把密钥文件内容解成 32 字节 Buffer；认 base64 / 64位 hex / 裸 32 字节。解不出返回 null */
function decodeKey(buf) {
  if (!buf || !buf.length) return null;
  const text = buf.toString('utf8').replace(/^\uFEFF/, '').trim();
  if (text) {
    if (/^[0-9a-fA-F]{64}$/.test(text)) {
      const b = Buffer.from(text, 'hex');
      if (b.length === KEY_BYTES) return b;
    }
    const b64 = Buffer.from(text, 'base64');
    if (b64.length === KEY_BYTES) return b64;
  }
  // 裸二进制（32 字节）
  if (buf.length === KEY_BYTES) return buf;
  return null;
}

/** 读已有密钥；不存在返回 null；存在但不合法抛 creds_key_invalid */
function readKeyExisting(p) {
  let buf;
  try { buf = fs.readFileSync(p); }
  catch (e) {
    if (e.code === 'ENOENT') return null;
    throw credsError('creds_key_unreadable', `读取凭证密钥文件失败（${p}）：${e.message}`);
  }
  const key = decodeKey(buf);
  if (!key) {
    throw credsError('creds_key_invalid',
      `凭证密钥文件 ${p} 不是 32 字节（收到 ${buf.length} 字节），无法解密账号文件；已拒绝，不覆盖原文件`);
  }
  return key;
}

/** 生成并原子落盘一把新密钥（filelock 互斥：两个进程同时首写只留一把） */
function generateKey() {
  const p = keyFilePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  return filelock.withLock(p, () => {
    const existing = readKeyExisting(p);
    if (existing) return existing;
    const key = crypto.randomBytes(KEY_BYTES);
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, `${key.toString('base64')}\n`, { encoding: 'utf8', mode: 0o600 });
    fileperm.harden(tmp);
    filelock.renameAtomic(tmp, p);
    fileperm.harden(p);
    return key;
  });
}

function requireKeyForRead() {
  const p = keyFilePath();
  const key = readKeyExisting(p);
  if (!key) {
    throw credsError('creds_key_missing',
      `账号文件是加密的，但找不到密钥文件 ${p}（不会生成新密钥、不会覆盖原文件）。`
      + '请恢复该密钥文件，或设 DUMATE_CREDS_KEY_FILE 指向它');
  }
  return key;
}

// ---------------------------------------------------------------------------
// 信封
// ---------------------------------------------------------------------------

function isEnvelope(obj) {
  return !!obj && typeof obj === 'object' && !Array.isArray(obj)
    && typeof obj.enc === 'string' && (obj.enc === ENC_VERSION
      || (Object.prototype.hasOwnProperty.call(obj, 'iv') && Object.prototype.hasOwnProperty.call(obj, 'data')));
}

function b64buf(v) {
  if (typeof v !== 'string' || !v) return null;
  return Buffer.from(v, 'base64');
}

function encryptObject(data, key) {
  const plaintext = JSON.stringify(data, null, 2);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALG, key, iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    enc: ENC_VERSION,
    alg: ALG,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: body.toString('base64'),
  };
}

function decryptObject(env, key, filePath) {
  if (env.enc !== ENC_VERSION) {
    throw credsError('creds_unsupported',
      `账号文件 ${fileLabel(filePath)} 的信封版本 ${env.enc} 不受支持（本版本只认 ${ENC_VERSION}）`);
  }
  if (env.alg !== ALG) {
    throw credsError('creds_unsupported',
      `账号文件 ${fileLabel(filePath)} 的加密算法 ${env.alg} 不受支持（本版本只认 ${ALG}）`);
  }
  const iv = b64buf(env.iv);
  const tag = b64buf(env.tag);
  const ct = b64buf(env.data);
  if (!iv || iv.length !== IV_BYTES || !tag || tag.length !== TAG_BYTES || !ct) {
    throw credsError('creds_envelope_invalid',
      `账号文件 ${fileLabel(filePath)} 的密文信封字段不完整（iv/tag/data）；已拒绝，不覆盖原文件`);
  }
  let plaintext;
  try {
    const d = crypto.createDecipheriv(ALG, key, iv);
    d.setAuthTag(tag);
    plaintext = Buffer.concat([d.update(ct), d.final()]);
  } catch (e) {
    throw credsError('creds_decrypt_failed',
      `账号文件 ${fileLabel(filePath)} 解密失败（GCM 校验不通过）：密钥与文件不匹配，或文件被篡改；`
      + '已拒绝，不会覆盖原文件');
  }
  try {
    return JSON.parse(plaintext.toString('utf8'));
  } catch (e) {
    throw credsError('creds_bad_json', `账号文件 ${fileLabel(filePath)} 解密后不是合法 JSON`);
  }
}

// ---------------------------------------------------------------------------
// 明文告警（每进程每文件一次）
// ---------------------------------------------------------------------------

const warnedPlaintext = new Set();
function warnPlaintext(filePath) {
  const k = path.resolve(String(filePath));
  if (warnedPlaintext.has(k)) return;
  warnedPlaintext.add(k);
  try {
    console.warn(`[creds] 凭据文件 ${fileLabel(filePath)} 仍是明文；可用管理端 POST /api/admin/creds/migrate 一次性加密（读兼容，不影响使用）`);
  } catch (e) { /* 告警绝不阻断读 */ }
}
function _resetWarnState() { warnedPlaintext.clear(); }

// ---------------------------------------------------------------------------
// 读 / 写
// ---------------------------------------------------------------------------

/**
 * 读一个账号文件。
 * @returns {{exists:boolean, encrypted:boolean, data:object|null}}
 * 文件不存在 → {exists:false, data:null}；明文/信封都返回解析后的对象。
 * 坏 JSON / 坏信封 / 错 key / 缺 key → 抛 CredsError（绝不返回空对象）。
 */
function readJSON(filePath) {
  let text;
  try { text = fs.readFileSync(filePath, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return { exists: false, encrypted: false, data: null };
    throw credsError('creds_read_failed', `读取账号文件 ${fileLabel(filePath)} 失败：${e.message}`);
  }
  if (!text.trim()) return { exists: false, encrypted: false, data: null };

  let parsed;
  try { parsed = JSON.parse(text); }
  catch (e) {
    throw credsError('creds_bad_json',
      `账号文件 ${fileLabel(filePath)} 不是合法 JSON（已拒绝，不覆盖原文件）：${e.message}`);
  }
  if (isEnvelope(parsed)) {
    const key = requireKeyForRead();
    return { exists: true, encrypted: true, data: decryptObject(parsed, key, filePath) };
  }
  warnPlaintext(filePath);
  return { exists: true, encrypted: false, data: parsed };
}

/**
 * 加密写。先确认目标现状：若目标已是信封就**必须**有可用密钥（缺则拒绝，
 * 绝不生成新密钥把旧密文废掉）；否则（不存在/明文）才允许生成密钥。
 */
function writeJSON(filePath, data) {
  const target = filePath;
  let targetEncrypted = false;
  try {
    const text = fs.readFileSync(target, 'utf8');
    if (text.trim()) {
      let prev = null;
      try { prev = JSON.parse(text); } catch (e) { prev = null; }
      if (prev && isEnvelope(prev)) {
        targetEncrypted = true;
        // 已是信封但解不开：宁可失败也不拿新 key 覆盖（旧密文就没救了）
        const key = readKeyExisting(keyFilePath());
        if (!key) {
          throw credsError('creds_key_missing',
            `账号文件 ${fileLabel(target)} 已是加密的，但密钥文件 ${keyFilePath()} 缺失；`
            + '拒绝写入（生成新密钥会让旧密文永久无法解密）');
        }
        if (!prev.alg || prev.alg !== ALG) {
          throw credsError('creds_unsupported',
            `账号文件 ${fileLabel(target)} 的加密算法 ${prev.alg} 不受支持`);
        }
      }
    }
  } catch (e) {
    if (e instanceof CredsError) throw e;
    // 读目标失败（非 ENOENT）时保守：若无法判断是否加密，不冒险生成新 key
    if (e && e.code !== 'ENOENT') {
      throw credsError('creds_read_failed', `写入前读取账号文件 ${fileLabel(target)} 失败：${e.message}`);
    }
  }

  let key = readKeyExisting(keyFilePath());
  if (!key) {
    if (targetEncrypted) {
      throw credsError('creds_key_missing',
        `账号文件 ${fileLabel(target)} 已是加密的，但密钥文件 ${keyFilePath()} 缺失；拒绝写入`);
    }
    key = generateKey();
  }
  const envelope = encryptObject(data, key);
  atomicWriteJSON(target, envelope);
  return data;
}

function atomicWriteJSON(target, obj) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
  fileperm.harden(tmp);
  filelock.renameAtomic(tmp, target);
  fileperm.harden(target);
}

/**
 * 把单个文件从明文迁成信封（幂等：已加密跳过、不存在跳过）。
 * 坏文件如实报错、不写。
 * @returns {{ok:boolean, migrated?:boolean, skipped?:boolean, reason?:string, error?:string, code?:string}}
 */
function migrateFile(filePath) {
  let r;
  try { r = readJSON(filePath); }
  catch (e) { return { ok: false, error: e.message, code: e.code || 'creds_error' }; }
  if (!r.exists) return { ok: true, skipped: true, reason: 'missing' };
  if (r.encrypted) return { ok: true, skipped: true, reason: 'already-encrypted' };
  try { writeJSON(filePath, r.data); }
  catch (e) { return { ok: false, error: e.message, code: e.code || 'creds_error' }; }
  return { ok: true, migrated: true };
}

/** 迁移全部凭据文件（账号 5 + 回收站 5；管理端按钮与离线工具共用）。逐文件回报，坏文件不阻断其余 */
function migrateAll(dir) {
  const base = dir || dataDir();
  return CRED_FILES.map((spec) => ({ file: spec.file, label: spec.label, ...migrateFile(path.join(base, spec.file)) }));
}

/** 密钥状态（给管理端点只读展示；绝不返回密钥本身） */
function keyStatus() {
  const p = keyFilePath();
  let exists = false;
  try { fs.statSync(p); exists = true; } catch (e) { /* 不存在 */ }
  let valid = false;
  let error = '';
  try { valid = !!readKeyExisting(p); }
  catch (e) { error = e.code || 'creds_key_invalid'; }
  let mode = null;
  if (exists && process.platform !== 'win32') {
    try { mode = fs.statSync(p).mode & 0o777; } catch (e) { /* 竞态 */ }
  }
  return { file: p, exists, valid, mode, error };
}

module.exports = {
  CredsError,
  ENC_VERSION,
  ALG,
  ACCOUNT_FILES,
  TRASH_FILES,
  CRED_FILES,
  dataDir,
  keyFilePath,
  keyStatus,
  isEnvelope,
  readJSON,
  writeJSON,
  migrateFile,
  migrateAll,
  decodeKey,
  _resetWarnState,
};
