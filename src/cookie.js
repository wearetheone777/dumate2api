// src/cookie.js - Cookie 头解析 / 归一化 / Set-Cookie 合并（2026-12-17，P1-2）
//
// 为什么单独一份：搭子的网页凭证是**整段 Cookie 字符串**原样重放。社区
// 三个仓都把「值里带 `;` / 空格 / 引号」当成硬边界（nircikt `cookie.mjs`、
// MYCF711 `console-api.mjs` 的 `mergeSetCookies`）——按 `;` 硬切会把
// `bce-user-info="a;b=c"` 撕成两条、把 csrf/身份字段截断。这里只做纯函数，
// 由 `accounts.js`（parseCookie / normalizeCookie）与 `dumate-web.js`
// （302 + Set-Cookie 轮换）共用，避免三处各写一套切分规则。
//
// 三条边界：
//   1. 引号只在「值的首个非空白字符」处才算开引号（`O'Brien` 的撇号不是引号）；
//   2. 只剥「成对且长度≥2」的外层引号（`say "hi"` 不能被削成 `say "hi"` 之外）；
//   3. 重新序列化时，值含 `[:|;=\s"']` 才加引号，选用值里没出现的那种。
'use strict';

const CONSOLE_HOSTNAME = 'console.bce.baidu.com';

/** 剥成对且长度≥2 的外层引号（`"x"` / `'x'`）；孤立引号/不配对原样保留 */
function unquoteValue(raw) {
  const s = String(raw == null ? '' : raw);
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * 引号感知的 `;` 切分。只开「值首引号」，引号内的 `;` 不当分隔符。
 * @returns {string[]} 原始片段（未 trim）
 */
function splitCookieHeader(header) {
  const s = String(header == null ? '' : header);
  const parts = [];
  let cur = '';
  let quote = '';
  let seenEq = false;
  let atValueStart = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (!seenEq) {
      if (ch === '=') { seenEq = true; atValueStart = true; cur += ch; continue; }
      if (ch === ';') { parts.push(cur); cur = ''; continue; }
      cur += ch;
      continue;
    }
    if (atValueStart) {
      if (ch === ' ' || ch === '\t') { cur += ch; continue; }
      atValueStart = false;
      if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    }
    if (ch === ';') {
      parts.push(cur);
      cur = '';
      seenEq = false;
      atValueStart = false;
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

/** 解析 Cookie 头 → `[{name, value}]`（value 已去外层引号，保序，可含重复名） */
function parseCookieHeader(header) {
  const out = [];
  for (const part of splitCookieHeader(header)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    out.push({ name, value: unquoteValue(part.slice(eq + 1).trim()) });
  }
  return out;
}

/** Cookie 头 → 对象（**同名的首份生效**：服务端按首个取值） */
function parseCookieMap(header) {
  const out = Object.create(null);
  for (const { name, value } of parseCookieHeader(header)) {
    if (Object.prototype.hasOwnProperty.call(out, name)) continue;
    out[name] = value;
  }
  return out;
}

/** 单个值按规则序列化：含特殊字符且值里没有对应引号时加引号 */
function formatCookieValue(value) {
  const v = String(value == null ? '' : value);
  if (!/[:|;=\s"']/.test(v)) return v;
  if (!v.includes('"')) return `"${v}"`;
  if (!v.includes("'")) return `'${v}'`;
  // 两种引号都在值里：没有合法引号可包，保持原样（不伪造转义）
  return v;
}

/** 拼 Cookie 头；`hostname` 给出时只保留域匹配的 cookie 对象（可省略域名过滤） */
function buildCookieHeader(cookies, hostname) {
  const list = Array.isArray(cookies) ? cookies : [];
  const matched = hostname ? list.filter((c) => {
    if (!c || !c.name) return false;
    if (!c.domain) return true;
    const domain = String(c.domain).startsWith('.') ? String(c.domain).slice(1) : String(c.domain);
    return hostname === domain || hostname.endsWith('.' + domain);
  }) : list;
  return matched
    .filter((c) => c && c.name && c.value !== undefined && c.value !== null)
    .map((c) => `${c.name}=${formatCookieValue(c.value)}`)
    .join('; ');
}

/**
 * 归一化用户粘贴的 Cookie 头：去 `Cookie:` 前缀、换行当分隔符、裁空白、
 * 丢弃空片段/无等号片段，再按统一规则重排。引号内分号不被破坏。
 */
function normalizeCookie(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^cookie:\s*/i, '');
  s = s.replace(/[\r\n]+/g, '; ');
  return parseCookieHeader(s)
    .map(({ name, value }) => `${name}=${formatCookieValue(value)}`)
    .join('; ');
}

/**
 * 把 Set-Cookie 合并进已有 Cookie 头（同名替换、新名追加）。
 *
 * 三条语义（照社区 ref 的实测）：
 *   - `Max-Age<=0` 或已过期的 `Expires` = 删除该 cookie（不是用空值覆盖）；
 *   - 同名 cookie 可能有多份（`.baidu.com` 与 `.bce.baidu.com` 各一份），
 *     替换**首份**并清掉其余——只替换末份会让服务端按首份取到旧值；
 *   - Set-Cookie 值也可能带引号且内含 `;`，第一段也要引号感知切分。
 *
 * @param {string} cookieHeader 当前 Cookie 头
 * @param {string[]|string} setCookies Set-Cookie 头数组（或单个）
 * @param {number} [now] 注入时钟
 * @returns {string} 合并后的 Cookie 头（无变化时与输入语义等价）
 */
function mergeSetCookies(cookieHeader, setCookies, now = Date.now()) {
  const pairs = [];
  const index = new Map();
  for (const part of splitCookieHeader(cookieHeader)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    const list = index.get(name) || [];
    list.push(pairs.length);
    index.set(name, list);
    pairs.push([name, unquoteValue(part.slice(eq + 1).trim())]);
  }
  const scList = Array.isArray(setCookies) ? setCookies : (setCookies ? [setCookies] : []);
  for (const sc of scList) {
    const parts = splitCookieHeader(sc);
    const first = parts[0] || '';
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    if (!name) continue;
    const value = unquoteValue(first.slice(eq + 1).trim());
    let deleting = false;
    for (const attr of parts.slice(1)) {
      const a = attr.trim();
      const lower = a.toLowerCase();
      if (lower.startsWith('max-age=')) {
        const n = Number(a.slice(8));
        if (Number.isFinite(n) && n <= 0) deleting = true;
      } else if (lower.startsWith('expires=')) {
        const t = Date.parse(a.slice(8));
        if (Number.isFinite(t) && t <= now) deleting = true;
      }
    }
    const slots = index.get(name) || [];
    if (deleting) {
      for (const i of slots) pairs[i] = null;
      index.delete(name);
      continue;
    }
    if (slots.length) {
      pairs[slots[0]] = [name, value];
      for (const i of slots.slice(1)) pairs[i] = null;
      index.set(name, [slots[0]]);
    } else {
      index.set(name, [pairs.length]);
      pairs.push([name, value]);
    }
  }
  return pairs.filter(Boolean).map(([k, v]) => `${k}=${formatCookieValue(v)}`).join('; ');
}

/** 从 Cookie 头取某名的值（去引号；没有返回 ''） */
function cookieValue(cookieHeader, name) {
  const hit = parseCookieHeader(cookieHeader).find((p) => p.name === name);
  return hit ? hit.value : '';
}

/**
 * csrftoken：目标域 `bce-user-info` cookie 的值（去首尾引号）。
 * 当前仅提供读取（上游是否需要 csrf 头未经实测，**不默认发送**）。
 */
function extractCsrfToken(cookieHeader) {
  return cookieValue(cookieHeader, 'bce-user-info');
}

/** 过滤明确过期的持久 cookie（Chromium `expirationDate` 是秒）；session cookie 保留 */
function filterExpiredCookies(cookies, nowSeconds = Date.now() / 1000) {
  return (Array.isArray(cookies) ? cookies : []).filter(
    (c) => !c || typeof c.expirationDate !== 'number' || c.expirationDate > nowSeconds,
  );
}

/** 按域名匹配过滤 cookie 对象（`hostname` 为空则全部保留） */
function filterCookiesForHost(cookies, hostname = CONSOLE_HOSTNAME) {
  const list = Array.isArray(cookies) ? cookies : [];
  if (!hostname) return list.slice();
  return list.filter((c) => {
    if (!c) return false;
    if (!c.domain) return true;
    const domain = String(c.domain).startsWith('.') ? String(c.domain).slice(1) : String(c.domain);
    return hostname === domain || hostname.endsWith('.' + domain);
  });
}

module.exports = {
  CONSOLE_HOSTNAME,
  unquoteValue,
  splitCookieHeader,
  parseCookieHeader,
  parseCookieMap,
  formatCookieValue,
  buildCookieHeader,
  normalizeCookie,
  mergeSetCookies,
  cookieValue,
  extractCsrfToken,
  filterExpiredCookies,
  filterCookiesForHost,
};
