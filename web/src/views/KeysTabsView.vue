<template>
  <div class="page">
    <!-- 密钥（网关鉴权）与接入配置（写本机客户端文件）回答同一个问题——
         「客户端怎么用上网关」，合并成一页。接入配置写真实文件，viewer 不可见 -->
    <a-tabs v-model:activeKey="tab" size="small" @change="onTabChange">
      <a-tab-pane key="keys" tab="密钥管理">
        <KeysView v-if="visited.has('keys')" />
      </a-tab-pane>
      <a-tab-pane v-if="isAdmin" key="setup" tab="接入配置">
        <AgentSetupView v-if="visited.has('setup')" />
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent, reactive, watch } from 'vue'
import { isAdmin } from '@/stores/auth'
import { useTabQuery } from '@/utils/useTabQuery'

// 接入配置只有 admin 可见且并非每次都会用，动态 import 避免 viewer
// 首屏下载它（它自带 diff 预览等逻辑）。已访问过的 tab 保留本地状态。
const KeysView = defineAsyncComponent(() => import('./KeysView.vue'))
const AgentSetupView = defineAsyncComponent(() => import('./AgentSetupView.vue'))

// isAdmin 是 ComputedRef：script 层不会自动解包，必须取 .value——漏了它
// viewer 的 tabs 里会混入隐藏的 setup，深链 #/setup 时落到空白 tab 上。
const tab = useTabQuery(isAdmin.value ? ['keys', 'setup'] : ['keys'])
const visited = reactive(new Set<string>([tab.value]))
// 深链/后退改 query 时 useTabQuery 会改 tab 但不走 @change，补一处 watch
watch(tab, (t) => visited.add(t))
function onTabChange(key: string | number) { visited.add(String(key)) }
</script>
