// src/accounts.js - 多账号存储（百度搭子网页端）
//
// 与 keys.js 的区别：key 是「我们签发给调用方的凭证」，只存哈希即可；
// 账号 cookie 是「上游签发给我们的凭证」，必须能原样取出来去调上游。
//
// 落盘加密（2026-12-30 P56）：cookie 不再明文落盘，`web-accounts.json` 是
// `{ enc:'v1', alg:'aes-256-gcm', iv, tag, data }` 信封，密钥在 `data/.creds.key`
// （或 `DUMATE_CREDS_KEY_FILE`），32 字节 0600。读写统一走 `creds-crypto.js`：
// 旧明文文件仍能读（附一次性告警），解不开（错 key/坏信封/缺 key）时**抛错、
// 绝不当空数据覆盖**。加密只防「磁盘备份/云端同步拿到文件」，防不了本机被读
// ——详见 docs/LANDING-2026-12-30-P56.md 的边界说明。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const filelock = require('./filelock');
const creds = require('./creds-crypto');
const { normalizeProxyUrl, redactProxyUrl } = require('./proxy-agent');
const cookieUtil = require('./cookie');

const DATA_DIR = process.env.DUMATE_ADMIN_DATA || path.resolve(__dirname, '..', 'data');
const FILE = 'web-accounts.json';

let cache = { mtime: -1, data: null };

function filePath() {
  return path.join(DATA_DIR, FILE);
}

function mtimeOf() {
  try { return fs.statSync(filePath()).mtimeMs; } catch (e) { return 0; }
}

function load() {
  const mtime = mtimeOf();
  if (cache.data && cache.mtime === mtime) return cache.data;
  // 坏文件 / 错 key / 缺 key 一律抛错（creds-crypto），绝不返回空对象——
  // 否则后续 save() 会用空数据覆盖掉整个账号库。
  const raw = creds.readJSON(filePath()).data;
  const data = { accounts: Array.isArray(raw && raw.accounts) ? raw.accounts : [] };
  cache = { mtime, data };
  return data;
}

function save(data) {
  creds.writeJSON(filePath(), data);
  cache = { mtime: mtimeOf(), data };
  return data;
}

// 从 cookie 串里抽出关键身份字段。不解析全部，只取判断归属和展示要用的。
// 2026-12-17 P1-2：引号感知解析统一走 src/cookie.js（值里带 `;` 的引号
// 不再被撕成两条）；同名 cookie 取首份（与服务端同口径）。
function parseCookie(cookieStr) {
  return cookieUtil.parseCookieMap(cookieStr);
}

// 从 cookie 里能拿到的身份线索。BDUSS 本身不含昵称，昵称要调接口才知道，
// 所以这里只做「这份 cookie 是否具备基本要素」的判定。
function cookieSummary(cookieStr) {
  const c = parseCookie(cookieStr);
  // 必须显式转成布尔：`&& c[k]` 会把 **cookie 的值本身**当成返回值，
  // 于是 cookie_summary.has_bduss 变成整条 BDUSS——而 cookie_summary 会
  // 随 toPublic 进管理端接口（P48 上传导入的自检发现，2026-12-29 修）。
  const has = (k) => Object.prototype.hasOwnProperty.call(c, k) && !!c[k];
  return {
    has_bduss: has('BDUSS'),
    has_stoken: has('STOKEN'),
    has_ptoken: has('PTOKEN'),
    // 用于界面上区分账号，不用于鉴权
    bduss_tail: has('BDUSS') ? c.BDUSS.slice(-6) : '',
    baiduid: c.BAIDUID || '',
    // 2026-12-17 P1-2：网页 cookie 里的 bce-login-accountid 与桌面 auth.json
    // 的 bceAccountId 是同一个值（points.js 同口径）——账号身份优先键。
    account_id: String(c['bce-login-accountid'] || '').trim(),
    has_session: !!(c['bce-sessionid'] || c['bce-long-term-sessionid']),
    has_user_info: !!c['bce-user-info'],
  };
}

function normalizeCookie(raw) {
  // 用户可能整段粘贴（含 "Cookie: " 前缀、换行、多余空格），清洗一下。
  // 引号感知：值里带 `;` 的引号片段保持完整（见 src/cookie.js）。
  return cookieUtil.normalizeCookie(raw);
}

// 账号身份键（P1-2）：uid 优先（上游 bceAccountId / cookie bce-login-accountid），
// 没有 uid 才退回 BDUSS 尾。统一在这里推导，create / update / 导入共用一份口径。
function accountIdentity(account) {
  if (!account) return { uid: '', account_id: '', bduss_tail: '' };
  const sum = cookieSummary(account.cookie || '');
  return {
    uid: String(account.uid || '').trim(),
    account_id: sum.account_id,
    bduss_tail: sum.bduss_tail,
  };
}

// 在账号列表里找与「这份 cookie / uid」重复的账号：先比 uid（两侧任一侧的
// bce 账号 id 一致即同一账号），没有 uid 可判时才用 BDUSS 尾兜底。
// `uid` 可选：cookie 里没有 bce-login-accountid 时由调用方（桌面 profile 导入 /
// 备份导入）显式给身份值。返回命中的原始记录或 null。
function findDuplicate(cookie, list, uid) {
  const sum = cookieSummary(cookie);
  const arr = Array.isArray(list) ? list : load().accounts;
  const wantUid = String((uid !== undefined && uid !== null && uid !== '' ? uid : sum.account_id) || '').trim();
  if (wantUid) {
    const byUid = arr.find((a) => {
      if (!a) return false;
      const ident = accountIdentity(a);
      return ident.uid === wantUid || ident.account_id === wantUid;
    });
    if (byUid) return byUid;
  }
  if (!sum.bduss_tail) return null;
  return arr.find((a) => a && cookieSummary(a.cookie).bduss_tail === sum.bduss_tail) || null;
}

/**
 * 把一个账号记录转成**对外形状**。
 *
 * **所有访问器（list/get/create/update）都必须经过这里**，否则同一个账号
 * 会因为「用了哪个访问器」而叫两个名字——这正是之前的 bug：list() 解析了
 * 显示名而 get() 没有，`accounts.get(id).name` 拿到的是占位名「账号 N」。
 * 收敛到一处就不再有「改了 9 个模块漏了 3 个调用点」这种漂移。
 *
 * 关键约定：
 *   - `name` **覆盖**成解析后的显示名（调用方直接渲染即可）
 *   - `label` 保留用户填的原始标签
 *   - `cookie` 一律不外传（明文凭证不出接口）
 */
function toPublic(a) {
  if (!a) return null;
  return {
    ...a,
    label: a.name,
    name: displayName(a),
    cookie: undefined,
    cookie_len: (a.cookie || '').length,
    cookie_summary: cookieSummary(a.cookie),
    // proxy 同 cookie 纪律：可能带 user:pass，对外只出脱敏形态（连接用
    // 原始记录走 load()/getRaw()，见 proxy-agent.js 文件头）
    proxy: a.proxy ? redactProxyUrl(a.proxy) : '',
    // 账号存活天数（从 created_at 算到今天）。仪表盘账号健康快照用——
    // 与「会员剩余天数」是两回事，那个是额度有效期，这是账号用了多久。
    // 没有 created_at（很早以前加的账号）就 null，界面显示 —
    daysAlive: a.created_at ? Math.floor((Date.now() - a.created_at) / 86400000) : null,
  };
}

function list() {
  return load().accounts.map(toPublic);
}

/**
 * 账号在界面上该显示的名字。**优先级：用户填的名字 > 上游昵称 > 占位名**。
 *
 * 关键是把 `create()` 自动生成的占位名「账号 N」识别出来并跳过——它只是
 * 为了「name 非空」而写的，不代表用户真的想叫这个账号。不跳过的话，
 * 手动粘贴添加（没填名字）的账号会永久显示「账号 1」，即使上游返回了
 * 「张三」也不会被用上。
 *
 * 只匹配 `账号 <数字>` 这一种形态（含全角空格），不做模糊匹配——
 * 用户真想起名叫「账号 1」时不该被我们覆盖掉。
 */
function displayName(a) {
  if (!a) return '';
  const name = String(a.name || '').trim();
  const isPlaceholder = /^账号\s*\d+$/.test(name);
  if (name && !isPlaceholder) return name;
  const nick = String(a.nickname || '').trim();
  if (nick) return nick;
  return name || `账号 ${a.id}`;
}

/**
 * 取单个账号（**对外形状**，已解析显示名）。
 *
 * 需要**原始记录**（拿去改盘、读 cookie）时用 `getRaw()`——两者不要混用：
 * toPublic 会把 name 换成显示名、把 cookie 抹掉，拿它回写会污染数据。
 */
function get(id) {
  return toPublic(getRaw(id));
}

/** 原始账号记录（含 cookie）。仅供内部改盘使用，不出接口 */
function getRaw(id) {
  return load().accounts.find((a) => a.id === Number(id)) || null;
}

/**
 * 账号出站代理字段（施工包 E）：空串=继承全局默认（DUMATE_PROXY /
 * setGlobalProxy），非空=按账号覆盖。校验与归一化收敛在 proxy-agent.js，
 * 保存时就暴露配置错误，而不是等请求打出去才发现。
 */
function normalizeProxyField(v) {
  if (v === undefined || v === null || v === '') return '';
  return normalizeProxyUrl(String(v));
}

function create(opts = {}) {
  // 跨进程互斥（filelock.js）：签到/积分回写（管理端）与网关网页链路并发改
  // 同一个文件，无锁 RMW 会互相覆盖。锁内先失效缓存再重读。
  return filelock.withLock(filePath(), () => {
    cache = { mtime: -1, data: null };
    const data = load();
    const cookie = normalizeCookie(opts.cookie);
    if (!cookie) throw new Error('cookie 不能为空');
    const sum = cookieSummary(cookie);
    if (!sum.has_bduss) {
      // BDUSS 是百度登录态的核心字段，没有它调任何接口都会 401。
      // 与其存下来到调用时才失败，不如现在就说清缺什么。
      throw new Error('cookie 里没有 BDUSS，请确认复制的是完整 Cookie（需包含 BDUSS）');
    }

    // 同一个 BDUSS 重复添加没有意义，会变成两个账号各自签到——但签到本身
    // 按账号去重，所以后果是列表里出现两条一样的记录，容易被误读成两个账号。
    // 2026-12-17 P1-2：判重优先 uid（bceAccountId / cookie bce-login-accountid），
    // 没有 uid 可判才退回 BDUSS 尾（findDuplicate 单一实现）。
    const dup = findDuplicate(cookie, data.accounts, opts.uid);
    if (dup) throw new Error(`该账号已存在（${dup.name}）`);

    const id = data.accounts.reduce((m, a) => Math.max(m, a.id || 0), 0) + 1;
    const now = Date.now();
    const account = {
      id,
      name: String(opts.name || '').trim() || `账号 ${id}`,
      cookie,
      created_at: now,
      updated_at: now,
      enabled: opts.enabled !== false,
      proxy: normalizeProxyField(opts.proxy),
      // 上游返回的身份信息，首次调接口后回填；cookie 自带 bce-login-accountid
      // 或调用方显式给了 uid（桌面多 profile 导入）时先落下来，判重与展示即用。
      uid: String(opts.uid || sum.account_id || '').trim(),
      nickname: '',
      last_login_ok_at: null,
      last_error: '',
      // 签到状态
      checkin: {
        last_at: null,
        last_result: '',
        total_times: null,
        sign_in_days: [],
        month_points: null,
      },
      // 抽奖状态
      lottery: {
        remaining: null,
        last_at: null,
        last_result: '',
        my_prizes: [],
      },
      // 积分缓存
      points: null,
      points_at: null,
    };
    data.accounts.push(account);
    save(data);
    return toPublic(account);
  });
}

function update(id, patch = {}) {
  return filelock.withLock(filePath(), () => {
    cache = { mtime: -1, data: null };
    const data = load();
    const a = data.accounts.find((x) => x.id === Number(id));
    if (!a) return null;
    if (patch.name !== undefined) a.name = String(patch.name).trim() || a.name;
    if (patch.enabled !== undefined) a.enabled = !!patch.enabled;
    if (patch.proxy !== undefined) a.proxy = normalizeProxyField(patch.proxy);
    if (patch.cookie !== undefined) {
      const c = normalizeCookie(patch.cookie);
      const sum = cookieSummary(c);
      if (!sum.has_bduss) throw new Error('cookie 里没有 BDUSS');
      // 防串号（P1-2）：已有账号身份（uid 或旧 cookie 的 bce-login-accountid）
      // 与这份新 cookie 的身份都能读到时，二者必须一致——不一致说明拿的是
      // 另一个账号的 cookie，覆盖下去会把 A 的凭证写进 B 的记录。
      const oldIdent = accountIdentity(a);
      // 旧 cookie 自带的 bce-login-accountid 是权威身份；没有时才看记录上的 uid
      const oldUid = oldIdent.account_id || oldIdent.uid;
      if (oldUid && sum.account_id && oldUid !== sum.account_id) {
        throw new Error(`cookie 属于另一个账号（uid=${sum.account_id}，本账号 uid=${oldUid}），已拒绝覆盖以防串号`);
      }
      const dup = findDuplicate(c, data.accounts.filter((x) => x.id !== a.id));
      if (dup) throw new Error(`该账号已存在（${dup.name}）`);
      a.cookie = c;
      if (!a.uid && sum.account_id) a.uid = sum.account_id;
    }
    a.updated_at = Date.now();
    save(data);
    return toPublic(a);
  });
}

// 内部使用：直接改账号记录（签到结果、积分缓存等），不回显 cookie
function patchInternal(id, patch = {}) {
  return filelock.withLock(filePath(), () => {
    cache = { mtime: -1, data: null };
    const data = load();
    const a = data.accounts.find((x) => x.id === Number(id));
    if (!a) return null;
    Object.assign(a, patch);
    a.updated_at = Date.now();
    save(data);
    return a;
  });
}

function remove(id) {
  return filelock.withLock(filePath(), () => {
    cache = { mtime: -1, data: null };
    const data = load();
    const before = data.accounts.length;
    data.accounts = data.accounts.filter((x) => x.id !== Number(id));
    if (data.accounts.length === before) return false;
    save(data);
    return true;
  });
}

// 每账号虚拟设备 ID（2026-12-17 P1-1）：首次在文件锁内生成并落盘，之后稳定复用。
// 生成算法在 client-shape.js（HMAC-SHA256）；这里只负责持锁读写，避免并发首用
// 各写一份不同设备（写盘沿用 web-accounts.json 的 0600 + 原子替换）。
function ensureDeviceId(id) {
  const DEVICE_RE = /^1\|windows\.[0-9a-f]{64}$/;
  return filelock.withLock(filePath(), () => {
    cache = { mtime: -1, data: null };
    const data = load();
    const a = data.accounts.find((x) => x.id === Number(id));
    if (!a) return '';
    if (DEVICE_RE.test(String(a.deviceId || ''))) return a.deviceId;
    const derived = require('./client-shape').deriveDeviceIdFromGuid(crypto.randomUUID());
    a.deviceId = derived;
    a.updated_at = Date.now();
    save(data);
    return derived;
  });
}

module.exports = {
  filePath,
  load,
  save,
  list,
  get,
  getRaw,
  toPublic,
  create,
  update,
  patchInternal,
  remove,
  ensureDeviceId,
  parseCookie,
  cookieSummary,
  normalizeCookie,
  accountIdentity,
  findDuplicate,
  displayName,
};
