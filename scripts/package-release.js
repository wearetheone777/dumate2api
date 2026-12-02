// scripts/package-release.js - 打「解压即跑」的 Release 包（零依赖）
//
// 为什么需要它：生态里同类的 Python/Go 项目 release 要么挂源码包、要么挂
// 多平台二进制；本仓库是纯 Node，用户拿到 zip 只需要一个 Node 18+，不需要
// git clone、不需要装 pnpm、不需要 `cd web && npm run build`——前端 dist
// 与唯一运行期依赖 playwright-core 都打进包里。
//
// 包内布局（顶层一个目录，解压不撒一地）：
//   dumate2api-v<ver>/
//     src/ web/dist/ docs/ launcher/ assets/ docker/ scripts/
//     node_modules/playwright-core/     ← 管理端启动链顶层 require 它
//     package.json pnpm-lock.yaml channels.def.json
//     start.sh stop.sh restart.sh  /  start.bat admin.bat stop.bat ...
//     README.md CHANGELOG.md ARCHITECTURE.md LICENSE Dockerfile docker-compose.yml
//
// 明确不带：data/（运行时状态与凭证）、test/ tools/ skills/ plugins/、web/src
// （要改前端请用源码仓库）、根目录的 probe-*.js（开发探针）。
//
// ZIP 用 src/admin/logarchive.js 的 buildZip——仓库里已有一份经过单测的
// 零依赖实现（test/unit/logarchive.test.js 逐字段验证过），不引第三方包。
//
// 用法：
//   node scripts/package-release.js                # 版本取 package.json
//   node scripts/package-release.js --version=2.0.1
//   node scripts/package-release.js --no-deps      # 不打包 playwright-core（要求用户自己 install）
// 产出：release/dumate2api-v<ver>.zip 与同名 .sha256（sha256sum 格式）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function argOf(name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}
const VERSION = argOf('version') || pkg.version;
const NO_DEPS = process.argv.includes('--no-deps');
const NAME = `dumate2api-v${VERSION}`;
const OUT_DIR = path.join(ROOT, 'release');

// 顶层文件（相对仓库根）。缺了任何一个都直接失败——包不完整比打包失败更糟。
const FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'channels.def.json', // src/channels.js 在 require 时读它，缺了网关起不来
  'README.md',
  'CHANGELOG.md',
  'ARCHITECTURE.md',
  'LICENSE',
  'Dockerfile',
  'docker-compose.yml',
  'start.sh', 'stop.sh', 'restart.sh',
  'start.bat', 'admin.bat', 'stop.bat', 'restart.bat', 'start-dev.bat', 'start-web-gateway.bat',
];

// 顶层目录（递归收录）。web/ 只收 dist；web/src 属于源码仓库。
const DIRS = ['src', 'web/dist', 'docs', 'launcher', 'assets', 'docker', 'scripts'];

// 任何层级都跳过的名字/后缀
const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'node_modules', '.git', '__pycache__', 'data']);
const SKIP_RE = /\.(log|err|tmp|lock)$/i;

function walk(abs, rel, out) {
  const st = fs.statSync(abs);
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(abs).sort()) {
      if (SKIP_NAMES.has(name) || SKIP_RE.test(name)) continue;
      walk(path.join(abs, name), `${rel}/${name}`, out);
    }
    return;
  }
  if (!st.isFile()) return;
  out.push({ rel, abs, mtimeMs: st.mtimeMs });
}

function collect() {
  const entries = [];
  for (const f of FILES) {
    const abs = path.join(ROOT, f);
    if (!fs.existsSync(abs)) {
      console.error(`✗ 缺少必需文件：${f}`);
      process.exit(2);
    }
    const st = fs.statSync(abs);
    entries.push({ rel: f, abs, mtimeMs: st.mtimeMs });
  }
  for (const d of DIRS) {
    const abs = path.join(ROOT, d);
    if (!fs.existsSync(abs)) {
      console.error(`✗ 缺少必需目录：${d}`);
      process.exit(2);
    }
    walk(abs, d, entries);
  }
  // 唯一运行期依赖（管理端启动链顶层 require，见 Dockerfile 注释）。
  // playwright-core 自身零依赖、纯 JS，跨平台通用；浏览器另由系统提供。
  const depDir = path.join(ROOT, 'node_modules', 'playwright-core');
  if (!NO_DEPS) {
    if (!fs.existsSync(depDir)) {
      console.error('✗ node_modules/playwright-core 不存在——先跑 pnpm install，或加 --no-deps');
      process.exit(2);
    }
    walk(depDir, 'node_modules/playwright-core', entries);
  }
  return entries;
}

/** 前端 dist 新鲜度检查：dist 比 web/src 旧时给警告（不阻断，可能是纯后端发版） */
function checkDistFreshness() {
  const distIndex = path.join(ROOT, 'web', 'dist', 'index.html');
  if (!fs.existsSync(distIndex)) {
    console.error('✗ web/dist/index.html 不存在——先跑 cd web && pnpm build');
    process.exit(2);
  }
  const distM = fs.statSync(distIndex).mtimeMs;
  let newest = 0;
  let newestFile = '';
  const srcDir = path.join(ROOT, 'web', 'src');
  if (fs.existsSync(srcDir)) {
    const stack = [srcDir];
    while (stack.length) {
      const cur = stack.pop();
      for (const name of fs.readdirSync(cur)) {
        const abs = path.join(cur, name);
        const st = fs.statSync(abs);
        if (st.isDirectory()) stack.push(abs);
        else if (st.mtimeMs > newest) { newest = st.mtimeMs; newestFile = path.relative(ROOT, abs); }
      }
    }
  }
  if (newest > distM) {
    console.warn(`⚠ web/dist 比 ${newestFile} 旧——前端改动可能没构建进包（继续打包，请自行确认）`);
  }
}

function main() {
  checkDistFreshness();
  const files = collect();
  const { buildZip } = require(path.join(ROOT, 'src', 'admin', 'logarchive'));
  const zip = buildZip(files.map((f) => {
    const entry = {
      name: `${NAME}/${f.rel}`,
      data: fs.readFileSync(f.abs),
      mtimeMs: f.mtimeMs,
    };
    // POSIX 下把可执行位带进 ZIP（Windows 打包时整段跳过——NTFS 没有这个位）
    if (process.platform !== 'win32') {
      const mode = fs.statSync(f.abs).mode & 0o777;
      if (mode & 0o111) entry.mode = mode;
    }
    return entry;
  }));
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const zipPath = path.join(OUT_DIR, `${NAME}.zip`);
  fs.writeFileSync(zipPath, zip);
  const sha = crypto.createHash('sha256').update(zip).digest('hex');
  fs.writeFileSync(`${zipPath}.sha256`, `${sha}  ${NAME}.zip\n`);

  const mb = (zip.length / 1048576).toFixed(2);
  console.log(`✓ ${path.relative(ROOT, zipPath)}（${files.length} 个文件，${mb} MB）`);
  console.log(`✓ ${path.relative(ROOT, `${zipPath}.sha256`)}`);
  console.log(`  版本 ${VERSION}${NO_DEPS ? '（未打包依赖，用户需自行 pnpm install）' : '（含 playwright-core）'}`);
}

main();
