<template>
  <div class="page">
    <!-- 运行日志（进程 console）与运维告警（规则阈值 + 指标端点）同属运维观测，
         合并成一页。日志写的是管理端自己的进程（admin 专属），告警 viewer 可看
         （阈值只读禁用），所以 logs tab 按角色隐藏——viewer 打开 /ops 直接看告警 -->
    <a-tabs v-model:activeKey="tab" size="small" @change="onTabChange">
      <a-tab-pane v-if="isAdmin" key="logs" tab="运行日志">
        <ServerLogsView v-if="visited.has('logs')" />
      </a-tab-pane>
      <a-tab-pane key="alerts" tab="告警与指标">
        <OpsAlertsView v-if="visited.has('alerts')" />
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent, reactive, watch } from 'vue'
import { isAdmin } from '@/stores/auth'
import { useTabQuery } from '@/utils/useTabQuery'

// 运行日志页一挂载就建 SSE 长连接，viewer 根本看不到这个 tab；
// 改成首次点到才加载挂载，避免 /ops 页面每次都开一条无用 SSE。
const ServerLogsView = defineAsyncComponent(() => import('./ServerLogsView.vue'))
const OpsAlertsView = defineAsyncComponent(() => import('./OpsAlertsView.vue'))

// isAdmin 是 ComputedRef：script 层不会自动解包，必须取 .value——漏了它
// 会恒走 truthy 分支，viewer 的 tabs 里混入隐藏的 logs，落到空白 tab 上。
const tab = useTabQuery(isAdmin.value ? ['logs', 'alerts'] : ['alerts'])
const visited = reactive(new Set<string>([tab.value]))
// 深链/后退改 query 时 useTabQuery 会改 tab 但不走 @change，补一处 watch
watch(tab, (t) => visited.add(t))
function onTabChange(key: string | number) { visited.add(String(key)) }
</script>
