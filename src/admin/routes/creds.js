// src/admin/routes/creds.js - 账号凭据落盘加密的状态与一键迁移（G12 / P56）
//
// 两件事：
//   GET  /status   —— 只读：密钥文件状态（存在/合法/权限）+ 全部凭据文件（五个账号
//                    文件 + 五个回收站文件，P69 起共 10 个）各自是否已加密、能否
//                    解开（错误如实报，不当空）。绝不返回密钥本身。
//   POST /migrate  —— 显式动作：把仍是明文的凭据文件迁成加密信封。幂等（已加密跳过）。
//                    **只动 CRED_FILES 清单里的 10 个文件**（账号 5 + 回收站 5），不碰
//                    keys.json / admin-users.json（另计）。admin-only 由路由器非 GET
//                    规则兜住，落审计。回收站文件顶层是数组（spec.shape==='array'）。
//
// 迁移是「owner 点按钮」语义：本模块从不自动迁移，读取路径永远同时认明文。
const path = require('path');
const { sendJSON } = require('../router');
const { audit } = require('../auth');
const creds = require('../../creds-crypto');

function routePath(file) { return path.join(creds.dataDir(), file); }

const routes = [
  {
    method: 'GET',
    path: '/status',
    handler: async ({ res }) => {
      const key = creds.keyStatus();
      const files = creds.CRED_FILES.map((spec) => {
        const p = routePath(spec.file);
        const row = { file: spec.file, label: spec.label, exists: false, encrypted: false, count: 0, error: '' };
        try {
          const r = creds.readJSON(p);
          row.exists = r.exists;
          row.encrypted = r.encrypted;
          row.count = spec.shape === 'array'
            ? (Array.isArray(r.data) ? r.data.length : 0)
            : (Array.isArray(r.data && r.data.accounts) ? r.data.accounts.length : 0);
        } catch (e) {
          // 解不开不是「空库」：如实带 code 与错误文案，界面据此提示（不是 0 号）
          row.exists = true;
          row.error = e.code || 'creds_error';
          row.errorMessage = e.message;
        }
        return row;
      });
      const plaintext = files.filter((f) => f.exists && !f.encrypted && !f.error).map((f) => f.file);
      return sendJSON(res, 200, {
        ok: true,
        key,
        files,
        pendingMigration: plaintext,
        note: '加密只防磁盘备份/云端同步拿到文件，防不了本机被读（密钥与本进程内存都在本机）。',
      });
    },
  },
  {
    method: 'POST',
    path: '/migrate',
    handler: async ({ res, user }) => {
      const results = creds.migrateAll(creds.dataDir());
      const failed = results.filter((r) => !r.ok);
      const migrated = results.filter((r) => r.migrated).map((r) => r.file);
      try {
        audit(user && user.username, 'creds_migrate', migrated.join(',') || '(none)',
          `migrated=${migrated.length} failed=${failed.length}`);
      } catch (e) { /* 审计失败不影响结果 */ }
      return sendJSON(res, failed.length ? 207 : 200, {
        ok: failed.length === 0,
        migrated,
        results,
        key: creds.keyStatus(),
      });
    },
  },
];

module.exports = { routes };
