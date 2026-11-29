<template>
  <div class="page">
    <!-- 密钥（网关鉴权）与接入配置（写本机客户端文件）回答同一个问题——
         「客户端怎么用上网关」，合并成一页。接入配置写真实文件，viewer 不可见 -->
    <a-tabs v-model:activeKey="tab" size="small">
      <a-tab-pane key="keys" tab="密钥管理">
        <KeysView />
      </a-tab-pane>
      <a-tab-pane v-if="isAdmin" key="setup" tab="接入配置">
        <AgentSetupView />
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="ts">
import { isAdmin } from '@/stores/auth'
import { useTabQuery } from '@/utils/useTabQuery'
import KeysView from './KeysView.vue'
import AgentSetupView from './AgentSetupView.vue'

const tab = useTabQuery(isAdmin ? ['keys', 'setup'] : ['keys'])
</script>
