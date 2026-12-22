<template>
  <div class="page">
    <PageHeader title="余额趋势" sub="账号余额流水 · 30 分钟独立采样 · 变动即留痕">
      <template #actions>
        <!-- 观测一轮：真实查询全部账号余额并写入流水（只读，不消耗积分）。
             排程保活未开时这是唯一的主动观测入口 -->
        <a-button v-if="isAdmin" size="small" class="ghost-btn" :loading="observing" @click="observeNow">观测一轮</a-button>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="refresh">刷新</a-button>
        <TableDensitySwitch />
</template>
    </PageHeader>

    <!-- 读取失败横幅：quietError 只弹一次，之后失败靠它保持可见 -->
    <a-alert
      v-if="loadErr"
      type="error"
      show-icon
      :message="loadErr"
      description="读取余额流水失败；可点右上角「刷新」重试。"
    />

    <!-- 观测的部分失败：toast 只看得到前 240 字且一消即逝，失败账号多时
         用户根本不知道哪些号没查到。完整清单留在本页，与成功总数并存 -->
    <a-alert v-if="observeFailed.length" type="warning" show-icon
      :message="`最近一轮观测：${observeFailed.length} 个账号未查到余额（成功 ${observeSucceeded}，见下方明细）`">
      <template #description>
        <a-button size="small" class="ghost-btn mb-1" @click="observeFailedOpen = !observeFailedOpen">
          {{ observeFailedOpen ? '收起失败明细' : '展开失败明细' }}
        </a-button>
        <div v-if="observeFailedOpen" class="space-y-1">
          <div v-for="(f, i) in observeFailed" :key="i" class="text-xs">
            <b>{{ f.name }}</b>（{{ f.channel }}）：
            <LongErrorCell :message="f.error || '未说明原因'" :limit="200" cls="text-xs text-slate-400" />
          </div>
        </div>
      </template>
    </a-alert>

    <a-alert type="info" show-icon>
      <template #message>怎么看这张图</template>
      <template #description>
        数据来自签到 / 保活 / 手动刷新时真实查到的余额（变动即留痕，无变动不记）。
        折线按 30 分钟网格独立采样（事件驱动的原始流水会断线）：<b>实线 = 该桶内有新观测</b>；
        <b>虚线 = 估计</b>（桶内没有新观测，沿用上次观测值——期间若有消耗，真实余额只会更低，
        估计值是真实余额的<b>上界</b>）。所以下面的「窗口消耗」是<b>下界</b>：未观测时段的消耗不计入，
        实际消耗 ≥ 显示值。
      </template>
    </a-alert>

    <a-card :bordered="false">
      <div class="flex flex-wrap items-center gap-2">
        <LabSelect label="观察窗口" v-model:value="windowHours" size="small" style="width: 130px" :options="windowOptions" />
        <!-- 账号筛选：min-width 从 260px 降到 200px 并允许收缩。
             260px 是硬下限，窄屏（≤768px）下它本身就吃掉大半宽度，
             再叠上窗口筛选就挤到换行混乱；200px 已能装下长账号名的
             多选 tag 计数（maxTagCount=3），且作为 flex 项可收缩。 -->
        <LabSelect label="账号筛选" v-model:value="selected" size="small" mode="multiple" allow-clear
          placeholder="全部账号" :max-tag-count="3" style="min-width: 200px; flex: 1 1 200px; max-width: 100%" :options="accountOptions" />
        <!-- 临期快捷筛选：命中才显示（无临期时常驻一个点不出的按钮是噪音）。
             与手动多选叠加生效，四个视图（曲线/速率/变动表/账号数）一致 -->
        <a-tag v-if="expiringHit" :color="onlyExpiring ? 'orange' : 'default'" class="cursor-pointer select-none"
          :title="`只看 ${EXPIRING_DAYS} 天内到期的账号（来自临期快照${expiringFresh ? '' : '；快照已陈旧，账号集合可能过时'}）`"
          role="button" tabindex="0"
          @click="onlyExpiring = !onlyExpiring" @keydown.enter.prevent="onlyExpiring = !onlyExpiring" @keydown.space.prevent="onlyExpiring = !onlyExpiring">
          临期 ≤{{ EXPIRING_DAYS }} 天 · {{ expiringHit }} 账号
        </a-tag>
        <span class="text-xs text-slate-400">{{ rangeHint }}</span>
      </div>
    </a-card>

    <a-card :bordered="false">
      <template #title>余额曲线</template>
      <a-spin v-if="loading && !loaded" size="small" />
      <a-empty v-else-if="loadErr" description="读取失败，见上方横幅" />
      <!-- 筛选太窄与「窗口内本来就没观测」是两件事：前者放宽条件就有数据，
           后者要去点「观测一轮」。原先统一文案会让前者以为账本空了 -->
      <a-empty v-else-if="!hasData"
        :description="selected.length || onlyExpiring
          ? '当前筛选条件下没有余额观测——放宽账号筛选 / 关掉「仅看临期」再看；若确实无数据，可在上方清除筛选后观测一轮'
          : '窗口内没有余额观测——这里画的是观测流水，不是实时余额：余额只在签到 / 保活 / 手动刷新 / 手动观测时写入账本'">
        <div class="flex flex-col items-center gap-2">
          <a-button v-if="isAdmin" type="primary" size="small" :loading="observing" @click="observeNow">立即观测一轮余额</a-button>
          <span v-else class="text-xs text-slate-400">观测是管理员操作（viewer 只读）</span>
          <span class="text-xs text-slate-400">查询各通道全部账号的真实余额（只读，不消耗积分）；打开「每日保活排程」可自动积累观测</span>
        </div>
      </a-empty>
      <div v-show="hasData" ref="chartEl" style="height: 420px" role="img" aria-label="各通道账号余额随时间变化折线图" />
    </a-card>

    <a-row :gutter="12">
      <!-- 无观测显示 ——— 不显示 0.00：0 会被读成「有观测且没动」，
           而这里是「窗口内一条观测都没有」（null ≠ 0 的同一纪律） -->
      <a-col :xs="12" :sm="12" :md="6">
        <a-card :bordered="false" size="small">
          <a-statistic v-if="rateStat.samples" title="窗口消耗（下界）" :value="rateStat.consumed" :precision="smartPrecision(rateStat.consumed)" />
          <a-statistic v-else title="窗口消耗（下界）" :value="0" :formatter="() => '—'" />
        </a-card>
      </a-col>
      <a-col :xs="12" :sm="12" :md="6">
        <a-card :bordered="false" size="small">
          <a-statistic v-if="rateStat.samples" title="窗口获取" :value="rateStat.gained" :precision="smartPrecision(rateStat.gained)" />
          <a-statistic v-else title="窗口获取" :value="0" :formatter="() => '—'" />
        </a-card>
      </a-col>
      <a-col :xs="12" :sm="12" :md="6">
        <a-card :bordered="false" size="small">
          <a-statistic v-if="rateStat.samples" title="净变动" :value="rateStat.net" :precision="smartPrecision(rateStat.net)" />
          <a-statistic v-else title="净变动" :value="0" :formatter="() => '—'" />
        </a-card>
      </a-col>
      <a-col :xs="12" :sm="12" :md="6">
        <a-card :bordered="false" size="small">
          <a-statistic v-if="rateStat.samples" title="每小时消耗（下界）" :value="rateStat.perHour" :precision="smartPrecision(rateStat.perHour)" />
          <a-statistic v-else title="每小时消耗（下界）" :value="0" :formatter="() => '—'" />
          <div class="text-xs text-slate-400 mt-1">按 {{ rateStat.samples }} 条带符号变动汇总，未观测时段不计入</div>
        </a-card>
      </a-col>
    </a-row>

    <a-card :bordered="false">
      <template #title>最近变动（所选账号，最新在前）</template>
      <a-table
        :size="tableSize()"
        :columns="eventColumns"
        :data-source="recentRows"
        :pagination="false"
        row-key="rowKey"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'ts'">
            <span class="num">{{ fmtTime(record.ts) }}</span>
          </template>
          <template v-else-if="column.key === 'account'">
            <span :title="record.account">{{ labelOf(record.account) }}</span>
          </template>
          <template v-else-if="column.key === 'delta'">
            <a-tag v-if="record.delta === null" color="default">基线</a-tag>
            <a-tag v-else-if="record.delta > 0" color="green">+{{ exactNum(record.delta) }}</a-tag>
            <a-tag v-else-if="record.delta < 0" color="red">{{ exactNum(record.delta) }}</a-tag>
            <a-tag v-else color="default">0</a-tag>
          </template>
          <template v-else-if="column.key === 'balance'">
            <span class="num">{{ exactNum(record.balance) }}</span>
          </template>
          <template v-else-if="column.key === 'source'">
            <span class="text-xs text-slate-400">{{ record.source || '—' }}</span>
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
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { App } from '@/components/antd'
import LabSelect from '@/components/LabSelect.vue'
import PageHeader from '@/components/PageHeader.vue'
import LongErrorCell from '@/components/LongErrorCell.vue'
import { balanceApi } from '@/api/points'
import type { BalanceEvent } from '@/api/points'
import client from '@/api/client'
import { useAutoRefresh } from '@/stores/ui'
import { isAdmin } from '@/stores/auth'
import { smartPrecision } from '@/utils/statPrecision'
import { quietError, clearQuietError } from '@/utils/quietToast'

// ECharts 按需引入：折线图需要的模块。
// 模块注册与实例创建统一在 utils/chartInit.ts（四页共用一份），
// 这里只 import 需要的函数——echarts 的运行时 import 因此留在**本页面**
// （路由级懒加载），不进首屏关键路径。
import type { ECharts } from '@/utils/chartInit'
import { ensureChart } from '@/utils/chartInit'
import { SERIES, INK, TOOLTIP_BASE, axisStyle, compactNum, exactNum } from '@/utils/chartTheme'
import { fmtTime } from '@/utils/format'
import { throttle } from '@/utils/debounce'

const { message } = App.useApp()

// 30 分钟独立采样：事件驱动的原始流水只在变动时有点，直接画会断线；
// 按固定网格 carry-forward（每桶取「≤桶末的最后一条观测」）得到不间断的采样序列。
const STRIDE0 = 30 * 60 * 1000
// 折叠上限：采样点超过 20 万时倍增步长重建（ECharts 渲染 20 万+ 点会明显卡顿）
const FOLD_LIMIT = 200000
const STRIDE_CAP = STRIDE0 * 1024

const windowOptions = [
  // 短档位（2h/6h）：账本刚起步时观测只有几条，7 天窗口下曲线挤在右端一片
  // 空白里——短窗口让早期数据看起来是「一条线」而不是「一个点」
  { label: '近 2 小时', value: 2 },
  { label: '近 6 小时', value: 6 },
  { label: '近 24 小时', value: 24 },
  { label: '近 3 天', value: 72 },
  { label: '近 7 天', value: 168 },
  { label: '近 30 天', value: 720 },
]

const loading = ref(false)
// 读取失败横幅 + 首次成功标记：空态只在「读到了、真没数据」时出现
const loadErr = ref('')
const loaded = ref(false)
const observing = ref(false)
// 最近一轮手动观测的部分失败：toast 一消就没了，完整清单留在本页
const observeFailed = ref<Array<{ name: string; channel: string; error: string }>>([])
const observeSucceeded = ref(0)
const observeFailedOpen = ref(false)

// 立即观测一轮：逐账号限速的慢动作（可能十几秒以上），按钮 loading 全程按住；
// 失败账号逐个如实报出，不让部分失败被「observed/total」总数掩盖
async function observeNow() {
  if (observing.value) return
  observing.value = true
  // 先清掉上一轮的结论：本次失败（!ok 或抛错）时若保留旧清单，页面会
  // 把上一轮的部分失败继续标成「最近一轮观测」，像是本次的结果。
  observeFailed.value = []
  observeSucceeded.value = 0
  observeFailedOpen.value = false
  try {
    const { data } = await balanceApi.observe()
    if (!data.ok) { message.error(data.error || '观测失败'); return }
    message.success(`观测完成：${data.observed}/${data.total} 个账号查到余额`)
    observeSucceeded.value = data.observed ?? 0
    observeFailed.value = Array.isArray(data.failed) ? data.failed : []
    observeFailedOpen.value = false
    if (observeFailed.value.length) {
      // toast 只给结论：完整失败清单在页面内可展开、可复制，不被 240 字截断
      message.warning(`${observeFailed.value.length} 个账号未查到余额，详情见页面内「最近一轮观测」`)
    }
    await load()
  } catch (e: any) {
    message.error(errText(e, '观测请求失败'))
  } finally {
    observing.value = false
  }
}
const windowHours = ref(168)
const selected = ref<string[]>([])
const accountKeys = ref<string[]>([])
const strideMs = ref(STRIDE0)
const totalPoints = ref(0)
const windowRows = ref<BalanceEvent[]>([]) // 所选窗口内流水（最新在前）
// 每账号「窗口开始前的最新观测」（carry-in 基线）：让曲线从窗口起点就连续
const carryIn = ref<Map<string, BalanceEvent>>(new Map())
// 账本数据起点（窗口内 + carry-in 的最早观测）——给 rangeHint 的「数据自」
const dataFrom = ref<number | null>(null)
const webNames = ref<Map<string, string>>(new Map())
const hasData = computed(() => accountKeys.value.length > 0)
const rangeHint = computed(() => {
  // 0 账号时不显示桶数——「0 个账号 · 336 桶/账号」把窗口几何量读成了
  // 数据量（桶数是采样网格的函数，与有没有账号无关）
  if (!accountKeys.value.length) return '窗口内没有余额观测'
  const buckets = Math.ceil((windowHours.value * 3600000) / strideMs.value)
  let s = `${accountKeys.value.length} 个账号 · ${buckets} 桶/账号${strideMs.value > STRIDE0 ? ` · 步长已折叠到 ${Math.round(strideMs.value / 60000)} 分钟` : ''}`
  // 数据起点：观测刚开始时曲线左半边必然是空的——不写明，会被当成缺数据排查
  const from = dataFrom.value
  if (from) s += ` · 数据自 ${fmtTime(from)}`
  return s
})

// 账号下拉按通道分组（web 裸 id 归「百度搭子」，channel:id 归各自通道）；
// 组内按余额流水键排序，与图表 series 顺序一致
const accountOptions = computed(() => {
  const groups = new Map<string, { label: string; value: string }[]>()
  for (const k of accountKeys.value) {
    const ch = k.includes(':') ? k.slice(0, k.indexOf(':')) : 'web'
    const g = groups.get(ch) || []
    g.push({ label: labelOf(k), value: k })
    groups.set(ch, g)
  }
  return [...groups.entries()].map(([ch, opts]) => ({
    label: CH_LABEL[ch] || ch,
    options: opts.sort((a, b) => a.value.localeCompare(b.value, 'zh-CN', { numeric: true })),
  }))
})

// ---- 临期筛选：读 /expiring 只读快照（dumate/qwenwork/traework/workbuddy 四通道，
//      qoder 的临期在 grants 账本里不在快照中，此处如实不含）。快照键是通道内
//      裸 id，流水键是 channel:id（web 裸 id），换算后命中集合做快捷筛选 ----
const expiringKeys = ref<Set<string>>(new Set())
const expiringFresh = ref(false)
const onlyExpiring = ref(false)
const EXPIRING_DAYS = 7
// 手动刷新走 loud 路径：quietError 会把连续失败去重吞掉，手动动作每次都要有反馈
function refresh() {
  clearQuietError('balance-trend')
  load()
}

async function loadExpiring() {
  try {
    const { data } = await client.get('/expiring')
    const set = new Set<string>()
    for (const [ch, v] of Object.entries<any>(data.channels || {})) {
      if (!v || !v.fresh) continue
      for (const a of v.accounts || []) {
        if (Number(a.daysLeft) <= EXPIRING_DAYS) set.add(ch === 'dumate' ? String(a.id) : `${ch}:${a.id}`)
      }
    }
    expiringKeys.value = set
    expiringFresh.value = Object.values<any>(data.channels || {}).some((v) => v && v.fresh)
  } catch { /* 快照拉不到不影响主视图，临期筛选如实不亮 */ }
}
// 临期命中数（有命中才显示快捷筛选，避免常驻一个永远点不出东西的按钮）
const expiringHit = computed(() => accountKeys.value.filter((k) => expiringKeys.value.has(k)).length)
// 快捷筛选只改「参与绘图的账号集」：与手动多选叠加（交集），清空手动选择 = 临期全集
const chartKeys = computed(() => {
  const allow = selectedSet.value
  let ks = accountKeys.value.filter((k) => !allow.size || allow.has(k))
  if (onlyExpiring.value) ks = ks.filter((k) => expiringKeys.value.has(k))
  return ks
})

// 颜色槽位按**全量账号集**分配，而不是按当前过滤后的下标——否则筛掉一个
// 账号会让其余账号整体换色，读者刚建立的「颜色=账号」对应关系就废了
const colorSlotOf = computed(() => {
  const m = new Map<string, number>()
  accountKeys.value.forEach((k, i) => m.set(k, i))
  return m
})

const labelOf = (key: string) => webNames.value.get(key) || keyOf(key)

/** 余额流水键：web 裸 id，其余 channel:id。显示名 = 通道名 · #序号
 *  （池账号显示名各通道接口不同构，这里不逐个拉——通道名已足够定位） */
const CH_LABEL: Record<string, string> = {
  web: '百度搭子', qwenwork: '千问办公', traework: 'TRAE Work',
  qoder: 'Qoder', workbuddy: 'WorkBuddy',
}
function keyOf(key: string): string {
  const i = key.indexOf(':')
  if (i <= 0) return `百度搭子 · #${key}`
  return `${CH_LABEL[key.slice(0, i)] || key.slice(0, i)} · #${key.slice(i + 1)}`
}


// ---- 窗口消耗（口径同 balance-hist.rate()：带符号 delta 汇总，基线行跳过）----
// 只数「被观测到的变动」——未观测时段的消耗没被记账，所以这是下界
// 临期快捷筛选对四个视图统一生效：曲线 / 速率 / 最近变动 / 账号计数
function passFilter(account: string, allow: Set<string>): boolean {
  if (allow.size && !allow.has(account)) return false
  if (onlyExpiring.value && !expiringKeys.value.has(account)) return false
  return true
}

const rateStat = computed(() => {
  const allow = selectedSet.value
  let consumed = 0
  let gained = 0
  let samples = 0
  for (const r of windowRows.value) {
    if (!passFilter(r.account, allow)) continue
    if (typeof r.delta !== 'number' || !Number.isFinite(r.delta)) continue
    samples++
    if (r.delta < 0) consumed += -r.delta
    else gained += r.delta
  }
  const r2 = (v: number) => Math.round(v * 100) / 100
  return {
    consumed: r2(consumed),
    gained: r2(gained),
    net: r2(gained - consumed),
    perHour: r2(consumed / Math.max(1, windowHours.value)),
    samples,
  }
})

const recentRows = computed(() => {
  const allow = selectedSet.value
  return windowRows.value
    .filter((r) => passFilter(r.account, allow))
    .slice(0, 20)
    .map((r, i) => ({ ...r, rowKey: `${r.account}-${r.ts}-${i}` }))
})

const eventColumns = [
  { title: '时间', key: 'ts', width: 170 },
  { title: '账号', key: 'account', width: 220, ellipsis: true },
  { title: '变动', key: 'delta', width: 110 },
  { title: '余额', key: 'balance', width: 120 },
  { title: '来源', key: 'source', width: 130 },
]

const selectedSet = computed(() => new Set(selected.value))

// 竞态守卫：时间窗/自动刷新并发触发，慢响应晚到会按旧窗口重算选中集
let balSeq = 0

async function load() {
  const seq = ++balSeq
  loading.value = true
  try {
    const now = Date.now()
    const from = now - windowHours.value * 3600000
    // 窗口内流水 + 每账号 carry-in 基线并行拉。基线查询取窗口前最新 2000 行的
    // 前缀（reverse 扫描最新优先）——足以覆盖所有活跃账号的最近一次观测；
    // 更久未动的账号没有 carry-in，曲线从它在窗口内的第一条观测开始，如实。
    const [win, preRes] = await Promise.all([
      balanceApi.timeline({ from, limit: 0 }),
      balanceApi.timeline({ to: from, limit: 2000 }).catch(() => ({ data: { rows: [] as BalanceEvent[] } })),
    ])
    if (seq !== balSeq) return // 旧窗口的慢响应，作废
    windowRows.value = win.data.rows || []
    const carryMap = new Map<string, BalanceEvent>()
    for (const r of preRes.data.rows || []) {
      if (!carryMap.has(r.account)) carryMap.set(r.account, r) // 最新在前：首个即最新
    }
    carryIn.value = carryMap
    // 数据起点：窗口内最早一条；窗口前有 carry-in 的账号按 carry-in 时间算
    let earliest: number | null = null
    for (const r of windowRows.value) {
      if (earliest === null || r.ts < earliest) earliest = r.ts
    }
    for (const base of carryMap.values()) {
      if (earliest === null || base.ts < earliest) earliest = base.ts
    }
    dataFrom.value = earliest
    // 账号键 = 窗口内有流水的 ∪ 有 carry-in 的
    const keys = new Set<string>()
    for (const r of windowRows.value) keys.add(r.account)
    for (const k of carryMap.keys()) keys.add(k)
    accountKeys.value = [...keys].sort()
    // 选中集默认清空 = 全部；账号集变化时把已不存在的键剔除
    const exist = new Set(accountKeys.value)
    selected.value = selected.value.filter((k) => exist.has(k))
    // 网页账号显示名（bare 数字键 → 昵称；channel:id 形式的池键原样展示）
    try {
      const { data } = await client.get('/web-accounts')
      const m = new Map<string, string>()
      for (const a of (data.accounts || []) as { id: number; name: string; nickname: string }[]) {
        m.set(String(a.id), a.nickname || a.name)
      }
      webNames.value = m
    } catch { /* 显示名解析失败不挡主视图，键原样显示 */ }
    clearQuietError('balance-trend')
    loadErr.value = ''
    loaded.value = true
    await nextTick()
    renderChart()
  } catch (e: any) {
    if (seq !== balSeq) return // 旧窗口的慢失败不能盖到新窗口的横幅上
    // load() 挂在 useAutoRefresh 上：连续失败只弹第一次（10s 档坏接口 =
    // 每分钟 6 条同样的 toast），成功后复位。手动观测的报错不走这里。
    // 横幅另记一份：quietError 只弹一次，之后失败没有可见面，
    // 空态会把「读取失败」读成「窗口内没有观测」
    loadErr.value = errText(e, '读取余额流水失败')
    quietError(message.error, 'balance-trend', loadErr.value)
  } finally {
    // 序号守卫：旧窗口的慢响应已在上面 return，不能顺带把新请求的 spinner 关掉
    if (seq === balSeq) loading.value = false
  }
}

// ---- 采样与画图 ----

interface GridPoint { ts: number; v: number; since: number; est: boolean }

/** 按固定网格 carry-forward：每桶末取「≤桶末的最后一条观测」。
 *  evtsAsc 升序（含 carry-in 基线行）；桶内有过观测的点是「观测」，靠更早行续命的是「估计」。
 *  尾桶到 to（now）为止——观测常落在最后一个整点边界之后（比如刚跑完一轮观测），
 *  没有尾桶这些最新观测永远进不了桶，整图空白（2026-11-29 实测踩中）。 */
function buildGrid(evtsAsc: BalanceEvent[], from: number, to: number, stride: number): (GridPoint | null)[] {
  const pts: (GridPoint | null)[] = []
  let i = 0
  let cur: BalanceEvent | null = null
  for (let t = Math.ceil(from / stride) * stride; t < to; t += stride) {
    while (i < evtsAsc.length && evtsAsc[i].ts <= t) { cur = evtsAsc[i]; i++ }
    if (!cur) { pts.push(null); continue }
    pts.push({ ts: t, v: cur.balance, since: cur.ts, est: !(cur.ts > t - stride) })
  }
  // 尾桶：[最后整点边界, to) 这段不满一个 stride 的部分桶
  while (i < evtsAsc.length && evtsAsc[i].ts <= to) { cur = evtsAsc[i]; i++ }
  if (cur) pts.push({ ts: to, v: cur.balance, since: cur.ts, est: !(cur.ts > to - stride) })
  return pts
}

const chartEl = ref<HTMLElement | null>(null)
let chartInst: ECharts | null = null

function renderChart() {
  if (!chartEl.value) return
  // 先判有无数据再 init：容器在 v-show="hasData" 里，无数据时 display:none
  // 宽度为 0，先 ensureChart 会触发 ECharts「Can't get DOM width or height」
  // 告警并留下一个尺寸为 0 的实例。
  if (!hasData.value) { chartInst?.clear(); return }
  if (!chartEl.value.clientWidth || !chartEl.value.clientHeight) return
  // 统一走 ensureChart：将来容器一旦改成 v-if 重建，裸 init 的实例会指向已销毁
  // 的 DOM（切通道后 canvas 永久空白），判据是 inst.getDom() !== el。
  const fresh = !chartInst || chartInst.getDom() !== chartEl.value
  chartInst = ensureChart(chartInst, chartEl.value)
  // 容器尺寸对不上就先 resize：首次渲染可能在 v-show 翻转前后发生，
  // init 拿到的尺寸/DPR 与当前不一致时会整幅画不出来（实测踩中）
  if (!fresh && chartInst.getWidth() !== chartEl.value.clientWidth) chartInst.resize()

  const now = Date.now()
  const from = now - windowHours.value * 3600000

  // 折叠：总采样点超上限时倍增步长整体重建（所有账号共享同一网格）
  // 初始步长按窗口宽度取 ~96 桶，夹在 [2 分钟, 30 分钟]：短窗口自动用细网格
  // （2h/30min=4 桶太粗，实测踩过），长窗口不细过 30 分钟；超限时上面的
  // while 再倍增
  let stride = Math.min(STRIDE0, Math.max(2 * 60000, Math.round((windowHours.value * 3600000) / 96)))
  const keys = chartKeys.value
  const evtsOf = new Map<string, BalanceEvent[]>()
  let total = 0
  const build = (ms: number) => {
    total = 0
    for (const k of keys) {
      const evts: BalanceEvent[] = []
      const base = carryIn.value.get(k)
      if (base) evts.push(base)
      for (const r of windowRows.value) if (r.account === k) evts.push(r)
      evts.sort((a, b) => a.ts - b.ts)
      evtsOf.set(k, evts)
    }
    const grids = new Map<string, (GridPoint | null)[]>()
    for (const k of keys) {
      const g = buildGrid(evtsOf.get(k) || [], from, now, ms)
      grids.set(k, g)
      total += g.length
    }
    return grids
  }
  let grids = build(stride)
  while (total > FOLD_LIMIT && stride < STRIDE_CAP) {
    stride *= 2
    grids = build(stride)
  }
  strideMs.value = stride
  totalPoints.value = total

  const series: any[] = []
  const legendNames: string[] = []
  keys.forEach((k, idx) => {
    const slot = colorSlotOf.value.get(k) ?? idx
    const color = SERIES[slot % SERIES.length]
    const g = grids.get(k) || []
    const obs: ([number, number, number] | null)[] = g.map((p) => (p && !p.est ? [p.ts, p.v, p.since] : null))
    const est: ([number, number, number] | null)[] = g.map((p) => (p && p.est ? [p.ts, p.v, p.since] : null))
    const label = labelOf(k)
    legendNames.push(label)
    // 观测点太少时画不出线（connectNulls=false 下孤立单点不渲染），打开 symbol
    // 让「只有一个观测」也可见——首见基线场景就是这样
    const sparse = obs.filter(Boolean).length <= 2
    series.push({
      name: label,
      type: 'line',
      data: obs,
      showSymbol: sparse,
      symbolSize: 6,
      connectNulls: false,
      lineStyle: { color, width: 2, cap: 'round', join: 'round' },
      itemStyle: { color },
    })
    // 估计段：同色虚线、不进图例（图例只留账号名，避免双倍图例噪音）
    series.push({
      name: `${label}·估`,
      type: 'line',
      data: est,
      showSymbol: false,
      connectNulls: false,
      lineStyle: { color, width: 1.5, type: 'dashed', opacity: 0.9 },
      itemStyle: { color },
      legendHoverLink: false,
    })
  })

  chartInst.setOption({
    grid: { left: 64, right: 16, top: 40, bottom: 28 },
    legend: { data: legendNames, type: 'scroll', top: 6, textStyle: { color: INK.muted } },
    tooltip: {
      ...TOOLTIP_BASE,
      trigger: 'axis',
      formatter: (params: any[]) => {
        if (!params || !params.length) return ''
        const p0 = params[0]
        const ts = Array.isArray(p0.value) ? p0.value[0] : p0.value
        const lines = [`<div style="color:${INK.muted};font-size:11px">${fmtTime(Number(ts))}</div>`]
        const rows = params
          .filter((p) => Array.isArray(p.value))
          .sort((a, b) => b.value[1] - a.value[1])
          .slice(0, 12)
        for (const p of rows) {
          const est = String(p.seriesName).endsWith('·估')
          const label = est ? String(p.seriesName).slice(0, -2) : String(p.seriesName)
          const since = Array.isArray(p.value) ? p.value[2] : null
          const suffix = est ? ` <span style="color:${INK.muted}">估计 · 沿用 ${fmtTime(Number(since))}</span>` : ''
          lines.push(`<div>${label} <b>${exactNum(Number(p.value[1]))}</b>${suffix}</div>`)
        }
        return lines.join('')
      },
    },
    // min/max 钉住所选窗口：观测点刚起步时只有一簇近 `now` 的点，自适应
    // 范围会飘到未来去（实测轴跑到 +29h）；钉住后窗口语义与下拉框一致
    xAxis: { type: 'time', min: from, max: now, ...axisStyle({ showGrid: false }) },
    yAxis: { type: 'value', ...axisStyle({ formatter: (v: number) => compactNum(v) }) },
    series,
  }, { notMerge: true })
}

const onResize = throttle(() => { chartInst?.resize() }, 120)
function onThemePaint() { renderChart() }

useAutoRefresh(load)
watch(windowHours, load)
// 账号筛选只重画（数据已缓存），不重新拉
watch(selected, () => { renderChart() })
// 临期筛选只改参与绘图的账号集，数据不动
watch(onlyExpiring, () => { renderChart() })

onMounted(() => {
  window.addEventListener('resize', onResize)
  window.addEventListener('lab:theme', onThemePaint)
  load()
  loadExpiring()
})

onBeforeUnmount(() => {
  onResize.cancel()
  window.removeEventListener('resize', onResize)
  window.removeEventListener('lab:theme', onThemePaint)
  chartInst?.dispose()
  chartInst = null
})
</script>
