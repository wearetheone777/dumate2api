<template>
  <div class="page">
    <PageHeader title="运维告警" sub="规则只读本地事实 · 静默窗与迟滞防狼来了">
      <template #actions>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="refresh">刷新</a-button>
        <a-button v-if="isAdmin" size="small" :loading="evaluating" @click="evaluate(false)">立即评估</a-button>
        <a-popconfirm
          v-if="isAdmin"
          title="评估并立即推送（会用下面「推送通道」的配置真实发出消息）？"
          @confirm="evaluate(true)"
        >
          <a-button size="small" type="primary" :loading="evaluating">评估并推送</a-button>
        </a-popconfirm>
        <TableDensitySwitch />
</template>
    </PageHeader>

    <a-alert
      v-if="loadErr"
      type="error"
      show-icon
      :message="loadErr"
      description="读取告警配置失败；可点右上角「刷新」重试。"
    />

    <a-alert type="info" show-icon>
      <template #message>判据只认本地事实</template>
      <template #description>
        规则读请求日志、账号列表和任务轮结果；<b>余额/状态未知不猜 0</b>（查不到就不参与判断，
        不会被读成「耗尽」）。推送复用仪表盘的「健康告警推送」配置，当前
        <a-tag :color="notifyEnabled ? 'green' : 'default'" class="mx-1">{{ notifyEnabled ? '已启用' : '未启用' }}</a-tag>
        <a-button type="link" size="small" @click="goDashboard">去配置 →</a-button>
        <br />
        后台自动评估：
        <a-tag :color="scheduleActive ? 'green' : 'default'">
          {{ scheduleMinutes > 0 ? `每 ${scheduleMinutes} 分钟` : '未开启（DUMATE_ALERTS_SCHEDULE_MINUTES）' }}
        </a-tag>
        ——默认关闭，避免新排程悄悄跑起来。
      </template>
    </a-alert>

    <!-- 当前活跃告警：恢复后会带 resolved_at 消失，这里只显示「现在还没恢复」的。
         info 级（非工作时段）单独分开展示：它是提示不是待办，混在一起会让
         「有 2 条告警」看起来和「账号池见底」一样严重。 -->
    <a-card :bordered="false">
      <template #title>
        <span class="section-title">当前活跃告警</span>
        <a-tag v-if="actionable.length" color="red" class="ml-2">{{ actionable.length }}</a-tag>
        <a-tag v-else color="green" class="ml-2">无</a-tag>
        <a-tag v-if="hints.length" color="default" class="ml-2">{{ hints.length }} 条提示</a-tag>
      </template>
      <a-spin v-if="loading && !loaded" size="small" />
      <a-empty v-else-if="loadErr" description="读取失败，见上方横幅" />
      <a-empty v-else-if="!active.length" description="没有未恢复的告警" />
      <template v-else>
        <a-table
          :size="tableSize()"
          :pagination="false"
          :columns="activeColumns"
          :data-source="actionable"
          row-key="id"
          :scroll="{ x: 860 }"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'level'">
              <a-tag :color="record.level === 'crit' ? 'red' : record.level === 'warn' ? 'orange' : 'default'">
                {{ record.level }}
              </a-tag>
            </template>
            <template v-else-if="column.key === 'rule'">{{ ruleLabel(record.rule) }}</template>
            <template v-else-if="column.key === 'at'">
              <span class="num">{{ fmtTime(record.at) }}</span>
            </template>
            <template v-else-if="column.key === 'notified'">
              <span class="num text-xs">{{ record.notified_at ? fmtTime(record.notified_at) : '尚未推送' }}</span>
            </template>
          </template>
        </a-table>
        <div v-if="hints.length" class="mt-3 text-xs text-slate-500">
          提示（不计入待办、不推送）：
          <span v-for="h in hints" :key="h.id" class="mr-3">· {{ ruleLabel(h.rule) }} — {{ h.message }}</span>
        </div>
      </template>
    </a-card>

    <!-- 最近一次评估结果：candidates = 本轮命中，notify = 真正推送的（过了静默窗） -->
    <a-card v-if="lastRun" :bordered="false">
      <template #title><span class="section-title">最近一次评估</span></template>
      <a-descriptions size="small" :column="3" class="mb-2">
        <a-descriptions-item label="本轮命中"><span class="num">{{ lastRun.candidates.length }}</span></a-descriptions-item>
        <a-descriptions-item label="实际推送"><span class="num">{{ lastRun.delivered.length }}</span></a-descriptions-item>
        <a-descriptions-item label="恢复"><span class="num">{{ lastRun.resolved.length }}</span></a-descriptions-item>
      </a-descriptions>
      <div class="text-xs text-slate-500">
        命中但未推送 = 仍在静默窗内（同一规则+对象在 {{ Math.round(form.silenceMs / 60000) }} 分钟内只推一次），
        不是规则失灵。
      </div>
      <ul v-if="lastRun.resolved.length" class="text-xs mt-2">
        <li v-for="r in lastRun.resolved" :key="r.id">
          已恢复：{{ ruleLabel(r.rule) }} / {{ r.object }}（{{ fmtTime(r.resolved_at) }}）
        </li>
      </ul>
      <a-alert
        v-if="lastRun.delivered.some((d) => !d.ok)"
        type="warning"
        show-icon
        class="mt-2"
        :message="`有 ${lastRun.delivered.filter((d) => !d.ok).length} 条推送失败`"
      >
        <template #description>
          <div v-for="d in lastRun.delivered.filter((x) => !x.ok)" :key="d.id" class="text-xs">
            {{ d.id }}：{{ d.error }}
          </div>
        </template>
      </a-alert>
    </a-card>

    <!-- 告警事件流水（P29 / #32「事后能翻账」）：alerts-state.json 只存活跃快照，
         恢复后即删；这份只追加的历史让「那次倍率涨价什么时候触发、什么时候
         推送、什么时候恢复」事后可回看。倒序，最新在前。 -->
    <a-card :bordered="false">
      <template #title>
        <span class="section-title">告警事件流水</span>
        <a-tag v-if="history.length" color="default" class="ml-2">{{ history.length }} 条</a-tag>
        <a-tag v-else color="green" class="ml-2">暂无</a-tag>
      </template>
      <a-spin v-if="loading && !loaded" size="small" />
      <a-empty v-else-if="!history.length" description="还没有评估过，或历史流水被清空" />
      <a-table
        v-else
        :size="tableSize()"
        :pagination="false"
        :columns="historyColumns"
        :data-source="history"
        row-key="ts"
        :scroll="{ x: 820 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'action'">
            <a-tag :color="historyActionColor(record.action)">{{ historyActionText(record.action) }}</a-tag>
          </template>
          <template v-else-if="column.key === 'rule'">{{ ruleLabel(record.rule) }}</template>
          <template v-else-if="column.key === 'trigger'">
            <span class="text-xs" :class="record.trigger === 'manual' ? 'text-amber-600' : 'text-slate-500'">
              {{ record.trigger === 'manual' ? '手动' : record.trigger === 'auto' ? '自动' : '—' }}
            </span>
          </template>
          <template v-else-if="column.key === 'at'">
            <span class="num">{{ fmtTime(record.ts) }}</span>
          </template>
        </template>
      </a-table>
      <div class="text-xs text-slate-500 mt-2">
        fired=命中并进入活跃（可推送）；silence=命中但在静默窗内、本轮不推（有这条才分得清
        「命中了但没推」与「没命中」）；resolved=恢复。同一规则+对象在静默窗内只推一次。
      </div>
    </a-card>

    <!-- 规则阈值 -->
    <a-card :bordered="false">
      <template #title>
        <span class="section-title">规则阈值</span>
        <a-tag v-if="!isAdmin" color="default" class="ml-2">只读（viewer）</a-tag>
      </template>
      <template #extra>
        <a-button v-if="isAdmin" type="primary" size="small" :loading="saving" :disabled="!loaded" @click="save">保存</a-button>
      </template>

      <a-alert v-if="!loaded && !loading" type="warning" show-icon class="mb-2"
        message="配置尚未读取成功：下方是内置默认值，保存已禁用（避免把默认值写回服务端）" />
      <a-alert v-else-if="dirty" type="info" show-icon class="mb-2"
        message="有未保存的修改：自动刷新不会覆盖表单，保存后生效" />

      <div class="space-y-4">
        <div v-for="r in ALERT_RULES" :key="r.rule" class="rule-row">
          <div class="rule-head">
            <span class="rule-name">{{ r.label }}</span>
            <span class="text-xs text-slate-500">{{ r.desc }}</span>
          </div>
          <div class="rule-fields">
            <label v-for="f in r.fields" :key="f.key" class="field">
              <span class="text-xs text-slate-400">{{ f.label }}<template v-if="f.unit">（{{ f.unit }}）</template></span>
              <a-input-number
                :aria-label="`${f.label}${f.unit ? `（${f.unit}）` : ''}`"
                v-model:value="form[f.key] as number"
                :min="0"
                :max="RATIO_KEYS.has(f.key) ? 1 : (f.key === 'offHoursStart' || f.key === 'offHoursEnd') ? 23 : undefined"
                :step="f.step ?? 1"
                :precision="RATIO_KEYS.has(f.key) ? 2 : 0"
                :disabled="!isAdmin"
                size="small"
                style="width: 130px"
              />
              <span v-if="f.hint" class="text-xs text-slate-500">{{ f.hint }}</span>
            </label>
          </div>
        </div>

        <a-divider style="margin: 12px 0" />
        <div class="text-xs text-slate-400 mb-2">调节项（影响所有规则）</div>
        <div v-for="t in ALERT_TUNING" :key="t.key" class="rule-row">
          <div class="rule-head">
            <span class="rule-name">{{ t.label }}</span>
            <span class="text-xs text-slate-500">{{ t.desc }}</span>
          </div>
          <div class="rule-fields">
            <a-input-number
              :aria-label="t.label"
              v-model:value="form[t.key] as number"
              :min="t.key === 'silenceMs' ? 60000 : 0"
              :step="t.key === 'windowMs' || t.key === 'silenceMs' ? 60000 : 1"
              :disabled="!isAdmin"
              size="small"
              style="width: 150px"
            />
            <span v-if="t.key === 'silenceMs' || t.key === 'windowMs'" class="text-xs text-slate-500">
              = {{ Math.round((form[t.key] as number) / 60000) }} 分钟
            </span>
          </div>
        </div>
      </div>
    </a-card>

    <!-- 指标端点：后端做了却没有任何界面入口 = 等于没交付 -->
    <a-card :bordered="false" title="Prometheus 指标">
      <div class="text-sm space-y-2">
        <div>
          抓取地址
          <code class="ml-1">{{ origin }}{{ metricsPaths.root }}</code>
          <a-tag color="green" class="ml-2">本机可匿名</a-tag>
        </div>
        <div class="text-xs text-slate-500">
          标签只有 channel / model / status / state，<b>不含账号 id、Key、req_id</b>——
          高基数维度会把时序库撑爆。设了 <code>DUMATE_METRICS_TOKEN</code> 后必须带
          <code>Authorization: Bearer &lt;token&gt;</code>（未设置时沿用管理端会话鉴权）。
        </div>
        <div>
          <a-button size="small" class="ghost-btn" :loading="metricsLoading" @click="peekMetrics">预览前 20 行</a-button>
        </div>
        <pre v-if="metricsPreview" class="metrics-preview">{{ metricsPreview }}</pre>
      </div>
    </a-card>
  </div>
</template>

<script setup lang="ts">
import { errText } from '@/utils/errText'
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { App } from '@/components/antd'
import { quietError, clearQuietError } from '@/utils/quietToast'
import { useRouter } from 'vue-router'
import PageHeader from '@/components/PageHeader.vue'
import client from '@/api/client'
import { alertsApi, ALERT_RULES, ALERT_TUNING, metricsPaths } from '@/api/alerts'
import type { ActiveAlert, AlertConfig, AlertEvent } from '@/api/alerts'
import { isAdmin } from '@/stores/auth'
import { useAutoRefresh } from '@/stores/ui'
import { fmtTime } from '@/utils/format'

const { message } = App.useApp()
const router = useRouter()

const loading = ref(false)
// 读取失败横幅 + 首次成功标记：空态只在「读到了、真没告警」时出现
const loadErr = ref('')
const loaded = ref(false)
const saving = ref(false)
const evaluating = ref(false)
const notifyEnabled = ref(false)
const scheduleMinutes = ref(0)
const scheduleActive = ref(false)
const active = ref<ActiveAlert[]>([])
const actionable = computed(() => active.value.filter((a) => a.level !== 'info'))
const hints = computed(() => active.value.filter((a) => a.level === 'info'))
const lastRun = ref<Awaited<ReturnType<typeof alertsApi.evaluate>>['data'] | null>(null)
// 告警事件流水（P29 / #32「事后能翻账」）：来自 GET /alerts 的 history 字段
const history = ref<AlertEvent[]>([])
const metricsPreview = ref('')
const metricsLoading = ref(false)

const origin = typeof window !== 'undefined' ? window.location.origin : ''

// 阈值用 reactive 持有全量；保存时整包提交（服务端逐字段校验非负数字）
// 初值与后端 `src/admin/alerts.js` 的 defaults() 一致。这里只是「首屏读到
// 配置之前」的兜底显示，真正生效的是服务端返回值（applyConfig 整包回填）。
// 缺字段会被 vue-tsc 直接拦下——这条 union 不是装饰，忘了补就是编译错误。
const form = reactive<AlertConfig>({
  minUsable: 1, taskFailStreak: 2, tokenWarnHours: 24,
  errorRate: 0.5, errorMinRequests: 5, keyBurst: 500,
  offHoursStart: 1, offHoursEnd: 6, budget: 1000000,
  qoderRejectedMin: 3,
  upstreamTtfbMs: 8000, upstreamTtfbRatio: 0.3, upstream5xxRatio: 0.1,
  upstreamWindowMs: 300000, upstreamMinRequests: 3,
  rateDriftPct: 15, rateDriftLookbackDays: 0, rateDriftEnabled: 1,
  windowMs: 3600000, silenceMs: 3600000, hysteresis: 2,
})

/**
 * 0–1 比例类字段。写死白名单而不是「看 step 是不是小数」：填成 30 的 0.3 会让
 * 规则**永不触发**且服务端照单全收（errorRate 已有同样的坑，注释在那条 field 上）。
 * upstreamTtfbRatio / upstream5xxRatio 是新加的同族字段，必须一起进来。
 */
const RATIO_KEYS = new Set<string>(['errorRate', 'upstreamTtfbRatio', 'upstream5xxRatio'])

// 「表单里有没有用户未保存的修改」。自动刷新（useAutoRefresh(load)）和
// 手动刷新都会整包 Object.assign 回填——不拦的话用户改到一半会被静默还原，
// 再点保存就把还原后的值写回服务端。
const dirty = ref(false)
// 程序化回填期间不把 watch 触发的变更算成「用户编辑」
let applyingConfig = false
// sync 保证 Object.assign 期间同步跑完 watcher，applyingConfig 一定还是 true
watch(form, () => { if (!applyingConfig) dirty.value = true }, { deep: true, flush: 'sync' })

function applyConfig(cfg: AlertConfig) {
  applyingConfig = true
  Object.assign(form, cfg)
  dirty.value = false
  nextTick(() => { applyingConfig = false })
}

const activeColumns = [
  { title: '级别', key: 'level', width: 80 },
  { title: '规则', key: 'rule', width: 130 },
  { title: '对象', key: 'object', width: 160 },
  { title: '说明', dataIndex: 'message' },
  { title: '触发时刻', key: 'at', width: 170 },
  { title: '推送时刻', key: 'notified', width: 170 },
]

function ruleLabel(rule: string) {
  return ALERT_RULES.find((r) => r.rule === rule)?.label || rule
}

const historyColumns = [
  { title: '动作', key: 'action', width: 90 },
  { title: '规则', key: 'rule', width: 130 },
  { title: '对象', key: 'object', width: 170 },
  { title: '触发', key: 'trigger', width: 70 },
  { title: '时刻', key: 'at', width: 170 },
]

/** 动作文案：fired / silence / resolved 是后端三种结局，不是任意字符串 */
function historyActionText(action: AlertEvent['action']) {
  return action === 'fired' ? '触发' : action === 'silence' ? '静默未推' : '已恢复'
}
function historyActionColor(action: AlertEvent['action']) {
  return action === 'fired' ? 'red' : action === 'silence' ? 'orange' : 'green'
}

// 序号判废：自动刷新 tick 与手动「刷新」可能并发，慢的旧响应后到会把
// 新一次成功的结果/横幅覆盖回旧状态（save/evaluate 之后紧接着刷新也会打架）
let loadSeq = 0
async function load() {
  const seq = ++loadSeq
  loading.value = true
  try {
    const { data } = await alertsApi.get()
    if (seq !== loadSeq) return // 已有更新的请求发出，这次结果作废
    // 用户正在编辑时不回填阈值（其余只读状态照常更新）：否则自动刷新会把
    // 未保存的改动悄悄还原。首次加载 / 无改动时照常同步服务端配置。
    if (!dirty.value) applyConfig(data.config)
    notifyEnabled.value = data.notify_enabled
    scheduleMinutes.value = data.schedule_minutes
    scheduleActive.value = data.schedule_active
    active.value = data.active || []
    history.value = data.history || []
    clearQuietError('ops-alerts')
    loadErr.value = ''
    loaded.value = true
  } catch (e: any) {
    if (seq !== loadSeq) return // 旧请求的慢失败不能盖到新结果上
    // load() 挂在 useAutoRefresh 上：连续失败只弹第一次（10s 档坏接口 =
    // 每分钟 6 条同样的 toast），成功后复位。手动保存/评估的报错不走这里
    loadErr.value = errText(e, '读取告警配置失败')
    quietError(message.error, 'ops-alerts', loadErr.value)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

// 手动刷新走 loud 路径：quietError 会把连续失败去重吞掉，手动动作每次都要有反馈
function refresh() {
  clearQuietError('ops-alerts')
  load()
}

async function save() {
  if (!isAdmin.value) return
  if (saving.value) return
  if (!loaded.value) {
    // 首次读取失败时 form 还是硬编码默认值；写回会把服务端配置重置成默认
    message.warning('配置尚未读取成功，不能保存内置默认值——先点右上角「刷新」重试')
    return
  }
  saving.value = true
  try {
    const { data } = await alertsApi.saveConfig({ ...form })
    applyConfig(data.config)
    message.success('已保存（规则在下一轮评估生效）')
  } catch (e: any) {
    message.error(errText(e, '保存失败'))
  } finally {
    saving.value = false
  }
}

async function evaluate(withNotify: boolean) {
  if (!isAdmin.value) return
  if (evaluating.value) return
  evaluating.value = true
  try {
    const { data } = await alertsApi.evaluate(withNotify)
    lastRun.value = data
    active.value = data.active || []
    // 作废在途的自动刷新 load：否则它晚到会把评估前的旧 active 覆盖回
    // 刚评估出的结果（evaluate 不参与 loadSeq，这里主动顶掉）
    loadSeq++
    if (withNotify) {
      const bad = data.delivered.filter((d) => !d.ok)
      if (!data.delivered.length) message.info('本轮没有需要推送的告警（命中但仍在静默窗内不算）')
      else if (bad.length) message.warning(`${data.delivered.length - bad.length} 条推送成功，${bad.length} 条失败`)
      else message.success(`已推送 ${data.delivered.length} 条`)
    } else {
      message.success(`本轮命中 ${data.candidates.length} 条，活跃 ${data.active.length} 条`)
    }
  } catch (e: any) {
    message.error(errText(e, '评估失败'))
  } finally {
    evaluating.value = false
  }
}

async function peekMetrics() {
  if (metricsLoading.value) return
  metricsLoading.value = true
  try {
    // 走管理端路径（有会话），根路径在配了 token 时会 401
    const res = await client.get(metricsPaths.adminRelative, { responseType: 'text', transformResponse: [(d) => d] })
    metricsPreview.value = String(res.data).split('\n').slice(0, 20).join('\n')
  } catch (e: any) {
    metricsPreview.value = `读取失败：${errText(e, '未知原因')}`
  } finally {
    metricsLoading.value = false
  }
}

function goDashboard() {
  router.push('/')
}


// 自动刷新（P2-12）：注册后由顶栏的间隔开关驱动，卸载时自动注销
useAutoRefresh(load)
onMounted(load)
</script>

<style scoped>
.rule-row {
  border: 1px solid var(--lab-border);
  border-radius: var(--lab-radius-8);
  padding: 10px 12px;
}
.rule-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 6px;
}
.rule-name {
  font-weight: 600;
}
.rule-fields {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 16px;
}
.field {
  display: flex;
  align-items: center;
  gap: 6px;
}
.metrics-preview {
  max-height: 320px;
  overflow: auto;
  background: var(--lab-surface-3);
  border-radius: var(--lab-radius-xs);
  padding: 10px;
  font-size: 11px;
  line-height: 1.5;
  white-space: pre;
}
</style>
