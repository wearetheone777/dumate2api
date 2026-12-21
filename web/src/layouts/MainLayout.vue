<template>
  <a-layout class="min-h-screen lab-shell" :class="{ 'reading-mode': readingMode, 'nav-open': mobileNavOpen }">
    <a-layout-sider
      id="lab-sider"
      v-model:collapsed="siderCollapsed"
      :collapsible="!readingMode"
      :width="216"
      breakpoint="md"
      class="lab-sider"
      :class="{ 'mobile-open': mobileNavOpen }"
    >
      <div class="lab-logo">
        <span class="logo-mark"><AppLogo :size="19" /></span>
        <span v-if="!siderCollapsed" class="logo-text">DuMate<span class="logo-accent">控制台</span></span>
      </div>
      <a-menu theme="light" mode="inline" :selected-keys="selectedKeys" @click="onMenu">
        <!-- 侧栏平铺不折叠（2026-11-29 用户要求「不要折叠，精简合并」）。演进：
             平铺 20 项（用户嫌凌乱）→ 批次二十七收进「更多/系统」折叠组（用户不要
             折叠）→ 现在：**先合并页面再平铺**——用量统计+请求日志、积分明细+余额
             趋势、API Key+接入配置、运维(日志+告警)、数据管理(备份+存储) 五组合并
             （各组合并理由见对应 *TabsView.vue 头注释），19 项 → 14 项，功能一个不删。
             旧路由（/reqlogs /balance-trend /setup /logs /alerts /backup /storage）
             全部重定向到合并页对应 tab，书签不断。viewer 下 admin 项隐藏，
             通道专属页（TRAE/Qoder 策略、模型规则）只在本通道出现 -->
        <a-menu-item v-if="showMenu('dashboard')" key="dashboard">
          <template #icon><DashboardOutlined /></template>
          <span>仪表盘</span>
        </a-menu-item>
        <a-menu-item v-if="showMenu('usage')" key="usage">
          <template #icon><BarChartOutlined /></template>
          <span>用量统计</span>
        </a-menu-item>
        <!-- 聊天测试台只对 admin 有意义：真实消耗积分（与管理端同账号池），
             服务端把它的 POST 归入普通写操作（viewer 403）。路由已标
             adminOnly，菜单这里同样按角色隐藏——不然 viewer 点进去是
             一个满屏可发、发了必失败的页面 -->
        <a-menu-item v-if="isAdmin && showMenu('chatlab')" key="chatlab">
          <template #icon><CommentOutlined /></template>
          <span>聊天测试台</span>
        </a-menu-item>
        <!-- 媒体与搜索：生图/TTS/视频 + 联网搜索/图搜（批次二十六）。与
             chatlab 同定位（真实消耗、admin 专属），通道无关所以不走
             menuKeys 白名单 -->
        <a-menu-item v-if="isAdmin" key="media">
          <template #icon><PictureOutlined /></template>
          <span>媒体与搜索</span>
        </a-menu-item>
        <a-menu-item v-if="showMenu('models')" key="models">
          <template #icon><DeploymentUnitOutlined /></template>
          <span>模型管理</span>
        </a-menu-item>
        <!-- API Key（含接入配置 tab）：密钥与「客户端怎么接入」是同一件事 -->
        <a-menu-item v-if="showMenu('keys')" key="keys">
          <template #icon><KeyOutlined /></template>
          <span>API Key</span>
        </a-menu-item>
        <a-menu-item v-if="showMenu('account')" key="account">
          <template #icon><UserOutlined /></template>
          <span>登录态</span>
        </a-menu-item>
        <a-menu-item v-if="showMenu('points')" key="points">
          <template #icon><WalletOutlined /></template>
          <span>积分明细</span>
        </a-menu-item>
        <a-menu-item v-if="showMenu('web-accounts')" key="web-accounts">
          <template #icon><TeamOutlined /></template>
          <a-badge :count="accountAlerts" :show-zero="false" :offset="[10, 0]" :number-style="badgeStyle">
            <span>账号管理</span>
          </a-badge>
        </a-menu-item>
        <!-- 通道风控（P1-9）：并发/间隔/重试/限流上限 + 通道级复位，admin 专属 -->
        <a-menu-item v-if="isAdmin" key="channel-policy">
          <template #icon><SafetyCertificateOutlined /></template>
          <span>通道风控</span>
        </a-menu-item>
        <!-- 通道专属运行页，固定位置（不再随通道漂移）：
             · TRAE 运行策略：写 data/traework-runtime.json（降级 / Max 档 /
               选号策略 / 护栏），只对 TRAE 通道生效
             · Qoder 运行策略：超时/排队/冷却热生效 + 自动签到（P0-1/P0-3）
             · WorkBuddy 模型规则：按账号 deny/allow（批次十三）
             通道级配置套到别的通道上是误导（在搭子页点进去改 TRAE 的
             降级开关，会以为改的是搭子），所以只在对应通道出现 -->
        <a-menu-item v-if="isAdmin && channelStore.current === 'traework'" key="trae-runtime">
          <template #icon><ControlOutlined /></template>
          <span>TRAE 运行策略</span>
        </a-menu-item>
        <a-menu-item v-if="isAdmin && channelStore.current === 'qoder'" key="qoder-runtime">
          <template #icon><ControlOutlined /></template>
          <span>Qoder 运行策略</span>
        </a-menu-item>
        <a-menu-item v-if="isAdmin && channelStore.current === 'workbuddy'" key="model-rules">
          <template #icon><BlockOutlined /></template>
          <span>模型规则</span>
        </a-menu-item>
        <!-- 运维 = 运行日志 + 告警与指标 合并页；logs tab 按角色隐藏（viewer 只看告警）。
             角标沿用原「运维告警」项的未恢复告警数（actionable 口径） -->
        <a-menu-item key="ops">
          <!-- 运维页 = 运行日志 + 告警与指标；CodeOutlined（</>）会被读成「代码」，
               与页面内容冲突，用监控屏图标 -->
          <template #icon><MonitorOutlined /></template>
          <a-badge :count="activeAlertCount" :show-zero="false" :offset="[10, 0]" :number-style="badgeStyle">
            <span>运维</span>
          </a-badge>
        </a-menu-item>
        <!-- 数据管理 = 备份与还原 + 存储管理 合并页（admin 专属，路由 meta 拦 viewer） -->
        <a-menu-item v-if="isAdmin" key="data">
          <template #icon><DatabaseOutlined /></template>
          <span>数据管理</span>
        </a-menu-item>
        <!-- 账户管理只对 admin 有意义（viewer 是只读角色），且与通道无关 -->
        <a-menu-item v-if="isAdmin" key="users">
          <template #icon><UsergroupAddOutlined /></template>
          <span>账户管理</span>
        </a-menu-item>
      </a-menu>
      <div v-if="!siderCollapsed" class="lab-sider-foot">
        <span class="dot" />
        <span>网关控制台 · v1.1</span>
      </div>
    </a-layout-sider>
    <!-- 移动端导航遮罩：侧栏在 ≤768px 被移出视口，没有这个遮罩时
         菜单打开后既不能点击别处关闭、也说不清当前是浮层还是页面。 -->
    <div v-if="mobileNavOpen" class="lab-nav-mask" @click="closeMobileNav" />
    <!-- 移动端浮层打开时把背景置 inert：Tab 不会跳到遮罩后的顶栏/页面控件，
         读屏也不会继续朗读背景；关闭后恢复 -->
    <a-layout :inert="mobileNavOpen || undefined">
      <a-layout-header :ref="setHeaderEl" class="lab-header" :class="{ 'has-region': regionVisible }">
        <!-- 顶栏放面包屑而不是重复页名：页内已有大标题（PageHeader），
             两处都写会并排出现两个同名标题；写成「控制台 / 页面」则读作
             导航位置，同时补上侧边栏折叠后丢失的上下文 -->
        <div class="lab-left">
          <!-- 移动端菜单入口：≤768px 侧栏整个移出视口（见下面的媒体查询），
               没有这个按钮时手机用户只能在落地页打转——所有其它页面都没有
               入口。桌面端隐藏（display:none），不改变原有布局。 -->
          <button
            ref="mobileNavBtn"
            type="button"
            class="mobile-nav-btn"
            :aria-label="mobileNavOpen ? '关闭导航菜单' : '打开导航菜单'"
            aria-controls="lab-sider"
            :aria-expanded="mobileNavOpen"
            @click="toggleMobileNav"
          >
            <MenuOutlined v-if="!mobileNavOpen" />
            <CloseOutlined v-else />
          </button>
          <!-- 通道切换器放顶栏而不是侧栏：侧栏可折叠，折叠后它会消失，
               而「当前在看哪个通道」是全局上下文，任何时候都不该丢。
               顶栏是 sticky 的，滚动时始终可见。
               aria-pressed 把「当前选中」告诉读屏与辅助技术：此前只有颜色
               （.on 类），不带 title 以外的任何状态语义。 -->
          <div ref="chSwitchRef" class="ch-switch" role="group" aria-label="通道切换">
            <button
              v-for="c in CHANNELS"
              :key="c.id"
              class="ch-btn"
              :class="{ on: channelStore.current === c.id }"
              :title="titleFor(c.id)"
              :aria-pressed="channelStore.current === c.id"
              @click="onChannel(c.id)"
            >
              <span class="ch-dot" :class="dotClass(c.id)" />
              {{ c.label }}
            </button>
          </div>
          <!-- 区域切换器（2026-11-03）：TRAE/Qoder 有国内、国际两套独立账号，
               页面按区域整体切换——这是「两个不同的页面」，不是一页里打标签。
               纯国内通道（搭子/千问）没有区域概念，切换器隐藏 -->
          <div v-if="regionVisible" class="ch-switch region-switch" role="group" aria-label="区域切换">
            <button
              class="ch-btn region-btn"
              :class="{ on: regionStore.current === 'cn' }"
              title="只看国内版账号"
              :aria-pressed="regionStore.current === 'cn'"
              @click="regionStore.set('cn')"
            >
              国内版
            </button>
            <button
              class="ch-btn region-btn intl"
              :class="{ on: regionStore.current === 'intl' }"
              title="只看国际版账号"
              :aria-pressed="regionStore.current === 'intl'"
              @click="regionStore.set('intl')"
            >
              国际版
            </button>
          </div>
          <div class="lab-crumb">
            <span class="crumb-root">控制台</span>
            <span class="crumb-sep">/</span>
            <span class="crumb-cur">{{ currentTitle }}</span>
          </div>
        </div>
        <a-space :size="10" class="lab-right">
          <!-- 主题切换：三态下拉而不是单键翻转。
               单键只能两态，而 'auto' 是默认值——用户首次进站时是「跟随系统」，
               单键翻转会把他从 auto 里拽出来，之后就再也不跟随系统了。
               图标按**生效**主题画（不是按选择），这样 auto 下也能一眼看出现在是什么颜色。
               aria-label 与 title 同文案：窄屏下文字标签会隐藏（见 .theme-btn-text），
               没有它按钮就没有可访问名 -->
          <a-dropdown :trigger="['click']" placement="bottomRight">
            <a-button size="small" class="ghost-btn theme-btn" :title="themeTitle" :aria-label="themeTitle">
              <template #icon>
                <svg v-if="isDark" viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"
                  />
                </svg>
                <svg v-else viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
                  <circle cx="12" cy="12" r="4.4" fill="currentColor" />
                  <g stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
                    <path d="M12 2.4v2.2M12 19.4v2.2M2.4 12h2.2M19.4 12h2.2" />
                    <path d="M5.2 5.2l1.6 1.6M17.2 17.2l1.6 1.6M18.8 5.2l-1.6 1.6M6.8 17.2l-1.6 1.6" />
                  </g>
                </svg>
              </template>
              <span class="theme-btn-text">{{ themeShort }}</span>
            </a-button>
            <template #overlay>
              <a-menu :selected-keys="[themeMode]" @click="onThemeMode">
                <a-menu-item key="light">浅色</a-menu-item>
                <a-menu-item key="dark">深色</a-menu-item>
                <a-menu-item key="auto">跟随系统</a-menu-item>
              </a-menu>
            </template>
          </a-dropdown>
          <!-- 自动刷新（P2-12）：共享一个定时器，页面不可见时不刷。
               挂看板时不用一直手点；间隔选项与「不自动刷新」同一份常量。 -->
          <LabSelect
            label="自动刷新间隔"
            v-model:value="autoRefreshMs"
            size="small"
            class="refresh-select"
            :options="REFRESH_OPTIONS"
            :title="`自动刷新：${refreshingCount ? '正在更新' : '按间隔重新拉取当前页数据'}`"
          />
          <!-- 「更新中」在自动刷新开启期间常驻占位、空闲时不可见：v-if 会让它每轮
               刷新都插入/移除，右侧控件组整体左右跳 60px——开着 10 秒自动刷新时
               按钮一直在抖，正要点的目标会从指针下挪走。占位后布局恒定，只有可见性
               变化。没开自动刷新时它永远不会出现，也就不占位（否则 1367~1500px 下
               带区域切换器的通道，面包屑会被挤成「Qoder 运行策…」） -->
          <a-tag
            v-if="autoRefreshMs"
            color="processing"
            class="refresh-tag"
            :class="{ 'is-idle': !refreshingCount }"
            aria-live="polite"
          >更新中</a-tag>
          <!-- 阅读模式：只改排版（侧栏收起 + 字号/数字放大），**不隐藏任何数据** -->
          <a-button
            size="small"
            class="ghost-btn"
            :type="readingMode ? 'primary' : 'default'"
            :title="readingMode ? '退出阅读模式' : '阅读模式：放大数字、收起侧栏（不隐藏数据）'"
            @click="readingMode = !readingMode"
          >
            {{ readingMode ? '退出阅读' : '阅读模式' }}
          </a-button>
          <a-tag class="user-tag">{{ auth.user?.username }}</a-tag>
          <a-button size="small" class="ghost-btn" @click="onLogout">退出</a-button>
        </a-space>
      </a-layout-header>
      <a-layout-content class="lab-content">
        <router-view />
        <!-- 长页浮层导航：区块 chip + 返回顶部（组件自己按页高/锚点数决定显隐） -->
        <PageNav />
      </a-layout-content>
    </a-layout>
  </a-layout>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { DashboardOutlined, DeploymentUnitOutlined, KeyOutlined, UserOutlined, WalletOutlined, TeamOutlined, BarChartOutlined, CommentOutlined, UsergroupAddOutlined, ControlOutlined, MonitorOutlined, SafetyCertificateOutlined, BlockOutlined, DatabaseOutlined, PictureOutlined, MenuOutlined, CloseOutlined } from '@ant-design/icons-vue'
import AppLogo from '@/components/AppLogo.vue'
import PageNav from '@/components/PageNav.vue'
import LabSelect from '@/components/LabSelect.vue'
import client from '@/api/client'
import { auth, isAdmin } from '@/stores/auth'
import { channelStore, CHANNELS } from '@/stores/channel'
import { regionStore, hasRegion } from '@/stores/region'
import { isDark, themeMode, setThemeMode, type ThemeMode } from '@/stores/theme'
import { autoRefreshMs, readingMode, refreshingCount, REFRESH_OPTIONS } from '@/stores/ui'

const collapsed = ref(false)
// ---------- 移动端导航（≤768px） ----------
// 侧栏在该断点被移出视口（CSS 见文末媒体查询）。没有菜单入口时，手机用户
// 只能停留在落地页——所有其它页面都不可达。这里用顶栏按钮把同一份侧栏
// 作为浮层拉回；关闭时 CSS 置 visibility:hidden，避免键盘 Tab 进入屏幕外的菜单。
const mobileNavOpen = ref(false)
const mobileNavBtn = ref<HTMLElement | null>(null)
let mobileMq: MediaQueryList | null = null
function onMobileMqChange(e: MediaQueryListEvent) { if (!e.matches) mobileNavOpen.value = false }
function onGlobalKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && mobileNavOpen.value) closeMobileNav()
}
function toggleMobileNav() {
  if (mobileNavOpen.value) { closeMobileNav(); return }
  mobileNavOpen.value = true
  // 打开后把焦点送进菜单，键盘/读屏用户不用再猜下一个焦点在哪
  nextTick(() => {
    const first = document.querySelector('#lab-sider .ant-menu-item') as HTMLElement | null
    first?.focus()
  })
}
function closeMobileNav() {
  mobileNavOpen.value = false
  nextTick(() => mobileNavBtn.value?.focus())
}
watch(mobileNavOpen, (open) => {
  // 浮层打开时锁住背景滚动：390px 下菜单本身可滚，背景跟着滚会把人转晕
  document.body.style.overflow = open ? 'hidden' : ''
})
// ---------- 顶栏高度实测 → CSS 变量 --lab-header-h ----------
// 顶栏高度不是常量：桌面 58px，≤1366px 换行后会变成两行（更高），
// 窄屏下右侧控件组再折一次行（更高）。聊天测试台原先写死
// `height: calc(100vh - 96px)`，换行后的实际顶栏比 96px 高出一截，
// 对话区被顶栏盖住（或者整页多出一条滚动条）。
// 这里实测一次真实高度写进 CSS 变量，页面改用 var(--lab-header-h)，
// 顶栏怎么变都自动对上——不猜、不硬编码。
const headerEl = ref<HTMLElement | null>(null)
let headerObserver: ResizeObserver | null = null

// a-layout-header 是组件（内部渲染一个 <header> 元素），模板 ref 拿到的是
// 组件实例而不是 DOM 元素。用函数 ref 两种都兜住：实例取 $el。
function setHeaderEl(el: any) {
  headerEl.value = (el && el.$el) || el || null
  if (headerEl.value) {
    applyHeaderHeight()
    observeHeader()
  }
}

function observeHeader() {
  const el = headerEl.value
  if (!el || typeof ResizeObserver === 'undefined') return
  if (!headerObserver) {
    headerObserver = new ResizeObserver(() => applyHeaderHeight())
  } else {
    headerObserver.disconnect()
  }
  headerObserver.observe(el)
}

function applyHeaderHeight() {
  const el = headerEl.value
  if (!el) return
  const h = Math.round(el.getBoundingClientRect().height)
  // 兜底 58：首帧测量前 / 元素还没挂上时，变量必须有值，
  // 否则依赖它的 calc() 会整条失效（calc 里的 var 未定义 = 无效声明）
  const px = h > 0 ? h : 58
  document.documentElement.style.setProperty('--lab-header-h', `${px}px`)
}

// 自动刷新与阅读模式（P2-12）：状态在 stores/ui.ts，跨页持久化
const siderCollapsed = computed({
  // 移动端浮层打开时强制展开（否则 breakpoint="md" 会把侧栏压成 80px 图标条，
  // 菜单文字全部看不到）；关闭时恢复 readingMode / 手动折叠的原状态。
  get: () => (mobileNavOpen.value ? false : readingMode.value || collapsed.value),
  // 阅读模式下禁用折叠按钮，这个 setter 只在普通模式生效
  set: (v: boolean) => { collapsed.value = v },
})
const router = useRouter()
const route = useRoute()

// 侧栏角标（调研 P1-10）：TRAE /status 的 alerts 是账号健康跨页汇总，
// 只在 TRAE 通道视图下取——其他通道的账号结构不同，硬套会报不存在的故障。
// 角标颜色橙=待办，0 不显示；viewer 也能看（只读状态，不是配置）。
const accountAlerts = ref(0)
const badgeStyle = {
  backgroundColor: 'var(--lab-warn-base)',
  boxShadow: 'none'
}
async function loadAccountAlerts() {
  if (channelStore.current !== 'traework') { accountAlerts.value = 0; return }
  const reg = regionStore.current
  try {
    const { data } = await client.get(`/traework/status?region=${reg}`)
    // 请求在途期间切走了通道/区域：晚到的计数不能挂到别的视图上
    if (channelStore.current !== 'traework' || regionStore.current !== reg) return
    const a = data.alerts || {}
    accountAlerts.value = (a.needRelogin || 0) + (a.exhausted || 0) + (a.disabled || 0)
  } catch {
    // 失败也要判上下文：旧通道的慢失败不能把新通道刚拿到的角标清零
    if (channelStore.current === 'traework' && regionStore.current === reg) accountAlerts.value = 0
  }
}

// 运维告警角标：未恢复的告警数。与账号角标分开——这个是通道无关的运维面，
// 通道无关所以不随顶栏切换器变化，只在进页面/手动刷新时更新。
const activeAlertCount = ref(0)
let alertCountSeq = 0
async function loadAlertCount() {
  const seq = ++alertCountSeq
  try {
    const { data } = await client.get('/alerts')
    if (seq !== alertCountSeq) return // 路由连续切换时的旧响应作废
    // 只数 actionable（warn/crit）：info 级的「非工作时段请求」深夜自己用一下
    // 就会命中，计入角标会让红灯天天常亮，等于把人训练成忽略告警。
    activeAlertCount.value = Array.isArray(data.actionable) ? data.actionable.length : 0
  } catch {
    if (seq === alertCountSeq) activeAlertCount.value = 0
  }
}

// 区域切换器只在有区域概念的通道显示（TRAE / Qoder）
const regionVisible = computed(() => hasRegion())

// 选中态跟着路由走，否则点进模型管理后侧边栏仍高亮仪表盘
const selectedKeys = computed(() => [String(route.meta.key || 'dashboard')])
// 面包屑当前段：取自路由 meta，避免顶栏与页内标题各写一份文案
const currentTitle = computed(() => String(route.meta.title || '仪表盘'))

// 菜单按通道过滤：搭子有账号池/积分/密钥，千问没有——与其让用户点进去
// 看到一片空，不如直接隐藏。白名单定义在 stores/channel.ts。
function showMenu(key: string): boolean {
  return (channelStore.menuKeys() as readonly string[]).includes(key)
}

// 与通道无关的页面：通道切换不该把它们踢回仪表盘（菜单白名单只列
// 通道相关的项，ops/media/users/data/channel-policy 不在其中）
const CHANNEL_INDEPENDENT = new Set(['ops', 'media', 'users', 'data', 'channel-policy'])

// 切通道时若当前页是**通道专属**页且新通道里不存在，回仪表盘——
// 否则会停在一个已被隐藏的页面（菜单里没有入口，用户退不出去）。
function onChannel(id: string) {
  channelStore.set(id)
  const key = String(route.meta.key || 'dashboard')
  if (!CHANNEL_INDEPENDENT.has(key) && !showMenu(key)) router.push('/')
}
const chSwitchRef = ref<HTMLElement | null>(null)
/** 窄屏下通道切换器自身横滚（见 ≤768px 样式）。切到屏外的通道后把它滚回
 *  可见——否则选中态停在滚动条外，看起来像没切成功。只调 scrollLeft 不用
 *  scrollIntoView：后者会连带滚动页面，把顶下的内容顶走。桌面端不溢出，无副作用。 */
function revealActiveChannel() {
  const box = chSwitchRef.value
  const btn = box?.querySelector<HTMLElement>('.ch-btn.on')
  if (!box || !btn) return
  const b = box.getBoundingClientRect()
  const r = btn.getBoundingClientRect()
  if (r.left < b.left) box.scrollLeft -= b.left - r.left + 4
  else if (r.right > b.right) box.scrollLeft += r.right - b.right + 4
}

function titleFor(id: string): string {
  const i = channelStore.infos[id]
  if (!i) return ''
  if (!i.ready) {
    // 桌面凭证失效但网页池可用 → 请求仍能成功（走回落），不是「不可用」。
    // 与模型管理页「凭证来源」的三分支判定同口径。
    if (i.fallback?.available) return '桌面凭证失效 · 网页凭证回落中'
    return i.error || '不可用'
  }
  if (i.kind === 'direct') {
    // 千问的签名方式有 local / wasm 两种（默认 local，不需要客户端）；
    // Qoder/TRAE 没有这个概念，对它们显示「签名未知」是凭空报一个不存在的故障。
    const bits = ['直连']
    if (i.wasm) bits.push(`签名 ${i.wasm}`)
    if (i.accounts != null && i.accounts > 0) bits.push(`${i.accounts} 个账号`)
    if (i.account) bits.push(i.account)
    if (i.refreshExpired) bits.push('refresh token 已过期，需重新登录')
    return bits.join(' · ')
  }
  return `端口 ${i.port || '—'}` + (i.managed ? ' · 自托管' : '')
}

// 状态点：绿=就绪，黄=登录态将失效 / 桌面凭证失效但网页池回落可用（请求仍通），红=真不可用，灰=未知
function dotClass(id: string): string {
  const i = channelStore.infos[id]
  if (!i) return 'unknown'
  if (!i.ready) return i.fallback?.available ? 'warn' : 'bad'
  if (i.refreshExpired) return 'warn'
  return 'ok'
}

function onMenu({ key }: { key: string }) {
  // 兜底守卫：菜单 key 应该都是路由 key；防将来键名撞车（如分组 key）误跳转
  if (key.startsWith('sub-')) return
  if (mobileNavOpen.value) closeMobileNav()
  router.push(key === 'dashboard' ? '/' : `/${key}`)
}

async function onLogout() {
  try {
    await auth.logout()
  } catch (e) {
    // 注销请求失败（网络/会话已失效）也要回登录页；本地 user 已由 store 清空
  } finally {
    router.push('/login')
  }
}

// ---------- 主题切换 ----------
// 按钮上的短标签按「用户的选择」显示（auto 就写自动），图标按「生效结果」画：
// 两者会不一致（auto + 系统深色 = 写「自动」画月亮），这是刻意的——
// 标签回答「我选了什么」，图标回答「现在是什么」。
const themeShort = computed(() =>
  themeMode.value === 'auto' ? '自动' : themeMode.value === 'dark' ? '深色' : '浅色'
)
const themeTitle = computed(
  () =>
    `主题：${isDark.value ? '深色' : '浅色'}` +
    (themeMode.value === 'auto' ? '（跟随系统）' : '') +
    ' · 点击切换'
)
function onThemeMode({ key }: { key: string }) {
  setThemeMode(key as ThemeMode)
}

// URL 参数直达通道/区域视图（?channel=workbuddy&region=cn）：让「某通道某
// 区域的管理视图」可以被链接分享、被书签直达，也让自动化走查不必依赖点击
// 顶栏切换器。只认合法值，非法参数静默忽略（不报错——URL 是数据不是指令）。
onMounted(() => {
  try {
    const q = new URLSearchParams(window.location.search)
    const ch = q.get('channel')
    if (ch && CHANNELS.some((c) => c.id === ch)) channelStore.set(ch)
    const rg = q.get('region')
    if (rg === 'cn' || rg === 'intl') regionStore.set(rg)
  } catch { /* URL 解析失败不影响进入默认视图 */ }
  channelStore.load()
  loadAccountAlerts()
  loadAlertCount()
  applyHeaderHeight()
  mobileMq = window.matchMedia('(max-width: 768px)')
  mobileMq.addEventListener?.('change', onMobileMqChange)
  window.addEventListener('keydown', onGlobalKeydown)
  // 上面的 ?channel= 直达在 watch 挂上之前就已写入，初始值也要对齐一次
  nextTick(revealActiveChannel)
  // 视口跨过 900px（手机转屏、拖窗口）时切换器会从「放得下」变成「要横滚」，
  // scrollLeft 停在 0，选中的通道（如 WorkBuddy）就落在可视区外——布局变化
  // 不触发通道 watch，只能跟着 resize 再对齐一次。防抖：拖动窗口期间连发。
  window.addEventListener('resize', onResize, { passive: true })
})
let resizeTimer: ReturnType<typeof setTimeout> | null = null
function onResize() {
  if (resizeTimer) clearTimeout(resizeTimer)
  resizeTimer = setTimeout(() => { resizeTimer = null; revealActiveChannel() }, 150)
}
// 顶栏高度实测：换行/折叠/窗口缩放都会改高度，ResizeObserver 全覆盖
// （比 window.resize 可靠——顶栏高度由内容决定，窗口没变也可能变高，
// 比如通道名变长、右侧控件组折行）
onBeforeUnmount(() => {
  headerObserver?.disconnect()
  headerObserver = null
  mobileMq?.removeEventListener?.('change', onMobileMqChange)
  mobileMq = null
  window.removeEventListener('keydown', onGlobalKeydown)
  document.body.style.overflow = ''
  window.removeEventListener('resize', onResize)
  if (resizeTimer) clearTimeout(resizeTimer)
})
// 切通道后把选中的按钮滚进可视区（仅窄屏横滚时有动作）
watch(() => channelStore.current, () => nextTick(revealActiveChannel))
// 切通道时角标跟着换（TRAE 之外恒 0），切区域时 TRAE 账号集合也会变
watch(() => channelStore.current, () => { loadAccountAlerts() })
// 路由一旦变化，移动端浮层必须收起（含浏览器后退/前进与程序内跳转），
// 同时刷新运维告警角标——原来只在 onMounted 拉一次，SPA 里一整场都不变
watch(() => route.path, () => {
  if (mobileNavOpen.value) mobileNavOpen.value = false
  loadAlertCount()
})
// 区域切换（顶栏国内版/国际版）：通道状态卡按区域重报（accounts 数与当前
// 账号都按区域过滤），不重拉会显示上一个区域的数字
watch(() => regionStore.current, () => { channelStore.load(); loadAccountAlerts() })
</script>

<style scoped>
.lab-shell {
  background: transparent;
}

/* 侧栏：比内容区再深一档灰，靠明度分层而不是靠边框 */
.lab-sider {
  /* 侧栏常驻视口：长页面下滚时导航不跟着滚走，与 sticky 顶栏同一套行为
     （此前 sider 是 relative，滚过一屏后左侧就空了——2026-11-29 用户截图暴露）。
     菜单高于视口时在侧栏内部滚动，foot 与折叠按钮钉在底部 */
  position: sticky !important;
  top: 0;
  height: 100vh;
  overflow: hidden;
  background: var(--lab-sider-bg) !important;
  border-right: 1px solid var(--lab-border);
}
.lab-sider :deep(.ant-layout-sider-children) {
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  /* 给底部 foot（版本行）留出空间，滚到底时最后几项不被盖住 */
  padding-bottom: 56px;
}
.lab-sider :deep(.ant-layout-sider-trigger) {
  background: var(--lab-sider-trigger);
  border-top: 1px solid var(--lab-border);
  color: var(--lab-text-mute);
}
.lab-logo {
  height: 60px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 18px;
  border-bottom: 1px solid var(--lab-border);
}
/* 折叠后侧栏只剩 80px，18px 的左内边距会让标记明显偏左。
   .ant-layout-sider-collapsed 是 AntD 折叠时加在 sider 根元素上的类 */
.lab-sider.ant-layout-sider-collapsed .lab-logo {
  padding: 0;
  justify-content: center;
}
.logo-mark {
  width: 30px;
  height: 30px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--lab-radius-sm);
  background: linear-gradient(135deg, var(--lab-primary-base), var(--lab-primary-deep));
  color: var(--lab-on-primary-light);
  box-shadow: var(--lab-shadow-primary-sm);
  transition: box-shadow 0.25s ease, transform 0.25s cubic-bezier(0.22, 1, 0.36, 1);
}
.logo-mark:hover {
  transform: translateY(-1px);
  box-shadow: var(--lab-shadow-primary-md);
}
.logo-text {
  font-family: var(--lab-display);
  color: var(--lab-text);
  font-weight: 600;
  font-size: 14px;
  letter-spacing: 0.6px;
  white-space: nowrap;
}
.logo-accent {
  color: var(--lab-primary);
  margin-left: 3px;
}
.lab-sider :deep(.ant-menu) {
  background: transparent;
  border-inline-end: none !important;
  padding: 10px 10px 0;
}
.lab-sider :deep(.ant-menu-item) {
  border-radius: var(--lab-radius-sm);
  margin: 2px 0;
  height: 40px;
  line-height: 40px;
  font-size: 13px;
  position: relative;
}
.lab-sider :deep(.ant-menu-item-selected) {
  background: var(--lab-primary-dim) !important;
  color: var(--lab-primary) !important;
  font-weight: 600;
}
/* 选中态左侧的信号条：比整行高亮更克制，也和「控制台」的语义一致 */
.lab-sider :deep(.ant-menu-item-selected)::before {
  content: '';
  position: absolute;
  left: 0;
  top: 50%;
  transform: translateY(-50%);
  width: 3px;
  height: 18px;
  border-radius: 0 3px 3px 0;
  background: var(--lab-primary);
  box-shadow: var(--lab-shadow-primary-glow);
}
.lab-sider :deep(.ant-menu-item-selected .anticon) {
  color: var(--lab-primary);
}
.lab-sider-foot {
  position: absolute;
  bottom: 52px;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 20px;
  font-size: 11px;
  color: var(--lab-text-mute);
  letter-spacing: 0.3px;
}
.lab-sider-foot .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--lab-ok);
  box-shadow: var(--lab-shadow-ok-glow-strong);
}

/* 顶栏左区：切换器 + 面包屑。面包屑可缩（超出出省略号）、切换器不可缩：
   挤压时先牺牲重复的页名（页内 PageHeader 还有一次），不牺牲通道入口。
   「控制台 /」前缀与页名本身都按顶栏容器宽度决定去留（见下方 @container）。 */
.lab-left {
  display: flex;
  align-items: center;
  gap: 18px;
  flex: 1 1 auto;
  min-width: 0;
}
/* 移动端菜单入口：只在 ≤768px 出现（桌面侧栏常驻，不需要第二个入口） */
.mobile-nav-btn {
  display: none;
}
.lab-nav-mask {
  display: none;
}
.lab-crumb {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  /* 行高定死：CJK 与拉丁字形的行盒不同（「API Key」比「仪表盘」矮 4px），
     不定死的话顶栏高度逐页变，切页时整页上下跳 */
  line-height: 20px;
}
/* 页名在自己的盒子里出省略号：父级是 flex 容器，text-overflow 管不到
   flex 子项，写在 .lab-crumb 上不会生效 */
.crumb-cur {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 「控制台 /」前缀：顶栏自身宽度不够时先让它退场（页名比前缀重要）。
   按容器宽度判而不是视口：带区域切换器的通道（TRAE/Qoder/WorkBuddy）
   比其他通道多出约 139px，按视口取阈值要么挤掉页名、要么白白藏掉前缀；
   阅读模式收起侧栏后同一视口下顶栏又宽出 136px。实测 1400px 视口 +
   区域切换器：完整面包屑 113px 时右侧控件组右缘到 1370（顶栏内缘 1380），
   「更新中」一出现就溢出。不支持容器查询的浏览器只是前缀常显，靠上面的
   nowrap + 省略号兜住，不溢出。容器名不设：@container 匹配最近的祖先容器。 */
@container (max-width: 1230px) {
  .crumb-root,
  .crumb-sep {
    display: none;
  }
}
/* 页名在左区放不下时整体隐藏，而不是省略成「用…」。
   左区第一行的组成是固定的：通道切换器 466 + 间距 10（+ 区域切换器 121 +
   间距 10）+ 页名基准 112。页名能完整显示的前提是左区分到「切换器 + 最长
   页名（TRAE / Qoder 运行策略 ≈ 91px）」以上；再窄就只剩一两个字加省略号——
   读不出来，还挤占通道切换器的宽度（实测 820px 下切换器要横滚 31px）。
   实测口径：无区域切换器时左区 < 567、有区域切换器时 < 719 开始截断。
   **容器查询量的是内容盒**（不含顶栏左右各 14px 内边距），所以下面两条写的是
   再减去 28 之后的值；换内边距时这两条要跟着动。
   页名在页头紧挨着还有一次，隐藏不丢信息——与 ≤768px 的做法一致。
   同样按容器宽度判（理由见上一条）：阅读模式收起侧栏后顶栏变宽，页名自动回来。 */
@container (max-width: 566px) {
  .lab-crumb {
    display: none;
  }
}
@container (max-width: 718px) {
  .has-region .lab-crumb {
    display: none;
  }
}
.ch-switch {
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border-radius: var(--lab-radius-sm);
  background: var(--lab-surface-2);
  border: 1px solid var(--lab-border);
}
.ch-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 12px;
  border: none;
  border-radius: var(--lab-radius-xs);
  background: transparent;
  color: var(--lab-text-sub);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.16s ease;
  white-space: nowrap;
}
.ch-btn:hover {
  color: var(--lab-text);
  background: var(--lab-hover);
}
.ch-btn.on {
  background: var(--lab-primary-dim);
  color: var(--lab-primary);
  font-weight: 600;
}
/* 区域切换器：与通道切换器同构但视觉上低一档（它是通道内的二级维度），
   国际版选中态用紫色——与账号卡「国际」徽标同色系，两处看到的是同一个语义 */
.region-switch {
  padding: 2px;
}
.region-btn {
  height: 24px;
  padding: 0 10px;
  font-size: 12px;
}
.region-btn.intl.on {
  background: rgba(var(--lab-intl-base-rgb), 0.14);
  color: var(--lab-intl-on);
}
.ch-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
}
.ch-dot.ok {
  background: var(--lab-ok);
  box-shadow: var(--lab-shadow-ok-glow);
}
.ch-dot.warn {
  background: var(--lab-warn);
  box-shadow: var(--lab-shadow-warn-glow);
}
.ch-dot.bad {
  background: var(--lab-danger);
  box-shadow: var(--lab-shadow-danger-glow);
}
.ch-dot.unknown {
  background: var(--lab-text-mute);
}

/* 顶栏：半透明 + 毛玻璃，滚动时内容从下面透出来。
   基线是单行 58px：高度由 min-height 兜底而不是写死 height，换行后顶栏
   跟着长高而不是把第二行裁掉（此前 ≤1366px 靠单独一条 height:auto 补救）。
   单行时**不给上下内边距**，内容垂直居中：高度 = max(58px, 内容高)。
     · 桌面内容 36px（通道切换器）→ 58px，与长表 `offsetHeader: 58` 严格相等
       （写成 padding 11px 时是 11 + 36 + 1px 下边框 = 59px，比偏移多 1px）；
     · 触屏下 style.css 把顶栏按钮放大到 44px 档 → 仍是 58px。写死 11px 内边距
       的话这里会涨到 72px（实测），粘性表头被顶栏压住一截。
   换行后的上下留白由 ≤1366px / ≤768px 两条规则的 padding 提供。 */
.lab-header {
  display: flex;
  align-items: center;
  /* height:auto 必须显式写：AntD 给 .ant-layout-header 的 64px 定高还在，
     不覆盖的话换行后的第二行会被裁掉（实测 900px 下控件组压到页面标题上） */
  height: auto;
  padding: 0 20px;
  min-height: 58px;
  line-height: normal;
  column-gap: 12px;
  /* 顶栏作为容器查询的容器（见下方 @container） */
  container-type: inline-size;
  background: var(--lab-header-bg);
  backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--lab-border);
  position: sticky;
  top: 0;
  z-index: 10;
}
.crumb-root {
  color: var(--lab-text-mute);
}
.crumb-sep {
  color: var(--lab-border-strong);
}
.crumb-cur {
  color: var(--lab-text);
  font-weight: 600;
  font-family: var(--lab-display);
  letter-spacing: 0.3px;
}
.user-tag {
  border-radius: var(--lab-radius-pill);
  padding: 2px 12px;
  background: var(--lab-primary-dim);
  border-color: var(--lab-primary-line);
  color: var(--lab-primary);
  font-family: var(--lab-mono);
  font-size: 11.5px;
}

/* 内容区：给页面留一致的呼吸空间。宽屏上加大上边距，
   让 sticky 顶栏与首个卡片之间有一段明确的空气 */
.lab-content {
  margin: 20px;
}
@media (min-width: 1440px) {
  .lab-content {
    margin: 24px 28px 28px;
  }
}

/* 自动刷新选择器：窄一点，别把顶栏挤成两行 */
.refresh-select {
  width: 116px;
}
.refresh-tag {
  margin-inline-end: 0;
}
/* 空闲时不可见但占位（见模板注释） */
.refresh-tag.is-idle {
  visibility: hidden;
}
/* 右侧控件组：独占一行时靠右。flex-wrap 的后续行默认从左起排——原先在
   ≤1366px 下「主题/刷新/退出」会从右上角跳到左下角，与宽屏位置对不上 */
.lab-right {
  flex: 0 0 auto;
  margin-left: auto;
}

/* 阅读模式（P2-12）：**只改排版，不隐藏任何数据**。
   目标是「挂墙/投影时一眼看清数字」：收起侧栏、放大字号与关键数字、
   收紧表头与行的间隙。任何「为了清爽」而藏字段的做法都不在这里做——
   看板上少的那一列，就是下一次排障时的盲点。 */
.reading-mode :deep(.lab-content) {
  font-size: 15px;
}
.reading-mode :deep(.num) {
  font-size: 1.12em;
  letter-spacing: 0.2px;
}
.reading-mode :deep(.ant-table) {
  font-size: 13.5px;
}
.reading-mode :deep(.ant-table-tbody > tr > td) {
  padding-block: 10px;
}
/* StatCard 的数字是 AntD 的 .ant-statistic-content-value（全站没有任何
   .stat-value 节点）——原来这条选择器是空转的，阅读模式并没有放大数字 */
.reading-mode :deep(.ant-statistic-content-value) {
  font-size: 1.12em;
  letter-spacing: 0.2px;
}
.reading-mode :deep(.block-label) {
  font-size: 13px;
}

/* 中等宽度：顶栏允许换行。单行放得下（通道切换器 + 页名 + 右侧控件组）
   就保持一行；放不下时右侧控件组整体换到第二行并靠右。
   旧实现在这里让面包屑独占一行（切换器 / 页名 / 控件 三行，106~110px），
   而页名在页头还有一次——现在它与切换器同行、放不下时整体让位（见下方）。
   粘性表头的 58px 偏移只在这个断点以上有效，那里顶栏恒为单行（nowrap）。 */
@media (max-width: 1366px) {
  .lab-header {
    flex-wrap: wrap;
    /* 比宽屏收紧内边距与间距：默认通道实测到 1224px 仍是单行（59px），
       带区域切换器的通道到 1366px——不必让 1280px（最常见的笔记本宽度）
       这一整档都背两行顶栏 */
    padding: 11px 14px;
    column-gap: 8px;
    row-gap: 6px;
  }
  .lab-left {
    gap: 10px;
  }
  /* 面包屑定宽 112px：右侧控件组换不换行，只取决于视口宽度和通道（有没有
     区域切换器），不随页名长度变。
     **必须是 width，只给 flex-basis 不够**：换行判定看的是 .lab-left 的
     max-content，而 flex 项对父级内容宽度的贡献取「内容宽度 / width」，
     不取 flex-basis——只写 flex: 0 1000 112px 时，1160px 下「仪表盘」一行
     放得下（单行 59px）、「聊天测试台」放不下（两行 91px），切页时整页
     上下跳 32px（实测）。112px 容得下最长的页名（TRAE / Qoder 运行策略）。
     定宽不等于不能缩：收缩系数给到 1000，第一行不够宽时它先让位
     （页头还有一次页名），更长的页名在自己的盒子里出省略号。 */
  .lab-crumb {
    width: 112px;
    flex: 0 1000 auto;
  }
}

/* 769~900px：侧栏仍占 216px，第一行放不下带区域切换器的通道的
   「切换器 466 + 区域 121」。不让切换器收缩的话，区域切换器会被顶出顶栏、
   整页横向溢出 17px（820px 实测）。让通道切换器比内容窄、自身横滚（与手机
   同一策略，820px 下滚 31px），由 revealActiveChannel() 把选中的通道滚回可见。
   只放到 ≤900px：更宽时第一行放得下（两行布局下左区独占整行），不需要滚。 */
@media (max-width: 900px) {
  .ch-switch {
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
    /* 滚动条隐藏；上下各多 1px 内边距并用负外边距抵掉，保住按钮的聚焦环 */
    padding-block: 4px;
    margin-block: -1px;
  }
  .ch-switch::-webkit-scrollbar {
    display: none;
  }
  /* 区域切换器与通道切换器共用 .ch-switch 的外观，但不吃上面的收缩：
     它是通道内的二级维度，「国内版 / 国际版」两个选项必须同时可见 */
  .region-switch {
    flex: none;
    min-width: auto;
    overflow: visible;
  }
}

@media (max-width: 640px) {
  .lab-content {
    margin: 12px;
  }
}

/* ---------- 窄屏（手机）：两行顶栏 ----------
   第一行 [≡][通道切换器（自身横滚）][区域]，第二行右侧控件组（靠右、可换行）。
   页名独占一行时这里是三行（切换器 / 页名 / 控件），叠加触屏 44px 的命中高度，
   390px 视口下 sticky 顶栏实测 252px、带区域切换器的通道 302px。现在固定
   两行，两种通道都是约 120px（实测 116~121px）。
   · 切换器 flex:1 与 ≡ 同行，放不下的通道横滚而不是把整页撑出滚动条。
     按钮保持可点、标签不折行——通道名是固定词组，折行会读成两个通道。
   · 页名隐藏：页内 PageHeader 紧挨着顶栏再报一次，纯重复。
   · 主题按钮只留图标、账号标签隐藏，控件组一行放得下。 */
@media (max-width: 768px) {
  .lab-header {
    padding: 8px 12px;
  }
  .lab-left {
    gap: 10px;
    /* 基准 100% 且不可缩：独占第一行，控件组必然换到第二行。写 flex:1 1 0
       的话基准是 0，控件组会与它挤同一行，左区被压到 14px（实测） */
    flex: 1 0 100%;
  }
  .lab-crumb {
    display: none;
  }
  .ch-switch {
    flex: 1 1 0;
    /* flex 项默认 min-width:auto —— 内容宽 466px 时它不肯缩，
       连带把整个顶栏与页面撑出横向滚动条。必须显式 min-width:0。 */
    min-width: 0;
    overflow-x: auto;
    /* 4px 内边距容得下按钮的 2px 聚焦环 + 2px 偏移（3px 时上下各被裁 1px） */
    padding: 4px;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;
  }
  .ch-switch::-webkit-scrollbar {
    display: none;
  }
  .ch-btn {
    flex: none;
  }
  .region-switch {
    flex: none;
    padding: 2px;
  }
  /* 右侧控件组允许换行：极窄视口（< 360px）放不下时折行，min-width:0 是关键
     —— flex 项默认 min-width:auto，不写它就不肯收缩到容器宽度以下。 */
  .lab-right {
    flex-wrap: wrap;
    row-gap: 6px;
    justify-content: flex-end;
    min-width: 0;
  }
  .lab-right > .ant-space-item {
    min-width: 0;
  }
  .theme-btn-text {
    display: none;
  }
  /* 文字一隐藏只剩 15px 的图标，按钮宽度掉到 29px（高度已是触屏 44px 档）——
     命中宽度同样补到 44px。右对齐的控件组多 15px，390px 下仍是两行。 */
  .theme-btn {
    justify-content: center;
    min-width: 44px;
  }
  /* 账号标签在手机上不显示：控件组里再放一个最多 110px 的标签，390px 下会折成
     第三行。登录身份在「账户管理」页仍可见，顶栏这里让位给两行布局。 */
  .user-tag {
    display: none;
  }
  /* 手机宽度：侧栏即使折叠也还占 80px，内容只剩 310px——而且那 80px 里
     只有一个图标，值不回本。直接移出视口（保留 DOM 与聚焦顺序，
     不用 display:none，那会把菜单里的项移出无障碍树），再由顶栏的
     菜单按钮按需拉回成浮层。
     visibility:hidden 是必须的：不加的话键盘 Tab 会依次进入屏幕外
     那串菜单项，用户只能盲按；打开浮层时再恢复可见。 */
  .lab-sider {
    position: fixed !important;
    left: -216px;
    top: 0;
    z-index: 20;
    box-shadow: var(--lab-shadow-hover);
    visibility: hidden;
    transition: left 0.22s cubic-bezier(0.22, 1, 0.36, 1), visibility 0.22s;
  }
  .lab-sider.ant-layout-sider-collapsed {
    left: -80px;
  }
  /* 浮层打开态：left 归零，并把负 margin 一起清掉——margin-left 对
     position:fixed 的盒子同样生效，只在 left 上做文章会被它再拖回屏幕外。 */
  .lab-sider.mobile-open {
    left: 0 !important;
    margin-left: 0 !important;
    visibility: visible;
    /* 打开方向的 visibility 不走过渡。过渡属性按「变化后的状态」取：这里若沿用
       上面那条的 0.22s，类名生效的同一刻计算值仍是 hidden（实测：mobile-open
       已挂上、visibility 仍为 hidden、left 仍在 -216px），而不可见元素拿不到
       焦点——toggleMobileNav 在 nextTick 里 focus() 第一个菜单项就成了空操作，
       焦点停在 ≡ 上，「打开后把焦点送进菜单」没有兑现。
       关闭方向仍由 .lab-sider 那条的 0.22s 负责：滑出动画期间保持可见。 */
    transition: left 0.22s cubic-bezier(0.22, 1, 0.36, 1), visibility 0s;
  }
  /* 侧栏移出视口后，它仍是 .lab-shell 的 flex 项，会占掉布局宽度；
     负 margin 把那份宽度还回去。折叠态同样处理（80px）。 */
  .lab-shell > .ant-layout-sider {
    margin-left: -216px;
  }
  .lab-shell > .ant-layout-sider.ant-layout-sider-collapsed {
    margin-left: -80px;
  }
  .mobile-nav-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    flex: none;
    padding: 0;
    border: 1px solid var(--lab-border);
    border-radius: var(--lab-radius-sm);
    background: var(--lab-surface);
    color: var(--lab-text-sub);
    cursor: pointer;
    font-size: 16px;
  }
  .mobile-nav-btn:active {
    background: var(--lab-surface-hover);
  }
  .lab-nav-mask {
    display: block;
    position: fixed;
    inset: 0;
    z-index: 19;
    background: rgba(var(--lab-ink-base-rgb), 0.45);
    backdrop-filter: blur(2px);
  }
  /* 菜单项在触屏上的命中高度：40px 是桌面密度，手机上补到 44px */
  .lab-sider :deep(.ant-menu-item) {
    height: 44px;
    line-height: 44px;
  }
  /* 浮层模式下折叠触发器没有意义（折叠会变成 80px 图标条且立即被拉回），
     留着只会让用户点了没反应 */
  .lab-sider :deep(.ant-layout-sider-trigger) {
    display: none;
  }
  /* 顶栏通道切换按钮同样按触屏命中区放大 */
  .ch-btn {
    height: 44px;
  }
  .region-btn {
    height: 38px;
  }
  /* 页内浮动的「返回顶部」z-index 60 高于遮罩，会浮在菜单浮层上被误点 */
  .lab-shell.nav-open :deep(.pn-top) {
    display: none;
  }
}


/* 主题切换按钮：太阳/月亮图标 + 极短标签。
   标签保留是因为纯图标在「自动」态下说不出当前是什么（图标只表达生效结果）。 */
.theme-btn {
  display: inline-flex;
  align-items: center;
}
.theme-btn-text {
  font-size: 12px;
  letter-spacing: 0.3px;
}
.theme-btn svg {
  display: block;
}
</style>
