<template>
  <!-- 错误横幅：读取失败 / 操作失败时的一行 a-alert。
       各页此前写法高度一致（type + show-icon + :message + class），只有文案不同；
       type 不硬编码成 error——部分失败与「未知」用 warning 才不会说谎。 -->
  <a-alert v-if="message" :type="type" show-icon :class="cls" :style="alertStyle" :message="message">
    <template v-if="$slots.description" #description><slot name="description" /></template>
  </a-alert>
</template>

<script setup lang="ts">
withDefaults(defineProps<{
  message: string
  type?: 'error' | 'warning' | 'info' | 'success'
  cls?: string
  /** 内联样式（账号卡里的紧凑横幅用 padding: 4px 8px） */
  alertStyle?: string
}>(), { type: 'error', cls: '', alertStyle: undefined })
</script>
