// src/admin/routes/dumate-rate.js - 实测倍率自动重测的管理端点（2026-12-24，P1-2 / #32）
//
// 本体在 `src/dumate-rate-probe.js`（探针 + 排程 + 日上限），这里只做 HTTP 包装。
// 形状照 `autotask.js`：GET 读配置与运行态、写配置落盘并立刻重排、手动触发独立端点。
//
// ⚠ 三个端点里只有 GET 不花钱。`POST /run` **会发计费请求**——所以它必须显式调用
// （界面上单独一个按钮，不做「保存配置顺便跑一轮」），且落审计。
//
// 挂载：`/api/admin/dumate-rate-monitor`（见 admin/server.js）。写端点不设 `write: true`
// ——router 的默认规则已经是「非 GET 必须 admin 角色」，viewer 天然进不来。
const { sendJSON } = require('../router');
const probe = require('../../dumate-rate-probe');
const { audit } = require('../auth');

function safeAudit(user, action, target, detail) {
  try { audit(user && user.username, action, target, detail); } catch (e) { /* 审计失败不影响结果 */ }
}

const routes = [
  {
    // 读：配置 + 排程状态 + 每账号当日探针余量 + 本轮会测哪些 + 告警阈值（只读）
    method: 'GET',
    path: '',
    handler: async ({ res }) => {
      // snapshot 只读本地文件（rate-cache / accounts / alerts-config），零上游调用，
      // 所以界面可以放心轮询——不会因为刷新页面就多花积分
      return sendJSON(res, 200, probe.snapshot());
    },
  },
  {
    // 写配置。enabled 出厂 false 且**只有这里能打开**（没有环境变量后门）。
    // 保存不会立刻跑一轮：`schedule({catchup:false})`，避免「点保存 = 授权花钱」。
    method: 'PUT',
    path: '/config',
    handler: ({ res, body, user }) => {
      const b = body || {};
      const patch = {};
      // 同时接受下划线写法（本仓配置文件的落盘形状），让调用方不必猜命名
      const pick = (camel, snake) => (b[camel] !== undefined ? b[camel] : b[snake]);
      if (pick('enabled') !== undefined) patch.enabled = pick('enabled') === true;
      const iv = pick('intervalDays', 'interval_days');
      if (iv !== undefined) patch.intervalDays = iv;
      if (b.hour !== undefined) patch.hour = b.hour;
      if (b.minute !== undefined) patch.minute = b.minute;
      const cap = pick('dailyPerAccountCap', 'daily_per_account_cap');
      if (cap !== undefined) patch.dailyPerAccountCap = cap;
      const mx = pick('maxModelsPerRound', 'max_models_per_round');
      if (mx !== undefined) patch.maxModelsPerRound = mx;
      if (b.models !== undefined) patch.models = b.models;
      try {
        const snap = probe.configure(patch);
        safeAudit(user, 'dumate_rate_monitor_config', snap.enabled ? 'on' : 'off',
          `interval=${snap.interval_days}d at=${snap.hour}:${String(snap.minute).padStart(2, '0')} cap=${snap.daily_per_account_cap}/号/日 models=${(snap.models || []).join(',')}`);
        return sendJSON(res, 200, { ok: true, ...snap });
      } catch (e) {
        return sendJSON(res, 400, { ok: false, error: e.message });
      }
    },
  },
  {
    // 手动跑一轮（**计费请求**）。显式触发，不受 enabled 约束——点这个按钮就是授权。
    // 仍走日上限闸门：手动连点也不会把账号打穿。
    method: 'POST',
    path: '/run',
    handler: async ({ res, body, user }) => {
      const models = body && Array.isArray(body.models) ? body.models : undefined;
      if (probe.state.running) return sendJSON(res, 200, { ok: false, skipped: 'already_running' });
      const r = await probe.runOnce('manual', models ? { models } : {});
      safeAudit(user, 'dumate_rate_monitor_run', r.gate || '',
        r.skipped ? `跳过：${r.skipped}`
          : `测 ${r.measured}/${r.attempted}，跳过 ${r.skipped}，触顶 ${r.capped}，失败 ${r.errors}`);
      return sendJSON(res, 200, { ok: true, ...r });
    },
  },
];

module.exports = { routes, probe };
