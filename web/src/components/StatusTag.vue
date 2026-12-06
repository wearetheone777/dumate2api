<template>
  <!-- 布尔状态标签：启用/停用、有效/过期、就绪/不可用……各页此前都是
       `:color="ok ? 'green' : 'default'"` + `{{ ok ? text : offText }}` 两行，
       三份登录态页里还各有一份「有效/已过期」。颜色与文案收敛到一处。 -->
  <a-tag :color="color">{{ label }}</a-tag>
</template>

<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(defineProps<{
  /** 布尔值；传 null/undefined 时显示 unknownText，不猜成 false */
  value: boolean | null | undefined
  trueText?: string
  falseText?: string
  unknownText?: string
  trueColor?: string
  falseColor?: string
  unknownColor?: string
  /** 反转配色（例如「异常」为红、「正常」为绿） */
  invert?: boolean
}>(), {
  trueText: '启用', falseText: '停用', unknownText: '—',
  trueColor: 'green', falseColor: 'default', unknownColor: 'default',
  invert: false,
})

const label = computed(() =>
  props.value == null ? props.unknownText
    : props.value ? props.trueText : props.falseText,
)
const color = computed(() => {
  if (props.value == null) return props.unknownColor
  const c = props.value ? props.trueColor : props.falseColor
  if (!props.invert) return c
  return c === 'green' ? 'red' : c === 'red' ? 'green' : c
})
</script>
