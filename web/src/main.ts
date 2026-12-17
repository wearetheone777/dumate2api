import { createApp } from 'vue'
import message from 'ant-design-vue/es/message'
import 'ant-design-vue/dist/reset.css'
import './style.css'
import App from './App.vue'
import router from './router'
import { initTheme } from './stores/theme'
import { startClock } from './utils/clock'
import { installTableScope } from './utils/tableScope'
import { registerAntd } from './components/antd'

// 必须在 mount 之前定主题：否则首帧会按浅色渲染一次再翻成深色（白闪）。
// index.html 里另有一小段同步脚本做同一件事，用来覆盖「JS 包还没下载完」的窗口。
initTheme()
// 共享「现在」时钟：到期/新鲜度 computed 用，跨过阈值时自动失效
startClock()

const app = createApp(App)

// 全局错误兜底：没有它，组件渲染/生命周期里的未捕获异常只有一个
// console.error——页面停在半渲染或空白态，用户不知道发生了什么、
// 也不知道刷新能救。这里不打断流程，只做**限频**的通知（10s 一条，
// 防止错误风暴时 toast 刷屏）；真正的错误明细仍走 console 供排查。
// 注意：渲染错误发生后对应子树仍是坏的，通知的定位是「告诉你该刷新了」，
// 不是恢复现场。unhandledrejection 兜住绕过 Vue 的游离 Promise。
let lastErrorNotify = 0
function notifyErrorOnce(err: unknown, source: string) {
  const now = Date.now()
  if (now - lastErrorNotify < 10000) return
  lastErrorNotify = now
  const msg = err instanceof Error ? err.message : String(err)
  try {
    message.error(`${source}：${msg.slice(0, 120)}（可刷新页面恢复）`)
  } catch { /* 通知本身失败不影响主流程 */ }
}
app.config.errorHandler = (err, _instance, info) => {
  console.error(`[vue:${info}]`, err)
  notifyErrorOnce(err, '页面出错')
}
window.addEventListener('unhandledrejection', (ev) => {
  console.error('[unhandledrejection]', ev.reason)
  notifyErrorOnce(ev.reason, '页面出错')
})

// AntD 按需注册：只装项目真正用到的 37 个组件（见 components/antd.ts）。
// 全量注册会把 antd 的每个组件都打进首屏入口块（实测 1,339.87 kB），
// 其中 Affix/Calendar/Carousel/Tree/Typography 等几十个一次都没用过。
registerAntd(app)

function mount() {
  app.use(router).mount('#app')

  // 表头 scope 后处理：AntD 不给 <th> 输出 scope，屏幕阅读器在长表里
  // 读不出列名。装在 mount 之后（要观察后续渲染出的表格）。
  installTableScope()
}

// 开发态假数据（`npm run dev:mock`）：用一批写死的数据顶替后端，页面有内容可看。
// 两个条件在普通构建里都被静态折叠成 false，mock 目录整个不进产物。
// 必须先装拦截再挂载——路由守卫的首次导航就会请求 /auth/me，晚一步就漏到网络。
if (import.meta.env.DEV && import.meta.env.MODE === 'mock') {
  import('@/mock')
    .then((m) => m.installMock())
    .then(mount)
    .catch((e) => {
      console.error('[mock] 假数据装载失败', e)
      mount()
    })
} else {
  mount()
}
