// src/dumate-rate-ledger.js - 搭子实测倍率的「账本视图」（2026-12-24，P1 成本可视化）
//
// 为什么单独一个模块而不是塞进 `dumate-billing.js`：那份文件管的是**写入侧**
// （缓存结构、口径归一、历史追加、漂移判据），本文件只管**读出的形状**——
// 回答的是运维真正会问的那句话：「**从哪天开始变贵的、涨了多少、哪个模型最贵**」。
// issue #32 里对用户承诺的是「事后能翻账」，而 v2.5.0 交付后这个「账」只有
// `data/dumate-rate-cache.json` 一个 JSON 文件能读——界面上模型页只给「当前值
// + 较上次变化」两个数。一条 12 点的时间序列在 tooltip 里读不出来。
//
// 纪律与 `dumate-billing.js` 一致：
//   - **纯只读、零上游调用**。账本里每个数字都来自已落盘的实测记录，
//     本模块一次请求都不发（探针才是计费动作，那在别处）。
//   - **两种口径永不混比**。`pts/1k_out`（双点解斜率，纯输出）与
//     `pts/1k_tok`（单次小请求余额前后差，输入+输出综合）单位不同，
//     同一条记录里可以并列展示，但不能相减、不能算涨幅、不能排序混排。
//     所以返回体是 `units: {<unit>: {...}}`，不是把两者压成一个 value。
//   - **没有就是没有**。没测过的后端不进表；某口径没历史样本不进该口径的
//     series；不补 0、不外推（本仓 null≠0 铁律）。
'use strict';

const billing = require('./dumate-billing');
const modelmap = require('./modelmap');

// 单位字符串取自 `dumate-billing.js` 导出的 `UNITS`（P1-2 起单源）。
// 这里**不写字面量**：单位是 history 样本的键值，读侧与写侧各写一份的话，
// 哪天那边改名，账本会静默读出空序列——表现为「测过但账本没有」，正是
// 本仓反复踩的那类不报错的错。
const OUT = billing.UNITS.OUT;
const TOK = billing.UNITS.TOK;
const UNIT_TEXT = { [OUT]: '积分/千out', [TOK]: '积分/千tok' };
const UNITS = [OUT, TOK];

/**
 * 缓存条目 → 某口径的样本序列（按时间升序，只有正数样本）。
 *
 * 没有 `history` 的条目**仍要出得来**：历史是 2026-12-23 才加的，之前落的缓存
 * 只有当前值 + 时刻。那些条目是「测过、只有一个点」，不是「没测过」——
 * 直接丢会让已经花积分测出来的数字凭空消失（与 `saveRateEntry` 的 seedPrev
 * 同一个考虑）。这里补成单点序列，`samples:1` 如实说明无从比较。
 */
function seriesOf(entry, unit) {
  const hist = Array.isArray(entry && entry.history) ? entry.history : [];
  const rows = hist
    .filter((h) => h && h.unit === unit && Number.isFinite(Number(h.value)) && Number(h.value) > 0)
    .map((h) => ({
      at: Number(h.at) || 0,
      value: Number(h.value),
      ...(h.tokens ? { tokens: String(h.tokens) } : {}),
    }));
  if (!rows.length) {
    const cur = currentOf(entry, unit);
    if (cur) rows.push(cur);
  }
  rows.sort((a, b) => a.at - b.at);
  // 同值连续样本只保留首末两点：图上看是「一段平线」，数据上不必占额度。
  // 注意这不是去重（`pushRateSample` 已经做过），这里是**展示**裁剪——
  // 12 条封顶的历史里如果 11 条同值，全给反而看不出什么时候变的。
  return rows;
}

/**
 * 画图用的裁剪序列：连续同值只留首末。
 *
 * 只用于 `series`（折线）。**不影响 `sampleCount` 与 `chain`**——那两个要如实
 * 回答「测了几次」「每次比上次变化多少」，裁剪过就会把「连着四次都是 1.0」
 * 说成「测了两次」，而恰恰是这种平线才说明价格一直没动过。
 */
function trimFlat(rows) {
  if (rows.length <= 2) return rows.slice();
  const out = [rows[0]];
  for (let i = 1; i < rows.length - 1; i++) {
    if (rows[i].value !== rows[i - 1].value) out.push(rows[i]);
  }
  out.push(rows[rows.length - 1]);
  return out;
}

/** 当前值 + 时刻（按口径取各自的时间戳，老条目的 measuredAt 作兜底） */
function currentOf(entry, unit) {
  if (!entry || typeof entry !== 'object') return null;
  const value = unit === OUT ? entry.pointsPerKOut : entry.billed;
  if (!Number.isFinite(Number(value)) || Number(value) <= 0) return null;
  const at = Number(unit === OUT
    ? (entry.pointsPerKOutAt || entry.measuredAt)
    : (entry.billedAt || entry.measuredAt)) || 0;
  const tokens = unit === OUT
    ? (entry.pointsPerKOutTokens || entry.tokens || '')
    : (entry.billedTokens || entry.tokens || '');
  return { at, value: Number(value), ...(tokens ? { tokens: String(tokens) } : {}) };
}

/**
 * 单个口径的账本行：当前值、新鲜度、相对第一次测量的涨幅、逐次环比。
 *
 * `vsFirstPct` 与 `chain[].pct` 是两层不同的问题：
 *   - 环比回答「这次比上次贵多少」（调价通常一次到位）；
 *   - 对首次回答「从我们开始记录到现在一共涨了多少」（多次小调会累起来）。
 * 只给其中一个都会让人低估变化——上游完全可能每次涨 4%（低于界面 5% 的
 * 噪声阈值，逐次看不出来），攒三次就是 12%。
 */
function unitView(entry, unit, now) {
  const series = seriesOf(entry, unit);
  if (!series.length) return null;
  const last = series[series.length - 1];
  const first = series[0];
  const chart = trimFlat(series);
  const pct = (a, b) => (b > 0 ? Math.round(((a - b) / b) * 10000) / 100 : null);
  const chain = [];
  for (let i = 1; i < series.length; i++) {
    chain.push({
      at: series[i].at,
      value: series[i].value,
      prev: series[i - 1].value,
      prevAt: series[i - 1].at,
      pct: pct(series[i].value, series[i - 1].value),
    });
  }
  const at = Number(
    unit === OUT ? (entry.pointsPerKOutAt || entry.measuredAt) : (entry.billedAt || entry.measuredAt),
  ) || last.at;
  return {
    unit,
    unitText: UNIT_TEXT[unit] || unit,
    value: last.value,
    measuredAt: at,
    ageDays: at > 0 ? Math.round(((now - at) / 86400000) * 10) / 10 : null,
    fresh: at > 0 && now - at <= billing.RATE_TTL_MS,
    // 真实测量次数（未裁剪）与画图点数分开给：前者回答「翻账翻到几次」
    sampleCount: series.length,
    chartPoints: chart.length,
    firstValue: first.value,
    firstAt: first.at,
    // 只有两条以上不同值才算得出「累计变化」
    vsFirstPct: series.length > 1 ? pct(last.value, first.value) : null,
    max: series.reduce((m, s) => (s.value > m ? s.value : m), -Infinity),
    min: series.reduce((m, s) => (s.value < m ? s.value : m), Infinity),
    chain,
    series: chart,
  };
}

/**
 * 全量账本：每个**测过的**后端一行，按当前积分/千out 降序（最贵的在前）。
 *
 * 排序只用 `pts/1k_out`；没有该口径的行排在有该口径的行之后，彼此按
 * `pts/1k_tok` 排。**不按「综合值」排**——两种口径相加/换算等于编一个
 * 上游从没给过的数字。
 *
 * @returns {{rows: Array, note: string, ttlMs: number, generated_at: number}}
 */
function ledger(opts = {}) {
  const now = Number(opts.now) || Date.now();
  const cache = billing.readRateCache();
  const rows = [];
  for (const [backend, entry] of Object.entries(cache || {})) {
    if (!entry || typeof entry !== 'object') continue;
    const out = unitView(entry, OUT, now);
    const tok = unitView(entry, TOK, now);
    if (!out && !tok) continue;
    rows.push({
      backend,
      // 这个后端对应哪些调用名（模型页/客户端填的名字）。反向映射由
      // modelmap 的别名表算，不猜——列不出来的就只给后端名。
      aliases: aliasesOf(backend),
      ...(out ? { 'pts/1k_out': out } : {}),
      ...(tok ? { 'pts/1k_tok': tok } : {}),
      // 展示与排序用的当前倍率：**取有值的那个口径**，单位一起给，
      // 绝不在两种口径之间做算术。
      primaryUnit: out ? out.unit : tok.unit,
      primaryValue: out ? out.value : tok.value,
      primaryPct: out ? out.vsFirstPct : tok.vsFirstPct,
      lastMeasuredAt: Math.max((out && out.measuredAt) || 0, (tok && tok.measuredAt) || 0) || null,
    });
  }
  rows.sort((a, b) => {
    const rank = (r) => (r.primaryUnit === OUT ? 0 : 1);
    return rank(a) - rank(b) || b.primaryValue - a.primaryValue;
  });
  return {
    rows,
    ttlMs: billing.RATE_TTL_MS,
    generated_at: now,
    note: '全部数字来自本地实测缓存（data/dumate-rate-cache.json），本接口零上游调用、'
      + '零积分消耗。两种口径单位不同，不可互比：pts/1k_out 是双点解斜率的积分/千**输出**'
      + 'token（更准），pts/1k_tok 是单次小请求余额前后差的积分/千**token**（综合输入+输出）。'
      + '精度受余额两位小数限制，5% 以内视作噪声。',
  };
}

/** 后端名 → 能路由到它的调用名（从别名表反查，纯本地） */
function aliasesOf(backend) {
  const names = new Set();
  try {
    const cfg = modelmap.load();
    for (const id of (cfg.exposed || [])) {
      try { if (modelmap.backendOf(modelmap.mapModel(id)) === backend) names.add(id); } catch (e) { /* 单条解析失败跳过 */ }
    }
    // 云端清单路由名（kimi-k31 / qwen38-flash 这批）**不在 exposed 里**，
    // 但它们才是客户端实际会填的名字——只翻 exposed 会让最贵的那个模型
    // 在界面上「没有调用名」，看起来像没接进来。
    try {
      for (const e of (modelmap.catalogExposed() || [])) {
        try { if (modelmap.backendOf(e.id) === backend) names.add(e.id); } catch (e2) { /* 跳过 */ }
      }
    } catch (e) { /* 清单不可用（桌面链路）时只给 exposed */ }
  } catch (e) { /* 别名表读不到就只给后端名 */ }
  return [...names].sort();
}

module.exports = { ledger, seriesOf, unitView, aliasesOf, UNITS, UNIT_TEXT };
