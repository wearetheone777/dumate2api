<template>
  <!-- 长错误文本单元格：单行截断 + 悬浮看全文 + 点开复制。
       上游错误信封（10605 排队、JSON 体、栈文本）动辄几百字，表格列里
       直接 {{ error }} 要么撑破列宽、要么被 CSS 截掉且拿不到全文。
       与 LastErrorCell 的分工：那个是「账号最近错误 + 新鲜度」，这个是
       「本次操作/批量结果的错误」，不猜新鲜度。 -->
  <a-tooltip v-if="message" :title="message" :overlay-style="{ maxWidth: '520px' }">
    <span class="longerr" :class="cls" tabindex="0" role="button"
      :aria-label="`查看完整错误：${message.slice(0, 60)}`"
      @click="copy"
      @keydown.enter.prevent="copy"
      @keydown.space.prevent="copy">
      {{ prefix }}{{ clipped }}
    </span>
  </a-tooltip>
  <span v-else class="text-slate-400">—</span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { App } from '@/components/antd'

const props = withDefaults(defineProps<{
  message: string
  /** 摘要前缀（如账号名），与错误全文一起悬浮展示 */
  prefix?: string
  /** 表格单元格里最多显示多少字（全文进 tooltip / 点击复制） */
  limit?: number
  cls?: string
}>(), { prefix: '', limit: 80, cls: 'text-xs text-red-600' })

const { message: antdMessage } = App.useApp()

const clipped = computed(() => {
  const s = props.message || ''
  return s.length > props.limit ? `${s.slice(0, props.limit)}…` : s
})

async function copy() {
  try {
    await navigator.clipboard.writeText(props.message)
    antdMessage.success('完整错误已复制')
  } catch {
    antdMessage.warning('浏览器不允许复制，请悬浮查看完整错误')
  }
}
</script>

<style scoped>
.longerr {
  display: block;
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: copy;
}
</style>
