// src/dumate-device.js - 搭子设备身份的可选「真实设备 ID」来源（2026-12-30，P51 / G6）
//
// 现状（本模块不改变默认行为）：
//   `client-shape.ensureDeviceId` 给每个账号现算一个**虚拟**设备 ID
//   （随机 GUID → HMAC-SHA256(key=GUID, msg="qianfan") → `1|windows.<64hex>`），
//   首次经 `accounts.ensureDeviceId` 落 `data/web-accounts.json` 的 `deviceId`
//   字段；账号之间**不共享**。出站头 `X-Dumate-Device-Id` 用于：
//     · 聊天 official 形状（`client-shape.dumateChatHeaders`）
//     · 签到/双端签到的桌面形状头（`dumate-web.desktopActivityHeaders`）
//     · 参考图 BOS 会话票据（管理端 `/api/admin/media/ref-image` → `media-bos`）
//
// 桌面客户端自带一份**整机真实设备 ID**
//   （`%APPDATA%\qianfan-desktop-app\qianfan_desk_xdg\data\sts\device_id.json`，
//    内容形如 `{"device_id":"1|windows.<64hex>"}`；开源 magpie-dumate /
//    dumate-duanz 优先读它，`DUMATE_DEVICE_ID` 可覆盖）。本模块把它接成
//    **可选来源**，优先级（高 → 低）：
//
//     1. `DUMATE_DEVICE_ID`        显式值——所有账号发同一个（整机身份）
//     2. `DUMATE_DEVICE_ID_FILE`   文件路径；值为 `auto`（或 1/true/on）时用平台默认桌面位置
//     3. client-shape 的现有虚拟设备（账号记录 → 生成并落盘 → 进程内缓存）
//
// 三条边界（改之前先读）：
//   1. **默认不读任何文件**：`DUMATE_DEVICE_ID_FILE` 未设时本模块直接返回空，
//      虚拟设备路径逐字不变（owner 要求「默认行为不变」）。`auto` 是显式
//      opt-in——默认自动读会让 Windows 上装了客户端的用户**在不知情时**把所有
//      账号变成一个设备身份，多账号形态被悄悄改变。
//   2. **真实 ID 是整机共享的，不按账号算、不落账号库**：同一值发给所有账号；
//      也不写回 `web-accounts.json`（之后撤掉配置时不会残留一份「真实」值）。
//   3. **读失败一律静默回退**：文件不存在 / 坏 JSON / 字段缺失 / 值不是
//      header 安全串，全部返回空，由调用方走虚拟设备；不打日志、不抛错。
//
// 隐私与风控取舍（多账号共用一个 ID 会不会互相影响）见
// docs/LANDING-2026-12-30-P51.md 与 docs/CREDENTIALS-ACCOUNTS.md。
'use strict';

const fs = require('fs');
const path = require('path');

const VALUE_ENV = 'DUMATE_DEVICE_ID';
const FILE_ENV = 'DUMATE_DEVICE_ID_FILE';

// 真实值最终要进 HTTP 头：只收可打印 ASCII、无空白、长度有界。
// **不**套虚拟设备的 `1|windows.<64hex>` 正则——桌面客户端的形态可能演进，
// 这里只判「能不能安全进头」，判形状是上游的事。
const HEADER_SAFE_RE = /^[\x21-\x7e]{1,256}$/;

// `DUMATE_DEVICE_ID_FILE` 的特殊值：按平台默认桌面位置找 device_id.json。
// 也认常见的开关写法（`1`/`true`/`on`/`yes`），避免被当成相对路径静默失败；
// 显式关断写法（`0`/`false`/`off`/`no`）等同于未设。
const AUTO_VALUES = new Set(['auto', 'desktop', 'default', '1', 'true', 'on', 'yes']);
const OFF_VALUES = new Set(['0', 'false', 'off', 'no']);

// 默认值刻意留空（不读任何文件，行为与改动前逐字一致）。若 owner 决定
// **默认**自动读取桌面文件，把它改成 `'auto'` 即可——这是唯一的默认值开关，
// 改之前请先读本文件头部的「默认行为不变」边界与 LANDING-P51 §2 的取舍。
const DEFAULT_FILE_SPEC = '';

// 桌面数据根（与 src/dumate-catalog.js 的 `DUMATE_USER_DATA_DIR` / `APPDATA`
// 语义一致：根目录下再拼 `qianfan_desk_xdg\data\sts\device_id.json`）。
const REL_DEVICE_FILE = path.join('qianfan_desk_xdg', 'data', 'sts', 'device_id.json');

/**
 * 归一化一个候选设备 ID：去空白、剥成对引号，再按 header 安全规则校验。
 * 非法（空/含空白/控制字符/超长/非字符串）一律返回空串。
 * @param {*} value
 * @returns {string}
 */
function normalizeDeviceId(value) {
  if (value == null || typeof value !== 'string') return '';
  let s = value.trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      s = s.slice(1, -1).trim();
    }
  }
  if (!s || !HEADER_SAFE_RE.test(s)) return '';
  return s;
}

/**
 * 从已解析的 JSON 值里取设备 ID。兼容桌面客户端的 `{device_id}`，
 * 以及常见的 `{deviceId}` / `{value}` / `{id}` / `{data:{...}}` 包层。
 * @param {*} parsed
 * @returns {string}
 */
function deviceIdFromParsed(parsed) {
  if (typeof parsed === 'string') return normalizeDeviceId(parsed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
  const keys = ['device_id', 'deviceId', 'deviceID', 'device', 'value', 'id'];
  for (const key of keys) {
    if (typeof parsed[key] === 'string') {
      const id = normalizeDeviceId(parsed[key]);
      if (id) return id;
    }
  }
  if (parsed.data && typeof parsed.data === 'object') return deviceIdFromParsed(parsed.data);
  return '';
}

/**
 * 解析 device_id.json 的内容。三种形态都认：
 *   · `{"device_id":"1|windows..."}`（桌面客户端实测形态）
 *   · `"1|windows..."`（JSON 字符串）
 *   · `1|windows...`（纯文本，无引号）
 * 看起来是 `{...}` / `[...]` / `"..."` 但解析失败的，直接返回空串（不把半截
 * JSON 当纯文本 ID）；其余纯文本按 header 安全规则校验。
 * @param {string} text
 * @returns {string}
 */
function parseDeviceIdFile(text) {
  const raw = String(text == null ? '' : text).replace(/^\uFEFF/, '').trim();
  if (!raw) return '';
  // 看起来是结构化 JSON 的，坏掉就返回空——不能把半截 JSON 当纯文本设备 ID
  // 塞进请求头（`{nope` 也是 header 安全串）。
  if (raw[0] === '{' || raw[0] === '[' || raw[0] === '"') {
    try {
      return deviceIdFromParsed(JSON.parse(raw));
    } catch (e) {
      return '';
    }
  }
  return normalizeDeviceId(raw);
}

function deviceFileIn(root) {
  return path.join(root, REL_DEVICE_FILE);
}

// WSL 下桌面数据在 Windows 宿主：只在**唯一命中**时采用（多个 Windows 用户
// 都装了客户端时不猜）。探测一次的磁盘扫描结果缓存，避免每个请求跨 9p 读目录。
let wslRoot;
function wslDesktopRoot() {
  if (wslRoot !== undefined) return wslRoot;
  wslRoot = '';
  if (process.platform !== 'linux') return wslRoot;
  let users;
  try { users = fs.readdirSync('/mnt/c/Users'); } catch (e) { return wslRoot; }
  const hits = [];
  for (const user of users) {
    const root = path.join('/mnt/c/Users', user, 'AppData', 'Roaming', 'qianfan-desktop-app');
    try {
      if (fs.statSync(deviceFileIn(root)).isFile()) hits.push(root);
    } catch (e) { /* 没有就是没有 */ }
  }
  if (hits.length === 1) wslRoot = hits[0];
  return wslRoot;
}

/** 桌面数据根（qianfan-desktop-app 目录）；拿不到返回空串。 */
function desktopRootDir(env) {
  const explicit = String(env.DUMATE_USER_DATA_DIR || '').trim();
  if (explicit) return explicit;
  const appdata = String(env.APPDATA || '').trim();
  if (appdata) return path.join(appdata, 'qianfan-desktop-app');
  return wslDesktopRoot();
}

/**
 * 本进程应读的 device_id.json 路径；`FILE_ENV` 未设/空 → 空串（**不读**）。
 * `auto` / `desktop` / `default` → 平台默认桌面位置。
 */
function deviceFilePath(env) {
  const raw = env[FILE_ENV];
  const spec = String(raw === undefined ? DEFAULT_FILE_SPEC : (raw || '')).trim();
  if (!spec) return '';
  const lower = spec.toLowerCase();
  if (OFF_VALUES.has(lower)) return '';
  if (AUTO_VALUES.has(lower)) {
    const root = desktopRootDir(env);
    return root ? deviceFileIn(root) : '';
  }
  return spec;
}

/**
 * 解析真实设备 ID 来源。
 * @param {{env?:object, file?:string}} [opts] env 可注入（测试）；file 显式路径可注入
 * @returns {{id:string, source:'env'|'file'|'virtual'}}
 */
function resolveRealDeviceId(opts = {}) {
  const env = opts.env || process.env;
  const fromEnv = normalizeDeviceId(env[VALUE_ENV]);
  if (fromEnv) return { id: fromEnv, source: 'env' };

  const file = Object.prototype.hasOwnProperty.call(opts, 'file')
    ? String(opts.file || '').trim()
    : deviceFilePath(env);
  if (!file) return { id: '', source: 'virtual' };

  try {
    const id = parseDeviceIdFile(fs.readFileSync(file, 'utf8'));
    if (id) return { id, source: 'file' };
  } catch (e) { /* 不存在 / 无权限 / 读中断：静默回退虚拟设备 */ }
  return { id: '', source: 'virtual' };
}

/** 便捷形态：只要值（没有就空串，调用方走虚拟设备）。 */
function realDeviceId(opts) {
  return resolveRealDeviceId(opts).id;
}

module.exports = {
  VALUE_ENV,
  FILE_ENV,
  REL_DEVICE_FILE,
  normalizeDeviceId,
  parseDeviceIdFile,
  deviceFilePath,
  desktopRootDir,
  resolveRealDeviceId,
  realDeviceId,
};
