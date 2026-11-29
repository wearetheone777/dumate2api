import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import path from 'path'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // 通道能力声明（批次二十二）：与 tsconfig 的 @def/channels 同一映射——
      // JSON 在仓库根，web 与后端 src 共享同一份事实
      '@def/channels': path.resolve(__dirname, '../channels.def.json'),
    },
  },
  build: {
    rollupOptions: {
      output: {
        // 手动分包：antd/vue 系依赖几乎不随业务改动，独立成块后浏览器可以
        // 长期缓存——业务代码一改不再让用户重下 1.6MB 的入口块
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined
          if (id.includes('echarts') || id.includes('zrender')) return 'echarts'
          if (id.includes('ant-design-vue') || id.includes('@ant-design') || id.includes('@ant-design-icons')) return 'antd'
          if (id.includes('/@vue/') || id.includes('node_modules/vue/') || id.includes('vue-router')) return 'vue'
          return 'vendor'
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:9081',
        changeOrigin: true,
      },
    },
  },
})
