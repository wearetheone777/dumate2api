// src/admin/alerts.js - 运维告警评估器（调研 P1-6 的规则层）
//
// 已有闭环：`notify.js`（五种 webhook）+ `keepalive` 轮末 crit 推送。
// 这里补的是**规则层**：规则清单见下方 `RULES`（条数会随批次增加，所以这里
// 不写死数字——写死的计数是最容易过期的注释，界面副标题上就出现过一次
// 「七类规则」而实际已有十条的情况）。另含静默窗、迟滞、恢复 resolved_at。
// 保持只读评估：不打上游、不改账号池；投递由调用方（admin/routes/alerts.js）
// 走 notify.sendNotify，测试可注入假 sender。
//
// 判据全部来自本地事实（日志行、账号记录、池状态、任务轮结果），
// 余额/状态未知一律不算告警（不猜 0）。
const fs = require('fs');
const path = require('path');

const FILE = 'alerts-state.json';
const RULES = ['pool_empty', 'task_failed', 'token_expiring', 'error_rate', 'key_burst', 'off_hours', 'budget', 'qoder_rejected', 'upstream_degraded', 'catalog_changed', 'rate_drift'];
/** 仅提示、不计入「待处理」与推送的规则（info 级） */
const HINT_RULES = ['off_hours'];

function dataDir() {
  return process.env.DUMATE_ADMIN_DATA || path.resolve(__dirname, '..', '..', 'data');
}
function filePath() { return path.join(dataDir(), FILE); }

function defaults() {
  return {
    minUsable: 1,            // pool_empty：可用账号少于该值
    taskFailStreak: 2,       // task_failed：连续失败轮数
    tokenWarnHours: 24,      // token_expiring：refresh token 剩余寿命
    errorRate: 0.5,          // error_rate：窗口内失败占比
    errorMinRequests: 5,     // error_rate：样本不足不判
    keyBurst: 500,           // key_burst：单 Key 窗口请求数
    offHoursStart: 1,        // off_hours：本地 [start, end) 时段
    offHoursEnd: 6,
    budget: 1000000,         // budget：窗口 token 预算（0 = 关）
    qoderRejectedMin: 3,     // qoder_rejected：回看窗内 rejected 次数阈值
    // 上游劣化（批次七，misakano upstreamhealth.go）：短窗观测「全 200 但慢」
    upstreamWindowMs: 300000, // 上游劣化回看窗（5 分钟——劣化是短时停摆，1h 窗会被均值淹没）
    upstreamTtfbMs: 8000,     // TTFB 阈值；思考重的智能体流量请调高（首字含思考时间）
    upstreamTtfbRatio: 0.3,   // TTFB≥阈值的请求占比
    upstream5xxRatio: 0.1,    // 5xx（含 502 上游不可达）占比
    upstreamMinRequests: 3,   // 样本不足不判（同 error_rate 的 errorMinRequests 纪律）
    // 实测倍率漂移（P1-2 / issue #32「百度暗改积分倍率」）。阈值 15% 的依据：
    // #32 真机实测 qwen38-flash 0.0909 → 0.106 积分/千out = **+16.61%**，
    // 15% 能在**一次调价内命中**，同时高于探针的噪声带（余额只有两位小数，
    // 小请求的相对误差能到个位数百分比，10% 以内会被抖动误触）。
    rateDriftPct: 15,           // 涨幅达到该百分比才告警（只报涨价：降价是好消息，报它是噪声）
    rateDriftLookbackDays: 0,   // 只判「实测在最近 N 天内」的条目；0 = 不限（老数据也照样提醒）
    rateDriftEnabled: 1,        // 开（1）/ 关（0）。**为什么默认开而排程默认关**：本规则的输入是
                                // 「实测倍率缓存」，没有可比历史（drift=null）时一条都不判——
                                // 门槛是**数据存在性**而不是用户意图。用户没跑过探针时缓存是空的，
                                // 开着也不会凭空造告警；反过来若默认关，真出现暗改（缓存里有 #32
                                // 这类实测）就会**静默不报**，正是本项要治的病。花钱的闸门在
                                // dumate-rate-probe 的 enabled，不在这里。
    windowMs: 3600000,       // 指标回看窗口
    silenceMs: 3600000,      // 同一规则+对象静默窗
    hysteresis: 2,           // 连续 N 轮触发才告警，M 轮正常才恢复
  };
}

function hourOf(ts) { return new Date(Number(ts) || Date.now()).getHours(); }

function within(rows, now, windowMs) {
  const since = now - windowMs;
  return (rows || []).filter((r) => r && Number(r.ts) >= since && Number(r.ts) <= now);
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(filePath(), 'utf8')); }
  catch (e) { return { active: {}, lastSent: {}, streaks: {} }; }
}

function saveState(s) {
  fs.mkdirSync(dataDir(), { recursive: true });
  const p = filePath();
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

/** 纯函数：事实快照 → 候选告警（不含静默/迟滞，便于离线断言） */
function evaluate(facts, cfg = {}, now = Date.now()) {
  const c = { ...defaults(), ...cfg };
  const out = [];
  const push = (rule, obj, level, message) => out.push({
    id: `${rule}:${obj}`, rule, object: obj, level, message, at: now,
  });
  const channels = facts.channels || {};
  for (const [channel, n] of Object.entries(channels)) {
    if (Number.isFinite(Number(n)) && Number(n) < c.minUsable) {
      push('pool_empty', channel, 'crit', `可用账号 ${n} 个，低于阈值 ${c.minUsable}`);
    }
  }
  const taskStreak = Number(facts.taskFailStreak) || 0;
  if (taskStreak >= c.taskFailStreak) {
    push('task_failed', 'task-scheduler', 'warn', `任务连续失败 ${taskStreak} 轮`);
  }
  for (const a of facts.accounts || []) {
    const exp = Number(a && a.refreshExpiresAt);
    if (Number.isFinite(exp) && exp > now && exp - now <= c.tokenWarnHours * 3600000) {
      push('token_expiring', `${a.channel || ''}:${a.id}`, 'warn',
        `refresh token ${Math.ceil((exp - now) / 3600000)} 小时后到期，需重新登录`);
    }
  }
  const rows = within(facts.requests, now, c.windowMs);
  if (rows.length >= c.errorMinRequests) {
    const failed = rows.filter((r) => Number(r.status) >= 400 || !Number(r.status)).length;
    if (failed / rows.length >= c.errorRate) {
      push('error_rate', 'gateway', 'warn', `近一小时失败 ${failed}/${rows.length}（阈值 ${Math.round(c.errorRate * 100)}%）`);
    }
  }
  const byKey = new Map();
  for (const r of rows) {
    if (r.key_id == null) continue;
    byKey.set(String(r.key_id), (byKey.get(String(r.key_id)) || 0) + 1);
  }
  for (const [keyId, n] of byKey) {
    if (n >= c.keyBurst) push('key_burst', keyId, 'warn', `单 Key 近一小时 ${n} 次请求（疑似泄露）`);
  }
  const hour = hourOf(now);
  if (hour >= c.offHoursStart && hour < c.offHoursEnd && rows.length > 0) {
    // **级别是 info，不是 warn**（2026-11-08 修正）：个人自用时深夜用一下是常态，
    // 一旦计入「活跃告警」并点亮侧栏角标，它会天天常亮——正是 notify.js 头注释
    // 说的「狼来了」。info 不进侧栏计数、不参与推送，只在评估结果里如实列出。
    push('off_hours', 'gateway', 'info', `非工作时段仍有 ${rows.length} 次请求`);
  }
  if (c.budget > 0) {
    const tokens = rows.reduce((s, r) => s + (Number(r.total_tokens) || 0), 0);
    if (tokens >= c.budget) push('budget', 'gateway', 'warn', `近一小时 ${tokens} tokens，达到预算 ${c.budget}`);
  }
  // Qoder 专属风控告警（P1-6）：只观测、不联动。Qoder 的 10605 可能是排队，
  // 也可能是伪装成排队的硬拒绝（身份句命中）；项目里没有连坐证据，禁止照搬
  // WorkBuddy 11140 的换号/熔断/暂停整区。窗口内只要有 1 条成功就说明通道
  // 是通的，不告警；rejected 不足阈值也不告警（样本不足不猜）。
  const qtel = channels.qoder && channels.qoder.telemetry;
  if (qtel && Number.isFinite(Number(qtel.rejected))) {
    const rejected = Number(qtel.rejected);
    const ok = Number(qtel.ok) || 0;
    if (rejected >= c.qoderRejectedMin && ok === 0) {
      push('qoder_rejected', 'qoder', 'warn',
        `Qoder 近 ${Math.round(c.windowMs / 60000)} 分钟 ${rejected} 次上游拒绝且无成功（仅观测，不换号/熔断）`);
    }
  }
  // 上游劣化（批次七，misakano upstreamhealth.go）：「全 200 但每个请求 20 秒」
  // 的停摆 error_rate 看不见——它只数失败。两个维度任一越界就聚合报**一条**
  //（不按通道拆，拆了就是 N 条告警的「狼来了」）。TTFB 分母只数报了首字的
  // 请求——非流式/未标记的行没有首字时刻，拿 0 当 TTFB 会把占比算假。
  const uRows = within(facts.requests, now, c.upstreamWindowMs);
  if (uRows.length >= c.upstreamMinRequests) {
    const ttfbRows = uRows.filter((r) => Number.isFinite(Number(r.first_token_ms)) && r.first_token_ms != null);
    const slow = ttfbRows.filter((r) => Number(r.first_token_ms) >= c.upstreamTtfbMs).length;
    const fiveXX = uRows.filter((r) => Number(r.status) >= 500).length;
    const slowRatio = ttfbRows.length ? slow / ttfbRows.length : 0;
    const xxRatio = fiveXX / uRows.length;
    if (slowRatio >= c.upstreamTtfbRatio || xxRatio >= c.upstream5xxRatio) {
      push('upstream_degraded', 'upstream', 'warn',
        `近 ${Math.round(c.upstreamWindowMs / 60000)} 分钟上游疑似劣化：TTFB≥${Math.round(c.upstreamTtfbMs / 1000)}s 占 ${Math.round(slowRatio * 100)}%（${slow}/${ttfbRows.length}）；5xx 占 ${Math.round(xxRatio * 100)}%（${fiveXX}/${uRows.length}）——只观测，不联动`);
    }
  }
  // 模型目录改版（批次七，misakano watchdog.go）：目录指纹变化 → 告警。
  // 指纹在 facts 采集时由 models.catalogWatch 算好（复用已有目录拉取），
  // 评估器只看结论；首次建档（first）不告警——没有基线谈不上「改版」，
  // 拉取失败（ok:false）根本不进 facts，绝不把「拉不到」当成「改版了」。
  for (const cat of facts.workbuddyCatalog || []) {
    if (cat && cat.changed) {
      push('catalog_changed', `workbuddy:${cat.region}`, 'warn',
        `WorkBuddy ${cat.region === 'global' ? '国际' : '国内'}目录改版：${cat.prevModels == null ? '?' : cat.prevModels} → ${cat.models} 个模型（指纹已更新，建议核对模型映射与倍率）`);
    }
  }
  // 实测倍率漂移（P1-2 / #32）：百度改倍率是**单向、无通知**的，唯一能发现它的
  // 办法是把两次实测比较。上游调用零新增——rate 条目由 facts 采集方从本地
  // dumate-rate-cache.json 读（见 routes/alerts.js 的 rateSnapshot）。
  // 三条纪律：
  //   * **无 drift 数据不判**（没有可比历史 = 未知，不猜「没涨」也不猜「涨了」）；
  //   * **只报涨价**（deltaPct ≥ 阈值）——降价不告警，它是好消息，报它只是噪声；
  //   * **单位不同不互比**：pts/1k_out 与 pts/1k_tok 各有各的 drift，逐条独立判，
  //     文案必须带单位（本项目反复踩过把两种口径并到一列比大小的坑）。
  if (Number(c.rateDriftEnabled) > 0) {
    const lookback = Number(c.rateDriftLookbackDays) || 0;
    for (const r of facts.rateSnapshot || []) {
      const d = r && r.drift;
      const delta = Number(d && d.deltaPct);
      if (!Number.isFinite(delta)) continue;              // 没变过 / 无历史 → 不判
      if (delta < Number(c.rateDriftPct)) continue;       // 未超阈（含降价）
      const prev = Number(d.prev);
      if (!Number.isFinite(prev) || prev <= 0) continue;  // 分母不合法不判（不编比例）
      if (lookback > 0) {
        const age = Number(r.ageDays);
        if (!Number.isFinite(age) || age > lookback) continue;  // 太久以前测的不算「现在涨价」
      }
      const unit = r.unitText || r.unit || '积分/千token';
      const days = Number.isFinite(Number(r.ageDays)) ? `${r.ageDays} 天前` : '时刻未知';
      push('rate_drift', `${r.model}:${r.unit}`, 'warn',
        `${r.model} 实测倍率 ${r.value} ${unit}，较上次 ${prev} 涨 ${delta}%（测于 ${days}）`
        + '——疑似上游调价，建议去模型页核对；本模块无法阻止上游改价');
    }
  }
  return out;
}

/** 带静默窗 + 迟滞 + 恢复记录的一次评估（落盘状态；opts.io 可注入测试） */
function assess(facts, opts = {}) {
  const cfg = { ...defaults(), ...(opts.config || {}) };
  const now = Number(opts.now) || Date.now();
  const io = opts.io || { load: loadState, save: saveState };
  const st = io.load() || { active: {}, lastSent: {}, streaks: {} };
  st.active = st.active || {}; st.lastSent = st.lastSent || {}; st.streaks = st.streaks || {};
  const candidates = new Map(evaluate(facts, cfg, now).map((a) => [a.id, a]));
  const notify = [];
  const resolved = [];
  const ids = new Set([...Object.keys(st.streaks), ...Object.keys(st.active), ...candidates.keys()]);
  for (const id of ids) {
    const hit = candidates.get(id);
    const streak = hit ? (Number(st.streaks[id]) || 0) + 1 : 0;
    if (hit) st.streaks[id] = streak;
    else delete st.streaks[id];
    if (hit && streak >= cfg.hysteresis) {
      const last = Number(st.lastSent[id]) || 0;
      // 0 = 从未推送过：不受静默窗约束。按 epoch 时间戳直接比较会把
      // 第一次触发视为「N 年前发过」，迟滞满足后反而永远不推。
      if (!last || now - last >= cfg.silenceMs) {
        st.lastSent[id] = now;
        st.active[id] = { ...hit, notified_at: now };
        // **info 级只进 active，不进 notify**：它是「提示」不是「告警」。
        // 推消息与点侧栏红色的门槛必须一致——off_hours 这类每条深夜请求都会
        // 命中的规则若参与推送，就是 notify.js 头注释里说的「狼来了」。
        if (hit.level !== 'info') notify.push(hit);
      }
    }
    // 恢复：连续 M 轮没有命中才写 resolved_at（避免瞬时抖动反复报恢复）
    if (!hit && st.active[id]) {
      const gone = (Number(st.active[id].clear_streak) || 0) + 1;
      if (gone >= cfg.hysteresis) {
        resolved.push({ id, resolved_at: now, rule: st.active[id].rule, object: st.active[id].object });
        delete st.active[id];
      } else st.active[id].clear_streak = gone;
    }
    if (hit && st.active[id]) st.active[id].clear_streak = 0;
  }
  io.save(st);
  const all = Object.values(st.active);
  return {
    notify,
    resolved,
    // active 里 info 级是提示（off_hours），warn/crit 才是要认真处理的告警。
    // 界面的「活跃告警」计数与侧栏角标应当只看后者，否则深夜用一次就常亮。
    active: all,
    actionable: all.filter((a) => a.level !== 'info'),
    candidates: [...candidates.values()],
  };
}

module.exports = { RULES, HINT_RULES, defaults, evaluate, assess, loadState, saveState, FILE, filePath };
