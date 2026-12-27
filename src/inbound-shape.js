// src/inbound-shape.js - 入站请求字段类型校验（P7-B，9080/9084 共用）
//
// 背景：parseJsonBody 已保证顶层是非数组对象，但协议核心字段类型错
// （Anthropic messages:5 / system:5、Google contents:5 / tools:5、OpenAI
// messages:5）会在翻译/估算层直接 for..of / .map 抛 TypeError，被外层 catch
// 收成 500。这里在 handler 解析之后、翻译之前统一校验，返回可读错误串 →
// 调用方按协议形状回 400，不调用上游。
//
// 只校验「类型会抛错 / 协议必需」的字段，不重写翻译层的宽松容错：
//   - messages / tools / contents / generationConfig 等；
//   - parts 里的元素仍由翻译层逐项容错（null 元素跳过，不误杀）。
'use strict';

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function validateAnthropicBody(body) {
  if (!isObj(body)) return 'body 必须是 JSON 对象';
  if (body.messages !== undefined) {
    if (!Array.isArray(body.messages)) return 'messages 必须是数组';
    for (let i = 0; i < body.messages.length; i++) {
      if (!isObj(body.messages[i])) return `messages[${i}] 必须是对象`;
    }
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return 'tools 必须是数组';
    for (let i = 0; i < body.tools.length; i++) {
      if (!isObj(body.tools[i])) return `tools[${i}] 必须是对象`;
    }
  }
  if (body.system !== undefined && body.system !== null) {
    if (typeof body.system === 'string') {
      // ok
    } else if (Array.isArray(body.system)) {
      for (let i = 0; i < body.system.length; i++) {
        const b = body.system[i];
        if (typeof b !== 'string' && !isObj(b)) return `system[${i}] 必须是字符串或对象`;
      }
    } else {
      return 'system 必须是字符串或数组';
    }
  }
  return null;
}

function validateOpenAIBody(body) {
  if (!isObj(body)) return 'body 必须是 JSON 对象';
  if (body.messages !== undefined) {
    if (!Array.isArray(body.messages)) return 'messages 必须是数组';
    for (let i = 0; i < body.messages.length; i++) {
      if (!isObj(body.messages[i])) return `messages[${i}] 必须是对象`;
    }
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return 'tools 必须是数组';
  }
  return null;
}

function validateResponsesBody(body) {
  if (!isObj(body)) return 'body 必须是 JSON 对象';
  if (body.input !== undefined && typeof body.input !== 'string' && !Array.isArray(body.input)) {
    return 'input 必须是字符串或数组';
  }
  if (body.tools !== undefined && !Array.isArray(body.tools)) {
    return 'tools 必须是数组';
  }
  return null;
}

function validateGoogleBody(body) {
  if (!isObj(body)) return 'body 必须是 JSON 对象';
  if (body.contents !== undefined) {
    if (!Array.isArray(body.contents)) return 'contents 必须是数组';
    for (let i = 0; i < body.contents.length; i++) {
      const c = body.contents[i];
      if (!isObj(c)) return `contents[${i}] 必须是对象`;
      if (c.parts !== undefined && !Array.isArray(c.parts)) return `contents[${i}].parts 必须是数组`;
    }
  }
  if (body.systemInstruction !== undefined && body.systemInstruction !== null) {
    const si = body.systemInstruction;
    if (!isObj(si) && !Array.isArray(si)) return 'systemInstruction 必须是对象或数组';
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return 'tools 必须是数组';
    for (let i = 0; i < body.tools.length; i++) {
      const t = body.tools[i];
      if (!isObj(t)) return `tools[${i}] 必须是对象`;
      if (t.functionDeclarations !== undefined && !Array.isArray(t.functionDeclarations)) {
        return `tools[${i}].functionDeclarations 必须是数组`;
      }
    }
  }
  if (body.generationConfig !== undefined && body.generationConfig !== null && !isObj(body.generationConfig)) {
    return 'generationConfig 必须是对象';
  }
  return null;
}

module.exports = {
  validateAnthropicBody,
  validateOpenAIBody,
  validateResponsesBody,
  validateGoogleBody,
};
