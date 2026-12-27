// src/soft-429.js - 上游 429 软冷却策略的单一实现（P34，2026-12-28）
//
// ============================================================
// 为什么有它
//
// 旧口径是「首次 429 就软冷却 5 分钟」（`pool.js` 的 `softBaseMs = 5min`）。
// 一次瞬时限流因此被放大成一个账号整整 5 分钟不可选：同池第二个请求根本
// 不出网，被 `web-pool.failoverSummary` 的全池软冷却短路挡成本地 429——issue #35
// 用户「只能发一条消息」看到的就是这条（P28 已把两种 429 的来源分开）。
//
// 业界口径是「先容忍一两次，再指数退避」，而且退避是秒级不是分钟级：
//   - LiteLLM Router 的 `cooldown_time` 是秒级（团队口径默认量级 5s）；
//   - one-api 分叉（new-api 等）的账号冷却默认 60s；
// 两者都远低于 5 分钟。任务给定的参考值：LiteLLM 默认 5s / 分叉 one-api 60s。
// **[存疑]** 这两个数字来自任务简报与团队内部口径，未在本机二次核对上游源码。
//
// ============================================================
// 策略（纯函数，无 IO、无时钟；状态与落盘在 pool.js）
//
//   连续第 1..tolerance 次 429        → 不冷却（容忍；账号保持可选）
//   之后带 Retry-After                → clamp(RA, raMinMs, maxMs)
//   之后不带 Retry-After              → clamp(baseMs * 2^(连续次数-1), baseMs, maxMs)
//   两者再乘 (1 + rand * jitterRatio) → jitterRatio 默认 0.1，只加不减
//   连续成功 okReset 次               → 连续 429 计数清零（见 pool.noteSuccess）
//
// 「连续次数」是**含被容忍那几次**的计数：tolerance=1 时第 2 次 429 走
// base × 2^(2-1) = 60s（正好对齐分叉 one-api 的 60s），第 3 次 120s、
// 第 4 次 240s、第 5 次起封顶 maxMs（默认 300s）。
//
// 为什么 RA 也要封顶 300s：上游 `guard-retry-after-ms` 实测可给 1h~14h。
// 那种长度是「上游队列估算」，照单全收会把账号钉死半天；封顶后最多 5 分钟
// 探一次，连续再撞就维持封顶——既有上界，又能感知恢复。
// ============================================================
'use strict';
const { intEnv, floatEnv } = require('./env-num');

const DEFAULTS = Object.freeze({
  tolerance: 1,        // 连续前 N 次 429 不冷却（LiteLLM allowed_fails 口径）
  baseMs: 30 * 1000,   // 指数退避基数
  raMinMs: 10 * 1000,  // Retry-After 下限（上游说 1s 也不立刻回打）
  maxMs: 5 * 60 * 1000, // 单次冷却上限
  jitterRatio: 0.1,    // 抖动上限（只加不减，0 = 关）
  okReset: 3,          // 连续成功多少次清零「连续 429 计数」
});

function clamp(n, lo, hi) {
  return Math.min(Math.max(n, lo), hi);
}

/** 从 env 现读策略（错误路径调用，读 6 个 env 不值一提；改完下一个 429 即生效）。 */
function load() {
  const cfg = {
    tolerance: intEnv('DUMATE_SOFT_429_TOLERANCE', DEFAULTS.tolerance, { min: 0, max: 20 }),
    baseMs: intEnv('DUMATE_SOFT_429_BASE_MS', DEFAULTS.baseMs, { min: 1000 }),
    raMinMs: intEnv('DUMATE_SOFT_429_RA_MIN_MS', DEFAULTS.raMinMs, { min: 0 }),
    maxMs: intEnv('DUMATE_SOFT_429_MAX_MS', DEFAULTS.maxMs, { min: 1000 }),
    jitterRatio: floatEnv('DUMATE_SOFT_429_JITTER', DEFAULTS.jitterRatio, { min: 0, max: 1 }),
    okReset: intEnv('DUMATE_SOFT_429_OK_RESET', DEFAULTS.okReset, { min: 1, max: 100 }),
  };
  // 边界自洽：写反的配置不能让 clamp 退化成「恒取下界」
  if (cfg.maxMs < cfg.baseMs) cfg.maxMs = cfg.baseMs;
  if (cfg.raMinMs > cfg.maxMs) cfg.raMinMs = cfg.maxMs;
  return cfg;
}

/**
 * 解析生效策略：env → createPool 覆盖（测试用）→ 管理端面板的软冷却基数。
 *
 * 面板的 `softCooldownMs`（「软冷却基数（毫秒）」）仍是**基数**的优先级最高项：
 * 它同时管直连四通道的旧口径基数，两边共用同一个语义，不另造一个「搭子专用
 * 基数」——同一事实写两份必然漂移。设得比 maxMs 大时由 computeDelay 夹到上限。
 */
function resolve(opts = {}) {
  const cfg = load();
  const over = opts.overrides || null;
  if (over && typeof over === 'object') {
    for (const k of Object.keys(DEFAULTS)) {
      const n = Number(over[k]);
      if (Number.isFinite(n) && n >= 0) cfg[k] = n;
    }
    if (cfg.maxMs < cfg.baseMs) cfg.maxMs = cfg.baseMs;
    if (cfg.raMinMs > cfg.maxMs) cfg.raMinMs = cfg.maxMs;
  }
  if (opts.hot) {
    try {
      const hot = require('./livecfg').Load().softCooldownMs;
      if (Number.isFinite(hot) && hot > 0) cfg.baseMs = hot;
    } catch (e) { /* livecfg 不可用按 env/默认 */ }
  }
  return cfg;
}

/**
 * 算一次 429 该冷却多久。
 * @param {object} p
 * @param {number} p.consecutive429  含本次在内的连续 429 次数（1 起）
 * @param {number} [p.retryAfterMs]  上游给的等待时长（没有 = 0/不传）
 * @param {number} [p.rand]          抖动用的随机数 [0,1)；不传则 Math.random()
 * @param {object} [p.cfg]           resolve() 的结果；不传则 load()
 * @returns {{delayMs:number, basis:'tolerated'|'retry-after'|'backoff', bareMs:number}}
 *   delayMs = 0 表示容忍（不冷却）
 */
function computeDelay(p = {}) {
  const cfg = p.cfg || load();
  const n = Math.max(1, Math.floor(Number(p.consecutive429) || 1));
  if (n <= cfg.tolerance) return { delayMs: 0, basis: 'tolerated', bareMs: 0 };

  const ra = Number(p.retryAfterMs);
  let bare;
  let basis;
  if (Number.isFinite(ra) && ra > 0) {
    bare = clamp(ra, cfg.raMinMs, cfg.maxMs);
    basis = 'retry-after';
  } else {
    bare = clamp(cfg.baseMs * Math.pow(2, Math.min(n - 1, 16)), cfg.baseMs, cfg.maxMs);
    basis = 'backoff';
  }
  const jitter = clamp(Number(cfg.jitterRatio) || 0, 0, 1);
  const r = Number.isFinite(Number(p.rand))
    ? clamp(Number(p.rand), 0, 1)
    : Math.random();
  const delayMs = Math.round(bare * (1 + r * jitter));
  return { delayMs, basis, bareMs: bare };
}

module.exports = { DEFAULTS, load, resolve, computeDelay };
