<template>
  <div class="page">
    <PageHeader title="通道风控" sub="并发帽 / 账号间隔 / 短故障重试 / 限流冷却上限 — 保存即热生效">
      <template #actions>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="load">刷新</a-button>
        <a-button v-if="isAdmin" type="primary" size="small" :loading="saving" :disabled="!loaded" @click="save">保存</a-button>
        <TableDensitySwitch />
</template>
    </PageHeader>

    <a-alert v-if="loadErr" type="error" show-icon closable @close="loadErr = ''"
      :message="`读取风控参数失败：${loadErr}`"
      description="页面当前显示的是内置默认值，不是已保存的配置。排查后点右上角「刷新」重试。" />

    <a-alert type="info" show-icon>
      <template #message>优先级：本页面板 &gt; 环境变量 &gt; 内置默认</template>
      <template #description>
        落 <code>{{ file || 'data/livecfg.json' }}</code>，网关 / 管理端 / 遗留 9084 / MCP 各进程按 mtime 热读，<b>不需要重启</b>。
        各列的 <b>0 语义不同</b>：并发帽填 0 = 没设（回落到环境变量/池默认 4）；
        间隔与重试填 0 = <b>显式关断</b>（穿透环境变量）。清空输入框 = 删除该项配置。
        <b>列是按通道声明的</b>：标「—（本通道无此旋钮）」的格子后端没有消费点，填了也不会生效。
      </template>
    </a-alert>

    <a-card :bordered="false" title="按通道">
      <a-table
        :size="tableSize()"
        :pagination="false"
        row-key="channel"
        :data-source="rows"
        :columns="columns"
        :loading="loading"
        :scroll="{ x: tableX }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'label'">
            <a-tooltip v-if="rowHint(record)" :title="rowHint(record)">
              <span>{{ record.label }}</span>
              <span class="text-xs text-slate-400 ml-1">ⓘ</span>
            </a-tooltip>
            <span v-else>{{ record.label }}</span>
          </template>
          <template v-else-if="isKnobColumn(column.key)">
            <template v-if="knobOf(record, String(column.key))">
              <a-input-number
                :aria-label="`${record.label} ${knobLabel(String(column.key))}`"
                :value="panelOf(record.channel, String(column.key))"
                :min="0"
                :step="column.key === 'minIntervalMs' ? 100 : 1"
                :disabled="!isAdmin"
                :placeholder="knobPlaceholder(record, String(column.key))"
                style="width: 100%"
                @change="(v: any) => setPanel(record.channel, String(column.key), v)"
              />
              <SourceLine :knob="knobOf(record, String(column.key))!" />
            </template>
            <div v-else class="text-xs text-slate-400" style="padding-top: 4px">—（本通道无此旋钮）</div>
          </template>
          <template v-else-if="column.key === 'ops'">
            <a-space>
              <a-popconfirm
                v-if="isAdmin"
                title="复位本通道所有冷却/熔断账号？"
                description="会清空该通道的冷却与熔断状态，账号会立即重新进入选号池——若上游确实在限流，可能立刻再撞一次。"
                ok-text="确认复位"
                cancel-text="取消"
                @confirm="revive(record.channel)"
              >
                <a-button size="small" danger ghost :loading="reviving === record.channel">
                  恢复本通道
                </a-button>
              </a-popconfirm>
              <a-button v-if="isAdmin" size="small" class="ghost-btn" @click="resetChannel(record.channel)">重置</a-button>
            </a-space>
          </template>
        </template>
      </a-table>
      <div class="text-xs text-slate-400 mt-2">
        「恢复本通道」只复位本通道的账号（清冷却 + 熔断 + 禁用 + 暂停），不动其它通道——
        五通道共用一台池，但故障原因是各自上游给的。
        <b>uid 键位有两套</b>：直连四通道是 <code>{{ '<通道>:' }}</code> 前缀，
        <b>搭子走网页凭证池，账号是裸数字 id</b>，所以它按「非直连前缀」匹配（接口响应的 scope 会如实写）。
        并发帽按<b>账号</b>计（单号在途请求数），不是整条通道的并发。
      </div>
    </a-card>

    <a-card :bordered="false" title="内联图片上限（P1-6）">
      <div class="space-y-2 max-w-3xl">
        <div class="grid gap-3" style="grid-template-columns: repeat(auto-fit, minmax(240px, 1fr))">
          <label class="field-line">
            <span class="text-xs text-slate-400">单张上限（MB，0 = 不限）</span>
            <a-input-number
              v-model:value="imageForm.maxMb"
              aria-label="单张上限（MB）"
              :min="0"
              :step="1"
              :disabled="!isAdmin"
              style="width: 160px"
              :placeholder="String(effectiveMb('maxBytes'))"
            />
          </label>
          <label class="field-line">
            <span class="text-xs text-slate-400">长边上限（px，0 = 不缩，建议 ≥ 256）</span>
            <a-input-number
              v-model:value="imageForm.maxEdge"
              aria-label="长边上限（px）"
              :min="0"
              :step="128"
              :disabled="!isAdmin"
              style="width: 160px"
              placeholder="如 1568"
            />
          </label>
          <label class="field-line">
            <span class="text-xs text-slate-400">单请求合计上限（MB，0 = 不限）</span>
            <a-input-number
              v-model:value="imageForm.totalMb"
              aria-label="单请求合计上限（MB）"
              :min="0"
              :step="1"
              :disabled="!isAdmin"
              style="width: 160px"
              :placeholder="String(effectiveMb('maxTotalBytes'))"
            />
          </label>
        </div>
        <div class="text-xs text-slate-500">
          生效：单张 <b class="num">{{ imageBytesFmt(imageBudget.maxBytes) }}</b>
          <a-tag :color="sourceColor(imageBudget.source.maxBytes)" style="margin-left: 6px">{{ sourceLabel(imageBudget.source.maxBytes) }}</a-tag>
          · 合计 <b class="num">{{ imageBytesFmt(imageBudget.maxTotalBytes) }}</b>
          <a-tag :color="sourceColor(imageBudget.source.maxTotalBytes)" style="margin-left: 6px">{{ sourceLabel(imageBudget.source.maxTotalBytes) }}</a-tag>
        </div>
        <div class="text-xs text-slate-400">
          长边上限开启后，超限的内联 <b>PNG</b> 会被就地缩到该长边并重编码（纯 JS + zlib，面积平均）。
          结果按原图指纹缓存——会话历史每轮都重发同一张图，没有缓存等于每轮重算。
          <b>JPEG 不缩</b>（要 huffman 解码，另开一批），仍按上限判定。
        </div>
        <div class="text-xs text-slate-500">
          缓存：{{ imageBudget.cache.entries }} 条 / {{ imageBytesFmt(imageBudget.cache.bytes) }}
          （上限 {{ imageBytesFmt(imageBudget.cache.cap) }}）· 命中 {{ imageBudget.cache.hits }} / 未命中 {{ imageBudget.cache.misses }}
          <a-button v-if="isAdmin" size="small" class="ghost-btn" style="margin-left: 8px" :loading="clearingCache" @click="clearImageCache">
            清缓存
          </a-button>
        </div>
        <div class="text-xs text-slate-400">
          默认<b>不限</b>，只在超限时回 413 并说清「哪一张、多大、上限多少、怎么办」。
          体量统计<b>始终记录</b>（请求日志详情里有「内联图片」一行），外链图只计数不判上限——
          大小在上游手里。
        </div>
      </div>
    </a-card>

    <a-card :bordered="false" title="限流冷却上限（全局）">
      <div class="space-y-2 max-w-3xl">
        <div class="flex items-center gap-3 flex-wrap">
          <a-input-number
            v-model:value="throttleMaxMsPanel"
            aria-label="限流冷却上限（毫秒）"
            :min="0"
            :step="10000"
            :disabled="!isAdmin"
            style="width: 180px; max-width: 100%"
            :placeholder="String(throttleMaxMs.effective || 600000)"
          />
          <span class="text-xs text-slate-400">毫秒。上游按自己的队列长度给等待时长（实测给过 7015 秒），这里封顶。</span>
        </div>
        <div class="text-xs text-slate-500">
          生效 <b class="num">{{ throttleMaxMs.effective }}</b> ms
          <a-tag :color="sourceColor(throttleMaxMs.source)" style="margin-left: 8px">{{ sourceLabel(throttleMaxMs.source) }}</a-tag>
          <span class="ml-2">环境变量 <code>{{ throttleMaxMsEnv }}</code> = {{ throttleMaxMs.envValue ?? '未设' }}</span>
        </div>
        <div class="text-xs text-slate-400">
          下限 1000ms：填 0 或极小值会被抬到 1000 —— 封顶变 0 等于关掉封顶，上游给的 7015 秒会照单全收。
        </div>
      </div>
    </a-card>
  </div>
</template>

<script setup lang="ts">
// 通道风控（调研 P1-9）：把三平台风控设置里真正会影响上游行为的三项搬上台面。
//
// 为什么要有「来源」这一列：同一个旋钮有面板 / 环境变量 / 内置默认三个来源，
// 只在界面上显示一个数字时，「我明明填了 2 怎么还是 4」无从归因。这里每一行
// 都显示生效值与来源，并有「重置」回到 env/默认。
import { errText } from '@/utils/errText'
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import { computed, defineComponent, h, onMounted, reactive, ref } from 'vue'
import { App } from '@/components/antd'
import PageHeader from '@/components/PageHeader.vue'
import { throttleApi } from '@/api/throttle'
import type { ThrottleChannel, ThrottleKnob, ThrottleSnapshot } from '@/api/throttle'
import { isAdmin } from '@/stores/auth'

const { message } = App.useApp()
// 读取失败用持久横幅：表格只显示空白行，toast 一闪即逝，
// 用户会把「读取失败」当成「没有配置」
const loadErr = ref('')
const loading = ref(false)
const saving = ref(false)
// 至少成功读过一次才允许保存：首读失败时 channels=[]、面板是内置默认值，
// 保存会把 throttleMaxMs/imageBudget 整体覆写成 0（等于清空已配置的上限）
const loaded = ref(false)
const reviving = ref('')
const file = ref('')
const channels = ref<ThrottleChannel[]>([])
const throttleMaxMs = reactive({ effective: 600000, source: 'default' as ThrottleKnob['source'], envValue: null as number | null })
const throttleMaxMsEnv = ref('DUMATE_THROTTLE_MAX_MS')
const throttleMaxMsPanel = ref<number | null>(null)
/** 图片上限（面板按 MB 编辑，提交时换成字节——后端面板值统一用字节） */
const imageForm = reactive({ maxMb: 0 as number | null, totalMb: 0 as number | null, maxEdge: 0 as number | null })
const clearingCache = ref(false)
const imageBudget = reactive({
  maxBytes: 0,
  maxTotalBytes: 0,
  maxEdge: 0,
  source: {
    maxBytes: 'default' as 'panel' | 'env' | 'default',
    maxTotalBytes: 'default' as 'panel' | 'env' | 'default',
    maxEdge: 'default' as 'panel' | 'env' | 'default',
  },
  cache: { entries: 0, bytes: 0, cap: 0, hits: 0, misses: 0 },
})

/** 面板里要提交的值：通道 → 旋钮 → 数值 | null */
const panel = reactive<Record<string, Record<string, number | null>>>({})

/** 旋钮表头文案的兜底默认。正常由后端 knobLabels 下发（文案与「后端消费不消费」
 *  是同一件事，硬编码在 Vue 里就会在通道改旋钮时留下过时说法），这份只在读不到时用。 */
const KNOB_LABEL_FALLBACK: Record<string, string> = {
  inflightMax: '在途并发帽（每账号）',
  minIntervalMs: '账号最小间隔（ms）',
  retryMax: '短故障重试次数',
}
const knobLabels = ref<Record<string, string>>({ ...KNOB_LABEL_FALLBACK })
/** 全部旋钮名（后端 throttle.KNOBS 顺序）。未读到就用兜底顺序 */
const knobNames = ref<string[]>(['inflightMax', 'minIntervalMs', 'retryMax'])
/** 通道级说明（后端 knobHint） */
const knobHint = ref<Record<string, string>>({})

/**
 * 列**按接口返回的 supported 旋钮动态生成**：某通道少一个旋钮（搭子无 retryMax）
 * 时该格渲染「—」，而不是给一个填了不生效的输入框。
 * 列本身是全集（各通道 supported 的并集）——按通道裁列会让同一张表每行列数不同。
 */
const columns = computed(() => {
  type Col = { title: string; key: string; width: number; dataIndex?: string }
  const cols: Col[] = [
    { title: '通道', dataIndex: 'label', key: 'label', width: 150 },
  ]
  for (const k of knobNames.value) {
    cols.push({ title: knobLabel(k), key: k, width: 200 })
  }
  cols.push({ title: '操作', key: 'ops', width: 200 })
  return cols
})

const tableX = computed(() => 150 + 200 * knobNames.value.length + 200)

const rows = computed(() => channels.value)

/** 后端 knobs 兼容两种形状：数组（新，主形状）/ 对象（旧，mock 与老实例仍这样给） */
function knobsOf(record: any): ThrottleKnob[] {
  const k = record?.knobs
  if (Array.isArray(k)) return k
  if (k && typeof k === 'object') {
    return Object.keys(k).map((name) => ({ ...k[name], name }))
  }
  return []
}

/** 该通道该旋钮的解析结果；**不支持/不存在时返回 null**（单元格据此画「—」） */
function knobOf(record: any, name: string): ThrottleKnob | null {
  const hit = knobsOf(record).find((k) => (k.name || '') === name)
  if (!hit) return null
  if (hit.supported === false || hit.source === 'unsupported') return null
  return hit
}

function isKnobColumn(key: any): boolean {
  return knobNames.value.includes(String(key))
}

function knobLabel(name: string): string {
  return knobLabels.value[name] || KNOB_LABEL_FALLBACK[name] || name
}

/** 占位符：并发帽/重试给兜底数字，间隔给「0（关）」——0 的语义不同，不能同一句 */
function knobPlaceholder(record: any, name: string): string {
  const k = knobOf(record, name)
  if (name === 'minIntervalMs') return '0（关）'
  return String(k?.fallback ?? '')
}

/** 通道级说明：优先行内 hint，回落到全局 knobHint（旧后端只给其中一种） */
function rowHint(record: any): string {
  if (record?.hint) return String(record.hint)
  return knobHint.value[record?.channel] || ''
}

/** 生效值 + 来源的一行小字（每个单元格下方） */
const SourceLine = defineComponent({
  props: { knob: { type: Object, required: true } },
  setup(props) {
    return () => {
      const k = props.knob as ThrottleKnob
      return h('div', { class: 'text-xs mt-1' }, [
        h('span', { class: 'text-slate-400' }, '生效 '),
        h('b', { class: 'num' }, k.effective == null ? '—' : String(k.effective)),
        h('span', { class: 'text-slate-400', style: 'margin-left:6px' }, `（${sourceLabel(k.source)}）`),
        k.source !== 'panel' && k.panel !== null
          ? h('span', { class: 'text-orange-500', style: 'margin-left:6px' }, '面板值未生效')
          : null,
        k.envValue !== null && k.source !== 'env'
          ? h('div', { class: 'text-slate-400' }, `${k.env} = ${k.envValue}（被面板覆盖）`)
          : null,
      ])
    }
  },
})

function sourceLabel(s: ThrottleKnob['source']) {
  if (s === 'panel') return '本页面板'
  if (s === 'env') return '环境变量'
  if (s === 'unsupported') return '本通道无此旋钮'
  return '内置默认'
}
/** 生效值换算成 MB 显示（面板用 MB 编辑，后端存字节） */
function effectiveMb(k: 'maxBytes' | 'maxTotalBytes') {
  const v = imageBudget[k]
  if (!v) return 0
  return Math.round((v / (1024 * 1024)) * 100) / 100
}

/** 字节 → 人眼可读。口径刻意与后端 image-budget.human 逐字对齐
 *  （KB 取整、MB 一位小数、无 B/GB 档），**不迁移**到共享 fmtBytes——
 *  后者是 B/KB/MB/GB 四档两位小数，与后端口径对不上，前端单方面改就
 *  两处失配。图像上限的 0/未设语义是「不限」，保留这层领域判断。 */
function imageBytesFmt(n?: number | null) {
  const v = Number(n || 0)
  if (!v) return '不限'
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.round(v / 1024)} KB`
}

function sourceColor(s: ThrottleKnob['source']) {
  if (s === 'panel') return 'blue'
  if (s === 'env') return 'orange'
  return 'default'
}

function panelOf(channel: string, knob: string): number | null {
  const row = panel[channel]
  return row && knob in row ? (row[knob] as number | null) : null
}

function setPanel(channel: string, knob: string, v: any) {
  if (!panel[channel]) panel[channel] = {}
  panel[channel][knob] = v === null || v === undefined || v === '' ? null : Number(v)
}

/** 上次保存/加载时的长边值：改了就顺手清缓存（键不含参数，不清会命中旧结果） */
let lastMaxEdge = 0

async function clearImageCache() {
  if (!isAdmin.value) return
  if (clearingCache.value) return
  clearingCache.value = true
  try {
    const { data } = await throttleApi.clearImageCache()
    message.success(`已清 ${data.cleared} 条压缩缓存`)
    await load()
  } catch (e: any) {
    message.error(errText(e, '清缓存失败'))
  } finally { clearingCache.value = false }
}

function resetChannel(channel: string) {
  const ch = channels.value.find((c) => c.channel === channel)
  const next: Record<string, number | null> = {}
  // 只清**本通道支持的旋钮**：给不支持的键提交 null 同样会被后端 strict 清洗
  // 抛错（未知组合一律拒），整次保存失败
  for (const item of ch ? knobsOf(ch) : []) {
    if (!item.name || item.supported === false || item.source === 'unsupported') continue
    next[item.name] = null
  }
  panel[channel] = next
  message.info(`${channel} 已标记为重置，点「保存」后生效`)
}

// 竞态守卫：手动「刷新」与保存后的自动重读会并发在途，慢的旧响应（尤其保存
// 前的快照）晚到会把刚保存的表单值（maxEdge 等）回填回去——回填值与刚落盘的
// 生效值不一致时，下一次保存还会被当作「没变化」而漏清压缩缓存
let loadSeq = 0
async function load() {
  const seq = ++loadSeq
  loading.value = true
  loadErr.value = ''
  try {
    const { data } = await throttleApi.get() as { data: ThrottleSnapshot }
    if (seq !== loadSeq) return // 已有更新的请求发出，这次结果作废
    file.value = data.file || ''
    channels.value = data.channels || []
    // 表头文案与旋钮清单从接口取（后端是「哪条通道有几个旋钮」的单一事实源）；
    // 读不到时保留兜底，不让表格变成空白列
    if (Array.isArray(data.knobs) && data.knobs.length) knobNames.value = [...data.knobs]
    if (data.knobLabels && Object.keys(data.knobLabels).length) {
      knobLabels.value = { ...KNOB_LABEL_FALLBACK, ...data.knobLabels }
    }
    if (data.knobHint) knobHint.value = { ...data.knobHint }
    throttleMaxMs.effective = data.throttleMaxMs?.value ?? 600000
    throttleMaxMs.source = data.throttleMaxMs?.source ?? 'default'
    throttleMaxMs.envValue = data.throttleMaxMs?.envValue ?? null
    throttleMaxMsEnv.value = data.throttleMaxMsEnv || 'DUMATE_THROTTLE_MAX_MS'
    throttleMaxMsPanel.value = data.throttleMaxMs?.panel ? data.throttleMaxMs.panel : null
    const ib = data.imageBudget
    if (ib) {
      imageBudget.maxBytes = ib.maxBytes || 0
      imageBudget.maxTotalBytes = ib.maxTotalBytes || 0
      imageBudget.maxEdge = ib.maxEdge || 0
      imageBudget.source.maxBytes = ib.source?.maxBytes || 'default'
      imageBudget.source.maxTotalBytes = ib.source?.maxTotalBytes || 'default'
      imageBudget.source.maxEdge = ib.source?.maxEdge || 'default'
      if (ib.cache) Object.assign(imageBudget.cache, ib.cache)
      imageForm.maxEdge = ib.panel?.maxEdge ? ib.panel.maxEdge : null
      lastMaxEdge = Number(imageForm.maxEdge) || 0
      // 面板里回填的是**面板值**（0 表示没设），不是生效值——否则「没设」会被
      // 回填成 env 的值，用户一保存就把它固化成了面板值
      imageForm.maxMb = ib.panel?.maxBytes ? Math.round((ib.panel.maxBytes / (1024 * 1024)) * 100) / 100 : null
      imageForm.totalMb = ib.panel?.maxTotalBytes ? Math.round((ib.panel.maxTotalBytes / (1024 * 1024)) * 100) / 100 : null
    }
    for (const ch of channels.value) {
      // 整行重建，只留**本通道支持的旋钮**：
      //  - 给不支持的键提交会让后端 strict 清洗抛「dumate 不支持 retryMax」，
      //    连带同一次保存里别的通道一起失败（一个填不了的格子不该有这种杀伤力）；
      //  - 只增量赋值会留下上一轮的陈旧键（通道改过旋钮清单时尤甚）。
      const next: Record<string, number | null> = {}
      for (const item of knobsOf(ch)) {
        if (!item.name || item.supported === false || item.source === 'unsupported') continue
        next[item.name] = item.panel
      }
      panel[ch.channel] = next
    }
    loaded.value = true
  } catch (e: any) {
    if (seq !== loadSeq) return // 旧请求的慢失败不能盖到新结果上
    loadErr.value = errText(e, '读取风控参数失败')
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

// 1–63px 的长边会把所有图缩成几像素——后端只要求 >0，前端拦一道
function maxEdgeLooksWrong(v: number | null): boolean {
  return v != null && v !== 0 && v < 64
}

async function save() {
  if (!isAdmin.value) return
  if (saving.value) return
  if (!loaded.value) {
    message.warning('风控参数尚未读取成功，不能保存内置默认值——先点右上角「刷新」重试')
    return
  }
  if (maxEdgeLooksWrong(imageForm.maxEdge)) {
    message.error('长边上限太小（1–63px 会把图缩成几像素）——填 0 表示不缩，或给一个 ≥ 64 的值')
    return
  }
  saving.value = true
  try {
    const throttle: Record<string, Record<string, number | null>> = {}
    for (const ch of channels.value) {
      // 只提交该通道**支持的旋钮**：后端 strict 清洗会拒不支持的组合，
      // 带上搭子的 retryMax 会让整次保存 400（连带别的通道一起存不下去）
      const row: Record<string, number | null> = {}
      for (const item of knobsOf(ch)) {
        if (!item.name || item.supported === false || item.source === 'unsupported') continue
        row[item.name] = panelOf(ch.channel, item.name)
      }
      throttle[ch.channel] = row
    }
    const patch: any = { throttle }
    // 0 在本项同样表示「未设」；null 与 0 都回落到 env/默认
    patch.throttleMaxMs = throttleMaxMsPanel.value ? Number(throttleMaxMsPanel.value) : 0
    patch.imageBudget = {
      maxBytes: imageForm.maxMb ? Math.round(Number(imageForm.maxMb) * 1024 * 1024) : 0,
      maxTotalBytes: imageForm.totalMb ? Math.round(Number(imageForm.totalMb) * 1024 * 1024) : 0,
      maxEdge: imageForm.maxEdge ? Math.round(Number(imageForm.maxEdge)) : 0,
    }
    // 改了长边就必须清缓存：缓存键是**原图指纹**、不含参数，不清会一直命中旧结果
    if ((Number(imageForm.maxEdge) || 0) !== lastMaxEdge) {
      try { await throttleApi.clearImageCache() } catch (e) { /* 清不掉不影响保存本身 */ }
    }
    await throttleApi.save(patch)
    message.success('已保存，即时生效（网关按 mtime 重读，无需重启）')
    await load()
  } catch (e: any) {
    message.error(errText(e, '保存失败'))
  } finally {
    saving.value = false
  }
}

async function revive(channel: string) {
  if (!isAdmin.value) return
  if (reviving.value) return
  reviving.value = channel
  try {
    const { data } = await throttleApi.revive(channel)
    if (data.sick === 0) message.info(`${data.label}：没有需要复位的账号（共 ${data.total} 个）`)
    else message.success(`${data.label}：已复位 ${data.revived}/${data.sick} 个账号`)
  } catch (e: any) {
    message.error(errText(e, '复位失败'))
  } finally {
    reviving.value = ''
  }
}

onMounted(load)
</script>
