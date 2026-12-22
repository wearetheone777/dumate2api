<template>
  <div class="page">
    <PageHeader title="备份与还原" sub="表驱动：勾选分区导出 / 预览合并零写盘 / 确认后落盘 — 覆盖全部通道的账号与配置">
      <template #actions>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="loadAll">刷新</a-button>
        <a-button v-if="isAdmin" type="primary" size="small" :disabled="!selected.size" @click="openExportConfirm">导出选中</a-button>
        <TableDensitySwitch />
</template>
    </PageHeader>

    <a-alert type="info" show-icon>
      <template #message>导出默认脱敏 · 预览零写盘 · 导入按策略合并</template>
      <template #description>
        <div>
          账号分区的 token/cookie 默认<b>剥掉</b>（分区标 redacted）；API Key、管理账户这类
          <b>敏感分区</b>不勾「含凭据」直接拒绝导出，勾了还要过一次确认框——明文出网是显式动作。
        </div>
        <div class="mt-1">
          导入先「预览合并」（纯内存、不碰盘），看清 added / overwritten / skipped 再执行；
          策略：保留本地（默认）/ 覆盖本地 / 保留两者。脱敏备份<b>覆盖</b>本地账号时会保留本地凭据字段——
          「备份没带凭据」不等于「账号没有凭据」。
        </div>
      </template>
    </a-alert>

    <a-alert v-if="!isAdmin" type="warning" show-icon
      message="当前为只读（viewer）角色"
      description="导出、预览合并与导入都是 POST（服务端会拒绝 viewer）；分区与数量仍可查看。" />

    <a-alert v-if="err" type="warning" show-icon :message="err" />

    <!-- ========= 分区表 ========= -->
    <a-card :bordered="false" title="分区">
      <template #extra>
        <a-button v-if="isAdmin" size="small" class="ghost-btn" @click="toggleAll">{{ allSelected ? '全不选' : '全选' }}</a-button>
      </template>
      <a-table
        :data-source="rows"
        :columns="cols"
        :loading="loading"
        row-key="id"
        :size="tableSize()"
        :pagination="false"
        :scroll="{ x: 700 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'pick'">
            <a-checkbox
              :aria-label="`选择 ${record.label || record.id}`"
              :checked="selected.has(record.id)"
              :disabled="!isAdmin"
              @change="(e: any) => togglePick(record.id, e.target.checked)"
            />
          </template>
          <template v-else-if="column.key === 'label'">
            <span>{{ record.label }}</span>
            <a-tag v-if="record.sensitive" color="red" style="margin-left: 6px">敏感</a-tag>
            <!-- 标签只为区分账号/对象分区；label 已以「账号」结尾时不再叠一个（否则「WorkBuddy 账号账号」） -->
            <a-tag v-else-if="record.kind === 'accounts' && !String(record.label || '').includes('账号')" style="margin-left: 6px">账号</a-tag>
          </template>
          <template v-else-if="column.key === 'count'">
            <template v-if="record.exists">
              <span class="num">{{ record.count }}</span>
              <span class="text-xs text-slate-400">{{ record.kind === 'accounts' ? ' 条记录' : ' 个键' }}</span>
            </template>
            <span v-else class="text-xs text-slate-400">文件不存在（尚未写入）</span>
          </template>
          <template v-else-if="column.key === 'updatedAt'">
            <span class="num">{{ record.updatedAt ? timeText(record.updatedAt) : '—' }}</span>
          </template>
        </template>
      </a-table>
    </a-card>

    <!-- ========= 导入 ========= -->
    <a-card :bordered="false" title="导入（还原 / 迁移）">
      <div class="space-y-3" style="max-width: 760px">
        <label class="field-line">
          <span class="text-xs text-slate-400">备份文件（dumate2api-backup 信封 JSON）</span>
          <input type="file" accept=".json,application/json" aria-label="备份文件" :disabled="!isAdmin" @change="onFile" />
          <div v-if="envelope" class="text-xs text-slate-400 mt-1">
            已加载：{{ Object.keys(envelope.sections).length }} 个分区 ·
            生成于 {{ timeText(envelope.generatedAt) }} ·
            {{ envelope.includeCredentials ? '含凭据（明文）' : '脱敏' }}
          </div>
        </label>

        <div class="field-line">
          <span class="text-xs text-slate-400">冲突策略（同一分区里已存在的记录/键怎么处置）</span>
          <a-radio-group v-model:value="policy" :disabled="!isAdmin">
            <a-radio value="keepLocal">保留本地（默认、最安全）</a-radio>
            <a-radio value="overwrite">覆盖本地（备份里的值赢了）</a-radio>
            <a-radio value="keepBoth">保留两者（仅列表类分区追加分身；对象类分区按保留本地处理）</a-radio>
          </a-radio-group>
          <span class="text-xs text-slate-400">改策略会让已有预览失效，需要重新预览后再执行。</span>
        </div>

        <a-space v-if="isAdmin">
          <a-button size="small" :disabled="!envelope" :loading="previewing" @click="doPreview">预览合并</a-button>
          <a-button
            size="small" type="primary"
            :disabled="!previewResult" :loading="importing"
            @click="importOpen = true"
          >执行导入</a-button>
        </a-space>
        <div v-if="previewStale" class="text-xs text-amber-600">{{ previewStale }}</div>
        <div class="text-xs text-slate-400">预览是纯内存计算、不碰任何文件；执行导入才落盘。</div>

        <a-alert v-if="ignored.length" type="warning" show-icon class="mt-2"
          :message="`备份里有 ${ignored.length} 个本版本不认识的分区已跳过：${ignored.join(', ')}`" />

        <!-- 预览/导入结果共用一张表 -->
        <a-table
          v-if="resultRows.length"
          :data-source="resultRows"
          :columns="resultCols"
          row-key="id"
          :size="tableSize()"
          :pagination="false"
          :scroll="{ x: 760 }"
          class="mt-2"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'id'">
              <span class="mono">{{ record.id }}</span>
            </template>
            <!-- 700 档浅色可读；深色由 style.css 的 html.dark 重映射回 400 档提亮 -->
            <template v-else-if="column.key === 'added'"><span class="num" :class="record.added ? 'text-emerald-700' : ''">{{ record.added }}</span></template>
            <template v-else-if="column.key === 'overwritten'"><span class="num" :class="record.overwritten ? 'text-amber-700' : ''">{{ record.overwritten }}</span></template>
            <template v-else-if="column.key === 'skipped'"><span class="num">{{ record.skipped }}</span></template>
            <template v-else-if="column.key === 'conflicts'">
              <span class="num">{{ record.conflicts }}</span>
              <a-tooltip v-if="record.conflictKeys?.length" :title="record.conflictKeys.join(', ')" :overlay-style="{ maxWidth: '520px' }">
                <span class="text-xs text-slate-400 cursor-help" tabindex="0" role="button"
                  :aria-label="`查看全部 ${record.conflictKeys.length} 个冲突键`">
                  {{ record.conflictKeys.slice(0, 6).join(', ') }}<template v-if="record.conflictKeys.length > 6"> … 共 {{ record.conflictKeys.length }} 个，悬浮查看全部</template>
                </span>
              </a-tooltip>
            </template>
            <template v-else-if="column.key === 'error'">
              <LongErrorCell v-if="record.error" :message="String(record.error)" :limit="60" />
            </template>
          </template>
        </a-table>
        <div v-if="lastAction" class="text-xs mt-2"
          :class="lastAction.includes('失败') ? 'text-red-600' : 'text-emerald-600'">{{ lastAction }}</div>
      </div>
    </a-card>

    <!-- ========= 导出确认弹窗（含凭据时） ========= -->
    <a-modal
      v-model:open="exportOpen"
      title="确认导出"
      :confirm-loading="exporting"
      @ok="doExport"
      ok-text="确认导出"
      cancel-text="取消"
    >
      <div v-if="sensitivePicked.length" class="space-y-2">
        <a-alert type="error" show-icon
          message="选中了敏感分区：明文凭据将写入导出文件" />
        <div>
          敏感分区：<a-tag v-for="s in sensitivePicked" :key="s" color="red" class="mono">{{ s }}</a-tag>
        </div>
        <div class="text-xs text-slate-400">
          导出文件会包含 API Key 明文 / 口令哈希。请存放到可信位置；分享或上传前务必再想一次。
        </div>
      </div>
      <div v-else>
        将导出 {{ selected.size }} 个分区（脱敏，不含 token/cookie）。文件落在本机下载目录，不经过任何外部服务。
      </div>
    </a-modal>

    <!-- ========= 执行导入确认弹窗 ========= -->
    <a-modal
      v-model:open="importOpen"
      title="确认导入"
      :confirm-loading="importing"
      @ok="doImport"
      ok-text="确认写入"
      cancel-text="取消"
    >
      <div class="space-y-2">
        <div>
          策略 <b>{{ policyLabel }}</b>，预览计数：
          <span class="num">新增 {{ totalOf('added') }}</span> ·
          <span class="num">覆盖 {{ totalOf('overwritten') }}</span> ·
          <span class="num">跳过 {{ totalOf('skipped') }}</span>
        </div>
        <a-alert
          v-if="totalOf('overwritten') > 0"
          type="warning" show-icon
          message="有覆盖：本地将被备份里的值替换（脱敏账号分区的凭据字段除外——会保留本地凭据）"
        />
        <div class="text-xs text-slate-400">写入是逐分区原子落盘；账户/账号数据请确认已有一份导出再继续。</div>
      </div>
    </a-modal>
  </div>
</template>

<script setup lang="ts">
// 备份与还原页（批次十五）：分区勾选导出 + 文件导入预览/执行。
// 后端 /api/admin/backup（批次十四）——导出勾选与导入合并读同一张 SECTION_TABLE，
// 本页不维护任何分区清单副本，一切以 GET /sections 返回为准。
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import { computed, onMounted, ref, watch } from 'vue'
import { App } from '@/components/antd'
import { errText } from '@/utils/errText'

const { message } = App.useApp()
import PageHeader from '@/components/PageHeader.vue'
import LongErrorCell from '@/components/LongErrorCell.vue'
import { backupApi, type BackupSectionRow, type BackupEnvelope, type BackupSectionResult } from '@/api/backup'
import { fmtTime } from '@/utils/format'
import { isAdmin } from '@/stores/auth'

const loading = ref(false)
const err = ref('')
const rows = ref<BackupSectionRow[]>([])
const selected = ref(new Set<string>())

const cols = [
  { key: 'pick', title: '', width: 40 },
  { key: 'label', title: '分区' },
  { key: 'count', title: '现状', width: 220 },
  { key: 'updatedAt', title: '最后写入', width: 170 },
]

const resultCols = [
  { key: 'id', title: '分区' },
  { key: 'added', title: '新增', width: 70 },
  { key: 'overwritten', title: '覆盖', width: 70 },
  { key: 'skipped', title: '跳过', width: 70 },
  { key: 'conflicts', title: '命中', width: 200 },
  { key: 'error', title: '', width: 200 },
]

function timeText(v: number | string): string {
  const d = typeof v === 'number' ? new Date(v) : new Date(String(v))
  return Number.isNaN(d.getTime()) ? String(v) : fmtTime(d.getTime())
}

// 竞态守卫：刷新与导入后的重读并发在途，慢的旧响应会把导入后的分区表
// 覆盖回导入前的快照，让导入成功的消息与表对不上
let loadAllSeq = 0
async function loadAll() {
  const seq = ++loadAllSeq
  loading.value = true
  err.value = ''
  try {
    const { data } = await backupApi.sections()
    if (seq !== loadAllSeq) return
    rows.value = data.sections || []
    // 已选里被后端移除的分区顺手清掉
    const ids = new Set(rows.value.map((r) => r.id))
    selected.value = new Set([...selected.value].filter((id) => ids.has(id)))
  } catch (e: any) {
    if (seq !== loadAllSeq) return // 旧请求的慢失败不能盖到新结果的横幅上
    err.value = errText(e, '加载失败')
  } finally {
    if (seq === loadAllSeq) loading.value = false
  }
}

function togglePick(id: string, on: boolean) {
  if (!isAdmin.value) return
  const next = new Set(selected.value)
  if (on) next.add(id)
  else next.delete(id)
  selected.value = next
}

const allSelected = computed(() => rows.value.length > 0 && selected.value.size === rows.value.length)
function toggleAll() {
  if (!isAdmin.value) return
  selected.value = allSelected.value ? new Set() : new Set(rows.value.map((r) => r.id))
}

// ---- 导出 ----
const exportOpen = ref(false)
const exporting = ref(false)
const sensitivePicked = computed(() =>
  rows.value.filter((r) => selected.value.has(r.id) && r.sensitive).map((r) => r.id),
)

function openExportConfirm() {
  if (!isAdmin.value) return
  if (!selected.value.size) {
    message.warning('先勾选要导出的分区')
    return
  }
  exportOpen.value = true
}

async function doExport() {
  if (!isAdmin.value) return
  if (exporting.value) return
  exporting.value = true
  try {
    const includeCreds = sensitivePicked.value.length > 0
    const { data } = await backupApi.exportBackup([...selected.value], includeCreds, includeCreds)
    downloadEnvelope(data.envelope)
    exportOpen.value = false
    message.success(`已导出 ${selected.value.size} 个分区${includeCreds ? '（含凭据）' : '（脱敏）'}`)
  } catch (e: any) {
    message.error(errText(e, '导出失败'))
  } finally {
    exporting.value = false
  }
}

function downloadEnvelope(envelope: BackupEnvelope) {
  const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  const day = new Date().toISOString().slice(0, 10)
  a.href = url
  a.download = `dumate2api-backup-${day}.json`
  a.click()
  URL.revokeObjectURL(url)
}

// ---- 导入 ----
const envelope = ref<BackupEnvelope | null>(null)
const policy = ref<'keepLocal' | 'overwrite' | 'keepBoth'>('keepLocal')
const previewing = ref(false)
const importing = ref(false)
const previewResult = ref<Record<string, BackupSectionResult> | null>(null)
// 已执行导入的结果（与「预览」分开）：导入后 previewResult 置空、执行按钮
// 禁用，避免把上次执行结果当预览计数再次导入（keepBoth 会重复追加账号）。
const lastImport = ref<Record<string, BackupSectionResult> | null>(null)
const ignored = ref<string[]>([])
const importOpen = ref(false)
const lastAction = ref('')
// 预览是在某个冲突策略下算出来的；策略改了还沿用旧计数就成了
// 「按 A 策略预览、按 B 策略写入」——确认框里的新增/覆盖/跳过全是假的。
const previewStale = ref('')
watch(policy, () => {
  if (!previewResult.value) return
  previewResult.value = null
  lastAction.value = ''
  previewStale.value = '冲突策略已更改——刚才的预览计数已作废，请重新「预览合并」再执行导入。'
})

const policyLabel = computed(() =>
  policy.value === 'overwrite' ? '覆盖本地' : policy.value === 'keepBoth' ? '保留两者' : '保留本地',
)

let fileSeq = 0
function onFile(ev: Event) {
  if (!isAdmin.value) return
  const input = ev.target as HTMLInputElement
  const file = input.files && input.files[0]
  if (!file) return
  // 快速连选两个文件时 FileReader 的 onload 完成顺序不确定，后完成的会覆盖
  // envelope——可能界面显示 B 的文件、实际加载的是 A。领号判废，只认最后一次
  const seq = ++fileSeq
  const reader = new FileReader()
  reader.onload = () => {
    if (seq !== fileSeq) return // 已被更新的选文件顶掉，这份结果作废
    try {
      const parsed = JSON.parse(String(reader.result))
      if (parsed?.format !== 'dumate2api-backup' || parsed?.version !== 1) {
        message.error('不是 dumate2api-backup 信封（format/version 不对）')
        return
      }
      envelope.value = parsed
      previewResult.value = null
      lastImport.value = null
      ignored.value = []
      lastAction.value = ''
      previewStale.value = ''
      message.success('备份文件已加载，先预览合并')
    } catch {
      message.error('文件不是合法 JSON')
    }
    input.value = '' // 允许重选同一文件
  }
  reader.readAsText(file)
}

const resultRows = computed(() => {
  // 预览优先；导入后 previewResult 已按设计清空，表格继续展示本次执行结果
  const res = previewResult.value || lastImport.value
  if (!res) return []
  return Object.entries(res).map(([id, r]) => ({ id, ...r }))
})

function totalOf(key: 'added' | 'overwritten' | 'skipped'): number {
  return resultRows.value.reduce((sum, r) => sum + (Number(r[key]) || 0), 0)
}

async function doPreview() {
  if (!isAdmin.value) return
  if (previewing.value) return
  if (!envelope.value) return
  previewing.value = true
  lastAction.value = ''
  previewStale.value = ''
  try {
    const { data } = await backupApi.preview(envelope.value, policy.value)
    previewResult.value = data.results || {}
    lastImport.value = null
    ignored.value = data.ignored || []
    message.success('预览完成（未写盘）')
  } catch (e: any) {
    message.error(errText(e, '预览失败'))
  } finally {
    previewing.value = false
  }
}

async function doImport() {
  if (!isAdmin.value) return
  if (importing.value) return
  if (!envelope.value) return
  importing.value = true
  try {
    const { data } = await backupApi.importBackup(envelope.value, policy.value)
    const results = data.results || {}
    const rows = Object.entries(results).map(([id, r]) => ({ id, ...(r as BackupSectionResult) }))
    const failedSections = rows.filter((r) => r.error)
    const written = rows.reduce((s, r) => s + (Number(r.added) || 0) + (Number(r.overwritten) || 0), 0)
    const skipped = rows.reduce((s, r) => s + (Number(r.skipped) || 0), 0)
    // 执行结果与预览分开存：previewResult 置空（执行按钮随之禁用），
    // 否则上次执行结果会被当成预览计数，再点一次会重复追加（keepBoth）
    lastImport.value = results
    previewResult.value = null
    previewStale.value = ''
    ignored.value = data.ignored || []
    importOpen.value = false
    if (!written && failedSections.length) {
      // 有分区报错且一个都没写入 = 真失败，不能因为 HTTP 200 就说「已导入」
      lastAction.value = `导入失败：没有任何分区写入（${failedSections.length} 个分区报错，跳过 ${skipped} 条）——详见下表 error 列`
      message.error('导入失败：没有写入任何数据——见下方表格')
    } else if (!written) {
      // 零写入但无报错：策略为「保留本地」且内容全部已存在时的合法无变更，
      // 不是失败——如实说明，别把「没有需要写入的变更」报成导入失败
      lastAction.value = `没有需要写入的变更（跳过 ${skipped} 条，新增 0 · 覆盖 0）——备份内容与本地一致，或按策略被保留`
      message.info('没有需要写入的变更——见下方表格')
    } else if (failedSections.length) {
      lastAction.value = `已导入，但 ${failedSections.length} 个分区失败（见下表 error 列）：新增 ${rows.reduce((s, r) => s + (Number(r.added) || 0), 0)} · 覆盖 ${rows.reduce((s, r) => s + (Number(r.overwritten) || 0), 0)} · 跳过 ${skipped}`
      message.warning(`导入完成，${failedSections.length} 个分区失败——见下方表格`)
    } else {
      lastAction.value = `已导入：新增 ${rows.reduce((s, r) => s + (Number(r.added) || 0), 0)} · 覆盖 ${rows.reduce((s, r) => s + (Number(r.overwritten) || 0), 0)} · 跳过 ${skipped}`
      message.success('导入完成')
    }
    await loadAll()
  } catch (e: any) {
    message.error(errText(e, '导入失败'))
  } finally {
    importing.value = false
  }
}

onMounted(loadAll)
</script>

<style scoped>
.field-line {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
</style>
