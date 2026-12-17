// src/image-inline.js - 把远程 http(s) 图片内联成 data URI 再发上游（2026-12-17，P0-4）
//
// 背景：本仓 `images.js` 明说「HTTP(S) 外链图未实测（上游是否代拉外网图片未知）」；
// 社区三个独立实现（MYCF711/magpie-dumate-plus、nircikt/magpie-dumate、
// DuanZGit/dumate-duanz）都发现云端网关会**服务端去拉** image_url，外链常被防盗链
// 挡住/超时。做法一致：本机下载（15s、10MiB、仅 image/*）转 data URI，失败原样保留。
//
// 安全边界（社区实现没有、本仓补上）：
//   · 默认拒绝私网/环回/链路本地/云元数据地址（含 DNS 解析结果），可用
//     `DUMATE_IMAGE_INLINE_ALLOW_PRIVATE=1` 放行（自建图床/测试）；重定向逐跳复检；
//   · 限制大小、超时、最多 3 跳重定向、拒绝带用户名密码的 URL；
//   · 只改 OpenAI 形状 `messages[].content[]` 里的 image_url / input_image part，
//     不动文本；已内联的 data URI 不处理；失败保持原 URL（让上游报自己的错）。
//   · 整体可用 `DUMATE_IMAGE_INLINE=0` 关闭。
'use strict';

const net = require('net');
const dns = require('dns');

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;

function envInt(name, dflt) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

function isPrivateIPv4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 10) return true;
  if (a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast/reserved/broadcast
  return false;
}

function isPrivateHostLiteral(hostname) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === 'metadata.google.internal') return true;
  const kind = net.isIP(h);
  if (kind === 4) return isPrivateIPv4(h);
  if (kind === 6) {
    if (h === '::' || h === '::1') return true;
    if (/^f[cd][0-9a-f]{2}(:|$)/i.test(h)) return true; // fc00::/7
    if (/^fe[89ab][0-9a-f](:|$)/i.test(h)) return true; // fe80::/10
    if (/^::ffff:/i.test(h)) {
      const tail = h.slice(7);
      if (net.isIP(tail) === 4) return isPrivateIPv4(tail);
    }
    return false;
  }
  return false;
}

async function isPrivateHost(hostname) {
  if (isPrivateHostLiteral(hostname)) return true;
  if (net.isIP(String(hostname || '').replace(/^\[|\]$/g, ''))) return false;
  try {
    const addrs = await dns.promises.lookup(String(hostname), { all: true });
    return addrs.some((a) => (a.family === 4 ? isPrivateIPv4(a.address) : isPrivateHostLiteral(a.address)));
  } catch (e) {
    // 解析不了就让 fetch 自己失败（返回空/报错），这里不判私网
    return false;
  }
}

function getPartUrl(p) {
  if (!p || typeof p !== 'object') return '';
  const t = p.type;
  if (t && t !== 'image_url' && t !== 'input_image') return '';
  const iu = p.image_url;
  if (typeof iu === 'string') return iu;
  if (iu && typeof iu === 'object' && typeof iu.url === 'string') return iu.url;
  if (typeof p.url === 'string') return p.url;
  return '';
}

function setPartUrl(p, url) {
  if (!p || typeof p !== 'object') return false;
  const iu = p.image_url;
  if (typeof iu === 'string') { p.image_url = url; return true; }
  if (iu && typeof iu === 'object' && typeof iu.url === 'string') { iu.url = url; return true; }
  if (typeof p.url === 'string') { p.url = url; return true; }
  return false;
}

function isHttpUrl(s) {
  if (typeof s !== 'string' || !/^https?:\/\//i.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (e) { return false; }
}

async function readLimited(res, maxBytes) {
  if (!res) return Buffer.alloc(0);
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (e) { /* ignore */ }
          throw new Error('image too large');
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch (e) { /* ignore */ }
    }
    return Buffer.concat(chunks);
  }
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.length > maxBytes) throw new Error('image too large');
  return buf;
}

/**
 * 下载单个远程图片为 data URI。失败/非图/超限/私网返回 null。
 */
async function toDataUri(rawUrl, opts = {}) {
  if (!isHttpUrl(rawUrl)) return null;
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) return null;
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : (envInt('DUMATE_IMAGE_INLINE_MAX_MB', 10) * 1024 * 1024 || DEFAULT_MAX_BYTES);
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : (envInt('DUMATE_IMAGE_INLINE_TIMEOUT_MS', DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS);
  const allowPrivate = opts.allowPrivate === undefined
    ? process.env.DUMATE_IMAGE_INLINE_ALLOW_PRIVATE === '1'
    : !!opts.allowPrivate;
  const ua = opts.userAgent || 'DumateApp/1.0.100.585';

  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let u;
    try { u = new URL(current); } catch (e) { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    if (!allowPrivate && await isPrivateHost(u.hostname)) return null;

    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch (e) { /* ignore */ } }, timeoutMs);
    if (timer.unref) timer.unref();
    let res;
    try {
      res = await fetchImpl(current, {
        method: 'GET',
        redirect: 'manual',
        signal: ctl.signal,
        headers: { 'User-Agent': ua, Accept: 'image/*,*/*;q=0.8' },
      });
      if (res && [301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : '';
        try { if (res.body && res.body.cancel) res.body.cancel(); } catch (e) { /* ignore */ }
        if (!loc || hop === MAX_REDIRECTS) return null;
        try { current = new URL(loc, current).href; } catch (e) { return null; }
        continue;
      }
      if (!res || !res.ok) return null;
      const ct = String((res.headers && res.headers.get && res.headers.get('content-type')) || '')
        .split(';')[0].trim().toLowerCase();
      if (!ct.startsWith('image/')) return null;
      const declared = Number((res.headers && res.headers.get && res.headers.get('content-length')) || 0);
      if (Number.isFinite(declared) && declared > maxBytes) return null;
      const buf = await readLimited(res, maxBytes);
      if (!buf || !buf.length) return null;
      return `data:${ct};base64,${buf.toString('base64')}`;
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/**
 * 就地内联 OpenAI 形状 payload 的远程图片。
 * @param {object} payload openaiReq（messages[].content[]）
 * @param {{fetchImpl?:Function, allowPrivate?:boolean, maxBytes?:number, timeoutMs?:number, enabled?:boolean, maxImages?:number}} [opts]
 * @returns {Promise<{changed:boolean, inlined:number, failed:number, skipped:number}>}
 */
async function inlinePayloadImages(payload, opts = {}) {
  const out = { changed: false, inlined: 0, failed: 0, skipped: 0 };
  const enabled = opts.enabled !== undefined ? !!opts.enabled : process.env.DUMATE_IMAGE_INLINE !== '0';
  if (!enabled) return out;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return out;
  const msgs = Array.isArray(payload.messages) ? payload.messages : [];
  const cache = new Map(); // url -> dataUri|null（同一请求内去重）
  const maxImages = Number(opts.maxImages) > 0 ? Number(opts.maxImages) : envInt('DUMATE_IMAGE_INLINE_MAX_IMAGES', 20);

  for (const m of msgs) {
    if (!m || typeof m !== 'object' || !Array.isArray(m.content)) continue;
    for (const p of m.content) {
      const url = getPartUrl(p);
      if (!url || !isHttpUrl(url)) continue;
      if (out.inlined + out.failed >= maxImages) { out.skipped += 1; continue; }
      let dataUri;
      if (cache.has(url)) dataUri = cache.get(url);
      else {
        dataUri = await toDataUri(url, opts);
        cache.set(url, dataUri);
      }
      if (!dataUri) {
        out.failed += 1;
        continue;
      }
      if (setPartUrl(p, dataUri)) {
        out.inlined += 1;
        out.changed = true;
      }
    }
  }
  return out;
}

module.exports = {
  inlinePayloadImages,
  toDataUri,
  isPrivateHostLiteral,
  isPrivateHost,
  getPartUrl,
  setPartUrl,
  DEFAULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  MAX_REDIRECTS,
};
