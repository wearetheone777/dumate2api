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
import { useTabQuery } from '@/utils/useTabQuery'
import PointsView from './PointsView.vue'
import BalanceTrendView from './BalanceTrendView.vue'

const tab = useTabQuery(['points', 'balance'])
</script>
