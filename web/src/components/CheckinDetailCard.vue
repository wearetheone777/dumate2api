<template>
  <!-- 签到详情：按月 / 按年查看。三条有签到体系的通道共用（千问办公没有，
       由父组件 v-if 挡掉）。
       数据源不是一个接口能直接给的：搭子上游只给当月、TRAE 完全没有历史、
       Qoder 只有积分领取批次。后端把它们合并成同一种形状，这里只负责渲染，
       并把「本地从哪天开始有记录」如实标出来——否则「账本里没有」会被
       读成「那天没签到」。 -->
  <!-- 间距由宿主 .page 的 gap 统管：根元素上的 mt-4 会被 .page > * 清零，
       别再往回加 -->
  <a-card title="签到详情" :bordered="false">
    <template #extra>
      <a-space>
        <LabSelect
          label="筛选年份"
          v-model:value="year"
          size="small"
          style="width: 104px"
          :options="yearOptions"
          @change="load"
        />
        <LabSelect
          label="筛选月份"
          v-model:value="month"
          size="small"
          style="width: 92px"
          :options="monthOptions"
          @change="load"
        />
        <a-button size="small" class="ghost-btn" :loading="loading" @click="load">刷新</a-button>
      </a-space>
    </template>

    <a-alert v-if="error" type="error" show-icon :message="error" class="mb-2" />

    <template v-else>
    <!-- 今日补签（2026-11-16 P1-8）：只对 TRAE 显示。回答的是「今天还差谁」，
         而不是「现在给所有人签一次」——后者正是它要修掉的毛病。
         国际版没有签到接口，补签在国际视图没有意义，整块隐藏 -->
    <div v-if="channel === 'traework' && !isIntl" class="mb-4 rounded-md border border-slate-200 dark:border-slate-700/60 p-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="text-xs text-slate-400">
          今日补签
          <span v-if="mk" class="ml-1">
            · {{ mk.day }} · 待补 <b class="num" style="color: var(--lab-text)">{{ mk.counts.due }}</b>
            · 已签 {{ mk.counts.signed }}
            <span v-if="mk.counts.disabled">· 停用 {{ mk.counts.disabled }}</span>
            <span v-if="!mk.window.open" class="text-amber-500">· {{ mk.window.reason }}</span>
          </span>
        </div>
        <a-space>
          <a-button v-if="isAdmin" size="small" :loading="mkLoading" :disabled="mkLoading || mkRunning" @click="previewMakeup">检查缺口</a-button>
          <a-button
            size="small"
            type="primary"
            :disabled="!isAdmin || !mk || !mk.due.length || mkLoading || mkRunning"
            :loading="mkRunning"
            @click="runMakeup"
          >
            执行补签{{ mk && mk.due.length ? `（${mk.due.length}）` : '' }}
          </a-button>
        </a-space>
      </div>
      <div v-if="mkError" class="mt-2 text-xs text-red-600">{{ mkError }}</div>
      <div v-if="mkNote" class="mt-1 text-xs"
        :class="mkNoteType === 'success' ? 'text-emerald-600' : mkNoteType === 'warning' ? 'text-amber-600' : 'text-red-600'">
        {{ mkNote }}
      </div>
      <div v-if="mk && mk.due.length" class="mt-2 text-xs text-slate-400">
        待补：<span v-for="(d, i) in mk.due" :key="d.id">{{ i ? '、' : '' }}{{ d.name }}</span>
      </div>
      <div v-if="mk && mk.skipped.length" class="mt-1 text-xs text-slate-500">
        跳过：<span v-for="(s, i) in mk.skipped" :key="s.id">{{ i ? '、' : '' }}{{ s.name }}（{{ s.detail || s.reason }}）</span>
      </div>
      <div v-if="mkRan.length" class="mt-1 text-xs">
        <span
          v-for="(r, i) in mkRan"
          :key="r.id"
          :class="r.ok ? 'text-emerald-600' : 'text-red-600'"
        >{{ i ? ' · ' : '' }}{{ r.name }}：{{ r.ok ? (r.already ? '上游已签' : `+${r.gained == null ? '已签' : r.gained}`) : (r.error || '失败') }}</span>
      </div>
    </div>

    <a-spin :spinning="loading">
      <div class="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400">
        <span>{{ data?.year ?? year }} 年 {{ data?.month ?? month }} 月</span>
        <span>本月签到 <b class="num" style="color: var(--lab-text)">{{ monthAccountDays }}</b> 账号·天</span>
        <span v-if="data?.coverage?.since">本地记录自 {{ data.coverage.since }} 起</span>
        <span v-if="upstreamWarn" class="text-amber-500">{{ upstreamWarn }}</span>
      </div>

      <!-- 三态：首次加载中（spinner）/ 读取失败（上方 error 横幅）/ 真没账号。
           原先「还没有账号」在接口失败时也会出现，把「不知道」说成「没有」 -->
      <a-spin v-if="loading && !data" size="small" />
      <a-empty v-else-if="!accounts.length" :description="error ? `读取签到记录失败：${error}` : '还没有账号——先到「账号管理」添加账号'" />
      <div v-for="a in accounts" :key="a.id" class="mb-4">
        <div class="mb-1.5 flex items-center justify-between">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-medium">{{ a.name }}</span>
            <!-- WorkBuddy 国际版没有签到接口：账号要出现（用户想看「这个号」），
                 但不能让人以为「它一直没签」——标签说清是上游不支持 -->
            <a-tag v-if="a.unsupportedCheckin" color="default">不支持签到</a-tag>
            <!-- TRAE / Qoder / WorkBuddy 上游不提供签到历史，这里只能看本地账本：
                 账本没有今天的记录 ≠「今天没签」（手动签到、账本功能上线前的
                 签到都不会留下记录）——断言「今日未签」会与额度卡上来自上游的
                 「今日已签」当页打架（实测三通道同时出现）。所以非搭子通道的
                 无记录态用中性文案；搭子的账本有上游当月回填，可以照常断言 -->
            <a-tag
              v-else-if="isCurrentMonth"
              :color="a.checkedToday ? 'green' : (channel === 'dumate' ? 'orange' : 'default')"
              :title="!a.checkedToday && channel !== 'dumate' ? '本地账本没有今天的记录；是否真的签过以额度页的实时状态为准' : undefined"
            >
              {{ a.checkedToday ? '今日已签' : (channel === 'dumate' ? '今日未签' : '本地无记录') }}
            </a-tag>
            <span class="text-xs text-slate-500">本月 {{ a.daysInMonth }} 天</span>
          </div>
          <span v-if="a.lastCheckin" class="text-xs text-slate-500">上次 {{ dateTime(a.lastCheckin) }}</span>
        </div>
        <div class="ck-grid">
          <span
            v-for="d in cells(a)"
            :key="d.day"
            class="ck-cell"
            :class="{ on: d.on, today: d.today, future: d.future }"
            :title="d.title"
          >{{ d.label }}</span>
        </div>
      </div>

      <div class="mt-5">
        <div class="mb-2 text-xs text-slate-400">{{ data?.year ?? year }} 年各月签到（点击切换月份）</div>
        <div class="ck-year">
          <button
            v-for="m in months"
            :key="m.month"
            type="button"
            class="ck-month"
            :class="{ active: m.month === month, empty: !m.hasData }"
            @click="pickMonth(m.month)"
          >
            <span class="text-xs text-slate-400">{{ m.month }} 月</span>
            <span class="num text-sm">{{ m.days }} 天</span>
            <span v-if="multiAccount" class="text-[10px] text-slate-500">{{ m.accountDays }} 账号·天</span>
          </button>
        </div>
      </div>

      <div v-if="data?.note" class="mt-3 text-xs text-slate-500">{{ data.note }}</div>
    </a-spin>
    </template>
  </a-card>
</template>

<script setup lang="ts">
import { errText } from '@/utils/errText'
import { computed, onMounted, ref, watch } from 'vue'
import { isAdmin } from '@/stores/auth'
import LabSelect from '@/components/LabSelect.vue'
import client from '@/api/client'
import { channelStore, isQwenwork } from '@/stores/channel'
import { regionStore } from '@/stores/region'
import type { CheckinAccount, CheckinDetailData } from '@/api/checkin'
import { traeworkApi } from '@/api/traework'
import { fmtTimeCompact } from '@/utils/format'

const now = new Date()
const year = ref(now.getFullYear())
const month = ref(now.getMonth() + 1)
const data = ref<CheckinDetailData | null>(null)
const loading = ref(false)
const error = ref('')

// 今日补签（P1-8）：mk = 上一次「检查缺口」的结果；mkRan = 执行后的逐账号结果
const mk = ref<Awaited<ReturnType<typeof traeworkApi.checkinMakeup>>['data'] | null>(null)
const mkRan = ref<Array<{ id: number; name: string; ok: boolean; already?: boolean; gained?: number | null; error?: string }>>([])
const mkLoading = ref(false)
const mkRunning = ref(false)
const mkError = ref('')
// 本轮补签的汇总（成功/已签/失败计数）——逐条结果之外还要有一句结论
const mkNote = ref('')
const mkNoteType = ref<'success' | 'warning' | 'error'>('success')

// 「检查缺口」与「执行补签」可能并发：旧的 dryRun 结果晚到会把刚执行完的
// 结果覆盖回「待补 N」，看起来像补签没生效。两者共用领号。
let mkSeq = 0

/** 只问「今天还差谁」，不动手（默认 dryRun） */
async function previewMakeup() {
  if (!isAdmin.value || mkLoading.value || mkRunning.value) return
  const seq = ++mkSeq
  mkLoading.value = true
  mkError.value = ''
  mkNote.value = ''
  mkRan.value = []
  // 上一次的检查结果不能留到新一轮：请求期间还显示旧的缺口名单，
  // 会被读成「已经查完了」
  mk.value = null
  try {
    const { data } = await traeworkApi.checkinMakeup({ dryRun: true, region: regionStore.current })
    if (seq !== mkSeq) return
    mk.value = data
    if (!data.ok && data.error) mkError.value = data.error
    else if (data.counts) {
      const due = data.counts.due ?? 0
      mkNote.value = due
        ? `检查完成：待补 ${due} 个账号（今日已签 ${data.counts.signed ?? 0}、停用 ${data.counts.disabled ?? 0}）`
        : '检查完成：今天没有缺口，无需补签'
      mkNoteType.value = due ? 'warning' : 'success'
    }
  } catch (e: any) {
    if (seq !== mkSeq) return
    mkError.value = errText(e, '检查失败')
  } finally {
    if (seq === mkSeq) mkLoading.value = false
  }
}

/** 真的去补（只补缺口账号；账号之间由后端留间隔） */
async function runMakeup() {
  if (!isAdmin.value || mkLoading.value || mkRunning.value) return
  const seq = ++mkSeq
  mkRunning.value = true
  mkError.value = ''
  mkNote.value = ''
  try {
    const { data } = await traeworkApi.checkinMakeup({ dryRun: false, region: regionStore.current })
    if (seq !== mkSeq) return
    // 执行补签返回的是旧的待补名单（p.due），不是补签后的结果；把它写进
    // mk 会让「待补 N 个」和「执行补签（N）」在补完后继续挂着，看起来像没生效
    mkRan.value = data.ran || []
    const s = data.summary
    if (s) {
      const failed = s.failed || 0
      // 后端的 summary.ok 把 already 也算进 ok（checkinAndSave 对已签返回 ok=true），
      // 这里拆开显示，否则「成功」与「今日已签」会把同一批账号数两遍。
      const attempted = s.due ?? ((s.ok || 0) + failed)
      const okOnly = Math.max(0, (s.ok || 0) - (s.already || 0))
      if (!attempted) {
        mkNote.value = '没有需要补签的账号'
        mkNoteType.value = 'success'
      } else {
        mkNote.value = `补签完成：尝试 ${attempted} 个 · 到账 ${okOnly} · 今日已签 ${s.already || 0} · 失败 ${failed}`
        mkNoteType.value = failed ? 'warning' : 'success'
      }
    } else {
      // 旧后端没有 summary 时，用逐条结果兜底算一遍，别让用户只看到名单没有结论
      const ran = data.ran || []
      const failed = ran.filter((r: any) => !r.ok).length
      mkNote.value = `补签完成：尝试 ${ran.length} 个 · 失败 ${failed}`
      mkNoteType.value = failed ? 'warning' : 'success'
    }
    // 补完刷新日历，让「今日已签」立刻反映出来；菜单上的「待补 N」也作废
    mk.value = null
    await load()
  } catch (e: any) {
    if (seq !== mkSeq) return
    mkError.value = errText(e, '补签失败')
  } finally {
    if (seq === mkSeq) mkRunning.value = false
  }
}

// 千问办公没有签到体系；组件本来就被 v-if 挡掉，这里再兜一层，
// 避免将来有人复用时打出无意义的请求。
const channel = computed(() => (channelStore.current === 'qwenwork' ? 'dumate' : channelStore.current))
// TRAE / Qoder / WorkBuddy 有国内、国际两套账号：详情随区域取，
// 不传会把另一个区域的账号日历混进当前视图（实测 TRAE 国际版混排 5 个账号）
const isIntl = computed(() => regionStore.current === 'intl')
const regionForChannel = computed(() => {
  const c = channel.value
  if (c === 'traework' || c === 'workbuddy') return regionStore.current
  if (c === 'qoder') return regionStore.current === 'intl' ? 'global' : 'cn'
  return undefined
})
const accounts = computed(() => data.value?.accounts ?? [])
const months = computed(() => data.value?.months ?? [])
const multiAccount = computed(() => accounts.value.length > 1)
const isCurrentMonth = computed(() => year.value === now.getFullYear() && month.value === now.getMonth() + 1)

const monthAccountDays = computed(() => {
  const m = months.value.find((x) => x.month === month.value)
  return m ? m.accountDays : 0
})

// 年份选项：最近三年 + 账本覆盖到的更早年份。固定往前留两年，
// 免得选中一个「账本里还没有数据」的年份后选项突然消失。
const yearOptions = computed(() => {
  const cur = now.getFullYear()
  const since = data.value?.coverage?.since
  const from = Math.min(cur - 2, since ? Number(since.slice(0, 4)) : cur - 2)
  const out: { label: string; value: number }[] = []
  for (let y = cur; y >= from; y--) out.push({ label: `${y} 年`, value: y })
  return out
})

const monthOptions = Array.from({ length: 12 }, (_, i) => ({ label: `${i + 1} 月`, value: i + 1 }))

const upstreamWarn = computed(() => {
  const u = data.value?.upstream
  if (!u || !u.failed) return ''
  return `上游查询失败 ${u.failed} 个账号（当月已签日可能不全）`
})

function sourceText(s: string): string {
  if (s === 'upstream') return '上游'
  if (s === 'claim') return '签到领取'
  if (s === 'grant') return '积分领取'
  if (s === 'record') return '操作流水'
  if (s === 'account') return '账号记录'
  return '本地账本'
}

function cells(a: CheckinAccount) {
  const total = new Date(year.value, month.value, 0).getDate()
  const prefix = `${year.value}-${String(month.value).padStart(2, '0')}-`
  const today = data.value?.today || ''
  const out = []
  for (let d = 1; d <= total; d++) {
    const day = prefix + String(d).padStart(2, '0')
    const info = a.days?.[day]
    out.push({
      day,
      label: String(d),
      on: !!info,
      today: day === today,
      future: day > today,
      title: info
        ? `${day} 已签到${info.credits != null ? ` · +${info.credits}` : ''}（${sourceText(info.source)}）`
        : `${day} 未签到`,
    })
  }
  return out
}

// yyyy-MM-dd HH:mm 紧凑口径收敛在 format.ts（无秒：签到时刻到分已够定位）
const dateTime = fmtTimeCompact

function pickMonth(m: number) {
  month.value = m
  load()
}

// 切通道/区域会立刻再发一轮，旧请求晚到时不能覆盖新视图的签到详情。
let loadSeq = 0
async function load() {
  if (isQwenwork()) return
  const seq = ++loadSeq
  loading.value = true
  error.value = ''
  try {
    const { data: d } = await client.get<CheckinDetailData>('/checkin/detail', {
      params: { channel: channel.value, year: year.value, month: month.value, region: regionForChannel.value },
    })
    if (seq !== loadSeq) return
    data.value = d
  } catch (e: any) {
    if (seq !== loadSeq) return
    // 拉取失败与「这个月没签到」必须分开：后者是正常空态，
    // 折成空态等于把一次故障断言成「确实没签过」。
    error.value = errText(e, '签到详情加载失败')
    data.value = null
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

// 通道/区域切换会重拉日历；补签名单属于上一个上下文，必须一起清掉，
// 否则会跨通道显示上一通道的缺口账号。放在 watch 里而不是 load() 里——
// runMakeup() 内部也调 load()，那里清会抹掉刚拿到的补签结果
function clearMakeup() {
  mk.value = null
  mkRan.value = []
  mkError.value = ''
  mkNote.value = ''
}
watch(() => channelStore.current, () => { clearMakeup(); load() })
// 区域切换（顶栏国内版/国际版）：TRAE / Qoder / WorkBuddy 的账号集合按区域变
watch(() => regionStore.current, () => { clearMakeup(); load() })
onMounted(load)
</script>

<style scoped>
.ck-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.ck-cell {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 24px;
  border-radius: 4px;
  border: 1px solid var(--lab-border);
  background: var(--lab-surface-2);
  color: var(--lab-text-mute);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.ck-cell.on {
  border-color: var(--lab-ok);
  background: var(--lab-ok-dim);
  color: var(--lab-ok);
}
.ck-cell.today {
  outline: 2px solid var(--lab-primary-line);
  outline-offset: -1px;
}
.ck-cell.future {
  opacity: 0.35;
}
.ck-year {
  display: grid;
  /* 12 列是日历本身（12 个月），宽屏一屏排完。
     minmax(0,1fr) 让列可收缩——不写的话内容宽会把列顶开，
     12 个月横向溢出卡片（实测 1100px 下「12 月」被裁一半）。 */
  grid-template-columns: repeat(12, minmax(0, 1fr));
  gap: 6px;
}
.ck-month {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 8px 4px;
  border-radius: var(--lab-radius-xs);
  border: 1px solid var(--lab-border);
  background: var(--lab-surface-2);
  color: var(--lab-text);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.ck-month:hover {
  border-color: var(--lab-primary-line);
  background: var(--lab-surface-hover);
}
.ck-month:focus-visible {
  outline: 2px solid var(--lab-primary);
  outline-offset: 1px;
}
.ck-month:active {
  transform: scale(0.97);
}
.ck-month.active {
  border-color: var(--lab-primary);
  background: var(--lab-primary-dim);
}
.ck-month.empty {
  opacity: 0.55;
}
/* 900~1200px 这一档 12 列仍偏挤（每格 ~90px，月份名 + 天数两行放不下），
   收敛成 6 列。≤900px 走 4 列。 */
@media (max-width: 1200px) {
  .ck-year {
    grid-template-columns: repeat(6, minmax(0, 1fr));
  }
}
@media (max-width: 900px) {
  .ck-year {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
</style>
