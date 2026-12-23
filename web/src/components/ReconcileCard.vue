<template>
  <!-- 间距由宿主 .page 的 gap 统管：根元素上的 mt-4 会被 .page > * 清零，别再往回加 -->
  <a-card :bordered="false" title="计费对账（每模型实扣）">
    <template #extra>
      <a-space>
        <LabSelect label="对账窗口" v-model:value="days" size="small" style="width: 110px" :options="dayOptions" @change="load" />
        <a-button size="small" :loading="loading" @click="load">刷新</a-button>
      </a-space>
    </template>
    <div class="text-xs text-slate-500 mb-3">
      目的：把<b>倍率漂移</b>（上游改路由 / 倍率元数据过期）从「要跑探针才知道」变成打开页面就看见分布。
      只聚合有逐请求归因账本的通道；千问与搭子的账本是余额快照，单次成本核对走各自的「计费自检」探针。
    </div>

    <a-alert v-if="error" type="warning" show-icon class="mb-3" :message="error" />
    <!-- 后端把单通道异常收进 errors（HTTP 仍是 200）：不渲染会让「少了一个
         tab」看起来像那个通道本来就没有账本 -->
    <a-alert v-if="reconcileErrors.length" type="warning" show-icon class="mb-3"
      message="部分通道对账失败（其余通道的结果仍可用）">
      <template #description>
        <div v-for="e in reconcileErrors" :key="e.channel" class="text-xs">{{ e.channel }}：{{ e.reason }}</div>
      </template>
    </a-alert>

    <a-tabs v-model:active-key="tab" size="small">
      <a-tab-pane v-for="ch in data?.channels || []" :key="ch.channel" :tab="`${ch.channel}（${ch.rows.length} 模型）`">
        <div class="text-xs text-slate-400 mb-2">{{ ch.note }}</div>
        <a-table
          :size="tableSize()"
          :data-source="ch.rows"
          :columns="columnsFor(ch)"
          row-key="model"
          :pagination="ch.rows.length > 10 ? { pageSize: 10, showSizeChanger: false } : false"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'credits'">
              <span class="num">{{ fmtNum1(record.credits_total ?? record.cost_total) }}</span>
            </template>
            <template v-else-if="column.key === 'rate'">
              <span v-if="record.rate_median != null" class="num">
                {{ fmtRate(record.rate_median) }}
                <span class="text-xs text-slate-400">（{{ fmtRate(record.rate_min) }} ~ {{ fmtRate(record.rate_max) }}，{{ record.rate_samples }} 样本）</span>
              </span>
              <span v-else class="text-slate-400 text-xs">—</span>
            </template>
            <template v-else-if="column.key === 'exact'">
              <span class="text-xs">
                <a-tag v-if="record.exact" color="purple">精确 {{ record.exact }}</a-tag>
                <a-tag v-if="record.inexact" color="orange">推断 {{ record.inexact }}</a-tag>
                <a-tag v-if="record.discounted" color="cyan">错峰 {{ record.discounted }}</a-tag>
              </span>
            </template>
          </template>
        </a-table>
      </a-tab-pane>
    </a-tabs>
  </a-card>
</template>

<script setup lang="ts">
import { errText } from '@/utils/errText'
import { tableSize } from '@/stores/table'
import { computed, onMounted, ref, watch } from 'vue'
import LabSelect from '@/components/LabSelect.vue'
import client from '@/api/client'
import { channelStore } from '@/stores/channel'
import { fmtNum } from '@/utils/format'

// 对账判据全在后端（GET /billing/reconcile，纯账本聚合零上游调用）；
// 前端只做天数切换与表格展示。qoder 行的 billed_rate 分布是核心信号——
// 同一模型倍率散得太开（如 min 0.1 / max 3.7）就值得去跑一次计费自检探针。
interface ReconcileRow {
  model: string
  requests: number
  credits_total?: number
  cost_total?: number
  rate_min?: number | null
  rate_median?: number | null
  rate_max?: number | null
  rate_samples?: number
  discounted?: number
  exact?: number
  inexact?: number
}
interface ReconcileChannel {
  channel: string
  kind: string
  note: string
  rows: ReconcileRow[]
}
interface ReconcileData {
  ok: boolean
  days: number
  channels: ReconcileChannel[]
  excluded: Array<{ channel: string; reason: string }>
  errors: Record<string, string>
}

const data = ref<ReconcileData | null>(null)
const loading = ref(false)
const error = ref('')
const reconcileErrors = computed(() =>
  Object.entries(data.value?.errors || {}).map(([channel, reason]) => ({ channel, reason: String(reason) })))
// 默认 tab 跟随当前通道：积分明细页是按通道进入的（TRAE 页看到 qoder 的
// 账本排第一张 tab 是截图核对过的错位——各通道的账只该先看自己的）。
// 对照账本目前只有 qoder/traework 两家，其余通道维持 qoder 兜底
const tab = ref(channelStore.current === 'traework' ? 'traework' : 'qoder')
const days = ref(7)
const dayOptions = [
  { label: '最近 1 天', value: 1 },
  { label: '最近 7 天', value: 7 },
  { label: '最近 30 天', value: 30 },
  { label: '全部', value: 0 },
]

const baseColumns = [
  { title: '模型', dataIndex: 'model' },
  { title: '请求数', dataIndex: 'requests', width: 90 },
  { title: '实扣合计', key: 'credits', width: 120 },
]
const rateColumns = { title: '实测倍率（credits/千tok）', key: 'rate', width: 260 }
const exactColumn = { title: '口径', key: 'exact', width: 210 }

function columnsFor(ch: ReconcileChannel) {
  return ch.channel === 'qoder'
    ? [...baseColumns, rateColumns, exactColumn]
    : [...baseColumns, exactColumn]
}

// 大数（>=1000）保留一位小数、小数原样输出：与倍率列的两位口径互补
const fmtNum1 = (n: number | null | undefined) => fmtNum(n, 1)

// 倍率中位数是除法产物，两位小数千分位（与 fmtNum1 的大数口径互补）
const fmtRate = (n: number | null | undefined) => fmtNum(n)

// 领号判废：days / channel 快速切换时旧窗口的慢响应晚到不能覆盖新结果
let loadSeq = 0
async function load() {
  const seq = ++loadSeq
  loading.value = true
  error.value = ''
  try {
    const r = await client.get(`/billing/reconcile?days=${days.value}`).then((res) => res.data)
    if (seq !== loadSeq) return
    data.value = r
    const channels = (r as ReconcileData).channels || []
    if (!channels.some((c) => c.channel === tab.value)) tab.value = channels[0]?.channel || 'qoder'
  } catch (e: any) {
    if (seq !== loadSeq) return
    error.value = errText(e, '加载失败')
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

// 顶栏切通道后，默认账本要跟着换（与页面其余「watch 通道重拉」同口径）。
// 只在尚无数据时由 load() 的 channels[0] 兜底——用户手动选过 tab 后不抢。
watch(() => channelStore.current, (ch) => {
  tab.value = ch === 'traework' ? 'traework' : 'qoder'
  load()
})

onMounted(load)
</script>
