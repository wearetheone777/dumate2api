// src/key-usage.js - GET /v1/usage 下游 Key 自查（9080 / 9084 共用，P13-1）
//
// 原实现只在 src/server.js 里，9084 也强制 Key 鉴权与每日额度，却没有这条
// 只读自查入口（README 声明 9084 同名 OpenAI/Anthropic/Google 端点同口径、
// 仅排除 Responses/媒体/语音）。抽成共享模块后两个入口同一份聚合与额度视图：
//   - 数据来自 requests.jsonl（reqlog），窗口 today / 7d / 30d；
//   - quota 三态交由 key-quota.evaluate；故障不影响自查（fail-open 回 null）；
//   - 安全红线：响应里绝不出现 key hash 与明文。
'use strict';
const reqlog = require('./reqlog');
const keysvc = require('./keys');

/**
 * 额度视图（P2-1）。判据全部交给 `key-quota.evaluate`，这里只负责
 * 「用哪份用量数字」——env 兜底 key（id=0）没有 daily_limit 字段，
 * 也就没有额度维度，如实 unlimited。
 */
/**
 * 合并用量（P25-2）：读不到就返回 undefined，让 evaluate 自己回落 todayOf。
 *
 * 自查端点不能因为额度面故障而少报或 500 —— 与 keyQuotaView 的 fail-open 同口径。
 */
function mergedUsedOf(keyQuota, keyId) {
  try {
    if (typeof keyQuota.readTodayMerged === 'function') return keyQuota.readTodayMerged(keyId);
  } catch (e) { /* 读数失败 → 交给 evaluate 回落内存口径 */ }
  return undefined;
}
function keyQuotaView(key) {
  const keyQuota = require('./key-quota');
  const keyId = key && key.id != null ? key.id : null;
  let familyId = null;
  let familyLimits = null;
  if (key && key.parent_id) {
    try {
      const parent = keysvc.load().keys.find((x) => x.id === Number(key.parent_id));
      if (parent) {
        familyId = parent.id;
        familyLimits = parent.daily_limit || null;
      }
    } catch (e) { /* 父 key 读不到就当没有家庭维度（自查不能因配置面故障而 500） */ }
  }
  return keyQuota.evaluate(keyId, (key && key.daily_limit) || {}, {
    familyId,
    familyLimits: familyLimits || {},
    // P25-2：用量取跨进程合并读数（磁盘账本 + 本进程未落盘增量）。原实现缺省读
    // 本进程内存桶，而 9080/9084 是两个进程各一份桶 —— 没跑过流量的那个端口只
    // 统计自己那一份，界面上的用量因此偏低。读失败传 undefined，evaluate 内部
    // 回落 todayOf（与「自查不能因额度面故障而 500」同一条 fail-open 口径）。
    used: mergedUsedOf(keyQuota, keyId),
    familyUsed: familyId != null ? mergedUsedOf(keyQuota, familyId) : undefined,
  });
}

/** 一句话口径：让人（和脚本）知道这个 quota 数字该怎么读 */
function quotaNote(quota) {
  if (!quota) return '额度不可用';
  if (quota.disabled) return '配额面已关闭（DUMATE_KEY_QUOTA=0）——下面的用量停在关闭时刻，不可用于判额';
  if (quota.unlimited) return '未设每日限额（不限），quota 各维度为 null';
  return '当日额度（本地零点重置）；数字来自 key-quota.json 落盘账本（9080/9084 两进程共用，网关 5 秒防抖）加本进程未落盘增量；另一进程最近 5 秒内的计数可能未计入';
}

/**
 * 构造 GET /v1/usage 响应。返回 { status, body }，由调用方按各自入口 sendJSON。
 * 语义与原 9080 handleKeyUsage 逐字段一致。
 */
async function buildKeyUsage(req) {
  const key = req._apiKey || null;
  const keyId = key && key.id != null ? key.id : null;
  if (keyId == null) {
    return {
      status: 401,
      body: { error: { message: 'Invalid or missing API key', type: 'authentication_error', code: 'unknown_key' } },
    };
  }
  // 全量读（requests.jsonl 有 32MB 轮转兜底）后按 key 过滤聚合。
  // 自查是低频动作，整文件扫描可接受；高频化再做 usage-agg 的持久桶
  const { rows } = reqlog.read({ limit: 0, filter: (r) => r && r.key_id === keyId });
  const now = Date.now();
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const windows = [
    { name: 'today', since: dayStart.getTime() },
    { name: '7d', since: now - 7 * 86400000 },
    { name: '30d', since: now - 30 * 86400000 },
  ];
  const aggregate = (since) => {
    const hit = rows.filter((r) => Number(r.ts) >= since);
    // P22-3：499 = 客户端主动中断（口径见 docs/LANDING-2026-12-25-P21.md），
    // **不算失败**。同一份 requests.jsonl 在管理端早已按「cancel 单列」统计
    // （admin/routes/reqlogs.js 的 cancelled 计数器与 type=cancel 筛选），自查
    // 端点却仍用 status>=400 一把算进 failed——同一条请求在「请求日志」页显示
    // 取消、在 /v1/usage 显示失败，用户按一次 Esc 失败率就往上跳一格。
    // 这里改成同口径：failed 排除 499，499 单列 cancelled（字段是**新增**的，
    // 其余字段的语义与数值不变）。
    // P24-3：status 0 = 上游还没产出响应就断了（「中断」）。管理端请求日志页
    // 历来把它算 err（reqlogs.js 的 err 判据是 status >= 400 || status === 0）；
    // 这里原先只判 >= 400，于是中断行在 ok / failed / cancelled 三个桶里一个都
    // 不进 —— requests - failed - cancelled 大于真实成功数，这条请求被读成「成功」。
    // 与 P22-3 修 499 同一动机：同一条账本行在两个页面必须同判。
    const failedRows = hit.filter((r) => {
      const s = Number(r.status);
      return (s >= 400 || s === 0) && s !== 499;
    });
    const out = {
      requests: hit.length,
      failed: failedRows.length,
      cancelled: hit.filter((r) => Number(r.status) === 499).length,
      input_tokens: hit.reduce((s, r) => s + (Number(r.input_tokens) || 0), 0),
      output_tokens: hit.reduce((s, r) => s + (Number(r.output_tokens) || 0), 0),
      total_tokens: hit.reduce((s, r) => s + (Number(r.total_tokens) || 0), 0),
    };
    // 最近一次请求时刻：对账时回答「这个 key 还活着吗」
    // P23-2：原写法 Math.max(...hit.map(...)) 是**展开传参**，参数个数有上限
    // （实测 Node v26.13.1：默认栈 125470、--stack-size=600 时 76318、深栈再降），
    // 越界抛 RangeError: Maximum call stack size exceeded → 端点 500。
    // 账本轮转上限 32MB、最短一行 348B → 单 key 最多约 9.6 万行，与 7.6 万~12.5 万
    // 的上限区间重叠（小栈/深栈部署会真触发）。改成单次遍历取最大：
    // 语义与 Math.max(...hit.map((r) => Number(r.ts) || 0)) 逐字等价——
    // 缺失/非法 ts 落成 0（Number(r.ts) || 0），空窗口仍回 null，重复值不变。
    out.last_request_at = hit.length ? hit.reduce((max, r) => {
      const t = Number(r.ts) || 0;
      return t > max ? t : max;
    }, -Infinity) : null;
    return out;
  };
  // 额度视图故障不影响自查响应（与配额面 fail-open 同口径）：回 null + 说明
  const quota = (() => { try { return keyQuotaView(key); } catch (e) { return null; } })();
  return {
    status: 200,
    body: {
      key: {
        id: keyId,
        name: key.name || '',
        enabled: key.enabled !== false,
        channel: key.channel || null,
        region: key.region || null,
        expires_at: key.expires_at || null,
        parent_id: key.parent_id || null,
        daily_limit: key.daily_limit || null,
      },
      usage: Object.fromEntries(windows.map((w) => [w.name, aggregate(w.since)])),
      quota,
      quota_note: quotaNote(quota),
      generated_at: now,
    },
  };
}

module.exports = { buildKeyUsage, keyQuotaView, quotaNote };
