// src/qwenwork/vision.js - 千问办公的图像透传（2026-12-30，P60 P0-1）
//
// 结论修正：`chat_context.imageUrls` 槽**不是**结构性不支持的。2026-10-31 的
// 定案（见 docs/CHANNEL-QWENWORK.md）只试了「把 URL 塞进 imageUrls、正文塌成
// 纯文本」——两个条件只满足了一个。社区 fork（FTZ-OPUS/qwenwork2api-vision，
// VISION.md）与 VVVVVVVILK/QwenWork2API 的实现都表明上游要**同时**满足：
//   1. `chat_context.imageUrls` 非空（标注本轮有图）
//   2. `messages[].content` 保持**含 image_url 的数组**（不能塌成纯文本）
// 缺任何一条，模型都回复「我没有看到您上传的图片」。
//
// 本模块只做三件纯函数的事：
//   - 把各协议/各 harness 的图像块**统一**成 OpenAI `image_url` part；
//   - 只从**最后一条 user 消息**收集图片 URL（历史图重复塞进 imageUrls 会让
//     模型反复分析旧图——VISION.md 的踩坑点①）；
//   - 按上游约束（≤32 张、单张 ≤1MiB、合计 ≤6MiB）在**发出前**校验，
//     超限直接 400，不消耗账号、不请求上游。
//
// 像素预算（2048×2048）**没有校验**：解析 data URL 头只能拿到 mime/base64，
// 要解 PNG/JPEG 头才有宽高，而尺寸超限上游会拒或忽略、不会静默出错。这里
// 如实跳过，不做「看起来校验了」的假动作（见 docs/CHANNEL-QWENWORK.md）。
const { toImageUrlPart } = require('../images');

// 上游约束（VISION.md「③ 图片大小限制」，来源 dsh 插件实测注释）
const MAX_IMAGES = 32;
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;
const MAX_ITEM_BYTES = 1 * 1024 * 1024;

/** 一个 part 是不是图像块（覆盖 OpenAI / Anthropic / Google / Responses / DSH 形态） */
function isImagePart(p) {
  if (!p || typeof p !== 'object') return false;
  const t = String(p.type || '');
  if (t === 'image_url' || t === 'input_image' || t === 'image') return true;
  if (t === 'inlineData' || t === 'inline_data') return true;
  if (t === 'fileData' || t === 'file_data') return true;
  // 无 type 但带图像字段（部分 harness 的简写）
  return !!(p.image_url || p.inlineData || p.inline_data || p.fileData || p.file_data);
}

/**
 * 任意图像块 → data URL / 外链 URL。认不出来返回 ''（调用方按不可用处理）。
 *
 * 支持的形状（与 VISION.md 的三种 + 本项目四个翻译入口的产物对齐）：
 *   {type:'image_url', image_url:{url}} / image_url:'<url>'
 *   {type:'image', source:{type:'base64', media_type, data}}   ← Anthropic
 *   {type:'image', source:{type:'url', url}}                    ← Anthropic
 *   {type:'image', data, mimeType}                              ← DSH / 其他 harness
 *   {type:'inlineData'|'inline_data', inlineData:{mimeType, data}} ← Google
 *   {type:'fileData'|'file_data', fileData:{mimeType, fileUri}}    ← Google（外链）
 *   {type:'input_image', image_url:'<url>'|{url}}               ← Responses
 */
function imageUrlOf(p) {
  if (!p || typeof p !== 'object') return '';
  const t = String(p.type || '');
  // OpenAI / Responses：image_url 可以是字符串或 {url}
  if (t === 'image_url' || t === 'input_image' || (!t && p.image_url)) {
    const iu = p.image_url;
    if (typeof iu === 'string') return String(iu).trim();
    if (iu && typeof iu === 'object' && iu.url) return String(iu.url).trim();
    if (t === 'input_image' && p.url) return String(p.url).trim();
    return '';
  }
  if (t === 'image') {
    const src = p.source;
    if (src && typeof src === 'object') {
      if (src.type === 'url' && typeof src.url === 'string') return src.url.trim();
      if (src.type === 'base64' && typeof src.data === 'string' && src.data) {
        return `data:${src.media_type || 'image/png'};base64,${src.data}`;
      }
    }
    // DSH 形态：{type:'image', data:'<base64>', mimeType:'image/png'}
    if (typeof p.data === 'string' && p.data) {
      return `data:${typeof p.mimeType === 'string' && p.mimeType ? p.mimeType : 'image/png'};base64,${p.data}`;
    }
    if (typeof p.url === 'string' && p.url) return p.url.trim();
    return '';
  }
  const inline = p.inlineData || p.inline_data;
  if (inline && typeof inline === 'object' && typeof inline.data === 'string' && inline.data) {
    const mime = inline.mimeType || inline.mime_type || 'image/png';
    return `data:${mime};base64,${inline.data}`;
  }
  const file = p.fileData || p.file_data;
  if (file && typeof file === 'object') {
    const uri = file.fileUri || file.file_uri;
    if (typeof uri === 'string' && uri) return uri.trim();
  }
  return '';
}

/**
 * data URL 的**字节数**（不是 base64 字符数）。非 data URL（外链）返回 null
 * ——按 VISION.md 的取舍：URL 形态只计数不校验字节，外链由图床/上游自己限制。
 */
function dataUrlBytes(url) {
  const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(String(url || ''));
  if (!m) return null;
  const body = m[3] || '';
  if (!m[2]) {
    // 非 base64 的 data URL：按百分号解码后的 UTF-8 字节数
    try { return Buffer.byteLength(decodeURIComponent(body), 'utf8'); } catch (e) { return Buffer.byteLength(body, 'utf8'); }
  }
  const b64 = body.replace(/\s+/g, '');
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

/** 一条消息的图像 part 统一成 image_url part（其余 part 原样） */
function normalizeMessage(msg) {
  if (!msg || typeof msg !== 'object' || !Array.isArray(msg.content)) return msg;
  let changed = false;
  const content = msg.content.map((p) => {
    if (!isImagePart(p)) return p;
    const url = imageUrlOf(p);
    if (!url) return p; // 认不出源的图像块保留原样，不静默丢
    changed = true;
    return toImageUrlPart(url);
  });
  return changed ? { ...msg, content } : msg;
}

/**
 * 最后一条 user 消息里的图片 URL（只此一条，历史图不重复送）。
 *
 * opts.skipUserContent：跳过内容**完全等于**该字符串的 user 消息——用于
 * 「播报即收尾」的修复轮：`repair.appendRepairNudge` 会在末尾追加一条合成
 * user 消息，若把它当「最后一条 user」，本轮图片就会被判成没有、模型看不到图。
 */
function imagesFromLastUser(messages, opts = {}) {
  if (!Array.isArray(messages)) return [];
  const skip = typeof opts.skipUserContent === 'string' ? opts.skipUserContent : '';
  let lastUser = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (skip && typeof m.content === 'string' && m.content === skip) continue;
    lastUser = m;
    break;
  }
  if (!lastUser || !Array.isArray(lastUser.content)) return [];
  const out = [];
  for (const p of lastUser.content) {
    if (!p || typeof p !== 'object') continue;
    if (p.type !== 'image_url' && !isImagePart(p)) continue;
    const url = imageUrlOf(p);
    if (url) out.push(url);
  }
  return out;
}

/**
 * 归一化整段 messages 并收集本轮图片。
 * @returns {{messages:Array, imageUrls:string[]}}
 */
function normalize(messages, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const normalized = list.map(normalizeMessage);
  return { messages: normalized, imageUrls: imagesFromLastUser(normalized, opts) };
}

/** 内容里**纯文本**部分（图像 part 直接忽略，不塞占位——图走 imageUrls） */
function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content);
  const out = [];
  for (const p of content) {
    if (p == null) continue;
    if (typeof p === 'string') { out.push(p); continue; }
    if (typeof p.text === 'string') { out.push(p.text); }
  }
  return out.filter(Boolean).join('\n');
}

/** 400 错误（不请求上游）。1017 = 没有图像但被问图像时上游的既有码，这里不借。 */
function limitError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = 'image_limit_exceeded';
  return err;
}

/**
 * 校验图像上限。超限抛 400（statusCode=400），一个字节都不发给上游。
 * @param {string[]} urls
 * @param {{maxCount?:number,maxTotalBytes?:number,maxItemBytes?:number}} [limits] 仅测试注入
 */
function assertWithinLimits(urls, limits = {}) {
  const maxCount = Number(limits.maxCount) > 0 ? Number(limits.maxCount) : MAX_IMAGES;
  const maxTotal = Number(limits.maxTotalBytes) > 0 ? Number(limits.maxTotalBytes) : MAX_TOTAL_BYTES;
  const maxItem = Number(limits.maxItemBytes) > 0 ? Number(limits.maxItemBytes) : MAX_ITEM_BYTES;
  const list = Array.isArray(urls) ? urls : [];
  if (list.length > maxCount) {
    throw limitError(`图片数量超限：本轮 ${list.length} 张，千问办公单次请求最多 ${maxCount} 张`);
  }
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    const bytes = dataUrlBytes(list[i]);
    if (bytes == null) continue; // 外链不计字节（VISION.md 的取舍）
    if (bytes > maxItem) {
      throw limitError(`第 ${i + 1} 张图片 ${fmtBytes(bytes)} 超过单张上限 ${fmtBytes(maxItem)}，请先压缩`);
    }
    total += bytes;
  }
  if (total > maxTotal) {
    throw limitError(`图片合计 ${fmtBytes(total)} 超过单次请求上限 ${fmtBytes(maxTotal)}，请减少张数或先压缩`);
  }
  return { count: list.length, totalBytes: total };
}

function fmtBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)}MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KiB`;
  return `${n}B`;
}

module.exports = {
  MAX_IMAGES,
  MAX_TOTAL_BYTES,
  MAX_ITEM_BYTES,
  isImagePart,
  imageUrlOf,
  dataUrlBytes,
  normalizeMessage,
  imagesFromLastUser,
  normalize,
  textOf,
  assertWithinLimits,
  fmtBytes,
};
