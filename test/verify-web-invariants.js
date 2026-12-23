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

console.log(`\n${pass} 项通过，${fail} 项失败`);
process.exit(fail ? 1 : 0);
