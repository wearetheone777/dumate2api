// web/src/utils/useTabQuery.ts - 聚合壳页的 tab ↔ ?tab= 双向同步（单一来源）
//
// 五个壳页（Usage/Points/Keys/Ops/DataTabsView）原来各抄一份 ~25 行同步脚本，
// 只有 TABS 清单不同——抄第三份必然漂移，收敛在这里。
//
// 语义（与原实现逐字同构）：
//   - 初始值取 ?tab=，不在清单里（或缺失）落 tabs[0]
//   - 手改 URL（书签/后退/路由重定向，如 #/reqlogs → /usage?tab=reqlogs）跟随
//   - tab 切换 replace 写回 query——不堆历史（后退键还是回到上一页而不是上一 tab）
import { ref, watch, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

export function useTabQuery(tabs: readonly string[]): Ref<string> {
  const route = useRoute()
  const router = useRouter()

  function initial(): string {
    const t = String(route.query.tab || '')
    return tabs.includes(t) ? t : tabs[0]
  }
  const tab = ref(initial())

  watch(() => route.query.tab, (v) => {
    const t = String(v || '')
    if (tabs.includes(t) && t !== tab.value) tab.value = t
  })
  watch(tab, (t) => {
    if (String(route.query.tab || '') !== t) router.replace({ query: { ...route.query, tab: t } })
  })

  return tab
}
