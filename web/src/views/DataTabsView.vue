<template>
  <div class="page">
    <!-- 备份与还原（分区导出/导入）与存储管理（data/ 体量视图与清理）管的都是
         data/ 目录这一件事，合并成一页。整页 admin 专属（路由 meta 拦 viewer） -->
    <a-tabs v-model:activeKey="tab" size="small" @change="onTabChange">
      <a-tab-pane key="backup" tab="备份与还原">
        <BackupView v-if="visited.has('backup')" />
      </a-tab-pane>
      <a-tab-pane key="storage" tab="存储管理">
        <StorageView v-if="visited.has('storage')" />
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent, reactive, watch } from 'vue'
import { useTabQuery } from '@/utils/useTabQuery'

// 两个 tab 各打自己的接口且只有其中一个在看，首屏只加载挂载当前 tab。
const BackupView = defineAsyncComponent(() => import('./BackupView.vue'))
const StorageView = defineAsyncComponent(() => import('./StorageView.vue'))

const tab = useTabQuery(['backup', 'storage'])
const visited = reactive(new Set<string>([tab.value]))
// 深链/后退改 query 时 useTabQuery 会改 tab 但不走 @change，补一处 watch
watch(tab, (t) => visited.add(t))
function onTabChange(key: string | number) { visited.add(String(key)) }
</script>
