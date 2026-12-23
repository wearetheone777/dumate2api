<template>
  <div class="page">
    <PageHeader title="TRAE 运行策略" sub="降级 / Max / 选号 / 护栏 / 全站暂停 — 保存即热生效">
      <template #actions>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="load">刷新</a-button>
        <a-button v-if="isAdmin" type="primary" size="small" :loading="saving" @click="save">保存</a-button>
        <TableDensitySwitch />
</template>
    </PageHeader>

    <a-alert v-if="loadErr" type="error" show-icon closable @close="loadErr = ''"
      :message="`读取运行配置失败：${loadErr}`"
      description="页面当前显示的是内置默认值，不是已保存的配置。排查后点右上角「刷新」重试。" />

    <a-alert type="info" show-icon>
      <template #message>全部开关默认关闭</template>
      <template #description>
        配置落 <code>{{ file || 'data/traework-runtime.json' }}</code>，网关按 mtime 热读，无需重启。
        自动降级只认确证的额度/升级错误，且响应头显式带 <code>X-Trae-Degraded</code>；
        API Key 的区域绑定不会被 <code>fallbackRegion</code> 越过。
      </template>
    </a-alert>

    <a-card :bordered="false" title="账号健康（侧栏角标同源）">
      <a-row :gutter="[12, 12]">
        <a-col v-for="c in healthCards" :key="c.label" :xs="12" :sm="8" :md="6">
          <div class="health-cell">
            <div class="text-xs text-slate-400">{{ c.label }}</div>
            <div class="num" :class="c.value ? 'text-orange-500' : ''">{{ c.value }}</div>
          </div>
        </a-col>
      </a-row>
      <div class="text-xs text-slate-400 mt-2">额度未知单独计一列：查不到不等于 0，也不计入「耗尽」。</div>
    </a-card>

    <a-card :bordered="false" title="自动降级">
      <div class="space-y-3 max-w-3xl">
        <div class="flex items-center justify-between flex-wrap gap-2">
          <div class="min-w-0"><div>启用备用模型 / 区域</div><div class="text-xs text-slate-400">第一尝试吐出任何内容后不再降级</div></div>
          <a-switch aria-label="启用自动降级" v-model:checked="form.degrade.enabled" :disabled="!isAdmin" />
        </div>
        <!-- 窄屏单列：原先固定 1fr 180px，≤640px 时第二列只剩 180px，
             降级目标区域下拉被压扁。auto-fit 让它自己决定堆叠。 -->
        <div class="grid gap-2" style="grid-template-columns: repeat(auto-fit, minmax(220px, 1fr))">
          <a-input v-model:value="form.degrade.fallbackModel" aria-label="降级备用模型" :disabled="!isAdmin" addon-before="备用模型" placeholder="如 deepseek-v4.1-flash（裸名）" />
          <LabSelect label="降级目标区域" v-model:value="form.degrade.fallbackRegion" :disabled="!isAdmin" :options="regionOptions" />
        </div>
        <div class="flex flex-wrap gap-4">
          <a-checkbox v-model:checked="form.degrade.onQuota" :disabled="!isAdmin">额度耗尽时降级</a-checkbox>
          <a-checkbox v-model:checked="form.degrade.onUpgrade" :disabled="!isAdmin">订阅升级时降级</a-checkbox>
          <span class="text-xs text-slate-400">额度预警线</span>
          <a-input-number aria-label="降级告警阈值（积分）" v-model:value="warnBelow" :min="0" :disabled="!isAdmin" style="width: 130px; max-width: 100%" />
        </div>
      </div>
    </a-card>

    <a-card :bordered="false" title="1M Max 模式">
      <template #extra>
        <a-space>
          <a-button size="small" :loading="detecting" @click="detect">检测支持的模型</a-button>
          <a-popconfirm title="用探测结果整体覆盖白名单？手工添加的模型会被冲掉，且会立即写入运行期配置（开关仍需单独保存）。" @confirm="applyMax">
            <a-button v-if="isAdmin" size="small" type="primary" :loading="applying">一键加入白名单</a-button>
          </a-popconfirm>
        </a-space>
      </template>
      <div class="flex items-center justify-between mb-2 flex-wrap gap-2">
        <div class="min-w-0"><div>全局开启</div><div class="text-xs text-slate-400">descriptor 显式声明 max_mode 才生效；不改环境变量、不重启</div></div>
        <a-switch aria-label="启用 1M Max 模式" v-model:checked="form.maxMode.enabled" :disabled="!isAdmin" />
      </div>
      <LabSelect label="Max 档模型白名单" v-model:value="form.maxMode.models" mode="tags" :disabled="!isAdmin" style="width: 100%" placeholder="模型白名单，留空 = 全部" :token-separators="[',', ' ']" />
      <div v-if="maxProbe" class="text-xs mt-2" :class="maxProbe.ok ? 'text-slate-400' : 'text-orange-500'">
        {{ maxProbe.ok ? `上游表 ${maxProbe.total} 个，声明 max_mode ${maxProbe.models.length} 个` : (maxProbe.error || '模型表不可用') }}
        <span v-if="maxProbe.ok && maxProbe.models.length">：{{ maxProbe.models.map((m: any) => m.id).join('、') }}</span>
      </div>
    </a-card>

    <a-card :bordered="false" title="选号与护栏">
      <div class="space-y-3 max-w-3xl">
        <div class="flex items-center justify-between flex-wrap gap-2">
          <div class="min-w-0"><div>积分优先轮询</div><div class="text-xs text-slate-400">默认轮转 + FEFO；切到 credits-desc 后按已落盘余额降序，未知值沉底</div></div>
          <LabSelect label="选号策略" v-model:value="form.pickStrategy" :disabled="!isAdmin" style="width: 180px; max-width: 100%" :options="strategyOptions" />
        </div>
        <div class="flex items-center justify-between flex-wrap gap-2">
          <div class="min-w-0"><div>保留积分护栏</div><div class="text-xs text-slate-400">余额低于阈值的账号不接新请求；余额未知不跳过</div></div>
          <a-switch aria-label="启用账号护栏" v-model:checked="form.accountGuard.enabled" :disabled="!isAdmin" />
        </div>
        <div class="flex items-center gap-2 flex-wrap">
          <span class="text-xs text-slate-400">保留积分阈值</span>
          <a-input-number aria-label="预留积分" v-model:value="reserveCredits" :min="0" :disabled="!isAdmin" style="width: 140px; max-width: 100%" />
        </div>

        <a-divider style="margin: 10px 0" />
        <div class="text-xs text-slate-400 mb-1">
          每日用量护栏 —— 「保留积分」看余额快照（还有没有钱），下面三项看当日已用量（今天是不是用过头了）。
          <b>0 = 不限</b>；未知用量不拦（查不到 ≠ 用完了）。
        </div>
        <div class="grid gap-2" style="grid-template-columns: repeat(auto-fit, minmax(220px, 1fr))">
          <label class="field-line">
            <span class="text-xs text-slate-400">每账号每日 token</span>
            <a-input-number aria-label="每日 Token 上限" v-model:value="dailyTokens" :min="0" :step="100000" :disabled="!isAdmin" style="width: 150px; max-width: 100%" />
          </label>
          <label class="field-line">
            <span class="text-xs text-slate-400">每账号每日积分</span>
            <a-input-number aria-label="每日积分上限" v-model:value="dailyCredits" :min="0" :step="100" :disabled="!isAdmin" style="width: 150px; max-width: 100%" />
          </label>
          <label class="field-line">
            <span class="text-xs text-slate-400">每账号每模型每日 token</span>
            <a-input-number aria-label="单模型 Token 上限" v-model:value="modelTokens" :min="0" :step="100000" :disabled="!isAdmin" style="width: 150px; max-width: 100%" />
          </label>
        </div>

        <!-- 当日用量读数：回答「为什么这个号被拦了」。口径与护栏判定同源 -->
        <div class="flex items-center gap-2 mt-2">
          <a-button size="small" class="ghost-btn" :loading="usageLoading" @click="loadUsage">查看今日用量</a-button>
          <span v-if="usageErr" class="text-xs" style="color: var(--lab-danger)">{{ usageErr }}（上面显示的是上一次的读数）</span>
          <span v-else-if="usage" class="text-xs text-slate-500">
            {{ usage.day }} · token 合计 {{ fmtCredit(usage.totals.tokens) }} · 积分合计 {{ fmtCredit(usage.totals.credits) }}
          </span>
        </div>
        <a-table
          v-if="usage && usage.rows.length"
          :size="tableSize()"
          class="mt-2"
          :pagination="false"
          row-key="id"
          :data-source="usage.rows"
          :columns="usageColumns"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'tokens'">
              <span class="num">{{ record.tokens ?? '—' }}</span>
              <div v-if="overOf(record, 'dailyTokens', record.tokens)" class="text-xs text-orange-500">已达上限</div>
            </template>
            <template v-else-if="column.key === 'requests'">
              <span class="num">{{ record.requests ?? '—' }}</span>
            </template>
            <template v-else-if="column.key === 'credits'">
              <span class="num">{{ fmtCredit(record.credits) }}</span>
              <div v-if="overOf(record, 'dailyCredits', record.credits)" class="text-xs text-orange-500">已达上限</div>
            </template>
          </template>
        </a-table>
      </div>
    </a-card>

    <a-card :bordered="false" title="默认思考档（客户端没给档位时才套）">
      <div class="text-xs text-slate-400 mb-3">
        模式写法：精确模型名（<code>glm-5.2</code>）／前缀通配（<code>gemini*</code>）／兜底 <code>*</code>；
        优先级 精确 &gt; 最长前缀 &gt; <code>*</code>。<br />
        <span class="text-amber-600">只在该模型 descriptor 明确声明支持档位时才会套用</span>——表没就绪或没声明就不猜；
        超出支持范围会向下钳，并写进
        <code>X-Reasoning-Applied: default:&lt;档位&gt;</code> 与请求日志（<code>reasoning_source</code>）。
      </div>
      <div v-if="reasoningRows.length" class="space-y-2 max-w-3xl">
        <div v-for="(row, i) in reasoningRows" :key="i" class="flex items-center gap-2 flex-wrap">
          <a-input v-model:value="row.pattern" aria-label="模型名或模式" :disabled="!isAdmin" placeholder="模型名或模式，如 glm-5.2 / gemini*" />
          <LabSelect label="思考档" v-model:value="row.tier" :disabled="!isAdmin" :options="tierOptions" style="width: 150px; max-width: 100%" />
          <a-button size="small" danger :disabled="!isAdmin" @click="removeReasoningRow(i)">删除</a-button>
        </div>
      </div>
      <div v-else class="text-xs text-slate-400 mb-2">未配置：网关不会给任何请求套默认档。</div>
      <a-button size="small" class="mt-2" :disabled="!isAdmin" @click="addReasoningRow">添加一行</a-button>
      <a-alert
        v-if="!isAdmin"
        type="info"
        show-icon
        class="mt-3"
        message="viewer 只读：写操作由服务端拦（403 admin_only）"
      />
    </a-card>

    <a-card :bordered="false" title="跨区容灾（默认关）">
      <div class="flex items-center justify-between max-w-3xl flex-wrap gap-2">
        <div class="min-w-0">
          <div>本区一个可用账号都没有时，改派对方区</div>
          <div class="text-xs text-slate-400">
            四条前置缺一不可：API Key 未绑区域 · 对方区真有账号 · 该模型在对方区<b>表已就绪且已知</b> · 只试一次。<br />
            命中写 <code>X-Traework-Failover: cn-&gt;intl</code>；刻意不做「一遇 429 就跨区」。
          </div>
        </div>
        <a-space wrap>
          <a-switch aria-label="跨区容灾：本区无可用账号时改派对方区" v-model:checked="form.crossRegionFailover.enabled" :disabled="!isAdmin" />
          <LabSelect
            label="容灾目标区域"
            v-model:value="form.crossRegionFailover.to"
            :disabled="!isAdmin || !form.crossRegionFailover.enabled"
            :options="[{ label: '自动（对方区）', value: '' }, { label: '国内 cn', value: 'cn' }, { label: '国际 intl', value: 'intl' }]"
            style="width: 150px; max-width: 100%"
          />
        </a-space>
      </div>
    </a-card>

    <a-card :bordered="false" title="全站暂停">
      <div class="flex items-center justify-between max-w-3xl flex-wrap gap-2">
        <div class="min-w-0">
          <div>暂停网关 /v1 数据面</div>
          <div class="text-xs text-slate-400">所有模型请求 503 service_paused；/health 与管理台照常可用</div>
        </div>
        <a-popconfirm v-if="isAdmin" title="暂停后全部客户端立即 503，确定？" @confirm="pauseNow">
          <a-switch aria-label="全站暂停数据面" :checked="form.gatewayPaused" :disabled="saving" />
        </a-popconfirm>
        <a-switch v-else aria-label="全站暂停数据面（当前状态）" :checked="form.gatewayPaused" disabled />
      </div>
    </a-card>
  </div>
</template>

<script setup lang="ts">
import { errText } from '@/utils/errText'
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { App } from '@/components/antd'
import LabSelect from '@/components/LabSelect.vue'
import PageHeader from '@/components/PageHeader.vue'
import { traeRuntimeApi } from '@/api/traeruntime'
import type { TraeRuntimeConfig } from '@/api/traeruntime'
import { isAdmin } from '@/stores/auth'
import { regionParam, regionStore } from '@/stores/region'
import { fmtNum } from '@/utils/format'

const { message } = App.useApp()
// 读取失败用持久横幅表达而不是 toast：页面停在默认配置值上，
// 光靠一闪即逝的 toast 用户分不清「配置正常」和「读取失败」
const loadErr = ref('')
const loading = ref(false)
const saving = ref(false)
const detecting = ref(false)
const applying = ref(false)
const file = ref('')
const accounts = ref<any>({})
const maxProbe = ref<any>(null)
const usage = ref<any>(null)
const usageLoading = ref(false)
// 用量读取失败的明示：失败时保留上次读数，失败原因写在这里而不是只有 toast
const usageErr = ref('')
// TRAE credits 是 0.17 级小数，裸插值会露浮点长尾；token/请求数过千分位
const fmtCredit = (n: number | null | undefined) => fmtNum(n)

const usageColumns = [
  { title: '账号', key: 'name', dataIndex: 'name' },
  { title: '今日 token', key: 'tokens', width: 160 },
  { title: '今日积分', key: 'credits', width: 160 },
  { title: '请求数', key: 'requests', width: 90 },
]
async function loadUsage() {
  usageLoading.value = true
  try {
    const { data } = await traeRuntimeApi.usage()
    // 200 + {ok:false,error} 是「本次读取不完整」：先把上次的读数留在界面，
    // 不能把失败信封整包写进 usage（表格与合计会一起消失，只剩一个 toast）
    if (data.ok) {
      usage.value = data
      usageErr.value = ''
    } else {
      usageErr.value = data.error || '用量读取不完整'
      message.warning(usageErr.value)
    }
  } catch (e: any) {
    usageErr.value = errText(e, '读取用量失败')
    message.error(usageErr.value)
  } finally { usageLoading.value = false }
}
/** 某项是否已达上限（0 = 不限，不算超）。读输入框的实时值而不是已保存的
    配置：用户改了上限但未保存时，标记要跟着变，否则与相邻输入框矛盾 */
function overOf(_row: any, key: 'dailyTokens' | 'dailyCredits', used: number | null) {
  const cap = Number(key === 'dailyTokens' ? dailyTokens.value : dailyCredits.value)
  return cap > 0 && used != null && used >= cap
}
const form = reactive<TraeRuntimeConfig>({
  degrade: { enabled: false, fallbackModel: '', fallbackRegion: '', warnBelow: null, onQuota: true, onUpgrade: true },
  maxMode: { enabled: false, models: [] },
  pickStrategy: 'round-robin',
  accountGuard: { enabled: false, reserveCredits: null, reserveBelow: null, dailyTokens: null, dailyCredits: null, modelTokens: null },
  gatewayPaused: false,
  crossRegionFailover: { enabled: false, to: '' },
  defaultReasoning: {},
})
// 默认思考档用「行」编辑（对象直接绑表格很难受）：保存时再折成 {模式: 档位}
const reasoningRows = ref<Array<{ pattern: string; tier: string }>>([])
const tierOptions = [
  { label: 'light', value: 'light' },
  { label: 'high', value: 'high' },
  { label: 'extra_high', value: 'extra_high' },
]
// a-input-number 不接受 null 作为 v-model 初值：用 0 做展示位，保存时转 null
const warnBelow = ref(0)
const reserveCredits = ref(0)
const dailyTokens = ref(0)
const dailyCredits = ref(0)
const modelTokens = ref(0)

const regionOptions = [
  { label: '不切区域', value: '' },
  { label: '国内 cn', value: 'cn' },
  { label: '国际 intl', value: 'intl' },
]
const strategyOptions = [
  { label: '轮转（默认）', value: 'round-robin' },
  { label: '积分优先', value: 'credits-desc' },
]
const healthCards = computed(() => [
  { label: '账号总数', value: accounts.value.total ?? '—' },
  { label: '需重新登录', value: accounts.value.needRelogin ?? '—' },
  { label: '额度耗尽', value: accounts.value.exhausted ?? '—' },
  { label: '关闭模型请求', value: accounts.value.pausedModel ?? '—' },
  { label: '冷却/暂停', value: accounts.value.cooling ?? '—' },
  { label: '额度未知', value: accounts.value.creditsUnknown ?? '—' },
])

function copyForm(c: TraeRuntimeConfig) {
  Object.assign(form, c)
  warnBelow.value = c.degrade.warnBelow ?? 0
  reserveCredits.value = c.accountGuard.reserveCredits ?? 0
  dailyTokens.value = c.accountGuard.dailyTokens ?? 0
  dailyCredits.value = c.accountGuard.dailyCredits ?? 0
  modelTokens.value = c.accountGuard.modelTokens ?? 0
  reasoningRows.value = Object.entries(c.defaultReasoning || {}).map(([pattern, tier]) => ({ pattern, tier }))
}

async function load() {
  loading.value = true
  try {
    const { data } = await traeRuntimeApi.get()
    file.value = data.file
    accounts.value = data.accounts || {}
    loadErr.value = ''
    copyForm(data.config)
  } catch (e: any) {
    loadErr.value = errText(e, '读取运行配置失败')
  } finally {
    loading.value = false
  }
}

function patch(): Partial<TraeRuntimeConfig> {
  return {
    degrade: { ...form.degrade, warnBelow: warnBelow.value > 0 ? warnBelow.value : null },
    maxMode: { ...form.maxMode, models: [...form.maxMode.models] },
    pickStrategy: form.pickStrategy,
    accountGuard: {
      ...form.accountGuard,
      reserveCredits: reserveCredits.value > 0 ? reserveCredits.value : null,
      reserveBelow: null,
      dailyTokens: dailyTokens.value > 0 ? dailyTokens.value : null,
      dailyCredits: dailyCredits.value > 0 ? dailyCredits.value : null,
      modelTokens: modelTokens.value > 0 ? modelTokens.value : null,
    },
    gatewayPaused: form.gatewayPaused,
    crossRegionFailover: { ...form.crossRegionFailover },
    // 空模式的行直接丢弃（界面上点了「添加」但没填，不该写进配置）
    defaultReasoning: Object.fromEntries(
      reasoningRows.value
        .map((r) => [String(r.pattern || '').trim(), String(r.tier || '').trim()])
        .filter(([k, v]) => k && v),
    ),
  }
}

/** 新增一行默认档（默认给最常见的 high，用户改键即可） */
function addReasoningRow() {
  reasoningRows.value = [...reasoningRows.value, { pattern: '', tier: 'high' }]
}
function removeReasoningRow(i: number) {
  reasoningRows.value = reasoningRows.value.filter((_, idx) => idx !== i)
}

/** @returns true = 已保存；false = 失败（调用方可据此回滚本地状态） */
async function save(): Promise<boolean> {
  if (!isAdmin.value) return false
  if (saving.value) return false
  saving.value = true
  try {
    const { data } = await traeRuntimeApi.save(patch())
    copyForm(data.config)
    message.success('已保存，网关按 mtime 热读生效')
    return true
  } catch (e: any) {
    message.error(errText(e, '保存失败'))
    return false
  } finally {
    saving.value = false
  }
}

async function pauseNow() {
  if (!isAdmin.value) return
  if (saving.value) return
  const prev = form.gatewayPaused
  // 先翻转再保存：失败必须回滚，否则界面显示「已暂停」而服务端没暂停，
  // 之后任何一次无关的「保存」都会把 paused=true 真正写进去。
  form.gatewayPaused = !prev
  const ok = await save()
  if (!ok) form.gatewayPaused = prev
}

async function detect() {
  if (detecting.value) return
  const reg = regionParam()
  detecting.value = true
  try {
    const { data } = await traeRuntimeApi.maxModels(reg as 'cn' | 'intl' | undefined)
    // 探测按区域：请求期间切区了，旧区结果不能落进当前视图
    if (regionParam() !== reg) return
    maxProbe.value = data
    if ((data as any).ok === false) {
      // 200 + {ok:false}（上游模型表拉取失败）不能说成「检测到 0 个模型」
      message.error((data as any).error || '检测失败（上游模型表不可用）')
      return
    }
    // 结果只在卡片小字里出现，用户容易以为「点了没反应」
    message.success(`检测到 ${data.total ?? data.models?.length ?? 0} 个模型，其中 ${data.models?.length ?? 0} 个声明 max_mode`)
  } catch (e: any) {
    message.error(errText(e, '检测失败'))
  } finally {
    detecting.value = false
  }
}

async function applyMax() {
  if (!isAdmin.value) return
  if (applying.value) return
  const reg = regionParam()
  applying.value = true
  try {
    const { data } = await traeRuntimeApi.applyMaxModels(reg as 'cn' | 'intl' | undefined)
    if (regionParam() !== reg) return // 请求期间切区：结果不落到当前视图
    // 200 + {ok:false}（上游模型表拉取失败 / 没有 max_mode 模型）不是成功：
    // 后端此时不会写盘，表单也不能改成空列表
    if ((data as any).ok === false) {
      maxProbe.value = { ok: false, total: 0, models: [], error: (data as any).error || '应用失败' }
      message.error((data as any).error || '应用失败（白名单未改动）')
      return
    }
    form.maxMode.models = data.applied || []
    maxProbe.value = { ok: true, total: data.applied?.length || 0, models: (data.applied || []).map((id: string) => ({ id })), error: data.error }
    message.success(`已加入 ${data.applied?.length || 0} 个模型（已写入白名单；开关仍需单独保存）`)
  } catch (e: any) {
    message.error(errText(e, '应用失败'))
  } finally {
    applying.value = false
  }
}

// 探测结果是按区域的：切区域后必须清掉，否则会把上一区的模型表
// 显示成当前区的结果（探测本身是显式动作，不在这里自动重跑）
watch(() => regionStore.current, () => { maxProbe.value = null })

onMounted(load)
</script>

<style scoped>
.health-cell {
  border: 1px solid var(--lab-border);
  border-radius: var(--lab-radius-8);
  padding: 8px 12px;
}
</style>
