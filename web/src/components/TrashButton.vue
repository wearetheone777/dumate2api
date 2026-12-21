<template>
  <!-- 回收站入口（批次十六）：按钮与抽屉自包含，谁放在自己的 PageHeader
       #actions 里，抽屉就按谁的 channel 取数。恢复成功向上抛 restored，
       由宿主自己决定怎么刷新列表（调 load 或重挂）。 -->
  <a-button v-if="isAdmin" size="small" class="ghost-btn" @click="open = true">
    <template #icon><DeleteOutlined /></template>
    回收站
  </a-button>
  <TrashDrawer v-model:open="open" :channel="channel" @restored="emit('restored')" />
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { DeleteOutlined } from '@ant-design/icons-vue'
import TrashDrawer from '@/components/TrashDrawer.vue'
import { isAdmin } from '@/stores/auth'
import type { TrashChannel } from '@/api/trash'

defineProps<{ channel: TrashChannel }>()
const emit = defineEmits<{ (e: 'restored'): void }>()
const open = ref(false)
</script>
