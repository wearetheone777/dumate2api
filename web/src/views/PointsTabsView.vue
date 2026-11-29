<template>
  <div class="page">
    <!-- 积分明细（本通道账）与余额趋势（全通道账）都是「钱」视图，合并成一页。
         两套账的数字不能相加（口径见 CLAUDE.md），tab 分开就是提醒 -->
    <a-tabs v-model:activeKey="tab" size="small">
      <a-tab-pane key="points" tab="积分明细">
        <PointsView />
      </a-tab-pane>
      <a-tab-pane key="balance" tab="余额趋势 · 全通道">
        <BalanceTrendView />
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import PointsView from './PointsView.vue'
import BalanceTrendView from './BalanceTrendView.vue'

const route = useRoute()
const router = useRouter()

const TABS = ['points', 'balance']
function initial(): string {
  const t = String(route.query.tab || '')
  return TABS.includes(t) ? t : 'points'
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
