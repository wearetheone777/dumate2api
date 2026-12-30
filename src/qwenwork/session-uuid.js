// src/qwenwork/session-uuid.js - 千问「确定性会话 UUID」（P66 ②，2026-12-31，默认关）
//
// 问题：客户端没给 `session_id` 时，`index.runOnce` 每轮 `crypto.randomUUID()`。
// 对无状态客户端（Codex / Claude Code 这类每轮重发全历史的）来说，同一个对话
// 在协议眼里永远是「新会话」——上游 Prompt Cache 一次也吃不到，每轮都全量
// 重算 prefill。
//
// 参照实现（2026-12-30 调研 #12，**已核实源码**）：
//   - VVVVVVVILK/QwenWork2API `internal/protocol/session_token.go` 的
//     `NormalizeDesktopSessionUUID` / `NormalizeAccountSessionUUID`：sha256 后
//     按 RFC-4122 v4 置版本/变体位，输出标准 UUID；
//   - thelazylancer/cpa-qwenwork `internal/qwenwork/session.go` 同款
//     （`normalizeAccountSessionUUID`，并把 accountID 折进种子）。
//
// 两个设计取舍：
//   1. **种子只取轮次间不变的部分**——用 `channel-pool.sessionKeyPartsOf` 的
//      `prevKey || key`（system 全文 + 首条 user 截 2048）。不取 assistant/最新
//      消息：那样第 2 轮 id 必变，最该复用缓存的那一轮反而复用了 0。
//      与选号粘性键同一份推导，不另写一套（同一事实写两份迟早不一致）。
//   2. **账号折进种子**：切号后不该复用另一个账号的会话（上游会话与缓存都是
//      按账号的）。这也是两个参考实现的共同做法。
//
// 默认关（`DUMATE_QWENWORK_STABLE_SESSION`）：关闭时 `sessionIdFor` 返回空串，
// 调用方回落原来的 `crypto.randomUUID()`，行为与改动前逐字一致。
// 打开后只改 `session_id` 的生成；`request_id` 仍每轮新生成（它是单次请求的
// 标识，复用可能被上游当成幂等重试而合并——见 `chat.buildBody` 的注释）。
const crypto = require('crypto');
const channelPool = require('../channel-pool');

const ENV = 'DUMATE_QWENWORK_STABLE_SESSION';
// 我们自己的命名空间前缀：不同实现撞上同一段对话时也不该得到同一个 uuid
// （会话 id 一旦相同，上游可能把它们当成同一段会话）。
const SEED_PREFIX = 'dumate2api-qwenwork:';

function enabled() {
  const v = String(process.env[ENV] == null ? '' : process.env[ENV]).trim().toLowerCase();
  return ['1', 'on', 'true', 'yes'].includes(v);
}

/**
 * 种子 → v4 形状 UUID。空种子返回 ''（调用方回落随机）。
 *
 * 只取 sha256 前 16 字节：版本位与变体位按 RFC-4122 硬置（与两个参考实现
 * 逐位一致），这样格式上就是真 uuid，不是「看起来像 uuid 的哈希」。
 */
function fromSeed(seed, accountId) {
  const s = String(seed == null ? '' : seed).trim();
  if (!s) return '';
  const sum = crypto.createHash('sha256')
    .update(SEED_PREFIX)
    .update(String(accountId == null ? '' : accountId))
    .update(':')
    .update(s)
    .digest();
  sum[6] = (sum[6] & 0x0f) | 0x40;
  sum[8] = (sum[8] & 0x3f) | 0x80;
  const h = sum.toString('hex').slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** 轮次间不变的对话种子（system 全文 + 首条 user）；形状不认识时 '' */
function seedOf(payload, opts) {
  const parts = channelPool.sessionKeyPartsOf(payload, opts);
  return parts.prevKey || parts.key || '';
}

/**
 * 本请求要钉住的 session_id。
 *
 * 优先级：客户端显式给的 `payload.session_id` → 开关打开时的确定性 id → ''。
 * 返回 '' 表示「没有意见」，由调用方（`index.runOnce` / `chat.buildBody`）
 * 回落随机 UUID。
 */
function sessionIdFor(payload, accountId, opts = {}) {
  const explicit = payload && payload.session_id;
  if (explicit != null && String(explicit).trim()) return String(explicit).trim();
  if (!enabled()) return '';
  return fromSeed(seedOf(payload, opts), accountId);
}

module.exports = { ENV, SEED_PREFIX, enabled, fromSeed, seedOf, sessionIdFor };
