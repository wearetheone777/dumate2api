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
    :empty-text="`还没有${isIntl ? '国际' : '国内'}版账号`"
    refresh-expired-description="access token 到期后无法自动续期，该账号会失效。请到「账号管理」删除后重新登录（浏览器 OAuth / 客户端导入 / 手动粘贴 token）。"
    @refresh="load"
    @go-accounts="goAccounts"
  >
    <!-- 与 TRAE 的差异必须写清楚：同是凭证自持，WorkBuddy 双区域账号互不通用，
         登录态文件按区域分（copilot.tencent.com / workbuddy.ai）。 -->
    <template #introMessage>凭证由本项目持有，可自动续期</template>
    <template #introDescription>
      <div>
        WorkBuddy 的凭证存于 <code>data/workbuddy-accounts.json</code>，
        来自浏览器 OAuth 登录、官方客户端认证文件导入或手动粘贴 token。
        access token 到期时网关会用 refresh token 自动换新（国内走
        <code>X-Auth-Refresh-Source: workbuddy</code>，国际走 <code>plugin</code>），
        <b>不需要打开官方客户端</b>。只有 refresh token 过期才要重新登录。
      </div>
      <div class="mt-1 text-xs">
        当前是<b>{{ isIntl ? '国际版（workbuddy.ai）' : '国内版（copilot.tencent.com）' }}</b>视图，
        两套账号互不通用；区域切换在顶栏。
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
          <div>{{ record.nickname || record.uid || '未命名' }}</div>
          <div class="text-xs text-slate-400 font-mono">UID {{ record.uid || '—' }}</div>
          <div v-if="record.enterpriseName" class="text-xs text-slate-400">
            {{ record.enterpriseName }}
          </div>
        </template>
        <template v-else-if="column.key === 'enabled'">
          <StatusTag :value="record.enabled" />
        </template>
        <template v-else-if="column.key === 'access'">
          <TokenExpiryTag :ts="record.expiresAt" />
        </template>
        <template v-else-if="column.key === 'refresh'">
          <TokenExpiryTag :ts="record.refreshExpiresAt" :missing="!record.hasRefresh" missing-text="缺失" />
        </template>
        <template v-else-if="column.key === 'source'">
          <span class="text-xs">{{ sourceText(record.source) }}</span>
          <div class="text-xs text-slate-400 font-mono">
            {{ record.domain || '—' }}
          </div>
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
      凭证域（domain）与账号所在区域绑定，换区域要重新登录对应版本的账号。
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
import { channelStore, isWorkBuddy } from '@/stores/channel'
import { regionStore } from '@/stores/region'
import { nowTick } from '@/utils/clock'
import { workbuddyApi } from '@/api/workbuddy'
import type { WorkBuddyStatus } from '@/api/workbuddy'

const router = useRouter()
const status = ref<WorkBuddyStatus | null>(null)
const loadErr = ref('')
const loading = ref(false)
const isIntl = computed(() => regionStore.current === 'intl')

const rows = computed(() => status.value?.rows ?? [])
const enabledCount = computed(() => rows.value.filter((a) => a.enabled).length)

const subText = computed(() => {
  const r = isIntl.value ? '国际版' : '国内版'
  return status.value?.ready
    ? `WorkBuddy ${r}登录态与 token 到期（凭证自持）`
    : `WorkBuddy ${r}登录态 · 不可用`
})

// 来源标记（与账号管理页同口径）
const sourceText = (s: string) =>
  s === 'oauth' ? '浏览器登录'
    : s === 'client-import' ? '客户端导入'
      : s === 'manual' ? '手动粘贴' : (s || '—')

// 最早到期的 access token：这是「通道还能撑多久」的指标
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
  { title: '账号', key: 'name', width: '22%' },
  { title: '状态', key: 'enabled', width: '9%' },
  { title: 'access token', key: 'access', width: '17%' },
  { title: 'refresh token', key: 'refresh', width: '17%' },
  { title: '来源 / 凭证域', key: 'source', width: '13%' },
  { title: 'refresh 尾', key: 'refreshTail', width: '10%' },
  { title: '最近错误', key: 'err' },
]

function goAccounts() {
  router.push('/web-accounts')
}

// 快速切区域时旧区域的慢响应晚到会覆盖新区域登录态——领号判废
let loadSeq = 0
async function load() {
  const seq = ++loadSeq
  loading.value = true
  try {
    const r = regionStore.current as 'cn' | 'intl'
    const { data } = await workbuddyApi.status(r)
    if (seq !== loadSeq) return
    status.value = data
    loadErr.value = ''
  } catch (e: any) {
    if (seq !== loadSeq) return
    loadErr.value = errText(e, '读取失败')
    status.value = {
      ready: false, error: errText(e, '读取失败'), accounts: 0,
      mode: 'multi', modeNote: '', rows: [],
    }
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

// 本页只在 WorkBuddy 通道下有意义；区域切换也重新拉
onMounted(() => { if (isWorkBuddy()) load() })
watch(() => channelStore.current, () => { if (isWorkBuddy()) load() })
watch(() => regionStore.current, () => { if (isWorkBuddy()) load() })
</script>
