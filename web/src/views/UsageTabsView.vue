<template>
  <div class="page">
    <!-- 聚合（usage）与明细（reqlogs）同一数据源 requests.jsonl 的两个视角，
         合并成一页两个 tab（2026-11-29 侧栏精简）。tab 写进 query：
         旧书签 /#/reqlogs 经路由重定向落到 ?tab=reqlogs，可直接深链 -->
    <a-tabs v-model:activeKey="tab" size="small" @change="onTabChange">
      <a-tab-pane key="usage" tab="聚合统计">
        <UsageView v-if="visited.has('usage')" />
      </a-tab-pane>
      <a-tab-pane key="reqlogs" tab="请求明细">
        <ReqLogsView v-if="visited.has('reqlogs')" />
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent, reactive, watch } from 'vue'
import { useTabQuery } from '@/utils/useTabQuery'

// 两个 tab 各自挂载重量级页面（聚合页有多张 ECharts，明细页有服务端分页表格）。
// 首屏只挂载当前 tab；另一个 tab 首次点到才加载/挂载，之后保留本地状态。
// 用异步组件而非静态 import：Vite 会把两页拆成独立 chunk，进 /usage 不再
// 顺便下载请求明细页的代码（路由级懒加载已覆盖页面，这里补 tab 级）。
const UsageView = defineAsyncComponent(() => import('./UsageView.vue'))
const ReqLogsView = defineAsyncComponent(() => import('./ReqLogsView.vue'))

const tab = useTabQuery(['usage', 'reqlogs'])
const visited = reactive(new Set<string>([tab.value]))
// 深链/后退改 query 时 useTabQuery 会改 tab 但不走 @change，补一处 watch
watch(tab, (t) => visited.add(t))
function onTabChange(key: string | number) { visited.add(String(key)) }
</script>
