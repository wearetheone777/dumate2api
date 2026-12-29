// src/admin/routes/accounts-import.js - 上传 auth.json + .cookie-key 导入账号 / 桌面同步开关（P48）
//
// 定位：Docker、服务器、以及本机没装 DuMate 客户端的部署，拿不到
// `%APPDATA%\qianfan-desktop-app\auth.json`，但用户可以把这个文件（连同同目录
// 的 `.cookie-key`）**上传**过来。本路由把上传内容交给 `src/auth-import.js`
// 的 `profilesFromAuth`（与「本机直读」同一份解密/过滤逻辑），再按统一账号
// 身份口径 upsert：**同 bceAccountId 更新，不重复新建**。
//
// 安全口径（改之前先读）：
//   1. **响应绝不回显凭证**：账号一律走 `accounts.toPublic`（cookie 抹掉），
//      profile 结果只给计数与昵称；错误文案来自 auth-import（只有长度/排布，
//      不含 cookie 值）。`invalid_auth_json` 不转发 JSON.parse 原文（可能带输入片段）。
//   2. **只收 JSON 体**：管理端路由器只解析 JSON。auth.json 用**文本**放在
//      `auth` 字段（字符串），`.cookie-key` 用 base64 放 `cookieKey`——
//      multipart 需要另写解析器，这里刻意不做第二条上传通道。
//   3. **大小上限走路由层**（`maxBody`）：超限由路由器回 413 `body_too_large`，
//      与管理端既有错误码口径一致；不在这里读流。
//   4. **admin-only**：POST 由路由器默认拦 viewer；GET（同步配置）自己判角色，
//      与 `/account-transfer` 同一纪律。每次导入/改配置/手动同步都落审计，
//      detail 只记计数与来源，不记凭证。
//   5. **上传内容只在内存里过一遍**：不落任何文件——凭证最终只在既有
//      `data/web-accounts.json`（0600）里，路径不变。
const fs = require('fs');
const path = require('path');
const { sendJSON } = require('../router');
const { audit } = require('../auth');
const authImport = require('../../auth-import');
const accounts = require('../../accounts');
const desktopSync = require('../../desktop-auth-sync');

// auth.json 多 profile 是几十 KB 量级；2MB 足够几百个 profile，且远小于
// DUMATE_MAX_BODY_MB 的 32MB 默认值（不让一次上传把管理端内存吃满）。
const MAX_BODY = 2 * 1024 * 1024;

/** GET 也对 viewer 关闭：这组接口是本功能的操作面，不是只读观测 */
function denied(res, user) {
  if (user && user.role === 'admin') return false;
  sendJSON(res, 403, { error: 'admin_only' });
  return true;
}

function fail(res, status, code, error) {
  return sendJSON(res, status, { ok: false, code, error });
}

/**
 * 解析请求体的 auth 输入：字符串（上传的原文）或已解析对象都认。
 * 解析失败不转发 JSON.parse 的原文——新版 Node 的错误消息会带输入片段，
 * 而输入里是加密 cookie。
 */
function parseAuthInput(body) {
  if (!body || typeof body !== 'object') return { code: 'missing_auth' };
  const raw = body.auth;
  if (raw === undefined || raw === null || raw === '') return { code: 'missing_auth' };
  if (typeof raw === 'string') {
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { return { code: 'invalid_auth_json' }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { code: 'invalid_auth_json' };
    return { auth: parsed };
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return { auth: raw };
  return { code: 'invalid_auth_json' };
}

const ERROR_TEXT = {
  missing_auth: '缺少 auth 字段：请把 auth.json 的全部文本放进 auth（或直接传解析后的对象）',
  invalid_auth_json: 'auth 不是合法的 JSON 对象——请上传 DuMate 客户端目录里的 auth.json 原文',
  cookie_key_required: '该 auth.json 里的 cookie 是加密的，需要一并提供 .cookie-key（同目录隐藏文件），用 base64 放进 cookieKey',
  invalid_cookie_key: '.cookie-key 必须是 32 字节（base64 或 32 字符原文）——如实拒绝，不猜',
  decrypt_failed: '解密失败：.cookie-key 与这份 auth.json 不是一对，或客户端升级了加密排布',
  no_profile: 'auth.json 里没有可导入的个人版（bce）账号 profile',
  profile_not_found: 'auth.json 里没有指定的 profileId',
};

function errorText(code, fallback) {
  return ERROR_TEXT[code] || fallback || '导入失败';
}

/** 取要导入的目标 profile：默认全部；profileId 指定一个；all=false 时取激活/最近登录的一个 */
function pickTargets(profiles, body) {
  const wantId = body && body.profileId != null && body.profileId !== '' ? String(body.profileId) : '';
  if (wantId) {
    const hit = profiles.find((p) => p.profileId === wantId);
    return hit ? { targets: [hit] } : { code: 'profile_not_found' };
  }
  if (body && body.all === false) {
    const one = profiles.find((p) => p.active)
      || profiles.slice().sort((a, b) => (b.last_login || 0) - (a.last_login || 0))[0]
      || profiles[0];
    return { targets: one ? [one] : [] };
  }
  return { targets: profiles };
}

/** 单个 profile → 账号（同身份更新 / 新身份新建）。结果里只出计数与对外形状。 */
function upsertProfile(p, fallbackName) {
  const name = String(fallbackName || '').trim() || p.name_hint || '';
  const dup = accounts.findDuplicate(p.cookie, null, p.uid);
  if (dup) {
    if (accounts.normalizeCookie(dup.cookie) === p.cookie) {
      return { status: 'unchanged', account: accounts.toPublic(dup) };
    }
    try {
      accounts.update(dup.id, { cookie: p.cookie });
      const patch = {};
      if (!dup.uid && p.uid) patch.uid = p.uid;
      if (!dup.nickname && p.name_hint) patch.nickname = p.name_hint;
      if (Object.keys(patch).length) accounts.patchInternal(dup.id, patch);
      const fresh = accounts.getRaw(dup.id) || dup;
      return { status: 'updated', account: accounts.toPublic(fresh) };
    } catch (e) {
      return { status: 'failed', error: e.message };
    }
  }
  try {
    const created = accounts.create({ cookie: p.cookie, name, uid: p.uid });
    const patch = {};
    if (!created.uid && p.uid) patch.uid = p.uid;
    if (!created.nickname && p.name_hint) patch.nickname = p.name_hint;
    if (Object.keys(patch).length) accounts.patchInternal(created.id, patch);
    const fresh = accounts.getRaw(created.id) || created;
    return { status: 'created', account: accounts.toPublic(fresh) };
  } catch (e) {
    return { status: 'failed', error: e.message };
  }
}

const routes = [
  {
    // 上传 auth.json（+ .cookie-key）导入账号。
    // body: { auth: <auth.json 原文|对象>, cookieKey: '<base64>', all?: boolean, profileId?: string, name?: string }
    method: 'POST',
    path: '/import-auth',
    maxBody: MAX_BODY,
    handler: ({ res, body, user }) => {
      const parsed = parseAuthInput(body);
      if (parsed.code) return fail(res, 400, parsed.code, errorText(parsed.code));

      const keyInput = body.cookieKey !== undefined ? body.cookieKey : body.cookie_key;
      const r = authImport.profilesFromAuth(parsed.auth, keyInput);
      if (!r.ok) {
        const code = r.code || 'no_profile';
        return fail(res, 400, code, errorText(code, r.error));
      }

      const picked = pickTargets(r.profiles, body);
      if (picked.code) return fail(res, 404, picked.code, errorText(picked.code));
      const targets = picked.targets || [];
      if (!targets.length) return fail(res, 400, 'no_profile', errorText('no_profile'));

      const fallbackName = targets.length === 1 && body.name ? String(body.name) : '';
      const results = targets.map((p) => {
        const out = upsertProfile(p, fallbackName);
        const row = {
          status: out.status,
          profile_id: p.profileId,
          uid: p.uid || '',
          name: (out.account && out.account.name) || p.name_hint || '',
          cookie_count: p.cookie_count,
          skipped_domains: p.skipped_domains,
          expired_skipped: p.expired_skipped,
        };
        if (out.account) row.account = out.account;
        if (out.error) row.error = out.error;
        return row;
      });

      const count = (s) => results.filter((x) => x.status === s).length;
      const counts = {
        total: results.length,
        created: count('created'),
        updated: count('updated'),
        unchanged: count('unchanged'),
        failed: count('failed'),
      };
      try {
        audit(user && user.username, 'web_account_import_auth', 'desktop-auth.json',
          `${counts.created} 新增 / ${counts.updated} 更新 / ${counts.unchanged} 未变 / ${counts.failed} 失败（来源=上传）`);
      } catch (e) { /* 审计失败不影响导入 */ }

      return sendJSON(res, 200, {
        ok: true,
        ...counts,
        // 解析层跳过的 profile（非 bce / 无凭据）如实带上，供界面说明
        skipped_profiles: (r.failed || []).map((x) => ({ profile_id: x.profileId, error: x.error })),
        profiles: results,
      });
    },
  },
  {
    // 桌面 auth.json 自动同步配置（开关默认关）。GET 也不对 viewer 开放。
    method: 'GET',
    path: '/desktop-sync',
    handler: ({ res, user }) => {
      if (denied(res, user)) return;
      const cfg = desktopSync.loadConfig();
      return sendJSON(res, 200, {
        ok: true,
        enabled: cfg.enabled,
        dir: cfg.dir,
        effective_dir: cfg.dir || authImport.DEFAULT_DIR() || '',
        default_dir: authImport.DEFAULT_DIR() || '',
        intervalMs: cfg.intervalMs,
        last: desktopSync.loadState(),
        note: '自动同步只更新已有账号的 cookie（按同账号身份匹配），不会新增或删除账号；关闭时完全不读 auth.json',
      });
    },
  },
  {
    // 保存开关 / 目录。开启时要求该目录下确实有 auth.json——否则「开启成功」
    // 只是下一次后台 tick 静默失败，用户以为已经生效。
    method: 'POST',
    path: '/desktop-sync',
    handler: ({ res, body, user }) => {
      if (denied(res, user)) return;
      const patch = {};
      if (body && body.enabled !== undefined) patch.enabled = !!body.enabled;
      if (body && body.dir !== undefined) {
        const dir = String(body.dir || '').trim();
        if (dir.length > 4096 || dir.includes('\0')) return fail(res, 400, 'invalid_dir', '目录不是合法路径');
        patch.dir = dir;
      }
      const cur = desktopSync.loadConfig();
      const next = Object.assign({}, cur, patch);
      const effective = next.dir || authImport.DEFAULT_DIR() || '';
      if (next.enabled) {
        if (!effective) return fail(res, 400, 'no_dir', '当前环境没有 APPDATA，请显式填写 auth.json 所在目录');
        if (!fs.existsSync(path.join(effective, 'auth.json'))) {
          return fail(res, 400, 'dir_invalid', `${effective} 下没有 auth.json——请确认目录（自动同步只读这一个文件）`);
        }
        if (!fs.existsSync(path.join(effective, '.cookie-key'))) {
          return fail(res, 400, 'dir_invalid', `${effective} 下没有 .cookie-key——加密 cookie 没有它解不开`);
        }
      }
      const saved = desktopSync.saveConfig(patch);
      try {
        audit(user && user.username, 'desktop_auth_sync_config', saved.enabled ? 'on' : 'off', saved.dir || '(默认 APPDATA)');
      } catch (e) { /* 审计失败不影响保存 */ }
      return sendJSON(res, 200, {
        ok: true,
        enabled: saved.enabled,
        dir: saved.dir,
        effective_dir: saved.dir || authImport.DEFAULT_DIR() || '',
        intervalMs: saved.intervalMs,
        last: desktopSync.loadState(),
      });
    },
  },
  {
    // 立即同步一次（不改变开关；force 跳过 mtime 闸）。便于排障与验证。
    method: 'POST',
    path: '/desktop-sync/run',
    handler: ({ res, user }) => {
      if (denied(res, user)) return;
      const cfg = desktopSync.loadConfig();
      const r = desktopSync.syncOnce({ force: true, config: { ...cfg, enabled: true } });
      if (r.ok) {
        try {
          audit(user && user.username, 'desktop_auth_sync_run', r.dir || '',
            `${r.updated} 更新 / ${r.unchanged} 未变 / ${r.not_imported} 未导入 / ${r.failed} 失败`);
        } catch (e) { /* 同上 */ }
      }
      // 结果里的 details 只有 id/uid/计数，不含任何凭证字段
      return sendJSON(res, r.ok ? 200 : 400, r);
    },
  },
];

module.exports = { routes, MAX_BODY };
