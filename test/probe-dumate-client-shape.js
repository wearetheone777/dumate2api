// test/probe-dumate-client-shape.js - 官方头 vs web 头 A/B 只读探针（2026-12-17，P1-1）
//
// ⚠ 会消耗极小积分（同一账号 2 次 max_tokens=1 请求），**必须先获得用户授权**。
// 运行（授权后）：node test/probe-dumate-client-shape.js --yes
// 它只调用 pool.callModel（不经过故障转移的惩罚路径），429/400 不会写账号冷却。
//
// 观测：两种形状各自的 HTTP 状态、错误文案、X-Dumate-Gw-Realmodel；
// 如果 official 出现 required headers invalid / 429 恶化，就保持默认 web。
if (!process.argv.includes('--yes')) {
  console.error('拒绝执行：该探针会向搭子上游发 2 个极小请求（每次 max_tokens=1），会消耗少量积分。');
  console.error('确认已获用户授权后加 --yes 再运行。');
  process.exit(2);
}
const pool = require('../src/web-pool');

(async () => {
  const picked = pool.pick(new Set());
  if (!picked || !picked.account) {
    console.error('没有可用的网页账号（或全在冷却/禁用），探针中止');
    process.exit(1);
  }
  const acc = picked.account;
  const body = {
    model: 'model-text',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 1,
    stream: false,
  };
  for (const shape of ['web', 'official']) {
    process.env.DUMATE_CLIENT_SHAPE = shape;
    const r = await pool.callModel(acc, '/chat/completions', 'POST', body, { timeout: 60000 });
    const msg = r.json && r.json.error
      ? (r.json.error.message || r.json.error.code || '')
      : (r.error || '');
    console.log(`${shape.padEnd(8)} HTTP ${r.status} ok=${!!r.ok} realmodel=${(r.headers && r.headers['x-dumate-gw-realmodel']) || ''} ${String(msg).slice(0, 140)}`);
  }
  delete process.env.DUMATE_CLIENT_SHAPE;
  process.exit(0);
})().catch((e) => {
  delete process.env.DUMATE_CLIENT_SHAPE;
  console.error('probe error:', e && e.message);
  process.exit(1);
});
