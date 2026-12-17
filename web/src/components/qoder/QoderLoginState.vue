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
    empty-text="还没有 Qoder 账号"
    refresh-expired-description="access token 到期后无法自动续期，该账号会失效。请到「账号管理」删除后重新登录。"
    @refresh="load"
    @go-accounts="goAccounts"
  >
    <!-- 与千问/TRAE 的差异写清楚：Qoder 连 wasm 都不需要 -->
    <template #introMessage>凭证由本项目持有，且不需要任何客户端</template>
    <template #introDescription>
      <div>
        Qoder 的凭证存在 <code>data/qoder-accounts.json</code>，是本项目走
        <b>device flow</b> 自取的。access token 到期时网关用 refresh token 自动换新，
        <b>不需要打开 Qoder 客户端</b>。
      </div>
      <div class="mt-1">
        与千问办公的关键差异：千问的请求体必须由官方 <code>wasm</code> 生成（所以要装客户端），
        而 Qoder 的签名是<b>纯本地算法</b>（RSA + AES + MD5），不依赖任何客户端安装。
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
          <div v-if="record.phoneMasked" class="text-xs text-slate-500 font-mono">
            {{ record.phoneMasked }}
          </div>
        </template>
        <template v-else-if="column.key === 'region'">
          <a-tag :color="record.region === 'cn' ? 'blue' : 'purple'">
            {{ record.region === 'cn' ? '国内' : '国际' }}
          </a-tag>
        </template>
        <template v-else-if="column.key === 'plan'">
          {{ record.planName || '—' }}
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
      国内（qoder.com.cn）与国际（qoder.sh）账号不通用，各存各的。
    </div>
  </CredentialSummary>
</template>

<script setup lang="ts">
import { tableSize } from '@/stores/table'
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import CredentialSummary from '@/components/CredentialSummary.vue'
import StatusTag from '@/components/StatusTag.vue'
import TokenExpiryTag from '@/components/TokenExpiryTag.vue'
import LastErrorCell from '@/components/LastErrorCell.vue'
import { channelStore, isQoder } from '@/stores/channel'
import { regionParam, regionStore } from '@/stores/region'
import { nowTick } from '@/utils/clock'
import { qoderApi } from '@/api/qoder'
import type { QoderStatus } from '@/api/qoder'

const router = useRouter()
const status = ref<QoderStatus | null>(null)
const loading = ref(false)
// 列表读取失败与「真没账号」必须分开——光弹 toast 时，失败后页面显示的是「还没有账号」
const loadErr = ref('')

const rows = computed(() => status.value?.rows ?? [])
const enabledCount = computed(() => rows.value.filter((a) => a.enabled).length)

const subText = computed(() =>
  status.value?.ready ? 'Qoder 登录态与 token 到期（凭证自持，无需客户端）' : 'Qoder 登录态 · 不可用')

// 最早到期的 access token：这是「通道还能撑多久」的指标，
// 只看单个账号会漏掉其它账号其实更快到期
const soonestAt = computed(() => {
  const list = rows.value.filter((a) => a.enabled && a.expiresAt)
  if (!list.length) return null
  return Math.min(...list.map((a) => a.expiresAt as number))
})
// 读 nowTick 让「还有 1 分钟到期」在页面停留期间自动翻成临期/已过期
const soonestSoon = computed(
  () => !!soonestAt.value && soonestAt.value - nowTick.value < 24 * 3600 * 1000,
)
const anyRefreshExpired = computed(
  () => rows.value.some((a) => a.enabled && !!a.refreshExpiresAt && nowTick.value >= a.refreshExpiresAt),
)

const columns = [
  { title: '账号', key: 'name', width: '18%' },
  { title: '区域', key: 'region', width: '8%' },
  { title: '套餐', key: 'plan', width: '10%' },
  { title: '状态', key: 'enabled', width: '8%' },
  { title: 'access token', key: 'access', width: '16%' },
  { title: 'refresh token', key: 'refresh', width: '16%' },
  { title: 'refresh 尾', key: 'refreshTail', width: '8%' },
  { title: '最近错误', key: 'err' },
]

function goAccounts() {
  router.push('/web-accounts')
}

// 登录态也按区域取：不带 region 后端回全量账号，国际视图会混进国内号。
// 切区域时旧区的慢响应不能覆盖新视图（领号判废）。
let loadSeq = 0
async function load() {
  const seq = ++loadSeq
  loading.value = true
  try {
    const { data } = await qoderApi.status(regionParam() as 'cn' | 'intl' | undefined)
    if (seq !== loadSeq) return
    status.value = data
    loadErr.value = ''
  } catch (e: any) {
    if (seq !== loadSeq) return
    loadErr.value = e?.response?.data?.error || e?.message || '读取失败'
    status.value = {
      ready: false, error: e?.response?.data?.error || e?.message || '读取失败',
      accounts: 0, needsClient: false, mode: 'multi', modeNote: '', rows: [],
    }
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

onMounted(load)
watch(() => channelStore.current, (v) => { if (isQoder(v)) load() })
watch(() => regionStore.current, () => { if (isQoder()) load() })
</script>
