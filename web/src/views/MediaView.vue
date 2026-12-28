<template>
  <div class="page">
    <PageHeader title="媒体与搜索" sub="生图 / 语音合成 / 视频生成 / 联网搜索 / 图搜——网关非对话端点的试调面">
      <template #actions>
        <a-button size="small" class="ghost-btn" :loading="loadingMeta" @click="loadMeta">刷新</a-button>
      </template>
    </PageHeader>

    <a-alert
      v-if="metaError"
      type="error"
      show-icon
      :message="metaError"
      description="模型/音色元数据读取失败，各表单的下拉是空的；可点右上角「刷新」重试。"
    />

    <a-alert v-if="!isAdmin" type="warning" show-icon
      message="当前为只读（viewer）角色"
      description="媒体与搜索会真实消耗上游积分，提交按钮仅管理员可用（服务端也会拒绝非 GET）；下方表单参数仍可查看。" />

    <a-alert type="info" show-icon>
      <template #message>与聊天测试台同一套规则</template>
      <template #description>
        走管理端登录态、不经密钥与 IP 管控；<b>真实消耗积分</b>（生图 / TTS / 视频走搭子网页凭证池，
        搜索走千问办公账号）。仅 admin 可用。外部客户端走网关的
        <code>/v1/images/generations</code> / <code>/v1/audio/speech</code> /
        <code>/v1/videos/generations</code> / <code>/v1/search/web</code> 端点。
      </template>
    </a-alert>

    <a-row :gutter="12">
      <!-- 生图（搭子，异步任务提交 + 轮询） -->
      <a-col :xs="24" :lg="12" class="mb-3">
        <a-card :bordered="false" title="生图 · 百度搭子" class="h-full">
          <div class="flex flex-col gap-2">
            <a-textarea aria-label="生图提示词" v-model:value="imageForm.prompt" :rows="3" placeholder="提示词，如：一只戴耳机看控制台的橘猫，扁平插画"
              :disabled="imageBusy || !isAdmin" />
            <div class="flex flex-wrap items-center gap-2">
              <LabSelect label="生图模型" v-model:value="imageForm.model" size="small" style="width: 170px"
                :options="imageModelOptions" :disabled="imageBusy || !isAdmin" />
              <LabSelect label="生图尺寸" v-model:value="imageForm.size" size="small" style="width: 130px"
                :options="sizeOptions" :disabled="imageBusy || !isAdmin" />
              <a-input-number aria-label="生图数量" v-model:value="imageForm.n" size="small" :min="1" :max="4" style="width: 90px"
                :disabled="imageBusy || !isAdmin" />
              <span class="text-xs text-slate-500">张（1–4）</span>
              <a-button v-if="isAdmin" size="small" type="primary" :loading="imageBusy" :disabled="!imageForm.prompt.trim() || imageBusy"
                @click="runImage">生成</a-button>
              <span v-if="imageWaited" class="text-xs text-slate-400 num">{{ imageWaited }}</span>
              <span v-else-if="imageElapsed" class="text-xs text-slate-400 num">{{ imageElapsed }}</span>
            </div>
            <!-- 参考图（图生图）：上传为 BOS 预签名 URL，生成时作为 image_urls 入参；
                 上游也直接认 dataURL（2026-12-29 真机探针），这里走 URL 是为了让
                 上传与生成两步各自可单独重试、失败原因可分辨 -->
            <div class="flex flex-wrap items-center gap-2">
              <input type="file" accept="image/png,image/jpeg,image/webp" aria-label="选择参考图"
                :disabled="refBusy || !isAdmin" @change="onRefImageFile" />
              <a-button v-if="isAdmin" size="small" :loading="refBusy"
                :disabled="!refB64 || refBusy" @click="runRefImageUpload">上传参考图</a-button>
              <template v-if="refUrl">
                <a :href="refUrl" target="_blank" rel="noreferrer" class="text-xs text-slate-400 num max-w-full truncate" :title="refUrl">参考图已上传 {{ refBytes }}B</a>
                <a-button size="small" type="link" :disabled="refBusy" @click="clearRefImage">清除</a-button>
              </template>
              <span v-else-if="refFileName" class="text-xs text-slate-500 max-w-full truncate" :title="refFileName">{{ refFileName }}</span>
            </div>
            <div v-if="refUrl" class="flex items-center gap-2">
              <img :src="refUrl" alt="参考图" referrerpolicy="no-referrer" class="ref-thumb" />
            </div>
            <a-alert v-if="refError" type="error" show-icon :message="refError" class="mt-1" />
            <a-alert v-if="imageError" type="error" show-icon :message="imageError" class="mt-1" />
            <div v-if="imageUrls.length" class="image-grid">
              <a v-for="(u, i) in imageUrls" :key="i" :href="u" target="_blank" rel="noreferrer">
                <div v-if="brokenImg[u]" class="img-broken">
                  <span>图片加载失败</span>
                </div>
                <img v-else :src="u" alt="生成结果" loading="lazy" referrerpolicy="no-referrer" @error="markBroken(u)" />
              </a>
            </div>
            <div v-if="imageTaskId" class="text-xs text-slate-500">taskId: <span class="num">{{ imageTaskId }}</span></div>
          </div>
        </a-card>
      </a-col>

      <!-- 语音合成（搭子，同步返回音频字节） -->
      <a-col :xs="24" :lg="12" class="mb-3">
        <a-card :bordered="false" title="语音合成 TTS · 百度搭子" class="h-full">
          <div class="flex flex-col gap-2">
            <a-textarea v-model:value="ttsForm.text" aria-label="TTS 待合成文本" :rows="3" placeholder="要转成语音的文本"
              :disabled="ttsBusy || !isAdmin" />
            <div class="flex flex-wrap items-center gap-2">
              <LabSelect label="音色" v-model:value="ttsForm.voice" size="small" style="width: 150px"
                :options="voiceOptions" :disabled="ttsBusy || !isAdmin" />
              <LabSelect label="音频格式" v-model:value="ttsForm.format" size="small" style="width: 100px"
                :options="formatOptions" :disabled="ttsBusy || !isAdmin" />
              <a-button v-if="isAdmin" size="small" type="primary" :loading="ttsBusy" :disabled="!ttsForm.text.trim() || ttsBusy"
                @click="runTts">合成</a-button>
              <span v-if="ttsElapsed" class="text-xs text-slate-400 num">{{ ttsElapsed }}</span>
            </div>
            <a-alert v-if="ttsError" type="error" show-icon :message="ttsError" class="mt-1" />
            <audio v-if="ttsDataUri" :src="ttsDataUri" controls class="w-full mt-1" />
          </div>
        </a-card>
      </a-col>
    </a-row>

    <a-row :gutter="12">
      <!-- 联网搜索（千问） -->
      <a-col :xs="24" :lg="12" class="mb-3">
        <a-card :bordered="false" title="联网搜索 · 千问办公" class="h-full">
          <div class="flex flex-col gap-2">
            <a-input-search v-model:value="searchForm.query" aria-label="联网搜索关键词" placeholder="搜索词，如：dumate2api 仓库" enter-button="搜索"
              :loading="searchBusy" :disabled="searchBusy || !isAdmin" @search="runSearch" />
            <a-alert v-if="searchError" type="error" show-icon :message="searchError" class="mt-1" />
            <div v-if="searchItems.length" class="search-list">
              <div v-for="(it, i) in searchItems" :key="i" class="search-item">
                <a :href="it.link" target="_blank" rel="noreferrer" class="search-title">{{ it.title }}</a>
                <div class="text-xs text-slate-500">{{ it.hostname || '—' }}<template v-if="it.publishedTime"> · {{ it.publishedTime }}</template></div>
                <div class="text-xs text-slate-400">{{ it.snippet }}</div>
              </div>
            </div>
            <div v-else-if="!searchBusy && searchDone" class="text-xs text-slate-500">没有结果</div>
          </div>
        </a-card>
      </a-col>

      <!-- 图搜（千问） -->
      <a-col :xs="24" :lg="12" class="mb-3">
        <a-card :bordered="false" title="图片搜索 · 千问办公" class="h-full">
          <div class="flex flex-col gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <a-input v-model:value="imgSearchForm.query" aria-label="图搜关键词" placeholder="图搜关键词" @press-enter="runImageSearch"
                :disabled="imgSearchBusy || !isAdmin" class="min-w-0 flex-1" />
              <a-input-number aria-label="图搜结果数" v-model:value="imgSearchForm.count" size="small" :min="1" :max="10" style="width: 90px"
                :disabled="imgSearchBusy || !isAdmin" />
              <span class="text-xs text-slate-500">个（1–10）</span>
              <a-button v-if="isAdmin" size="small" type="primary" :loading="imgSearchBusy"
                :disabled="!imgSearchForm.query.trim() || imgSearchBusy" @click="runImageSearch">搜索</a-button>
            </div>
            <a-alert v-if="imgSearchError" type="error" show-icon :message="imgSearchError" class="mt-1" />
            <div v-if="imgSearchItems.length" class="image-grid">
              <a v-for="(it, i) in imgSearchItems" :key="i" :href="it.sourceUrl || it.imageUrl" target="_blank"
                rel="noreferrer" :title="it.title">
                <!-- 外站热链图必然有一部分已失效/防盗链（实测 4 张里 1 张 301 死链、
                     其余慢加载），裂图标交给占位卡——链接仍指向源页面，布局不塌 -->
                <div v-if="brokenImg[it.imageUrl]" class="img-broken">
                  <span>原图不可用</span>
                  <span class="text-xs">点击打开源页面</span>
                </div>
                <img v-else :src="it.imageUrl" alt="图搜结果" loading="lazy" referrerpolicy="no-referrer" @error="markBroken(it.imageUrl)" />
              </a>
            </div>
            <div v-else-if="!imgSearchBusy && imgSearchDone" class="text-xs text-slate-500">没有结果</div>
          </div>
        </a-card>
      </a-col>
    </a-row>

    <!-- 语音转写（搭子 ASR，P1-4）：16k 单声道 PCM16 WAV ≤60s -->
    <a-card :bordered="false" title="语音转写 ASR · 百度搭子">
      <div class="flex flex-col gap-2">
        <a-alert type="info" show-icon :message="'仅支持 16 kHz 单声道 PCM16 WAV，≤60 秒（上游约束）'" />
        <div class="flex flex-wrap items-center gap-2">
          <input type="file" accept=".wav,audio/wav,audio/x-wav" aria-label="选择 WAV 文件" :disabled="asrBusy || !isAdmin" @change="onAsrFile" />
          <a-button v-if="isAdmin" size="small" type="primary" :loading="asrBusy" :disabled="!asrAudioB64 || asrBusy" @click="runAsr">转写</a-button>
          <span v-if="asrFileName" class="text-xs text-slate-400 max-w-full truncate" :title="asrFileName">{{ asrFileName }}</span>
          <span v-if="asrElapsed" class="text-xs text-slate-400 num">{{ asrElapsed }}</span>
        </div>
        <a-alert v-if="asrError" type="error" show-icon :message="asrError" class="mt-1" />
        <div v-if="asrText" class="text-sm whitespace-pre-wrap break-words">{{ asrText }}</div>
      </div>
    </a-card>

    <!-- 视频生成：分钟级任务，单独占一整行 -->
    <a-card :bordered="false">
      <template #title>视频生成 · 百度搭子（分钟级任务）</template>
      <div class="flex flex-col gap-2">
        <a-textarea v-model:value="videoForm.prompt" aria-label="视频描述提示词" :rows="2" placeholder="视频描述，如：一台服务器机柜里长出一棵发光的树，赛博朋克风格"
          :disabled="videoBusy || !isAdmin" />
        <div class="flex flex-wrap items-center gap-2">
          <LabSelect label="视频模型" v-model:value="videoForm.model" size="small" style="width: 170px"
            :options="videoModelOptions" :disabled="videoBusy || !isAdmin" />
          <a-button v-if="isAdmin" size="small" type="primary" :loading="videoBusy" :disabled="!videoForm.prompt.trim() || videoBusy"
            @click="runVideo">{{ videoBusy ? '生成中（分钟级）…' : '提交生成' }}</a-button>
          <span v-if="videoWaited" class="text-xs text-slate-400 num">{{ videoWaited }}</span>
          <span v-else-if="videoElapsed" class="text-xs text-slate-400 num">{{ videoElapsed }}</span>
          <span class="text-xs text-slate-500">提交后本页面会一直等到上游出片（超时上限
            <span class="num">{{ Math.round((meta?.videoTimeoutMs || 900000) / 1000) }}s</span>，超时任务仍在上游继续）</span>
        </div>
        <a-alert v-if="videoError" type="error" show-icon :message="videoError" class="mt-1" />
        <div v-if="videoUrls.length">
          <video v-for="(u, i) in videoUrls" :key="i" :src="u" controls class="w-full mt-1 rounded" />
        </div>
        <div v-if="videoTaskId" class="text-xs text-slate-500">taskId: <span class="num">{{ videoTaskId }}</span></div>
      </div>
    </a-card>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import PageHeader from '@/components/PageHeader.vue'
import LabSelect from '@/components/LabSelect.vue'
import { mediaApi } from '@/api/media'
import type { MediaMeta, MediaSearchItem, MediaImageSearchItem } from '@/api/media'
import { fmtMs } from '@/utils/format'
import { errText, withActionHint } from '@/utils/errText'
import { isAdmin } from '@/stores/auth'

const loadingMeta = ref(false)
const metaError = ref('')
const meta = ref<MediaMeta | null>(null)

const imageForm = reactive({ prompt: '', model: '', size: '1024x1024', n: 1 })
// 在途请求控制器集合：生图 / TTS / 视频 / ASR / 搜索各自可能并发跑，切走页面时
// 一律 abort（否则分钟级任务结束还会写已卸载组件的 ref，并白占一条连接）。
// 用集合而不是单个变量——单变量时后发起的任务会覆盖前一个的句柄，卸载时漏 abort。
const taskCtls = new Set<AbortController>()
function newCtl(): AbortController {
  const c = new AbortController()
  taskCtls.add(c)
  return c
}
onBeforeUnmount(() => {
  for (const c of taskCtls) c.abort()
  taskCtls.clear()
  stopWatch()
})

const imageBusy = ref(false)
const imageError = ref('')
const imageUrls = ref<string[]>([])
const imageTaskId = ref('')
const imageElapsed = ref('')
// 参考图（图生图）：本地 base64 → 上传换 BOS 预签名 URL → 生成时作为 image_urls
const refB64 = ref('')
const refUrl = ref('')
const refBytes = ref(0)
const refFileName = ref('')
const refBusy = ref(false)
const refError = ref('')
let refFileSeq = 0

// 搭子 ASR（P1-4）
const asrBusy = ref(false)
const asrAudioB64 = ref('')
const asrFileName = ref('')
const asrText = ref('')
const asrError = ref('')
const asrElapsed = ref('')
// 连续选文件时 FileReader 的异步回调可能乱序到达：先读的 A 晚于 B 完成会把
// B 的内容盖回成 A（界面显示 B 文件名、实际送去转写的是 A）。每次选择领号判废。
let asrFileSeq = 0
function onAsrFile(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0]
  const seq = ++asrFileSeq
  asrError.value = ''
  asrText.value = ''
  asrAudioB64.value = ''
  asrFileName.value = ''
  // 换了文件后，上一次转写的耗时不能继续挂在旁边冒充本次结果
  asrElapsed.value = ''
  if (!f) return
  asrFileName.value = f.name
  const reader = new FileReader()
  reader.onload = () => {
    if (seq !== asrFileSeq) return // 已有更新的选择，这次结果作废
    const s = String(reader.result || '')
    const i = s.indexOf(',')
    asrAudioB64.value = i >= 0 ? s.slice(i + 1) : s
  }
  reader.onerror = () => { if (seq === asrFileSeq) asrError.value = '读取文件失败' }
  reader.readAsDataURL(f)
}
async function runAsr() {
  if (!isAdmin.value) return
  if (asrBusy.value) return
  if (!asrAudioB64.value) return
  const ctl = newCtl()
  asrBusy.value = true
  asrError.value = ''
  asrText.value = ''
  // 先清上一次耗时：失败/重跑时旧值不能冒充本次结果
  asrElapsed.value = ''
  const t0 = Date.now()
  const timer = setInterval(() => { asrElapsed.value = ((Date.now() - t0) / 1000).toFixed(1) + 's' }, 200)
  try {
    const data = await mediaApi.asr({ audio_base64: asrAudioB64.value }, ctl.signal)
    if (data?.ok) asrText.value = data.text || ''
    else asrError.value = data?.error || '转写失败'
  } catch (e: unknown) {
    asrError.value = errMsg(e)
  } finally {
    clearInterval(timer)
    asrBusy.value = false
    asrElapsed.value = ((Date.now() - t0) / 1000).toFixed(1) + 's'
    taskCtls.delete(ctl)
  }
}

const ttsForm = reactive({ text: '', voice: '', format: 'mp3' })
const ttsBusy = ref(false)
const ttsError = ref('')
const ttsDataUri = ref('')
const ttsElapsed = ref('')

const videoForm = reactive({ prompt: '', model: '' })
const videoBusy = ref(false)
const videoError = ref('')
const videoUrls = ref<string[]>([])
const videoTaskId = ref('')
const videoElapsed = ref('')

const searchForm = reactive({ query: '' })
const searchBusy = ref(false)
const searchDone = ref(false)
const searchError = ref('')
const searchItems = ref<MediaSearchItem[]>([])

// 裂图降级：imageUrl 加载失败 → 占位卡（链接保留指向源页面）。key 用 URL，
// 新一轮搜索重置（runImage / runImageSearch 里清数组时一并清这里）
const brokenImg = ref<Record<string, boolean>>({})
function markBroken(u: string) {
  brokenImg.value = { ...brokenImg.value, [u]: true }
}
function resetBroken() {
  brokenImg.value = {}
}

const imgSearchForm = reactive({ query: '', count: 4 })
const imgSearchBusy = ref(false)
const imgSearchError = ref('')
const imgSearchItems = ref<MediaImageSearchItem[]>([])
// 「本次搜完了但没有结果」——与联网搜索同款口径，缺了它就分不清
// 「还在搜」「搜完没结果」「没搜过」
const imgSearchDone = ref(false)

const imageModelOptions = computed(() =>
  (meta.value?.imageModels || []).map((m) => ({ value: m, label: m })))
const videoModelOptions = computed(() => {
  const d = meta.value?.defaultVideoModel
  return d ? [{ value: d, label: d }] : []
})
const voiceOptions = computed(() =>
  (meta.value?.voices || []).map((v) => ({ value: v, label: v })))
const formatOptions = computed(() =>
  (meta.value?.audioFormats || ['mp3']).map((f) => ({ value: f, label: f })))
const sizeOptions = [
  { value: '1024x1024', label: '1024x1024' },
  { value: '1K', label: '1K' },
  { value: '2K', label: '2K' },
  { value: '4K', label: '4K' },
]

// 等待中的秒表：视频上限 900s，等待期间必须能看见「还在等 / 已等多久」。
// 原来只有 videoElapsed='…' 且不随时间变，失败后也停在「…」，像假死。
const imageWaited = ref('')
const videoWaited = ref('')
// 两张卡各自独立计时：生图与视频可以同时在跑，共用一个定时器句柄时
// 后启动的会把前一个的秒表停掉，先结束的那个又会停掉另一个的——两张卡
// 都定格在一个不动的「已等待 Ns」上，正是秒表想消除的「像假死」。
const waitTimers = new Map<object, ReturnType<typeof setInterval>>()
function startWatch(target: { value: string }) {
  stopWatch(target)
  const t0 = Date.now()
  target.value = '已等待 0s'
  waitTimers.set(target, setInterval(() => {
    target.value = `已等待 ${Math.round((Date.now() - t0) / 1000)}s`
  }, 1000))
}
/** 传 target 只停这一张卡的秒表；不传 = 停全部（卸载） */
function stopWatch(target?: { value: string }) {
  if (target) {
    const t = waitTimers.get(target)
    if (t) { clearInterval(t); waitTimers.delete(target) }
    return
  }
  for (const t of waitTimers.values()) clearInterval(t)
  waitTimers.clear()
}

// 计时器：开始时记 t0，结束调 stop() 拿耗时——显示统一走 fmtMs
// （≥1s 两位小数秒，否则毫秒），不做成秒表组件。
function stopwatch() {
  const t0 = Date.now()
  return () => fmtMs(Date.now() - t0)
}

async function loadMeta() {
  if (loadingMeta.value) return
  loadingMeta.value = true
  try {
    const m = await mediaApi.meta()
    meta.value = m
    // 成功必须清掉上一次的失败横幅：否则重试成功后仍挂着「读取失败，下拉是空的」
    metaError.value = ''
    if (!imageForm.model && m.defaultImageModel) imageForm.model = m.defaultImageModel
    if (!videoForm.model && m.defaultVideoModel) videoForm.model = m.defaultVideoModel
    if (!ttsForm.voice && m.voices?.length) {
      // 默认音色取表里第一个（DEFAULT_VOICE 是映射后的长名，界面只列短名）
      ttsForm.voice = m.voices[0]
    }
  } catch (e: any) {
    // 拉不到时按钮自然禁用，但要说明原因——模型下拉全空会被读成「没有模型」
    metaError.value = errText(e, '读取模型/音色元数据失败')
  } finally {
    loadingMeta.value = false
  }
}

async function runImage() {
  if (!isAdmin.value) return
  if (imageBusy.value) return
  const ctl = newCtl()
  imageBusy.value = true
  imageError.value = ''
  imageUrls.value = []
  resetBroken()
  imageTaskId.value = ''
  // 重跑时先清上一次的耗时：失败后停在旧值会被当成本次结果
  imageElapsed.value = ''
  const stop = stopwatch()
  startWatch(imageWaited)
  try {
    const r = await mediaApi.image({
      prompt: imageForm.prompt.trim(),
      model: imageForm.model || undefined,
      size: imageForm.size,
      n: imageForm.n,
      // 参考图：已上传的 BOS 预签名 URL 直接作为 image_urls 入参
      image_urls: refUrl.value ? [refUrl.value] : undefined,
    }, ctl.signal)
    if (!r.ok) {
      imageError.value = withActionHint(r.error || '生成失败')
      return
    }
    imageUrls.value = (r.data || []).map((x) => x.url || '').filter(Boolean)
    imageTaskId.value = r.taskId || ''
    imageElapsed.value = stop()
  } catch (e: unknown) {
    imageError.value = errMsg(e)
    // 失败时上次任务的 taskId 不能留在界面冒充本次结果
    imageTaskId.value = ''
  } finally {
    stopWatch(imageWaited)
    imageWaited.value = ''
    imageBusy.value = false
    taskCtls.delete(ctl)
  }
}

function onRefImageFile(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0]
  const seq = ++refFileSeq
  refError.value = ''
  refB64.value = ''
  refUrl.value = ''
  refBytes.value = 0
  refFileName.value = ''
  if (!f) return
  refFileName.value = f.name
  const reader = new FileReader()
  reader.onload = () => {
    if (seq !== refFileSeq) return // 已有更新的选择，这次结果作废
    const s = String(reader.result || '')
    const i = s.indexOf(',')
    refB64.value = i >= 0 ? s.slice(i + 1) : s
  }
  reader.onerror = () => { if (seq === refFileSeq) refError.value = '读取参考图失败' }
  reader.readAsDataURL(f)
}
async function runRefImageUpload() {
  if (!isAdmin.value) return
  if (refBusy.value || !refB64.value) return
  refBusy.value = true
  refError.value = ''
  try {
    const r = await mediaApi.referenceImage({ image_base64: refB64.value })
    if (r?.ok && r.url) {
      refUrl.value = r.url
      refBytes.value = r.bytes || 0
      refError.value = ''
    } else {
      refError.value = r?.error || '参考图上传失败'
    }
  } catch (e: unknown) {
    refError.value = errMsg(e)
  } finally {
    refBusy.value = false
  }
}
function clearRefImage() {
  refFileSeq += 1 // 作废在途的 FileReader 回调
  refB64.value = ''
  refUrl.value = ''
  refBytes.value = 0
  refFileName.value = ''
  refError.value = ''
}

async function runTts() {
  if (!isAdmin.value) return
  if (ttsBusy.value) return
  const ctl = newCtl()
  ttsBusy.value = true
  ttsError.value = ''
  ttsDataUri.value = ''
  ttsElapsed.value = '' // 同上：重跑/失败时不留上一次耗时
  const stop = stopwatch()
  try {
    const r = await mediaApi.tts({
      text: ttsForm.text.trim(),
      voice: ttsForm.voice || undefined,
      format: ttsForm.format || undefined,
    }, ctl.signal)
    if (!r.ok) {
      ttsError.value = withActionHint(r.error || '合成失败')
      return
    }
    ttsDataUri.value = `data:${r.contentType || 'audio/mpeg'};base64,${r.audio_base64}`
    ttsElapsed.value = stop()
  } catch (e: unknown) {
    ttsError.value = errMsg(e)
  } finally {
    ttsBusy.value = false
    taskCtls.delete(ctl)
  }
}

async function runVideo() {
  if (!isAdmin.value) return
  if (videoBusy.value) return
  const ctl = newCtl()
  videoBusy.value = true
  videoError.value = ''
  videoUrls.value = []
  videoTaskId.value = ''
  videoElapsed.value = '' // 重跑/失败时清理上一次耗时（成功分支只在结尾写）
  const stop = stopwatch()
  startWatch(videoWaited)
  try {
    const r = await mediaApi.video({ prompt: videoForm.prompt.trim(), model: videoForm.model || undefined }, ctl.signal)
    if (!r.ok) {
      videoError.value = withActionHint(r.error || '生成失败')
      return
    }
    videoUrls.value = (r.data || []).map((x) => x.url).filter(Boolean)
    videoTaskId.value = r.taskId || ''
    videoElapsed.value = stop()
  } catch (e: unknown) {
    const msg = errMsg(e)
    // 超时明确说「已等多久 / 上游任务可能仍在执行」，不混同于普通失败
    videoError.value = msg.includes('超时')
      ? `${msg}——本次等待上限 ${Math.round((meta.value?.videoTimeoutMs || 900000) / 1000)}s，上游任务可能仍在执行`
      : msg
    videoTaskId.value = '' // 失败后不留下次任务的 taskId 冒充本次结果
    videoElapsed.value = ''
  } finally {
    stopWatch(videoWaited)
    videoWaited.value = ''
    videoBusy.value = false
    taskCtls.delete(ctl)
  }
}

async function runSearch() {
  if (!isAdmin.value) return
  if (searchBusy.value) return
  if (!searchForm.query.trim()) return
  const ctl = newCtl()
  searchBusy.value = true
  searchError.value = ''
  searchItems.value = []
  // 完成标志复位：上一次的成功态不能带到这一次——否则新一轮搜索期间
  // 「没有结果」和真实结果会同时出现
  searchDone.value = false
  try {
    const r = await mediaApi.search({ query: searchForm.query.trim() }, ctl.signal)
    if (!r.ok) {
      searchError.value = withActionHint(r.error || '搜索失败')
      return
    }
    searchItems.value = r.items || []
    searchDone.value = true
  } catch (e: unknown) {
    searchError.value = errMsg(e)
  } finally {
    searchBusy.value = false
    taskCtls.delete(ctl)
  }
}

async function runImageSearch() {
  if (!isAdmin.value) return
  if (imgSearchBusy.value) return
  if (!imgSearchForm.query.trim()) return
  const ctl = newCtl()
  imgSearchBusy.value = true
  imgSearchError.value = ''
  imgSearchItems.value = []
  imgSearchDone.value = false
  resetBroken()
  try {
    const r = await mediaApi.imageSearch({
      query: imgSearchForm.query.trim(),
      count: imgSearchForm.count,
    }, ctl.signal)
    if (!r.ok) {
      imgSearchError.value = withActionHint(r.error || '搜索失败')
      return
    }
    imgSearchItems.value = r.items || []
    imgSearchDone.value = true
  } catch (e: unknown) {
    imgSearchError.value = errMsg(e)
  } finally {
    imgSearchBusy.value = false
    taskCtls.delete(ctl)
  }
}

function errMsg(e: unknown): string {
  const ax = e as { name?: string; response?: { data?: { error?: string } }; message?: string }
  // 离开页面主动取消不算失败（axios 的取消错误名是 CanceledError）
  if (ax?.name === 'AbortError' || ax?.name === 'CanceledError') return ''
  return withActionHint(errText(e, '请求失败'))
}

onMounted(loadMeta)
</script>

<style scoped>
.image-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 8px;
}
.image-grid img {
  width: 100%;
  aspect-ratio: 1;
  object-fit: cover;
  border-radius: var(--lab-radius-8);
  border: 1px solid var(--lab-border);
  display: block;
}
/* 参考图缩略：单张小图，不进 image-grid 的 140px 多列排布 */
.ref-thumb {
  width: 96px;
  height: 96px;
  object-fit: cover;
  border-radius: var(--lab-radius-8);
  border: 1px solid var(--lab-border);
  display: block;
}
/* 裂图占位：与 img 同尺寸的灰底卡，文字居中——布局不塌、链接保留 */
.image-grid .img-broken {
  width: 100%;
  aspect-ratio: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  font-size: 12px;
  color: var(--lab-text-mute);
  background: var(--lab-surface-2);
  border: 1px dashed var(--lab-border-strong);
  border-radius: var(--lab-radius-8);
  text-align: center;
  padding: 8px;
}
.search-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.search-item .search-title {
  color: var(--lab-primary);
  font-size: 14px;
  font-weight: 500;
}
</style>
