// src/auth-import.js - 桌面端登录态直读导入（2026-11-07 清单项 6 尾巴；2026-12-17 P1-2 多 profile）
//
// 把本机 DuMate 桌面客户端的登录态（auth.json 的加密 cookies）解密成
// 网页凭证账号，免去「开浏览器 → DevTools 复制 Cookie」的手工步骤。
// 排布来自 2026-11-07 本机实测（test 临时脚本三轮，跑完即删）：
//
//   auth.json.cookies    base64 密文，排布 = [12B iv][16B authTag][ciphertext]
//                        ——**tag 前置**（紧跟 iv，不在尾部），社区项目
//                        magpie-dumage 只写了「AES-256-GCM + .cookie-key」，
//                        这个排布细节是我们实测出来的
//   .cookie-key          32B 密钥（与 auth.json 同目录）
//   明文                 Electron cookies 数组 JSON：
//                        [{name, value, domain, httpOnly, expirationDate…}]
//
// 多账号（2026-12-17 P1-2）：客户端的 `auth.accountProfiles[]` 每个条目
// {profileId, loginType, bceAccountId, bceUserId, displayName, encryptedCookies}
// 各自对应一个登录过的账号；旧版/单账号时加密串在顶层 `auth.cookies`
// （当前活跃 profile 的凭据）。逐 profile 解密——一个 profile 失败不拖垮
// 其余；`loginType` 非 bce 的跳过；过期 cookie 过滤；没有任何 profile 可解
// 时回退顶层 cookies（旧版兼容）。
//
// 域过滤：拼百度登录链路全部 cookie（baidu.com / bce.baidu.com / passport
// 等），排除明确的统计与无关域（hm 统计 / hao123 / yoojia / xlab）——
// 上游自己挑需要的字段，与「手动粘贴完整 Cookie」同一口径。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cookieUtil = require('./cookie');

const DEFAULT_DIR = () => path.join(process.env.APPDATA || '', 'qianfan-desktop-app');

// 无关域：统计/第三方，与登录态无关（实测 57 条里它们占了 5 条）
const SKIP_DOMAINS = new Set(['.hm.baidu.com', 'hao123.com', '.hao123.com', 'yoojia.com', '.yoojia.com', 'xlab.baidu.com']);

/** 解密 `[12B iv][16B tag][ciphertext]` 的 base64 密文 → cookies 数组（抛错由调用方处理） */
function decryptCookieBlob(encrypted, key) {
  const raw = Buffer.from(String(encrypted || ''), 'base64');
  if (raw.length < 12 + 16 + 1) throw new Error(`cookies 密文过短（${raw.length}B），排布异常`);
  const d = crypto.createDecipheriv('aes-256-gcm', key, raw.slice(0, 12));
  d.setAuthTag(raw.slice(12, 28));
  const parsed = JSON.parse(Buffer.concat([d.update(raw.slice(28)), d.final()]).toString('utf8'));
  if (!Array.isArray(parsed)) throw new Error('解密结果不是 cookie 数组');
  return parsed;
}

/** 读 auth.json + .cookie-key。失败返回 `{ok:false, error}`（消息保持旧口径） */
function readStore(dir) {
  const authPath = path.join(dir, 'auth.json');
  const keyPath = path.join(dir, '.cookie-key');
  let auth, key;
  try {
    auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    key = fs.readFileSync(keyPath);
  } catch (e) {
    return { ok: false, error: `读不到桌面端登录态文件（${e.message}）。确认本机装过 DuMate 客户端并登录过。` };
  }
  if (!key || key.length !== 32) {
    return { ok: false, error: '.cookie-key 不是 32 字节，解密排布可能已变——如实拒绝，不猜' };
  }
  return { ok: true, auth, key };
}

/** cookie 数组 → Cookie 头（跳过统计域与过期 cookie；值按引号规则序列化） */
function cookiesToHeader(cookies) {
  const nowSec = Date.now() / 1000;
  const parts = [];
  let skipped = 0;
  let expired = 0;
  for (const c of Array.isArray(cookies) ? cookies : []) {
    if (!c || !c.name || c.value == null) continue;
    if (SKIP_DOMAINS.has(String(c.domain))) { skipped += 1; continue; }
    if (typeof c.expirationDate === 'number' && c.expirationDate <= nowSec) { expired += 1; continue; }
    parts.push(`${c.name}=${cookieUtil.formatCookieValue(c.value)}`);
  }
  return {
    cookie: parts.join('; '),
    cookie_count: parts.length,
    skipped_domains: skipped,
    expired_skipped: expired,
    has_bduss: parts.some((p) => p.startsWith('BDUSS=')),
  };
}

function profileOut(meta, cookies, isActive, lastLogin) {
  const built = cookiesToHeader(cookies);
  const bceAccountId = String(meta.bceAccountId || '').trim();
  const bceUserId = String(meta.bceUserId || '').trim();
  return {
    profileId: String(meta.profileId || ''),
    bceAccountId,
    bceUserId,
    // 账号身份（bceAccountId 优先，与 points.js 关联口径一致）
    uid: bceAccountId || bceUserId,
    displayName: String(meta.displayName || ''),
    name_hint: String(meta.displayName || ''),
    active: !!isActive,
    last_login: Number(meta.lastLogin) || 0,
    ...built,
  };
}

/**
 * 读全部可导入的桌面 profile（逐 profile 解密，互不拖累）。
 * @param {{dir?:string}} [opts]
 * @returns {{ok:boolean, profiles?:object[], failed?:object[], error?:string}}
 */
function importDesktopAuthProfiles(opts = {}) {
  const dir = String(opts.dir || DEFAULT_DIR());
  const store = readStore(dir);
  if (!store.ok) return store;
  const { auth, key } = store;
  const list = Array.isArray(auth.accountProfiles) ? auth.accountProfiles : [];
  const activeId = String(auth.activeProfileId || '');
  const profiles = [];
  const failed = [];

  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    if (p.loginType && p.loginType !== 'bce') {
      failed.push({ profileId: String(p.profileId || ''), error: `loginType=${p.loginType} 不是个人版（bce）账号，跳过` });
      continue;
    }
    const isActive = !!activeId && String(p.profileId || '') === activeId;
    // 激活 profile 的 encryptedCookies 缺失时回退顶层 cookies（官方形态）
    const encrypted = p.encryptedCookies || (isActive ? auth.cookies : '');
    if (!encrypted) {
      failed.push({ profileId: String(p.profileId || ''), error: '没有 encryptedCookies（非活跃账号未缓存凭据）' });
      continue;
    }
    let cookies;
    try {
      cookies = decryptCookieBlob(encrypted, key);
    } catch (e) {
      failed.push({ profileId: String(p.profileId || ''), error: `解密失败（${e.message}）——客户端可能升级了加密排布，如实拒绝，不猜` });
      continue;
    }
    const built = profileOut(p, cookies, isActive, p.lastLogin);
    if (!built.cookie_count) {
      failed.push({ profileId: String(p.profileId || ''), error: '过滤后没有可用 cookie' });
      continue;
    }
    profiles.push(built);
  }

  // 旧版单账号 / 无 accountProfiles 可解：回退顶层 cookies（保持 2026-11-07 的行为）
  if (!profiles.length && auth.cookies && typeof auth.cookies === 'string') {
    let cookies;
    try {
      cookies = decryptCookieBlob(auth.cookies, key);
    } catch (e) {
      if (failed.length) return { ok: false, error: failed[0].error, failed };
      return { ok: false, error: `解密失败（${e.message}）——客户端可能升级了加密排布，如实拒绝，不猜` };
    }
    const active = list.find((p) => p && p.profileId === auth.activeProfileId)
      || list.slice().filter((p) => p && typeof p === 'object').sort((a, b) => (b.lastLogin || 0) - (a.lastLogin || 0))[0]
      || {};
    const built = profileOut(active, cookies, true, active.lastLogin);
    if (!built.cookie_count) return { ok: false, error: '过滤后没有可用 cookie' };
    return { ok: true, profiles: [built], failed, active_profile_id: activeId };
  }

  if (!profiles.length) {
    return {
      ok: false,
      error: (failed[0] && failed[0].error) || '没有可导入的桌面端账号 profile',
      failed,
    };
  }
  return { ok: true, profiles, failed, active_profile_id: activeId };
}

/**
 * 旧接口（单账号）：返回一个 profile 的旧响应形状；新增 `uid` / `profile_id`。
 * 选择顺序沿用旧行为：指定 profileId → 激活 profile → 最近登录 → 第一个。
 * @param {{dir?:string, profileId?:string}} [opts]
 */
function importDesktopAuth(opts = {}) {
  const r = importDesktopAuthProfiles(opts);
  if (!r.ok) return r;
  let picked = null;
  if (opts.profileId) {
    picked = r.profiles.find((p) => p.profileId === String(opts.profileId)) || null;
    if (!picked) return { ok: false, error: `未找到指定的桌面账号配置（profileId=${opts.profileId}）` };
  } else {
    picked = r.profiles.find((p) => p.active)
      || r.profiles.slice().sort((a, b) => (b.last_login || 0) - (a.last_login || 0))[0]
      || r.profiles[0];
  }
  return {
    ok: true,
    cookie: picked.cookie,
    cookie_count: picked.cookie_count,
    skipped_domains: picked.skipped_domains,
    has_bduss: picked.has_bduss,
    bce_user_id: picked.bceUserId || '',
    uid: picked.uid || '',
    name_hint: picked.name_hint || '',
    profile_id: picked.profileId,
    active: picked.active,
    profiles_count: r.profiles.length,
    profiles: r.profiles.map((p) => ({
      profileId: p.profileId, uid: p.uid, displayName: p.displayName, active: p.active,
    })),
  };
}

module.exports = {
  importDesktopAuth,
  importDesktopAuthProfiles,
  decryptCookieBlob,
  cookiesToHeader,
  DEFAULT_DIR,
  SKIP_DOMAINS,
};
