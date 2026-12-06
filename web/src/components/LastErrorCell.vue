<template>
  <!-- 账号最近错误（表格列 / 详情里共用）：单行截断 + 悬浮看全文。
       Qoder / TRAE / WorkBuddy 三份登录态页此前各写了一份完全相同的
       err-clip 样式与 lastError 新鲜度判断（还有 Dashboard 一份变体）。 -->
  <span v-if="message"
    class="err-clip"
    :class="fresh ? 'text-xs text-red-600' : 'text-xs text-slate-500'"
    :title="`${when}${message}`">
    <span class="text-slate-500">{{ when }}</span>{{ message }}
  </span>
  <span v-else class="text-slate-400">—</span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { lastErrorFresh, errorWhen, type HasLastError } from '@/utils/lastError'

const props = defineProps<{
  account: HasLastError
  now?: number
}>()

const fresh = computed(() => lastErrorFresh(props.account, props.now ?? Date.now()))
const when = computed(() => errorWhen(props.account.lastErrorAt, props.now ?? Date.now()))
const message = computed(() => props.account.lastError || '')
</script>

<style scoped>
/* 上游错误体是整段 JSON（10605 信封等），不截断会把表格撑出横向滚动；
   换行也不是答案——列表页要的是扫一眼知道「哪个号最近报过什么」，全文进 title */
.err-clip {
  display: block;
  max-width: 360px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: help;
}
</style>
