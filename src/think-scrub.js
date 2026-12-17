// src/think-scrub.js - 剥离上游混进 delta.content 的 <think> 推理文本（2026-12-17，P1-5 纯模块）
//
// 背景（社区 MYCF711/magpie-dumate-plus issue #1）：gpt-6-1-sol / gpt-6-2-astra
// 的 chat SSE 会把推理摘要以 `<think>…</think>` 文本混在 choices[].delta.content 里，
// 原样转发会让客户端把它当正文落盘、逐轮累积。这里做跨分片状态机：
//   · 标签可能被拆在相邻 chunk（`<thi` + `nk>`）；
//   · 大小写/属性/空格（`<THINK class="x">`、`</think >`）都认；
//   · 落单的 `</think>` 也剥离；未闭合的 `<think>` 丢弃到流尾；
//   · 只改 choices[].delta.content（非流式 message.content），其它字段原样；
//   · 默认丢弃，不转 reasoning_content。
//
// 当前只提供纯模块与单测，**尚未接入网关数据流**——按调研 P1-5，需先由模型
// 可用性探针确认 gpt-6-*/同类模型确实可用，再在 server.js/翻译层前接入并做
// 真实响应验证（避免误伤正常正文/usage/first_token_ms）。
'use strict';

// 已知会混 <think> 的模型（按调研只对这两个模型生效；未命中不处理）
const TARGET_MODELS = new Set(['gpt-6-1-sol', 'gpt-6-2-astra']);

function isTargetModel(name) {
  const base = String(name == null ? '' : name).trim().replace(/\[1M\]$/i, '').toLowerCase();
  return TARGET_MODELS.has(base);
}

const OPEN_HEAD = '<think';
const CLOSE_HEAD = '</think';
const TAG_RE = /<\/think\s*[^<>]*>|<think\s*[^<>]*>/gi;

/** text 末尾有多长是 tag 的前缀（跨 chunk 时保留半个标签），大小写不敏感。
 *  上限取 tag.length（不是 length-1）：chunk 可能恰好停在完整的 `<think` / `</think`
 *  上，还没等到 `>`/属性，此时整段都必须保留到下一块。 */
function pendingPrefix(text, tag) {
  const max = Math.min(text.length, tag.length);
  const lower = text.toLowerCase();
  const t = tag.toLowerCase();
  for (let k = max; k > 0; k -= 1) {
    if (lower.endsWith(t.slice(0, k))) return k;
  }
  return 0;
}

function nextTag(buf) {
  TAG_RE.lastIndex = 0;
  const m = TAG_RE.exec(buf);
  if (!m) return null;
  return {
    index: m.index,
    length: m[0].length,
    opens: !m[0].toLowerCase().startsWith(CLOSE_HEAD),
  };
}

/** 创建一个跨分片状态机：push(text, final=false) → 可安全输出的正文 */
function createThinkScrubber() {
  let buf = '';
  let inThink = false;
  return {
    push(text, final = false) {
      buf += String(text == null ? '' : text);
      let out = '';
      for (;;) {
        if (inThink) {
          const tag = nextTag(buf);
          // 只有闭合标签结束推理段；段内出现的 <think> 直接吞掉
          if (tag && !tag.opens) {
            buf = buf.slice(tag.index + tag.length);
            inThink = false;
            continue;
          }
          if (tag && tag.opens) {
            buf = buf.slice(tag.index + tag.length);
            continue;
          }
          // 未闭合：丢弃到流尾；非 final 保留可能是闭合标签前缀的尾部
          const keep = final ? 0 : pendingPrefix(buf, CLOSE_HEAD);
          buf = keep ? buf.slice(buf.length - keep) : '';
          return out;
        }
        const tag = nextTag(buf);
        if (tag) {
          out += buf.slice(0, tag.index);
          buf = buf.slice(tag.index + tag.length);
          if (tag.opens) inThink = true;
          continue;
        }
        if (final) {
          out += buf;
          buf = '';
          return out;
        }
        const keep = Math.max(pendingPrefix(buf, OPEN_HEAD), pendingPrefix(buf, CLOSE_HEAD));
        out += keep ? buf.slice(0, buf.length - keep) : buf;
        buf = keep ? buf.slice(buf.length - keep) : '';
        return out;
      }
    },
  };
}

/** 重写一个 SSE 帧（多行）；只有 delta.content 真正变化时才重写 data 行 */
function rewriteSseFrame(frame, scrubbers) {
  const lines = String(frame).split('\n');
  let changed = false;
  const out = lines.map((line) => {
    const cr = line.endsWith('\r') ? '\r' : '';
    const bare = cr ? line.slice(0, -1) : line;
    if (!bare.startsWith('data:')) return line;
    const payload = bare.slice(5).trimStart();
    if (!payload || payload === '[DONE]') return line;
    let obj;
    try { obj = JSON.parse(payload); } catch (e) { return line; }
    const choices = Array.isArray(obj && obj.choices) ? obj.choices : null;
    if (!choices || !choices.length) return line;
    let localChanged = false;
    for (const choice of choices) {
      const delta = choice && choice.delta;
      if (!delta || typeof delta.content !== 'string') continue;
      const key = Number.isInteger(choice.index) ? choice.index : 0;
      let scrubber = scrubbers.get(key);
      if (!scrubber) {
        scrubber = createThinkScrubber();
        scrubbers.set(key, scrubber);
      }
      const cleaned = scrubber.push(delta.content);
      if (cleaned !== delta.content) {
        delta.content = cleaned;
        localChanged = true;
      }
    }
    if (!localChanged) return line;
    changed = true;
    return `data: ${JSON.stringify(obj)}${cr}`;
  });
  return { text: out.join('\n'), changed };
}

/**
 * 跨 chunk 的 SSE 文本过滤器：喂任意切分的原始 SSE 文本，返回可直接转发的文本。
 * 按空白行切帧、保留原始帧分隔符；不完整尾帧留在缓冲里直到下一次 push。
 */
function createSseThinkScrubber() {
  const scrubbers = new Map();
  let buffer = '';
  const drain = (final) => {
    let out = '';
    for (;;) {
      const m = /\r?\n\r?\n/.exec(buffer);
      if (!m) break;
      const frame = buffer.slice(0, m.index);
      buffer = buffer.slice(m.index + m[0].length);
      out += rewriteSseFrame(frame, scrubbers).text + m[0];
    }
    if (final && buffer) {
      out += rewriteSseFrame(buffer, scrubbers).text;
      buffer = '';
    }
    return out;
  };
  return {
    push(chunk, final = false) {
      buffer += String(chunk == null ? '' : chunk);
      return drain(final);
    },
  };
}

/**
 * 非流式 JSON 响应同样剥离：只改 choices[].message.content / delta.content。
 * 无变化返回 null（调用方可复用原对象）。
 */
function scrubThinkJson(body) {
  const choices = Array.isArray(body && body.choices) ? body.choices : null;
  if (!choices || !choices.length) return null;
  let changed = false;
  const out = choices.map((choice) => {
    if (!choice || typeof choice !== 'object') return choice;
    let next = null;
    for (const key of ['message', 'delta']) {
      const node = choice[key];
      if (!node || typeof node.content !== 'string' || !node.content) continue;
      const scrubber = createThinkScrubber();
      const cleaned = scrubber.push(node.content, true);
      if (cleaned !== node.content) {
        if (!next) next = { ...choice };
        next[key] = { ...node, content: cleaned };
      }
    }
    if (next) changed = true;
    return next || choice;
  });
  return changed ? { ...body, choices: out } : null;
}

module.exports = {
  TARGET_MODELS,
  isTargetModel,
  createThinkScrubber,
  rewriteSseFrame,
  createSseThinkScrubber,
  scrubThinkJson,
};
