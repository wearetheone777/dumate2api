// scripts/changelog-section.js - 从 CHANGELOG.md 抽出指定版本小节（零依赖，P44 批）
//
// 为什么需要它：发版 Release 正文此前靠 `gh release create --generate-notes`
// 让 GitHub 自动聚合，正文与仓库 CHANGELOG 不是同一份事实（版本号/条目漂移时
// Release 里贴的可能是旧口径）。现在由发版工作流先抽 CHANGELOG 的对应小节，
// 抽不到再回落 `--generate-notes`（见 .github/workflows/release.yml）。
//
// 抽段边界（与 test/unit/changelog-section.test.js 锁定的口径一致）：
//   - 小节 = 标题行 `## [<版本>] - 日期` 本身 + 其后正文，直到**围栏外**的
//     下一个 `## [` 标题或文件尾为止（标题行一并输出，Release 正文自带版本标识）；
//   - 版本号支持 `2.5.3` 与 tag 形态 `v2.5.3`（前缀 v 不敏感）；
//   - 围栏代码块（``` 与 ~~~）里的 `## [` 不视为小节边界——CHANGELOG 正文
//     可能带代码示例，不能被示例里的假标题截断；
//   - 文件尾的链接定义（`[2.5.3]: https://…`）按「到文件尾为止」的字面口径
//     一并带出（真实发版抽的都是已发布版本，其后必有下一小节，不受影响）；
//   - 找不到该小节：stderr 明确报错 + 退出码 1，**绝不输出空内容**（--out 时
//     也不落空文件），避免被当成"抽段成功但正文为空"。
//
// 用法：
//   node scripts/changelog-section.js 2.5.3              # 输出到 stdout
//   node scripts/changelog-section.js v2.5.3 --out notes.md
//   node scripts/changelog-section.js 2.5.3 --file /path/CHANGELOG.md
// 退出码：0 成功；1 找不到版本小节；2 参数/文件错误。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_CHANGELOG = path.join(ROOT, 'CHANGELOG.md');

/** 版本号归一：去首尾空白 + 去 tag 的 v 前缀（v2.5.3 → 2.5.3）。空则返回 null。 */
function normalizeVersion(v) {
  const s = String(v == null ? '' : v).trim().replace(/^v/i, '');
  return s || null;
}

/** 收尾：去掉尾部空行，保证恰好一个结尾换行（输出确定性）。 */
function normalizeBody(lines) {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end--;
  return lines.slice(0, end).join('\n') + '\n';
}

/**
 * 纯函数：从 CHANGELOG markdown 抽出指定版本小节。
 * @param {string} md CHANGELOG 全文
 * @param {string} version 版本号（2.5.3 或 v2.5.3）
 * @returns {string|null} 小节全文（含标题行）；找不到返回 null
 */
function extractSection(md, version) {
  const ver = normalizeVersion(version);
  if (!ver) return null;
  const lines = String(md).split('\n');
  let inFence = null; // 当前围栏标记（``` 或 ~~~），null 表示在围栏外
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // 先更新围栏状态：开/闭只认同种标记（与 CommonMark 一致）
    if (inFence) {
      if (line.trimStart().startsWith(inFence)) inFence = null;
    } else {
      const m = line.trimStart().match(/^(```|~~~)/);
      if (m) inFence = m[1];
    }
    if (inFence) continue; // 围栏内的行既不认标题也不认边界
    if (start === -1) {
      const hm = line.match(/^## \[([^\]]*)\]/);
      if (hm && hm[1] === ver) start = i;
    } else if (/^## \[/.test(line)) {
      return normalizeBody(lines.slice(start, i)); // 下一个小节（不含）
    }
  }
  if (start !== -1) return normalizeBody(lines.slice(start)); // 段在文件末尾
  return null;
}

/** 列出文件里已有的版本小节（用于找不到时的错误提示）。 */
function listVersions(md) {
  const out = [];
  const re = /^## \[([^\]]+)\]/gm;
  let m;
  while ((m = re.exec(md))) {
    if (/^\d+\.\d+\.\d+$/.test(m[1])) out.push(m[1]);
  }
  return out;
}

function usage() {
  return [
    '用法：node scripts/changelog-section.js <版本号> [选项]',
    '  <版本号>        2.5.3 或 tag 形态 v2.5.3',
    '  --out <file>    写到文件（默认输出到 stdout）',
    '  --file <path>   指定 CHANGELOG.md（默认仓库根的 CHANGELOG.md）',
    '退出码：0 成功；1 找不到版本小节；2 参数/文件错误',
  ].join('\n');
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(usage());
    return 0;
  }
  const versionArg = argv.find((a) => !a.startsWith('--'));
  if (!versionArg) {
    console.error('✗ 缺少版本号参数\n\n' + usage());
    return 2;
  }
  const argOf = (name) => {
    const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
    if (!hit) return null;
    return hit.startsWith(`--${name}=`) ? hit.slice(name.length + 3) : argv[argv.indexOf(hit) + 1];
  };
  const outFile = argOf('out');
  const changelogPath = argOf('file') || DEFAULT_CHANGELOG;

  let md;
  try {
    md = fs.readFileSync(changelogPath, 'utf8');
  } catch (e) {
    console.error(`✗ 读不到 CHANGELOG：${changelogPath}（${e.message}）`);
    return 2;
  }

  const ver = normalizeVersion(versionArg);
  const body = extractSection(md, ver);
  if (body === null) {
    const avail = listVersions(md);
    console.error(
      `✗ CHANGELOG 里找不到 [${ver}] 小节`
      + (avail.length ? `（现有版本：${avail.join('、')}）` : '（文件里没有任何 ## [x.y.z] 小节）'),
    );
    return 1; // 不输出任何内容、不落空文件——失败必须显式可见
  }

  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(outFile, body, 'utf8');
    const lines = body.replace(/\n$/, '').split('\n').length;
    console.log(`✓ 已写入 ${outFile}（${lines} 行）`);
  } else {
    process.stdout.write(body);
  }
  return 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = { extractSection, normalizeVersion, normalizeBody, listVersions };
