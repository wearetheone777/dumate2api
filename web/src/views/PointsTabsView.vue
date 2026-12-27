<template>
  <div class="page">
    <!-- 积分明细（本通道账）与余额趋势（全通道账）都是「钱」视图，合并成一页。
         两套账的数字不能相加（口径见 CLAUDE.md），tab 分开就是提醒 -->
    <a-tabs v-model:activeKey="tab" size="small" @change="onTabChange">
      <a-tab-pane key="points" tab="积分明细">
        <PointsView v-if="visited.has('points')" />
      </a-tab-pane>
      <a-tab-pane key="balance" tab="余额趋势 · 全通道">
        <BalanceTrendView v-if="visited.has('balance')" />
      </a-tab-pane>
      <!-- 倍率账本（P1 / issue #32）：余额趋势回答「烧了多少」，这一页回答
           「为什么烧得这么快」——实测积分/千token 随时间怎么走。同为「钱」视图，
           并入本页而不是新开侧栏项（菜单按通道过滤，多一个入口不如一个 tab 清楚） -->
      <a-tab-pane key="rate-ledger" tab="倍率账本 · 搭子">
        <DumateRateLedgerView v-if="visited.has('rate-ledger')" />
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent, reactive, watch } from 'vue'
import { useTabQuery } from '@/utils/useTabQuery'

// 积分明细是 2551 行的重页（多通道表格 + ECharts + ReconcileCard），
// 余额趋势与倍率账本都是独立轻量页。首屏只挂当前 tab，其余首次点到再加载。
const PointsView = defineAsyncComponent(() => import('./PointsView.vue'))
const BalanceTrendView = defineAsyncComponent(() => import('./BalanceTrendView.vue'))
const DumateRateLedgerView = defineAsyncComponent(() => import('./DumateRateLedgerView.vue'))

const tab = useTabQuery(['points', 'balance', 'rate-ledger'])
const visited = reactive(new Set<string>([tab.value]))
// 深链/后退改 query 时 useTabQuery 会改 tab 但不走 @change，补一处 watch
watch(tab, (t) => visited.add(t))
function onTabChange(key: string | number) { visited.add(String(key)) }
</script>
