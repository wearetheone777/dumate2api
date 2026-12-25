// src/dumate-billing.js - 搭子计费自检的纯函数（2026-11-01）
//
// 搭子**没有标称倍率**——上游不吐 price_factor（TRAE/千问/Qoder 的模型表都带，
// 搭子连模型列表接口都没有），计费只体现在上游账单与余额游标。所以这里的
// 探针只能给「实测每千 token 积分成本」，与标称值的 ratio 比较无从做起，
// expected 恒 null（不编）。
//
// 口径与 Qoder 的 billed_rate 一致：cost ÷ (tokens/1000)。但**单位不同**：
// Qoder 的 credits 是上游直给的单请求扣费；搭子的 cost 是余额快照差
// （上游积分），两者数字不可互比。

/**
 * 实测每千 token 积分成本。tokens<=0 或 cost 为 null/负 → null（不编；
 * 负数是上游结算异常，如实交调用方标注，不在这里粉饰）。
 */
function billedRate(cost, totalTokens) {
  const n = Number(totalTokens);
  if (cost == null || !Number.isFinite(n) || n <= 0) return null;
  return Math.round((cost / (n / 1000)) * 10000) / 10000;
}

/**
 * 探针结论归一（纯函数，便于离线验证）。
 * cost === null  → { state: 'unmeasured' }（没测到：并发流量混入 / 结算延迟）
 * cost === 0     → { state: 'zero' }（真 0：小请求可能低于余额精度）
 * cost > 0       → { state: 'ok' }
 * cost < 0       → { state: 'negative' }（结算异常，如实标注）
 */
function verdictOf(cost) {
  if (cost == null) return { state: 'unmeasured' };
  if (cost < 0) return { state: 'negative' };
  if (cost === 0) return { state: 'zero' };
  return { state: 'ok' };
}

// ---------------------------------------------------------------------------
// 实测倍率缓存（2026-11-01，模型页「消耗倍率」列的数据源）
//
// 「—」的正解不是编一个标称值，而是**逐模型实测**：探针请求的余额差 ÷ tokens
// 落盘缓存（7 天 TTL，与 dumate-caps 同款原子写），模型信息表按 target 读。
// 别名行显示 **target** 的实测倍率——claude-* 实际按 model-text 计费，
// 显示 target 的数字才是真实语义。
//
// 单位是「积分/千token」（综合输入+输出的实测口径），与 TRAE/Qoder 的
// price_factor 不是同一单位，不可跨通道比大小。精度受余额两位小数限制：
// 请求越小相对误差越大，note 里如实标注。
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const modelmap = require('./modelmap');
const filelock = require('./filelock');
const RATE_TTL_MS = 7 * 24 * 3600 * 1000;
const RATE_HISTORY_MAX = 12;

function rateCachePath() {
  if (process.env.DUMATE_DUMATE_RATE_FILE) return process.env.DUMATE_DUMATE_RATE_FILE;
  const dir = process.env.DUMATE_ADMIN_DATA || path.resolve(__dirname, '..', 'data');
  return path.join(dir, 'dumate-rate-cache.json');
}

function readRateCache() {
  try {
    const j = JSON.parse(fs.readFileSync(rateCachePath(), 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch (e) { return {}; }
}

/**
 * 按名字找缓存条目。**键的规范形式是 `modelmap.backendOf(名字)`**（真实
 * 后端）：同一后端的 model-text / deepseek-v41-flash / text.L0 只存一份价，
 * 不会出现「同一后端四个数字」。
 *
 * 老缓存里有按 target 或请求名写的条目（2026-11-01 的计费自检直接存
 * `mapped`）。读取时按 backend 归一后再扫一遍——不认老键会让已经测过的
 * 倍率凭空消失（review #9）。
 */
function findRateEntry(cache, model) {
  const key = String(model || '');
  if (!key) return null;
  if (cache[key]) return { key, entry: cache[key] };
  const backend = modelmap.backendOf(key);
  if (backend !== key && cache[backend]) return { key: backend, entry: cache[backend] };
  // 老缓存可能给同一个后端留下了多个键（model-text / dm-auto-model/text.L0 …）。
  // 取**最新**的那条，避免旧条目随对象键序遮蔽新测量。
  const atOf = (e) => Math.max(
    Number(e && e.pointsPerKOutAt) || 0,
    Number(e && e.billedAt) || 0,
    Number(e && e.measuredAt) || 0,
  );
  let hit = null;
  for (const [k, e] of Object.entries(cache)) {
    if (modelmap.backendOf(k) !== backend) continue;
    if (!hit || atOf(e) > atOf(hit.entry)) hit = { key: k, entry: e };
  }
  return hit;
}

/**
 * 写入一条实测记录（原子写，与 dumate-caps 同款）。失败只影响下次展示。
 *
 * 两点与老实现不同（review #9 / #11）：
 *   1. **键归一到真实后端**，写入口径统一（探针脚本、计费自检、合并脚本）。
 *   2. **按口径分别记时间戳**：pointsPerKOut（积分/千out）与 billed（积分/千tok）
 *      单位不同，后来者不能覆盖前者的时间——否则要么把旧价格盖成新鲜，
 *      要么把新测量的另一种口径冲掉。`entry.measuredAt` 可显式传入（合并
 *      历史报告时用它写**真实测量时刻**，不是合并时刻）。
 */
const U = { OUT: 'pts/1k_out', TOK: 'pts/1k_tok' };

/**
 * 追一条测量样本到历史。同一单位、同一数值重复测量只刷新 at（不堆同样本）；
 * 数值变了才追加一条。只留最近 RATE_HISTORY_MAX 条。
 */
function pushRateSample(hist, sample) {
  const arr = Array.isArray(hist) ? hist.slice() : [];
  const s = {
    at: Number(sample && sample.at) || 0,
    unit: sample && sample.unit,
    value: Number(sample && sample.value),
    ...(sample && sample.tokens ? { tokens: String(sample.tokens) } : {}),
  };
  const last = arr[arr.length - 1];
  if (last && last.unit === s.unit && Number(last.value) === s.value) {
    last.at = Math.max(Number(last.at) || 0, s.at);
    if (s.tokens) last.tokens = s.tokens;
  } else {
    arr.push(s);
  }
  while (arr.length > RATE_HISTORY_MAX) arr.shift();
  return arr;
}

/**
 * 当前值 vs **上一条不同值** 的变化率。没变过 / 没有历史 → null（不编 0）。
 * 单位由 `unit` 限定：两种口径（积分/千out 与 积分/千tok）不可混比。
 *
 * 这是 #32（「积分烧得特别快」）的可观测面：搭子没有标称倍率，上游改价只能
 * 在两次实测之间看出来——缓存里只剩一个数字时，「变了」这件事无从发现。
 */
function driftOf(entry, unit, value) {
  const hist = (Array.isArray(entry && entry.history) ? entry.history : [])
    .filter((h) => h && h.unit === unit && Number.isFinite(Number(h.value)) && Number(h.value) > 0);
  let prev = null;
  for (let i = hist.length - 1; i >= 0; i--) {
    if (Number(hist[i].value) !== Number(value)) { prev = hist[i]; break; }
  }
  if (!prev) return null;
  const pv = Number(prev.value);
  return {
    prev: pv,
    prevAt: Number(prev.at) || null,
    deltaPct: Math.round(((Number(value) - pv) / pv) * 10000) / 100,
  };
}

// P12-A：跨进程 RMW 加锁。saveRateEntry 的「读盘→改→写」必须整体在文件锁内，
// 否则 9080/9084 并发写时后写者用自己读到的旧快照整份覆盖先写者（丢更新）。
// tmp 用 pid 唯一名，替换走 renameAtomic（EPERM 重试），写前清理非本进程陈旧 tmp。
function cleanupStaleRateTmp(target) {
  let names = [];
  try { names = fs.readdirSync(path.dirname(target)); } catch (e) { return; }
  const prefix = path.basename(target) + '.';
  const suffix = '.tmp';
  for (const n of names) {
    if (!n.startsWith(prefix) || !n.endsWith(suffix)) continue;
    const mid = n.slice(prefix.length, n.length - suffix.length);
    if (!/^\d+$/.test(mid)) continue;
    const pid = Number(mid);
    if (pid === process.pid) continue;
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    let old = false;
    try { old = (Date.now() - fs.statSync(path.join(path.dirname(target), n)).mtimeMs) > 10000; } catch (e) { old = true; }
    if (!alive || old) { try { fs.unlinkSync(path.join(path.dirname(target), n)); } catch (e) { /* 已被清 */ } }
  }
}

function saveRateEntry(model, entry) {
  const target = rateCachePath();
  try {
    return filelock.withLock(target, () => {
    const data = readRateCache();
    const key = modelmap.backendOf(model) || String(model || '');
    if (!key) return false;
    const prev = data[key] && typeof data[key] === 'object' ? data[key] : {};
    const next = { ...prev };
    // 老条目只有一个 measuredAt：按字段迁移成各自的时刻，迁移时不改原值
    const legacyAt = Number(prev.measuredAt) || 0;
    if (next.billed != null && next.billedAt == null) next.billedAt = legacyAt;
    if (next.pointsPerKOut != null && next.pointsPerKOutAt == null) next.pointsPerKOutAt = legacyAt;

    const at = Number(entry && entry.measuredAt) || Date.now();
    const { measuredAt, ...rest } = entry || {};
    // 历史里先补上「旧值」：历史功能上线前的老缓存只有当前值，不补的话
    // 第一次新测量会因没得比而对漂移报 null（「暗改」正好发生在这一步就漏了）
    let hist = Array.isArray(prev.history) ? prev.history.slice() : [];
    const seedPrev = (unit, value, at0, tokens) => {
      if (!(Number.isFinite(value) && value > 0)) return;
      hist = pushRateSample(hist, {
        at: Number(at0) || legacyAt || at, unit, value, tokens: tokens || '',
      });
    };
    seedPrev(U.OUT, next.pointsPerKOut, next.pointsPerKOutAt, next.pointsPerKOutTokens);
    seedPrev(U.TOK, next.billed, next.billedAt, next.billedTokens);

    Object.assign(next, rest);
    if (Number.isFinite(rest.pointsPerKOut) && rest.pointsPerKOut > 0) {
      next.pointsPerKOutAt = at;
      next.pointsPerKOutTokens = rest.tokens || '';
      hist = pushRateSample(hist, { at, unit: U.OUT, value: rest.pointsPerKOut, tokens: rest.tokens || '' });
    }
    if (Number.isFinite(rest.billed) && rest.billed > 0) {
      next.billedAt = at;
      next.billedTokens = rest.tokens || '';
      hist = pushRateSample(hist, { at, unit: U.TOK, value: rest.billed, tokens: rest.tokens || '' });
    }
    if (hist.length) next.history = hist;
    // measuredAt 只作向后兼容的“最新一次测量”摘要，不再作为单一 TTL 依据
    next.measuredAt = Math.max(
      Number(next.pointsPerKOutAt) || 0,
      Number(next.billedAt) || 0,
      Number(next.measuredAt) || 0,
    ) || at;
    data[key] = next;

      cleanupStaleRateTmp(target);
      const tmp = target + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
      filelock.renameAtomic(tmp, target);
      return true;
    });
  } catch (e) { return false; }
}

/**
 * 从缓存取某模型的实测倍率。过期（TTL）如实返回 null——过期的数字比
 * 「—」更害人（上游改价后旧倍率看着仍然权威）。
 */
function rateForTarget(model, now) {
  const hit = findRateEntry(readRateCache(), model);
  if (!hit) return null;
  const e = hit.entry;
  if (!e || !Number.isFinite(e.billed) || e.billed <= 0) return null;
  const at = Number(e.billedAt || e.measuredAt) || 0;
  if (!at || (now || Date.now()) - at > RATE_TTL_MS) return null;
  return e;
}

/**
 * 取某模型的**展示用**倍率，两种口径分先后：
 *
 *   ① `pointsPerKOut`（双点解斜率，积分/千 **output** token）——2026-11-15 起
 *       `test/probe-dumate-rates.js` 写的就是这个。它把「每次调用的固定开销」
 *      抵消掉了，比 ② 准得多（真机复现：model-text 2.0179 vs 社区 2.014）。
 *   ② `billed`（单次小请求 + 余额前后差，积分/千 **token** 综合）——2026-11-01
 *      的老口径，模型页「计费自检」按钮写的。没有 ① 时用它兜底。
 *
 * 两个口径**单位不同、不可混比**，所以返回里必须带 `unit`，界面按它写单位，
 * 不许把两种数字并到一列去比大小（本项目反复踩过的坑）。
 */
/**
 * 两种口径的候选快照（内部共用）。顺序固定 **OUT 在前、TOK 在后**——
 * `rateSnapshotForTarget` 取「第一个 fresh」，就是「优先双点解斜率」的老语义。
 * 抽出来只为了让 `rateDriftFacts` 能把**两种口径各自**的漂移都交出去：
 * 展示层一次只显一个单位，但告警层要两个单位各自独立判（不可互比）。
 */
function unitCandidates(e, t) {
  const mk = (value, unit, unitText, source, measuredAt, tokens, note) => {
    const at = Number(measuredAt) || 0;
    const ageMs = at > 0 ? Math.max(0, t - at) : null;
    return {
      value, unit, unitText, source, measuredAt: at, tokens, note,
      fresh: freshOf(t, at),
      ageMs,
      ageDays: ageMs == null ? null : Math.round((ageMs / 86400000) * 10) / 10,
      drift: driftOf(e, unit, value),
    };
  };
  const cands = [];
  if (Number.isFinite(e.pointsPerKOut) && e.pointsPerKOut > 0) {
    const at = Number(e.pointsPerKOutAt || e.measuredAt) || 0;
    if (at > 0) cands.push(mk(
      e.pointsPerKOut, U.OUT, '积分/千out', 'two-point', at,
      e.pointsPerKOutTokens || e.tokens || '',
      `双点解斜率实测（${e.pointsPerKOutTokens || e.tokens || '—'}），纯 output token 口径`,
    ));
  }
  if (Number.isFinite(e.billed) && e.billed > 0) {
    const at = Number(e.billedAt || e.measuredAt) || 0;
    if (at > 0) cands.push(mk(
      e.billed, U.TOK, '积分/千tok', 'single', at,
      e.billedTokens || e.tokens || '',
      e.note || '单次小请求 + 余额前后差（综合输入+输出）',
    ));
  }
  return cands;
}

/** 新鲜度判据（与 TTL 同一条，单独成函数供两个消费方共用） */
function freshOf(t, at) {
  const n = Number(at) || 0;
  return n > 0 && t - n <= RATE_TTL_MS;
}

/**
 * 完整快照：fresh 用新鲜值（优先 pointsPerKOut，其次 billed，与旧行为一致）；
 * 两种口径都过期时**不返回 null**，而是把最近测过的那条带 `stale: true` 交回
 * ——界面要能把「已过期，测于 X 天前」说出口，而不是永远只有「未实测」。
 *
 * 同时带上 `ageDays` 和 `drift`（当前值 vs 上次不同值），供模型页展示
 * 「上次实测时间」「较上次变化」。过期值不可当新鲜值用，调用方必须看 `stale`。
 */
function rateSnapshotForTarget(model, now) {
  const hit = findRateEntry(readRateCache(), model);
  if (!hit) return null;
  const e = hit.entry || {};
  const cands = unitCandidates(e, now || Date.now());
  if (!cands.length) return null;
  const fresh = cands.find((c) => c.fresh);
  if (fresh) return { ...fresh, stale: false };
  // 都过期：取最近测过的那条，如实标 stale（不当新鲜用）
  cands.sort((a, b) => (b.measuredAt || 0) - (a.measuredAt || 0));
  return { ...cands[0], stale: true };
}

/**
 * **只读**告警事实：缓存里每个后端的每种口径各一条，带各自 drift。
 *
 * 与 rateSnapshotForTarget 的差别是消费场景：展示一次只显一个单位，而告警要
 * 两种口径**各自**判——`pts/1k_out` 从 2.0 涨到 2.4 与 `pts/1k_tok` 从 3.5 降到
 * 1.2 是两件事，混在一起比就是本仓反复踩过的「跨单位比大小」。
 * 只读本地文件，零上游调用（告警评估纪律：只读本地事实）。
 */
function rateDriftFacts(now) {
  const t = Number(now) || Date.now();
  const out = [];
  const cache = readRateCache();
  for (const [key, entry] of Object.entries(cache || {})) {
    if (!entry || typeof entry !== 'object') continue;
    for (const c of unitCandidates(entry, t)) {
      out.push({
        model: key,
        value: c.value,
        unit: c.unit,
        unitText: c.unitText,
        source: c.source,
        measuredAt: c.measuredAt,
        ageDays: c.ageDays,
        fresh: c.fresh,
        stale: !c.fresh,
        drift: c.drift,
      });
    }
  }
  return out;
}

function rateValueForTarget(model, now) {
  const snap = rateSnapshotForTarget(model, now);
  if (!snap || snap.stale) return null;
  return snap;
}

module.exports = {
  billedRate, verdictOf, rateCachePath, readRateCache, saveRateEntry, rateForTarget,
  rateValueForTarget, rateSnapshotForTarget, rateDriftFacts, driftOf, pushRateSample,
  UNITS: U,
  RATE_TTL_MS, RATE_HISTORY_MAX,
};
