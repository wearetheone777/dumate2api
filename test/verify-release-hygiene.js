// test/verify-release-hygiene.js - 发版卫生静态断言（P0-2）
//
// 背景（2026-12-23 调研）：v2.3.0 / v2.4.0 两次发版都没把版本号与 CHANGELOG
// 带回 develop，develop 连续两个版本落后（package.json 2.2.0 / CHANGELOG 停在
// 2.2.0），README 的下载示例还把用户指向三周前的包。靠人记不住，所以立成断言。
//
// 锁五条（全部只读仓库文件，不触网、不跑任何服务）：
//   1. package.json 版本 == CHANGELOG 最新发布小节号（忽略 [Unreleased]）；
//   2. [Unreleased] 链接指向 compare/v<最新发布>...HEAD（发版后没更新链接会漂）；
//   3. 最新发布小节有底部链接定义且指向 releases/tag/v<版本>；
//   4. >=2.0.0 的发布小节都有底部链接定义（1.1.0 是「历史」汇总节，豁免）；
//   5. README 里出现的 `dumate2api-v<版本>` 示例（zip 名 / 解压目录）== 当前版本。
//
// 每条规则都带注入式自检（改一份内存副本让它必须报错）——一条从未变红的规则
// 等于没有规则。当前仓库在 2026-12-24 修链接前曾先红：【1】/【3】/【4】全中。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PKG = path.join(ROOT, 'package.json');
const CHANGELOG = path.join(ROOT, 'CHANGELOG.md');
const README = path.join(ROOT, 'README.md');

function parseChangelog(md) {
  const headings = [];
  const hre = /^## \[([^\]]+)\](?: - ([^\n]+))?\s*$/gm;
  let m;
  while ((m = hre.exec(md))) headings.push({ ver: m[1], rest: (m[2] || '').trim() });
  const links = {};
  const lre = /^\[([0-9A-Za-z._-]+)\]:\s*(\S+)\s*$/gm;
  while ((m = lre.exec(md))) links[m[1]] = m[2];
  return { headings, links };
}

/** 纯函数：给三份文本，返回问题清单（空数组 = 通过） */
function evaluate({ pkgVersion, changelog, readme }) {
  const problems = [];
  const { headings, links } = parseChangelog(changelog);
  const releases = headings.filter((h) => /^\d+\.\d+\.\d+$/.test(h.ver));
  if (!releases.length) {
    problems.push('CHANGELOG 里没有任何 "## [x.y.z] - 日期" 发布小节');
    return problems;
  }
  const latest = releases[0];

  // 1. package.json 版本 == 最新发布小节
  if (latest.ver !== pkgVersion) {
    problems.push(`package.json 版本 ${pkgVersion} ≠ CHANGELOG 最新发布小节 [${latest.ver}]（发版后没把版本号带回 develop？）`);
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(latest.rest)) {
    problems.push(`CHANGELOG 最新发布小节 [${latest.ver}] 缺 " - YYYY-MM-DD" 日期（实际：${latest.rest || '空'}）`);
  }

  // 2. [Unreleased] 链接
  if (!headings.some((h) => h.ver === 'Unreleased')) {
    problems.push('CHANGELOG 缺 "## [Unreleased]" 小节');
  }
  const unreleasedUrl = links.Unreleased || '';
  if (!unreleasedUrl) {
    problems.push('CHANGELOG 缺链接定义 [Unreleased]:');
  } else if (!unreleasedUrl.endsWith(`compare/v${latest.ver}...HEAD`)) {
    problems.push(`CHANGELOG 的 [Unreleased] 链接应指向 .../compare/v${latest.ver}...HEAD（当前 ${unreleasedUrl}）`);
  }

  // 3. 最新发布小节链接
  const latestUrl = links[latest.ver] || '';
  if (!latestUrl) {
    problems.push(`CHANGELOG 缺链接定义 [${latest.ver}]:（最新发布小节）`);
  } else if (!latestUrl.endsWith(`/releases/tag/v${latest.ver}`)) {
    problems.push(`[${latest.ver}] 链接应指向 .../releases/tag/v${latest.ver}（当前 ${latestUrl}）`);
  }

  // 4. 2.x 发布小节都要有链接定义（1.1.0 是「历史」汇总节，豁免）
  for (const h of releases) {
    if (!/^2\./.test(h.ver)) continue;
    if (h.ver === latest.ver) continue; // 最新小节已在第 3 条单独判过，不重复报
    if (!links[h.ver]) problems.push(`CHANGELOG 缺链接定义 [${h.ver}]:（有发布小节没有对应链接）`);
  }

  // 5. README 示例版本
  const readmeVers = [...new Set([...String(readme).matchAll(/dumate2api-v(\d+\.\d+\.\d+)/g)].map((m) => m[1]))];
  for (const v of readmeVers) {
    if (v !== pkgVersion) {
      problems.push(`README 的发行包示例版本 v${v} ≠ package.json ${pkgVersion}（下载示例指向旧包）`);
    }
  }
  return problems;
}

function check(results, name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✔' : '✘'} ${name}${cond ? '' : `  → ${detail || ''}`}`);
}

const results = [];
try {
  const pkgVersion = JSON.parse(fs.readFileSync(PKG, 'utf8')).version;
  const changelog = fs.readFileSync(CHANGELOG, 'utf8');
  const readme = fs.readFileSync(README, 'utf8');

  const problems = evaluate({ pkgVersion, changelog, readme });
  check(results, '发版卫生：当前仓库满足全部规则', problems.length === 0, problems.join('；'));

  // 逐条输出当前违例（便于定位，不重复计数）
  for (const p of problems) console.log(`  - ${p}`);

  // ---------- 注入式自检（每条规则都必须能红） ----------
  const { headings } = parseChangelog(changelog);
  const latestVer = headings.filter((h) => /^\d+\.\d+\.\d+$/.test(h.ver))[0].ver;
  const base = { pkgVersion, changelog, readme };

  const bump = evaluate({ ...base, pkgVersion: '9.9.9' });
  check(results, '[自检] package.json 版本漂移会被报出',
    bump.some((p) => p.includes('package.json 版本 9.9.9')), JSON.stringify(bump));

  const staleUnreleased = changelog.replace(
    new RegExp(`\\[Unreleased\\]: (\\S+)`),
    '[Unreleased]: https://github.com/wearetheone777/dumate2api/compare/v0.0.1...HEAD',
  );
  const stale = evaluate({ ...base, changelog: staleUnreleased });
  check(results, '[自检] [Unreleased] compare 链接漂移会被报出',
    stale.some((p) => p.includes('[Unreleased]') && p.includes(`v${latestVer}...HEAD`)), JSON.stringify(stale));

  const noLatestLink = changelog.replace(new RegExp(`^\\[${latestVer.replace(/\./g, '\\.')}\\]:.*\\n?`, 'm'), '');
  const missing = evaluate({ ...base, changelog: noLatestLink });
  check(results, `[自检] 缺 [${latestVer}] 链接定义会被报出`,
    missing.some((p) => p.includes(`缺链接定义 [${latestVer}]`)), JSON.stringify(missing));

  const badReadme = readme.replace(new RegExp(`dumate2api-v${latestVer.replace(/\./g, '\\.')}`, 'g'), 'dumate2api-v0.0.1');
  const readmeDrift = evaluate({ ...base, readme: badReadme });
  check(results, '[自检] README 发行包示例版本漂移会被报出',
    readmeDrift.some((p) => p.includes('README') && p.includes('v0.0.1')), JSON.stringify(readmeDrift));

  const goodFixture = evaluate(base);
  check(results, '[自检] 当前文件作为「全对」样本通过（规则不是恒红）', goodFixture.length === 0, JSON.stringify(goodFixture));
} catch (e) {
  check(results, '读取仓库文件', false, e.message);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
