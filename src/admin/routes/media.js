// src/admin/routes/media.js - 媒体与搜索端点的管理端试调面
//
// 网关有五条非对话端点（生图 / TTS / 视频生成 / 联网搜索 / 图搜），此前只有
// OpenAI 协议入口，管理端没有任何页面碰到它们——「网关有的功能管理端没显示」。
// 这里进程内直调 media.js / qwenwork/search.js（与 chatlab 同模式：走管理端
// 会话鉴权、消耗真实额度、不做协议翻译）。所有写路径都是 POST——路由器对
// viewer 一律拒绝，不需要这里再判角色。
const media = require('../../media');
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
      });
      if (!r.ok) return fail(res, r);
      return sendJSON(res, 200, { ok: true, model: r.model, taskId: r.taskId, data: r.data });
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
