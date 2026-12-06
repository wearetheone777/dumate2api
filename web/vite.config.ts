import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import path from 'path'

// `--mode mock`（npm run dev:mock）= 前端假数据模式。代理指向死端口 9：
// 没被假数据拦到的请求只会得到 ECONNREFUSED，不可能漏到真实的 9081（生产数据）
export default defineConfig(({ mode }) => ({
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
          // 图标不单独拆：实测拆出会形成 icons↔antd 循环块警告，不值得为
          // 102KB 的稳定缓存冒初始化顺序的风险
          if (id.includes('ant-design-vue') || id.includes('@ant-design')) return 'antd'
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
        target: mode === 'mock' ? 'http://127.0.0.1:9' : 'http://127.0.0.1:9081',
        changeOrigin: true,
      },
    },
  },
}))
