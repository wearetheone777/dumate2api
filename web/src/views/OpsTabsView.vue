<template>
  <div class="page">
    <!-- 运行日志（进程 console）与运维告警（规则阈值 + 指标端点）同属运维观测，
         合并成一页。日志写的是管理端自己的进程（admin 专属），告警 viewer 可看
         （阈值只读禁用），所以 logs tab 按角色隐藏——viewer 打开 /ops 直接看告警 -->
    <a-tabs v-model:activeKey="tab" size="small">
      <a-tab-pane v-if="isAdmin" key="logs" tab="运行日志">
        <ServerLogsView />
      </a-tab-pane>
      <a-tab-pane key="alerts" tab="告警与指标">
        <OpsAlertsView />
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { isAdmin } from '@/stores/auth'
import ServerLogsView from './ServerLogsView.vue'
import OpsAlertsView from './OpsAlertsView.vue'

const route = useRoute()
const router = useRouter()

const TABS = isAdmin ? ['logs', 'alerts'] : ['alerts']
function initial(): string {
  const t = String(route.query.tab || '')
  return TABS.includes(t) ? t : TABS[0]
}
const tab = ref(initial())

watch(() => route.query.tab, (v) => {
  const t = String(v || '')
  if (TABS.includes(t) && t !== tab.value) tab.value = t
})
watch(tab, (t) => {
  if (String(route.query.tab || '') !== t) router.replace({ query: { ...route.query, tab: t } })
})
</script>
