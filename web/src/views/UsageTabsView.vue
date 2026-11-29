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
import { ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import UsageView from './UsageView.vue'
import ReqLogsView from './ReqLogsView.vue'

const route = useRoute()
const router = useRouter()

const TABS = ['usage', 'reqlogs']
function initial(): string {
  const t = String(route.query.tab || '')
  return TABS.includes(t) ? t : 'usage'
}
const tab = ref(initial())

// 手改 URL（书签/后退）时跟随；tab 切换时把状态写回 query（replace 不堆历史）
watch(() => route.query.tab, (v) => {
  const t = String(v || '')
  if (TABS.includes(t) && t !== tab.value) tab.value = t
})
watch(tab, (t) => {
  if (String(route.query.tab || '') !== t) router.replace({ query: { ...route.query, tab: t } })
})
</script>
