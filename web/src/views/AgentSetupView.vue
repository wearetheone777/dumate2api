<template>
  <div class="page">
    <PageHeader
      title="接入配置"
      sub="一键把本机 Claude Code / Codex CLI 指向本网关（写前自动备份，可一键还原）"
    />

    <a-alert type="info" show-icon>
      <template #message>
        网关地址 <span class="font-mono">{{ gateway || '—' }}</span>
      </template>
      <template #description>
        写入的是本机文件：Claude Code 的 <span class="font-mono">~/.claude/settings.json</span>
        （只合并 env 里本网关的键，permissions / hooks 等其他键原样保留）；
        Codex CLI 的 <span class="font-mono">~/.codex/config.toml</span>
        （只动托管键与托管 provider 表，用户自己的配置不重排）。
        每次写入前自动备份到 <span class="font-mono">data/agent-setup/</span>，可随时还原。
        cc-switch 请用它自己的入口（API Key 页「配置到 cc-switch」）。
      </template>
    </a-alert>

    <a-card :bordered="false">
      <div class="card-head-row">
        <div>
          <span class="section-title">本机客户端</span>
          <span class="hint-text ml-2">按本机当前配置实时探测</span>
        </div>
        <a-button size="small" :loading="loading" @click="load">刷新</a-button>
      </div>

      <a-spin :spinning="loading">
        <div v-for="c in clients" :key="c.id" class="setup-row">
          <div class="setup-main">
            <div class="setup-name">
              {{ c.name }}
              <a-tag :color="c.configured ? 'green' : c.configExists ? 'orange' : 'default'">
                {{ c.configured ? '已指向本网关' : c.configExists ? '已存在但未配置' : '未配置' }}
              </a-tag>
            </div>
            <div class="text-xs text-slate-400 font-mono break-all">{{ c.configPath }}</div>
            <div class="text-xs text-slate-500 mt-1">{{ c.detail }}</div>
          </div>
          <a-space v-if="c.id !== 'cc-switch'">
            <a-button type="primary" size="small" :disabled="!isAdmin" @click="openApply(c)">
              写入配置
            </a-button>
            <a-popconfirm
              title="用最近一份备份覆盖当前配置？当前态会先留一份档"
              ok-text="还原"
              cancel-text="取消"
              @confirm="doRestore(c)"
            >
              <a-button size="small" danger :loading="restoringId === c.id" :disabled="!isAdmin || !!restoringId">还原</a-button>
            </a-popconfirm>
          </a-space>
        </div>
        <div v-if="loadErr" class="hint-text" style="color: var(--lab-danger)">读取失败：{{ loadErr }}（可点右上角刷新重试）</div>
        <div v-else-if="!clients.length && !loading" class="hint-text">没有探测到任何客户端</div>
      </a-spin>
    </a-card>

    <!-- 最近一次写入的结果：备份路径、模型、推导出的上下文与上限。
         放页面上而不是弹窗——这些值是「依据」，用户会想边看边核对 -->
    <a-card v-if="lastResult" :bordered="false" title="最近一次写入">
      <a-alert v-if="lastResultStale" type="warning" show-icon class="mb-3" :message="lastResultStale" />
      <a-descriptions :column="2" size="small" bordered>
        <a-descriptions-item label="客户端">{{ lastResult.client }}</a-descriptions-item>
        <a-descriptions-item label="通道">{{ lastResult.channel }}</a-descriptions-item>
        <a-descriptions-item label="配置文件" :span="2">
          <span class="font-mono text-xs break-all">{{ lastResult.configPath }}</span>
        </a-descriptions-item>
        <a-descriptions-item label="备份文件" :span="2">
          <span v-if="lastResult.backup" class="font-mono text-xs break-all">{{ lastResult.backup }}</span>
          <span v-else class="text-slate-400">原文件不存在，无需备份</span>
        </a-descriptions-item>
        <a-descriptions-item label="默认模型">{{ lastResult.model || '—' }}</a-descriptions-item>
        <a-descriptions-item label="上下文窗口">
          {{ fmtInt(lastResult.derived?.context_window) }}
        </a-descriptions-item>
        <a-descriptions-item label="压缩线">
          {{ fmtInt(lastResult.derived?.compact_limit) }}
        </a-descriptions-item>
        <a-descriptions-item label="输出上限">
          {{ fmtInt(lastResult.derived?.max_output) }}
        </a-descriptions-item>
      </a-descriptions>
      <div class="text-xs text-slate-500 mt-2">{{ lastResult.note }}</div>
      <div v-if="lastResult.accountNote" class="text-xs text-slate-500 mt-1">
        {{ lastResult.accountNote }}
      </div>
      <div v-for="(n, i) in lastResult.derived?.notes || []" :key="i" class="text-xs text-amber-500 mt-1">
        {{ n }}
      </div>
    </a-card>

    <a-modal
      v-model:open="dlgOpen"
      :title="`写入 ${dlgClient?.name || ''} 配置`"
      :confirm-loading="saving"
      ok-text="写入"
      cancel-text="取消"
      @ok="doApply"
    >
      <a-form layout="vertical">
        <a-form-item label="通道">
          <a-select v-model:value="form.channel" aria-label="通道" :options="channelOptions" />
          <div class="text-xs text-slate-500 mt-1">
            档位模型按该通道的模型表自动推导（有倍率的按倍率升序取前 3 档）。
            当前账号不可用时会在写入时报错，不会写入空配置。
          </div>
        </a-form-item>
        <a-form-item label="API Key">
          <a-select
            v-model:value="form.keyId"
            aria-label="API Key"
            :options="keyOptions"
            allow-clear
            placeholder="从已登记的 Key 里选一把"
            @change="onPickKey"
          />
          <a-input
            v-model:value="form.token"
            aria-label="API Key Token"
            class="mt-2"
            placeholder="或直接填入 token"
          />
          <div class="text-xs text-slate-500 mt-1">
            网关鉴权已强制开启，<span class="font-medium">留空会写入 nokey 占位，该客户端请求将被 401 拒绝</span>。
            只有明文已保存的 Key 能在这里选到。
          </div>
          <!-- 首次使用引导：下拉为空既可能是「还没有 Key」，也可能是
               旧 Key 明文未存。不说明的话用户会以为下拉坏了。 -->
          <div v-if="keysLoaded && keyLoadErr" class="text-xs text-red-500 mt-1">
            Key 列表读取失败（{{ keyLoadErr }}）——可直接在上面的输入框手填 token，或刷新页面重试。
          </div>
          <div v-else-if="keysLoaded && !keyOptions.length" class="text-xs text-amber-600 mt-1">
            还没有可选的 Key（明文未存的老 Key 不会出现在这里）——先到「API Key」页签新建一把，或直接在上面的输入框手填 token。
          </div>
        </a-form-item>
      </a-form>
      <!-- 写入前预览（P2-10）：这套东西直接改本机配置文件，合并规则（深合并 /
           受管块替换）对用户不透明——先看清楚会变成什么，再点写入。
           预览与写入走同一个 buildNext，所以不可能出现「预览说没问题、写进去不是那样」。 -->
      <div class="mt-1 flex items-center gap-2">
        <a-button size="small" class="ghost-btn" :loading="previewing" @click="doPreview">
          {{ preview ? '重新预览' : '预览将写入的差异' }}
        </a-button>
        <span v-if="preview" class="text-xs" :class="preview.changed ? 'text-orange-600' : 'text-slate-400'">
          {{ preview.changed
            ? `将改动 +${preview.stats.added} / −${preview.stats.removed} 行（当前 ${preview.exists ? '已存在' : '不存在'}）`
            : '内容已一致：写入不会改动任何字节（幂等）' }}
        </span>
      </div>
      <div v-if="previewError" class="text-xs text-red-500 mt-1">{{ previewError }}</div>
      <div v-if="previewStale" class="text-xs text-amber-600 mt-1">{{ previewStale }}</div>
      <a-alert v-if="preview?.note" type="info" show-icon class="mt-2" :message="preview.note" />
      <div v-if="preview && preview.ops.length" class="diff-box mt-2">
        <div
          v-for="(op, i) in preview.ops"
          :key="i"
          class="diff-line"
          :class="op.t === '+' ? 'diff-add' : (op.t === '-' ? 'diff-del' : 'diff-ctx')"
        >
          <span class="diff-ln">{{ op.t === '+' ? op.b : op.a }}</span>
          <span class="diff-sign">{{ op.t }}</span>
          <span class="diff-txt">{{ op.text }}</span>
        </div>
      </div>
      <div v-if="preview?.truncated" class="text-xs text-amber-600 mt-1">
        文件行数过多，只给统计不列明细（{{ preview.stats.lines }} 行）
      </div>
      <div v-if="preview" class="text-xs text-slate-400 mt-1">
        预览里的密钥已打码（••••后四位）；写入用的是你填的那个值。
      </div>

      <a-alert v-if="applyError" type="error" show-icon class="mt-2" :message="applyError" />
    </a-modal>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref, watch } from 'vue'
import { App as AntApp } from '@/components/antd'
import PageHeader from '@/components/PageHeader.vue'
import client from '@/api/client'
import { agentSetupApi, type SetupApplyResult, type SetupClient, type SetupPreviewResult } from '@/api/agentsetup'
import { isAdmin } from '@/stores/auth'
import { fmtInt } from '@/utils/format'
import { errText } from '@/utils/errText'

const { message } = AntApp.useApp()

const loading = ref(false)
// 客户端探测失败横幅：失败与「真没装」必须分开
const loadErr = ref('')
const loaded = ref(false)
const clients = ref<SetupClient[]>([])
const gateway = ref('')

const dlgOpen = ref(false)
const dlgClient = ref<SetupClient | null>(null)
const saving = ref(false)
// 还原在途的客户端 id：写操作，防重复触发（还原会覆盖本机配置）
const restoringId = ref('')
const applyError = ref('')
// 写入前预览（P2-10）
const preview = ref<SetupPreviewResult | null>(null)
const previewing = ref(false)
const previewError = ref('')
// 参数变化后旧预览失效的说明：预览说「幂等」、随后换 Key 直接写入别的内容，
// 是这套「预览=写入」不变量最容易破的地方
const previewStale = ref('')
const lastResult = ref<SetupApplyResult | null>(null)
// 写入失败后，下方「最近一次写入」只剩历史价值——明确标出来防误读
const lastResultStale = ref('')

const form = reactive({
  channel: 'dumate',
  keyId: undefined as number | undefined,
  token: '',
})

// 预览在途时改通道/换 Key：预览的响应属于旧参数，晚到不能冒充
// 「当前参数的 diff」。seq 让在途响应直接作废，弹窗重开/换客户端同因。
let previewSeq = 0

// 通道或 token 变了，旧预览就不再是「将写入的内容」——清掉并说明，
// 避免用户对着旧的「内容已一致」确认一个会改文件的写入。
watch([() => form.channel, () => form.token], () => {
  if (previewing.value) {
    previewSeq++
    previewing.value = false
  }
  if (!preview.value && !previewError.value) return
  preview.value = null
  previewError.value = ''
  previewStale.value = '通道或 Key 已变更——刚才的预览已作废，请重新预览后再写入。'
})

// 与后端 apply 的通道白名单一致（通道 id 单一来源在 src/channels.js）
const channelOptions = [
  { label: '百度搭子', value: 'dumate' },
  { label: '千问办公', value: 'qwenwork' },
  { label: 'TRAE Work', value: 'traework' },
  { label: 'Qoder', value: 'qoder' },
  { label: 'WorkBuddy', value: 'workbuddy' },
]

const keyOptions = ref<Array<{ label: string; value: number }>>([])
// 「Key 是否已经查过」：空下拉既可能是加载中、读取失败，也可能是真没有——
// 只有加载完成后才提示，失败与「还没有」分开说
const keysLoaded = ref(false)
const keyLoadErr = ref('')
const keyPlain = new Map<number, string>()

function onPickKey(v: number | undefined) {
  if (v == null) return
  form.token = keyPlain.get(v) || ''
}

async function load() {
  loading.value = true
  try {
    const { data } = await agentSetupApi.clients()
    clients.value = data.clients || []
    gateway.value = data.gateway || ''
    loadErr.value = ''
    loaded.value = true
  } catch (e: any) {
    // 横幅常驻 + toast 一次性：只 toast 的话刷新后失败面消失，
    // 「没有探测到任何客户端」会被读成真没装
    loadErr.value = errText(e, '读取客户端状态失败')
    message.error(loadErr.value)
  } finally {
    loading.value = false
  }
}

async function loadKeys() {
  try {
    const { data } = await client.get('/keys')
    const list = (data.keys || []) as Array<{ id: number; name: string; plain: string | null }>
    keyOptions.value = list
      .filter((k) => k.plain)
      .map((k) => ({ label: k.name, value: k.id }))
    keyPlain.clear()
    for (const k of list) if (k.plain) keyPlain.set(k.id, k.plain)
    keyLoadErr.value = ''
  } catch (e: any) {
    // Key 列表拉不到不影响手填 token，但空下拉不能冒充「还没有 Key」
    keyLoadErr.value = errText(e, '读取 Key 列表失败')
  } finally {
    keysLoaded.value = true
  }
}

function openApply(c: SetupClient) {
  if (!isAdmin.value) return
  dlgClient.value = c
  applyError.value = ''
  // 换了客户端/重开弹窗，在途的旧预览作废
  previewSeq++
  previewing.value = false
  // 换了客户端，旧预览作废（别让上一份 diff 被当成这一份的真相）；
  // 「预览已作废」的提示是针对上一次那一份的，新弹窗没有预览，不该挂着
  preview.value = null
  previewError.value = ''
  previewStale.value = ''
  // 默认用已有明文 Key 的第一把：鉴权强制后 nokey 必 401，默认值就该是能用的
  const first = keyOptions.value[0]
  form.keyId = first ? first.value : undefined
  form.token = first ? keyPlain.get(first.value) || '' : ''
  dlgOpen.value = true
}

/** 只算差异、不写文件；与 apply 同一份后端计算 */
async function doPreview() {
  if (!isAdmin.value || previewing.value) return
  if (!dlgClient.value) return
  const seq = ++previewSeq
  const clientId = dlgClient.value.id
  const channel = form.channel
  const token = form.token.trim()
  previewing.value = true
  previewError.value = ''
  previewStale.value = ''
  const changed = () => !dlgOpen.value || dlgClient.value?.id !== clientId
    || channel !== form.channel || token !== form.token.trim()
  try {
    const { data } = await agentSetupApi.preview({ client: clientId, channel, token })
    if (seq !== previewSeq) return
    if (changed()) {
      preview.value = null
      previewStale.value = '通道或 Key 已变更——刚才的预览已作废，请重新预览后再写入。'
      return
    }
    preview.value = data
    if (!data.ok) previewError.value = data.error || '预览失败'
  } catch (e: any) {
    if (seq !== previewSeq) return
    preview.value = null
    if (changed()) {
      previewStale.value = '通道或 Key 已变更——刚才的预览已作废，请重新预览后再写入。'
      return
    }
    previewError.value = errText(e, '预览失败')
  } finally {
    // 旧请求的 finally 不能把新请求的 spinner 关掉
    if (seq === previewSeq) previewing.value = false
  }
}

async function doApply() {
  if (!isAdmin.value || saving.value) return
  if (!dlgClient.value) return
  applyError.value = ''
  // 参数变了，之前的预览就不再是「将写入的内容」
  preview.value = null
  saving.value = true
  try {
    const { data } = await agentSetupApi.apply({
      client: dlgClient.value.id,
      channel: form.channel,
      token: form.token.trim(),
    })
    lastResult.value = data
    lastResultStale.value = ''
    message.success(`${dlgClient.value.name} 配置已写入`)
    dlgOpen.value = false
    await load()
  } catch (e: any) {
    applyError.value = errText(e, '写入失败')
    // 写入失败时旧 lastResult 仍完整显示，会被当成刚才成功的结果
    lastResultStale.value = `刚才写入失败：${applyError.value}——以下是上次成功写入的记录，不是本次结果`
  } finally {
    saving.value = false
  }
}

async function doRestore(c: SetupClient) {
  if (!isAdmin.value || restoringId.value) return
  restoringId.value = c.id
  try {
    const { data } = await agentSetupApi.restore(c.id)
    message.success(`${c.name} 已还原（来源：${data.restoredFrom}）`)
    await load()
  } catch (e: any) {
    message.error(errText(e, '还原失败'))
  } finally {
    restoringId.value = ''
  }
}

// 上下文窗口这类大数不加分隔符会读错（CcSwitchDialog 同款教训：256000 → 2560）

onMounted(async () => {
  await Promise.all([load(), loadKeys()])
})
</script>

<style scoped>
/* 差异视图：等宽、可滚动、行号在左。加 +/− 前缀而不是只靠颜色——
   颜色在深色主题/色觉差异下都可能失效，符号不会。 */
.diff-box {
  max-height: 320px;
  overflow: auto;
  border: 1px solid var(--lab-border-strong);
  border-radius: var(--lab-radius-xs);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  line-height: 1.55;
  background: var(--lab-surface-2);
}
.diff-line { display: flex; gap: 6px; padding: 0 8px; white-space: pre; }
/* 增删行底色走语义变量：深浅色各自有对应的 --lab-ok-dim / --lab-danger-dim，
   不随主题失明。+/− 符号是主判据，底色只是辅助 */
.diff-add { background: var(--lab-ok-dim); }
.diff-del { background: var(--lab-danger-dim); }
.diff-ctx { color: var(--lab-text-mute); }
.diff-ln { width: 34px; text-align: right; color: var(--lab-text-mute); flex: none; }
.diff-sign { width: 10px; flex: none; }
/* flex 子项默认 min-width:auto —— 不写它就不肯收缩到容器宽度以下，
   text-overflow:ellipsis 直接失效（长行不截断而是把盒子撑宽）。 */
.diff-txt { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.setup-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 0;
  border-bottom: 1px solid var(--lab-border);
}
.setup-row:last-child {
  border-bottom: none;
}
.setup-main {
  min-width: 0;
}
.setup-name {
  font-size: 14px;
  font-weight: 600;
  margin-bottom: 4px;
}
</style>
