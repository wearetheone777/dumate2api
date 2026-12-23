<template>
  <div class="page">
    <PageHeader title="倍率账本 · 百度搭子" sub="实测积分/千token 的时间序列 — 回答「从哪天开始变贵」">
      <template #actions>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="refresh">刷新</a-button>
        <TableDensitySwitch />
      </template>
    </PageHeader>

    <a-alert v-if="loadErr" type="error" show-icon closable :message="loadErr"
      description="读取实测倍率账本失败，可点右上角「刷新」重试。账本只读本地缓存，这个失败不影响对话链路。"
      class="mb-3" />

    <!-- 口径说明直接用后端 note：同一事实写两份迟早和后端不一致 -->
    <a-alert type="info" show-icon class="mb-3">
      <template #message>这一页怎么读</template>
      <template #description>
        {{ note || '数字全部来自已落盘的实测记录（探针请求的余额前后差 / 双点解斜率），本页零上游调用、零积分消耗。' }}
        <div class="mt-1">
          百度暗改倍率是<b>单向、无通知</b>的，协议层拦不住（issue #32）。这一页能做的只有
          <b>查得出来</b>：看每个真实后端的实测价格随时间怎么走，以及累计涨了多少。
        </div>
        <div class="mt-1">
          <b>两种单位不可互比、不可相加</b>：<code>积分/千out</code> 是双点解斜率（抵消了每次调用的固定开销，更准）；
          <code>积分/千tok</code> 是单次小请求 + 余额前后差（输入+输出综合）。所以表里按单位分行，
          不做任何跨单位的排序或求和。
        </div>
      </template>
    </a-alert>

    <!-- 累计涨幅最大的那条单独顶出来：翻账时第一眼要看见的是「涨了多少」，
         不是「哪个最贵」——后者模型页已有 -->
    <a-alert v-if="worse" :type="worse.pct >= 0 ? 'warning' : 'success'" show-icon class="mb-3">
      <template #message>
        <template v-if="worse.pct >= 0">
          账本里累计涨幅最大：{{ worse.backend }}（{{ worse.unitText }}）
          {{ worse.firstValue }} → {{ worse.value }}，<b>+{{ worse.pct }}%</b>
          <span class="text-slate-500">（{{ worse.samples }} 次实测，跨 {{ worse.spanDays }} 天）</span>
        </template>
        <template v-else>
          账本里降幅最大：{{ worse.backend }}（{{ worse.unitText }}）
          {{ worse.firstValue }} → {{ worse.value }}，<b>{{ worse.pct }}%</b>
        </template>
      </template>
      <template #description>
        <div class="text-xs">
          逐次环比都在 ±5% 以内时界面不会报漂移（余额只有两位小数，5% 内视作测量噪声），
          但<b>多次小调会累起来</b>——上面的百分比是相对<b>第一次</b>测量的累计变化，
          这正是「只比上一条」看不到的部分。
        </div>
      </template>
    </a-alert>

    <a-card :bordered="false">
      <EmptyState :count="flatRows.length" :loading="loading" :error="loadErr"
        description="还没有任何实测倍率记录——在「模型」页的搭子卡片点「计费自检」，或跑 test/probe-dumate-rates.js">
        <RouterLink to="/models?channel=dumate">
          <a-button size="small" class="ghost-btn">去模型页测一次</a-button>
        </RouterLink>
      </EmptyState>

      <a-table
        v-if="flatRows.length"
        :size="tableSize()"
        :pagination="false"
        row-key="rowKey"
        :data-source="flatRows"
        :columns="columns"
        :loading="loading"
        :scroll="{ x: 1020 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'backend'">
            <div class="font-mono">{{ record.backend }}</div>
            <div v-if="record.aliases.length" class="text-xs text-slate-500">
              调用名 {{ record.aliases.slice(0, 4).join(' / ') }}<span v-if="record.aliases.length > 4"> 等 {{ record.aliases.length }} 个</span>
            </div>
          </template>

          <template v-else-if="column.key === 'unit'">
            <a-tag :color="record.unit === 'pts/1k_out' ? 'blue' : 'default'">{{ record.unitText }}</a-tag>
          </template>

          <template v-else-if="column.key === 'trend'">
            <!-- 内联 SVG 而不是 ECharts：点数 ≤12 且无交互需求，
                 引图表库要背上一次懒加载 chunk 与零宽守卫那套坑 -->
            <Sparkline :points="record.series" :color="record.pct != null && record.pct >= DRIFT_NOISE ? '#d46b08' : '#08979c'" />
          </template>

          <template v-else-if="column.key === 'value'">
            <span class="num">{{ record.value.toFixed(4) }}</span>
            <a-tooltip v-if="record.pct != null && Math.abs(record.pct) >= DRIFT_NOISE"
              :title="`第一次实测 ${record.firstValue}（${fmtTime(record.firstAt)}）→ 现在 ${record.value}`">
              <a-tag :color="record.pct > 0 ? 'orange' : 'green'" class="ml-1">
                {{ record.pct > 0 ? '+' : '' }}{{ record.pct }}%
              </a-tag>
            </a-tooltip>
            <span v-else-if="record.pct == null" class="text-xs text-slate-500 ml-1">只有一次实测</span>
          </template>

          <template v-else-if="column.key === 'range'">
            <span class="num">{{ record.min === record.max ? record.min.toFixed(4) : `${record.min.toFixed(2)} ~ ${record.max.toFixed(2)}` }}</span>
          </template>

          <template v-else-if="column.key === 'measured'">
            <span :class="record.fresh ? '' : 'text-amber-600'">{{ fmtTime(record.measuredAt) }}</span>
            <div class="text-xs text-slate-500">
              {{ record.ageDays == null ? '时刻未知' : `${record.ageDays} 天前` }}
              <span v-if="!record.fresh" class="text-amber-600">· 已过期（超过 {{ ttlDays }} 天）</span>
            </div>
          </template>

          <template v-else-if="column.key === 'samples'">
            <span class="num">{{ record.sampleCount }}</span>
            <span v-if="record.samplesTrimmed" class="text-xs text-slate-500">（画 {{ record.chartPoints }} 点）</span>
          </template>

          <template v-else-if="column.key === 'steps'">
            <a-popover v-if="record.chain.length" trigger="click" placement="left">
              <template #content>
                <div class="text-xs space-y-1" style="max-width: 340px">
                  <div v-for="(c, i) in record.chain" :key="i">
                    <span class="num">{{ fmtTimeShort(c.at) }}</span>
                    <span class="text-slate-500"> {{ c.prev }} → {{ c.value }}</span>
                    <span v-if="c.pct != null" :class="c.pct > 0 ? 'text-orange-600' : (c.pct < 0 ? 'text-green-600' : 'text-slate-400')">
                      {{ c.pct > 0 ? '+' : '' }}{{ c.pct }}%
                    </span>
                  </div>
                </div>
              </template>
              <a-button size="small" class="ghost-btn">逐次 {{ record.chain.length }} 步</a-button>
            </a-popover>
            <span v-else class="text-xs text-slate-500">无</span>
          </template>
        </template>
      </a-table>
    </a-card>

    <!-- 自动重测 + 漂移告警（P1-2）：账本给「已经涨了多少」，这张卡给
         「要不要自动继续盯」。放同一页而不是拆到告警页——用户在这儿看完
         涨幅，下一个动作就是想不想让它自动盯着。
         卡片自身只读（GET 零上游零消耗）；花钱的两个入口在里面且各自带确认。 -->
    <RateMonitorCard />

    <a-card :bordered="false" title="按后端合并说明" size="small" class="mt-3">
      <div class="text-xs text-slate-400 leading-6">
        账本的键是<b>真实后端</b>（如 deepseek-v4.1-flash-low-latency），不是调用名。
        <code>model-text</code> / <code>dm-auto-model/text.L0</code> / <code>deepseek-v41-flash</code>
        这些名字落到同一个后端、同一份价，所以只存一条——否则会出现「同一后端四个数字」。
        价格随上游改路由而变，<b>调用名那一层看不出来</b>：模型名没改、倍率改了，只有按后端记账才抓得到。
        <template v-if="generatedAt"> · 生成于 {{ fmtTime(generatedAt) }}</template>
      </div>
    </a-card>
  </div>
</template>

<script setup lang="ts">
// 倍率账本（2026-12-24，P1 成本可视化 / issue #32）
//
// 存在的理由：v2.5.0 把「实测倍率历史」写进了缓存（最多 12 条），但界面上
// 只透出「当前值 + 较上次变化」两个数，历史只能手读 JSON。issue #32 用户问的是
// 「大概十一月初的时候 2w5 积分还是有 8 亿 token」——那是跨周对比，需要一条序列。
//
// 数据源 GET /points/rate-ledger 纯只读（读 data/dumate-rate-cache.json），
// 本页一次上游调用都不发、不消耗积分。探针才是计费动作，那在模型页。
import { computed, defineComponent, h, onMounted, ref } from 'vue'
import { errText } from '@/utils/errText'
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import PageHeader from '@/components/PageHeader.vue'
import EmptyState from '@/components/EmptyState.vue'
import RateMonitorCard from '@/components/RateMonitorCard.vue'
import { App } from '@/components/antd'
import { rateLedgerApi } from '@/api/points'
import type { RateLedgerRow, RateUnitView, RateSample } from '@/api/points'
import { fmtTime, fmtTimeShort } from '@/utils/format'
import { quietError, clearQuietError } from '@/utils/quietToast'

const { message } = App.useApp()

/** 与 ModelInfoTable 的漂移阈值同一口径：±5% 内视作余额两位小数的噪声 */
const DRIFT_NOISE = 5

const loading = ref(false)
const loadErr = ref('')
const rows = ref<RateLedgerRow[]>([])
const note = ref('')
const ttlMs = ref(7 * 86400000)
const generatedAt = ref(0)

const ttlDays = computed(() => Math.max(1, Math.round(ttlMs.value / 86400000)))

/** 一行后端 × 一种单位 = 一个表格行（两种单位绝不合并成一列） */
interface FlatRow {
  rowKey: string
  backend: string
  aliases: string[]
  unit: string
  unitText: string
  value: number
  min: number
  max: number
  pct: number | null
  firstValue: number
  firstAt: number
  measuredAt: number
  ageDays: number | null
  fresh: boolean
  sampleCount: number
  chartPoints: number
  samplesTrimmed: boolean
  series: RateSample[]
  chain: RateUnitView['chain']
}

const flatRows = computed<FlatRow[]>(() => {
  const out: FlatRow[] = []
  for (const r of rows.value) {
    for (const u of ['pts/1k_out', 'pts/1k_tok'] as const) {
      const v = r[u]
      if (!v) continue
      out.push({
        rowKey: `${r.backend}|${u}`,
        backend: r.backend,
        aliases: r.aliases || [],
        unit: u,
        unitText: v.unitText,
        value: v.value,
        min: v.min,
        max: v.max,
        pct: v.vsFirstPct,
        firstValue: v.firstValue,
        firstAt: v.firstAt,
        measuredAt: v.measuredAt,
        ageDays: v.ageDays,
        fresh: v.fresh,
        sampleCount: v.sampleCount,
        chartPoints: v.chartPoints,
        samplesTrimmed: v.chartPoints !== v.sampleCount,
        series: v.series || [],
        chain: v.chain || [],
      })
    }
  }
  return out
})

interface WorseRow {
  backend: string
  unitText: string
  value: number
  firstValue: number
  /** 这里刻意收窄成非 null：横幅只在「算得出累计变化」时出现 */
  pct: number
  samples: number
  spanDays: number
}

/** 累计涨幅最极端的一条（绝对值最大），驱动顶部横幅 */
const worse = computed<WorseRow | null>(() => {
  let best: WorseRow | null = null
  for (const r of flatRows.value) {
    if (r.pct == null) continue
    if (!best || Math.abs(r.pct) > Math.abs(best.pct)) {
      best = {
        backend: r.backend,
        unitText: r.unitText,
        value: r.value,
        firstValue: r.firstValue,
        pct: r.pct,
        samples: r.sampleCount,
        spanDays: r.firstAt && r.measuredAt
          ? Math.max(0, Math.round((r.measuredAt - r.firstAt) / 86400000))
          : 0,
      }
    }
  }
  return best
})

const columns = [
  { title: '真实后端', key: 'backend', width: 260 },
  { title: '单位', key: 'unit', width: 120 },
  { title: '走势', key: 'trend', width: 150 },
  { title: '当前实测', key: 'value', width: 150 },
  { title: '账本区间', key: 'range', width: 130 },
  { title: '实测次数', key: 'samples', width: 120 },
  { title: '最近实测', key: 'measured', width: 180 },
  { title: '逐次环比', key: 'steps', width: 130 },
]

async function load() {
  loading.value = true
  try {
    const { data } = await rateLedgerApi.get()
    rows.value = data.rows || []
    note.value = data.note || ''
    ttlMs.value = data.ttlMs || ttlMs.value
    generatedAt.value = Number(data.generated_at) || 0
    loadErr.value = ''
    clearQuietError('rate-ledger')
  } catch (e) {
    loadErr.value = `读取倍率账本失败：${errText(e)}`
    quietError(message.error, 'rate-ledger', '倍率账本读取失败，详情见页面横幅')
  } finally {
    loading.value = false
  }
}

function refresh() {
  if (loading.value) return
  load()
}

onMounted(load)

// ---- 迷你趋势线（内联 SVG，无第三方依赖、无零宽问题）----
// 点数 ≤12（后端 RATE_HISTORY_MAX 封顶），不值得为它引 ECharts：
// 那个 chunk 573kB，而且每次 setOption 都要配 clientWidth 零宽守卫。
const Sparkline = defineComponent({
  props: {
    points: { type: Array as () => RateSample[], required: true },
    color: { type: String, default: '#08979c' },
  },
  setup(props) {
    const W = 132
    const H = 30
    const PAD = 3
    return () => {
      const pts = (props.points || []).filter((p) => Number.isFinite(Number(p.value)) && Number(p.value) > 0)
      if (pts.length < 2) {
        // 单点/无点：画不出来，但「测过一次」这件事要看得见
        return h('span', { class: 'text-xs text-slate-500' }, pts.length === 1 ? '· 仅一次实测' : '—')
      }
      const vals = pts.map((p) => Number(p.value))
      const min = Math.min(...vals)
      const max = Math.max(...vals)
      const span = max - min || 1
      const stepX = (W - PAD * 2) / (pts.length - 1)
      const xy = pts.map((p, i) => [
        PAD + i * stepX,
        H - PAD - ((Number(p.value) - min) / span) * (H - PAD * 2),
      ])
      const line = xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
      const last = xy[xy.length - 1]
      return h('svg', {
        width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img',
        'aria-label': `实测倍率 ${pts.length} 个样本，${min} 到 ${max}`,
      }, [
        h('polyline', { points: line, fill: 'none', stroke: props.color, 'stroke-width': 1.5 }),
        h('circle', { cx: last[0].toFixed(1), cy: last[1].toFixed(1), r: 2.2, fill: props.color }),
        h('circle', { cx: xy[0][0].toFixed(1), cy: xy[0][1].toFixed(1), r: 1.8, fill: 'none', stroke: props.color, 'stroke-width': 1 }),
      ])
    }
  },
})
</script>

<style scoped>
.num {
  font-variant-numeric: tabular-nums;
}
</style>
