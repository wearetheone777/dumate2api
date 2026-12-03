<template>
  <!-- 统一空态四态：正在读取 / 读取失败 / 当前筛选太窄 / 真没数据。
       69 处 a-empty 里有相当一部分把「读取中」写成「还没有」——用户会把加载
       窗口当故障、把失败当空配置。组件不发明文案，只把四种状态的位置固定下来：
       error 优先，其次 loading，再次 filter，最后才是空数据 + 操作按钮。

       「筛选太窄」单独成一态：筛选后无结果与「本来就没有数据」用户该做的
       动作完全不同（放宽条件 vs 去创建/添加），混同会让用户以为数据没了。 -->
  <a-spin v-if="loading" size="small" />
  <a-empty v-else-if="error" :description="error" />
  <a-empty v-else-if="narrow" :description="narrow">
    <slot name="narrow" />
  </a-empty>
  <a-empty v-else-if="!count" :description="description">
    <slot />
  </a-empty>
  <slot v-else name="content" />
</template>

<script setup lang="ts">
withDefaults(defineProps<{
  /** 已加载的数据条数。0 = 真没数据；loading/error/narrow 优先于它 */
  count: number
  description: string
  loading?: boolean
  error?: string
  /**
   * 「当前筛选太窄」提示文案。给了就进这一态（优先于真没数据）。
   * 判据由调用方给——本组件不猜「是不是筛选太窄」：真没数据与筛选太窄
   * 在数据层长得一样（都是 0 条），只有调用方知道当前有没有生效的筛选。
   */
  narrow?: string
}>(), { loading: false, error: '', narrow: '' })
</script>
