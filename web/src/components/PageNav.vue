<template>
  <!-- 长页浮层导航：只在页面足够高（> 2.2 屏）且锚点 ≥ 3 个时出现。
       右侧竖排区块 chip + 右下角返回顶部，深色半透明、不挡内容。
       扫描对象：卡片标题（ant-card-head-title）与 section-title——
       各页面用这两种标记写区块头，这里不做逐页登记，新页面自动获得导航 -->
  <template v-if="visible">
    <!-- 收纳式：默认只有一个 ≡ 按钮（不遮挡内容），悬停展开锚点列表。
        常驻展开在 1440px 下会盖住表格右缘（实测踩中）。
        键盘可达：toggle 可用 Enter 翻转展开态，chip 可 Enter 跳转
        （与 ChannelBalanceCard 的行点击同一套 role/tabindex 模式） -->
    <div class="pn-chips" :class="{ 'pn-open': expanded }"
      @mouseenter="expanded = true" @mouseleave="expanded = false">
      <div class="pn-toggle" title="页面区块导航" role="button" tabindex="0"
        @keydown.enter.prevent="expanded = !expanded"
        @keydown.space.prevent="expanded = !expanded">
        <AppstoreOutlined />
      </div>
      <template v-if="expanded">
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
    <div v-show="showTop" class="pn-top" title="返回顶部" role="button" tabindex="0" @click="toTop" @keydown.enter.prevent="toTop" @keydown.space.prevent="toTop">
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
const visible = ref(false)
const showTop = ref(false)
const activeKey = ref('')
const expanded = ref(false)

const short = (s: string) => (s.length > 7 ? s.slice(0, 7) : s)

/** 扫描主内容区的区块头。卡片标题取 ant-card-head-title，散标题取 .section-title；
 *  各自落到所属卡片（或标题自身）作为滚动目标。去重、限量 12 个 */
function scan() {
  const main = document.querySelector('main')
  if (!main) { visible.value = false; return }
  const tall = main.scrollHeight > window.innerHeight * 2.2
  const found: Anchor[] = []
  const seen = new Set<string>()
  const push = (label: string, el: HTMLElement | null) => {
    const text = (label || '').replace(/\s+/g, ' ').trim()
    if (!text || text.length > 20 || seen.has(text) || !el) return
    seen.add(text)
    found.push({ key: text, label: text, el })
  }
  for (const t of Array.from(main.querySelectorAll('.ant-card-head-title'))) {
    push(t.textContent || '', (t.closest('.ant-card') as HTMLElement) || (t as HTMLElement))
  }
  for (const t of Array.from(main.querySelectorAll('.section-title'))) {
    push(t.textContent || '', (t.closest('.ant-card') as HTMLElement) || (t as HTMLElement))
  }
  anchors.value = found.slice(0, 12)
  visible.value = tall && anchors.value.length >= 3
}

function go(a: Anchor) {
  const y = a.el.getBoundingClientRect().top + window.scrollY - 76
  window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' })
}
function toTop() {
  window.scrollTo({ top: 0, behavior: 'smooth' })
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
function rescan() {
  timers.forEach(clearTimeout)
  // 卡片多为异步数据渲染，单次扫描会漏掉后挂载的区块——错峰扫三次
  timers = [300, 1500, 4000].map((ms) => setTimeout(() => { scan(); onScroll() }, ms))
}

onMounted(() => {
  window.addEventListener('scroll', onScroll, { passive: true })
  rescan()
})
onBeforeUnmount(() => {
  window.removeEventListener('scroll', onScroll)
  timers.forEach(clearTimeout)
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
  border-radius: 8px;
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
  border-radius: 7px;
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
  border-radius: 9px;
  color: var(--lab-text-mute);
  background: var(--lab-surface);
  border: 1px solid var(--lab-border);
  cursor: pointer;
  z-index: 60;
  transition: color 0.15s ease, border-color 0.15s ease;
}
.pn-top:hover {
  color: var(--lab-primary);
  border-color: var(--lab-primary-line);
}
</style>
