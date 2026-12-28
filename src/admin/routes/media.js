// src/admin/routes/media.js - 媒体与搜索端点的管理端试调面
//
// 网关有五条非对话端点（生图 / TTS / 视频生成 / 联网搜索 / 图搜），此前只有
// OpenAI 协议入口，管理端没有任何页面碰到它们——「网关有的功能管理端没显示」。
// 这里进程内直调 media.js / qwenwork/search.js（与 chatlab 同模式：走管理端
// 会话鉴权、消耗真实额度、不做协议翻译）。所有写路径都是 POST——路由器对
// viewer 一律拒绝，不需要这里再判角色。
const media = require('../../media');
const mediaBos = require('../../media-bos');
const search = require('../../qwenwork/search');

const sendJSON = require('../router').sendJSON;

function fail(res, r) {
  return sendJSON(res, r.status || 502, { ok: false, error: r.error || '上游失败' });
}

const routes = [
  {
    // 表单元数据：模型候选 / 音色表透出自 media.js 常量——界面不另抄一份
    // （同一事实写两份迟早漂移，与通道 id 单一来源同一条纪律）。
    method: 'GET',
    path: '/meta',
    handler: ({ res }) => {
      return sendJSON(res, 200, {
        ok: true,
        imageModels: Object.keys(media.IMAGE_ENDPOINTS),
        defaultImageModel: media.DEFAULT_IMAGE_MODEL,
        defaultTtsModel: media.DEFAULT_TTS_MODEL,
        defaultVideoModel: media.DEFAULT_VIDEO_MODEL,
        // OpenAI 音色名（VOICE_MAP 的键）——界面用短名，实际映射在 media.js
        voices: Object.keys(media.VOICE_MAP),
        defaultVoice: media.DEFAULT_VOICE,
        audioFormats: Object.keys(media.AUDIO_TYPES),
        videoTimeoutMs: media.VIDEO_POLL_TIMEOUT_MS,
        // 参考图（图生图）上传的白名单与上限——透出自 media-bos 常量，界面不另抄
        refImageTypes: Object.keys(mediaBos.REF_IMAGE_TYPES),
        refImageMaxBytes: mediaBos.MAX_REF_IMAGE_BYTES,
        // 千问搜索通道的健康读数（探活只读，不消耗额度）
        qwenworkPing: null,
      });
    },
  },
  {
    method: 'POST',
    path: '/image',
    handler: async ({ res, body }) => {
      const r = await media.generateImage({
        prompt: String((body && body.prompt) || '').trim(),
        model: (body && body.model) || undefined,
        size: (body && body.size) || undefined,
        n: body && body.n ? Number(body.n) : undefined,
        quality: (body && body.quality) || undefined,
        // 参考图（图生图）：与网关 /v1/images/generations 同口径，两种字段名都认
        imageUrls: (body && (body.image_urls || body.imageUrls)) || undefined,
      });
      if (!r.ok) return fail(res, r);
      return sendJSON(res, 200, { ok: true, model: r.model, taskId: r.taskId, data: r.data });
    },
  },
  {
    // 参考图（图生图）上传：base64 图片 → BOS 预签名 GET URL，可直接作为
    // 生图 image_urls 入参（2026-12-29 真机探针：dataURL 直传与 BOS URL
    // 两条路都端到端可用，见 docs/LANDING-2026-12-29-P42.md）。
    // 类型白名单按**魔数**判定（不信任调用方声明的 mime_type），上限见
    // media-bos 常量；错误码明确：400 缺参/坏 base64、413 超限、415 格式不支持。
    method: 'POST',
    path: '/reference-image',
    // 请求体是 base64（膨胀 4/3）+ JSON 外壳：上限按图片上限的 base64 口径放宽，
    // 否则默认 1MB 的路由层会先于 media-bos 的字节上限把正常大小的图拒掉。
    // 超限仍回 413（路由层 body_too_large）；media-bos 的 ref_too_large 是
    // 模块级判据（直接调用方用），两条 413 都明确。
    maxBody: Math.ceil(mediaBos.MAX_REF_IMAGE_BYTES * 4 / 3) + 4096,
    handler: async ({ res, body }) => {
      const b64 = String((body && body.image_base64) || '').trim();
      if (!b64) return sendJSON(res, 400, { ok: false, error: '缺少 image_base64（PNG / JPEG / WEBP）' });
      const mime = String((body && body.mime_type) || '').trim().toLowerCase();
      if (mime && !mediaBos.REF_IMAGE_TYPES[mime]) {
        return sendJSON(res, 415, { ok: false, error: `不支持的 mime_type: ${mime}（仅认 ${Object.keys(mediaBos.REF_IMAGE_TYPES).join(' / ')}）`, code: 'ref_bad_format' });
      }
      let image;
      try { image = Buffer.from(b64, 'base64'); } catch (e) {
        return sendJSON(res, 400, { ok: false, error: 'image_base64 不是合法 base64' });
      }
      const v = mediaBos.validateReferenceImage(image);
      if (!v.ok) {
        const status = v.code === 'ref_too_large' ? 413 : v.code === 'ref_bad_format' ? 415 : 400;
        return sendJSON(res, status, { ok: false, error: v.error, code: v.code });
      }
      const webPool = require('../../web-pool');
      const picked = webPool.pick(new Set());
      if (!picked || !picked.account) {
        return sendJSON(res, 503, { ok: false, error: '搭子没有可用网页账号（或全部在冷却/禁用）' });
      }
      const tok = await webPool.getToken(picked.account, false);
      if (!tok.ok) return sendJSON(res, 401, { ok: false, error: tok.error || '取网关 token 失败' });
      const cookieUtil = require('../../cookie');
      const r = await mediaBos.uploadReferenceImage({
        cookie: picked.account.cookie,
        csrfToken: cookieUtil.extractCsrfToken(picked.account.cookie),
        deviceId: require('../../client-shape').ensureDeviceId(picked.account),
        image,
      });
      if (!r.ok) return sendJSON(res, r.status === 401 ? 401 : 502, { ok: false, error: r.error, code: r.code });
      return sendJSON(res, 200, { ok: true, url: r.url, bytes: r.bytes, format: r.format });
    },
  },
  {
    method: 'POST',
    path: '/tts',
    handler: async ({ res, body }) => {
      const r = await media.synthesizeSpeech({
        // buildTtsPayload 读的是 OpenAI speech 语义的 `input`，不是 text
        input: String((body && body.text) || '').trim(),
        voice: (body && body.voice) || undefined,
        format: (body && body.format) || undefined,
      });
      if (!r.ok) return fail(res, r);
      // 音频回 base64（界面 <audio> 直放 data URI）。整包 JSON 有几十 KB~几 MB，
      // TTS 一句话的量级在这里可接受；要落音频文件走网关 OpenAI 端点。
      return sendJSON(res, 200, {
        ok: true,
        contentType: r.contentType,
        audio_base64: r.buffer.toString('base64'),
      });
    },
  },
  {
    // 视频是分钟级任务：generateVideo 内部提交 + 轮询到终态（900s 预算），
    // 这条调用会长时间挂起——前端单独放开 axios 超时，界面上以进度态呈现。
    method: 'POST',
    path: '/video',
    handler: async ({ res, body }) => {
      const r = await media.generateVideo({
        prompt: String((body && body.prompt) || '').trim(),
        model: (body && body.model) || undefined,
      });
      if (!r.ok) return fail(res, r);
      return sendJSON(res, 200, { ok: true, model: r.model, taskId: r.taskId, data: r.data });
    },
  },
  {
    // 搭子 ASR（P1-4）：base64 WAV → 文本。只接受 16k 单声道 PCM16 WAV ≤60s。
    // 与网关 /v1/audio/transcriptions（model=dumate-asr）同一条链路。
    method: 'POST',
    path: '/asr',
    handler: async ({ res, body }) => {
      const dumateAudio = require('../../dumate-audio');
      const b64 = String((body && body.audio_base64) || '').trim();
      if (!b64) return sendJSON(res, 400, { ok: false, error: '缺少 audio_base64（16k 单声道 PCM16 WAV）' });
      let wav;
      try { wav = Buffer.from(b64, 'base64'); } catch (e) { return sendJSON(res, 400, { ok: false, error: 'audio_base64 不是合法 base64' }); }
      const v = dumateAudio.validateWav(wav);
      if (!v.ok) return sendJSON(res, 415, { ok: false, error: v.error, code: v.code });
      const webPool = require('../../web-pool');
      const picked = webPool.pick(new Set());
      if (!picked || !picked.account) {
        return sendJSON(res, 503, { ok: false, error: '搭子没有可用网页账号（或全部在冷却/禁用）' });
      }
      const tok = await webPool.getToken(picked.account, false);
      if (!tok.ok) return sendJSON(res, 401, { ok: false, error: tok.error || '取网关 token 失败' });
      const r = await dumateAudio.transcribe({
        cookie: picked.account.cookie,
        wav,
        gatewayToken: tok.token,
        accountId: require('../../client-shape').accountIdOf(picked.account),
      });
      if (!r.ok) return sendJSON(res, r.statusCode || 502, { ok: false, error: r.error, error_code: r.errorCode });
      return sendJSON(res, 200, { ok: true, text: r.text, duration_s: r.durationSec, ms: r.ms });
    },
  },
  {
    method: 'POST',
    path: '/search',
    handler: async ({ res, body }) => {
      try {
        const out = await search.webSearch({
          query: String((body && body.query) || '').trim(),
          allowedDomains: (body && body.allowed_domains) || undefined,
          blockedDomains: (body && body.blocked_domains) || undefined,
        });
        return sendJSON(res, 200, { ok: true, ...out });
      } catch (e) {
        return sendJSON(res, e.statusCode || 502, { ok: false, error: e.message });
      }
    },
  },
  {
    method: 'POST',
    path: '/image-search',
    handler: async ({ res, body }) => {
      try {
        const out = await search.imageSearch({
          query: String((body && body.query) || '').trim(),
          count: body && body.count ? Number(body.count) : undefined,
        });
        return sendJSON(res, 200, { ok: true, ...out });
      } catch (e) {
        return sendJSON(res, e.statusCode || 502, { ok: false, error: e.message });
      }
    },
  },
];

module.exports = { routes };
