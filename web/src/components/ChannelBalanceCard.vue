<template>
  <a-card :bordered="false" title="全部通道额度">
    <template #extra>
      <a-space :size="10">
        <span class="text-xs text-slate-500">
          更新于 {{ atText }}<span v-if="cached"> · 缓存</span>
        </span>
        <a-button size="small" :loading="loading" @click="load(true)">刷新</a-button>
      </a-space>
    </template>

    <a-alert type="info" show-icon class="mb-2">
      <template #message>各通道额度单位不同，不可相加</template>
      <template #description>
        搭子 / 千问问「积分」，TRAE / Qoder 问「credits」，WorkBuddy 国际版按请求数计。
        这张卡只是把五条通道并排放在一起，不给总计——不同单位的数字加起来没有意义。
      </template>
    </a-alert>

    <a-spin :spinning="loading">
      <!-- 行可点击：全局视野的下一步动作就是「去那条通道看明细」——
           点击 = 顶栏切通道 + 打开积分明细（积分明细五条通道都有） -->
      <div v-for="r in rows" :key="r.id" class="cb-row" role="button" tabindex="0"
        :aria-label="`查看${r.label}通道的积分明细`"
        @click="goChannel(r)" @keydown.enter.prevent="goChannel(r)" @keydown.space.prevent="goChannel(r)">
        <div class="cb-cell">
          <div class="cb-name">{{ r.label }}</div>
          <div class="text-xs text-slate-500">
            <a-tag v-if="r.expiring" color="orange" class="cb-tag">
              {{ r.expiring.accounts }} 个账号临期
            </a-tag>
            <a-tag v-else class="cb-tag">无临期</a-tag>
          </div>
        </div>

        <div class="cb-cell">
          <span v-if="r.ok && r.unlimited" class="cb-unlimited">不限量</span>
          <span v-else-if="r.ok && r.remaining != null" class="cb-num num">
            {{ fmt(r.remaining) }} <span class="cb-unit">{{ r.unit }}</span>
          </span>
          <span v-else class="cb-unknown">—</span>
        </div>

        <div class="cb-cell text-xs">
          <!-- 700 档浅色可读；深色由 html.dark 重映射回 400 档提亮 -->
          <span :class="r.accounts.fail ? 'text-orange-700' : 'text-slate-400'">
            {{ r.accounts.ok }}/{{ r.accounts.total }} 账号
          </span>
        </div>

        <div class="cb-cell text-xs cb-last">
          <!-- 三种状态分开：整通道失败（红）、部分账号失败（橙，明细进 tooltip）、
               全部正常（口径说明）。只显示 "1/2 账号" 而不给原因，用户会以为
               是显示问题——失败原因必须能点开看到 -->
          <a-tooltip v-if="r.error" :title="errorDetail(r)">
            <a-tag color="red" class="cb-tag">{{ r.error }}</a-tag>
          </a-tooltip>
          <a-tooltip v-else-if="r.accounts.fail" :title="errorDetail(r)">
            <a-tag color="orange" class="cb-tag">{{ r.accounts.fail }} 个账号查询失败</a-tag>
          </a-tooltip>
          <span v-else class="text-slate-500">{{ r.note }}</span>
          <span class="cb-go">
            查看明细 <RightOutlined class="cb-go-icon" />
          </span>
        </div>
      </div>
      <!-- 三态：有行 / 读取失败（不是「暂无」——失败也显示空行会让人以为
           五条通道都没配账号）/ 真没行（网关刚装好还没配任何通道） -->
      <a-alert v-if="loadErr" type="error" show-icon :message="loadErr" class="mb-2" />
      <div v-else-if="!rows.length && !loading" class="hint-text">暂无通道数据</div>
    </a-spin>
  </a-card>
</template>

<script setup lang="ts">
import { errText } from '@/utils/errText'
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { RightOutlined } from '@ant-design/icons-vue'
import { channelBalanceApi, type ChannelBalanceRow } from '@/api/channelbalance'
import { channelStore } from '@/stores/channel'
import { fmtNum, fmtClock } from '@/utils/format'

const router = useRouter()
const rows = ref<ChannelBalanceRow[]>([])
const at = ref(0)
const cached = ref(false)
const loading = ref(false)
// 快照失败的原因：失败与「暂无通道数据」必须分开——空态会说谎
const loadErr = ref('')

/** 行点击 → 顶栏切到该通道并打开积分明细。跳之前先把通道落库，
 *  这样积分明细页首挂载读到的就是目标通道（不经过顶栏点击） */
function goChannel(r: ChannelBalanceRow) {
  channelStore.set(r.id)
  router.push('/points')
}

const atText = computed(() => (at.value ? fmtClock(at.value) : '—'))

const fmt = (n: number): string => fmtNum(n)

/** 失败明细拼成 tooltip（不隐藏失败账号——「有几个挂了」是这张卡的核心信息） */
function errorDetail(r: ChannelBalanceRow): string {
  const parts: string[] = []
  if (r.error) parts.push(r.error)
  if (r.failed && r.failed.length) {
    parts.push(r.failed.map((f) => `${f.name}：${f.error}`).join('；'))
  }
  return parts.join('\n')
}

// 仪表盘刷新与卡片自身按钮可能并发触发，旧响应的慢结果不能覆盖新结果
let loadSeq = 0
async function load(force = false) {
  const seq = ++loadSeq
  loading.value = true
  try {
    const { data } = await channelBalanceApi.snapshot(force)
    if (seq !== loadSeq) return
    if (data.ok) {
      rows.value = data.channels || []
      at.value = data.at || 0
      cached.value = !!data.cached
      loadErr.value = ''
    } else {
      loadErr.value = data.error || '读取通道额度快照失败'
    }
  } catch (e: any) {
    if (seq !== loadSeq) return
    // 卡片拉不到不影响仪表盘其他区块；横幅说明原因，下次刷新再试
    loadErr.value = errText(e, '读取通道额度快照失败')
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

defineExpose({ load })
onMounted(() => load())
</script>

<style scoped>
.cb-row {
  display: grid;
  /* 四列有明确语义（名称 / 额度 / 账号数 / 末列说明），桌面保持原有
     比例；768~1024px 这一档四列挤成细条、说明文字挤成竖排，改为两行两列。
     minmax(0,…) 让列可以收缩（不写的话内容宽会把列顶开、比例失效）。 */
  grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr) minmax(0, 0.7fr) minmax(0, 1.8fr);
  gap: 12px;
  align-items: center;
  padding: 10px 8px;
  margin: 0 -8px;
  border-bottom: 1px solid var(--lab-border);
  border-radius: var(--lab-radius-8);
  cursor: pointer;
  transition: background 0.15s ease;
}
.cb-row:hover {
  background: rgba(var(--lab-primary-bright-rgb), 0.06);
}
.cb-row:focus-visible {
  /* 浅色下亮青 (#22d3ee) 在白底上对比约 1.3:1，焦点环几乎不可见；
     改用与全站 focus 环一致的 --lab-primary（浅色 #0891b2 / 深色 #22d3ee），
     并保持 2px 宽度。 */
  outline: 2px solid var(--lab-primary);
  outline-offset: 1px;
}
.cb-row:last-of-type {
  border-bottom: none;
}
.cb-cell {
  min-width: 0;
}
.cb-last {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.cb-go {
  margin-left: auto;
  font-size: 11px;
  color: var(--lab-primary);
  opacity: 0;
  transition: opacity 0.15s ease;
  white-space: nowrap;
}
.cb-go-icon {
  font-size: 10px;
}
.cb-row:hover .cb-go {
  opacity: 1;
}
.cb-name {
  font-size: 14px;
  font-weight: 600;
}
.cb-tag {
  margin-top: 2px;
}
.cb-num {
  font-size: 16px;
}
.cb-unit {
  font-size: 11px;
  color: var(--lab-text-mute);
}
.cb-unlimited {
  color: var(--lab-primary);
  font-weight: 600;
}
.cb-unknown {
  color: var(--lab-text-mute);
}
/* 中间档：四列在 768~1024px 挤成细条（说明文字竖排、账号数列压扁），
   收敛成两列两行。768px 以下才是单列。 */
@media (max-width: 1024px) {
  .cb-row {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
}
@media (max-width: 768px) {
  .cb-row {
    grid-template-columns: 1fr;
    gap: 4px;
  }
}
</style>
