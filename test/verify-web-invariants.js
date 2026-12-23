// test/verify-web-invariants.js - web/src 的静态不变量（2026-12-23）
//
// ============================================================
// 为什么要有这个脚本
//
// 12-23 三批前端巡检（第 7~9 轮 + 收尾共 15 个提交）几乎全是同类修复：
//   ① 错误文案统一走 errText（228 处旧写法全量替换）
//   ② ECharts 渲染前判容器零宽（隐藏 tab 里 clientWidth=0，先 ensureChart
//      会触发 ECharts 告警并留下无效实例）
// 这些事后只靠「真机走查 + 手工 grep」确认，没有自动化守卫。而真机走查在没装
// 浏览器的机器上跑不了（本机 WSL 没有 chromium），靠人记又会漏——文档里写着
// 「全量扫描剩余 0 处」的第二天，TraeworkAccounts.vue:907 就漏了一处
// `e2?.response?.data?.error`：当时的扫描只认变量名 `e`。
//
// 所以把能稳定静态判定的两条不变量钉在这里（离线、零依赖，npm run verify
// 自动发现）：
//   A. axios 错误串只能经 errText() 变成人话：`<任意变量>.response?.data?.error`
//      / `.message` 只允许出现在 errText.ts 与 api/client.ts（后者是 401 语义
//      判定，不是文案拼接）。
//   B. 每个调用 `.setOption(` 的函数体里必须有 `clientWidth` 判定（零宽守卫）。
//
// 用法：node test/verify-web-invariants.js
// ============================================================
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WEB_SRC = path.join(ROOT, 'web', 'src');

// A. 允许出现 .response?.data?.error 的文件（其余一律违规）
const ERRTEXT_ALLOW = new Set([
  path.join('web', 'src', 'utils', 'errText.ts'),
  path.join('web', 'src', 'api', 'client.ts'),
]);

let pass = 0;
let fail = 0;
const failures = [];
function check(name, fn) {
  try { fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; failures.push(`${name}: ${e.message}`); console.log(`  ✗ ${name}\n      ${e.message}`); }
}

function walk(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(p));
    else if (/\.(vue|ts|tsx|js)$/.test(ent.name) && !/\.d\.ts$/.test(ent.name)) out.push(p);
  }
  return out;
}

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

// ---- 静态扫描核心（导出给测试用）----

// A. 找出「直接拿 axios 错误响应拼文案」的位置（排除单一真源 errText.ts）
function findDirectAxiosErrorReads(text, fileRel) {
  if (ERRTEXT_ALLOW.has(fileRel)) return [];
  const out = [];
  const re = /\b[A-Za-z_$][\w$]*\s*[?!]?\.\s*response\s*[?!]?\.\s*data\s*[?!]?\.\s*(?:error|message)\b/g;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re);
    if (m) out.push({ line: i + 1, snippet: lines[i].trim().slice(0, 120) });
  }
  return out;
}

// 从 openIdx（指向 `{`）找匹配的 `}`，跳过字符串 / 注释里的花括号。
// 返回闭括号下标（不含）→ 直接当 body 的结束边界用。
function matchingBrace(text, openIdx) {
  let depth = 0;
  let i = openIdx;
  let state = null; // null | 'line' | 'block' | "'" | '"' | '`'
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (state === 'line') { if (c === '\n') state = null; i++; continue; }
    if (state === 'block') { if (c === '*' && n === '/') { state = null; i += 2; continue; } i++; continue; }
    if (state === "'" || state === '"' || state === '`') {
      if (c === '\\') { i += 2; continue; }
      if (c === state) state = null;
      i++; continue;
    }
    if (c === '/' && n === '/') { state = 'line'; i += 2; continue; }
    if (c === '/' && n === '*') { state = 'block'; i += 2; continue; }
    if (c === "'" || c === '"' || c === '`') { state = c; i++; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return text.length; // 不配平：按到文件尾处理，让调用方如实看到 body
}

// 找出「含 .setOption( 但没有 clientWidth 判定」的函数（零宽守卫缺失）
function findUnguardedSetOption(text) {
  const starts = [];
  const declRe = /(?:^|\n)[ \t]*(?:export\s+)?(?:async\s+)?function\s*[A-Za-z0-9_$]*\s*\([^)]*\)\s*(?::[^{\n]+)?\{/g;
  const arrowRe = /(?:^|\n)[ \t]*(?:const|let|var)\s+[A-Za-z0-9_$]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*(?::[^=\n]+)?=>\s*\{/g;
  for (const re of [declRe, arrowRe]) {
    let m;
    while ((m = re.exec(text))) {
      const open = text.lastIndexOf('{', m.index + m[0].length);
      if (open >= 0) starts.push(open);
    }
  }
  const bodies = starts
    .map((open) => { const end = matchingBrace(text, open); return { open, end, body: text.slice(open, end) }; })
    .filter((b) => b.body.includes('.setOption('));
  // 嵌套函数（如 return h() => {...}）可能重复计——按 open 去重
  const seen = new Set();
  const bad = [];
  for (const b of bodies) {
    if (seen.has(b.open)) continue;
    seen.add(b.open);
    if (!b.body.includes('clientWidth')) {
      const line = text.slice(0, b.open).split('\n').length;
      const head = b.body.split('\n').slice(0, 2).join(' ').trim().slice(0, 100);
      bad.push({ line, head });
    }
  }
  return bad;
}

// ---- 规则 D：写处理函数必须有角色守卫（2026-12-24，P2-4）----
//
// 「写入口补 isAdmin/readonly 守卫」在 12-23 是三个提交手工做的（8136a12 补 27 个、
// 89e1fbf 扫残余、126b629 补 viewer 侧），**没有任何静态断言**守着它——所以同一个
// 提交里就把极性写反了 17 处（规则 E）。这是「人工轮次边际收益在掉」的实测样本。
//
// 判定信号必须是**可推导的精确事实**，不能靠函数名前缀猜。第一版用
// `save|create|push|write|…` 动词表匹配任意 `x.verbY(`，命中 93 处，抽查全是误报
// （`parts.push()`、`router.push()`、`navigator.clipboard.writeText()`）。误报多的
// 规则会被下个改它的人放宽到失效，所以这里只用两条硬信号：
//   1. 函数体直接出现 `client.post/put/patch/delete`（真实 HTTP 写）；
//   2. 函数体调用了 **api 层里被证明会发写请求的具名函数**——名单从源码推导
//      （扫 web/src/api/*.ts），不写死清单，新增写接口自动纳入管辖。
// 只管 UI 层（views/ + components/）：api/ 与 stores/ 是传输层与会话层，守卫属于
// 调用它们的人。
// `client.post` 只可能以调用形式出现，所以不必强求紧跟 `(`——axios 风格写法会带
// 泛型实参（`client.post<{ ok: boolean }>('/x', …)`），要求左括号在泛型之前会漏。
const CLIENT_WRITE = /\bclient\s*\.\s*(?:post|put|patch|delete)\b/;

/** 从 api 层推导「会发写请求的导出函数名」 */
function collectWriteApiNames() {
  const dir = path.join(ROOT, 'web', 'src', 'api');
  const names = new Set();
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch (e) { return names; }
  for (const f of entries) {
    if (!f.endsWith('.ts')) continue;
    const txt = fs.readFileSync(path.join(dir, f), 'utf8');
    // 表达式体箭头（`export const x = () => client.post(...)`）没有花括号，
    // functionBodies 抓不到，单独扫一遍：取声明到下一个空行/导出为止的片段
    for (const fn of expressionBodies(txt)) {
      if (CLIENT_WRITE.test(fn.body)) names.add(fn.name);
    }
    for (const fn of functionBodies(txt)) {
      if (CLIENT_WRITE.test(fn.body)) names.add(fn.name);
    }
  }
  return names;
}
const WRITE_API_NAMES = collectWriteApiNames();
const WRITE_API_CALL = WRITE_API_NAMES.size
  ? new RegExp(`\\b(?:${[...WRITE_API_NAMES].map((n) => n.replace(/\$/g, '\\$')).join('|')})\\s*\\(`)
  : null;

// 已知豁免：确实发写请求，但**不是**角色受限的写入口。每条都要写清为什么——
// 没有理由的豁免等于把规则拆开一个没人负责的洞。
const ROLE_GUARD_ALLOW = new Map([
  ['cancelServerLogin', '登录会话清理：超时/关弹窗/卸载都要能调，viewer 也得能取消自己发起的会话'],
  ['logout', '登出与角色无关，且由 store 统一处理'],
  ['login', '登录本身是取得角色的动作'],
  ['doLogin', '同上'],
  ['saveProfile', '用户改自己的资料，不属于管理写面'],
  ['changePassword', '用户改自己的口令'],
]);
const UI_FILE = /(^|\/)(views|components)\//;

function findWriteHandlersWithoutRoleGuard(text) {
  const out = [];
  for (const fn of functionBodies(text)) {
    const isWrite = CLIENT_WRITE.test(fn.body) || (WRITE_API_CALL && WRITE_API_CALL.test(fn.body));
    if (!isWrite) continue;
    if (ROLE_GUARD_ALLOW.has(fn.name)) continue;
    if (/\b(?:readonly|isAdmin|canWrite)\b/.test(fn.body)) continue;
    out.push({ name: fn.name, line: lineOf(text, fn.open), head: fn.head });
  }
  return out;
}

// ---- 规则 E：角色守卫的**极性**不能写反（2026-12-24，实测回归）----
//
// `readonly` 在 6 个文件里都定义为 `computed(() => !isAdmin.value)`。于是
// `if (!readonly.value) return` 展开成「**是管理员就早退**」：
//   admin  → readonly=false → 守卫触发 → 函数直接 return（按钮可见但点了没反应）
//   viewer → readonly=true  → 守卫放行 → 走到写调用（只剩服务端 403 兜底）
// 两个方向都错，而且错得很安静：没有报错、没有 500，界面按钮照旧显示。
// 这不是假想——126b629「viewer 只读角色写入口守卫补齐」在 WebAccountsView
// 与 ModelsView 里就是这么写了 17 处，随 **v2.5.0 发出去了**。
// 扫描器要能在写下的当天就拦住它，而不是等用户报「跑任务按钮没反应」。
function findInvertedRoleGuard(text, fileRel) {
  const out = [];
  // 只对该文件**自己定义过** readonly = !isAdmin 的情形判定，避免把
  // `readonly` 当普通布尔用的文件误伤（那种语义由写它的人负责）
  if (!/const\s+readonly\s*=\s*computed\s*\(\s*\(\)\s*=>\s*!isAdmin\.value\s*\)/.test(text)) return out;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    // 早退条件写成 !readonly → 对 admin 成立 → 反向
    if (/if\s*\(\s*!\s*readonly\.value\s*\)\s*return/.test(lines[i])) {
      out.push({ line: i + 1, snippet: lines[i].trim(), file: fileRel });
    }
  }
  return out;
}

// ---- 规则 F：seq 判废（在途响应作废）----
//
// 管理端大量 `load()` 用 `const seq = ++xxxSeq` 取号，回来后比 `seq !== xxxSeq`
// 作废旧响应。丢了比较 = 慢的旧响应盖掉新结果（切窗口/快速翻页时界面串数据）。
// 判定：函数体里一旦出现 `const <v> = ++<c>Seq` 的取号，就必须出现 v 与 c 的
// 相等/不等比较（两种写法都认，历史上两侧都出现过）。
const SEQ_ACQUIRE = /\bconst\s+([A-Za-z0-9_$]+)\s*=\s*\+\+\s*([A-Za-z0-9_$]*Seq)\b/g;

function findUnjudgedSeq(text) {
  const out = [];
  for (const fn of functionBodies(text)) {
    let m;
    SEQ_ACQUIRE.lastIndex = 0;
    while ((m = SEQ_ACQUIRE.exec(fn.body))) {
      const v = m[1];
      const c = m[2];
      const cmp = new RegExp(
        `\\b${v}\\s*(?:===|!==|==|!=)\\s*${c}\\b|\\b${c}\\s*(?:===|!==|==|!=)\\s*${v}\\b`,
      );
      if (!cmp.test(fn.body)) {
        out.push({
          name: fn.name,
          line: lineOf(text, fn.open),
          head: `${v} vs ${c}`,
        });
      }
    }
  }
  return out;
}

// 表达式体箭头函数（无花括号）：`export const del = (id: number) => client.post(...)`
// 这类声明 functionBodies 看不见（它靠 `{` 定位函数体）。这里按「声明行到下一个
// 顶层声明/空行为止」取片段——用于 api 层推导写函数名单，精度要求低于 UI 判定。
function expressionBodies(text) {
  const out = [];
  const re = /^[ \t]*export\s+(?:const|function)\s+([A-Za-z0-9_$]+)\s*(?:=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>|[(<])/gm;
  const lines = text.split('\n');
  let m;
  while ((m = re.exec(text))) {
    const startLine = text.slice(0, m.index).split('\n').length - 1;
    // 取到下一个空行或下一个 export/const 顶层声明
    let end = startLine;
    for (let i = startLine + 1; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*$/.test(l) || /^(export|const|interface|type|\/\/)/.test(l)) break;
      end = i;
    }
    out.push({ name: m[1], body: lines.slice(startLine, end + 1).join('\n') });
  }
  return out;
}

// 函数体枚举（声明式 function 与 const 箭头函数两种形状）
function functionBodies(text) {
  const out = [];
  const RES = [
    /^[ \t]*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\([^)]*\)\s*(?::[^{\n]+)?\{/gm,
    /^[ \t]*(?:export\s+)?(?:const|let)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*(?::[^=\n]+)?=>\s*\{/gm,
  ];
  for (const re of RES) {
    let m;
    while ((m = re.exec(text))) {
      const open = text.lastIndexOf('{', m.index + m[0].length);
      if (open < 0) continue;
      const end = matchingBrace(text, open);
      out.push({
        name: m[1],
        open,
        body: text.slice(open, end),
        head: text.slice(open, text.indexOf('\n', open) > 0 ? text.indexOf('\n', open) : open + 80).trim().slice(0, 90),
      });
    }
  }
  return out;
}

function lineOf(text, idx) {
  return text.slice(0, idx).split('\n').length;
}

// ---- 规则 G：已退役端口（9082/9083）不得作为现役入口出现在代码里 ----
//
// 2026-11 端口统一为「网关 9080 / 管理端 9081」，stable/ 双轨与 9082/9083 一并
// 退役。但注释里还散落着 16 处旧端口，其中描述**当前进程拓扑**的那几处是错的
// 地图——排查的人会拿它当现役入口去 curl（P2-2）。历史事故叙述保留原文，
// 只要求就近注明「旧端口」。
//
// 断言分两层，从严到宽：
//   1. 硬失败：9082/9083 出现在**非注释**代码里（端口值、URL、env 默认）。
//      这类命中意味着有人把退役端口又接回链路了，是真 bug。
//   2. 软失败：注释里提到 9082/9083 但前后 3 行内没有「旧」「退役」「统一」
//      之类的说明——读者无法判断这是历史还是现状。
// 9084（遗留多账号网关）仍在服役，整族排除。
const RETIRED_PORT_CODE = /(^|\s)(?:['"`]|port[:=]\s*)(908[23])\b/;
const RETIRED_NOTE = /(旧|退役|已废|统一|历史|2026-1[01])/;

function findRetiredPortInCode(text) {
  const out = [];
  const lines = text.split('\n');
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    // 块注释状态跟踪：/* ... */ 可能跨行
    if (inBlock) { if (t.includes('*/')) inBlock = false; continue; }
    if (t.startsWith('/*') && !t.includes('*/')) { inBlock = true; continue; }
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
    // 去掉行尾注释后再判，避免 `x = 1 // 9082 旧端口` 被当代码
    const code = raw.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '');
    if (RETIRED_PORT_CODE.test(code)) out.push({ line: i + 1, snippet: t.slice(0, 110) });
  }
  return out;
}

function findUnannotatedRetiredPort(text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/\b908[23]\b/.test(lines[i])) continue;
    const around = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 4)).join('\n');
    if (!RETIRED_NOTE.test(around)) out.push({ line: i + 1, snippet: lines[i].trim().slice(0, 110) });
  }
  return out;
}

// ---- 扫描 web/src ----
const files = walk(WEB_SRC);

console.log('A. axios 错误串只能经 errText() 读出人话');
const directReads = [];
for (const f of files) {
  const txt = fs.readFileSync(f, 'utf8');
  const hits = findDirectAxiosErrorReads(txt, rel(f));
  for (const h of hits) directReads.push({ file: rel(f), ...h });
}
check(`web/src 无直接拼 .response?.data?.error（${files.length} 个文件）`, () => {
  if (directReads.length) {
    const detail = directReads.slice(0, 5).map((h) => `${h.file}:${h.line}  ${h.snippet}`).join('\n      ');
    throw new Error(`发现 ${directReads.length} 处直接拼 axios 错误串（改用 errText(e, fallback)）：\n      ${detail}`);
  }
});

console.log('B. ECharts 渲染函数的零宽守卫（clientWidth）');
const unguarded = [];
for (const f of files) {
  const txt = fs.readFileSync(f, 'utf8');
  for (const b of findUnguardedSetOption(txt)) unguarded.push({ file: rel(f), ...b });
}
check(`每个调用 .setOption( 的函数都判了 clientWidth（${files.length} 个文件）`, () => {
  if (unguarded.length) {
    const detail = unguarded.map((b) => `${b.file}:${b.line}  ${b.head}`).join('\n      ');
    throw new Error(`发现 ${unguarded.length} 个 ECharts 渲染函数缺零宽守卫：\n      ${detail}`);
  }
});

console.log('D. 写处理函数的角色守卫（真实 HTTP 写 / api 层写函数 → 必须有 readonly|isAdmin|canWrite 判定）');
const noRoleGuard = [];
const UI_FILES = files.filter((f) => UI_FILE.test(rel(f)));
for (const f of UI_FILES) {
  const txt = fs.readFileSync(f, 'utf8');
  for (const h of findWriteHandlersWithoutRoleGuard(txt)) noRoleGuard.push({ file: rel(f), ...h });
}
check(`每个发写请求的 UI 处理函数都有角色守卫（${UI_FILES.length} 个 UI 文件，api 层写函数 ${WRITE_API_NAMES.size} 个，命中 ${noRoleGuard.length} 处缺守卫）`, () => {
  if (noRoleGuard.length) {
    const detail = noRoleGuard.slice(0, 10).map((h) => `${h.file}:${h.line}  ${h.name}`).join('\n      ');
    throw new Error(`发现 ${noRoleGuard.length} 个写处理函数没有角色守卫（入口补 if (readonly.value) return / isAdmin 判定）：\n      ${detail}`);
  }
});

console.log('E. 角色守卫极性（if (!readonly.value) return 会把守卫反过来只挡管理员）');
const inverted = [];
for (const f of files) {
  const txt = fs.readFileSync(f, 'utf8');
  inverted.push(...findInvertedRoleGuard(txt, rel(f)));
}
check('readonly 型守卫方向正确（readonly=!isAdmin，早退条件必须是 readonly 本身）', () => {
  if (inverted.length) {
    const detail = inverted.slice(0, 10).map((h) => `${h.file}:${h.line}  ${h.snippet}`).join('\n      ');
    throw new Error(`发现 ${inverted.length} 处极性反转（admin 被挡、viewer 放行）：\n      ${detail}`);
  }
});

console.log('F. seq 取号后必须有判废比较（否则旧响应盖新结果）');
const unjudgedSeq = [];
for (const f of files) {
  const txt = fs.readFileSync(f, 'utf8');
  for (const s of findUnjudgedSeq(txt)) unjudgedSeq.push({ file: rel(f), ...s });
}
check(`每个 ++xxxSeq 取号都在同函数内比较作废（现网命中 ${unjudgedSeq.length} 处）`, () => {
  if (unjudgedSeq.length) {
    const detail = unjudgedSeq.slice(0, 10).map((s) => `${s.file}:${s.line}  ${s.name}  ${s.head}`).join('\n      ');
    throw new Error(`发现 ${unjudgedSeq.length} 处 seq 取号没判废（慢响应会覆盖新状态）：\n      ${detail}`);
  }
});

console.log('G. 已退役端口 9082/9083（P2-2；扫描范围是 src/ 后端，不是 web/src）');
const backendFiles = walk(path.join(ROOT, 'src')).filter((f) => /\.js$/.test(f));
const portInCode = [];
const portUnannotated = [];
for (const f of backendFiles) {
  const txt = fs.readFileSync(f, 'utf8');
  for (const h of findRetiredPortInCode(txt)) portInCode.push({ file: rel(f), ...h });
  for (const h of findUnannotatedRetiredPort(txt)) portUnannotated.push({ file: rel(f), ...h });
}
check(`9082/9083 不出现在任何可执行代码里（${backendFiles.length} 个后端文件，命中 ${portInCode.length} 处）`, () => {
  if (portInCode.length) {
    const detail = portInCode.slice(0, 8).map((h) => `${h.file}:${h.line}  ${h.snippet}`).join('\n      ');
    throw new Error(`退役端口被接回代码了（端口统一后只有 9080/9081/9084）：\n      ${detail}`);
  }
});
check(`注释提到 9082/9083 处均注明是旧端口（命中 ${portUnannotated.length} 处未注明）`, () => {
  if (portUnannotated.length) {
    const detail = portUnannotated.slice(0, 8).map((h) => `${h.file}:${h.line}  ${h.snippet}`).join('\n      ');
    throw new Error(`历史叙述没说明端口已退役，读者会当现役入口去 curl：\n      ${detail}`);
  }
});

// ---- 自检：扫描器本身不能是空转的（否则两条断言永远绿）----
console.log('C. 扫描器自检（有问题的样本必须被抓到）');
check('A 扫描器：漏网变量名 e2 也能抓到', () => {
  const sample = "  } catch (e2: any) {\n    loginError.value = e2?.response?.data?.error || 'x'\n  }";
  const hits = findDirectAxiosErrorReads(sample, 'web/src/views/Demo.vue');
  if (!hits.length) throw new Error('e2 变量名漏了——与 2026-12-23 那次漏网同形');
});
check('A 扫描器：errText.ts 自身不被误报', () => {
  const sample = "const backend = x.response?.data?.error || x.response?.data?.message";
  const hits = findDirectAxiosErrorReads(sample, 'web/src/utils/errText.ts');
  if (hits.length) throw new Error('errText.ts 是单一真源，不该报');
});
check('B 扫描器：缺 clientWidth 的 setOption 函数能抓到', () => {
  const sample = 'function renderChart() {\n  const inst = ensureChart(el)\n  inst.setOption({ series: [] })\n}\n';
  const bad = findUnguardedSetOption(sample);
  if (!bad.length) throw new Error('缺守卫的函数没抓到');
});
check('B 扫描器：有 clientWidth 的函数（含字符串里花括号）不误报', () => {
  const sample = "function renderChart() {\n  if (!el.value?.clientWidth) return\n  const tip = { a: '}' }\n  inst.setOption({ series: [] })\n}\n";
  const bad = findUnguardedSetOption(sample);
  if (bad.length) throw new Error('合法函数被误报');
});
check('D 扫描器：发写请求却没角色守卫的函数能抓到；有守卫的不误报', () => {
  const badSample = "async function del(a: X) {\n  await client.post('/x/del', { id: a.id })\n}";
  if (!findWriteHandlersWithoutRoleGuard(badSample).length) throw new Error('缺守卫的写函数没抓到');
  const okSample = "async function del(a: X) {\n  if (readonly.value) return\n  await client.post('/x/del', { id: a.id })\n}";
  if (findWriteHandlersWithoutRoleGuard(okSample).length) throw new Error('已有守卫的被误报');
  // 纯读函数不该被拉进来（否则规则会被下个改它的人放宽到失效）
  const readSample = "async function loadAll() {\n  const { data } = await client.get('/x/list')\n  rows.value = data\n}";
  if (findWriteHandlersWithoutRoleGuard(readSample).length) throw new Error('只读的 client.get 被误报');
});
check('E 扫描器：!readonly 早退（极性反转）必须抓到', () => {
  const def = "const readonly = computed(() => !isAdmin.value)\n";
  const badSample = def + "async function runTasks() {\n  if (!readonly.value) return\n  await client.post('/t/run', {})\n}";
  if (!findInvertedRoleGuard(badSample, 'web/src/views/Demo.vue').length) {
    throw new Error('极性反转的守卫没抓到——v2.5.0 那 17 处就是这种形状');
  }
  const okSample = def + "async function runTasks() {\n  if (readonly.value) return\n  await client.post('/t/run', {})\n}";
  if (findInvertedRoleGuard(okSample, 'web/src/views/Demo.vue').length) throw new Error('正确极性被误报');
  // 文件没把 readonly 定义成 !isAdmin 时不判（语义归作者）
  const noDef = "async function f() {\n  if (!readonly.value) return\n}";
  if (findInvertedRoleGuard(noDef, 'web/src/views/Demo.vue').length) throw new Error('readonly 未定义就判，会误伤');
});
check('F 扫描器：seq 取号没判废能抓到；两种比较写法都不误报', () => {
  const badSample = "async function load() {\n  const seq = ++loadSeq\n  const { data } = await api.get()\n  rows.value = data\n}";
  if (!findUnjudgedSeq(badSample).length) throw new Error('缺判废的 seq 没抓到');
  const cmpAfter = "async function load() {\n  const seq = ++loadSeq\n  const { data } = await api.get()\n  if (seq === loadSeq) rows.value = data\n}";
  if (findUnjudgedSeq(cmpAfter).length) throw new Error('seq === xxxSeq 写法被误报');
  const cmpGuard = "async function load() {\n  const my = ++sendSeq\n  if (my !== sendSeq) return\n  rows.value = 1\n}";
  if (findUnjudgedSeq(cmpGuard).length) throw new Error('反向变量名 + !== 写法被误报');
});
check('G 扫描器：代码里的退役端口能抓到，注释里的不误报为代码', () => {
  const codeSample = "const PORT = parseInt(process.env.X || '9082', 10);";
  if (!findRetiredPortInCode(codeSample).length) throw new Error('代码里的 9082 没抓到');
  const commentSample = "// 9082 是旧开发端口，现在统一 9080\nconst PORT = 9080;";
  if (findRetiredPortInCode(commentSample).length) throw new Error('注释被误判为代码');
  const trailing = "const port = 9080; // 曾是 9082";
  if (findRetiredPortInCode(trailing).length) throw new Error('行尾注释被误判为代码');
  // 9084 仍在服役，不该被这条规则牵连
  if (findRetiredPortInCode("const LEGACY = 9084;").length) throw new Error('9084 遗留网关在服役，不该报');
  // 未注明的历史叙述要报，注明了的不报
  if (!findUnannotatedRetiredPort("// 实测 9082 整个端口消失").length) throw new Error('未注明的旧端口没抓到');
  if (findUnannotatedRetiredPort("// 9082 为旧开发端口，现统一 9080").length) throw new Error('已注明的被误报');
});

console.log(`\n${pass} 项通过，${fail} 项失败`);
process.exit(fail ? 1 : 0);
