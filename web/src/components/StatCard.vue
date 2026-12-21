<template>
  <!-- 统计卡：卡片 + a-statistic + 一行灰字说明 + 可选的加载占位。
       这些页面里同一段结构出现几十次（Usage / Points / Dashboard / 登录态），
       各写一份的结果就是 loading 判断、间距、value-style 口径逐渐漂移。
       不碰 a-statistic 本身——precision / suffix / formatter 由插槽透传，
       组件只负责外壳与「加载中不出 0」这条统一规则。 -->
  <a-card :bordered="bordered" class="h-full">
    <a-spin v-if="loading" size="small" />
    <template v-else>
      <a-statistic
        :title="title"
        :value="value"
        :precision="precision"
        :value-style="valueStyle"
        :formatter="formatter"
      >
        <template v-if="$slots.suffix" #suffix><slot name="suffix" /></template>
      </a-statistic>
      <div v-if="$slots.default" class="text-xs text-slate-500 mt-2"><slot /></div>
    </template>
  </a-card>
</template>

<script setup lang="ts">
import type { CSSProperties } from 'vue'
// value 刻意不限 number：现有页面大量传 '—' / '就绪' / '运行中' 这类文案，
// a-statistic 本身接受 string | number。
withDefaults(defineProps<{
  title: string
  value: string | number
  precision?: number
  valueStyle?: CSSProperties
  formatter?: (value: string | number) => string
  loading?: boolean
  bordered?: boolean
}>(), { precision: undefined, valueStyle: undefined, formatter: undefined, loading: false, bordered: false })
</script>
