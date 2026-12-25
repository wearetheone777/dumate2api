// test/helpers/info-keepalive-clients.js - 用真实第三方客户端打延迟上游，验非流式 1xx 保活（P23-1）
//
// 背景：P22-1 给非流式长等待补了「延迟 1xx 保活」（src/sse-write.js 的
// startDeferredInfoKeepalive），但当时只用 Node 的 http 客户端验过——1xx 在
// 真实客户端（curl / undici fetch / python-requests）上到底是「按规范忽略的
// interim」还是「被当成最终响应提前结束」，离线没人测过。本 helper 提供一套
// 可重复的客户端矩阵：起一个延迟 N 毫秒才回正文的上游桩，网关走 9080 的非流式
// 分支（forwardWithFallback 整段等待期都吃 1xx 保活），再用各客户端打进去。
//
// 全程离线：上游是本进程内的桩，网关是 start-gateway 起的子进程，不碰真实上游。
'use strict';
const http = require('http');
const net = require('net');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { startGateway } = require('./start-gateway');
const { tmpDir } = require('./tmpdir');

/** 子进程环境：剥掉代理变量——本机开着 127.0.0.1:7897，走代理会把 102 吞掉，测的就不是本进程了 */
function childEnv() {
  const env = Object.assign({}, process.env);
  for (const k of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) delete env[k];
  return env;
}

const TOKEN = 'p23-1xx-client-token';
const REQ_BODY = JSON.stringify({
  model: 'model-text', stream: false, messages: [{ role: 'user', content: 'hi' }],
});

function upstreamJson() {
  return JSON.stringify({
    id: 'chatcmpl-p23', object: 'chat.completion', created: 1, model: 'model-text',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });
}

/** 延迟 delayMs 才回 200 + JSON 的上游桩（等待期零字节，正是非流式要保活的那段） */
function startDelayUpstream(delayMs) {
  const d = delayMs == null ? 1500 : delayMs;
  const server = http.createServer((rq, rs) => {
    rq.on('data', () => {});
    rq.on('end', () => {
      setTimeout(() => {
        if (rs.writableEnded || rs.destroyed) return;
        rs.writeHead(200, { 'Content-Type': 'application/json' });
        rs.end(upstreamJson());
      }, d);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      port: server.address().port,
      close: () => new Promise((r) => server.close(() => r())),
    }));
  });
}

/** 9080 网关（role=gateway），指向延迟上游桩；env 与 p22-nonstream-keepalive 同口径 */
async function start9080(upstreamPort, dataDir, extraEnv) {
  fs.mkdirSync(dataDir, { recursive: true });
  return startGateway({
    script: path.resolve(__dirname, '../../src/server.js'),
    role: 'gateway',
    attempts: 3,
    timeoutMs: 15000,
    makeEnv: (port) => Object.assign({}, process.env, {
      DUMATE2API_KEY: TOKEN,
      DUMATE_ADMIN_DATA: dataDir,
      DUMATE_POOL_STATE: path.join(dataDir, 'pool-state.json'),
      DUMATE2API_PORT: String(port),
      DUMATE2API_HOST: '127.0.0.1',
      DUMATE_AUTOSTART: 'off',
      DUMATE_EXPOSE_CATALOG: '0',
      DUMATE_QWENWORK_AUTOSTART: 'off',
      DUMATE_TRAEWORK_AUTOSTART: 'off',
      DUMATE_QODER_AUTOSTART: 'off',
      DUMATE_WORKBUDDY_AUTOSTART: 'off',
      DUMATE_DUMATE_SOURCE: 'auto',
      DUMATE_UPSTREAM_PORT: String(upstreamPort),
      DUMATE_DIRECT_FAIL_INJECT: '',
    }, extraEnv || {}),
  });
}

/**
 * 一把起齐：上游桩 + 网关，返回 { gw, up, dataDir, close }。
 * 缺省：上游 1500ms、保活间隔 300ms、延迟窗口 100ms —— 一次请求大约吃 4~5 个 102。
 */
async function startDelayedStack(opts) {
  const o = opts || {};
  const up = await startDelayUpstream(o.delayMs || 1500);
  const dataDir = path.join(tmpDir(o.tag || 'p23-1xx'), 'data');
  const gw = await start9080(up.port, dataDir, Object.assign({
    DUMATE_INFO_KEEPALIVE_MS: '300',
    DUMATE_INFO_KEEPALIVE_GRACE_MS: '100',
  }, o.env || {}));
  return {
    gw, up, dataDir,
    close: async () => {
      try { gw.child.kill(); } catch (e) { /* 已退出 */ }
      await up.close();
    },
  };
}

// ── 客户端 ──────────────────────────────────────────────────────────────
// 统一返回 { status, body, interim:[1xx 状态码], skipped?, error? }

/** Node 原生 http（有 'information' 事件监听：能看见每一个 1xx） */
function viaNodeHttp(port) {
  return new Promise((resolve) => {
    const interim = [];
    const r = http.request({
      host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', agent: false,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(REQ_BODY),
        Authorization: 'Bearer ' + TOKEN,
      },
    }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: t, interim }));
      res.on('error', () => resolve({ status: -2, body: 'aborted', interim }));
    });
    r.on('information', (info) => interim.push(info.statusCode));
    r.on('error', (e) => resolve({ status: -1, body: e.message, interim }));
    r.write(REQ_BODY);
    r.end();
  });
}

/** undici（Node 18+ 全局 fetch）：主流 SDK 的传输层之一 */
async function viaUndiciFetch(port, opts) {
  const o = opts || {};
  const ctrl = o.timeoutMs ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), o.timeoutMs) : null;
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
      body: REQ_BODY,
      signal: ctrl ? ctrl.signal : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text, interim: [] };
  } catch (e) {
    return { status: -1, body: String((e && e.message) || e), interim: [] };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * curl：-v 的 stderr 里能看到 "< HTTP/1.1 102 Processing"。
 * http10 时网关按规范不发 1xx（safeInfo 判 req.httpVersion），用来验降级路径。
 */
function viaCurl(port, opts) {
  const o = opts || {};
  const args = [
    '-sS', '-v', '--max-time', String(o.maxTime || 30),
    '--noproxy', '*',
    o.http10 ? '--http1.0' : '--http1.1',
    '-H', 'Content-Type: application/json',
    '-H', 'Authorization: Bearer ' + TOKEN,
    '--data-binary', REQ_BODY,
    '-w', '\n__STATUS__%{http_code}',
    'http://127.0.0.1:' + port + '/v1/chat/completions',
  ];
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try { child = spawn('curl', args, { env: childEnv() }); } catch (e) { return resolve({ status: -1, body: '', interim: [], skipped: true, error: 'curl 不可用' }); }
    child.on('error', () => resolve({ status: -1, body: '', interim: [], skipped: true, error: 'curl 不可用' }));
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => {
      const m = out.match(/__STATUS__(\d{3})\s*$/);
      const body = out.replace(/\n__STATUS__\d{3}\s*$/, '');
      const interim = (err.match(/^< HTTP\/1\.[01] 1\d\d/gm) || []).map((l) => Number(l.slice(-3)));
      resolve({ status: m ? Number(m[1]) : 0, body, interim, exitCode: code, stderr: err });
    });
  });
}

/** python3 + requests（urllib3 2.x）：很多脚本化调用方的默认选择 */
function viaPythonRequests(port) {
  const code = [
    'import json,sys',
    'import requests',
    'port=sys.argv[1]; body=sys.argv[2]; tok=sys.argv[3]',
    's=requests.Session(); s.trust_env=False',
    'r=s.post("http://127.0.0.1:"+port+"/v1/chat/completions", data=body.encode(),',
    '  headers={"Content-Type":"application/json","Authorization":"Bearer "+tok}, timeout=30)',
    'try:',
    '  j=r.json(); ok=j.get("choices",[{}])[0].get("message",{}).get("content")=="hi"',
    'except Exception: ok=False',
    'print(json.dumps({"status":r.status_code,"len":len(r.content),"content_ok":ok}))',
  ].join('\n');
  return new Promise((resolve) => {
    let child;
    try { child = spawn('python3', ['-c', code, String(port), REQ_BODY, TOKEN]); } catch (e) { return resolve({ status: -1, body: '', interim: [], skipped: true, error: 'python3 不可用' }); }
    let out = '';
    let err = '';
    child.on('error', () => resolve({ status: -1, body: '', interim: [], skipped: true, error: 'python3 不可用' }));
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', () => {
      try {
        const j = JSON.parse(out.trim().split('\n').pop());
        resolve({ status: j.status, body: '', contentOk: j.content_ok, interim: [] });
      } catch (e) {
        resolve({ status: -1, body: (err || out).slice(0, 200), interim: [] });
      }
    });
  });
}

/**
 * 裸 socket：把线上字节原样抓下来（证据用）。
 * 返回 { raw, frames:['HTTP/1.1 102 Processing', ...], status }
 */
function viaRawSocket(port) {
  return new Promise((resolve) => {
    const chunks = [];
    const s = net.connect(port, '127.0.0.1', () => {
      s.write('POST /v1/chat/completions HTTP/1.1\r\n'
        + 'Host: 127.0.0.1:' + port + '\r\n'
        + 'Content-Type: application/json\r\n'
        + 'Authorization: Bearer ' + TOKEN + '\r\n'
        + 'Content-Length: ' + Buffer.byteLength(REQ_BODY) + '\r\n'
        + 'Connection: close\r\n\r\n'
        + REQ_BODY);
    });
    s.on('data', (c) => chunks.push(c));
    s.on('error', () => {});
    s.on('close', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const frames = (raw.match(/HTTP\/1\.[01] \d{3}[^\r\n]*/g) || []);
      const nums = frames.map((f) => Number(String(f).split(' ')[1]));
      const interim = nums.filter((n) => n >= 100 && n < 200);
      const finals = nums.filter((n) => n >= 200);
      resolve({ raw, frames, status: finals.length ? finals[finals.length - 1] : 0, interim });
    });
  });
}


/**
 * GNU wget：与 curl 完全独立的另一套实现，历史上对 1xx 最不宽容的一个。
 * -S 把响应头打到 stderr（"  HTTP/1.1 102 Processing"），-O - 把正文打 stdout。
 */
function viaWget(port) {
  const args = [
    '-q', '-S', '-O', '-',
    '--header', 'Content-Type: application/json',
    '--header', 'Authorization: Bearer ' + TOKEN,
    '--post-data', REQ_BODY,
    '--tries', '1', '--timeout', '30',
    'http://127.0.0.1:' + port + '/v1/chat/completions',
  ];
  return new Promise((resolve) => {
    let child;
    try { child = spawn('wget', args, { env: childEnv() }); } catch (e) { return resolve({ status: -1, body: '', interim: [], skipped: true, error: 'wget 不可用' }); }
    let out = '';
    let err = '';
    child.on('error', () => resolve({ status: -1, body: '', interim: [], skipped: true, error: 'wget 不可用' }));
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => {
      const interim = (err.match(/HTTP\/1\.[01] 1\d\d/g) || []).map((l) => Number(l.slice(-3)));
      const finals = (err.match(/^  HTTP\/1\.[01] (\d{3})/gm) || [])
        .map((l) => Number(l.slice(-3))).filter((n) => n >= 200);
      resolve({
        status: finals.length ? finals[finals.length - 1] : (code === 0 ? 200 : 0),
        body: out, interim, exitCode: code, stderr: err,
      });
    });
  });
}


/**
 * python3 标准库 http.client（urllib3 / requests 的底层连接实现）。
 * 单独列出来是为了**归因**：到底是 requests 的问题，还是 python 这一栈的问题。
 */
function viaPythonStdlib(port) {
  const code = [
    'import json,sys,http.client',
    'port=int(sys.argv[1]); body=sys.argv[2]; tok=sys.argv[3]',
    'c=http.client.HTTPConnection("127.0.0.1", port, timeout=30)',
    'c.request("POST", "/v1/chat/completions", body=body.encode(),',
    '  headers={"Content-Type":"application/json","Authorization":"Bearer "+tok})',
    'r=c.getresponse(); data=r.read()',
    'ok=(b"choices" in data) and (b"total_tokens" in data)',
    'print(json.dumps({"status":r.status,"len":len(data),"content_ok":ok,"bytes":data[:80].decode("utf8","replace")}))',
  ].join('\n');
  return new Promise((resolve) => {
    let child;
    try { child = spawn('python3', ['-c', code, String(port), REQ_BODY, TOKEN], { env: childEnv() }); } catch (e) { return resolve({ status: -1, body: '', interim: [], skipped: true, error: 'python3 不可用' }); }
    let out = '';
    let err = '';
    child.on('error', () => resolve({ status: -1, body: '', interim: [], skipped: true, error: 'python3 不可用' }));
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', () => {
      try {
        const j = JSON.parse(out.trim().split('\n').pop());
        resolve({ status: j.status, body: '', contentOk: j.content_ok, interim: [], note: 'bytes=' + j.bytes });
      } catch (e) {
        resolve({ status: -1, body: (err || out).slice(0, 200), interim: [] });
      }
    });
  });
}

function bodyOk(r) {
  if (r.contentOk !== undefined) return !!r.contentOk;
  // 裸 socket 拿到的是分块编码的原始字节：直接找标记，不做 JSON 解析
  if (r.raw !== undefined) return r.status === 200 && r.raw.indexOf('"content":"hi"') >= 0 && r.raw.indexOf('"total_tokens":5') >= 0;
  try { const j = JSON.parse(r.body); return j.choices[0].message.content === 'hi' && j.usage.total_tokens === 5; } catch (e) { return false; }
}

module.exports = {
  TOKEN, REQ_BODY,
  startDelayUpstream, start9080, startDelayedStack,
  viaNodeHttp, viaUndiciFetch, viaCurl, viaWget, viaPythonRequests, viaPythonStdlib, viaRawSocket, bodyOk,
};
