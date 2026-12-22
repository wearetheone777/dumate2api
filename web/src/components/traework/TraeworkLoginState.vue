<template>
  <CredentialSummary
    title="登录态"
    :sub="subText"
    :status="status"
    :loading="loading"
    :load-err="loadErr"
    :row-count="rows.length"
    :enabled-count="enabledCount"
    :soonest-at="soonestAt"
    :soonest-soon="soonestSoon"
    :any-refresh-expired="anyRefreshExpired"
    empty-text="还没有 TRAE Work 账号"
    refresh-expired-description="access token 到期后无法自动续期，该账号会失效。请到「账号管理」删除后重新登录。"
    @refresh="load"
    @go-accounts="goAccounts"
  >
    <!-- 与千问的差异必须写清楚：千问是只读客户端文件，TRAE 的凭证是我们
         自己换的，所以 token 快过期时这里能自动续，不需要开客户端。 -->
    <template #introMessage>凭证由本项目持有，可自动续期</template>
    <template #introDescription>
      <div>
        TRAE Work 的凭证存在 <code>data/traework-accounts.json</code>，是我们自己
        走 OAuth 换来的（千问办公也已改为自持凭证 <code>data/qwenwork-accounts.json</code>，
        不再读官方客户端的 auth-v2.dat）。
      </div>
      <div class="mt-1">
        所以 access token 到期时网关会用 refresh token 自动换新，
        <b>不需要打开 TRAE 客户端</b>。只有 refresh token 过期才要重新登录。
      </div>
    </template>

    <a-table
      :size="tableSize()"
      :pagination="false"
      :data-source="rows"
      :columns="columns"
      row-key="id"
      :scroll="{ x: 900 }"
    >
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'name'">
          <div>{{ record.nickname || '未命名' }}</div>
          <div class="text-xs text-slate-400 font-mono">UID {{ record.uid || '—' }}</div>
        </template>
        <template v-else-if="column.key === 'enabled'">
          <StatusTag :value="record.enabled" />
        </template>
        <template v-else-if="column.key === 'access'">
          <TokenExpiryTag :ts="record.expiresAt" />
        </template>
        <template v-else-if="column.key === 'refresh'">
          <TokenExpiryTag :ts="record.refreshExpiresAt" />
        </template>
        <template v-else-if="column.key === 'device'">
          <span class="font-mono text-xs break-all">
            {{ record.deviceId ? record.deviceId.slice(0, 16) + '…' : '—' }}
          </span>
        </template>
        <template v-else-if="column.key === 'refreshTail'">
          <span class="font-mono text-xs">…{{ record.refreshTail || '—' }}</span>
        </template>
        <template v-else-if="column.key === 'err'">
          <LastErrorCell :account="record" />
        </template>
      </template>
    </a-table>
    <div class="text-xs text-slate-400 mt-2">
      refresh token 只显示尾部 6 位用于人工核对，全量不外传。
      设备标识已与账号绑定，改了会被判成换设备。
    </div>
  </CredentialSummary>
</template>

<script setup lang="ts">
import { errText } from '@/utils/errText'
import { tableSize } from '@/stores/table'
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import CredentialSummary from '@/components/CredentialSummary.vue'
import StatusTag from '@/components/StatusTag.vue'
import TokenExpiryTag from '@/components/TokenExpiryTag.vue'
import LastErrorCell from '@/components/LastErrorCell.vue'
import { channelStore, isTraework } from '@/stores/channel'
import { regionParam, regionStore } from '@/stores/region'
import { nowTick } from '@/utils/clock'
import { traeworkApi } from '@/api/traework'
import type { TraeworkStatus } from '@/api/traework'

const router = useRouter()
const status = ref<TraeworkStatus | null>(null)
const loading = ref(false)
// 列表读取失败与「真没账号」必须分开——光弹 toast 时，失败后页面显示的是「还没有账号」
const loadErr = ref('')

const rows = computed(() => status.value?.rows ?? [])
const enabledCount = computed(() => rows.value.filter((a) => a.enabled).length)

const subText = computed(() =>
  status.value?.ready ? 'TRAE Work 登录态与 token 到期（凭证自持）' : 'TRAE Work 登录态 · 不可用')

// 最早到期的 access token：这是「通道还能撑多久」的指标，
// 只看单个账号会漏掉其它账号其实更快到期
const soonestAt = computed(() => {
  const list = rows.value.filter((a) => a.enabled && a.expiresAt)
  if (!list.length) return null
  return Math.min(...list.map((a) => a.expiresAt as number))
})
const soonestSoon = computed(
  () => !!soonestAt.value && soonestAt.value - nowTick.value < 24 * 3600 * 1000,
)
const anyRefreshExpired = computed(
  () => rows.value.some((a) => a.enabled && !!a.refreshExpiresAt && nowTick.value >= a.refreshExpiresAt),
)

const columns = [
  { title: '账号', key: 'name', width: '20%' },
  { title: '状态', key: 'enabled', width: '10%' },
  { title: 'access token', key: 'access', width: '18%' },
  { title: 'refresh token', key: 'refresh', width: '18%' },
  { title: '设备标识', key: 'device', width: '16%' },
  { title: 'refresh 尾', key: 'refreshTail', width: '10%' },
  { title: '最近错误', key: 'err' },
]

function goAccounts() {
  router.push('/web-accounts')
}

// 登录态按区域取，且切区域时旧慢响应不能覆盖新视图（领号判废）
let loadSeq = 0
async function load() {
  const seq = ++loadSeq
  loading.value = true
  try {
    const { data } = await traeworkApi.status(regionParam() as 'cn' | 'intl' | undefined)
    if (seq !== loadSeq) return
    status.value = data
    loadErr.value = ''
  } catch (e: any) {
    if (seq !== loadSeq) return
    loadErr.value = errText(e, '读取失败')
    status.value = {
      ready: false, error: errText(e, '读取失败'), accounts: 0,
      cnAccounts: 0, intlAccounts: 0,
      mode: 'multi', modeNote: '', rows: [],
    }
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

onMounted(() => { if (isTraework()) load() })
watch(() => channelStore.current, () => { if (isTraework()) load() })
watch(() => regionStore.current, () => { if (isTraework()) load() })
</script>
