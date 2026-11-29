<template>
  <div class="page">
    <!-- 聚合（usage）与明细（reqlogs）同一数据源 requests.jsonl 的两个视角，
         合并成一页两个 tab（2026-11-29 侧栏精简）。tab 写进 query：
         旧书签 /#/reqlogs 经路由重定向落到 ?tab=reqlogs，可直接深链 -->
    <a-tabs v-model:activeKey="tab" size="small">
      <a-tab-pane key="usage" tab="聚合统计">
        <UsageView />
      </a-tab-pane>
      <a-tab-pane key="reqlogs" tab="请求明细">
        <ReqLogsView />
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="ts">
import { useTabQuery } from '@/utils/useTabQuery'
import UsageView from './UsageView.vue'
import ReqLogsView from './ReqLogsView.vue'

const tab = useTabQuery(['usage', 'reqlogs'])
</script>
