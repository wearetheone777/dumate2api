import { createRouter, createWebHashHistory } from 'vue-router'
import { auth } from '@/stores/auth'

const Login = () => import('@/views/LoginView.vue')
const MainLayout = () => import('@/layouts/MainLayout.vue')
const Dashboard = () => import('@/views/DashboardView.vue')
const Models = () => import('@/views/ModelsView.vue')
const Keys = () => import('@/views/KeysTabsView.vue')
const Account = () => import('@/views/AccountView.vue')
const Points = () => import('@/views/PointsTabsView.vue')
const WebAccounts = () => import('@/views/WebAccountsView.vue')
const Usage = () => import('@/views/UsageTabsView.vue')
const ChatLab = () => import('@/views/ChatLabView.vue')
const Media = () => import('@/views/MediaView.vue')
const Users = () => import('@/views/UsersView.vue')
const Ops = () => import('@/views/OpsTabsView.vue')
const TraeRuntime = () => import('@/views/TraeRuntimeView.vue')
const QoderRuntime = () => import('@/views/QoderRuntimeView.vue')
const ModelRules = () => import('@/views/ModelRulesView.vue')
const DataManage = () => import('@/views/DataTabsView.vue')
const ChannelPolicy = () => import('@/views/ChannelPolicyView.vue')

const router = createRouter({
  history: createWebHashHistory(),
  // 切页回顶：否则从长页（如模型管理 6000px）滚到深处点别的菜单，
  // 新页面会从页面中部开始看——SPA 不加这个就是默认保留滚动位置
  scrollBehavior() {
    return { top: 0 }
  },
  routes: [
    { path: '/login', component: Login, meta: { public: true } },
    {
      path: '/',
      component: MainLayout,
      children: [
        { path: '', component: Dashboard, meta: { title: '仪表盘', key: 'dashboard' } },
        { path: 'models', component: Models, meta: { title: '模型管理', key: 'models' } },
        { path: 'keys', component: Keys, meta: { title: 'API Key', key: 'keys' } },
        { path: 'account', component: Account, meta: { title: '登录态', key: 'account' } },
        { path: 'points', component: Points, meta: { title: '积分明细', key: 'points' } },
        { path: 'web-accounts', component: WebAccounts, meta: { title: '账号管理', key: 'web-accounts' } },
        // 侧栏精简（2026-11-29）：聚合与明细同一数据源（requests.jsonl）合并成一页
        // 两个 tab；旧地址 #/reqlogs 重定向保书签
        { path: 'usage', component: Usage, meta: { title: '用量统计', key: 'usage' } },
        { path: 'reqlogs', redirect: { path: '/usage', query: { tab: 'reqlogs' } } },
        { path: 'chatlab', component: ChatLab, meta: { title: '聊天测试台', key: 'chatlab', adminOnly: true } },
        // 媒体与搜索：生图/TTS/视频（搭子）+ 联网搜索/图搜（千问）。通道无关的
        // 工具页（与 chatlab 同定位：走管理端会话、消耗真实额度），admin 专属
        { path: 'media', component: Media, meta: { title: '媒体与搜索', key: 'media', adminOnly: true } },
        // 接入配置并入 API Key 页（tab）：写本机客户端文件，viewer 不可见。
        // 余额趋势并入积分明细页（tab）。旧地址都重定向保书签
        { path: 'balance-trend', redirect: { path: '/points', query: { tab: 'balance' } } },
        { path: 'setup', redirect: { path: '/keys', query: { tab: 'setup' } } },
        { path: 'users', component: Users, meta: { title: '账户管理', key: 'users', adminOnly: true } },
        // 运维 = 运行日志 + 告警与指标 合并页。日志 admin 专属（tab 内按角色隐藏），
        // 告警 viewer 可看，所以整页不设 adminOnly
        { path: 'ops', component: Ops, meta: { title: '运维', key: 'ops' } },
        { path: 'logs', redirect: { path: '/ops', query: { tab: 'logs' } } },
        { path: 'alerts', redirect: { path: '/ops', query: { tab: 'alerts' } } },
        // TRAE 运行策略：写运行期配置（降级/Max/护栏/暂停），admin 专属
        { path: 'trae-runtime', component: TraeRuntime, meta: { title: 'TRAE 运行策略', key: 'trae-runtime', adminOnly: true } },
        // 通道风控：写 livecfg 的 throttle 表（并发/间隔/重试/限流上限），admin 专属
        { path: 'channel-policy', component: ChannelPolicy, meta: { title: '通道风控', key: 'channel-policy', adminOnly: true } },
        // Qoder 运行策略：超时/排队/冷却热生效 + 自动签到排程（P0-1/P0-3），admin 专属
        { path: 'qoder-runtime', component: QoderRuntime, meta: { title: 'Qoder 运行策略', key: 'qoder-runtime', adminOnly: true } },
        // WorkBuddy 模型规则：按账号 deny/allow（批次十三），admin 专属
        { path: 'model-rules', component: ModelRules, meta: { title: '模型规则', key: 'model-rules', adminOnly: true } },
        // 数据管理 = 备份与还原 + 存储管理 合并页，admin 专属
        { path: 'data', component: DataManage, meta: { title: '数据管理', key: 'data', adminOnly: true } },
        { path: 'backup', redirect: { path: '/data', query: { tab: 'backup' } } },
        { path: 'storage', redirect: { path: '/data', query: { tab: 'storage' } } },
        // 「任务记录」已并入「积分明细」（见 CLAUDE.md）。这里保留重定向：
        // 旧书签、浏览器历史、后退键都会命中 #/records，没有它会渲染成空白页
        // （MainLayout 在、<router-view/> 空），只有一个 console 警告。
        { path: 'records', redirect: '/points' },
        // 兜底：任何未知路径回仪表盘。不加的话同样是白屏。
        { path: ':pathMatch(.*)*', redirect: '/' },
      ],
    },
  ],
})

router.beforeEach(async (to) => {
  if (to.meta.public) return true
  if (!auth.user) await auth.load()
  if (!auth.user) return { path: '/login' }
  // adminOnly 页面（账户管理）对 viewer 回仪表盘——服务端也拦（403），
  // 这里只是别让用户停在一个必然失败的页面上
  if (to.meta.adminOnly && auth.user.role !== 'admin') return { path: '/' }
  return true
})

// 浏览器标签页标题跟随页面：多页签工作时（比如同时开着积分明细和运行日志）
// 靠它分辨哪个标签是哪页。面包屑用的同一份 meta.title，单一来源
const BASE_TITLE = 'DuMate 控制台'
router.afterEach((to) => {
  const t = to.meta.title as string | undefined
  document.title = t ? `${t} · ${BASE_TITLE}` : BASE_TITLE
})

export default router
