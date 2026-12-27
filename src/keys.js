// src/keys.js - API Key 存储与校验（网关与管理端共用）
//
// 两个进程都要用它：网关在每个请求上校验，管理端增删查改。所以它和
// modelmap.js 一样按 mtime 失效重读，改完 key 不需要重启网关。
//
// 只存 token 的 sha256，不存明文——data/ 目录一旦被复制走，明文 key 等于
// 直接可用，而哈希只能被验证、不能被还原。明文仅在创建那一次返回给用户。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const filelock = require('./filelock');
const fileperm = require('./fileperm');

const DATA_DIR = process.env.DUMATE_ADMIN_DATA || path.resolve(__dirname, '..', 'data');
const FILE = 'keys.json';
const PREFIX = 'dmk_';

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
  let raw;
  try { raw = JSON.parse(fs.readFileSync(filePath(), 'utf8')); }
  catch (e) { raw = null; }
  const data = { keys: Array.isArray(raw && raw.keys) ? raw.keys : [] };
  cache = { mtime, data };
  return data;
}

function save(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const target = filePath();
  const tmp = `${target}.tmp`;
  // 权限收紧（fileperm.js）：key 哈希与名单不属于公开数据，POSIX 创建即
  // 0600，Windows 收紧目录 ACL（每进程一次）
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fileperm.harden(tmp);
  filelock.renameAtomic(tmp, target);
  cache = { mtime: mtimeOf(), data };
  return data;
}

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

function generateToken() {
  // 32 字节随机，base64url 后约 43 字符。熵足够，且不含需要转义的字符
  return PREFIX + crypto.randomBytes(32).toString('base64url');
}

// ---- CIDR 匹配 ----
// 只实现 IPv4；IPv6 字面量按整串精确比对。返回 false 表示不匹配，
// 非法条目同样返回 false —— 这是 fail-closed：写错一个 CIDR 会让这把 key
// 对**所有**来源都拒绝，而不是意外放行所有人。
function ipToInt(ip) {
  const parts = String(ip).trim().split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = parseInt(p, 10);
    if (v > 255) return null;
    n = (n * 256) + v;
  }
  return n >>> 0;
}

function ipMatches(ip, entry) {
  const e = String(entry || '').trim();
  if (!e) return false;
  if (e === '*') return true;

  if (e.includes('/')) {
    const [net, bitsRaw] = e.split('/');
    const bits = parseInt(bitsRaw, 10);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    const a = ipToInt(ip);
    const b = ipToInt(net);
    if (a === null || b === null) return false;
    if (bits === 0) return true;
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return (a & mask) === (b & mask);
  }

  return String(ip).trim() === e;
}

function validateCIDR(entry) {
  const e = String(entry || '').trim();
  if (!e || e === '*') return { ok: true };
  if (e.includes('/')) {
    const [net, bitsRaw] = e.split('/');
    const bits = parseInt(bitsRaw, 10);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) {
      return { ok: false, reason: `${e}：掩码必须是 0-32 的整数` };
    }
    if (ipToInt(net) === null) {
      return { ok: false, reason: `${e}：网络地址不是合法的 IPv4` };
    }
    return { ok: true };
  }
  if (e.includes(':')) return { ok: true };   // IPv6 字面量，整串比对
  if (ipToInt(e) === null) {
    return { ok: false, reason: `${e}：请写成单个 IP（1.2.3.4）或 CIDR（10.0.0.0/8）` };
  }
  return { ok: true };
}

function normalizeList(items) {
  if (!Array.isArray(items)) return [];
  return items.map((s) => String(s).trim()).filter(Boolean);
}

// 通道绑定。'' / null = 不限通道（兼容已有 key：网关按模型名前缀分流，
// 不按 key 分流）。设成具体通道后，这把 key 只能调该通道的模型。
// 五条通道：dumate（本地转发）、qwenwork（直连）、traework（直连，凭证自持）、
// qoder（直连，纯本地签名）、workbuddy（直连，双区域）
const { CHANNELS, normalize, regionsOf } = require('./channels');
function normalizeChannel(v) {
  return normalize(v);
}

// 区域维度（2026-11-01）：'' = 不限 / 'cn' = 仅国内账号 / 'intl' = 仅国际账号。
// 只对有国际版的通道有意义——qoder（global 端点）、traework（2026-11-03 国际版
// 已接入）、workbuddy（双区域）；dumate 与 qwenwork 是纯国内产品（上游连国际
// 端点都没有），intl key 打它们在 validate 就拒，不进运行时。
// 「哪些通道是纯国内」从 channels.def.json 的 regions 声明读（批次二十二）：
// regionsOf(ch) 不含 'intl' 即纯国内——能力位是声明不是分支。
const KEY_REGIONS = ['', 'cn', 'intl'];
function normalizeRegionKey(v) {
  const s = String(v || '').trim().toLowerCase();
  return KEY_REGIONS.includes(s) ? s : '';
}
/** 没有国际版的通道（区域恒为国内）。由 regions 声明派生，不再手写清单 */
const CN_ONLY_CHANNELS = new Set(CHANNELS.filter((ch) => !regionsOf(ch).includes('intl')));

// ---- 校验 ----
// 返回 { ok } 或 { ok:false, reason }。reason 直接面向使用者，
// 所以要说清是哪一条规则挡住的，而不是笼统的「无效」。
/**
 * 模型白名单匹配（2026-11-08，TRAE 调研 P0-2 的增量）。
 *
 * 旧口径是精确字符串相等；上游模型名带版本后缀（`Gemini-*`）时，配一条
 * 白名单就要穷举所有版本。这里支持 fnmatch 风格的 `*` / `?`，大小写不敏感
 * ——**没有通配符时仍是精确匹配**，旧 key 的行为逐字节不变。
 *
 * 只把 `*` / `?` 当元字符，其余正则符号一律转义：白名单是模型名，不是正则；
 * 不转义的话 `gpt-4o+` 会变成「一个或多个 o」这种没人预期的结果。
 */
function globToRegExp(pattern) {
  let out = '^';
  for (const ch of String(pattern)) {
    if (ch === '*') out += '.*';
    else if (ch === '?') out += '.';
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${out}$`, 'i');
}

function modelMatches(patterns, model) {
  const name = String(model || '');
  return (patterns || []).some((p) => {
    const s = String(p || '');
    if (!s) return false;
    if (!/[*?]/.test(s)) return s.toLowerCase() === name.toLowerCase();
    return globToRegExp(s).test(name);
  });
}

/**
 * 校验入口。
 *
 * @param {object} key  resolve() 出来的 key（env 兜底 key 是合成对象）
 * @param {string} ip   客户端 IP
 * @param {string|null} model  请求的模型名（可为空）
 * @param {string} channel     请求归属通道（可为空）
 * @param {{quotaExempt?:boolean}} [opts]  P2-1：**只读自查路径豁免每日配额**。
 *        `GET /v1/usage` 是「我被限流了吗、还剩多少」的唯一自助入口，如果不豁免：
 *          1. 已经超限的 key 会被自己的 429 挡在门外——最需要它的人用不了它；
 *          2. 每查一次还占一发配额，越查越紧，端点自我拆台。
 *        豁免只跳过配额这一条规则（判定与计数都不做），其余规则照旧。
 *        **只对只读端点开放**，数据面必须继续计数。
 */
/**
 * 单目标的 Key 约束判据（P8-A，路由组 / 发现 / 重试共用）。
 * 只管 channel / model_allowlist / region 三条「能不能走这个目标」，
 * 不查启用/过期/IP/配额——那些是 validate 的职责。返回原因串，'' = 放行。
 */
function keyTargetReason(key, target) {
  if (!key) return '';
  const t = target || {};
  const models = normalizeList(key.model_allowlist);
  if (models.length && t.model && !modelMatches(models, t.model)) return 'model_not_allowed';
  if (key.channel && t.channel && key.channel !== t.channel) return 'channel_not_allowed';
  if (key.region && t.channel) {
    if (key.region === 'intl' && CN_ONLY_CHANNELS.has(t.channel)) return 'region_not_available';
  }
  return '';
}

function keyAllowsTarget(key, target) {
  return keyTargetReason(key, target) === '';
}

/**
 * 多目标（路由组成员）聚合判据：任一目标三规则全过 → 放行；
 * 全被挡时给出最可解释的原因（同通道成员失败时优先报它的 model/region 原因，
 * 否则报 channel_not_allowed）。
 */
function keyTargetsReason(key, targets) {
  if (!key) return '';
  const list = (Array.isArray(targets) ? targets : []).filter(Boolean);
  if (!list.length) return '';
  for (const t of list) if (keyTargetReason(key, t) === '') return '';
  if (key.channel) {
    const same = list.filter((t) => t.channel === key.channel);
    if (!same.length) return 'channel_not_allowed';
    const m = same.find((t) => keyTargetReason(key, t) === 'model_not_allowed');
    if (m) return 'model_not_allowed';
    return keyTargetReason(key, same[0]) || 'channel_not_allowed';
  }
  const m = list.find((t) => keyTargetReason(key, t) === 'model_not_allowed');
  if (m) return 'model_not_allowed';
  const reg = list.find((t) => keyTargetReason(key, t) === 'region_not_available');
  return reg ? 'region_not_available' : '';
}

/**
 * 过期时间归一（P8-D）：null/'' → null；有限正数（number 或纯数字串）→ 毫秒；
 * 可解析日期串（ISO）→ Date.parse 毫秒；其余抛错（管理端入口回 400）。
 * 旧实现直接比较 Date.now() > "2020-01-01..."（恒 false），过期形同虚设。
 */
function normalizeExpiresAt(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) throw new Error('expires_at 必须是毫秒时间戳或可解析的日期');
    return Math.floor(v);
  }
  const s = String(v).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
    throw new Error('expires_at 必须是毫秒时间戳或可解析的日期');
  }
  const t = Date.parse(s);
  if (Number.isFinite(t) && t > 0) return t;
  throw new Error('expires_at 必须是毫秒时间戳或可解析的日期');
}

/** 是否已过期（同一解析口径）；存量非法值 fail-closed 视为过期，不静默永不过期 */
function isExpired(key, now = Date.now()) {
  if (!key || key.expires_at === null || key.expires_at === undefined || key.expires_at === '') return false;
  let ms;
  try { ms = normalizeExpiresAt(key.expires_at); } catch (e) { return true; }
  if (ms == null) return false;
  return now > ms;
}

function validate(key, ip, model, channel, opts = {}) {
  if (!key) return { ok: false, reason: 'unknown_key' };
  if (key.enabled === false) return { ok: false, reason: 'disabled' };

  if (isExpired(key)) {
    return { ok: false, reason: 'expired' };
  }

  const allow = normalizeList(key.ip_allowlist);
  if (allow.length && !allow.some((e) => ipMatches(ip, e))) {
    return { ok: false, reason: 'ip_not_allowed' };
  }

  // 路由组（P8-A）：组名本身不是上游模型名，模型/通道/区域三条要对
  // 「组成员目标集合」联合判定（任一成员全过即放行），否则 dumate key
  // 走含 qwen 成员的组会绕过通道绑定，qoder key 走 qoder 成员的组会被误杀。
  const targets = Array.isArray(opts.targets) && opts.targets.length ? opts.targets : null;
  if (targets) {
    const reason = keyTargetsReason(key, targets);
    if (reason) return { ok: false, reason };
  } else {
    const models = normalizeList(key.model_allowlist);
    if (models.length && model && !modelMatches(models, model)) {
      return { ok: false, reason: 'model_not_allowed' };
    }

    // 通道绑定：设了就只允许走这条通道。不传 channel 时跳过（调用方没做
    // 通道判定的老路径不该因此被拒）。
    if (key.channel && channel && key.channel !== channel) {
      return { ok: false, reason: 'channel_not_allowed' };
    }
  }

  // 账号白名单（2026-11-08，调研 P1-4）：account_allowlist 存**账号 id**
  // （字符串，跨通道就用 `通道:id` 前缀形式）。语义是「这把 key 只能调度这些
  // 账号」——比通道绑定更细的一层。判定放在**选号处**而不是这里：鉴权阶段
  // 还不知道最终会选中哪个账号（池轮询 / 粘性 / FEFO 都可能改变结果），
  // 在这里判只能判「有没有配」，判不出「选中的那个在不在名单里」。
  // 这里只做形状校验的兜底（配了空数组等于不限，与 model_allowlist 同口径）。

  // 区域绑定：intl key 打纯国内通道直接拒（上游连国际端点都不存在，
  // 放进运行时只会变成「没有可用账号」这种无信息量报错）。cn key 打
  // 国内通道天然通过；qoder/traework 的账号级过滤在 send 里做——
  // 请求的模型名不编码区域（qoder/xxx 两个区的账号都能接），区域约束
  // 只能落在账号池选择上。channel 未知时跳过（与通道绑定同一口径）。
  if (!targets && key.region && channel) {
    if (key.region === 'intl' && CN_ONLY_CHANNELS.has(channel)) {
      return { ok: false, reason: 'region_not_available' };
    }
  }

  // 子 Key（2026-11-08，调研 P2-8）：parent_id 指向主 Key。父 Key 被删除 /
  // 停用 / 过期时，子 Key 一并失效（吊销级联）——否则「吊销父 Key」不生效，
  // 发出去的子 Key 成了脱缰凭证。只允许两级（父不能再有 parent），杜绝环。
  let parentKey = null;
  if (key.parent_id) {
    parentKey = load().keys.find((x) => x.id === Number(key.parent_id)) || null;
    if (!parentKey || parentKey.enabled === false || isExpired(parentKey)) {
      return { ok: false, reason: 'parent_revoked' };
    }
  }

  // 每日配额（2026-11-07 清单项 9）：daily_limit = { requests?, tokens? }，
  // 0/缺省 = 不限。token 判定用「已累计」——本请求尚未计入，超限挡在下一发；
  // 请求数在本函数内即时 +1。429 的重置时刻（本地零点）由 key-quota 给出，
  // reason=quota_exceeded 的 429 化在网关侧统一处理。
  //
  // 子 Key 的家庭配额（2026-11-08）：子 Key 的消耗同时计入父 Key 的计数器，
  // 所以「父 Key 的每日限额」是全家共享的上限，子 Key 自己的 daily_limit
  // 是额外收紧——两道上限都要满足。父 Key 自己直接使用时也占用同一个桶，
  // 语义就是「父 Key 这一份额度，无论被多少子 Key 瓜分」。
  const childLim = hasLimits(key.daily_limit) ? key.daily_limit : null;
  const parentLim = parentKey && hasLimits(parentKey.daily_limit) ? parentKey.daily_limit : null;
  if ((childLim || parentLim) && !(opts && opts.quotaExempt)) {
    try {
      const quota = require('./key-quota');
      const v = quota.check(
        key.id,
        childLim || {},
        parentLim ? { familyId: parentKey.id, familyLimits: parentLim } : {},
      );
      if (!v.ok) return { ok: false, reason: 'quota_exceeded', detail: v.detail, reset_at: v.reset_at };
    } catch (e) { /* 配额面故障不拦请求（fail-open）——限流是软限制，不能比上游还脆 */ }
  }

  return { ok: true };
}

/** daily_limit 是否真的设了限制（0/缺省都算「不限」） */
function hasLimits(lim) {
  return !!lim && (Number(lim.requests) > 0 || Number(lim.tokens) > 0);
}

// 从请求头里取 token。兼容各客户端习惯：
// Authorization: Bearer xxx / x-api-key: xxx / api-key: xxx /
// x-goog-api-key: xxx（Gemini SDK 与 Gemini CLI 默认头，P5 批 A 项）
function tokenFromHeaders(headers) {
  const h = headers || {};
  const auth = h.authorization || h.Authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(String(auth).trim());
  if (m) return m[1].trim();
  const x = h['x-api-key'] || h['api-key'] || h['apikey'] || h['x-goog-api-key'];
  if (x) return String(x).trim();
  return '';
}

// 从 URL 查询串取 token：Google 官方 REST 文档与 curl 示例用 `?key=<API_KEY>`。
// 与头不合并：调用处写成 `tokenFromHeaders(...) || tokenFromQuery(...)`，
// 头优先；头给了但无效时不回落 query（避免「坏头 + 好 query」神秘通过）。
// 请求日志只记去 query 的 path（req._logPath），密钥不会进 requests.jsonl。
function tokenFromQuery(url) {
  const s = String(url || '');
  const m = /[?&]key=([^&#]*)/.exec(s);
  if (!m) return '';
  let v = m[1];
  try { v = decodeURIComponent(v); } catch (e) { /* 坏编码按原串 */ }
  return String(v || '').trim();
}

// 常时比较任意明文 token（DUMATE2API_KEY 环境变量兜底鉴权用）。
// 与 resolve 同款套路：先哈希再 timingSafeEqual，避免用响应耗时逐字节猜密钥。
function tokenMatches(token, plain) {
  if (!token || !plain) return false;
  const a = Buffer.from(hash(String(token).trim()), 'hex');
  const b = Buffer.from(hash(String(plain).trim()), 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function resolve(token) {
  if (!token) return null;
  const h = hash(String(token).trim());
  const { keys } = load();
  // 逐条 timingSafeEqual 而不是用 map 查找：哈希比对走常数时间，
  // 避免通过响应耗时逐字节猜 token
  for (const k of keys) {
    const a = Buffer.from(k.hash || '', 'hex');
    const b = Buffer.from(h, 'hex');
    if (a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b)) return k;
  }
  return null;
}

function list() {
  const { keys } = load();
  return keys.map((k) => ({
    ...k,
    // hash 不出接口（校验用），plain 出接口（管理端查看/复制完整 key；
    // 旧 key 没有这个字段，前端按「明文未存」显示）
    hash: undefined,
  }));
}

function create(opts = {}) {
  // 跨进程互斥（filelock.js）：网关/管理端两个进程都会写 keys.json，
  // 无锁 RMW 时后写者会用旧快照覆盖先写者的 key。锁内先失效缓存再重读。
  return filelock.withLock(filePath(), () => {
    cache = { mtime: -1, data: null };
    const { keys } = load();
    const token = generateToken();
    const now = Date.now();
    // 默认名不能按 keys.length 生成：删掉一个再建，长度回到原值就会与现存
    // key 重名，而用量是按名字聚合的，两个 key 的统计会串在一起。
    // 取「当前最大编号 +1」，与现存名字保证不撞。
    let autoName = '';
    if (!String(opts.name || '').trim()) {
      const used = new Set(keys.map((k) => k.name));
      let n = keys.length + 1;
      while (used.has(`key-${n}`)) n++;
      autoName = `key-${n}`;
    }
    const key = {
      id: (keys.reduce((m, k) => Math.max(m, k.id || 0), 0) + 1),
      name: String(opts.name || '').trim() || autoName,
      prefix: token.slice(0, 12),
      hash: hash(token),
      // 明文随 key 一起落盘（2026-11-01 用户要求）：管理端要支持随时查看与
      // 复制完整 key——「明文仅创建时返回一次」的旧策略废除了。明文本就
      // 属于签发方（网关/管理端）自持的凭证，data/ 目录已 gitignore，与
      // web-accounts.json 明文存 cookie 是同一种信任边界。
      // 旧 key 没有 plain 字段：明文在旧策略下从未落盘，无法回填，界面对
      // 这些 key 如实显示「明文未存」。
      plain: token,
      created_at: now,
      expires_at: normalizeExpiresAt(opts.expires_at),
      enabled: opts.enabled !== false,
      ip_allowlist: normalizeList(opts.ip_allowlist),
      model_allowlist: normalizeList(opts.model_allowlist),
      // 通道绑定：留空 = 不限（网关按模型名前缀分流）
      channel: normalizeChannel(opts.channel),
      // 账号白名单（2026-11-08，调研 P1-4）：留空数组 = 不限（与 model_allowlist 同口径）
      account_allowlist: normalizeAccountList(opts.account_allowlist),
      // 区域绑定：留空 = 不限；'cn'/'intl' 只对 qoder/traework 有区分度
      region: normalizeRegionKey(opts.region),
      // 每日配额（2026-11-07）：{ requests?, tokens? }，0/缺省 = 不限
      daily_limit: normalizeDailyLimit(opts.daily_limit),
      // 父 Key（2026-11-08 子 Key）：指向主 Key 的 id；null = 独立 Key。
      // 只支持两级——父 Key 本身不能再是子 Key（否则级联判定要递归，且环
      // 会让吊销语义失效）。
      parent_id: null,
      note: String(opts.note || ''),
    };
    const parentId = normalizeParentId(opts.parent_id);
    if (parentId != null) {
      const parent = keys.find((x) => x.id === parentId);
      if (!parent) throw new Error(`父 Key #${parentId} 不存在`);
      if (parent.parent_id) throw new Error('只支持两级：父 Key 本身不能再是子 Key');
      key.parent_id = parentId;
    }
    keys.push(key);
    save({ keys });
    return { key: { ...key, hash: undefined }, token };
  });
}

/**
 * 首启凭证自举（2026-11-08，调研 P2-9）：网关监听**非回环地址**且一把 key
 * 都没有时，自动签发一把并返回明文，由启动日志打印一次。
 *
 * 为什么只在非回环触发：本机 127.0.0.1 场景用户随时能在管理端点「新建」，
 * 自动生成反而多一把要管理的 key、多一行日志噪音。而一旦端口暴露到局域网，
 * 「空 key 集合」等于所有模型请求 401——用户手里没有任何可用凭证，只能翻
 * 文档。那个时刻，日志里三行可复制的东西是唯一的入口。
 *
 * 判据是监听地址字符串而不是实际可达性：0.0.0.0 与具体网卡都按「已暴露」处理。
 */
function ensureFirstRun(host) {
  const h = String(host || '').trim().toLowerCase();
  // 空串按回环处理：server.js 的 PROXY_HOST 有默认值，空串只可能来自测试
  const local = !h || h === '127.0.0.1' || h === 'localhost'
    || h === '::1' || h === '0:0:0:0:0:0:0:1';
  if (local) return null;
  if (load().keys.length > 0) return null;
  return create({ name: 'first-run', note: '监听非回环地址且无任何 Key 时自动生成' });
}

// daily_limit 白名单清洗：requests/tokens 只认非负整数，0 与缺省都是「不限」。// 单独收敛成函数——create 与 update 共用同一套口径，形状漂移在入口就挡住。
function normalizeDailyLimit(v) {
  if (!v || typeof v !== 'object') return null;
  const out = {};
  for (const k of ['requests', 'tokens']) {
    const n = Number(v[k]);
    if (Number.isInteger(n) && n > 0) out[k] = n;
  }
  return Object.keys(out).length ? out : null;
}

/** 父 Key id 清洗：正整数或 null（0/空串/非法值一律当「无父」） */
function normalizeParentId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * 账号白名单清洗（2026-11-08，调研 P1-4）。
 *
 * 条目形态两种，都原样保留成字符串：
 *   `1`            裸账号 id —— 只在**单通道**语境下有意义（调用方知道是哪条通道）
 *   `workbuddy:1`  带通道前缀 —— 跨通道时用它，避免「id=1」在五条通道里各指一个号
 *
 * **不做数字归一**：账号 id 在各通道都是自增数字，但存成字符串才能与
 * `channelPool.uidOf()` 的键位（`通道:id`）直接比对。空数组 = 不限（与
 * model_allowlist 同口径，避免「清空名单」变成「一把都调不了」）。
 */
function normalizeAccountList(v) {
  if (!Array.isArray(v)) return [];
  const seen = new Set();
  for (const item of v) {
    const s = String(item == null ? '' : item).trim();
    if (!s) continue;
    seen.add(s);
  }
  return [...seen];
}

/**
 * 某账号是否在这把 key 的账号白名单里。
 * 名单为空 → 全放行（不限）。判定要同时认两种写法：裸 id 与 `通道:id`。
 * @param {object} key
 * @param {string} channel 通道 id（dumate / workbuddy / ...）
 * @param {number|string} accountId 账号 id
 * @returns {boolean}
 */
function accountAllowed(key, channel, accountId) {
  const list = normalizeList(key && key.account_allowlist);
  if (!list.length) return true;
  const id = String(accountId == null ? '' : accountId).trim();
  if (!id) return false;
  const withChannel = channel ? `${channel}:${id}` : '';
  return list.some((entry) => entry === id || (withChannel && entry === withChannel));
}

function update(id, patch = {}) {
  return filelock.withLock(filePath(), () => {
    cache = { mtime: -1, data: null };
    const data = load();
    const k = data.keys.find((x) => x.id === Number(id));
    if (!k) return null;
    if (patch.name !== undefined) k.name = String(patch.name).trim() || k.name;
    if (patch.enabled !== undefined) k.enabled = !!patch.enabled;
    if (patch.expires_at !== undefined) k.expires_at = normalizeExpiresAt(patch.expires_at);
    if (patch.ip_allowlist !== undefined) k.ip_allowlist = normalizeList(patch.ip_allowlist);
    if (patch.model_allowlist !== undefined) k.model_allowlist = normalizeList(patch.model_allowlist);
    if (patch.account_allowlist !== undefined) k.account_allowlist = normalizeAccountList(patch.account_allowlist);
    if (patch.channel !== undefined) k.channel = normalizeChannel(patch.channel);
    if (patch.region !== undefined) k.region = normalizeRegionKey(patch.region);
    if (patch.daily_limit !== undefined) k.daily_limit = normalizeDailyLimit(patch.daily_limit);
    if (patch.parent_id !== undefined) {
      const pid = normalizeParentId(patch.parent_id);
      if (pid != null) {
        if (pid === k.id) throw new Error('不能把 Key 自己设成父 Key');
        const parent = data.keys.find((x) => x.id === pid);
        if (!parent) throw new Error(`父 Key #${pid} 不存在`);
        if (parent.parent_id) throw new Error('只支持两级：父 Key 本身不能再是子 Key');
        // 本 Key 已被别人当父时，再把它设成子会造出三级链
        if (data.keys.some((x) => x.parent_id === k.id)) {
          throw new Error('该 Key 已被其他 Key 引用为父，不能再设成子 Key');
        }
      }
      k.parent_id = pid;
    }
    if (patch.note !== undefined) k.note = String(patch.note);
    save(data);
    return { ...k, hash: undefined };
  });
}

function remove(id) {
  return filelock.withLock(filePath(), () => {
    cache = { mtime: -1, data: null };
    const data = load();
    const before = data.keys.length;
    data.keys = data.keys.filter((x) => x.id !== Number(id));
    if (data.keys.length === before) return false;
    save(data);
    return true;
  });
}

module.exports = {
  PREFIX,
  CHANNELS,
  KEY_REGIONS,
  normalizeRegionKey,
  normalizeExpiresAt,
  isExpired,
  CN_ONLY_CHANNELS,
  filePath,
  load,
  save,
  list,
  create,
  update,
  remove,
  ensureFirstRun,
  resolve,
  validate,
  validateCIDR,
  ipMatches,
  modelMatches,
  globToRegExp,
  normalizeAccountList,
  accountAllowed,
  keyTargetReason,
  keyAllowsTarget,
  keyTargetsReason,
  tokenFromHeaders,
  tokenFromQuery,
  tokenMatches,
  hash,
};
