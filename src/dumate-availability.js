// src/dumate-availability.js - 搭子模型可用性探针结果（2026-12-17，P1-3 离线部分）
//
// 社区两个仓对同一批模型给出相反结论（gpt-*/minimax-m4/glm-54/ernie-v55-preview/
// doubao-seed-2-1-lite：一仓说 400 required headers invalid，一仓说可用），
// **不能按任何一方的 README 删名单**。这里不猜：由探针脚本（用户授权后运行）
// 逐个发最小请求，把结论落盘 `data/dumate-availability.json`，7 天 TTL；
// 默认行为不变（没有探针记录/已过期 → 不算 dead），只在探针**明确**给出
// dead / required_headers 时才让 /v1/models 默认不暴露该模型。
//
// 状态：
//   ok               2xx（探测成功）
//   dead             404 / invalid_model / api not registered 等「这个名字不存在」
//   required_headers 400 required headers invalid（官方头/网关形状问题，不是名字不存在）
//   denied           403 model_access_denied（头校验通过，账号无该模型权限——
//                    不隐藏：同池另一账号/换套餐可能可用，model-info 如实展示）
//   error            其余失败（429/5xx/网络/未知 400）——不隐藏，交由下次探针复核
// 记录带 `shape`（web/official）：探针结果绑定当时的请求头形状，问「当前形状」
// 只认同形状的记录（形状不同/过期 = 没探过，不隐藏）。
'use strict';

const fs = require('fs');
const path = require('path');
const filelock = require('./filelock');

const FILE = 'dumate-availability.json';
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

function filePath() {
  const dir = process.env.DUMATE_ADMIN_DATA || path.resolve(__dirname, '..', 'data');
  return path.join(dir, FILE);
}

function messageOf(r) {
  const j = r && r.json;
  const parts = [];
  if (j && typeof j === 'object') {
    const e = j.error;
    if (e && typeof e === 'object') {
      if (e.message) parts.push(String(e.message));
      if (e.code) parts.push(String(e.code));
    } else if (typeof e === 'string') parts.push(e);
    if (j.message) parts.push(String(j.message));
  }
  if (!parts.length && r && r.error) parts.push(String(r.error));
  if (!parts.length && r && typeof r.raw === 'string') parts.push(r.raw.slice(0, 200));
  return parts.filter(Boolean).join(' ').slice(0, 300);
}

/** 把一次探测结果归一成 { status, http, message, real_model } */
function classifyProbe(r) {
  const status = Number(r && r.status) || 0;
  const msg = messageOf(r);
  const real = (r && r.headers && r.headers['x-dumate-gw-realmodel']) || '';
  if (r && r.ok) return { status: 'ok', http: status, message: msg, real_model: String(real || '') };
  if (/required\s+headers?\s+invalid/i.test(msg)) {
    return { status: 'required_headers', http: status, message: msg, real_model: '' };
  }
  if (status === 403 && /model_access_denied/i.test(msg)) {
    return { status: 'denied', http: status, message: msg, real_model: '' };
  }
  if (status === 404 || /invalid_model|api not registered|model[^.]{0,40}(not\s*found|not\s*exist|does not exist)/i.test(msg)) {
    return { status: 'dead', http: status, message: msg, real_model: '' };
  }
  return { status: 'error', http: status, message: msg, real_model: String(real || '') };
}

function readRaw() {
  try {
    const j = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    if (j && typeof j === 'object' && j.models && typeof j.models === 'object' && !Array.isArray(j.models)) {
      return { updated_at: Number(j.updated_at) || 0, models: j.models };
    }
  } catch (e) { /* 不存在或损坏 */ }
  return { updated_at: 0, models: {} };
}

function currentShape(explicit) {
  if (explicit) return String(explicit);
  try { return require('./client-shape').clientShape(); } catch (e) { return 'official'; }
}

function fresh(entry, now, shape) {
  if (!entry || typeof entry !== 'object') return null;
  const at = Number(entry.checked_at) || 0;
  if (!at || now - at >= TTL_MS) return null;
  // 带 shape 的新记录只对同形状生效；无 shape 的旧记录兼容任意形状
  if (shape && entry.shape && entry.shape !== shape) return null;
  return entry;
}

/** 读取当前有效的探针结果（过期条目被过滤掉） */
function load(opts = {}) {
  const now = Number(opts.now) || Date.now();
  const shape = opts.shape !== undefined ? opts.shape : currentShape();
  const raw = readRaw();
  const models = {};
  for (const [k, v] of Object.entries(raw.models)) {
    const e = fresh(v, now, shape);
    if (e) models[k] = e;
  }
  return { updated_at: raw.updated_at, models };
}

/** 某模型的新鲜探针结果；没有/过期返回 null */
function statusOf(name, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const shape = opts.shape !== undefined ? opts.shape : currentShape();
  return fresh(readRaw().models[String(name || '')], now, shape);
}

function enabledAccountIds() {
  try {
    const accounts = require('./accounts');
    return new Set(accounts.load().accounts.filter((a) => a.enabled !== false)
      .map((a) => String(require('./client-shape').accountIdOf(a))).filter(Boolean));
  } catch (e) { return null; }
}

/**
 * 探针明确判定不可用的模型（dead / required_headers / denied）默认不暴露。
 *
 * 2026-12-17：`denied`（403 model_access_denied）是**账号级**权限结论——
 * 只在「池里全部启用账号都被该模型拒绝」时才隐藏。为此记录按账号累计
 * `denied_by`：新增一个会员/高套餐账号还没被探过时，该模型会重新出现在
 * /v1/models（可用性未知胜过永久误隐藏）；重跑探针若新账号也被拒，
 * `denied_by` 覆盖全部账号后再次隐藏。`dead`/`required_headers` 是模型级
 * 结论，不受账号集影响。`opts.accountIds` 可注入（测试用）。
 */
function isHidden(name, opts = {}) {
  const e = statusOf(name, opts);
  if (!e) return false;
  if (e.status === 'dead' || e.status === 'required_headers') return true;
  if (e.status !== 'denied') return false;
  const cur = opts.accountIds || enabledAccountIds();
  if (!cur || !cur.size) return true; // 读不到账号集按旧行为隐藏
  const deniedBy = Array.isArray(e.denied_by) ? e.denied_by.map(String) : [];
  if (!deniedBy.length) {
    // 无账号归属的旧记录（或单账号探测）——按旧行为隐藏
    return true;
  }
  // 池里每个启用账号都被拒过才隐藏；有未探过的新账号时不隐藏
  for (const id of cur) if (!deniedBy.includes(id)) return false;
  return true;
}

/** 写入一批探针结果（合并旧记录；原子写 + 文件锁） */
function record(results, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const shape = currentShape(opts.shape);
  const target = filePath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return filelock.withLock(target, () => {
    const raw = readRaw();
    for (const [name, out] of Object.entries(results || {})) {
      if (!name || !out) continue;
      const prev = raw.models[name] && typeof raw.models[name] === 'object' ? raw.models[name] : null;
      const probedBy = String(out.probed_account || opts.probedAccount || '');
      let deniedBy = Array.isArray(out.denied_by) ? out.denied_by.map(String) : null;
      if (!deniedBy) {
        // 同一 shape 的旧 denied_by 累计；换了 shape 或状态不再是 denied 就清空
        const sameCtx = prev && prev.shape === shape && prev.status === out.status;
        deniedBy = (sameCtx && Array.isArray(prev.denied_by)) ? prev.denied_by.map(String) : [];
        if (out.status === 'denied' && probedBy && !deniedBy.includes(probedBy)) deniedBy.push(probedBy);
        if (out.status !== 'denied') deniedBy = [];
      }
      raw.models[name] = {
        status: out.status,
        http: out.http != null ? out.http : null,
        message: String(out.message || '').slice(0, 300),
        real_model: String(out.real_model || ''),
        shape,
        ...(probedBy && out.status === 'denied' ? { probed_account: probedBy } : {}),
        ...(deniedBy.length ? { denied_by: deniedBy } : {}),
        checked_at: Number(out.checked_at) || now,
      };
    }
    raw.updated_at = now;
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8');
    filelock.renameAtomic(tmp, target);
    return raw;
  });
}

module.exports = {
  FILE,
  TTL_MS,
  filePath,
  classifyProbe,
  load,
  statusOf,
  isHidden,
  record,
};
