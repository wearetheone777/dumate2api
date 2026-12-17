<template>
  <!-- 长页浮层导航：只在页面足够高（> 2.2 屏）且锚点 ≥ 3 个时出现。
       右侧竖排区块 chip + 右下角返回顶部，深色半透明、不挡内容。
       扫描对象：卡片标题（ant-card-head-title）与 section-title——
       各页面用这两种标记写区块头，这里不做逐页登记，新页面自动获得导航 -->
  <template v-if="visible">
    <!-- 收纳式：默认只有一个 ≡ 按钮（不遮挡内容），悬停展开锚点列表。
        常驻展开在 1440px 下会盖住表格右缘（实测踩中）。
        键盘可达：toggle 可用 Enter 翻转展开态，chip 可 Enter 跳转
        （与 ChannelBalanceCard 的行点击同一套 role/tabindex 模式）。

        **悬停态与键盘展开态分开**：原先两者共用一个 expanded，
        鼠标移出就会把键盘用户刚展开的导航收掉，aria-expanded 也跟着
        翻回 false——键盘操作的结果被鼠标动作无端撤销。现在 hovered 只管
        悬停展开，expanded 只管显式翻转，两个来源任一为真就显示。

        **≡ 也绑 @click**：触屏没有 hover，只靠 mouseenter 展开等于点了没反应
        （部分浏览器点按会合成一次 mouseenter，但那样就再也收不起来）。 -->
    <div class="pn-chips" :class="{ 'pn-open': hovered || expanded }"
      @mouseenter="hovered = true" @mouseleave="hovered = false">
      <div class="pn-toggle" title="页面区块导航" role="button" tabindex="0"
        :aria-label="(hovered || expanded) ? '收起页面区块导航' : '展开页面区块导航'"
        :aria-expanded="hovered || expanded"
        @click="toggleNav"
        @keydown.enter.prevent="toggleNav"
        @keydown.space.prevent="toggleNav">
        <AppstoreOutlined />
      </div>
      <template v-if="hovered || expanded">
        <div
          v-for="a in anchors"
          :key="a.key"
          class="pn-chip"
          :class="{ 'pn-chip-on': a.key === activeKey }"
          :title="a.label"
          role="button"
          tabindex="0"
          @click="go(a)"
          @keydown.enter.prevent="go(a)"
          @keydown.space.prevent="go(a)"
        >
          {{ short(a.label) }}
        </div>
      </template>
    </div>
    <div v-show="showTop" class="pn-top" title="返回顶部" aria-label="返回顶部" role="button" tabindex="0" @click="toTop" @keydown.enter.prevent="toTop" @keydown.space.prevent="toTop">
      <VerticalAlignTopOutlined />
    </div>
  </template>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { VerticalAlignTopOutlined, AppstoreOutlined } from '@ant-design/icons-vue'
import { channelStore } from '@/stores/channel'
import { regionStore } from '@/stores/region'

interface Anchor { key: string; label: string; el: HTMLElement }

const route = useRoute()
const anchors = ref<Anchor[]>([])
const showTop = ref(false)
const activeKey = ref('')
/** 显式翻转的展开态（键盘 Enter/空格、鼠标与触屏点击共用） */
const expanded = ref(false)
/** 鼠标悬停的展开态，与上面的显式态分开（见模板注释） */
const hovered = ref(false)
/** 翻转显式态时清掉悬停态，否则鼠标还停在上面会让「收起」立刻又被展开 */
function toggleNav() {
  expanded.value = !expanded.value
  hovered.value = false
}
/** main 的实时高度——由 scan/observer 维护，visible 用它派生而不是在 scan
 *  里一次性算死：tab 切换/数据到达会改变高度，scan 时刻的值不代表下一刻 */
const mainHeight = ref(0)
const visible = ref(false)
function refreshVisible() {
  const main = document.querySelector('main')
  const h = main ? main.scrollHeight : 0
  mainHeight.value = h
  visible.value = h > window.innerHeight * 2.2 && anchors.value.length >= 3
}

const short = (s: string) => (s.length > 7 ? `${s.slice(0, 7)}…` : s)

/** 扫描主内容区的区块头。卡片标题取 ant-card-head-title，散标题取 .section-title；
 *  各自落到所属卡片（或标题自身）作为滚动目标。去重、限量 12 个。
 *  注意 a-tabs 默认保留未激活 pane 的 DOM：隐藏 tab 里的卡片标题也在 DOM 里，
 *  但 main.scrollHeight 只算可见 tab——锚点与高度必须同口径，否则隐藏 tab
 *  的标题会让短页也满足「≥3 锚点」而误显示导航（/usage?tab=reqlogs 实测踩中） */
function scan() {
  const main = document.querySelector('main')
  if (!main) { anchors.value = []; visible.value = false; return }
  const found: Anchor[] = []
  const seen = new Set<string>()
  const push = (label: string, el: HTMLElement | null) => {
    const text = (label || '').replace(/\s+/g, ' ').trim()
    if (!text || text.length > 20 || seen.has(text) || !el) return
    seen.add(text)
    found.push({ key: text, label: text, el })
  }
  for (const t of Array.from(main.querySelectorAll('.ant-card-head-title'))) {
    const el = t as HTMLElement
    // offsetParent 为 null = 元素（或祖先）不可见，隐藏 tab 里的不参与
    if (el.offsetParent === null) continue
    push(el.textContent || '', (el.closest('.ant-card') as HTMLElement) || el)
  }
  for (const t of Array.from(main.querySelectorAll('.section-title'))) {
    const el = t as HTMLElement
    if (el.offsetParent === null) continue
    push(el.textContent || '', (el.closest('.ant-card') as HTMLElement) || el)
  }
  anchors.value = found.slice(0, 12)
  refreshVisible()
}

/** 滚动到区块时给顶栏留的余量：顶栏实高 + 18px。
 *  原来写死 76（= 单行顶栏 58 + 18），只在宽屏下成立；≤1366px 顶栏会换成
 *  两行（91px），标题滚到位后有 15px 压在 sticky 顶栏底下。 */
function headerOffset() {
  const hdr = document.querySelector('.lab-header')
  return (hdr ? hdr.getBoundingClientRect().height : 58) + 18
}

function go(a: Anchor) {
  const y = a.el.getBoundingClientRect().top + window.scrollY - headerOffset()
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  window.scrollTo({ top: Math.max(0, y), behavior: reduceMotion ? 'auto' : 'smooth' })
  // 触屏没有 hover：点选锚点后收起列表，下次要跳再点 ≡
  if (window.matchMedia?.('(hover: none)').matches) expanded.value = false
}
function toTop() {
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' })
}

/** 滚动时点亮当前区块（最后一个上边距 < 120px 的锚点） */
function onScroll() {
  showTop.value = window.scrollY > 600
  if (!visible.value) return
  let cur = ''
  for (const a of anchors.value) {
    if (a.el.getBoundingClientRect().top < 120) cur = a.key
  }
  activeKey.value = cur
}

let timers: ReturnType<typeof setTimeout>[] = []
let resizeObserver: ResizeObserver | null = null
let resizeDebounce: ReturnType<typeof setTimeout> | null = null
// 已卸载标志：watch(route/channel/region) 里的 nextTick(rescan) 可能在卸载后才落，
// 那时 onBeforeUnmount 已清过 timers，新排的定时器就无人回收
let disposed = false
function rescan() {
  if (disposed) return
  timers.forEach(clearTimeout)
  // 卡片多为异步数据渲染，单次扫描会漏掉后挂载的区块——错峰扫三次
  timers = [300, 1500, 4000].map((ms) => setTimeout(() => { scan(); onScroll() }, ms))
}

onMounted(() => {
  window.addEventListener('scroll', onScroll, { passive: true })
  rescan()
  // 异步数据加载会改变 main 高度：固定三次定时器跑完后到达的数据
  // 不会触发重扫，长页的浮层导航就永远不出现（/usage 实测 4.5s 后才满足
  // 高度条件，但 4000ms 的扫描已跑完）。ResizeObserver 兜住后续变化，
  // 防抖 300ms 避免逐帧重扫。
  const main = document.querySelector('main')
  if (main && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      // 先立即按当前高度重算显隐（tab 切换造成的高矮变化要立刻反映），
      // 再防抖做一次完整 scan（收集新到的卡片标题）
      refreshVisible()
      if (resizeDebounce) clearTimeout(resizeDebounce)
      resizeDebounce = setTimeout(() => { scan(); onScroll() }, 300)
    })
    resizeObserver.observe(main)
  }
})
onBeforeUnmount(() => {
  disposed = true
  window.removeEventListener('scroll', onScroll)
  timers.forEach(clearTimeout)
  if (resizeDebounce) clearTimeout(resizeDebounce)
  resizeObserver?.disconnect()
  resizeObserver = null
})

// 路由 / 通道 / 区域变化都意味着换了一套区块，重扫
watch(() => route.path, () => nextTick(rescan))
watch(() => channelStore.current, () => nextTick(rescan))
watch(() => regionStore.current, () => nextTick(rescan))
</script>

<style scoped>
.pn-chips {
  position: fixed;
  right: 10px;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: flex-end;
  z-index: 60;
  max-height: 70vh;
  overflow: hidden;
}
/* 收纳态只有一个 ≡ 按钮；展开后整体铺开为锚点列表 */
.pn-toggle {
  width: 30px;
  height: 30px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--lab-radius-8);
  color: var(--lab-text-mute);
  background: var(--lab-surface);
  border: 1px solid var(--lab-border);
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease;
}
.pn-chips:hover .pn-toggle {
  color: var(--lab-primary);
  border-color: var(--lab-primary-line);
}
.pn-toggle:active,
.pn-chip:active,
.pn-top:active {
  transform: scale(0.94);
}
/* 窄视口：chips 会悬浮盖住卡片内容（实测 820px 下盖住第二列统计卡），
   整列隐藏，只保留右下角的返回顶部 */
@media (max-width: 1100px) {
  .pn-chips {
    display: none;
  }
}
.pn-chip {
  font-size: 11px;
  line-height: 1;
  padding: 6px 8px;
  border-radius: var(--lab-radius-7);
  color: var(--lab-text-mute);
  background: var(--lab-surface);
  border: 1px solid var(--lab-border);
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 110px;
  transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
}
.pn-chip:hover {
  color: var(--lab-text);
  background: var(--lab-surface-hover);
}
.pn-chip-on {
  color: var(--lab-primary);
  border-color: var(--lab-primary-line);
  background: var(--lab-primary-dim);
}
.pn-top {
  position: fixed;
  right: 10px;
  bottom: 56px;
  width: 34px;
  height: 34px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--lab-radius-sm);
  color: var(--lab-text-mute);
  background: var(--lab-surface);
  border: 1px solid var(--lab-border);
  cursor: pointer;
  z-index: 60;
  transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
}
/* 触屏命中区 ≥44px：34×34 在手机上指尖点不准（WCAG 2.5.5 建议 44px） */
@media (max-width: 768px), (pointer: coarse) {
  .pn-top {
    width: 44px;
    height: 44px;
  }
  .pn-toggle {
    width: 44px;
    height: 44px;
  }
}
.pn-top:hover {
  color: var(--lab-primary);
  border-color: var(--lab-primary-line);
}
</style>
