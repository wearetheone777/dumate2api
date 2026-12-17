// test/probe-dumate-model-availability.js - 搭子模型可用性探针（2026-12-17，P1-3）
//
// ⚠ 每个模型发 1 个 max_tokens=1 的最小请求，会消耗积分；**必须先获得用户授权**。
// 运行（授权后）：
//   node test/probe-dumate-model-availability.js --yes            # 社区冲突项
//   node test/probe-dumate-model-availability.js --yes --all-catalog
//   node test/probe-dumate-model-availability.js --yes --only=gpt-6-1-sol,glm-54
//
// 结果写 data/dumate-availability.json（7 天 TTL，src/dumate-availability.js）：
//   /v1/models 只隐藏探针**明确**判 dead / required_headers 的模型；
//   error（429/5xx/网络）不隐藏，留待下次复核。probe:true 不惩罚账号。
if (!process.argv.includes('--yes')) {
  console.error('拒绝执行：该探针会逐个模型发极小请求（max_tokens=1），会消耗积分。');
  console.error('确认已获用户授权后加 --yes 再运行。');
  process.exit(2);
}

const pool = require('../src/web-pool');
const avail = require('../src/dumate-availability');

const CONFLICT_MODELS = [
  'gpt-6-1-sol', 'gpt-6-2-astra', 'gpt-6-astra', 'gpt-6-sol',
  'gpt-5-6-sol', 'gpt-5-6-terra',
  'minimax-m4', 'glm-54', 'qwen4-max',
  'ernie-v55-flash-preview', 'doubao-seed-2-1-lite', 'qwen3.5-35b-a3b',
];

function argValue(flag) {
  const hit = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (hit) return hit.slice(flag.length + 1);
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')
    ? process.argv[i + 1] : '';
}

function modelList() {
  const only = argValue('--only');
  if (only) return only.split(',').map((s) => s.trim()).filter(Boolean);
  if (process.argv.includes('--all-catalog')) {
    try {
      const ids = require('../src/dumate-catalog').ids();
      return Array.from(new Set([...ids, ...CONFLICT_MODELS])).sort();
    } catch (e) { /* 目录不可读就用冲突项 */ }
  }
  return CONFLICT_MODELS;
}

(async () => {
  const models = modelList();
  const results = {};
  for (const model of models) {
    const r = await pool.callWithFailover('/chat/completions', 'POST', {
      model,
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 1,
      stream: false,
    }, { probe: true, maxAttempts: 1, timeout: 60000 });
    const out = avail.classifyProbe(r);
    results[model] = out;
    console.log(`${out.status.padEnd(17)} ${model.padEnd(30)} HTTP ${r.status} ${String(out.message || '').slice(0, 100)}`);
  }
  avail.record(results);
  console.log(`\n已写入 ${avail.filePath()}（${Object.keys(results).length} 个模型，TTL ${avail.TTL_MS / 86400000} 天）`);
  process.exit(0);
})().catch((e) => { console.error('probe error:', e && e.message); process.exit(1); });
