// src/env-num.js - 数值环境变量校验（P7-C）
//
// 背景：parseInt('abc') 得 NaN，而 JS 里 `x > NaN` 恒 false——请求体上限、
// 上游响应上限、输出预算钳制用到 NaN 时会被静默取消；超时/告警阈值也同理。
//
// 口径：未设 / 空串 / 非十进制整数 / 非有限 / 越界 → 返回调用方给的默认值。
// 不把非法配置解释成 0 / Infinity / NaN；0 只有在 min<=0 时才作为合法值。
'use strict';

function intEnv(name, def, { min = -Infinity, max = Infinity } = {}) {
  const raw = process.env[name];
  if (raw == null) return def;
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) return def;
  const n = parseInt(s, 10);
  if (!Number.isFinite(n) || n < min || n > max) return def;
  return n;
}

module.exports = { intEnv };
