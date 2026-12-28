import client from './client'

export interface MediaMeta {
  imageModels: string[]
  defaultImageModel: string
  defaultTtsModel: string
  defaultVideoModel: string
  voices: string[]
  defaultVoice: string
  audioFormats: string[]
  videoTimeoutMs: number
}

export interface MediaImageItem {
  url?: string
  b64_json?: string
}

export interface MediaRefImage {
  ok: boolean
  url?: string
  bytes?: number
  format?: string
  error?: string
}

export interface MediaSearchItem {
  title: string
  link: string
  snippet: string
  publishedTime?: string
  hostname?: string
}

export interface MediaImageSearchItem {
  imageUrl: string
  title?: string
  sourceUrl?: string
}

// 媒体端点消耗真实额度且耗时差异大：生图/TTS 给到上游轮询预算的量级，
// 视频按后端 VIDEO_POLL_TIMEOUT_MS 放开（默认 900s）。axios 默认 30s 会把
// 分钟级任务提前掐死——这里是全仓库唯一合理超时放开的位置。
const LONG = 180_000
const VIDEO_TIMEOUT = 920_000

export const mediaApi = {
  meta: () => client.get<MediaMeta>('/media/meta').then((r) => r.data),

  image: (payload: { prompt: string; model?: string; size?: string; n?: number; quality?: string; image_urls?: string[] }, signal?: AbortSignal) =>
    client
      .post<{ ok: boolean; model?: string; taskId?: string; data?: MediaImageItem[]; error?: string }>(
        '/media/image',
        payload,
        { timeout: LONG, signal },
      )
      .then((r) => r.data),

  // 参考图（图生图）上传：base64 → BOS 预签名 URL，作为生图 image_urls 入参。
  // 上传本身零计费（BOS 存储），生图那一步才消耗积分。
  referenceImage: (payload: { image_base64: string; mime_type?: string }, signal?: AbortSignal) =>
    client
      .post<MediaRefImage>('/media/reference-image', payload, { timeout: 120_000, signal })
      .then((r) => r.data),

  tts: (payload: { text: string; voice?: string; format?: string }, signal?: AbortSignal) =>
    client
      .post<{ ok: boolean; contentType?: string; audio_base64?: string; error?: string }>(
        '/media/tts',
        payload,
        { timeout: LONG, signal },
      )
      .then((r) => r.data),

  video: (payload: { prompt: string; model?: string }, signal?: AbortSignal) =>
    client
      .post<{ ok: boolean; model?: string; taskId?: string; data?: { url: string }[]; error?: string }>(
        '/media/video',
        payload,
        { timeout: VIDEO_TIMEOUT, signal },
      )
      .then((r) => r.data),

  search: (payload: { query: string; allowed_domains?: string[]; blocked_domains?: string[] }, signal?: AbortSignal) =>
    client
      .post<{ ok: boolean; items?: MediaSearchItem[]; requestId?: string; error?: string }>(
        '/media/search',
        payload,
        // 后端单次搜索允许 60s；默认 30s 会提前 abort，界面报超时而后端仍在跑
        { timeout: 90_000, signal },
      )
      .then((r) => r.data),

  asr: (payload: { audio_base64: string }, signal?: AbortSignal) =>
    client
      .post<{ ok: boolean; text?: string; duration_s?: number; ms?: number; error?: string }>(
        '/media/asr',
        payload,
        { timeout: 120_000, signal },
      )
      .then((r) => r.data),

  imageSearch: (payload: { query: string; count?: number }, signal?: AbortSignal) =>
    client
      .post<{ ok: boolean; items?: MediaImageSearchItem[]; error?: string }>(
        '/media/image-search',
        payload,
        { timeout: LONG, signal },
      )
      .then((r) => r.data),
}
