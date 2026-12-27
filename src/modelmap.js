// src/modelmap.js - 模型映射（单一来源）
//
// 之前模型信息散在三处：anthropic.js 的 MODEL_MAP、server.js 里硬编码的
// /v1/models 列表、以及上游实际接受的 ID。三者会各自漂移——实测上游只接受
// model-text / model-artifact-validate / glm-5，而映射表里的 claude-* 与
// gpt-* 全靠 mapModel 兜底转成 model-text 才能用，界面却把它们当成独立模型
// 列出来。
//
// 这里把它收敛成一份可编辑配置，落 data/model-map.json。网关进程与管理端是
// 两个进程，所以读盘按 mtime 失效而不是只在启动时读一次——否则管理端改完
// 必须重启网关才生效，界面无法解释。
const fs = require('fs');
const filelock = require('./filelock');
const path = require('path');

const DATA_DIR = process.env.DUMATE_ADMIN_DATA || path.resolve(__dirname, '..', 'data');
const FILE = 'model-map.json';

// 与改造前 MODEL_MAP 完全一致的默认值：升级不改变既有行为
const DEFAULT_ALIASES = {
  'claude-3-5-sonnet-20241022': 'model-text',
  'claude-3-5-sonnet-latest': 'model-text',
  'claude-3-5-haiku-20241022': 'model-text',
  'claude-3-5-haiku-latest': 'model-text',
  'claude-sonnet-4-20250514': 'model-text',
  'claude-opus-4-20250514': 'model-text',
  'claude-3-opus-20240229': 'model-text',
  'claude-3-haiku-20240307': 'model-text',
  'model-text': 'model-text',
  'model-artifact-validate': 'model-artifact-validate',
  // glm-5 上游直接接受（实测 200），但原表没收录它，于是被兜底转成
  // model-text —— 一个可用模型就这样被静默丢弃了。补上自身映射。
  'glm-5': 'glm-5',
  'gpt-4o': 'model-text',
  'gpt-4o-mini': 'model-text',
  'gpt-4': 'model-text',
  'gpt-4-turbo': 'model-text',
  'o1': 'model-text',
  'o1-mini': 'model-text',
  'o3': 'model-text',
  'o3-mini': 'model-text',
  'gpt-5': 'model-text',
};

// 上游真正认识的 ID。其余名字必须经别名映射后才能用。
const DEFAULT_UPSTREAM = ['model-text', 'model-artifact-validate', 'glm-5'];

// 云端网关（dumate-svc /gateway/apis/v1，fallback-web 本地回落链路在用）接受的模型名。
// **2026-11-06 真机实测定案**（test/probe-dumate-cloud-models.js，个人版账号）：
// 这 6 个路由名全部 200，而社区对外别名（deepseek-v4.1 / kimi-k3.1-pro /
// glm-5.3 / qwen-3.8-flash）与本地后端真名（deepseek-v4.1-flash-low-latency /
// glm-5.2）一律 404——个人版与企业租户同一套路由名。**不要把这份表混进
// upstream_models**：本地 8980 后端只认上面三个名字，混进去会让本地链路
// 把 kimi-k31 之类的名字原样透传给 8980 吃 404。
const DEFAULT_CLOUD_UPSTREAM = [
  'model-text',
  'kimi-k31',
  'glm-53',
  'glm-53-flash',
  'deepseek-v4-pro',
  'deepseek-v41-flash',
  'qwen38-flash',
];

// 本地上游名 → 云端路由名（仅 fallback-web 回落时用）。唯一有实测身份依据的
// 映射：本地 `glm-5` 实跑 glm-5.2（X-Dumate-Gw-Realmodel），云端最接近的智谱
// 档是 `glm-53`（实跑 glm-5.3）——**同系换代代偿**，不是同模型；回落本来就是
// 「本地挂了用云端凑」。model-text 两边同名同后端，无需映射；
// model-artifact-validate 在云端没有对应物，**刻意不映射**——404 如实失败，
// 不把它悄悄变成一次普通聊天。
//
// 2026-12-17 P1-3：收进社区常见的点号/旧代写法（用户会写、上游原名 404，
// 见 ThedoRap/free-riding-agent 别名表）——映射到云端真实路由名，而不是
// 静默兜底成 model-text（那会让用户以为在跑某个模型，实际换成了另一个）。
// 权威来源仍是云端的 7 个路由名（见上 DEFAULT_CLOUD_UPSTREAM）。
const DEFAULT_CLOUD_ALIASES = {
  'glm-5': 'glm-53',
  'glm-5.3': 'glm-53',
  'glm-5.3-flash': 'glm-53-flash',
  'deepseek-v4.1': 'deepseek-v4-pro',
  'deepseek-v4.1-pro': 'deepseek-v4-pro',
  'deepseek-v4.1-flash': 'deepseek-v41-flash',
  'kimi-k3.1-pro': 'kimi-k31',
  'kimi-k3.1': 'kimi-k31',
  'qwen-3.8-flash': 'qwen38-flash',
  'qwen3.8-flash': 'qwen38-flash',
};

// /v1/models 对外暴露的条目。
//
// **只列上游真实模型**（2026-10-21）：`claude-3-5-sonnet-20241022` / `gpt-4o`
// 不是上游模型，只是客户端协议名——网关会经别名把它们转到 model-text。
// 列在模型列表里会让客户端以为它们是独立模型（cc-switch 里会单独显示成
// dumate-proxy 一组）。别名映射本身保留（aliases 不动），所以客户端仍可
// 传这些名字，只是不再出现在「可选模型」清单里。
const DEFAULT_EXPOSED = [
  'model-text',
  'model-artifact-validate',
  'glm-5',
];

// 「同一后端」的模型名（2026-11-15）。用途：管理端模型信息表**合并显示**——
// 用户明确要求「模型显示不要重复」：`model-text` / `deepseek-v41-flash` /
// `dm-auto-model/text.L0` / `mm.L0` 四个名字跑的是同一个
// `deepseek-v4.1-flash-low-latency`，列四行等于同一份价格写四遍。
//
// 只收**有两份证据**的映射，不猜：
//   ① `DUMATE_REAL` 的 real 字段（`X-Dumate-Gw-Realmodel` 真机回传）；
//   ② `MODEL_NAMES` 的人工标注里点明明说「同后端」的条目。
// 不在表里的名字 backend 就是它自己——宁可少合并，也不要把两个不同后端
// 合成一行（那会让用户以为换个名字不加钱）。
const BACKEND_OF = {
  // —— 实测同价，确认同后端（2026-11-15 全量倍率，四个名字都是 2.02 积分/千out）——
  'model-text': 'deepseek-v4.1-flash-low-latency',
  'deepseek-v41-flash': 'deepseek-v4.1-flash-low-latency',
  'dm-auto-model/text.L0': 'deepseek-v4.1-flash-low-latency',
  'dm-auto-model/mm.L0': 'deepseek-v4.1-flash-low-latency',
  // —— 只有 Realmodel 证据、没测过价的映射 ——
  'glm-5': 'glm-5.2',
  // —— 自动档 L1/L2 **不合并**（实测价格差得远，见下）——
  //   dm-auto-model/text.L1  10.0387  vs kimi-k3           6.2295
  //   dm-auto-model/text.L2   3.0630  vs qwen3.8-max       1.9038
  //   dm-auto-model/mm.L2     2.0000  vs qwen3.8-max       1.9038
  // 早先按 MODEL_NAMES 的标注把 L1→kimi-k3、L2→qwen3.8-max 当成同后端，
  // 2026-11-15 全量实测**推翻**了它：自动档有额外溢价（L1 比自跑 kimi-k3 贵 61%）。
  // 合并会让人以为「用自动档不加钱」，正好反了。所以自动档各自独立成行，
  // 名字里保留「（自动档 L1）」的标注说明它是什么。
};

/** 某名字实际落在哪个后端；未登记时返回自身（剥 [1M]） */
function backendOf(name) {
  const base = String(name || '').replace(/\[1M\]$/i, '').trim();
  return BACKEND_OF[base] || base;
}

// 本仓**实测过**的模型名（`/v1/models` 的 verified 标记与告警白名单用）。
// 两类证据分开记，别合并成一句「已支持」：
//   - 本地 8980 链路：DEFAULT_UPSTREAM 三个（2026-10-21 探测，2026-11-06 复核）
//   - 云端网关链路：DEFAULT_CLOUD_UPSTREAM 七个路由名（2026-11-06 真机全 200）
// 桌面端模型清单（dumate-catalog）里另外 10 个**没有被任何链路实测过**——
// 它们仍是候选集，进 /v1/models 时标 verified:false。
const VERIFIED_MODELS = new Set([...DEFAULT_UPSTREAM, ...DEFAULT_CLOUD_UPSTREAM]);

const DEFAULTS = {
  aliases: DEFAULT_ALIASES,
  upstream_models: DEFAULT_UPSTREAM,
  exposed: DEFAULT_EXPOSED,
  cloud_upstream: DEFAULT_CLOUD_UPSTREAM,
  cloud_aliases: DEFAULT_CLOUD_ALIASES,
  fallback: 'model-text',
};

let cache = { at: 0, mtime: 0, data: null };

function filePath() {
  return path.join(DATA_DIR, FILE);
}

function readDisk() {
  try {
    return JSON.parse(fs.readFileSync(filePath(), 'utf8'));
  } catch (e) {
    return null;
  }
}

function mtimeOf() {
  try { return fs.statSync(filePath()).mtimeMs; } catch (e) { return 0; }
}

// 规范化。关键点：**文件存在时 aliases 就是文件里的内容**，不再把默认表
// 合回去。原先每次 load 都 `{...DEFAULT_ALIASES, ...aliases}`，导致界面上
// 删掉一个默认别名后它又冒出来——删除永远无效，用户没有任何办法解除映射。
// 默认表只在「文件不存在」时作为初始值。
function normalize(raw) {
  const r = raw && typeof raw === 'object' ? raw : null;
  const hasAliases = r && r.aliases && typeof r.aliases === 'object' && !Array.isArray(r.aliases);
  const hasCloudAliases = r && r.cloud_aliases && typeof r.cloud_aliases === 'object' && !Array.isArray(r.cloud_aliases);
  return {
    aliases: hasAliases ? { ...r.aliases } : { ...DEFAULT_ALIASES },
    upstream_models: r && Array.isArray(r.upstream_models) && r.upstream_models.length
      ? r.upstream_models.map(String)
      : DEFAULT_UPSTREAM.slice(),
    exposed: r && Array.isArray(r.exposed) && r.exposed.length
      ? r.exposed.map(String)
      : DEFAULT_EXPOSED.slice(),
    cloud_upstream: r && Array.isArray(r.cloud_upstream) && r.cloud_upstream.length
      ? r.cloud_upstream.map(String)
      : DEFAULT_CLOUD_UPSTREAM.slice(),
    // cloud_aliases 与 aliases 不同：内置点号/旧代别名随版本新增时，存量配置
    // 文件里没有这些键也要生效（否则升级后老用户拿不到新别名）；文件里的键
    // 覆盖默认值。
    cloud_aliases: { ...DEFAULT_CLOUD_ALIASES, ...(hasCloudAliases ? r.cloud_aliases : {}) },
    fallback: r && typeof r.fallback === 'string' && r.fallback ? r.fallback : DEFAULTS.fallback,
  };
}

function load() {
  const mtime = mtimeOf();
  if (cache.data && cache.mtime === mtime) return cache.data;
  const data = normalize(readDisk());
  cache = { at: Date.now(), mtime, data };
  return data;
}

function save(patch) {
  const current = load();
  const next = normalize({
    aliases: patch.aliases !== undefined ? patch.aliases : current.aliases,
    upstream_models: patch.upstream_models !== undefined ? patch.upstream_models : current.upstream_models,
    exposed: patch.exposed !== undefined ? patch.exposed : current.exposed,
    cloud_upstream: patch.cloud_upstream !== undefined ? patch.cloud_upstream : current.cloud_upstream,
    cloud_aliases: patch.cloud_aliases !== undefined ? patch.cloud_aliases : current.cloud_aliases,
    fallback: patch.fallback !== undefined ? patch.fallback : current.fallback,
  });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const target = filePath();
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  filelock.renameAtomic(tmp, target);
  cache = { at: Date.now(), mtime: mtimeOf(), data: next };
  return next;
}

function reset() {
  try { fs.unlinkSync(filePath()); } catch (e) { /* 本来就不存在 */ }
  cache = { at: Date.now(), mtime: 0, data: null };
  return load();
}

// Claude Desktop 3p 直连网关只发 claude-* 路由名（cc-switch 直连模式的硬约束：
// direct_inference_model_specs 拒绝非 claude-* 名，真实模型只出现在 label 里）。
// 按 **key 的通道** 把路由名解析成带前缀的网关模型名——一个 profile 配一把
// 通道 key，同样的 claude-sonnet-5 在 qoder key 下落 Qwen3.8-Flash、在搭子
// key 下落 L0。映射表与 cc-switch 四个网关 provider（均指 9080）的 env 档位一一对应。
// key 没绑通道时不解析（返回 null 走原 fallback）——不限通道的 key 配哪个
// profile 都可能，替它选通道等于编造。
const CLAUDE_ROUTES = {
  dumate: {
    sonnet: 'dm-auto-model/text.L0',
    opus: 'dm-auto-model/text.L1',
    haiku: 'model-text',
    fable: 'dm-auto-model/text.L2',
  },
  qwenwork: {
    sonnet: 'qwen/flash',
    opus: 'qwen/pro',
    haiku: 'qwen/flash',
    fable: 'qwen/pro',
  },
  traework: {
    sonnet: 'traework/deepseek-v4.1-flash',
    opus: 'traework/glm-5.3-flash',
    haiku: 'traework/glm-5.3-flash',
    fable: 'traework/kimi-k3.1-pro',
  },
  qoder: {
    sonnet: 'qoder/Qwen3.8-Flash',
    opus: 'qoder/GLM-5.3-Flash',
    haiku: 'qoder/DeepSeek-Flash',
    fable: 'qoder/Qwen3.8-Max',
  },
};

// 旧式名不劫持：claude-3-5-sonnet-20241022（role 前有版本段）与
// claude-sonnet-4-20250514（role 后带 8 位日期串）继续走别名表/fallback，
// 历史行为不变。只认 claude-{role} 后跟短版本号（1-2 位数字，可多段）的
// 新式路由名——Claude Desktop / 新版 Claude Code 的形状。
const CLAUDE_ROUTE_RE = /^claude-(sonnet|opus|haiku|fable)(?:-\d{1,2})*$/i;

/**
 * claude-* 路由名 → 该通道的网关模型名（带通道前缀，router 可直接认领）。
 * 兼容三种写法：anthropic/ 前缀、[1M] 后缀、大小写混合。非路由名或通道
 * 无映射时返回 null，调用方原样放行。
 */
function resolveClaudeRoute(name, channel) {
  if (!name || !channel) return null;
  let s = String(name).trim();
  if (s.toLowerCase().startsWith('anthropic/')) s = s.slice('anthropic/'.length);
  s = s.replace(/\[1M\]$/i, '');
  const m = CLAUDE_ROUTE_RE.exec(s);
  if (!m) return null;
  const table = CLAUDE_ROUTES[channel];
  if (!table) return null;
  return table[m[1].toLowerCase()] || null;
}

/**
 * 入口统一清理（鉴权段与四个协议 handler 的 route 解析之前调用）：
 * claude-* 路由名按通道重写；其余名字只剥 [1M] 标记（Claude Code /
 * Claude Desktop 的「1M 上下文」后缀，qwen/pro[1M] 不剥的话直连通道会
 * 把 'pro[1M]' 当模型名打上游）。返回 null 表示无需改动。
 */
function normalizeIncomingModel(name, channel) {
  if (!name) return null;
  const cl = resolveClaudeRoute(name, channel);
  if (cl) return cl;
  const s = String(name);
  return /\[1M\]$/i.test(s) ? s.replace(/\[1M\]$/i, '') : null;
}

// ---------------- 桌面端模型清单（dumate-catalog，2026-11-15 融合 P0-1） ----------------
//
// 清单本身由 src/dumate-catalog.js 管理（真相源 → 快照 → 包内默认，三级降级）。
// 这里只做三件事：给 mapModel 一份 id 集合（防静默兜底）、给 /v1/models 一份
// 可暴露条目、给界面一份 verified 判据。**不缓存**——catalog 自己按 mtime 失效，
// 多一层缓存只会让「改了客户端配置但网关没反应」。

let _catalogWarned = false;

function catalogEntry() {
  try {
    return require('./dumate-catalog').load();
  } catch (e) {
    if (!_catalogWarned) {
      _catalogWarned = true;
      // 只报一次：清单坏了不该每条请求刷一行日志
      console.warn(`[modelmap] 模型清单不可用（${e.message}），模型面回落到别名表`);
    }
    return { models: {}, source: 'none', asOf: '' };
  }
}

/** 清单里的 id 集合（mapModel 直传判据） */
function catalogModels() {
  return new Set(Object.keys(catalogEntry().models));
}

/**
 * 云端链路的「已知客户端路由名」并集。
 *
 * 本机桌面客户端的清单会随版本增删（2026-12-17 云端目录同步后从 36 缩到 21，
 * 本机新版 opencode.json 又只剩 18），而包内默认清单（33 条）与
 * data/dumate-catalog.json 快照记着更全的历史实测集合。
 * toCloudModel 用这个并集做「客户端自己会在云端网关上用的名字」，
 * 避免装了新版客户端反而把 kimi-k3 之类仍可用的名字静默兜底成 model-text。
 * 只影响云端名空间归一，不改变 /v1/models 的暴露清单与 mapModel 的判据。
 */
let _cloudCatalogSet = null;
function cloudCatalogModels() {
  if (_cloudCatalogSet) return _cloudCatalogSet;
  const ids = new Set(catalogModels());
  for (const p of [
    path.join(__dirname, 'dumate-catalog.default.json'),
    path.join(DATA_DIR, 'dumate-catalog.json'),
  ]) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (j && j.models && typeof j.models === 'object') {
        for (const k of Object.keys(j.models)) ids.add(k);
      }
    } catch (e) { /* 缺文件/损坏就跳过，不影响当前清单 */ }
  }
  _cloudCatalogSet = ids;
  return ids;
}

/**
 * 清单条目是否允许出现在对外模型面（/v1/models 与管理端模型信息表）。
 * `DUMATE_EXPOSE_CATALOG=0` 回到「只列 exposed」的老行为——两处必须用
 * 同一个判据，否则会出现「/v1/models 不列、管理端却显示 20 行直传」。
 */
function catalogExposeEnabled() {
  return String(process.env.DUMATE_EXPOSE_CATALOG || '') !== '0';
}

/** 该名字是否有实测依据（本地或云端链路）；清单里的候选反之 */
function isVerifiedModel(id) {
  return VERIFIED_MODELS.has(String(id || '').replace(/\[1M\]$/i, ''));
}

/**
 * /v1/models 需要**额外**暴露的清单条目（不含 exposed 里已有的）。
 * `DUMATE_EXPOSE_CATALOG=0` 关闭（回到只有 exposed 三条的老行为）。
 * 返回 [{ id, meta, verified }]，顺序按 id 字典序，避免界面抖动。
 */
function catalogExposed() {
  if (!catalogExposeEnabled()) return [];
  const cfg = load();
  const known = new Set(cfg.exposed);
  const cat = catalogEntry();
  return Object.keys(cat.models)
    .filter((id) => !known.has(id))
    .sort()
    .map((id) => ({ id, meta: cat.models[id], verified: isVerifiedModel(id) }));
}

/** 清单来源与版本（管理端展示用；'server' / 'desktop' / 'snapshot' / 'default' / 'none'） */
function catalogStatus() {
  const c = catalogEntry();
  return { source: c.source, asOf: c.asOf, count: Object.keys(c.models).length };
}

// 查不到就回落到 fallback（与改造前一致）。
// opts.catalog=true 时额外认桌面端模型清单里的云端路由名（见函数内注释）。
function mapModel(name, opts) {
  const cfg = load();
  if (!name) return cfg.fallback;
  // [1M] 后缀是「1M 上下文」标记（Claude Code / Claude Desktop 的约定），
  // 不是模型身份的一部分——不剥的话 glm-5[1M] 会静默落 fallback（历史
  // 日志里 200 但实际跑的是 model-text，正是这种静默兜底）。
  const base = String(name).replace(/\[1M\]$/i, '');
  // 上游真名**直接透传**（2026-11-01）：upstream_models 是实测过的、上游接受
  // 的名字，它们不需要别名条目就能用——此前别名表是唯一的允许名单，表里
  // 没有自映射条目的真名会静默落 fallback，逼着配置里躺一堆 glm-5 -> glm-5
  // 的自映射。别名表现在只承担「真正的改名映射」（如 auto-l0 简写）。
  if (cfg.upstream_models.includes(base)) return base;
  // 桌面端模型清单里的名字**按链路**直传（2026-11-15 融合 P0-1）。
  //
  // 为什么必须按链路：清单里的名字是**云端网关路由名**（kimi-k31 / glm-53 …），
  // 本地 8980 后端只认三个（model-text / model-artifact-validate / glm-5）。
  // 在桌面链路直传 = 把 8980 不认识的名字发过去吃 404；而回归守卫
  // （test/unit/cloud-model-map.test.js）明确要求本地链路仍落 fallback。
  // 反过来，网页凭证链路（`DUMATE_SOURCE=web`，**默认**）直接打云端网关，
  // 那 7 个路由名真机 200——这时兜底才是错的：客户端选 kimi-k31 却拿到
  // deepseek 的回答，且响应 200 无从察觉（静默吞模型）。
  //
  // 所以由调用方通过 opts.catalog 声明「本次是云端链路」；不传保持老行为。
  if (opts && opts.catalog && catalogModels().has(base)) return base;
  return cfg.aliases[base] || cfg.fallback;
}

/**
 * 任意入站模型名 → **云端网关**接受的模型名（fallback-web 本地回落在用；
 * web-gateway 9084 已废弃，但其接线处同函数无需改动）。
 *
 * 与 mapModel 的关键差别：两条链路的模型名空间不同（本地 8980 只认
 * model-text / model-artifact-validate / glm-5；云端认 cloud_upstream 七个
 * 2026-11-06 实测路由名 + 桌面端清单里的 22 个客户端路由名）。归一顺序：
 *   1. [1M] 剥壳后命中 cloud_upstream → 原样（kimi-k31 等真名直调）；
 *   2. 桌面端模型清单里的名字（2026-11-15）→ 原样（客户端自己的路由名）；
 *   3. cloud_aliases（本地名 → 云端名，如 glm-5 → glm-53）命中 → 映射；
 *   4. 普通别名表能映射到云端名的（gpt-4o → model-text）→ 用映射结果；
 *   5. 其余 → fallback（model-text 两边同名同后端，是安全的公共兜底）。
 */
function toCloudModel(name) {
  const cfg = load();
  if (!name) return cfg.fallback;
  const base = String(name).replace(/\[1M\]$/i, '');
  if (cfg.cloud_upstream.includes(base)) return base;
  // 桌面端模型清单里的名字（2026-11-15）：这是客户端自己在云端网关上用的
  // 路由名，云端链路必须原样放行。不认它们就会兜底成 model-text——客户端
  // 选 qwen3.5-27b / dm-auto-model/text.L0 却拿到 deepseek 的答案，200 无
  // 从察觉（与 mapModel 的 {catalog} 同一判据，两处必须一致）。
  // 云端若真的不接受某个名字，应当如实 404 而不是静默换模型。
  // 注意：本机可能装着新版桌面客户端（清单缩到 18 条，不含 kimi-k3），而
  // 包内默认清单（33 条）与云端目录快照是更全的历史实测集合——三者取并集，
  // 避免「装了客户端反而把云端可用的 kimi-k3 静默兜底成 model-text」。
  if (cloudCatalogModels().has(base)) return base;
  const viaCloud = cfg.cloud_aliases[base];
  if (viaCloud && cfg.cloud_upstream.includes(viaCloud)) return viaCloud;
  const viaAlias = cfg.aliases[base];
  if (viaAlias && cfg.cloud_upstream.includes(viaAlias)) return viaAlias;
  return cfg.fallback;
}

/**
 * 上游模型 ID 的**可读标注**。
 *
 * 搭子上游没有模型列表接口（`/models` 404、`/model/list` 400，2026-10-21
 * 用网页凭证复测确认），这三个 ID 是**探测**出来的、上游唯一接受的名字：
 * 传 `glm-5.2` / `glm-5.1` / `glm-4.6` 一律 404 `api not registered`。
 *
 * 因此下面的中文名是**本地标注**，不是百度下发的官方名称——界面必须标明
 * 来源，不能让人以为这是上游给的元信息。
 */
// 显示名 = **真实后端名**（X-Dumate-Gw-Realmodel 实测）+ 档位限定词。
// cc-switch 等客户端的模型列表读 `name` 显示——之前给的是内部 key，用户看不出
// 是哪个模型；现在直接显示实跑模型。model-text 与 L0 实跑同一个后端，
// 靠限定词区分（名字完全相同的话客户端列表里分不清谁是谁）。
// 注意：真实后端串保持 X-Dumate-Gw-Realmodel 的原样小写（忠实于上游回传）。
const MODEL_NAMES = {
  // —— 有真机身份依据（X-Dumate-Gw-Realmodel 回传 / 同后端实测）——
  'model-text': 'deepseek-v4.1-flash-low-latency（上游默认档）',
  'model-artifact-validate': 'model-artifact-validate（制品校验，后端未实测）',
  'glm-5': 'glm-5.2',
  // —— 2026-12-07 客户端新增的云端路由名：名称照客户端 ID 原样显示，
  //     「云端路由」是客户端清单的来源标注，不是本仓真机实测后端身份 ——
  'glm-54': 'glm-54（云端路由）',
  'dm-auto-model/text.L0': 'deepseek-v4.1-flash-low-latency（自动档 L0）',
  'dm-auto-model/text.L1': 'kimi-k3（自动档 L1）',
  'dm-auto-model/text.L2': 'qwen3.8-max（自动档 L2）',
  // mm 命名空间（2026-10-31 实测：视觉由文本后端直接承担）
  'model-mm': 'deepseek-v4.1-flash-low-latency（视觉）',
  'dm-auto-model/mm.L0': 'deepseek-v4.1-flash-low-latency（视觉 L0）',
  'dm-auto-model/mm.L1': 'kimi-k3（视觉 L1）',
  'dm-auto-model/mm.L2': 'qwen3.8-max（视觉 L2）',
  // 云端网关路由名（2026-11-06 真机实测，X-Dumate-Gw-Realmodel 回传值）
  'kimi-k31': 'kimi-k3.1-pro（云端路由）',
  'glm-53': 'glm-5.3（云端路由）',
  'glm-53-flash': 'glm-5.3-flash（云端路由）',
  'deepseek-v4-pro': 'deepseek-v4-pro-0813（云端路由）',
  'deepseek-v41-flash': 'deepseek-v4.1-flash-low-latency（云端路由，与 model-text 同后端）',
  'deepseek-v4-flash-0731': 'deepseek-v4-flash-0731（客户端路由，后端未实测）',
  'qwen38-flash': 'qwen3.8-flash（云端路由）',
  'qwen4-max': 'qwen4-max（客户端路由，后端未实测）',
  'gpt-6-sol': 'gpt-6-sol（客户端路由，后端未实测）',
  'gpt-6-astra': 'gpt-6-astra（客户端路由，后端未实测）',
  'gpt-6-1-sol': 'gpt-6-1-sol（客户端路由，后端未实测）',
  'gpt-6-2-astra': 'gpt-6-2-astra（客户端路由，后端未实测）',
  'gpt-5-6-sol': 'gpt-5-6-sol（客户端路由，后端未实测）',
  'gpt-5-6-terra': 'gpt-5-6-terra（客户端路由，后端未实测）',
  'minimax-m4': 'minimax-m4（客户端路由，后端未实测）',
  'ernie-v55-flash-preview': 'ernie-v55-flash-preview（客户端路由，后端未实测）',
  'doubao-seed-2-1-lite': 'doubao-seed-2-1-lite（客户端路由，后端未实测）',
};

/** 上游 ID → 可读名；没有标注就原样返回（别名表里的 claude-* / gpt-* 属于客户端协议名） */
function displayName(id) {
  return MODEL_NAMES[id] || id;
}

module.exports = {
  DEFAULTS,
  MODEL_NAMES,
  displayName,
  DEFAULT_ALIASES,
  DEFAULT_UPSTREAM,
  DEFAULT_EXPOSED,
  DEFAULT_CLOUD_UPSTREAM,
  DEFAULT_CLOUD_ALIASES,
  CLAUDE_ROUTES,
  resolveClaudeRoute,
  normalizeIncomingModel,
  filePath,
  load,
  save,
  reset,
  mapModel,
  toCloudModel,
  VERIFIED_MODELS,
  BACKEND_OF,
  backendOf,
  catalogModels,
  catalogExposed,
  catalogExposeEnabled,
  catalogStatus,
  isVerifiedModel,
};
