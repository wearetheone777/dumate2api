// src/desktop-auth-sync.js - 桌面 auth.json 变化后自动续上同账号 cookie（2026-12-29，P48）
//
// 定位：本机装着 DuMate 客户端时，客户端重新登录会改写 auth.json（新的
// encryptedCookies / 轮换 BDUSS）。此前只能再去管理端点一次「一键导入」，
// 旧 cookie 失效后网关会一直拿旧凭证打上游，直到有人发现。这里按 **auth.json
// 的 mtime** 判变化，只更新**已有**账号记录的同账号 cookie——不新增账号、
// 不删号，账号池的增删仍由用户显式操作。
//
// 四条边界（改之前先读）：
//   1. **默认关**：`data/desktop-auth-sync.json` 的 `enabled` 默认 false。
//      关闭时 `syncOnce()` 在读配置后立刻返回，**不 stat auth.json、不读
//      账号文件、不写状态**——「开关关着却还在动作」比没有这个功能更坏。
//   2. **只续不增**：找不到同账号（uid / cookie bce-login-accountid / BDUSS 尾）
//      的本地记录时只记 `not_imported`，绝不 create。上传导入是显式动作，
//      后台同步不该悄悄改变账号池成员。
//   3. **mtime 不等才动**：同一 mtime 直接 `skipped:'unchanged'`。import 失败
//      （readStore / 解密）时**不写状态**，下次 tick 还会重试——把失败记成
//      「已同步」等于永久放弃。
//   4. **凭证不落日志**：结果/状态只记 id、uid 与计数；错误信息来自
//      auth-import 的文案（不含 cookie 值）。
//
// 状态文件 `desktop-auth-sync-state.json` 存 {at, mtimeMs, dir, 计数}，不含凭证。
// 配置写盘走 admin/store（0600 + 原子 rename）。
const fs = require('fs');
const path = require('path');
const store = require('./admin/store');
const authImport = require('./auth-import');
const accounts = require('./accounts');

const CONFIG_FILE = 'desktop-auth-sync.json';
const STATE_FILE = 'desktop-auth-sync-state.json';
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;

const DEFAULTS = { enabled: false, dir: '', intervalMs: DEFAULT_INTERVAL_MS };

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const interval = Number(src.intervalMs);
  return {
    enabled: !!src.enabled,
    dir: String(src.dir || '').trim(),
    intervalMs: Number.isFinite(interval) && interval >= 60000 ? Math.floor(interval) : DEFAULT_INTERVAL_MS,
  };
}

function loadConfig() {
  return normalizeConfig(store.readJSON(CONFIG_FILE, null));
}

/** 合并写配置（只接受 enabled / dir / intervalMs，其余字段丢掉） */
function saveConfig(patch = {}) {
  const cur = loadConfig();
  const next = normalizeConfig({
    enabled: patch.enabled !== undefined ? patch.enabled : cur.enabled,
    dir: patch.dir !== undefined ? patch.dir : cur.dir,
    intervalMs: patch.intervalMs !== undefined ? patch.intervalMs : cur.intervalMs,
  });
  store.writeJSON(CONFIG_FILE, next);
  return next;
}

function loadState() {
  const raw = store.readJSON(STATE_FILE, null);
  if (!raw || typeof raw !== 'object') return null;
  return {
    at: Number(raw.at) || 0,
    mtimeMs: Number(raw.mtimeMs) || 0,
    dir: String(raw.dir || ''),
    updated: Number(raw.updated) || 0,
    unchanged: Number(raw.unchanged) || 0,
    not_imported: Number(raw.not_imported) || 0,
    failed: Number(raw.failed) || 0,
  };
}

function effectiveDir(cfg, opts) {
  return String(opts.dir || cfg.dir || authImport.DEFAULT_DIR() || '');
}

/**
 * 跑一轮同步。
 * @param {{force?:boolean, dir?:string, config?:object}} [opts]
 *   force=true 跳过「开关关」与「mtime 未变」两道闸（管理端手动「立即同步」用）
 * @returns {{ok:boolean, skipped?:string, code?:string, error?:string, ...counts}}
 */
function syncOnce(opts = {}) {
  const cfg = opts.config && typeof opts.config === 'object' ? normalizeConfig(opts.config) : loadConfig();
  if (!cfg.enabled && !opts.force) return { ok: true, skipped: 'disabled' };

  const dir = effectiveDir(cfg, opts);
  if (!dir) {
    return { ok: false, code: 'no_dir', error: '未配置桌面 auth.json 目录（当前环境没有 APPDATA，或本机未装客户端）' };
  }
  const authPath = path.join(dir, 'auth.json');
  let st;
  try { st = fs.statSync(authPath); }
  catch (e) {
    return { ok: false, code: 'auth_missing', error: `读不到 auth.json（${dir}）` };
  }

  const state = loadState();
  if (!opts.force && state && state.mtimeMs === st.mtimeMs && state.dir === dir) {
    return { ok: true, skipped: 'unchanged', at: state.at, mtimeMs: state.mtimeMs };
  }

  const r = authImport.importDesktopAuthProfiles({ dir });
  if (!r.ok) {
    // 不写状态：密钥/排布问题修好后（或用户重新登录）下一轮还要重试
    return { ok: false, code: r.code || 'import_failed', error: r.error, failed: r.failed || [] };
  }

  const out = { updated: [], unchanged: [], not_imported: [], failed: [] };
  for (const p of r.profiles) {
    const dup = accounts.findDuplicate(p.cookie, null, p.uid);
    if (!dup) {
      out.not_imported.push({ uid: p.uid, name: p.name_hint, reason: '本地没有同账号记录（自动同步只续 cookie，不新增账号）' });
      continue;
    }
    if (accounts.normalizeCookie(dup.cookie) === p.cookie) {
      out.unchanged.push({ id: dup.id, uid: p.uid });
      continue;
    }
    try {
      accounts.update(dup.id, { cookie: p.cookie });
      // 昵称/uid 只在本地为空时补——用户自己填的名字与既有 uid 不覆盖
      const patch = {};
      if (!dup.nickname && p.name_hint) patch.nickname = p.name_hint;
      if (!dup.uid && p.uid) patch.uid = p.uid;
      if (Object.keys(patch).length) accounts.patchInternal(dup.id, patch);
      out.updated.push({ id: dup.id, uid: p.uid });
    } catch (e) {
      out.failed.push({ id: dup.id, uid: p.uid, error: e.message });
    }
  }

  const summary = {
    at: Date.now(),
    mtimeMs: st.mtimeMs,
    dir,
    updated: out.updated.length,
    unchanged: out.unchanged.length,
    not_imported: out.not_imported.length,
    failed: out.failed.length,
  };
  store.writeJSON(STATE_FILE, summary);
  return { ok: true, ...summary, profiles: r.profiles.length, details: out };
}

let timer = null;

/**
 * 启动后台定时同步（管理端进程）。
 *
 * 定时器间隔在启动时定下（配置里的 intervalMs 改完重启管理端生效）——每轮只
 * 重读 enabled/dir。关闭时每轮的代价是一次小 JSON 读，不碰 auth.json。
 */
function start(opts = {}) {
  if (timer) return timer;
  const cfg = loadConfig();
  const every = Math.max(60000, Number(opts.intervalMs) || cfg.intervalMs || DEFAULT_INTERVAL_MS);
  timer = setInterval(() => {
    let r;
    try { r = syncOnce(); }
    catch (e) {
      console.warn(`[desktop-sync] 同步异常（不阻断）: ${e.message}`);
      return;
    }
    if (!r.ok) {
      // 关闭状态下不会走到这里；开着却失败要留痕（只记原因，不含凭证）
      console.warn(`[desktop-sync] ${r.code || 'failed'}: ${r.error}`);
      return;
    }
    if (r.skipped) return;
    if (r.updated || r.failed) {
      console.log(`[desktop-sync] auth.json 已变化：更新 ${r.updated} / 失败 ${r.failed} / 未导入 ${r.not_imported}（${r.dir}）`);
    }
  }, every);
  if (timer.unref) timer.unref();
  return timer;
}

function stop() {
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = {
  CONFIG_FILE,
  STATE_FILE,
  DEFAULT_INTERVAL_MS,
  loadConfig,
  saveConfig,
  loadState,
  syncOnce,
  start,
  stop,
};
