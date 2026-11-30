<template>
  <div class="page">
    <!-- 备份与还原（分区导出/导入）与存储管理（data/ 体量视图与清理）管的都是
         data/ 目录这一件事，合并成一页。整页 admin 专属（路由 meta 拦 viewer） -->
    <a-tabs v-model:activeKey="tab" size="small">
      <a-tab-pane key="backup" tab="备份与还原">
        <BackupView />
      </a-tab-pane>
      <a-tab-pane key="storage" tab="存储管理">
        <StorageView />
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="ts">
import { useTabQuery } from '@/utils/useTabQuery'
import BackupView from './BackupView.vue'
import StorageView from './StorageView.vue'

const tab = useTabQuery(['backup', 'storage'])
</script>
