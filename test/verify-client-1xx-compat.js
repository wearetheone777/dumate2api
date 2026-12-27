// test/verify-client-1xx-compat.js - 真实客户端对非流式 1xx 保活的兼容性矩阵（P23-1）
//
// 跑法：node test/verify-client-1xx-compat.js        （纯离线，约 10 秒）
//
// 它回答 P22 留下的那个没人验过的问题：网关在非流式长等待里发的 102 Processing，
// 真实客户端会不会当成最终响应提前结束？
//   - Node 原生 http（'information' 事件）：基线，能看见每一个 102；
//   - undici（全局 fetch）：主流 SDK 的传输层；
//   - curl 8.5：命令行排障的默认工具，-v 输出留证据
//      （必须 --noproxy *：本机 127.0.0.1:7897 代理会把 102 吞掉，测的就不是本进程了）；
//   - curl --http1.0：HTTP/1.0 不许 1xx，网关应自动不发（safeInfo 的降级路径）；
//   - GNU wget 1.21：另一套独立实现；
//   - python3 requests（urllib3 2.x）与 python3 标准库 http.client：
//     **已知非合规**（把 102 当最终响应）——它们出现在这里是为了把证据钉住，
//     不算本脚本失败（脚本只在「应当安全的客户端」被误判时才红）；
//   - 裸 socket：把线上字节原样抓下来当证据（帧序列 + 最终状态码）。
//
// 退出码：0 = 应当安全的客户端全部安全（python 栈的非合规另行报告）；1 = 有应当安全的客户端被误判。
//
// P38（2026-12-28）：DUMATE_INFO_KEEPALIVE_NONSTREAM 默认改为**关**。这个脚本验的是
// 「保活打开时」各客户端的兼容性，所以显式设置 =1；默认关的行为由
// test/p38-nonstream-keepalive-default.test.js 锁。
'use strict';
const {
  startDelayedStack, viaNodeHttp, viaUndiciFetch, viaCurl, viaWget,
  viaPythonRequests, viaPythonStdlib, viaRawSocket, bodyOk,
} = require('./helpers/info-keepalive-clients');

// 2026-12-25 实测：python 这一栈（标准库 http.client -> urllib3 -> requests）
// 只跳过 100 Continue，其余 1xx 当最终状态行返回（违反 RFC 9110 §15.2）。
// 这里显式列为「已知非合规」，让脚本保持可重复、可自动化。
const KNOWN_NONCONFORMANT = ['python-requests', 'python-stdlib'];

function pad(s, n) {
  const t = String(s);
  return t.length >= n ? t : t + new Array(n - t.length + 1).join(' ');
}

async function main() {
  const stack = await startDelayedStack({
    delayMs: 1500,
    tag: 'p23-1xx-verify',
    env: { DUMATE_INFO_KEEPALIVE_NONSTREAM: '1' }, // P38：默认关，这里验「开着时」的矩阵
  });
  if (!stack.gw.up) {
    console.error('网关未就绪：' + (stack.gw.reason || ''));
    await stack.close();
    process.exit(1);
  }
  const port = stack.gw.port;
  const rows = [];
  try {
    const clients = [
      ['node-http', () => viaNodeHttp(port)],
      ['undici-fetch', () => viaUndiciFetch(port, { timeoutMs: 20000 })],
      ['curl-1.1', () => viaCurl(port)],
      ['curl-1.0', () => viaCurl(port, { http10: true })],
      ['wget-1.1', () => viaWget(port)],
      ['python-requests', () => viaPythonRequests(port)],
      ['python-stdlib', () => viaPythonStdlib(port)],
      ['raw-socket', () => viaRawSocket(port)],
    ];
    for (const [name, fn] of clients) {
      const t0 = Date.now();
      const r = await fn();
      rows.push({ name, r, ms: Date.now() - t0 });
    }
  } finally {
    await stack.close();
  }

  console.log('=== 1xx 保活真实客户端矩阵（上游 1500ms 才回，保活 300ms/次，窗口 100ms）===');
  let bad = 0;
  const misjudged = [];
  for (const item of rows) {
    const name = item.name;
    const r = item.r;
    if (r.skipped) {
      console.log('  skip  ' + pad(name, 16) + ' ' + (r.error || ''));
      continue;
    }
    const ok = bodyOk(r);
    const safe = r.status === 200 && ok;
    const known = KNOWN_NONCONFORMANT.indexOf(name) >= 0;
    if (!safe && !known) bad++;
    if (!safe && known) misjudged.push(name + ':' + r.status);
    const interim = (r.interim && r.interim.length) ? r.interim.join(',') : '-';
    const tag = safe ? 'ok   ' : (known ? 'known' : 'FAIL ');
    console.log('  ' + tag + ' ' + pad(name, 16)
      + ' status=' + r.status + ' 正文完好=' + (ok ? 'yes' : 'no') + ' 1xx=[' + interim + '] ' + item.ms + 'ms');
  }

  const curl = rows.find((x) => x.name === 'curl-1.1');
  if (curl && curl.r.stderr) {
    const lines = curl.r.stderr.split('\n').filter((l) => /^(<|>|\*) /.test(l)).slice(0, 26);
    console.log('');
    console.log('--- curl -v 片段（前 26 行报文相关）---');
    for (const l of lines) console.log('  ' + l);
  }
  const raw = rows.find((x) => x.name === 'raw-socket');
  if (raw && raw.r.frames && raw.r.frames.length) {
    console.log('');
    console.log('--- 线上帧序列（裸 socket）---');
    for (const f of raw.r.frames) console.log('  ' + f);
    console.log('  最终状态码 ' + raw.r.status);
  }

  console.log('');
  console.log('结论：');
  console.log('  应当安全的客户端（node http / undici / curl 1.1 / curl 1.0 / wget / 裸 socket）：'
    + (bad === 0 ? '全部把 1xx 当 interim 忽略，最终 200 与正文完好' : bad + ' 个被误判（见 FAIL）'));
  console.log('  已知非合规（python http.client / urllib3 / requests）：'
    + (misjudged.length ? '把 102 当最终响应提前结束 —— ' + misjudged.join(', ') : '本次未见（可能已修复或未安装）'));
  console.log('  处置：非流式保活 P38 起默认关；本脚本显式 DUMATE_INFO_KEEPALIVE_NONSTREAM=1 验矩阵（流式不受影响）。');
  process.exit(bad === 0 ? 0 : 1);
}

main().catch((e) => { console.error((e && e.stack) || e); process.exit(1); });
