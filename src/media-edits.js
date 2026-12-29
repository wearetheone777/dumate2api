// src/media-edits.js - OpenAI 标准 `POST /v1/images/edits`（multipart 参考图生图）
//
// 背景（2026-12-29，P46，owner 拍板 OSS P0 三项之一）：标准 OpenAI SDK 客户端
// 用 `images.edits({ model, image, prompt })` 做「参考图生图」时发的是
// `multipart/form-data`（图片字节直接进请求体），而本项目此前的 `/v1/images/generations`
// 只认 JSON + 私有 `image_urls` 字段。本模块把 multipart 里的图片字节转成 dataURL
// 喂给现有 `media.generateImage` 的 `imageUrls`——**复用 P42 已真机闭环的
// dataURL 直传路**（A 路），不重写生图链路、不新增 BOS 上传（dataURL 不需要额外
// 出网，是 P42 判定的最便宜路径）。
//
// 设计边界：
//   - multipart 解析是纯函数（`parseMultipartImages`，可离线测）：收集**全部**
//     文件部件（生图 edits 支持多张参考图），与 `workbuddy/audio` 的
//     `parseMultipartAudio` 不同——后者只取第一个文件（ASR 只有一段音频）。
//     不复用它是为了不改变 ASR 行为；两边的分帧算法同源（boundary 切分）。
//   - 图片格式按**魔数**判定（`media-bos.validateReferenceImage`），不信任部件
//     声明的 Content-Type：声明 `image/png` 但字节不是 PNG 照样拒；声明
//     `application/octet-stream` 但字节是 PNG 则照收。白名单沿用 P42 的
//     PNG/JPEG/WEBP 与 10MiB 上限（`DUMATE_MEDIA_REF_MAX_BYTES` 可覆盖）。
//   - 通道分流：**只支持搭子（dumate）生图**。`dumate-image*` / 无前缀 / 标准
//     OpenAI 名字（dall-e-2 / gpt-image-1）都归搭子；`qwen/`、`traework/` 等
//     其他通道前缀如实 400，**不静默回落到搭子**（与 upstream-router 对未知
//     前缀的处理口径一致）。
//   - 请求体大小上限走既有 body-limit 机制（与其它端点同一 413 口径）；
//     单张图超过 `MAX_REF_IMAGE_BYTES` 回 413，坏格式/空图回 400。
'use strict';

const media = require('./media');
const mediaBos = require('./media-bos');

// 生图 edits 接受的参考图格式：直接复用 P42 的魔数白名单与每图上限，
// 不另建第二份（否则两处判定迟早漂移）。
const MAX_IMAGE_BYTES = mediaBos.MAX_REF_IMAGE_BYTES;

function multipartError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode || 400;
  if (code) err.code = code;
  return err;
}

/**
 * 解析 `multipart/form-data` 请求体（纯函数）。
 *
 * 返回 `{ fields: {name: string}, files: [{ field, filename, contentType, bytes }] }`。
 * 文本字段按 utf8 解码；文件部件保留原始字节（不做任何转码）。
 * 分帧算法与 `workbuddy/audio` 的 `parseMultipartAudio` 同源（boundary 切分 +
 * `\r\n\r\n` 头体分界），区别是**收集全部文件部件**并记录部件字段名。
 *
 * @param {Buffer} body
 * @param {string|undefined} contentTypeHeader 请求的 Content-Type
 * @throws {{statusCode:number, code?:string}} 非 multipart / 缺 boundary
 */
function parseMultipartImages(body, contentTypeHeader) {
  if (!Buffer.isBuffer(body) || !body.length) {
    throw multipartError('请求体为空（multipart/form-data 需要至少一张图片）', 400, 'empty_body');
  }
  const ct = String(contentTypeHeader || '');
  if (!/^multipart\/form-data/i.test(ct.trim())) {
    throw multipartError('Content-Type 必须是 multipart/form-data（/v1/images/edits 只接受 multipart 上传）', 400, 'not_multipart');
  }
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
  if (!m) throw multipartError('Content-Type 缺少 multipart boundary', 400, 'missing_boundary');
  const boundary = `--${(m[1] || m[2]).trim()}`;
  const bBuf = Buffer.from(boundary);

  const fields = {};
  const files = [];
  let pos = body.indexOf(bBuf);
  while (pos !== -1) {
    const lineEnd = body.indexOf('\r\n', pos + bBuf.length);
    if (lineEnd === -1) break;
    // closing boundary（--boundary--）→ 结束
    if (body.slice(pos + bBuf.length, lineEnd).toString().trim() === '--') break;
    const headStart = lineEnd + 2;
    const headEnd = body.indexOf('\r\n\r\n', headStart);
    if (headEnd === -1) break;
    const headers = body.slice(headStart, headEnd).toString('utf8');
    const next = body.indexOf(bBuf, headEnd + 4);
    if (next === -1) break;
    // 部件体在 headEnd+4 与下一个 boundary 前的 CRLF 之间（严格去掉结尾 \r\n，
    // 不足两字节时不减——空部件不越界）
    let valueEnd = next;
    if (valueEnd - 2 >= headEnd + 4 && body[valueEnd - 2] === 0x0d && body[valueEnd - 1] === 0x0a) {
      valueEnd -= 2;
    }
    const value = body.slice(headEnd + 4, valueEnd);
    const dispLine = /Content-Disposition:[^\r\n]*/i.exec(headers);
    const disp = dispLine ? /name="([^"]*)"(?:;\s*filename="([^"]*)")?/i.exec(dispLine[0]) : null;
    // OpenAI 多图时字段名可能是 `image[]`，归一成 `image`
    const name = disp ? String(disp[1] || '').replace(/\[\]$/, '') : '';
    const filename = disp && disp[2] ? disp[2] : '';
    const partType = (/Content-Type:\s*([^\r\n]+)/i.exec(headers) || [, ''])[1].trim();
    if (filename) {
      files.push({ field: name, filename, contentType: partType, bytes: value });
    } else if (name) {
      fields[name] = value.toString('utf8');
    }
    pos = next;
  }
  return { fields, files };
}

/**
 * 校验生图模型并归一到搭子生图模型名。
 *
 * 只允许搭子（dumate）通道：无前缀、`dumate-image*`、标准 OpenAI 名字
 * （`dall-e-2` / `gpt-image-1`）都归搭子并落到 `normalizeImageModel` 的白名单
 * 归一（未知名字回落默认模型，与 `/v1/images/generations` 一致）；`qwen/`、
 * `traework/` 等其他通道前缀回 400。
 *
 * @returns {{ok:true, model:string}|{ok:false, status:number, code:string, error:string}}
 */
function resolveEditModel(name) {
  const raw = String(name || '').trim();
  if (!raw) return { ok: true, model: media.DEFAULT_IMAGE_MODEL };
  // 与 media.normalizeImageModel 同口径：先剥掉 `dumate/` 前缀再判通道
  const bare = raw.replace(/^dumate\//i, '');
  const router = require('./upstream-router');
  const r = router.resolve(bare);
  if (r.error) {
    return {
      ok: false, status: 400, code: 'unsupported_model',
      error: `不支持的生图模型 "${raw}"：${r.error}（/v1/images/edits 仅支持搭子生图模型）`,
    };
  }
  if (r.channel !== 'dumate') {
    return {
      ok: false, status: 400, code: 'unsupported_channel',
      error: `不支持的生图通道 "${r.channel}"：/v1/images/edits 仅支持搭子（dumate）生图，其他通道请用各自的对话/媒体入口`,
    };
  }
  return { ok: true, model: media.normalizeImageModel(bare) };
}

/**
 * 由已解析的 multipart 构造 `media.generateImage` 入参（纯函数，便于离线断言）。
 *
 * - 缺 image / 缺 prompt → 400；
 * - mask 部件不支持 → 400（上游只认参考图，无遮罩能力，不静默忽略）；
 * - 图片按魔数校验，坏格式/空图 → 400，单图超限 → 413；
 * - 通过的图片转成 `data:image/...;base64,` dataURL 放进 `imageUrls`。
 *
 * @returns {{ok:true, args:object}|{ok:false, status:number, code:string, error:string}}
 */
function buildEditRequest(parsed, opts = {}) {
  const fields = (parsed && parsed.fields) || {};
  const files = (parsed && parsed.files) || [];

  const maskFiles = files.filter((f) => /^mask$/i.test(f.field));
  if (maskFiles.length) {
    return {
      ok: false, status: 400, code: 'mask_not_supported',
      error: '不支持 mask（遮罩）参数：上游生图只接受参考图，不含遮罩能力',
    };
  }
  const imageFiles = files.filter((f) => !/^mask$/i.test(f.field));
  if (!imageFiles.length) {
    return {
      ok: false, status: 400, code: 'image_required',
      error: '缺少 image：/v1/images/edits 需要至少一张参考图（multipart 字段 image）',
    };
  }

  const prompt = String(fields.prompt || opts.prompt || '').trim();
  if (!prompt) {
    return { ok: false, status: 400, code: 'prompt_required', error: '缺少 prompt' };
  }

  const modelRes = resolveEditModel(fields.model || opts.model);
  if (!modelRes.ok) return modelRes;

  const imageUrls = [];
  for (const f of imageFiles) {
    const v = mediaBos.validateReferenceImage(f.bytes);
    if (!v.ok) {
      const status = v.code === 'ref_too_large' ? 413 : 400;
      return {
        ok: false, status,
        code: v.code || 'ref_invalid',
        error: `${f.field || 'image'}${f.filename ? `(${f.filename})` : ''}：${v.error}`,
      };
    }
    imageUrls.push(`data:${v.contentType};base64,${f.bytes.toString('base64')}`);
  }

  return {
    ok: true,
    args: {
      prompt,
      model: modelRes.model,
      n: fields.n,
      size: fields.size,
      quality: fields.quality,
      responseFormat: fields.response_format || fields.responseFormat,
      imageUrls,
    },
  };
}

/**
 * `POST /v1/images/edits` 端点实现。
 *
 * 鉴权/配额/通道前缀解析由 server.js 的统一鉴权段完成（req._apiKey 已就位），
 * 本函数只负责：读 multipart → 构造入参 → 调 media.generateImage → 回 OpenAI 形状。
 *
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {object} deps
 * @param {Function} deps.sendJSON       (res, status, body, headers?)
 * @param {Function} deps.sendBodyTooLarge (res, req)
 * @param {Function} deps.logRequest     (req, res, startedAt, info, status, usage, extra)
 * @param {Function} deps.readBodyBuffer (req, maxBytes) -> Promise<Buffer|null>
 * @param {number}   deps.maxBodyBytes
 */
async function handleImagesEdits(req, res, deps) {
  const startedAt = Date.now();
  req._logPath = '/v1/images/edits';
  req._channel = 'dumate';

  let parsed = req._multipartImages || null;
  if (!parsed) {
    let raw = Buffer.isBuffer(req._rawBodyBuf) ? req._rawBodyBuf : null;
    if (!raw) {
      // 鉴权段预读已判超限（同一流只能消费一次）→ 直接 413，不再二次读
      if (req._bodyTooLarge) return deps.sendBodyTooLarge(res, req);
      raw = await deps.readBodyBuffer(req, deps.maxBodyBytes);
      if (raw == null) return deps.sendBodyTooLarge(res, req);
    }
    try {
      parsed = parseMultipartImages(raw, req.headers['content-type']);
    } catch (e) {
      const status = e.statusCode || 400;
      deps.logRequest(req, res, startedAt, { model: media.DEFAULT_IMAGE_MODEL, stream: false, messages: 0 }, status, null,
        { media: 'image_edit', error: e.message });
      return deps.sendJSON(res, status, {
        error: { message: e.message, type: 'invalid_request_error', code: e.code || undefined },
      });
    }
    req._multipartImages = parsed;
  }

  const built = buildEditRequest(parsed);
  if (!built.ok) {
    const model = (parsed.fields && parsed.fields.model) || media.DEFAULT_IMAGE_MODEL;
    deps.logRequest(req, res, startedAt, { model, stream: false, messages: 0 }, built.status, null,
      { media: 'image_edit', error: built.error });
    return deps.sendJSON(res, built.status, {
      error: { message: built.error, type: 'invalid_request_error', code: built.code },
    });
  }

  const { args } = built;
  try {
    const r = await media.generateImage(args);
    if (!r.ok) {
      const status = r.status || 502;
      deps.logRequest(req, res, startedAt, { model: args.model, stream: false, messages: 0 }, status, null,
        { media: 'image_edit', error: r.error });
      return deps.sendJSON(res, status, {
        error: { message: r.error, type: status < 500 ? 'invalid_request_error' : 'api_error' },
      });
    }
    deps.logRequest(req, res, startedAt, { model: r.model || args.model, stream: false, messages: 0 }, 200, null,
      { media: 'image_edit' });
    return deps.sendJSON(res, 200, { created: r.created, data: r.data });
  } catch (e) {
    const status = e.statusCode || 502;
    deps.logRequest(req, res, startedAt, { model: args.model, stream: false, messages: 0 }, status, null,
      { media: 'image_edit', error: e.message });
    return deps.sendJSON(res, status, {
      error: { message: e.message, type: status < 500 ? 'invalid_request_error' : 'api_error' },
    });
  }
}

module.exports = {
  MAX_IMAGE_BYTES,
  parseMultipartImages,
  resolveEditModel,
  buildEditRequest,
  handleImagesEdits,
};
