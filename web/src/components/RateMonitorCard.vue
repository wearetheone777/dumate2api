<template>
  <a-card :bordered="false" class="mt-3">
    <template #title>
      <span class="section-title">自动重测与漂移告警</span>
      <a-tag class="ml-2" :color="snap?.enabled ? 'orange' : 'default'">
        {{ snap?.enabled ? '会消耗积分' : '默认关闭' }}
      </a-tag>
      <a-tag v-if="snap?.running" color="blue" class="ml-1">正在跑一轮</a-tag>
    </template>
    <template #extra>
      <a-space>
        <a-popconfirm
          v-if="isAdmin"
          :disabled="running"
          title="立即重测会发送真实的计费请求"
          ok-text="确认消耗积分重测"
          cancel-text="取消"
          @confirm="runNow"
        >
          <template #description>
            <div class="text-xs" style="max-width: 320px">
              本轮最多 {{ snap?.max_models_per_round ?? '—' }} 个模型；
              每账号今日还剩
              {{ snap?.caps?.length ? Math.min(...snap.caps.map((c) => c.remaining)) : 0 }} 次。
              与本卡片上方的定时排程无关，点一次跑一次。
            </div>
          </template>
          <a-button size="small" class="ghost-btn" :loading="running" :disabled="running">立即重测</a-button>
        </a-popconfirm>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="load">刷新</a-button>
      </a-space>
    </template>

    <a-alert v-if="loadErr" type="error" show-icon class="mb-3"
      :message="loadErr" description="读取监控状态失败（只读接口，不影响对话链路）。可点右上角「刷新」重试。" />

    <a-spin :spinning="loading && !snap">
      <template v-if="snap">
        <!-- 探针是计费请求：这段说明必须在最上面，而不是藏在 tooltip 里 -->
        <a-alert type="warning" show-icon class="mb-3">
          <template #message>
            {{ snap.enabled ? '自动重测已开启 — 会按计划发送计费请求' : '自动重测未开启 — 只有手点「计费自检 / 立即重测」才会测' }}
          </template>
          <template #description>
            本仓没有免费模型，<b>探针每跑一次就是真金白银的一次对话调用</b>。
            {{ snap.note }}
          </template>
        </a-alert>

        <!-- 三把开关：告警要真的「自动」得三步齐，缺哪步直接说出来。
             ①关着也能告警（手点自检同样写缓存），别把 ① 说成前提 -->
        <div class="text-xs text-slate-500 mb-3">
          {{ snap.alert_pipeline.note }}
        </div>
        <div class="pipe-row mb-3">
          <a-tag v-for="(st, i) in snap.alert_pipeline.steps" :key="st.key"
            :color="st.on ? 'green' : 'default'">
            {{ i + 1 }}. {{ st.label }}：{{ st.on ? '开' : '关' }}
          </a-tag>
          <a-tag v-if="snap.alert_pipeline.complete" color="green">链路完整</a-tag>
        </div>
        <div v-if="!snap.alert_pipeline.complete" class="text-xs text-slate-400 mb-3 space-y-1">
          <div v-for="k in snap.alert_pipeline.missing" :key="k">
            <template v-if="k === 'evaluate'">
              差「告警自动评估」：本模块排不了它——那是管理端进程的
              <code>DUMATE_ALERTS_SCHEDULE_MINUTES</code>（分钟，0=关，改完需重启）。
              不想开排程时，在「运维告警」页手动点「立即评估」也能拿到同样的判定。
            </template>
            <template v-else-if="k === 'notify'">
              差「告警推送」：webhook 配置在「仪表盘」页的推送区
              （<code>/keepalive/notify</code>），配好并启用后才会外发
            </template>
            <template v-else>
              差「自动重测」：本页下方打开开关（会消耗积分）
            </template>
          </div>
        </div>

        <!-- 排程与上界：全部现读自后端，前端不重复存一份数字 -->
        <div class="grid gap-3 mb-3" style="grid-template-columns: repeat(auto-fit, minmax(220px, 1fr))">
          <label class="field-line">
            <span class="text-xs text-slate-400">自动重测（每 N 天一轮）</span>
            <a-input-number
              aria-label="自动重测周期（天）"
              v-model:value="form.intervalDays" :min="1" :max="90" :disabled="!isAdmin"
              size="small" style="width: 120px" :placeholder="String(snap.interval_days)"
            />
          </label>
          <label class="field-line">
            <span class="text-xs text-slate-400">时点（本地 时:分）</span>
            <a-space>
              <a-input-number aria-label="重测时（小时）" v-model:value="form.hour" :min="0" :max="23"
                :disabled="!isAdmin" size="small" style="width: 74px" :placeholder="String(snap.hour)" />
              <a-input-number aria-label="重测分（分钟）" v-model:value="form.minute" :min="0" :max="59"
                :disabled="!isAdmin" size="small" style="width: 74px" :placeholder="String(snap.minute)" />
            </a-space>
          </label>
          <label class="field-line">
            <span class="text-xs text-slate-400">每账号每日上限（次）</span>
            <a-input-number aria-label="每账号每日探针次数上限" v-model:value="form.dailyPerAccountCap"
              :min="1" :max="20" :disabled="!isAdmin" size="small" style="width: 120px"
              :placeholder="String(snap.daily_per_account_cap)" />
          </label>
          <label class="field-line">
            <span class="text-xs text-slate-400">单轮最多模型数</span>
            <a-input-number aria-label="单轮最多重测模型数" v-model:value="form.maxModelsPerRound"
              :min="1" :max="20" :disabled="!isAdmin" size="small" style="width: 120px"
              :placeholder="String(snap.max_models_per_round)" />
          </label>
        </div>

        <label class="field-line mb-3" style="display:block">
          <span class="text-xs text-slate-400">待测模型清单（逗号分隔，路由名直传并记在真实后端上）</span>
          <a-input
            aria-label="待测模型清单"
            v-model:value="modelsText" :disabled="!isAdmin" size="small"
            :placeholder="snap.models.join(', ')" style="max-width: 520px"
          />
        </label>

        <!-- 开关单独一行：小尺寸 a-switch 不渲染 checked-children（本仓纪律），
             状态写在外部标签上 -->
        <div class="flex items-center gap-2 mb-3 flex-wrap">
          <a-switch
            v-if="isAdmin"
            :checked="form.enabled" size="small" aria-label="开启自动重测"
            :disabled="saving" @update:checked="(v: boolean) => form.enabled = v"
          />
          <a-tag :color="form.enabled ? 'orange' : 'default'">
            {{ form.enabled ? '自动重测：开（会消耗积分）' : '自动重测：关' }}
          </a-tag>
          <span class="text-xs text-slate-400">
            落 <code>{{ snap.config_file }}</code> · 日上限落 <code>{{ snap.caps_file }}</code>（北京日界归零）
          </span>
          <a-button v-if="isAdmin" type="primary" size="small" :loading="saving" @click="save">保存</a-button>
        </div>

        <!-- 上次跑过什么：本轮 attempted/measured/capped/errors 全部如实 -->
        <div class="text-xs space-y-1">
          <div>
            上次运行：<span class="num">{{ snap.last_run_at ? fmtTime(snap.last_run_at) : '从未' }}</span>
            <span v-if="snap.last_result" class="text-slate-500">
              （{{ snap.last_result.trigger }} · 试 {{ snap.last_result.attempted }} ·
              成功 {{ snap.last_result.measured }} ·
              触顶跳过 {{ snap.last_result.capped }} · 失败 {{ snap.last_result.errors }}）
            </span>
            <span v-if="snap.last_result?.gate" class="text-orange-600"> 本轮未发起外呼：{{ snap.last_result.gate }}</span>
          </div>
          <div>
            下次排程：<span class="num">{{ snap.schedule_active && snap.next_due_at ? fmtTime(snap.next_due_at) : '未排程（关闭或无定时器）' }}</span>
          </div>
          <div v-for="c in snap.caps" :key="c.id" class="text-slate-500">
            账号 {{ c.name || c.id }}：今日已用 {{ c.used }} / 上限，剩 {{ c.remaining }}（{{ c.day }}）
          </div>
          <div v-if="!snap.caps.length" class="text-slate-500">
            没有可用的搭子网页账号 —— 自动重测即便开着也不会发起（无号可选）
          </div>
        </div>

        <!-- 本轮会测谁：due=false 的 reason 是「为什么不烧这份积分」 -->
        <div v-if="snap.due.length" class="mt-2">
          <span class="text-xs text-slate-400">本轮清单：</span>
          <a-tag v-for="d in snap.due" :key="d.model" :color="d.due ? 'blue' : 'default'" class="mb-1">
            {{ d.model }} · {{ DUE_TEXT[d.reason] || d.reason }}<template v-if="d.ageDays != null">（{{ d.ageDays }} 天前）</template>
          </a-tag>
        </div>

        <a-collapse v-if="snap.rationale.length" ghost class="mt-2">
          <a-collapse-panel key="why" header="这些默认值是怎么定的">
            <ul class="text-xs text-slate-500 space-y-1 pl-4">
              <li v-for="(r, i) in snap.rationale" :key="i">{{ r }}</li>
            </ul>
          </a-collapse-panel>
        </a-collapse>
      </template>
    </a-spin>
  </a-card>
</template>

<script setup lang="ts">
// 倍率自动重测监控卡（2026-12-24，P1-2 / issue #32）
//
// 放在「倍率账本」页而不是「运维告警」页：这一页回答的是同一个问题的两半
// ——账本给「已经涨了多少」，本卡给「要不要自动继续盯」。分两页会让人在
// 告警页找一个花钱的开关。
//
// 三条来自本仓纪律的约束：
//   1. **花钱动作显式确认**：「立即重测」走 a-popconfirm，且说明里给出本轮
//      上界与今日余量——不是「确认执行」这种不含代价的空话。
//   2. **保存配置 ≠ 授权跑一轮**（后端 schedule({catchup:false}) 同口径）。
//   3. 数字一律现读自接口，前端不存第二份阈值——`rateDriftPct` 的单一来源是
//      alerts 配置，这里只显示它、不复制它。
import { errText } from '@/utils/errText'
import { computed, onMounted, reactive, ref } from 'vue'
import { App } from '@/components/antd'
import { rateMonitorApi } from '@/api/points'
import type { RateMonitorSnapshot } from '@/api/points'
import { fmtTime } from '@/utils/format'
import { isAdmin } from '@/stores/auth'
import { quietError, clearQuietError } from '@/utils/quietToast'

const { message } = App.useApp()

const DUE_TEXT: Record<string, string> = {
  never_measured: '没测过',
  stale: '已过期',
  no_timestamp: '缺测量时刻',
  interval_elapsed: '超过重测周期',
  fresh: '仍新鲜（跳过，省积分）',
  read_failed: '读取失败',
}

const loading = ref(false)
const saving = ref(false)
const running = ref(false)
const loadErr = ref('')
const snap = ref<RateMonitorSnapshot | null>(null)

/** 表单只持有「用户改过的」字段；未动的字段提交时不带（后端按 undefined 跳过） */
const form = reactive<{
  enabled?: boolean
  intervalDays?: number
  hour?: number
  minute?: number
  dailyPerAccountCap?: number
  maxModelsPerRound?: number
}>({})
const modelsText = ref('')

const dirty = computed(() => Object.keys(form).length > 0 || modelsText.value !== '')

function fill(s: RateMonitorSnapshot) {
  // 表单初值一律留空 = 「跟随后端」，避免前端把默认值显示成「已保存的值」
  for (const k of ['enabled', 'intervalDays', 'hour', 'minute', 'dailyPerAccountCap', 'maxModelsPerRound'] as const) {
    delete form[k]
  }
  form.enabled = s.enabled
  modelsText.value = ''
}

async function load() {
  loading.value = true
  try {
    const { data } = await rateMonitorApi.get()
    snap.value = data
    loadErr.value = ''
    fill(data)
    clearQuietError('rate-monitor')
  } catch (e) {
    loadErr.value = `读取倍率监控状态失败：${errText(e)}`
    quietError(message.error, 'rate-monitor', '倍率监控读取失败，详情见卡片横幅')
  } finally {
    loading.value = false
  }
}

async function save() {
  if (saving.value) return
  const patch: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(form)) if (v !== undefined && v !== null) patch[k] = v
  const list = modelsText.value.split(',').map((x) => x.trim()).filter(Boolean)
  if (list.length) patch.models = list
  if (!Object.keys(patch).length) { message.info('没有需要保存的改动'); return }
  saving.value = true
  try {
    const { data } = await rateMonitorApi.save(patch as never)
    snap.value = data
    fill(data)
    message.success(
      (patch.enabled === true ? '已开启自动重测（不会立刻跑一轮）' : '监控配置已保存')
      + (data.schedule_active ? '，排程已生效' : '，排程未激活'),
    )
  } catch (e) {
    // 400 的 reason 必须可见：后端是 all-or-nothing 校验，失败意味着整份没写
    message.error(`保存失败（配置未改动）：${errText(e)}`, 8)
  } finally {
    saving.value = false
  }
}

async function runNow() {
  // 防重入：两轮并发 = 同一账号双份计费（后端 state.running 同样挡，
  // 但界面上挡不住会让用户连点）
  if (running.value) return
  running.value = true
  try {
    const { data } = await rateMonitorApi.run()
    const gate = (data as { gate?: string }).gate
    const attempted = (data as { attempted?: number }).attempted ?? 0
    const measured = (data as { measured?: number }).measured ?? 0
    const capped = (data as { capped?: number }).capped ?? 0
    if (gate) message.warning(`本轮未发起外呼：${gate}`, 8)
    else message.success(`已跑一轮：试 ${attempted} 个、成功 ${measured} 个、触顶跳过 ${capped} 个`, 8)
    await load()
  } catch (e) {
    message.error(`重测失败：${errText(e)}`, 8)
  } finally {
    running.value = false
  }
}

onMounted(load)

defineExpose({ reload: load, dirty })
</script>

<style scoped>
.section-title {
  font-weight: 600;
}
.field-line {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pipe-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
</style>
