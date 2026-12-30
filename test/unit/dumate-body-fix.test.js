// test/unit/dumate-body-fix.test.js - 搭子严格请求体修形（P0-3）
// 规则来源：nircikt/magpie-dumate schema-fix（2026-12-08 真机 400）
//        + MYCF711/magpie-dumate-plus name-clamp（issue #3 真机 400）
const { test } = require('node:test');
const assert = require('node:assert');
const fix = require('../../src/dumate-body-fix');

function tool(name, parameters) {
  return { type: 'function', function: { name, description: 'd', parameters } };
}

test('tools.function.parameters 缺 type → 补 object；布尔/null schema → 合法 object', () => {
  const body = {
    tools: [
      tool('a', { properties: { q: { type: 'string' } } }),
      tool('b', true),
      tool('c', null),
    ],
    messages: [{ role: 'user', content: 'hi' }],
  };
  fix.apply(body);
  for (const t of body.tools) {
    assert.equal(t.function.parameters.type, 'object');
    assert.equal(typeof t.function.parameters.properties, 'object');
  }
  assert.deepEqual(body.tools[0].function.parameters.properties, { q: { type: 'string' } });
  assert.deepEqual(body.tools[1].function.parameters, { type: 'object', properties: {} });
});

test('嵌套 type 数组收敛为单类型（保留 null 分支语义）', () => {
  const body = {
    tools: [tool('a', {
      type: 'object',
      properties: {
        x: { type: ['string', 'null'] },
        y: { type: ['null'] },
        z: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    })],
  };
  fix.apply(body);
  const p = body.tools[0].function.parameters.properties;
  assert.equal(p.x.type, 'string');
  assert.equal(p.y.type, 'null');
  assert.equal(p.z.type, undefined, '组合键不硬塞 type');
  assert.equal(p.z.anyOf.length, 2);
});

test('required 剔除未声明的悬空名字；$defs/$schema 删除前先内联本地 $ref', () => {
  const body = {
    tools: [tool('a', {
      type: 'object',
      $schema: 'http://json-schema.org/draft-07/schema#',
      additionalProperties: false,
      $defs: {
        Box: { type: 'object', properties: { count: { type: 'number' } } },
      },
      properties: {
        primary: { $ref: '#/$defs/Box' },
        sub: { $ref: '#/$defs/Box/properties/count' },
        keep: { type: 'string' },
      },
      required: ['keep', 'ghost', 123],
    })],
  };
  fix.apply(body);
  const params = body.tools[0].function.parameters;
  assert.equal(params.$defs, undefined);
  assert.equal(params.$schema, undefined);
  assert.deepEqual(params.properties.primary.properties, { count: { type: 'number' } });
  assert.equal(params.properties.sub.type, 'number');
  assert.deepEqual(params.required, ['keep']);
});

test('空 tools 删除；无工具时 required 删、none/auto 保留；悬空对象 tool_choice 删除', () => {
  const a = { tools: [], tool_choice: 'required', messages: [] };
  fix.apply(a);
  assert.equal(a.tools, undefined);
  assert.equal(a.tool_choice, undefined);

  const b = { tools: [], tool_choice: 'none', messages: [] };
  fix.apply(b);
  assert.equal(b.tool_choice, 'none', 'none 语义自洽，不能删成 auto');
  const c = { tools: [], tool_choice: 'auto', messages: [] };
  fix.apply(c);
  assert.equal(c.tool_choice, 'auto');

  const d = { tool_choice: { type: 'function', function: { name: 'missing' } }, messages: [] };
  fix.apply(d);
  assert.equal(d.tool_choice, undefined);

  const e = {
    tools: [tool('ok', { type: 'object', properties: {} })],
    tool_choice: { type: 'function', function: { name: 'missing' } },
    messages: [],
  };
  fix.apply(e);
  assert.equal(e.tool_choice, undefined);
});

test('扁平 tool 形状归一成嵌套；无名 tool 丢弃', () => {
  const body = {
    tools: [
      { type: 'function', name: 'flat', description: 'x', parameters: { type: 'object', properties: { a: { type: 'string' } } } },
      { type: 'function', function: { description: 'no-name' } },
    ],
    messages: [],
  };
  fix.apply(body);
  assert.equal(body.tools.length, 1);
  assert.equal(body.tools[0].function.name, 'flat');
  assert.deepEqual(body.tools[0].function.parameters.properties, { a: { type: 'string' } });
});

test('tool_calls.arguments 对象/空串 → 字符串；纯工具 assistant 轮 content:null', () => {
  const body = {
    messages: [
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: { a: 1 } } }] },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'f', arguments: '' } }] },
      { role: 'assistant', content: '你好', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'f', arguments: '{"x":1}' } }] },
    ],
  };
  fix.apply(body);
  assert.equal(body.messages[0].tool_calls[0].function.arguments, '{"a":1}');
  assert.equal(body.messages[0].content, null);
  assert.equal(body.messages[1].tool_calls[0].function.arguments, '{}');
  assert.equal(body.messages[2].content, '你好', '有正文的 assistant 轮不动');
});

test('developer 角色归一为 system（搭子上游 400 unknown role developer）', () => {
  const body = {
    messages: [
      { role: 'developer', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ],
  };
  const r = fix.apply(body);
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[1].role, 'user');
  assert.equal(r.changed, true);
  assert.equal(fix.apply(body).changed, false, '再次 apply 幂等');
});

test('消息侧 name 超 128 截断且带稳定哈希后缀；工具声明名不动', () => {
  const long1 = 'x'.repeat(200);
  const long2 = 'x'.repeat(199) + 'y';
  const body = {
    tools: [tool('x'.repeat(180), { type: 'object', properties: {} })],
    messages: [
      { role: 'user', name: long1, content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: long1, arguments: '{}' } }] },
      { role: 'user', name: long2, content: 'yo' },
    ],
  };
  fix.apply(body);
  assert.equal(body.tools[0].function.name, 'x'.repeat(180), '工具声明名不截断（改名会让客户端不认）');
  assert.equal(body.messages[0].name.length, 128);
  assert.match(body.messages[0].name, /^[x]+_[0-9a-f]{8}$/);
  assert.equal(body.messages[1].tool_calls[0].function.name, body.messages[0].name);
  assert.notEqual(body.messages[2].name, body.messages[0].name, '尾字符不同 → 哈希后缀不同');
  assert.equal(fix.clampName(body.messages[0].name), undefined, '幂等');
});

test('已合法的请求体不改动（changed=false）；__proto__ 属性保留为自有属性', () => {
  const valid = {
    model: 'model-text',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [tool('read_file', {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    })],
  };
  const snapshot = JSON.stringify(valid);
  const r = fix.apply(valid);
  assert.equal(r.changed, false);
  assert.equal(JSON.stringify(valid), snapshot);

  const body = JSON.parse('{"messages":[],"tools":[{"type":"function","function":{"name":"p","parameters":{"type":"object","properties":{"__proto__":{"type":"string"}}}}}]}');
  fix.apply(body);
  assert.ok(Object.prototype.hasOwnProperty.call(body.tools[0].function.parameters.properties, '__proto__'));
  assert.equal(body.tools[0].function.parameters.properties.__proto__.type, 'string');
});

test('非对象/畸形输入不抛', () => {
  assert.deepEqual(fix.apply(null), { changed: false, dropped: [] });
  assert.deepEqual(fix.apply('x'), { changed: false, dropped: [] });
  assert.deepEqual(fix.apply([]), { changed: false, dropped: [] });
});
