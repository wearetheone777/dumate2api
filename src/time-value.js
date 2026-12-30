// src/time-value.js - 「这个值能不能当时刻用 / 它属于哪一天」的唯一判据（P65）
//
// 为什么单独一层：`new Date(坏值)` **不抛错**，但下一步三种写法各有各的坏法——
// `toISOString()` 抛 RangeError（P32/P35 那几处）、`getFullYear()` 拼出
// `NaN-NaN-NaN` 日期键、`getTime()` 比较恒 false（补跑判据被绕过）。
// 同一成因、三种表现，判据在每处各写一份必然漂移（P32 写了
// `Number.isFinite(Date.parse())`、P35 又写了 isoDay / toMs / finiteMs 三份）。
//
// 这个模块只回答两件事：值是不是一个可用时刻、它属于哪一天。
// **坏值怎么回落由调用方定**（跳过 / 不补跑 / 用当前时刻）——那是各端点的
// 语义，不能收敛到这里：日历里「不知道哪天」和「今天」是两件事。

/**
 * 值 → 有限毫秒数。数字直接用；`Date` 取 getTime；字符串走 `Date.parse`
 * （与旧的 `new Date(str).getTime()` 同一解析器，正常值逐字等价）。
 * 其它类型与坏值回 `null`——调用方据此判「不可用」，不要当 0。
 *
 * **判据是 `new Date(n).getTime()` 是否有限，不是 `Number.isFinite(n)`**：
 * `1e20` 是有限数，却超出 Date 的可表示范围（±8.64e15），`toISOString()` 照样
 * 抛 RangeError、`getFullYear()` 照样给 NaN。只判数值会把这一整类坏值漏掉。
 */
function finiteMs(v) {
  let n = NaN;
  if (typeof v === 'number') n = v;
  else if (v instanceof Date) n = v.getTime();
  else if (typeof v === 'string') n = Date.parse(v);
  if (!Number.isFinite(n)) return null;
  const ms = new Date(n).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 本地日期键 `YYYY-MM-DD`（本地零点切天，与界面显示的日期一致）。坏值回 `null`。
 * 与 traework/credits 的 dayKey、qoder/grants 与网页账号到期表原有的拼法同口径。
 */
function localDayKey(v) {
  const ms = finiteMs(v);
  if (ms === null) return null;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** UTC 日期键（`toISOString().slice(0, 10)` 的口径，操作流水的日历用它）。坏值回 `null` */
function utcDayKey(v) {
  const ms = finiteMs(v);
  if (ms === null) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

module.exports = { finiteMs, localDayKey, utcDayKey };
