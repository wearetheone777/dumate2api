// test/unit/changelog-section.test.js - CHANGELOG 抽段脚本（P44 批）
//
// 背景：发版 Release 正文此前靠 `gh release create --generate-notes` 让 GitHub
// 自动聚合，正文与仓库 CHANGELOG 不是同一份事实。P44 起改为先从 CHANGELOG 抽
// 对应版本小节（scripts/changelog-section.js），抽不到再回落 --generate-notes。
//
// 锁五类用例（任务要求）：正常抽段 / tag 带 v / 版本不存在 / 段在文件末尾 /
// 段里有代码块与标题。另加 CLI 出口行为（stdout、退出码、--out、失败不落空文件）
// 与「真实仓库 CHANGELOG 只读抽段」一条。
const { test } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { tmpDir } = require('../helpers/tmpdir');
const ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts', 'changelog-section.js');
const TMP = tmpDir('changelog-section');

function writeFixture(name, content) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    ...opts,
  });
}

test('extractSection: 正常抽段——标题行 + 正文，到下一个 ## [ 为止（不含）', () => {
  const md = [
    '# Changelog',
    '',
    '## [2.5.3] - 2026-12-29',
    '',
    '### Added',
    '',
    '- A 条目',
    '',
    '### Changed',
    '',
    '- B 条目',
    '',
    '## [2.5.2] - 2026-12-28',
    '',
    '- 下一小节的内容',
    '',
  ].join('\n');
  const out = extract('2.5.3', md);
  assert.strictEqual(
    out,
    ['## [2.5.3] - 2026-12-29', '', '### Added', '', '- A 条目', '', '### Changed', '', '- B 条目'].join('\n') + '\n',
  );
  assert.ok(!out.includes('## [2.5.2]'), '不得越过下一个 ## [ 小节');
  assert.ok(!out.includes('下一小节的内容'), '不得包含下一小节正文');
});

test('extractSection: tag 带 v 前缀（v2.5.3）等价于 2.5.3', () => {
  const md = '## [2.5.3] - 2026-12-29\n\n- 正文\n\n## [2.5.2] - 2026-12-28\n';
  assert.strictEqual(extract('v2.5.3', md), extract('2.5.3', md));
});

test('extractSection: 版本不存在返回 null，且精确匹配不误配（2.5 / 2.5.30 都不算 2.5.3）', () => {
  const md = [
    '## [2.5.3] - 2026-12-29',
    '- A',
    '## [2.5.30] - 2026-12-29',
    '- B',
  ].join('\n');
  assert.strictEqual(extract('9.9.9', md), null);
  assert.strictEqual(extract('2.5', md), null);
  assert.strictEqual(extract('2.5.30', md), '## [2.5.30] - 2026-12-29\n- B\n');
  // 2.5.3 只认自己的小节，不会把 2.5.30 的内容带出来
  assert.strictEqual(extract('2.5.3', md), '## [2.5.3] - 2026-12-29\n- A\n');
});

test('extractSection: 段在文件末尾——无后续 ## [，正文一直到文件尾', () => {
  const md = [
    '# Changelog',
    '',
    '## [2.5.3] - 2026-12-29',
    '',
    '- 末尾小节条目一',
    '- 末尾小节条目二',
    '',
    '   （末尾的缩进正文也保留）',
    '',
  ].join('\n');
  const out = extract('2.5.3', md);
  assert.ok(out.startsWith('## [2.5.3] - 2026-12-29\n'));
  assert.ok(out.includes('- 末尾小节条目二'), '末尾正文必须完整保留');
  assert.ok(out.includes('（末尾的缩进正文也保留）'));
  assert.ok(!out.includes('# Changelog'), '不得吞掉文件开头');
});

test('extractSection: 段里有代码块与标题——围栏内的 ## [ 不截断，### 子标题保留', () => {
  const md = [
    '## [2.5.3] - 2026-12-29',
    '',
    '### Added',
    '',
    '- 正文一',
    '',
    '```',
    '## [9.9.9] - 代码块里的假标题',
    '正文二',
    '```',
    '',
    '- 正文三',
    '',
    '~~~',
    '## [2.5.2] - 反引号围栏里的假标题',
    '~~~',
    '',
    '## [2.5.2] - 2026-12-28',
    '',
    '- 下一小节',
    '',
  ].join('\n');
  const out = extract('2.5.3', md);
  assert.ok(out.includes('## [9.9.9] - 代码块里的假标题'), '代码块内容必须原样保留');
  assert.ok(out.includes('正文二'));
  assert.ok(out.includes('## [2.5.2] - 反引号围栏里的假标题'), '~~~ 围栏同样要识别');
  assert.ok(out.includes('### Added'), '子标题保留');
  assert.ok(!out.includes('## [2.5.2] - 2026-12-28'), '只认围栏外的真实小节标题');
  assert.ok(!out.includes('- 下一小节'));
});

test('CLI: 正常抽段——stdout 输出、退出码 0', () => {
  const f = writeFixture('basic.md', '## [2.5.3] - 2026-12-29\n\n- A\n\n## [2.5.2] - 2026-12-28\n\n- B\n');
  const r = runCli(['2.5.3', '--file', f]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, '## [2.5.3] - 2026-12-29\n\n- A\n');
});

test('CLI: tag 带 v（v2.5.3）与裸版本号输出一致', () => {
  const f = writeFixture('tag.md', '## [2.5.3] - 2026-12-29\n\n- A\n');
  const a = runCli(['2.5.3', '--file', f]);
  const b = runCli(['v2.5.3', '--file', f]);
  assert.strictEqual(a.status, 0);
  assert.strictEqual(b.status, 0);
  assert.strictEqual(a.stdout, b.stdout);
});

test('CLI: 版本不存在——退出码非零、stderr 明确、stdout 不输出任何内容', () => {
  const f = writeFixture('no-version.md', '## [2.5.3] - 2026-12-29\n\n- A\n');
  const r = runCli(['9.9.9', '--file', f]);
  assert.notStrictEqual(r.status, 0, '找不到小节必须非零退出');
  assert.ok(r.stderr.includes('9.9.9'), `stderr 要点名版本：${r.stderr}`);
  assert.strictEqual(r.stdout, '', '失败时不得向 stdout 输出（不产出"看似成功"的空正文）');
});

test('CLI: 版本不存在 + --out——不得留下空文件（让别人以为成功）', () => {
  const f = writeFixture('missing.md', '## [2.5.3] - 2026-12-29\n\n- A\n');
  const out = path.join(TMP, 'should-not-exist.md');
  const r = runCli(['9.9.9', '--file', f, '--out', out]);
  assert.notStrictEqual(r.status, 0);
  assert.ok(!fs.existsSync(out), '抽段失败时 --out 文件不得被创建');
});

test('CLI: --out 写文件，内容与 stdout 一致', () => {
  const f = writeFixture('out.md', '## [2.5.3] - 2026-12-29\n\n- A\n\n## [2.5.2] - 2026-12-28\n');
  const out = path.join(TMP, 'notes-out.md');
  const r = runCli(['2.5.3', '--file', f, '--out', out]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(out, 'utf8'), '## [2.5.3] - 2026-12-29\n\n- A\n');
});

test('CLI: 真实仓库 CHANGELOG 只读抽 2.5.3（含标题、P42 条目、止于下一小节）', () => {
  const r = runCli(['2.5.3']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.startsWith('## [2.5.3] - 2026-12-29\n'), '真实文件标题行');
  assert.ok(r.stdout.includes('P42'), '真实文件正文');
  assert.ok(!r.stdout.includes('## [2.5.2]'), '不得越过下一小节');
  const v = runCli(['v2.5.3']);
  assert.strictEqual(v.status, 0, v.stderr);
  assert.strictEqual(v.stdout, r.stdout, 'tag 带 v 与裸版本号输出一致');
});

// 纯函数：与 CLI 同一实现，测试直接调用（脚本未导出时这里会先红）
function extract(version, md) {
  const mod = require(SCRIPT);
  return mod.extractSection(md, version);
}
