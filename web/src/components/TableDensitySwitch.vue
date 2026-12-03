<template>
  <!-- 表格行密度切换。用 LabSelect 承载（沿用它的视觉隐藏 label + 信号色
       聚焦环，保证屏幕阅读器能读出「这是表格密度切换」）。
       只改 a-table 的行高档位，不改任何数据与排序——密度是纯展示开关。 -->
  <LabSelect label="表格行密度" v-model:value="tableDensity" size="small" style="width: 96px" :options="DENSITY_OPTIONS" />
</template>

<script setup lang="ts">
import LabSelect from '@/components/LabSelect.vue'
import { tableDensity, DENSITY_OPTIONS } from '@/stores/table'
</script>
