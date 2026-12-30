// src/dumate-body-fix.js - 搭子网关严格请求体的等价修形（2026-12-17，P0-3）
//
// 来源（nircikt/magpie-dumate `src/schema-fix.mjs`，MIT，2026-12-08 真机 400）：
//   kimi-k31 → malformed_json: tools.function.parameters.type must be "object"
//   deepseek-v41-flash / qwen4-max → invalid_argument
// 网关（尤其千帆/tp.sdns 兼容后端）比 OpenAI 官方严格：
//   · tools[].function.parameters 必须是 {type:"object", properties:{…}}
//   · 不接受数组 type、布尔 schema、required 里出现非字符串/未声明属性
//   · tool_calls[].function.arguments 必须是字符串
// 另外 `MYCF711/magpie-dumate-plus` issue #3 实测：消息历史里的 `name` 超过
// 128 字符会 400 `string_above_max_length`（`clampName` / `clampBodyNames`）。
//
// 原则：只做「让它合法」的等价改写，不改语义、不删用户内容。
// 注意：故意**不改工具声明的 name**（不规范化字符、不截断）——改名会让模型按
// 新名调用而客户端按原名匹配，直接把工具废掉；128 截断也只作用于消息里的
// name（plus 的同款边界）。工具重复名丢弃（同名的第二条永远无法被单独选中）。
'use strict';

const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');

/** 用 defineProperty 写自有属性，避免 "__proto__" 被 Object.prototype setter 吞掉 */
function setOwn(target, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

/** 递归修 JSON Schema，返回新对象 */
function fixJsonSchema(schema, depth = 0) {
  if (depth > 12) return { type: 'object', properties: {} };
  if (schema === true || schema === false || schema === null || schema === undefined) {
    return { type: 'object', properties: {} };
  }
  if (typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const out = { ...schema };

  if (Array.isArray(out.type)) {
    const first = out.type.find((t) => typeof t === 'string' && t !== 'null');
    if (typeof first === 'string') out.type = first;
    else if (out.type.includes('null')) out.type = 'null';
    else out.type = 'object';
  }
  if (typeof out.type !== 'string' || !out.type) {
    const combo = ['anyOf', 'oneOf', 'allOf'].find((k) => Array.isArray(out[k]) && out[k].length);
    if (out.properties || out.required) out.type = 'object';
    else if (out.items !== undefined) out.type = 'array';
    else if (combo) {
      // 组合键自身就是约束；不额外加 type（包括 nullable union）
      delete out.type;
    } else if (out.enum !== undefined || out.const !== undefined) {
      const vals = Array.isArray(out.enum) ? out.enum : [out.const];
      const kinds = [...new Set(vals.map((v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)))]
        .filter((k) => ['string', 'number', 'boolean', 'object', 'array'].includes(k));
      if (kinds.length === 1) out.type = kinds[0];
      else delete out.type;
    } else out.type = 'string';
  }

  if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
    const props = {};
    for (const [k, v] of Object.entries(out.properties)) {
      setOwn(props, k, fixJsonSchema(v, depth + 1));
    }
    out.properties = props;
  } else if (out.type === 'object') {
    out.properties = {};
  } else {
    delete out.properties;
  }

  if (Array.isArray(out.items)) {
    out.items = out.items.map((s) => fixJsonSchema(s, depth + 1));
  } else if (out.items !== undefined) {
    out.items = fixJsonSchema(out.items, depth + 1);
  }

  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (out[key] === undefined) continue;
    if (Array.isArray(out[key])) out[key] = out[key].map((s) => fixJsonSchema(s, depth + 1));
    else delete out[key];
  }

  if (out.required !== undefined) {
    let req = Array.isArray(out.required) ? out.required.filter((x) => typeof x === 'string') : [];
    if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
      const declared = Object.keys(out.properties);
      if (out.additionalProperties === false || declared.length === 0) {
        req = req.filter((k) => declared.includes(k));
      }
    }
    if (req.length) out.required = req;
    else delete out.required;
  }

  delete out.$schema;
  delete out.$id;
  delete out.$defs;
  delete out.definitions;
  delete out.examples;
  delete out.exclusiveMinimum;
  delete out.exclusiveMaximum;

  return out;
}

/** 内联本地 $ref（#/$defs/… / #/definitions/…），带环守卫；解不开的删掉降级 */
function inlineLocalRefs(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const defs = { ...(schema.$defs ?? {}), ...(schema.definitions ?? {}) };
  const resolve = (ref) => {
    if (typeof ref !== 'string') return undefined;
    const m = ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/);
    if (!m) return undefined;
    const segs = m[1].split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    let cur = defs;
    for (const seg of segs) {
      if (!cur || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = cur[seg];
    }
    return cur;
  };
  const walk = (node, seen) => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((n) => walk(n, seen));
    if (typeof node.$ref === 'string') {
      const { $ref, ...rest } = node;
      const walkedRest = walk(rest, seen);
      if (seen.has(node.$ref)) return walkedRest;
      const target = resolve(node.$ref);
      if (target && typeof target === 'object') {
        return { ...walk(target, new Set([...seen, node.$ref])), ...walkedRest };
      }
      return walkedRest;
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) setOwn(out, k, walk(v, seen));
    return out;
  };
  return walk(schema, new Set());
}

/** 工具名只做「是字符串且非空」检查；不改写（改写的响应侧回映射由调用方决定） */
function cleanToolName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim() ? raw : '';
}

/** 修单个 tool；返回 null 表示无法修（无名/非对象），调用方丢弃 */
function fixTool(tool) {
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return null;
  let fn;
  if (tool.function && typeof tool.function === 'object' && !Array.isArray(tool.function)) {
    fn = { ...tool.function };
  } else if (typeof tool.name === 'string') {
    // 扁平形状 {type:"function", name, description, parameters} → 嵌套
    fn = {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: tool.strict,
    };
  } else {
    return null;
  }
  const name = cleanToolName(fn.name);
  if (!name) return null;
  fn.name = name;
  if (fn.description !== undefined && typeof fn.description !== 'string') {
    fn.description = String(fn.description);
  }
  const fixed = fixJsonSchema(inlineLocalRefs(fn.parameters));
  fixed.type = 'object';
  if (!fixed.properties || typeof fixed.properties !== 'object' || Array.isArray(fixed.properties)) {
    fixed.properties = {};
  }
  if (!Object.keys(fixed.properties).length) {
    for (const key of ['anyOf', 'oneOf', 'allOf']) {
      const branches = (Array.isArray(fixed[key]) ? fixed[key] : [])
        .filter((b) => b && typeof b === 'object' && !Array.isArray(b)
          && b.properties && typeof b.properties === 'object' && Object.keys(b.properties).length);
      if (!branches.length) continue;
      const merged = {};
      for (const b of branches) for (const [k, v] of Object.entries(b.properties)) setOwn(merged, k, v);
      fixed.properties = merged;
      if (key === 'allOf' && !fixed.required) {
        const req = [...new Set(branches.flatMap((b) => (Array.isArray(b.required) ? b.required : [])))]
          .filter((k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(merged, k));
        if (req.length) fixed.required = req;
      }
      break;
    }
  }
  fn.parameters = fixed;
  if (fn.strict !== undefined && typeof fn.strict !== 'boolean') delete fn.strict;
  return { type: 'function', function: fn };
}

/** 修 tool_calls[].function.arguments（必须是字符串；空 → "{}"） */
function fixToolCall(tc) {
  if (!tc || typeof tc !== 'object') return tc;
  const fn = tc.function;
  if (!fn || typeof fn !== 'object') return tc;
  if (typeof fn.arguments === 'string') {
    if (!fn.arguments.trim()) return { ...tc, function: { ...fn, arguments: '{}' } };
    return tc;
  }
  if (fn.arguments === undefined || fn.arguments === null) {
    return { ...tc, function: { ...fn, arguments: '{}' } };
  }
  let text;
  try { text = JSON.stringify(fn.arguments); } catch (e) { text = '{}'; }
  return { ...tc, function: { ...fn, arguments: text } };
}

// ---------------- name 128 字符上限（plus issue #3） ----------------

const NAME_MAX = 128;
const INVISIBLE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g;

/** 单个 name：去不可见字符，超 128 截断并带 sha256 8 位后缀（幂等，防碰撞） */
function clampName(value) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(INVISIBLE, '');
  if (!cleaned) return undefined;
  if (cleaned.length <= NAME_MAX) return cleaned === value ? undefined : cleaned;
  const digest = crypto.createHash('sha256').update(cleaned).digest('hex').slice(0, 8);
  const keep = NAME_MAX - 8 - 1;
  return `${cleaned.slice(0, keep)}_${digest}`;
}

/**
 * 就地归一化请求体里所有消息侧 `name` 位置。返回 {changed, clamped}。
 * **故意不动** tools[].function.name / tool_choice.function.name（声明目录改名会让
 * 模型按新名调用、客户端按原名匹配→工具失灵；plus 同款边界）。
 */
function clampBodyNames(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { changed: false, clamped: 0 };
  let clamped = 0;
  const apply = (holder, key = 'name') => {
    if (!holder || typeof holder !== 'object') return;
    const next = clampName(holder[key]);
    if (next === undefined) return;
    holder[key] = next;
    clamped += 1;
  };
  const walkContent = (content) => {
    if (!Array.isArray(content)) return;
    for (const part of content) if (part && typeof part === 'object') apply(part);
  };
  const walkMessage = (m) => {
    if (!m || typeof m !== 'object') return;
    apply(m);
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc && tc.function && typeof tc.function === 'object') apply(tc.function);
      }
    }
    walkContent(m.content);
  };
  if (Array.isArray(body.messages)) for (const m of body.messages) walkMessage(m);
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!item || typeof item !== 'object') continue;
      apply(item);
      walkContent(item.content);
    }
  }
  return { changed: clamped > 0, clamped };
}

// ---------------- 整包修形 ----------------

/**
 * 原地修一个 OpenAI 形状请求体。返回 {changed, dropped}。
 * 只对搭子链路调用（server.js 的 needsModelMap 分支）。
 */
function apply(body) {
  const result = { changed: false, dropped: [] };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return result;
  const dropped = result.dropped;
  let changed = false;

  // ① tools：空数组/非数组删掉；逐工具修
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length === 0) {
      delete body.tools;
      changed = true;
    } else {
      const fixedTools = [];
      const seenNames = new Set();
      for (const t of body.tools) {
        const f = fixTool(t);
        if (!f) {
          dropped.push((t && t.function && t.function.name) || (t && t.name) || '<unnamed>');
          continue;
        }
        if (seenNames.has(f.function.name)) {
          dropped.push(f.function.name);
          continue;
        }
        seenNames.add(f.function.name);
        fixedTools.push(f);
      }
      if (!fixedTools.length) {
        delete body.tools;
        changed = true;
      } else if (!isDeepStrictEqual(fixedTools, body.tools)) {
        body.tools = fixedTools;
        changed = true;
      }
    }
  }

  // ② tool_choice：无工具时删对象/required；对象指向不存在的工具时删；字符串合法枚举保留
  if (body.tool_choice !== undefined) {
    const tc = body.tool_choice;
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    if (typeof tc === 'string') {
      if (!hasTools && tc === 'required') {
        delete body.tool_choice;
        changed = true;
      }
    } else if (!tc || typeof tc !== 'object' || Array.isArray(tc) || !hasTools) {
      delete body.tool_choice;
      changed = true;
    } else {
      const flat = !tc.function && typeof tc.name === 'string';
      const n = flat ? tc.name : (tc.function && tc.function.name);
      if (typeof n !== 'string' || !body.tools.some((t) => t && t.function && t.function.name === n)) {
        delete body.tool_choice;
        changed = true;
      }
    }
  }

  // ③ messages：tool_calls.arguments 转字符串；纯工具 assistant 轮 content:null
  if (Array.isArray(body.messages)) {
    const msgs = body.messages.map((m) => {
      if (!m || typeof m !== 'object' || Array.isArray(m)) return m;
      let next = m;
      // 搭子上游不认 OpenAI 的 developer 角色（400 unknown role developer. invalid messages. bad request），
      // 与 workbuddy / traework 通道一致，等价归一为 system。
      if (m.role === 'developer') next = { ...next, role: 'system' };
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        const tcs = m.tool_calls.map(fixToolCall);
        if (!isDeepStrictEqual(tcs, m.tool_calls)) next = { ...next, tool_calls: tcs };
        if (next.content === undefined || next.content === null || next.content === '') {
          if (next.content !== null) next = { ...next, content: null };
        }
      }
      return next;
    });
    if (!isDeepStrictEqual(msgs, body.messages)) {
      body.messages = msgs;
      changed = true;
    }
  }

  // ④ parallel_tool_calls 这些后端不认（nircikt 同款）
  if (body.parallel_tool_calls !== undefined) {
    delete body.parallel_tool_calls;
    changed = true;
  }

  // ⑤ 消息侧 name 128 上限
  const clamped = clampBodyNames(body);
  if (clamped.changed) changed = true;

  result.changed = changed;
  return result;
}

module.exports = {
  apply,
  fixJsonSchema,
  inlineLocalRefs,
  fixTool,
  fixToolCall,
  clampName,
  clampBodyNames,
  NAME_MAX,
};
