<template>
  <div class="page">
    <PageHeader title="存储管理" sub="data/ 目录体量四类视图：凭证与配置只读，流水与缓存先预览再清理">
      <template #actions>
        <a-space wrap>
          <span v-if="snap" class="text-xs text-slate-400">
            {{ snap.cached ? `缓存于 ${fmtTime(snap.generatedAt)}（${Math.round(snap.ttlMs / 1000)}s 内切页不重扫）` : `扫描于 ${fmtTime(snap.generatedAt)}` }}
          </span>
          <a-button size="small" :loading="loading" @click="load(true)">重新扫描</a-button>
        </a-space>
        <TableDensitySwitch />
</template>
    </PageHeader>

    <a-alert v-if="!isAdmin" type="warning" show-icon
      message="当前为只读（viewer）角色"
      description="清理（预览与删除）仅管理员可用（服务端会拒绝 viewer）；扫描结果与条目明细仍可查看。" />

    <a-alert v-if="scanErr" type="error" show-icon :message="scanErr"
      description="扫描失败时下方数字是上一次成功扫描的快照，不代表当前目录状态。" />
    <a-alert v-if="cleanupErr" type="error" show-icon :message="cleanupErr" />
    <!-- 清理的部分成功：toast 会消失，删了哪些/哪些失败必须能回看 -->
    <a-alert v-if="cleanupNote" :type="cleanupNoteType" show-icon :message="cleanupNote" />

    <!-- 没有快照时（首次加载/扫描失败）不要画一条空的信息条 -->
    <a-alert v-if="snap" type="info" show-icon>
      <template #message>这里是「回收空间」的入口，不是「删配置」的入口</template>
      <template #description>
        <div v-for="(w, i) in snap.warnings ?? []" :key="i">{{ w }}</div>
      </template>
    </a-alert>

    <a-spin :spinning="loading">
      <!-- 总量 + 四类视图 -->
      <div class="grid grid-cols-2 md:grid-cols-5 gap-3">
        <a-card size="small" :bordered="true" class="lab-stat">
          <div class="text-xs text-slate-400">data/ 总量</div>
          <!-- 尚未扫描（snap 为 null）时如实显示「—」：**没查到 ≠ 0 字节**。
               原先用 `?? 0` 把加载窗口画成「0 B / 0 个文件」，读者会以为
               data/ 目录真的是空的 -->
          <div class="num text-lg">{{ snap ? fmtBytes(snap.totals.bytes) : '—' }}</div>
          <div class="text-xs text-slate-500 num">
            <template v-if="snap">{{ snap.totals.files }} 个文件 · {{ snap.files.length }} 个条目</template>
            <template v-else>—</template>
          </div>
        </a-card>
        <a-card v-for="c in snap?.categories ?? []" :key="c.id" size="small" :bordered="true" class="lab-stat">
          <div class="flex items-center justify-between">
            <span class="text-xs text-slate-400">{{ c.label }}</span>
            <a-tag v-if="c.deletable" color="cyan" class="!text-xs">可清理</a-tag>
            <a-tag v-else color="default" class="!text-xs">只读</a-tag>
          </div>
          <div class="num text-lg">{{ fmtBytes(c.bytes) }}</div>
          <div class="text-xs text-slate-500 num">{{ c.count }} 个条目</div>
        </a-card>
      </div>

      <!-- 清理条：只收可清理项 -->
      <a-card size="small" :bordered="true">
        <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
          <span class="section-title">条目明细</span>
          <a-space wrap>
            <span class="text-xs text-slate-400">
              已选 <span class="num" style="color: var(--lab-text)">{{ selectedNames.length }}</span> 项 /
              <span class="num">{{ fmtBytes(selectedBytes) }}</span>
            </span>
            <a-button v-if="isAdmin" size="small" type="primary" danger :loading="previewing" :disabled="previewing || !selectedNames.length" @click="openPreview">
              预览清理
            </a-button>
          </a-space>
        </div>

        <div class="mb-2">
          <a-radio-group v-model:value="catFilter" size="small">
            <a-radio-button value="">全部</a-radio-button>
            <a-radio-button v-for="c in snap?.categories ?? []" :key="c.id" :value="c.id">
              {{ c.label }}
            </a-radio-button>
          </a-radio-group>
        </div>

        <a-table
          v-if="!loading || snap"
          :data-source="filtered"
          :columns="cols"
          row-key="name"
          :size="tableSize()"
          :pagination="{ pageSize: 20, showSizeChanger: false, showTotal: (t: number) => `共 ${t} 个条目` }"
          :sticky="{ offsetHeader: 58 }"
          :scroll="{ x: 560 }"
          :locale="{
            emptyText: catFilter
              ? '当前分类下没有条目——换个分类或选「全部」再看'
              : 'data/ 目录里没有可列出的条目',
          }"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'pick'">
              <a-checkbox
                v-if="record.deletable"
                :aria-label="`选择 ${record.name}`"
                :checked="selected.includes(record.name)"
                :disabled="!isAdmin"
                @change="(e: any) => togglePick(record.name, e.target.checked)"
              />
              <span v-else class="text-slate-600">—</span>
            </template>
            <template v-else-if="column.key === 'name'">
              <div class="font-medium flex items-center gap-2">
                <span>{{ record.name }}</span>
                <a-tag v-if="record.isDir" color="default" class="!text-xs">目录</a-tag>
              </div>
              <div v-if="record.note" class="text-xs text-slate-500">{{ record.note }}</div>
            </template>
            <template v-else-if="column.key === 'category'">
              <a-tag :color="catColor(record.category)">{{ catLabel(record.category) }}</a-tag>
            </template>
            <template v-else-if="column.key === 'bytes'">
              <span class="num">{{ fmtBytes(record.bytes) }}</span>
              <div v-if="record.files > 1" class="text-xs text-slate-500 num">{{ record.files }} 个文件</div>
            </template>
            <template v-else-if="column.key === 'mtimeMs'">
              <span class="num">{{ fmtTime(record.mtimeMs) }}</span>
            </template>
            <template v-else-if="column.key === 'deletable'">
              <a-tag v-if="record.deletable" color="cyan" class="!text-xs">可清理</a-tag>
              <a-tag v-else color="default" class="!text-xs">保护</a-tag>
            </template>
          </template>
        </a-table>
      </a-card>
    </a-spin>

    <!-- 预览 → 确认两步；预览零写盘，清单与执行同源 -->
    <a-modal v-model:open="previewOpen" title="清理预览" :footer="null" width="min(640px, calc(100vw - 32px))">
      <a-alert type="warning" show-icon class="mb-3"
        message="以下文件将被永久删除（不可恢复）" />
      <a-table
        v-if="previewItems.length"
        :data-source="previewItems"
        :columns="pvCols"
        row-key="name"
        :size="tableSize()"
        :pagination="false"
        class="mb-3"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'name'">
            <div>{{ record.name }}</div>
            <div v-if="record.note" class="text-xs text-slate-500">{{ record.note }}</div>
          </template>
          <template v-else-if="column.key === 'bytes'">
            <span class="num">{{ fmtBytes(record.bytes) }}</span>
          </template>
        </template>
      </a-table>
      <div class="text-sm mb-3">
        合计释放：<span class="num text-lg">{{ fmtBytes(previewTotal) }}</span>
      </div>
      <a-alert
        v-if="previewRefused.length"
        type="error" show-icon class="mb-3"
        :message="`以下 ${previewRefused.length} 项被拒绝（未计入删除）`"
      >
        <template #description>
          <div v-for="r in previewRefused" :key="r.name" class="text-xs">
            <span class="num">{{ r.name }}</span> — {{ r.reason }}
          </div>
        </template>
      </a-alert>
      <div class="flex justify-end gap-2">
        <a-button @click="previewOpen = false">取消</a-button>
        <a-button type="primary" danger :loading="cleaning" @click="doCleanup">
          确认清理（{{ previewItems.length }} 个文件）
        </a-button>
      </div>
    </a-modal>
  </div>
</template>

<script setup lang="ts">
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import { computed, onMounted, ref } from 'vue'
import { App } from '@/components/antd'
import PageHeader from '@/components/PageHeader.vue'
import {
  storageApi,
  type StorageSnapshot,
  type StorageFileRow,
  type StorageCategoryId,
  type CleanupItem,
  type CleanupRefused,
} from '@/api/storage'
import { fmtTime, fmtBytes } from '@/utils/format'
import { errText } from '@/utils/errText'
import { isAdmin } from '@/stores/auth'

const { message } = App.useApp()

const loading = ref(false)
const scanErr = ref('')
const cleanupErr = ref('')
// 上次清理的持久结论（部分失败时不能只靠 toast 播报一个成功数字）
const cleanupNote = ref('')
const cleanupNoteType = ref<'success' | 'warning' | 'info'>('success')
const snap = ref<StorageSnapshot | null>(null)
const selected = ref<string[]>([])
// 预览那一刻的选中快照：预览弹窗打开期间明细表的勾选仍可改，
// 确认时若用 current selected 提交，会删掉用户预览后取消勾掉的项
const previewSelection = ref<string[]>([])
const catFilter = ref<'' | StorageCategoryId>('')

const previewOpen = ref(false)
const previewing = ref(false)
const previewItems = ref<CleanupItem[]>([])
const previewRefused = ref<CleanupRefused[]>([])
const previewTotal = ref(0)
const cleaning = ref(false)

const cols = [
  { title: '', key: 'pick', width: 44 },
  { title: '条目', key: 'name' },
  { title: '分类', key: 'category', width: 110 },
  { title: '体量', key: 'bytes', width: 120 },
  { title: '最后写入', key: 'mtimeMs', width: 170 },
  { title: '处置', key: 'deletable', width: 90 },
]

const pvCols = [
  { title: '文件', key: 'name' },
  { title: '体量', key: 'bytes', width: 120 },
]

const filtered = computed<StorageFileRow[]>(() => {
  const rows = snap.value?.files ?? []
  return catFilter.value ? rows.filter((r) => r.category === catFilter.value) : rows
})

const selectedNames = computed(() => selected.value)
const selectedBytes = computed(() => {
  const rows = snap.value?.files ?? []
  return rows.filter((r) => selected.value.includes(r.name)).reduce((s, r) => s + r.bytes, 0)
})

function catLabel(id: StorageCategoryId): string {
  return snap.value?.categories.find((c) => c.id === id)?.label ?? id
}
function catColor(id: StorageCategoryId): string {
  const map: Record<StorageCategoryId, string> = {
    credentials: 'red',
    config: 'orange',
    logs: 'cyan',
    cache: 'blue',
    other: 'default',
  }
  return map[id]
}

function togglePick(name: string, on: boolean) {
  if (!isAdmin.value) return
  const set = new Set(selected.value)
  if (on) set.add(name)
  else set.delete(name)
  selected.value = [...set]
}

// 扫描可能并发在途（重新扫描与清理后刷新）：旧快照晚到会把刚删掉的行又
// 列回来，看起来清理失败了
let loadSeq = 0
async function load(refresh = false) {
  const seq = ++loadSeq
  loading.value = true
  try {
    const s = (await storageApi.scan(refresh)).data
    if (seq !== loadSeq) return
    snap.value = s
    scanErr.value = ''
    cleanupErr.value = ''
    // 重新扫描后清掉已不存在的选择，避免「选中了已被外部删除的文件」
    const names = new Set(snap.value.files.map((f) => f.name))
    selected.value = selected.value.filter((n) => names.has(n))
  } catch (e: unknown) {
    if (seq !== loadSeq) return // 旧扫描的慢失败不能盖到新扫描的横幅上
    scanErr.value = `扫描失败：${errText(e)}`
    message.error(scanErr.value)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

async function openPreview() {
  if (!isAdmin.value) return
  if (previewing.value) return
  previewing.value = true
  try {
    const r = (await storageApi.preview(selected.value)).data
    // 存快照：预览的是这一刻的选中，确认删除必须用同一份，否则预览后
    // 改勾选会让实际删除的集合与预览展示的集合不一致
    previewSelection.value = [...selected.value]
    previewItems.value = r.items
    previewRefused.value = r.refused
    previewTotal.value = r.totalBytes
    previewOpen.value = true
  } catch (e: unknown) {
    message.error(`预览失败：${errText(e)}`)
  } finally {
    previewing.value = false
  }
}

async function doCleanup() {
  if (!isAdmin.value) return
  if (cleaning.value) return
  cleaning.value = true
  cleanupNote.value = ''
  try {
    // 用预览快照提交，与预览展示的集合一致（明细表在弹窗期间仍可改勾选）
    const r = (await storageApi.cleanup(previewSelection.value)).data
    previewSelection.value = []
    previewOpen.value = false
    const failed = r.failed || []
    // refused = 预览后被判定不可删（文件消失/变成目录/被保护）。原实现只报
    // failed，部分成功时会把「有文件没删」说成全部完成。
    const refused = r.refused || []
    if (failed.length || refused.length) {
      const parts = [
        ...failed.slice(0, 4).map((f) => `${f.name}：${f.reason}`),
        ...refused.slice(0, 4).map((f) => `${f.name}：${f.reason || '已被拒绝'}`),
      ].join('；')
      cleanupNote.value = `清理完成：删除 ${r.removed.length} 个文件，释放 ${fmtBytes(r.freedBytes)}；`
        + `${failed.length} 个失败、${refused.length} 个被拒绝（${parts}${failed.length + refused.length > 8 ? ' 等' : ''}）`
      cleanupNoteType.value = 'warning'
      message.warning(`已清理 ${r.removed.length} 个文件，${failed.length + refused.length} 个未删除（明细见页面顶部）`)
    } else if (r.removed.length) {
      cleanupNote.value = `清理完成：删除 ${r.removed.length} 个文件，释放 ${fmtBytes(r.freedBytes)}`
      cleanupNoteType.value = 'success'
      message.success(cleanupNote.value)
    } else {
      cleanupNote.value = '没有文件被删除（所选条目可能已不存在或被保护）'
      cleanupNoteType.value = 'info'
      message.info(cleanupNote.value)
    }
    selected.value = []
    await load(true)
  } catch (e: unknown) {
    // 失败后旧快照仍留在界面：toast 一消用户会以为清理成功，必须留痕
    cleanupErr.value = `清理失败：${errText(e)}——下方仍是清理前的快照，未确认任何文件被删除`
    message.error(cleanupErr.value)
  } finally {
    cleaning.value = false
  }
}

onMounted(() => load())
</script>
