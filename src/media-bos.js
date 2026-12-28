// src/media-bos.js - 搭子参考图（图生图）的 BOS 上传模块（2026-12-29，P42）
//
// 协议来源：搭子 ASR 侧 P1-4 已**真机闭环**的 BOS 链路
// （docs/LANDING-2026-12-17.md「P1-4 真机探针」），本模块把它平移到图片侧：
//
//   1. 会话票据  GET https://www.dumate.cn/api/dumate/system/sessionToken
//      （桌面 console 头：X-Dumate-Client-Type: desktop、dumate-version、
//        X-Requested-With、桌面 UA、csrftoken、X-Dumate-Device-Id、Cookie）
//      → { code:0, result:{ bucket, accessKeyId, secretAccessKey, sessionToken,
//                           sessionUniqId, endpoint } }（真机实测：无 bosSession 包层）
//   2. BOS PUT   https://{bucket}.{endpoint}/{sessionUniqId}/image-<uuid>.<ext>
//      （BCE V1 签名：签 host/content-type/content-length/x-bce-date/
//        x-bce-security-token 五个头 + x-bce-security-token 查询语义）
//   3. 预签名 GET URL：同 key 加 `/v1/` 前缀，查询带 x-bce-date +
//      x-bce-security-token + authorization（**只签 host**——把 date/token
//      当规范头一起签会 403 SignatureDoesNotMatch，P1-4 变体试验定案）
//      → 该 URL 即生图 imageUrls 的参考图地址。
//
// **签名不重复造第二套**：BCE V1 算法（bceAuthorization / bceDate /
// presignedGetQuery）、会话票据（fetchSessionToken / pickBosSession）、预签名
// URL（buildPresignedGetUrl）全部 **require 复用 src/dumate-audio.js 的导出**——
// 签名算法的单一来源仍是 ASR 那份被 test/unit/dumate-audio.test.js 固定向量
// 锁死的实现。本模块只补「图片侧的 PUT 形状」：不同的 key 前缀
// （`image-<uuid>.<ext>`，与 voice-<uuid>.wav 同 prefix 规则）、按格式的
// content-type、以及图片的体量/格式白名单。
//
// 不抽第三个公共模块（如 src/bos-sign.js）的理由：那要把 ASR 已测代码整体
// 重构一遍（导出面、调用点、单测都要动），属于与参考图无关的改动面；
// require 复用既保持单一来源、又不碰 ASR 一行代码。取舍记录在
// docs/LANDING-2026-12-29-P42.md。
//
// 设计边界：
//   - 纯模块 + 可注入 `http` 传输，离线单测用桩上游锁定形状与错误面；
//   - 不建 token 缓存、不喂池——凭证获取与账号选择复用 web-pool（与 media.js
//     同口径），调用方（管理端路由 / 生图自动上传）负责选号与取 cookie；
//   - 上传本身不落盘、不写任何状态文件（BOS 链路是无状态的：票据 → PUT →
//     预签名 URL），没有需要原子写/防抖的状态。
'use strict';

const crypto = require('crypto');
const dumateAudio = require('./dumate-audio');

const {
  fetchSessionToken,
  pickBosSession,
  bceAuthorization,
  bceDate,
  presignedGetQuery,
  buildPresignedGetUrl,
  defaultHttp,
} = dumateAudio;

// 参考图格式白名单：按**魔数**判定（不信任调用方声明的 mime），
// 与媒体端点「只认实测过的形状」同一纪律。
const REF_IMAGE_TYPES = {
  png: { contentType: 'image/png', ext: 'png' },
  jpeg: { contentType: 'image/jpeg', ext: 'jpg' },
  webp: { contentType: 'image/webp', ext: 'webp' },
};
const MAX_REF_IMAGE_BYTES = Math.max(1024,
  Number(process.env.DUMATE_MEDIA_REF_MAX_BYTES) || 10 * 1024 * 1024);
const KEY_PREFIX = 'image'; // 与 ASR 的 voice-<uuid>.wav 同规则：`${sessionUniqId}/image-<uuid>.<ext>`

/** 按魔数嗅探图片格式。返回 { ok:true, format, contentType, ext } 或 { ok:false, code, error }。 */
function detectImageFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return { ok: false, code: 'ref_bad_format', error: '图片数据不是合法 Buffer（或长度不足）' };
  }
  if (buf.slice(0, 8).toString('hex') === '89504e470d0a1a0a') {
    return { ok: true, format: 'png', ...REF_IMAGE_TYPES.png };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ok: true, format: 'jpeg', ...REF_IMAGE_TYPES.jpeg };
  }
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') {
    return { ok: true, format: 'webp', ...REF_IMAGE_TYPES.webp };
  }
  return { ok: false, code: 'ref_bad_format', error: '不支持的图片格式（仅认 PNG / JPEG / WEBP，按魔数判定）' };
}

/**
 * 参考图校验（纯函数）。返回 { ok:true, format, contentType, ext, bytes }
 * 或 { ok:false, code, error }。code 稳定，供路由映射 400/413/415。
 */
function validateReferenceImage(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) {
    return { ok: false, code: 'ref_empty', error: '参考图内容为空' };
  }
  if (buf.length > MAX_REF_IMAGE_BYTES) {
    return { ok: false, code: 'ref_too_large', error: `参考图 ${buf.length} 字节超过上限 ${MAX_REF_IMAGE_BYTES} 字节` };
  }
  const f = detectImageFormat(buf);
  if (!f.ok) return f;
  return { ok: true, format: f.format, contentType: f.contentType, ext: f.ext, bytes: buf.length };
}

/**
 * 上传参考图到 BOS，返回可用的预签名 GET URL（可直接作为生图 imageUrls 入参）。
 *
 * @param {object} p
 * @param {string} p.cookie       账号网页 cookie（与 web-pool 同一份凭证）
 * @param {string} [p.csrfToken]  csrftoken（从 cookie 里提取）
 * @param {string} [p.deviceId]   X-Dumate-Device-Id（client-shape.ensureDeviceId）
 * @param {Buffer} p.image        参考图字节（PNG / JPEG / WEBP）
 * @param {Function} [p.http]     可注入传输（离线单测用桩）
 * @param {object} [p.agent]      出站 agent
 * @param {number} [p.now]        可注入时间（固定向量用）
 * @param {number} [p.timeout]    单请求超时
 * @returns {Promise<{ok:true,url,host,key,bytes,format}|{ok:false,status,error}>}
 */
async function uploadReferenceImage(p = {}) {
  const http = p.http || defaultHttp;
  const v = validateReferenceImage(p.image);
  if (!v.ok) return { ok: false, status: 0, code: v.code, error: v.error };

  const sess = await fetchSessionToken({
    cookie: p.cookie, csrfToken: p.csrfToken || '', deviceId: p.deviceId || '',
    agent: p.agent, http, timeout: p.timeout || 15000,
  });
  if (!sess.ok) {
    return { ok: false, status: sess.status === 401 ? 401 : 502, error: sess.error };
  }
  const bs = sess.bosSession;

  // BOS PUT：与 ASR 同一套签名头（host/content-type/content-length/
  // x-bce-date/x-bce-security-token），只是 key 前缀与 content-type 按图片。
  const endpoint = String(bs.endpoint || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const bucket = String(bs.bucket || '').replace(/^https?:\/\//, '').replace(/\.+$/, '');
  if (!endpoint || !bucket) {
    return { ok: false, status: 502, error: 'bosSession 缺少 endpoint 或 bucket' };
  }
  const host = `${bucket}.${endpoint}`;
  const prefix = String(bs.sessionUniqId || KEY_PREFIX).replace(/^\/+|\/+$/g, '');
  const key = `${prefix}/${KEY_PREFIX}-${crypto.randomUUID()}.${v.ext}`;
  const path = `/${key}`;
  const timestamp = bceDate(p.now == null ? Date.now() : p.now);
  const headers = {
    host,
    'content-type': v.contentType,
    'content-length': String(p.image.length),
    'x-bce-date': timestamp,
    'x-bce-security-token': String(bs.sessionToken || ''),
  };
  const signed = bceAuthorization({
    accessKeyId: bs.accessKeyId,
    secretAccessKey: bs.secretAccessKey,
    method: 'PUT',
    path,
    query: '',
    headers,
    signedHeaders: ['host', 'content-type', 'content-length', 'x-bce-date', 'x-bce-security-token'],
    timestamp,
    securityToken: bs.sessionToken,
  });
  const res = await http({
    hostname: host, path, method: 'PUT',
    headers: {
      Host: host,
      'Content-Type': v.contentType,
      'Content-Length': String(p.image.length),
      'x-bce-date': timestamp,
      'x-bce-security-token': String(bs.sessionToken || ''),
      Authorization: signed.authorization
    },
    body: p.image, timeout: p.timeout || 30000, agent: p.agent,
  });
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, status: res.status, error: `BOS 上传失败（HTTP ${res.status}）：${String(res.body || '').slice(0, 200)}` };
  }
  const url = buildPresignedGetUrl({ bosSession: bs, key, now: p.now == null ? Date.now() : p.now });
  return { ok: true, url, host, key, bytes: v.bytes, format: v.format };
}

module.exports = {
  REF_IMAGE_TYPES,
  MAX_REF_IMAGE_BYTES,
  detectImageFormat,
  validateReferenceImage,
  uploadReferenceImage,
};
