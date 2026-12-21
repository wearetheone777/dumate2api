<template>
  <!-- token 到期标签：三份登录态页里「有效 / 已过期 + 时间戳」的同一段逻辑。
       新鲜的旧错误要标红、陈旧错误降灰，判据统一走 utils/lastError——
       每份页面各写一遍迟早有一份把「无时间戳」判成当前故障。 -->
  <span>
    <StatusTag
      v-if="missing"
      :value="null"
      :unknown-text="missingText"
      unknown-color="green"
    />
    <StatusTag
      v-else
      :value="ts == null ? null : !expired"
      unknown-text="未知"
      true-text="有效"
      :false-text="falseText"
      true-color="green"
      false-color="red"
      unknown-color="default"
    />
    <div class="text-xs text-slate-400 mt-1 num">
      {{ ts ? fmtTime(ts) : '—' }}
    </div>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import StatusTag from '@/components/StatusTag.vue'
import { fmtTime } from '@/utils/format'
import { nowTick } from '@/utils/clock'

const props = withDefaults(defineProps<{
  ts: number | null | undefined
  /** 已过期时的文案：原三份登录态页都是「已过期」，StatusTag 默认是「停用」
      （面向启停场景），这里必须显式给，否则过期 token 显示成「停用」 */
  falseText?: string
  /** 没有 refresh token 时按原页面口径显示绿底「缺失」，不误报成「有效」 */
  missing?: boolean
  missingText?: string
  now?: number
}>(), {
  falseText: '已过期',
  missing: false,
})
// 必须是 computed：模板里传的是取值而不是函数引用，
// 写成普通函数会导致 `!expired` 恒为 false（函数引用永远为真值），标签全显示「已过期」
// nowTick 是响应式依赖：只读 Date.now() 的话 Vue 会缓存结果，
// 到期时间点跨过之后标签仍显示「有效」
const expired = computed(() => !!props.ts && (props.now ?? nowTick.value) >= props.ts)
</script>
