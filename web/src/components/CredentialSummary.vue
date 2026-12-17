<template>
  <!-- 三条自持凭证通道（TRAE / Qoder / WorkBuddy）登录态页共用的外壳：
       页头（标题/副标题/刷新按钮）+ 通道说明横幅 + 不可用横幅 +
       三张统计卡（可用账号 / 通道状态 / 最近到期）+ refresh 过期告警 +
       「账号凭证」卡容器。三份页面此前是逐字复制的，改一处忘两处是必然的。
       各通道只通过 props / 插槽提供自己的文案与表格列，避免把
       「Qoder 不需要客户端」「WorkBuddy 双区域」这类差异抹平。 -->
  <div class="page">
    <PageHeader :title="title" :sub="sub">
      <template #actions>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="$emit('refresh')">刷新</a-button>
      </template>
    </PageHeader>

    <a-alert type="info" show-icon>
      <template #message><slot name="introMessage" /></template>
      <template #description><slot name="introDescription" /></template>
    </a-alert>

    <a-alert v-if="status && !status.ready" type="warning" show-icon
      :message="status.error || '通道不可用'" />

    <a-row :gutter="[16, 16]">
      <a-col :xs="24" :sm="12" :md="8">
        <!-- 「可用账号」按启用数算：后端 status.accounts 是含停用账号的总行数，
         3 个号停用 2 个还显示「可用 3」与副标题自相矛盾 -->
        <StatCard title="可用账号" :value="status ? enabledCount : '—'" :loading="false">
          <template #suffix><span class="text-sm text-slate-400">个</span></template>
          共 {{ rowCount }} 个 · 停用 {{ rowCount - enabledCount }} 个
        </StatCard>
      </a-col>
      <a-col :xs="24" :sm="12" :md="8">
        <StatCard
          title="通道状态"
          :value="status?.ready ? '就绪' : '不可用'"
          :value-style="status?.ready ? { color: 'var(--lab-ok)' } : { color: 'var(--lab-danger)' }"
        >
          {{ status?.ready ? '至少有一个启用且凭证完整的账号' : (status?.error || '—') }}
        </StatCard>
      </a-col>
      <a-col :xs="24" :sm="12" :md="8">
        <StatCard
          title="最近到期"
          :value="soonestText"
          :value-style="soonestSoon ? { color: 'var(--lab-warn)' } : undefined"
        >
          <template v-if="soonestAt">access token 最早到期的账号</template>
          <span v-else>—</span>
        </StatCard>
      </a-col>
    </a-row>

    <a-alert
      v-if="anyRefreshExpired"
      type="warning"
      show-icon
      class="mt-4"
      message="有账号的 refresh token 已过期"
      :description="refreshExpiredDescription"
    />

    <a-card title="账号凭证" :bordered="false">
      <a-alert v-if="loadErr" type="error" show-icon :message="`读取账号失败：${loadErr}`" />
      <!-- 首次加载中（rowCount 还是 0）时给 spinner，不报「还没有账号」——
           加载窗口里的「还没有」会被读成「确认没有」 -->
      <a-spin v-else-if="loading && !rowCount" size="small" />
      <a-empty v-else-if="!rowCount" :description="emptyText">
        <a-button v-if="isAdmin" type="primary" @click="$emit('goAccounts')">去添加账号</a-button>
      </a-empty>
      <slot v-else />
    </a-card>
  </div>
</template>

<script setup lang="ts">
import PageHeader from '@/components/PageHeader.vue'
import StatCard from '@/components/StatCard.vue'
import { computed } from 'vue'
import { fmtTime } from '@/utils/format'
import { isAdmin } from '@/stores/auth'

interface CredentialStatus {
  ready: boolean
  error: string
  accounts: number
}

const props = withDefaults(defineProps<{
  title: string
  sub: string
  status: CredentialStatus | null
  loading: boolean
  loadErr: string
  rowCount: number
  enabledCount: number
  soonestAt: number | null
  soonestSoon: boolean
  anyRefreshExpired: boolean
  emptyText: string
  refreshExpiredDescription: string
}>(), {})

defineEmits<{ refresh: []; goAccounts: [] }>()

const soonestText = computed(() => (props.soonestAt ? fmtTime(props.soonestAt) : '—'))
</script>
