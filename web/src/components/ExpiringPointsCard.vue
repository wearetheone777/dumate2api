<template>
  <a-card v-if="rows.length" :title="title" :bordered="false" class="mt-4">
    <template #extra>
      <span class="text-xs text-slate-500">
        {{ windowLabel }}
        <template v-if="headerSum != null">· 合计 {{ headerSum }}</template>
      </span>
    </template>
    <a-table
      :size="tableSize()"
      :pagination="false"
      :data-source="shown"
      :columns="columns"
      row-key="key"
      :sticky="{ offsetHeader: 58 }"
    >
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'account'">
          <span class="text-xs">{{ record.account }}</span>
        </template>
        <template v-else-if="column.key === 'date'">
          <span class="text-xs num">{{ record.date }}</span>
        </template>
        <template v-else-if="column.key === 'points'">
          <span class="font-medium text-amber-700 num">{{ pointsText(record.points) }}</span>
          <span v-if="record.count" class="text-xs text-slate-400 ml-1">（{{ record.count }} 个包）</span>
        </template>
        <template v-else-if="column.key === 'sources'">
          <a-tag
            v-for="s in record.sources"
            :key="s"
            class="mr-1 max-w-full truncate align-bottom"
            :title="s"
          >{{ s }}</a-tag>
          <span v-if="!record.sources.length" class="text-xs text-slate-400">—</span>
        </template>
        <template v-else-if="column.key === 'daysLeft'">
          <a-tag :color="remainColor(record.latest)">{{ remainText(record.latest) }}</a-tag>
        </template>
      </template>
    </a-table>
    <!-- 与搭子仪表盘同一收纳策略：行数多时默认露最先到期的 8 行 -->
    <div v-if="rows.length > PREVIEW" class="mt-2">
      <a-button size="small" type="link" class="!px-0" :aria-expanded="expanded" @click="expanded = !expanded">
        {{ expanded ? '收起' : `展开全部 ${rows.length} 行` }}
      </a-button>
    </div>
    <div v-if="hint" class="text-xs text-slate-500 mt-2">{{ hint }}</div>
  </a-card>
</template>

<script setup lang="ts">
// 五通道共用的「即将过期的积分」卡片（2026-12-07）。
// 为什么抽组件：五个通道 × 国内/国际两个视图此前各写一份表，列不一致、
// 收纳策略不一致、金额格式化不一致。统一到这一处，通道差异只通过 props
// （窗口文案/金额格式化/来源说明）表达。
//
// 位置约定：放在各通道仪表盘「顶部指标卡」之后、趋势图之前——其它通道
// 一直是这样，新增通道照此摆放。
import { computed, ref } from 'vue'
import { tableSize } from '@/stores/table'
import { fmtNum } from '@/utils/format'
import { remainText, remainColor } from '@/utils/remain'
import type { ExpiringRow } from '@/utils/expiring'

const props = withDefaults(defineProps<{
  /** 已聚合好的行（utils/expiring.groupExpiringRows 的产物） */
  rows: ExpiringRow[]
  /** 窗口文案，如「7 天内到期」「30 天内到期」 */
  windowLabel: string
  /** 金额格式化。默认两位小数；千问积分 4 位由调用方传入 */
  format?: (n: number | null) => string
  /** 表尾说明（该通道的口径细节） */
  hint?: string
  title?: string
}>(), {
  title: '即将过期的积分',
  format: (n: number | null) => fmtNum(n),
  hint: '',
})

const PREVIEW = 8
const expanded = ref(false)
const shown = computed(() =>
  expanded.value ? props.rows : props.rows.slice(0, PREVIEW))

// 表头合计：有未知金额时为 —（已知部分不是全量，不冒充）
const headerSum = computed(() => {
  if (!props.rows.length) return null
  if (props.rows.some((r) => r.points == null)) return '—'
  const t = props.rows.reduce((s, r) => s + (r.points || 0), 0)
  return props.format(t)
})

const pointsText = (n: number | null): string => props.format(n)

const columns = [
  { title: '账号', key: 'account', width: '22%' },
  { title: '到期日', key: 'date', width: '18%' },
  { title: '将作废', key: 'points', width: '26%' },
  { title: '来源', key: 'sources', width: '22%' },
  { title: '剩余', key: 'daysLeft', width: '12%' },
]
</script>
