<template>
  <!-- 视觉隐藏的 label + AntD Select。
       为什么不用 aria-label 直接写在 a-select 上：AntD Vue 4 的 Select 不把
       该属性透传给内部 input（查 vc-select/Selector/Input.js：aria 属性写死
       在 inputProps 里，attrs 虽在其后展开但 BaseSelect 不把 attrs 传给
       Selector）。实测 CDP 无障碍树里 combobox 的 name 是空串——屏幕阅读器
       读不出「这是时间范围筛选」。用 label 包裹后隐式关联生效（name 变成
       label 文本），这是 HTML 原生机制，不依赖组件库。
       label 文本视觉隐藏：筛选器本身有可见文字或上下文说明，不重复占位。 -->
  <label class="lab-select">
    <span class="lab-select-label">{{ label }}</span>
    <a-select v-bind="$attrs" :value="value" @update:value="onChange" @change="onChange">
      <slot />
    </a-select>
  </label>
</template>

<script setup lang="ts">
defineOptions({ inheritAttrs: false })
defineProps<{
  /** 屏幕阅读器读到的控件名（视觉隐藏） */
  label: string
  value?: any
}>()
// AntD Select 同时发 update:value 与 change；这里两个都转发——组件只 emit
// update:value 时，调用方写的 @change 永远不触发（ReconcileCard 的「对账窗口」
// 切换后不重新拉数据就是踩了这个坑）。两个事件都带同一个新值，重复触发无害。
const emit = defineEmits<{
  (e: 'update:value', v: any): void
  (e: 'change', v: any): void
}>()
function onChange(v: any) {
  emit('update:value', v)
  emit('change', v)
}
</script>

<style scoped>
.lab-select {
  display: inline-flex;
  align-items: center;
  /* label 包裹会让 inline 元素参与布局，显式保持原有尺寸行为 */
  gap: 0;
  border-radius: var(--lab-radius-sm);
}
/* AntD Select 的聚焦态只改边框，键盘用户看不清。label 包裹层补一圈
   信号色描环——focus-within 让键盘进到内部 input 时也能看见。 */
.lab-select:focus-within {
  outline: 2px solid var(--lab-primary);
  outline-offset: 2px;
}
.lab-select:focus-within :deep(.ant-select-selector) {
  box-shadow: none !important;
}
/* 视觉隐藏但屏幕阅读器可读（clip 而非 display:none——后者会移出无障碍树） */
.lab-select-label {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
