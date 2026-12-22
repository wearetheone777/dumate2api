<template>
  <a-drawer
    :open="open"
    :title="`回收站 · ${channelLabel}`"
    width="min(620px, calc(100vw - 32px))"
    @close="close"
  >
    <a-spin :spinning="loading">
      <!-- 损坏如实可见：列表退化为空但绝不装没事（后端 listTrash.corrupt） -->
      <a-alert
        v-if="data?.corrupt"
        type="error"
        show-icon
        class="mb-3"
        message="回收站文件损坏"
        description="解析失败，列表不可用；为防误清数据，恢复/清空/永久删除都会拒绝执行。请先手工检查数据目录下的回收站文件。"
      />
      <a-alert type="info" show-icon class="mb-3">
        <template #message>删除是软删除：{{ data?.retentionDays ?? 30 }} 天内可一键恢复</template>
        <template #description>
          <div>删除的账号连同凭据整体搬进回收站（不参与选号/签到/统计），恢复时记录逐字还原。</div>
          <div class="mt-1">超过 {{ data?.retentionDays ?? 30 }} 天自动清除，条数上限 {{ data?.maxEntries ?? 200 }}（先到先出）；「永久删除」与「清空」不可逆。</div>
        </template>
      </a-alert>

      <div class="flex items-center justify-between mb-2">
        <span class="text-xs text-slate-400">
          共 {{ entries.length }} 条
        </span>
        <a-popconfirm
          v-if="isAdmin"
          :title="`清空回收站？共 ${entries.length} 条将连同凭据立即销毁，不可恢复。`"
          ok-text="清空"
          cancel-text="取消"
          :ok-button-props="{ danger: true }"
          @confirm="doClear"
        >
          <a-button size="small" danger :loading="acting" :disabled="acting || !entries.length || data?.corrupt">清空回收站</a-button>
        </a-popconfirm>
      </div>

      <!-- 三态：首次加载中 / 读取失败（data 仍为 null 或带 error）/ 真空。
           原先「回收站是空的」在加载与失败窗口都会出现，而数据损坏时
           上面那条红色横幅才是真相——两种空不能混同 -->
      <a-spin v-if="loading && !data" size="small" />
      <a-empty v-else-if="loadErr" :description="`读取回收站失败：${loadErr}`" />
      <a-empty v-else-if="!entries.length" :description="data?.corrupt ? '回收站文件损坏，列表不可用' : '回收站是空的'" />

      <a-table
        v-else
        :data-source="entries"
        :columns="cols"
        row-key="key"
        :size="tableSize()"
        :pagination="false"
        :scroll="{ x: 520 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'name'">
            <div class="font-medium">{{ record.name }}</div>
            <div class="text-xs text-slate-500 num">id {{ record.id }}</div>
          </template>
          <template v-else-if="column.key === 'deletedAt'">
            <span class="num">{{ fmtTime(record.deletedAt) }}</span>
          </template>
          <template v-else-if="column.key === 'expiresAt'">
            <a-tag v-if="record.expiresInDays !== null && record.expiresInDays <= 3" color="red" class="num">
              {{ record.expiresInDays }} 天
            </a-tag>
            <a-tag v-else color="default" class="num">{{ record.expiresInDays ?? '—' }} 天</a-tag>
            <div class="text-xs text-slate-500 num">{{ fmtTime(record.expiresAt) }}</div>
          </template>
          <template v-else-if="column.key === 'action'">
            <a-space>
              <a-popconfirm
                v-if="isAdmin"
                title="恢复这个账号？live 已有同 id 时会被拒绝。"
                ok-text="恢复"
                cancel-text="取消"
                @confirm="doRestore(record)"
              >
                <a-button size="small" :loading="acting" :disabled="acting || data?.corrupt">恢复</a-button>
              </a-popconfirm>
              <a-button v-if="isAdmin" size="small" danger :loading="acting" :disabled="acting || data?.corrupt" @click="confirmPurge(record)">永久删除</a-button>
            </a-space>
          </template>
        </template>
      </a-table>
    </a-spin>
  </a-drawer>
</template>

<script setup lang="ts">
import { tableSize } from '@/stores/table'
import { computed, ref, watch } from 'vue'
import { App } from '@/components/antd'
import { trashApi, type TrashEntry, type TrashList, type TrashChannel } from '@/api/trash'
import { CHANNELS } from '@/stores/channel'
import { isAdmin } from '@/stores/auth'
import { fmtTime } from '@/utils/format'
import { errText } from '@/utils/errText'

// message 走 App.useApp() 的上下文（App.vue 已包 <a-app>），静态方法拿不到主题上下文
// modal 也走 useApp：静态 Modal.confirm 拿不到 ConfigProvider 的暗色算法
const { message, modal } = App.useApp()

const props = defineProps<{ open: boolean; channel: TrashChannel }>()
const emit = defineEmits<{ (e: 'update:open', v: boolean): void; (e: 'restored'): void }>()

const loading = ref(false)
const data = ref<TrashList | null>(null)
// 读取失败单独记：catch 里只有 toast，toast 一消，抽屉里「回收站是空的」
// 就把「请求失败、列表没拿到」说成了「确认没有条目」
const loadErr = ref('')
let loadSeq = 0
// 写操作（恢复/永久删除/清空）的在途锁：都是不可逆或破坏性操作，
// 请求在途时再点会重复提交，成功提示也会重叠
const acting = ref(false)

const channelLabel = computed(
  () => CHANNELS.find((c) => c.id === props.channel)?.label ?? props.channel,
)
const entries = computed<TrashEntry[]>(() => data.value?.entries ?? [])

const cols = [
  { title: '账号', key: 'name' },
  { title: '删除时间', key: 'deletedAt', width: 170 },
  { title: '可恢复至', key: 'expiresAt', width: 140 },
  { title: '操作', key: 'action', width: 170 },
]

async function load() {
  // 抽屉贴着顶栏切通道时，旧通道的慢响应会覆盖新通道列表——
  // 恢复操作就可能指向错误通道。只接受最后一次（当前通道）的响应
  const seq = ++loadSeq
  const channel = props.channel
  loading.value = true
  loadErr.value = ''
  try {
    const res = await trashApi.list(channel)
    if (seq !== loadSeq || props.channel !== channel) return
    data.value = res.data
  } catch (e: unknown) {
    if (seq !== loadSeq || props.channel !== channel) return
    loadErr.value = errText(e, '请求失败')
    message.error(`回收站加载失败：${loadErr.value}`)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

// 打开时与通道切换时都重拉——抽屉是五通道共用壳，通道是它唯一的取数维度
watch(
  () => [props.open, props.channel] as const,
  ([o]) => {
    if (o) load()
  },
  { immediate: true },
)

function close() {
  emit('update:open', false)
}

async function doRestore(record: TrashEntry) {
  if (!isAdmin.value) return
  if (acting.value) return
  acting.value = true
  try {
    const r = (await trashApi.restore(props.channel, record.key)).data
    if (!r.ok) {
      message.error(r.error || '恢复失败')
      return
    }
    message.success(`已恢复「${r.name ?? record.name}」`)
    await load()
    emit('restored') // 让账号列表立刻反映恢复结果（父级重挂/重拉）
  } catch (e: unknown) {
    message.error(`恢复失败：${errText(e)}`)
  } finally {
    acting.value = false
  }
}

function confirmPurge(record: TrashEntry) {
  if (!isAdmin.value) return
  modal.confirm({
    title: '永久删除？',
    content: `「${record.name}」及其全部凭据将从回收站立即销毁，此操作不可恢复。`,
    okText: '永久删除',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      if (!isAdmin.value) return
      if (acting.value) return
      acting.value = true
      try {
        const r = (await trashApi.purge(props.channel, record.key)).data
        if (!r.ok) {
          message.error(r.error || '永久删除失败')
          return
        }
        message.success('已永久删除')
        await load()
      } catch (e: unknown) {
        message.error(`永久删除失败：${errText(e)}`)
      } finally {
        acting.value = false
      }
    },
  })
}

async function doClear() {
  if (!isAdmin.value) return
  if (acting.value) return
  acting.value = true
  try {
    const r = (await trashApi.clear(props.channel)).data
    if (!r.ok) {
      message.error(r.error || '清空失败')
      return
    }
    message.success(`已清空 ${r.removed} 条`)
    await load()
  } catch (e: unknown) {
    message.error(`清空失败：${errText(e)}`)
  } finally {
    acting.value = false
  }
}
</script>
