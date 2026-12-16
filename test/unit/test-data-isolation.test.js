// test/unit/test-data-isolation.test.js - 测试必须隔离 DUMATE_ADMIN_DATA（防污染真实日志）
//
// 2026-12-16 实测：几个 verify 脚本起真 server.js / 调 chatlab 路由，却把
// `DUMATE_ADMIN_DATA` 钉在仓库 `data/`。结果每跑一次回归就往真实
// `data/requests.jsonl` 追加假行——累计 1330 条 `env:DUMATE2API_KEY`（ua/账号
// 全空）+ 388 条 `tok=10+5` 的 chatlab 固定回包，把真实日志与 `/sessions`
// 的 coverage、`switches` 统计一起污染。修法是这些脚本一律改用 `tmpDir()`。
//
// 本测试是静态防回归：扫 test/ 下所有脚本，三条不许出现：
//   1. `DUMATE_ADMIN_DATA = path.join(ROOT, 'data')`（把日志写进仓库 data/）；
//   2. 加载 `src/server.js` 或 `admin/routes/chatlab` 却没设过 `DUMATE_ADMIN_DATA`
//      （默认就是仓库 data/——等于没隔离）；
//   3. 在 require 之前没设、只在文件里出现过（顺序错了同样写到真实目录）。
//
// 静态扫描只看「赋值在 require 之前」的语义时过于脆弱，所以只判「文件里
// 有没有 setenv 赋值」，配合 1 的显式检查——宁可保守，不冤枉。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const TEST_DIR = path.join(ROOT, 'test');

/** 递归列出 test/ 下所有 .js（含 unit/ 与顶层） */
function listTestFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'helpers' || entry.name === 'fixtures') continue;
      out.push(...listTestFiles(p));
    } else if (entry.name.endsWith('.js')) {
      out.push(p);
    }
  }
  return out;
}

// 正则：DUMATE_ADMIN_DATA 赋值为 path.join(ROOT, 'data')（或字符串里含 '/data'}
const POINTS_AT_REPO_DATA = /DUMATE_ADMIN_DATA\s*=\s*path\.join\(\s*ROOT\s*,\s*['"]data['"]\s*\)/;
// 加载 server.js 或 chatlab 路由的迹象（require 或源码读取）
const LOADS_SERVER = /require\([^)]*server\.js['"]\s*\)/;
const LOADS_CHATLAB = /require\([^)]*routes\/chatlab['"]\s*\)/;
// 设过隔离目录的迹象（任意赋值，排除上面的仓库 data 自身）
const SETS_DATA_DIR = /DUMATE_ADMIN_DATA\s*=/;

test('测试脚本不得把 DUMATE_ADMIN_DATA 指向仓库 data/', () => {
  const files = listTestFiles(TEST_DIR);
  assert.ok(files.length > 20, '测试文件数量异常（扫描路径不对？）');
  const bad = [];
  for (const f of files) {
    if (f.endsWith('test-data-isolation.test.js')) continue; // 自己带字面量
    const src = fs.readFileSync(f, 'utf8');
    if (POINTS_AT_REPO_DATA.test(src)) bad.push(path.relative(ROOT, f));
  }
  assert.deepEqual(bad, [], `这些测试把 DUMATE_ADMIN_DATA 指到了仓库 data/（会污染真实 requests.jsonl）：\n  ${bad.join('\n  ')}`);
});

test('加载 server.js / chatlab 的测试必须设过 DUMATE_ADMIN_DATA 隔离', () => {
  const files = listTestFiles(TEST_DIR);
  const bad = [];
  for (const f of files) {
    if (f.endsWith('test-data-isolation.test.js')) continue;
    const src = fs.readFileSync(f, 'utf8');
    const loads = LOADS_SERVER.test(src) || LOADS_CHATLAB.test(src);
    if (!loads) continue;
    if (!SETS_DATA_DIR.test(src)) bad.push(path.relative(ROOT, f));
  }
  assert.deepEqual(bad, [], `这些测试加载了会写请求日志的模块却没设 DUMATE_ADMIN_DATA（默认落到仓库 data/）：\n  ${bad.join('\n  ')}`);
});

test('隔离目录的脚本用的是 tmpDir 自动清理（不是手写 mkdtempSync）', () => {
  // 已修的三处早年写的是手写 mkdtemp + process.on('exit') 清理；统一到
  // test/helpers/tmpdir.js 的 tmpDir()（共享清理钩子，漏 after 也不泄漏）。
  const files = listTestFiles(TEST_DIR);
  const bad = [];
  for (const f of files) {
    if (f.endsWith('test-data-isolation.test.js')) continue;
    const src = fs.readFileSync(f, 'utf8');
    if (!LOADS_SERVER.test(src) && !LOADS_CHATLAB.test(src)) continue;
    // 只用 DUMATE_ADMIN_DATA 赋值行附近判断是否直接 mkdtemp
    if (/DUMATE_ADMIN_DATA\s*=\s*(?:fs\.)?mkdtempSync/.test(src)) bad.push(path.relative(ROOT, f));
  }
  assert.deepEqual(bad, [], `这些测试用裸 mkdtempSync 设数据目录（漏清理会堆临时目录），请改用 helpers/tmpdir 的 tmpDir()：\n  ${bad.join('\n  ')}`);
});
