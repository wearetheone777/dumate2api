'use strict';
// test/contract-matrix.test.js - 9080 × 9084 跨协议契约矩阵（P10）
//
// 目标：把两个入口在 OpenAI / Anthropic / Google 三种协议下的同语义行为
// 做成表驱动矩阵（136 格）：模型清单字段映射、anthropic-version 判据、
// 凭据载体等价、count_tokens 同值同形、错误封套与状态码、Key 约束拒绝码、
// 全站暂停闸门、重复 /v1 提示。
//
// 口径：
//   - 只新增文件；矩阵暴露的实现不一致不在本批修 src 既有文件——
//     默认运行下以 node:test 的 { todo } 标出 4 个已知不一致格（P10-1 ×3、
//     P10-2 ×1），断言仍执行并输出期望/实际；CONTRACT_MATRIX_STRICT=1 时
//     去掉 todo 严格复现失败。
//   - 全程离线：临时 DUMATE_ADMIN_DATA、随机回环端口、不打真实上游。
//
// 运行：node --test test/contract-matrix.test.js
// 严格：CONTRACT_MATRIX_STRICT=1 node --test test/contract-matrix.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { tmpDir } = require('./helpers/tmpdir');
const { startGateway } = require('./helpers/start-gateway');
const cm = require('../src/contract-matrix');

const STRICT = process.env.CONTRACT_MATRIX_STRICT === '1';

const TOKENS = {
  env: 'p10-env-0001',
  disabled: 'p10-disabled-0002',
  channel: 'p10-channel-0003',
  allowDeny: 'p10-allowdeny-0004',
  allowText: 'p10-allowtext-0005',
  intl: 'p10-intl-0006',
  intlChan: 'p10-intlchan-0007',
  qOai: 'p10-qoai-0008',
  qAnth: 'p10-qanth-0009',
  qGg: 'p10-qgg-0010',
};

const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
function mkKey(id, token, over) {
  return {
    id, name: token, prefix: token.slice(0, 12), hash: hash(token), created_at: Date.now(),
    enabled: true, ip_allowlist: [], model_allowlist: [], channel: '', account_allowlist: [],
    region: '', daily_limit: null, parent_id: null, note: '', ...over,
  };
}

function makeData(tag, paused) {
  const base = tmpDir('dumate-p10-' + tag);
  const dir = path.join(base, 'data');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    keys: [
      mkKey(101, TOKENS.disabled, { enabled: false }),
      mkKey(102, TOKENS.channel, { channel: 'qoder' }),
      mkKey(103, TOKENS.allowDeny, { model_allowlist: ['kimi-k31'] }),
      mkKey(104, TOKENS.allowText, { model_allowlist: ['model-text'] }),
      mkKey(105, TOKENS.intl, { region: 'intl' }),
      mkKey(106, TOKENS.intlChan, { region: 'intl', channel: 'dumate' }),
      mkKey(107, TOKENS.qOai, { daily_limit: { requests: 1 } }),
      mkKey(108, TOKENS.qAnth, { daily_limit: { requests: 1 } }),
      mkKey(109, TOKENS.qGg, { daily_limit: { requests: 1 } }),
    ],
  }, null, 2));
  if (paused) {
    fs.writeFileSync(path.join(dir, 'traework-runtime.json'), JSON.stringify({ gatewayPaused: true }));
  }
  return dir;
}


function request(port, method, pathname, headers, body) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = Object.assign({}, headers || {});
    if (data != null) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(data);
    }
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: h, agent: false }, (res) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(t); } catch (e) { /* text */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text: t });
      });
    });
    r.on('error', (e) => resolve({ status: 0, headers: {}, json: null, text: e.message }));
    if (data != null) r.write(data);
    r.end();
  });
}

// P15-2：起网关改走 test/helpers/start-gateway.js —— 端口竞争重试 + /health role 身份校验。
// 旧 waitUp 只认状态码 200：并行矩阵进程拿到同一端口时，后起子进程 EADDRINUSE 退出，
// 探活却命中先起进程的网关，B 的全部请求落到 A 上（共用 A 的 key-quota 桶 → 「今日请求数 2/1」）。
function startEntry(entryId, data) {
  const isMain = entryId === '9080';
  const script = path.resolve(__dirname, isMain ? '../src/server.js' : '../src/web-gateway.js');
  return startGateway({
    script,
    role: isMain ? 'gateway' : 'web-gateway',
    makeEnv: (port) => {
      const env = Object.assign({}, process.env, {
        DUMATE2API_KEY: TOKENS.env,
        DUMATE_MAX_BODY_MB: '1',
        DUMATE_ADMIN_DATA: data,
        DUMATE_POOL_STATE: path.join(data, 'pool-state.json'),
      });
      if (isMain) {
        Object.assign(env, {
          DUMATE2API_PORT: String(port),
          DUMATE2API_HOST: '127.0.0.1',
          DUMATE_AUTOSTART: 'off',
          DUMATE_EXPOSE_CATALOG: '0',
          DUMATE_QWENWORK_AUTOSTART: 'off',
          DUMATE_TRAEWORK_AUTOSTART: 'off',
          DUMATE_QODER_AUTOSTART: 'off',
        });
      } else {
        Object.assign(env, {
          DUMATE_WEB_GATEWAY_PORT: String(port),
          DUMATE_WEB_GATEWAY_HOST: '127.0.0.1',
        });
      }
      return env;
    },
  });
}

const auth = (t) => ({ Authorization: 'Bearer ' + (t || TOKENS.env) });
const anthAuth = (t) => ({ ...auth(t), 'anthropic-version': '2023-06-01' });
const PATHS = {
  openai: '/v1/chat/completions',
  anthropic: '/v1/messages',
  google: '/v1beta/models/model-text:generateContent',
};
const BODIES = {
  openai: { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] },
  anthropic: { model: 'model-text', messages: [{ role: 'user', content: 'hi' }] },
  google: { contents: [{ parts: [{ text: 'hi' }] }] },
};

function todoOpt(cell) {
  if (STRICT) return {};
  const reason = cm.KNOWN_DIVERGENCE_TODO[cell];
  return reason ? { todo: reason } : {};
}

function runCell(t, cell, fn) {
  return t.test(cell, todoOpt(cell), cm.withCell(cell, fn));
}

// 13 个错误场景（entry × protocol × scenario），每条都校验状态码 + 封套内容（不是只看 200/403）。
const SCENARIOS = [
  {
    id: 'missing-key-401',
    run: async ({ port, protocol }) => {
      const r = await request(port, 'POST', PATHS[protocol], {}, BODIES[protocol]);
      cm.assertEnvelope(protocol, r, {
        status: 401, oaiType: 'authentication_error', anthType: 'authentication_error',
        message: 'Invalid or missing API key', code: 'unknown_key',
      });
    },
  },
  {
    id: 'bad-key-401',
    run: async ({ port, protocol }) => {
      const r = await request(port, 'POST', PATHS[protocol], auth('wrong-key'), BODIES[protocol]);
      cm.assertEnvelope(protocol, r, {
        status: 401, oaiType: 'authentication_error', anthType: 'authentication_error',
        message: 'Invalid or missing API key', code: 'unknown_key',
      });
    },
  },
  {
    id: 'disabled-key-403',
    run: async ({ port, protocol }) => {
      const r = await request(port, 'POST', PATHS[protocol], auth(TOKENS.disabled), BODIES[protocol]);
      cm.assertEnvelope(protocol, r, {
        status: 403, oaiType: 'authentication_error', anthType: 'permission_error',
        message: 'API key rejected: disabled', code: 'disabled',
      });
    },
  },
  {
    id: 'channel-not-allowed-403',
    run: async ({ port, protocol }) => {
      const r = await request(port, 'POST', PATHS[protocol], auth(TOKENS.channel), BODIES[protocol]);
      cm.assertEnvelope(protocol, r, {
        status: 403, oaiType: 'authentication_error', anthType: 'permission_error',
        message: 'API key rejected: channel_not_allowed', code: 'channel_not_allowed',
      });
    },
  },
  {
    id: 'model-not-allowed-403',
    run: async ({ port, protocol }) => {
      const r = await request(port, 'POST', PATHS[protocol], auth(TOKENS.allowDeny), BODIES[protocol]);
      cm.assertEnvelope(protocol, r, {
        status: 403, oaiType: 'authentication_error', anthType: 'permission_error',
        message: 'API key rejected: model_not_allowed', code: 'model_not_allowed',
      });
    },
  },
  {
    id: 'region-only-403',
    run: async ({ port, protocol }) => {
      // 仅配 region 的 Key：期望三协议均 403 region_not_available（9080 三格为已知不一致 P10-1 todo）
      const r = await request(port, 'POST', PATHS[protocol], auth(TOKENS.intl), BODIES[protocol]);
      cm.assertEnvelope(protocol, r, {
        status: 403, oaiType: 'authentication_error', anthType: 'permission_error',
        message: 'API key rejected: region_not_available', code: 'region_not_available',
      });
    },
  },
  {
    id: 'region-plus-channel-403',
    run: async ({ port, protocol }) => {
      // 同一 region Key 再绑 channel 时进入 9080 预读分支，两侧都回 403（缺陷边界对照）
      const r = await request(port, 'POST', PATHS[protocol], auth(TOKENS.intlChan), BODIES[protocol]);
      cm.assertEnvelope(protocol, r, {
        status: 403, oaiType: 'authentication_error', anthType: 'permission_error',
        message: 'API key rejected: region_not_available', code: 'region_not_available',
      });
    },
  },
  {
    id: 'invalid-json-400',
    run: async ({ port, protocol }) => {
      const r = await request(port, 'POST', PATHS[protocol], auth(), '{bad');
      cm.assertEnvelope(protocol, r, {
        status: 400, oaiType: 'invalid_request_error', anthType: 'invalid_request_error',
        googleStatus: 'INVALID_ARGUMENT', message: /^Invalid JSON body: /,
      });
    },
  },
  {
    id: 'top-level-nonobject-400',
    run: async ({ port, protocol }) => {
      const r = await request(port, 'POST', PATHS[protocol], auth(), '[]');
      cm.assertEnvelope(protocol, r, {
        status: 400, oaiType: 'invalid_request_error', anthType: 'invalid_request_error',
        googleStatus: 'INVALID_ARGUMENT',
        message: 'Invalid JSON body: "[]" (top-level JSON value must be an object)',
      });
    },
  },
  {
    id: 'field-type-400',
    run: async ({ port, protocol }) => {
      const body = protocol === 'google' ? { contents: 5 } : { messages: 5 };
      const r = await request(port, 'POST', PATHS[protocol], auth(), body);
      cm.assertEnvelope(protocol, r, {
        status: 400, oaiType: 'invalid_request_error', anthType: 'invalid_request_error',
        googleStatus: 'INVALID_ARGUMENT',
        message: protocol === 'google' ? 'contents 必须是数组' : 'messages 必须是数组',
      });
    },
  },
  {
    id: 'not-found-404',
    run: async ({ port, protocol }) => {
      const p = protocol === 'openai' ? '/nope' : (protocol === 'anthropic' ? '/v1/messages/nope' : '/v1beta/nope');
      const r = await request(port, 'GET', p, auth());
      cm.assertEnvelope(protocol, r, {
        status: 404, oaiType: 'invalid_request_error', anthType: 'not_found_error',
        googleStatus: 'NOT_FOUND', message: 'Not found: ' + p,
      });
    },
  },
  {
    id: 'body-too-large-413',
    run: async ({ port, protocol }) => {
      const big = protocol === 'google'
        ? { contents: [{ parts: [{ text: 'x'.repeat(1.2 * 1024 * 1024) }] }] }
        : { model: 'model-text', max_tokens: 16, messages: [{ role: 'user', content: 'x'.repeat(1.1 * 1024 * 1024) }] };
      const r = await request(port, 'POST', PATHS[protocol], auth(), big);
      cm.assertEnvelope(protocol, r, {
        status: 413, oaiType: 'invalid_request_error', anthType: 'invalid_request_error',
        googleStatus: 'INVALID_ARGUMENT', message: 'Request body too large',
      });
      assert.strictEqual(r.headers.connection, 'close', '413 必须带 Connection: close');
    },
  },
  {
    id: 'quota-exceeded-429',
    run: async ({ port, protocol }) => {
      const token = protocol === 'openai' ? TOKENS.qOai : (protocol === 'anthropic' ? TOKENS.qAnth : TOKENS.qGg);
      // 第一发用坏 JSON：鉴权通过并占用 requests=1 配额，handler 本地回 400（不触上游）
      const first = await request(port, 'POST', PATHS[protocol], auth(token), '{bad');
      cm.assertEnvelope(protocol, first, {
        status: 400, oaiType: 'invalid_request_error', anthType: 'invalid_request_error',
        googleStatus: 'INVALID_ARGUMENT', message: /^Invalid JSON body: /,
      });
      const second = await request(port, 'POST', PATHS[protocol], auth(token), BODIES[protocol]);
      const body = cm.assertEnvelope(protocol, second, {
        status: 429, oaiType: 'rate_limit_error', anthType: 'rate_limit_error',
        message: 'Daily quota exceeded: 今日请求数 1/1 已达上限',
        code: 'quota_exceeded', resetAt: true, source: 'gateway',
      });
      // 429 的来源标记（issue #35）：Key 配额是本网关闸门挡的，必须与上游 429 区分。
      assert.strictEqual(second.headers['x-dumate-rate-limit-source'], 'gateway',
        '429 必须带 X-Dumate-Rate-Limit-Source: gateway');
      const retry = Number(second.headers['retry-after']);
      assert.ok(Number.isInteger(retry) && retry >= 1 && retry <= 86400, 'Retry-After 应为 1..86400 秒的整数：' + second.headers['retry-after']);
      const now = new Date();
      const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
      assert.strictEqual(body.error.reset_at, nextMidnight, 'reset_at 应为次日本地零点');
    },
  },
];

// ============================ 1. 主矩阵（正常态两入口） ============================

test('跨协议契约矩阵（9080 × 9084 × OpenAI / Anthropic / Google）', async (t) => {
  const data9080 = makeData('9080');
  const data9084 = makeData('9084');
  const s9080 = await startEntry('9080', data9080);
  const s9084 = await startEntry('9084', data9084);
  const ports = { '9080': s9080.port, '9084': s9084.port };
  const portOf = (id) => ports[id];

  try {
    assert.ok(s9080.up, '9080 临时网关应在 12s 内就绪');
    assert.ok(s9084.up, '9084 临时网关应在 12s 内就绪');

    // ---------- A. 模型清单 / 检索 / 分页 ----------
    for (const entry of cm.ENTRIES) {
      for (const protocol of cm.PROTOCOL_IDS) {
        const cell = cm.cellId(entry.id, protocol, 'models-list');
        await runCell(t, cell, async () => {
          const url = protocol === 'google' ? '/v1beta/models' : '/v1/models';
          const headers = protocol === 'anthropic' ? anthAuth() : auth();
          const r = await request(portOf(entry.id), 'GET', url, headers);
          assert.strictEqual(r.status, 200, r.text);
          cm.assertModelList(protocol, r.json, entry.id);
        });
      }

      // 同入口跨三协议的字段映射（2 格，协议维记为 cross）
      const mappingCell = cm.cellId(entry.id, 'cross', 'models-mapping');
      await runCell(t, mappingCell, async () => {
        const port = portOf(entry.id);
        const oai = await request(port, 'GET', '/v1/models', auth());
        const anth = await request(port, 'GET', '/v1/models', anthAuth());
        const gg = await request(port, 'GET', '/v1beta/models', auth());
        for (const [name, r] of [['openai', oai], ['anthropic', anth], ['google', gg]]) {
          assert.strictEqual(r.status, 200, name + ' ' + r.text);
        }
        const oaiRows = oai.json.data;
        const anthRows = anth.json.data;
        const ggRows = gg.json.models;
        const ids = oaiRows.map((m) => m.id);
        assert.deepStrictEqual(ids, cm.EXPECTED_CATALOG[entry.id].ids, 'OpenAI 清单 id 顺序');
        assert.deepStrictEqual(anthRows.map((m) => m.id), ids, 'Anthropic 与 OpenAI id 对齐');
        const drop = new Set(cm.GOOGLE_DROP_IDS[entry.id] || []);
        const expectGoogleIds = ids.filter((id) => !drop.has(id));
        assert.deepStrictEqual(ggRows.map((m) => m.model_call_name), expectGoogleIds, 'Google id = OpenAI id − 文档化 dropIds');
        const byId = new Map(ids.map((id, i) => [id, { oai: oaiRows[i], anth: anthRows[i] }]));
        for (const g of ggRows) {
          const pair = byId.get(g.model_call_name);
          assert.ok(pair, 'Google 行必须能对应回 OpenAI 清单：' + g.model_call_name);
          const expectDisplay = pair.oai.name || pair.oai.id;
          assert.strictEqual(pair.anth.type, 'model');
          assert.strictEqual(pair.anth.display_name, expectDisplay, 'Anthropic display_name 映射');
          cm.assertRecentIso(pair.anth.created_at, 'anthropic created_at');
          assert.strictEqual(g.displayName, expectDisplay, 'Google displayName 映射');
          assert.strictEqual(g.owned_by, pair.oai.owned_by, 'Google owned_by 映射');
          assert.strictEqual(g.name, 'models/' + g.model_call_name);
          assert.deepStrictEqual(g.supportedGenerationMethods, ['generateContent', 'streamGenerateContent']);
        }
      });

      for (const protocol of cm.PROTOCOL_IDS) {
        const cell = cm.cellId(entry.id, protocol, 'models-retrieve');
        await runCell(t, cell, async () => {
          const url = protocol === 'google' ? '/v1beta/models/model-text' : '/v1/models/model-text';
          const headers = protocol === 'anthropic' ? anthAuth() : auth();
          const r = await request(portOf(entry.id), 'GET', url, headers);
          assert.strictEqual(r.status, 200, r.text);
          cm.assertRetrieveModel(protocol, r.json, entry.id, 'model-text');
        });

        const nfCell = cm.cellId(entry.id, protocol, 'models-retrieve-404');
        await runCell(t, nfCell, async () => {
          const url = protocol === 'google' ? '/v1beta/models/nope' : '/v1/models/nope';
          const headers = protocol === 'anthropic' ? anthAuth() : auth();
          const r = await request(portOf(entry.id), 'GET', url, headers);
          assert.strictEqual(r.status, 404, r.text);
          if (protocol === 'openai') {
            assert.deepStrictEqual(r.json, {
              error: {
                message: "The model 'nope' does not exist", type: 'invalid_request_error',
                param: 'model', code: 'model_not_found',
              },
            });
          } else if (protocol === 'anthropic') {
            assert.deepStrictEqual(r.json, {
              type: 'error', error: { type: 'not_found_error', message: 'model: nope' },
            });
          } else {
            assert.deepStrictEqual(r.json, {
              error: {
                code: 404,
                message: 'models/nope is not found for API version v1beta, or is not supported for generateContent.',
                status: 'NOT_FOUND',
              },
            });
          }
        });
      }

      // Anthropic 分页语义（每入口 1 格）
      const pageCell = cm.cellId(entry.id, 'anthropic', 'models-pagination');
      await runCell(t, pageCell, async () => {
        const port = portOf(entry.id);
        const h = anthAuth();
        const fullIds = cm.EXPECTED_CATALOG[entry.id].ids;
        const p1 = await request(port, 'GET', '/v1/models?limit=2', h);
        assert.strictEqual(p1.status, 200, p1.text);
        assert.deepStrictEqual(p1.json.data.map((m) => m.id), fullIds.slice(0, 2));
        assert.strictEqual(p1.json.has_more, fullIds.length > 2);
        assert.strictEqual(p1.json.first_id, fullIds[0]);
        assert.strictEqual(p1.json.last_id, fullIds[1]);
        const p2 = await request(port, 'GET', '/v1/models?limit=2&after_id=' + encodeURIComponent(p1.json.last_id), h);
        assert.strictEqual(p2.status, 200, p2.text);
        assert.deepStrictEqual(p2.json.data.map((m) => m.id), fullIds.slice(2, 4));
        assert.strictEqual(p2.json.has_more, fullIds.length > 4);
        assert.strictEqual(p2.json.first_id, fullIds[2]);
        assert.strictEqual(p2.json.last_id, fullIds[3]);
        const rev = await request(port, 'GET', '/v1/models?limit=10&before_id=' + encodeURIComponent(fullIds[2]), h);
        assert.strictEqual(rev.status, 200, rev.text);
        assert.deepStrictEqual(rev.json.data.map((m) => m.id), fullIds.slice(0, 2));
        assert.strictEqual(rev.json.has_more, false);
        const clamp = await request(port, 'GET', '/v1/models?limit=5000', h);
        assert.strictEqual(clamp.status, 200, clamp.text);
        assert.deepStrictEqual(clamp.json.data.map((m) => m.id), fullIds);
        for (const [q, msg] of [
          ['limit=0', 'limit 必须是正整数'],
          ['limit=abc', 'limit 必须是正整数'],
          ['after_id=nope', 'after_id: 找不到模型 nope'],
          ['before_id=nope', 'before_id: 找不到模型 nope'],
        ]) {
          const bad = await request(port, 'GET', '/v1/models?' + q, h);
          assert.strictEqual(bad.status, 400, q + ' → ' + bad.status + ' ' + bad.text);
          assert.deepStrictEqual(bad.json, { type: 'error', error: { type: 'invalid_request_error', message: msg } });
        }
      });
    }

    // ---------- B. anthropic-version 头语义 + 别名路径 ----------
    for (const entry of cm.ENTRIES) {
      const port = portOf(entry.id);
      const fullIds = cm.EXPECTED_CATALOG[entry.id].ids;

      let cell = cm.cellId(entry.id, 'anthropic', 'anthropic-version-models-toggle');
      await runCell(t, cell, async () => {
        const noHeader = await request(port, 'GET', '/v1/models', auth());
        assert.strictEqual(noHeader.status, 200, noHeader.text);
        assert.deepStrictEqual(Object.keys(noHeader.json).sort(), ['data', 'object']);
        assert.strictEqual(noHeader.json.object, 'list');
        assert.deepStrictEqual(noHeader.json.data.map((m) => m.id), fullIds);
        for (const row of noHeader.json.data) {
          assert.strictEqual(row.object, 'model');
          assert.strictEqual(row.type, undefined);
          assert.strictEqual(row.created_at, undefined);
          assert.ok(Number.isInteger(row.created) && Math.abs(row.created - Math.floor(Date.now() / 1000)) <= 60);
        }
        const withHeader = await request(port, 'GET', '/v1/models', anthAuth());
        assert.strictEqual(withHeader.status, 200, withHeader.text);
        assert.deepStrictEqual(Object.keys(withHeader.json).sort(), ['data', 'first_id', 'has_more', 'last_id']);
        assert.deepStrictEqual(withHeader.json.data.map((m) => m.id), fullIds);
        for (const row of withHeader.json.data) {
          assert.deepStrictEqual(Object.keys(row).sort(), ['created_at', 'display_name', 'id', 'type']);
          assert.strictEqual(row.type, 'model');
          assert.ok(typeof row.display_name === 'string' && row.display_name.length > 0);
          cm.assertRecentIso(row.created_at, 'created_at');
        }
        assert.strictEqual(withHeader.json.has_more, false);
        // x-api-key 不是 anthropic-version 的替代判据
        const xKeyOnly = await request(port, 'GET', '/v1/models', { 'x-api-key': TOKENS.env });
        assert.strictEqual(xKeyOnly.status, 200, xKeyOnly.text);
        assert.strictEqual(xKeyOnly.json.object, 'list');
        assert.strictEqual(xKeyOnly.json.data[0].type, undefined);
      });

      cell = cm.cellId(entry.id, 'anthropic', 'anthropic-version-error-shape');
      await runCell(t, cell, async () => {
        const noKeyNoHdr = await request(port, 'GET', '/v1/models', {});
        cm.assertEnvelope('openai', noKeyNoHdr, {
          status: 401, oaiType: 'authentication_error', message: 'Invalid or missing API key', code: 'unknown_key',
        });
        const noKeyHdr = await request(port, 'GET', '/v1/models', { 'anthropic-version': '2023-06-01' });
        cm.assertEnvelope('anthropic', noKeyHdr, {
          status: 401, anthType: 'authentication_error', message: 'Invalid or missing API key', code: 'unknown_key',
        });
        const nfNoHdr = await request(port, 'GET', '/v1/models/nope', auth());
        assert.strictEqual(nfNoHdr.status, 404, nfNoHdr.text);
        assert.deepStrictEqual(nfNoHdr.json, {
          error: {
            message: "The model 'nope' does not exist", type: 'invalid_request_error',
            param: 'model', code: 'model_not_found',
          },
        });
        const nfHdr = await request(port, 'GET', '/v1/models/nope', anthAuth());
        assert.strictEqual(nfHdr.status, 404, nfHdr.text);
        assert.deepStrictEqual(nfHdr.json, {
          type: 'error', error: { type: 'not_found_error', message: 'model: nope' },
        });
        const limitNoHdr = await request(port, 'GET', '/v1/models?limit=0', auth());
        assert.strictEqual(limitNoHdr.status, 200, limitNoHdr.text);
        assert.strictEqual(limitNoHdr.json.object, 'list');
        const limitHdr = await request(port, 'GET', '/v1/models?limit=0', anthAuth());
        assert.strictEqual(limitHdr.status, 400, limitHdr.text);
        assert.deepStrictEqual(limitHdr.json, {
          type: 'error', error: { type: 'invalid_request_error', message: 'limit 必须是正整数' },
        });
        const otherHdr = await request(port, 'GET', '/v1/nope', anthAuth());
        assert.strictEqual(otherHdr.status, 404, otherHdr.text);
        assert.deepStrictEqual(otherHdr.json, {
          error: { message: 'Not found: /v1/nope', type: 'invalid_request_error' },
        });
      });

      cell = cm.cellId(entry.id, 'anthropic', 'anthropic-version-bad-percent');
      await runCell(t, cell, async () => {
        const noHdr = await request(port, 'GET', '/v1/models/%E0%A4%A', auth());
        assert.strictEqual(noHdr.status, 400, noHdr.text);
        assert.deepStrictEqual(noHdr.json, {
          error: { message: '模型 id 的百分号编码不合法', type: 'invalid_request_error', code: 'invalid_model_id' },
        });
        const hdr = await request(port, 'GET', '/v1/models/%E0%A4%A', anthAuth());
        assert.strictEqual(hdr.status, 400, hdr.text);
        assert.deepStrictEqual(hdr.json, {
          type: 'error', error: { type: 'invalid_request_error', message: '模型 id 的百分号编码不合法' },
        });
      });

      cell = cm.cellId(entry.id, 'anthropic', 'auth-alias-paths');
      await runCell(t, cell, async () => {
        const paths = [
          ['/messages', { messages: [{ role: 'user', content: 'hi' }] }],
          ['/api/v1/messages', { messages: [{ role: 'user', content: 'hi' }] }],
          ['/messages/count_tokens', { messages: [{ role: 'user', content: 'hi' }] }],
          ['/api/v1/messages/count_tokens', { messages: [{ role: 'user', content: 'hi' }] }],
        ];
        for (const [p, b] of paths) {
          const r = await request(port, 'POST', p, {}, b);
          cm.assertEnvelope('anthropic', r, {
            status: 401, anthType: 'authentication_error', message: 'Invalid or missing API key', code: 'unknown_key',
          });
        }
      });
    }

    // ---------- C. 凭据载体等价矩阵（entry × protocol） ----------
    for (const entry of cm.ENTRIES) {
      for (const protocol of cm.PROTOCOL_IDS) {
        const cell = cm.cellId(entry.id, protocol, 'auth-carriers');
        await runCell(t, cell, async () => {
          const port = portOf(entry.id);
          const endpoint = protocol === 'openai'
            ? { method: 'GET', path: '/v1/models', body: undefined }
            : protocol === 'anthropic'
              ? {
                method: 'POST', path: '/v1/messages/count_tokens',
                body: { model: 'model-text', system: 'hello world', messages: [{ role: 'user', content: 'hello world' }] },
              }
              : { method: 'GET', path: '/v1beta/models', body: undefined };
          const variants = {
            bearer: () => ({ headers: auth(), path: endpoint.path }),
            xApiKey: () => ({ headers: { 'x-api-key': TOKENS.env }, path: endpoint.path }),
            xGoogApiKey: () => ({ headers: { 'x-goog-api-key': TOKENS.env }, path: endpoint.path }),
            apiKey: () => ({ headers: { 'api-key': TOKENS.env }, path: endpoint.path }),
            queryKey: () => ({ headers: {}, path: endpoint.path + '?key=' + encodeURIComponent(TOKENS.env) }),
          };
          let canonical = null;
          for (const [name, mk] of Object.entries(variants)) {
            const v = mk();
            const r = await request(port, endpoint.method, v.path, v.headers, endpoint.body);
            assert.strictEqual(r.status, 200, name + ' ' + r.status + ' ' + r.text);
            if (protocol === 'anthropic') {
              assert.deepStrictEqual(r.json, { type: 'count_tokens_result', input_tokens: 10 }, name);
              if (!canonical) canonical = r.json;
              assert.deepStrictEqual(r.json, canonical, name + ' 与 bearer 载荷一致');
            } else {
              const sig = cm.stableListSignature(protocol, r.json);
              assert.ok(sig.ids.length > 0, '清单非空');
              if (!canonical) canonical = sig;
              assert.deepStrictEqual(sig, canonical, name + ' 与 bearer 载荷一致');
            }
          }
          const invalidSpec = {
            status: 401, oaiType: 'authentication_error', anthType: 'authentication_error',
            message: 'Invalid or missing API key', code: 'unknown_key',
          };
          // 坏头 + 好 query：不回落 query（头优先）
          const badHdrGoodQuery = await request(port, endpoint.method,
            endpoint.path + '?key=' + encodeURIComponent(TOKENS.env), { 'x-api-key': 'wrong-key' }, endpoint.body);
          cm.assertEnvelope(protocol, badHdrGoodQuery, invalidSpec);
          // 好头 + 坏 query：头优先成功
          const goodHdrBadQuery = await request(port, endpoint.method,
            endpoint.path + '?key=wrong-query', auth(), endpoint.body);
          assert.strictEqual(goodHdrBadQuery.status, 200, goodHdrBadQuery.status + ' ' + goodHdrBadQuery.text);
          // 坏 Bearer + 好 x-api-key：Bearer 优先失败
          const badBearer = await request(port, endpoint.method, endpoint.path,
            { Authorization: 'Bearer wrong-bearer', 'x-api-key': TOKENS.env }, endpoint.body);
          cm.assertEnvelope(protocol, badBearer, invalidSpec);
        });
      }
    }

    // ---------- D. count_tokens 跨入口矩阵 ----------
    const simpleAnthBody = { model: 'model-text', system: 'hello world', messages: [{ role: 'user', content: 'hello world' }] };
    const richAnthBody = {
      model: 'model-text',
      system: 'hello world',
      messages: [{ role: 'user', content: 'hello world' }],
      tools: [{ name: 'read', description: 'read file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
    };
    const bigAnth = { model: 'model-text', messages: [{ role: 'user', content: 'x'.repeat(1.1 * 1024 * 1024) }] };
    const bigGoogle = { contents: [{ parts: [{ text: 'x'.repeat(1.2 * 1024 * 1024) }] }] };
    for (const entry of cm.ENTRIES) {
      const port = portOf(entry.id);

      let cell = cm.cellId(entry.id, 'anthropic', 'count-tokens-success');
      await runCell(t, cell, async () => {
        for (const p of ['/v1/messages/count_tokens', '/messages/count_tokens', '/api/v1/messages/count_tokens']) {
          const r = await request(port, 'POST', p, auth(), simpleAnthBody);
          assert.strictEqual(r.status, 200, p + ' ' + r.text);
          assert.deepStrictEqual(r.json, { type: 'count_tokens_result', input_tokens: 10 });
        }
        const rich = await request(port, 'POST', '/v1/messages/count_tokens', auth(), richAnthBody);
        assert.strictEqual(rich.status, 200, rich.text);
        assert.deepStrictEqual(rich.json, { type: 'count_tokens_result', input_tokens: 28 });
        const empty = await request(port, 'POST', '/v1/messages/count_tokens', auth(), {});
        assert.strictEqual(empty.status, 200, empty.text);
        assert.deepStrictEqual(empty.json, { type: 'count_tokens_result', input_tokens: 0 });
        const unknownModel = await request(port, 'POST', '/v1/messages/count_tokens', auth(),
          { model: 'no-such-model', system: 'hello world', messages: [{ role: 'user', content: 'hello world' }] });
        assert.strictEqual(unknownModel.status, 200, unknownModel.text);
        assert.deepStrictEqual(unknownModel.json, { type: 'count_tokens_result', input_tokens: 10 });
      });

      cell = cm.cellId(entry.id, 'anthropic', 'count-tokens-errors');
      await runCell(t, cell, async () => {
        const noKey = await request(port, 'POST', '/v1/messages/count_tokens', {}, simpleAnthBody);
        cm.assertEnvelope('anthropic', noKey, {
          status: 401, anthType: 'authentication_error', message: 'Invalid or missing API key', code: 'unknown_key',
        });
        const badJson = await request(port, 'POST', '/v1/messages/count_tokens', auth(), '{bad');
        cm.assertEnvelope('anthropic', badJson, {
          status: 400, anthType: 'invalid_request_error', message: /^Invalid JSON body: /,
        });
        const shape = await request(port, 'POST', '/v1/messages/count_tokens', auth(), { messages: 5 });
        cm.assertEnvelope('anthropic', shape, {
          status: 400, anthType: 'invalid_request_error', message: 'messages 必须是数组',
        });
        const top = await request(port, 'POST', '/v1/messages/count_tokens', auth(), '[]');
        cm.assertEnvelope('anthropic', top, {
          status: 400, anthType: 'invalid_request_error',
          message: 'Invalid JSON body: "[]" (top-level JSON value must be an object)',
        });
        const big = await request(port, 'POST', '/v1/messages/count_tokens', auth(), bigAnth);
        cm.assertEnvelope('anthropic', big, {
          status: 413, anthType: 'invalid_request_error', message: 'Request body too large',
        });
        assert.strictEqual(big.headers.connection, 'close', '413 必须带 Connection: close');
      });

      cell = cm.cellId(entry.id, 'google', 'count-tokens-success');
      await runCell(t, cell, async () => {
        const body = { contents: [{ parts: [{ text: 'hello world' }] }] };
        const r = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth(), body);
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.json, { totalTokens: 7 });
        const empty = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth(), {});
        assert.strictEqual(empty.status, 200, empty.text);
        assert.deepStrictEqual(empty.json, { totalTokens: 0 });
        const unknown = await request(port, 'POST', '/v1beta/models/no-such-model:countTokens', auth(), body);
        assert.strictEqual(unknown.status, 200, unknown.text);
        assert.deepStrictEqual(unknown.json, { totalTokens: 7 });
      });

      cell = cm.cellId(entry.id, 'google', 'count-tokens-errors');
      await runCell(t, cell, async () => {
        const body = { contents: [{ parts: [{ text: 'hello world' }] }] };
        const noKey = await request(port, 'POST', '/v1beta/models/model-text:countTokens', {}, body);
        cm.assertEnvelope('google', noKey, {
          status: 401, oaiType: 'authentication_error', message: 'Invalid or missing API key', code: 'unknown_key',
        });
        const badJson = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth(), '{bad');
        cm.assertEnvelope('google', badJson, {
          status: 400, googleStatus: 'INVALID_ARGUMENT', message: /^Invalid JSON body: /,
        });
        const shape = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth(), { contents: 5 });
        cm.assertEnvelope('google', shape, {
          status: 400, googleStatus: 'INVALID_ARGUMENT', message: 'contents 必须是数组',
        });
        const top = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth(), '[]');
        cm.assertEnvelope('google', top, {
          status: 400, googleStatus: 'INVALID_ARGUMENT',
          message: 'Invalid JSON body: "[]" (top-level JSON value must be an object)',
        });
        const big = await request(port, 'POST', '/v1beta/models/model-text:countTokens', auth(), bigGoogle);
        cm.assertEnvelope('google', big, {
          status: 413, googleStatus: 'INVALID_ARGUMENT', message: 'Request body too large',
        });
        assert.strictEqual(big.headers.connection, 'close', '413 必须带 Connection: close');
        for (const [method, p, b] of [
          ['GET', '/v1beta/models/%E0%A4%A', undefined],
          ['POST', '/v1beta/models/%E0%A4%A:generateContent', { contents: [{ parts: [{ text: 'hi' }] }] }],
          ['POST', '/v1beta/models/%E0%A4%A:countTokens', { contents: [{ parts: [{ text: 'hi' }] }] }],
        ]) {
          const bad = await request(port, method, p, auth(), b);
          cm.assertEnvelope('google', bad, {
            status: 400, googleStatus: 'INVALID_ARGUMENT', message: '模型名百分号编码不合法',
          });
        }
      });
    }

    // ---------- E. 错误封套矩阵（13 场景 × 6 组合） ----------
    for (const scenario of SCENARIOS) {
      for (const entry of cm.ENTRIES) {
        for (const protocol of cm.PROTOCOL_IDS) {
          const cell = cm.cellId(entry.id, protocol, scenario.id);
          await runCell(t, cell, async () => {
            await scenario.run({ port: portOf(entry.id), protocol, entryId: entry.id });
          });
        }
      }
    }

    // ---------- F. Key 约束下的模型发现（entry × protocol） ----------
    for (const entry of cm.ENTRIES) {
      for (const protocol of cm.PROTOCOL_IDS) {
        const cell = cm.cellId(entry.id, protocol, 'key-discovery');
        await runCell(t, cell, async () => {
          const port = portOf(entry.id);
          const listIds = async (token) => {
            if (protocol === 'openai') {
              const r = await request(port, 'GET', '/v1/models', auth(token));
              assert.strictEqual(r.status, 200, r.text);
              assert.strictEqual(r.json.object, 'list');
              for (const row of r.json.data) {
                assert.strictEqual(row.object, 'model');
                assert.ok(typeof row.id === 'string' && row.id.length > 0);
              }
              return r.json.data.map((m) => m.id);
            }
            if (protocol === 'anthropic') {
              const r = await request(port, 'GET', '/v1/models', anthAuth(token));
              assert.strictEqual(r.status, 200, r.text);
              assert.deepStrictEqual(Object.keys(r.json).sort(), ['data', 'first_id', 'has_more', 'last_id']);
              for (const row of r.json.data) {
                assert.strictEqual(row.type, 'model');
                assert.ok(typeof row.id === 'string' && row.id.length > 0);
              }
              return r.json.data.map((m) => m.id);
            }
            const r = await request(port, 'GET', '/v1beta/models', auth(token));
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(Array.isArray(r.json.models));
            for (const row of r.json.models) {
              assert.ok(row.name.startsWith('models/'));
              assert.ok(typeof row.model_call_name === 'string' && row.model_call_name.length > 0);
            }
            return r.json.models.map((m) => m.model_call_name);
          };
          assert.deepStrictEqual(await listIds(TOKENS.channel), [], '异通道 Key 清单为空');
          assert.deepStrictEqual(await listIds(TOKENS.intl), [], 'intl Key 清单为空（搭子纯国内）');
          assert.deepStrictEqual(await listIds(TOKENS.allowText), ['model-text'], '白名单 Key 只看到 model-text');

          const retrieveUrl = (id) => (protocol === 'google' ? '/v1beta/models/' + id : '/v1/models/' + id);
          const retrieveHeaders = (token) => (protocol === 'anthropic' ? anthAuth(token) : auth(token));
          const ok = await request(port, 'GET', retrieveUrl('model-text'), retrieveHeaders(TOKENS.allowText));
          assert.strictEqual(ok.status, 200, ok.text);
          if (protocol === 'openai') {
            assert.strictEqual(ok.json.id, 'model-text');
            assert.strictEqual(ok.json.object, 'model');
          } else if (protocol === 'anthropic') {
            assert.strictEqual(ok.json.type, 'model');
            assert.strictEqual(ok.json.id, 'model-text');
          } else {
            assert.strictEqual(ok.json.model_call_name, 'model-text');
            assert.strictEqual(ok.json.name, 'models/model-text');
          }
          const denied = await request(port, 'GET', retrieveUrl('glm-53'), retrieveHeaders(TOKENS.allowText));
          assert.strictEqual(denied.status, 404, denied.text);
          if (protocol === 'openai') {
            assert.strictEqual(denied.json.error.code, 'model_not_found');
            assert.strictEqual(denied.json.error.type, 'invalid_request_error');
          } else if (protocol === 'anthropic') {
            assert.deepStrictEqual(denied.json, {
              type: 'error', error: { type: 'not_found_error', message: 'model: glm-53' },
            });
          } else {
            assert.deepStrictEqual(denied.json, {
              error: {
                code: 404,
                message: 'models/glm-53 is not found for API version v1beta, or is not supported for generateContent.',
                status: 'NOT_FOUND',
              },
            });
          }

          const postBody = protocol === 'google'
            ? { contents: [{ parts: [{ text: 'hi' }] }] }
            : { model: 'glm-53', messages: [{ role: 'user', content: 'hi' }] };
          const postPath = protocol === 'google' ? '/v1beta/models/glm-53:generateContent' : PATHS[protocol];
          const deniedPost = await request(port, 'POST', postPath, auth(TOKENS.allowText), postBody);
          cm.assertEnvelope(protocol, deniedPost, {
            status: 403, oaiType: 'authentication_error', anthType: 'permission_error',
            message: 'API key rejected: model_not_allowed', code: 'model_not_allowed',
          });
        });
      }
    }

    // ---------- G. 重复 /v1 前缀提示（entry，OpenAI 形状） ----------
    for (const entry of cm.ENTRIES) {
      const cell = cm.cellId(entry.id, 'openai', 'duplicated-v1-404');
      await runCell(t, cell, async () => {
        const r = await request(portOf(entry.id), 'GET', '/v1/v1/models', auth());
        assert.strictEqual(r.status, 404, r.text);
        assert.strictEqual(r.json.type, undefined);
        assert.strictEqual(r.json.error.type, 'invalid_request_error');
        assert.strictEqual(r.json.error.code, 'duplicated_v1_prefix');
        assert.deepStrictEqual(r.json.error.hint, { received: '/v1/v1/models', expected: '/v1/models' });
        assert.match(r.json.error.message, /\/v1 重复了/);
        assert.match(r.json.error.message, /http:\/\/<host>:<port>\/v1/);
      });
    }
  } finally {
    s9080.child.kill();
    s9084.child.kill();
  }
});

// ============================ 2. 暂停矩阵（6 格） ============================

test('跨协议契约矩阵：全站暂停 503（9080 × 9084 × OpenAI / Anthropic / Google，6 格）', async (t) => {
  const data9080 = makeData('paused-9080', true);
  const data9084 = makeData('paused-9084', true);
  const s9080 = await startEntry('9080', data9080);
  const s9084 = await startEntry('9084', data9084);
  const ports = { '9080': s9080.port, '9084': s9084.port };
  try {
    assert.ok(s9080.up && s9084.up, '暂停态两入口应在 12s 内就绪（/health 仍 200）');
    for (const entry of cm.ENTRIES) {
      for (const protocol of cm.PROTOCOL_IDS) {
        const cell = cm.cellId(entry.id, protocol, 'paused-503');
        await runCell(t, cell, async () => {
          const port = ports[entry.id];
          const health = await request(port, 'GET', '/health');
          assert.strictEqual(health.status, 200, '暂停时 /health 仍 200');
          assert.strictEqual(health.json.status, 'ok');
          const r = await request(port, 'POST', PATHS[protocol], auth(), BODIES[protocol]);
          const msg = '服务已暂停（管理端 → 运行时开关解除）';
          if (protocol === 'google') {
            cm.assertEnvelope('google', r, { status: 503, googleStatus: 'UNAVAILABLE', message: msg });
          } else {
            cm.assertEnvelope(protocol, r, {
              status: 503, oaiType: 'api_error', anthType: 'api_error', message: msg, code: 'service_paused',
            });
          }
        });
      }
    }
  } finally {
    s9080.child.kill();
    s9084.child.kill();
  }
});
