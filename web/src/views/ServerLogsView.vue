<template>
  <div class="page">
    <PageHeader title="运行日志" sub="本管理端进程的控制台输出 · 敏感行整行丢弃">
      <template #actions>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="load">刷新</a-button>
        <TableDensitySwitch />
</template>
    </PageHeader>

    <a-alert type="warning" show-icon>
      <template #message>只读进程内缓冲 + 每日归档</template>
      <template #description>
        内存环按行首特征分 chat / task / sys 三频道（[chat] 等显式标签直接命中；
        [keepalive] 等巡检前缀归 task，其余 sys），task 结果不被对话流量冲掉。
        每天一份 JSONL 落 <code>data/logs/</code>（30 天滚动清理），可按天数导出 ZIP。
        命中 token / secret / authorization / cookie / password / api_key / Bearer / sk- 形状的
        <b>整行不进缓冲也不落盘</b>，不是发出后再打码。每频道最多 {{ capacity }} 行、SSE 订阅者上限 4。
      </template>
    </a-alert>

    <a-card :bordered="false">
      <div class="flex flex-wrap items-center gap-2 mb-3">
        <LabSelect label="日志频道" v-model:value="channel" size="small" style="width: 130px" :options="channelOptions" />
        <LabSelect label="日志级别" v-model:value="level" size="small" style="width: 110px" :options="levelOptions" />
        <a-input v-model:value="keyword" size="small" aria-label="日志关键字筛选" allow-clear placeholder="关键字" style="width: 200px" />
        <!-- 小尺寸 a-switch 不渲染 checked-children 文字（CLAUDE.md 纪律），
             跟随/暂停两个态外观一样，必须把状态写在外部标签上 -->
        <label class="flex items-center gap-1.5 cursor-pointer" title="开启：实时接收新日志并滚动到底部；关闭：断开 SSE 暂停接收（恢复后重连，并回放最近 500 行缓冲）">
          <span class="text-xs whitespace-nowrap" :class="follow ? 'text-cyan-600 dark:text-cyan-400' : 'text-slate-500'">
            {{ follow ? '实时接收中' : '已暂停接收' }}
          </span>
          <a-switch v-model:checked="follow" size="small" aria-label="实时接收日志" />
        </label>
        <a-tag :color="connected ? 'green' : 'default'">{{ connected ? 'SSE 已连接' : 'SSE 未连接' }}</a-tag>
        <span class="text-xs text-slate-400">
          共 {{ visibleRows.length }} 行<template v-if="channel === ''">（chat {{ byChannel.chat || 0 }} / task {{ byChannel.task || 0 }} / sys {{ byChannel.sys || 0 }}）</template>/ 每频道容量 {{ capacity }}
        </span>
        <span class="flex-1" />
        <LabSelect label="导出天数" v-model:value="exportDays" size="small" style="width: 110px" :options="exportDayOptions" />
        <a-button size="small" @click="doExport">导出 ZIP</a-button>
      </div>

      <a-table
        :size="tableSize()"
        :loading="loading"
        :columns="columns"
        :data-source="visibleRows"
        :locale="{
          emptyText: channel !== '' || level !== '' || keyword !== ''
            ? '没有匹配的行——放宽频道 / 级别 / 关键字筛选，或等新日志到达'
            : '缓冲区还没有日志（管理端刚启动或刚清过缓冲）',
        }"
        row-key="seq"
        :pagination="{ pageSize: 20, size: 'small', showSizeChanger: false }"
        :sticky="{ offsetHeader: 58 }"
        :scroll="{ y: 520 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'ts'">
            <span class="num">{{ fmtTime(record.ts) }}</span>
          </template>
          <template v-else-if="column.key === 'level'">
            <a-tag :color="record.level === 'error' ? 'red' : record.level === 'warn' ? 'orange' : 'default'">
              {{ record.level }}
            </a-tag>
          </template>
          <template v-else-if="column.key === 'ch'">
            <a-tag :color="chColor(record.ch)">{{ record.ch }}</a-tag>
          </template>
          <template v-else-if="column.key === 'text'">
            <code class="log-line">{{ stripTs(record.text) }}</code>
          </template>
        </template>
      </a-table>
    </a-card>
  </div>
</template>

<script setup lang="ts">
import { errText } from '@/utils/errText'
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import LabSelect from '@/components/LabSelect.vue'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { App } from '@/components/antd'
import PageHeader from '@/components/PageHeader.vue'
import { logsApi } from '@/api/traeruntime'
import type { ServerLogRow, ServerLogChannel } from '@/api/traeruntime'
import { fmtTime } from '@/utils/format'

const { message } = App.useApp()
const rows = ref<ServerLogRow[]>([])
// 频道计数对**可见行**现算：后端 byChannel 是原始行计数（含被 stripTs
// 过滤掉的空行），与 visibleRows.length 口径不一致，空行存在时三频道之和
// 会大于显示的总行数
const byChannel = computed(() => {
  const c: Record<string, number> = { chat: 0, task: 0, sys: 0 }
  for (const r of visibleRows.value) {
    if (r.ch in c) c[r.ch]++
  }
  return c
})
const capacity = ref(0)
const loading = ref(false)
const channel = ref('')
const level = ref('')
const keyword = ref('')
const follow = ref(true)
const connected = ref(false)
const exportDays = ref(7)
let source: EventSource | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryDelay = 2000
let kwTimer: ReturnType<typeof setTimeout> | null = null

const channelOptions = [
  { label: '全部频道', value: '' },
  { label: 'chat（对话）', value: 'chat' },
  { label: 'task（任务）', value: 'task' },
  { label: 'sys（系统）', value: 'sys' },
]
const levelOptions = [
  { label: '全部级别', value: '' },
  { label: 'info', value: 'log' },
  { label: 'warn', value: 'warn' },
  { label: 'error', value: 'error' },
]
const exportDayOptions = [1, 3, 7, 14, 30].map((d) => ({ label: `${d} 天`, value: d }))
const columns = [
  { title: '时间', key: 'ts', width: 170 },
  { title: '级别', key: 'level', width: 90 },
  { title: '频道', key: 'ch', width: 80 },
  { title: '内容', key: 'text' },
]

const chColor = (ch: ServerLogChannel) => (ch === 'chat' ? 'blue' : ch === 'task' ? 'purple' : 'default')

// 后端 logbuffer 存的是原始 console 行（带 `[ISO时间戳]` 前缀——归档与频道
// 判定都需要原文），但左侧「时间」列已经显示过时刻了，内容列再带一份是
// 纯重复（2026-11-29 截图核对）。展示层剥掉；剥完为空的行（console.log('')
// 的排版空行）直接过滤，不占表格行。
const TS_PREFIX = /^\[\d{4}-\d{2}-\d{2}T[^\]]+\]\s*/
const stripTs = (t: string) => String(t || '').replace(TS_PREFIX, '').trim()
const visibleRows = computed(() => rows.value.filter((r) => stripTs(r.text) !== ''))

// 导出按天数取，频道筛选只作用于当前视图（ZIP 是原始归档，不再二次过滤）
function doExport() {
  window.open(logsApi.exportUrl(exportDays.value))
}

// 竞态守卫：筛选/通道/关键字防抖并发触发，慢响应晚到会覆盖新结果
let logSeq = 0

async function load() {
  const seq = ++logSeq
  loading.value = true
  try {
    const { data } = await logsApi.list({ level: level.value, keyword: keyword.value, channel: channel.value, limit: 500 })
    if (seq !== logSeq) return // 旧筛选的慢响应，作废
    rows.value = data.rows
    capacity.value = data.capacity
  } catch (e: any) {
    if (seq === logSeq) message.error(errText(e, '读取日志失败'))
  } finally {
    // 序号守卫：旧筛选的慢响应已在上面 return，不能顺带把新请求的 spinner 关掉
    if (seq === logSeq) loading.value = false
  }
}

function connect() {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  source?.close()
  source = null
  connected.value = false
  if (!follow.value) return
  // 判废：断流重连期间若又触发 connect()/切筛选/关跟随，旧连接的
  // onopen/onmessage 不能再写页面状态（尤其不能把「SSE 已连接」挂到
  // 已暂停的开关上，或把旧频道的日志补进新视图）
  try {
    const src = new EventSource(logsApi.streamUrl(level.value, keyword.value, channel.value))
    const isCurrent = () => follow.value && source === src
    source = src
    src.onopen = () => {
      if (!isCurrent()) { src.close(); return }
      connected.value = true
      retryDelay = 2000
    }
    src.onerror = () => {
      if (!isCurrent()) return
      connected.value = false
      // 瞬断（服务重启/网络抖动）浏览器原生会自动重连，不抢它的活；
      // 只有 readyState 到 CLOSED 的致命失败（会话过期/端点变更——原生
      // 遇 4xx 停止重试）才自己退避重连，否则流会永远死在「未连接」上。
      // 重试判据读的是当前 source：期间若筛选变化已重开新连接，则不再补发。
      if (src.readyState === EventSource.CLOSED) {
        retryTimer = setTimeout(() => { retryTimer = null; connect() }, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 15000)
      }
    }
    src.onmessage = (ev) => {
      if (!isCurrent()) return
      try {
        const e = JSON.parse(ev.data) as ServerLogRow
        // SSE 帧按 seq 递增到达是常态（归档回放/重连补帧才会插队）。
        // 原来每帧都 filter+sort 500 行再 slice：日志高峰每秒几十帧时，
        // 这是纯 CPU 浪费。常见路径走「末尾追加 + 控容量」，只有 seq
        // 真的插队/重复时才退回排序去重，行为与原实现逐条一致。
        const prev = rows.value
        const last = prev[prev.length - 1]
        if (!last || e.seq > last.seq) {
          rows.value = prev.length >= 500 ? [...prev.slice(1 - 500), e] : [...prev, e]
        } else {
          rows.value = [...prev.filter((x) => x.seq !== e.seq), e]
            .sort((a, b) => a.seq - b.seq)
            .slice(-500)
        }
      } catch { /* 非法帧跳过 */ }
    }
  } catch (e: any) {
    message.error(errText(e, 'SSE 连接失败'))
  }
}

// 频道/级别变化要重拉列表 + 重连；「跟随」只影响 SSE 连接，不必重拉整表
watch([channel, level], () => { load(); connect() })
watch(follow, () => { connect() })
// 关键字防抖：它在 watch 原始写法里是逐键触发——每敲一键就断流重连 SSE
// 并全量拉一次 500 行，打一个词表格闪好几次。channel/level 是下拉离散
// 值不会连发，keyword 是连续输入，只给它加 400ms 防抖
watch(keyword, () => {
  if (kwTimer) clearTimeout(kwTimer)
  kwTimer = setTimeout(() => { kwTimer = null; load(); connect() }, 400)
})
onMounted(() => { load(); connect() })
onUnmounted(() => {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  if (kwTimer) { clearTimeout(kwTimer); kwTimer = null }
  source?.close(); source = null
})
</script>

<style scoped>
.log-line {
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
