<template>
  <div class="page">
    <PageHeader title="账号管理" :sub="subText">
      <template #actions>
        <a-button
          size="small"
          class="ghost-btn"
          :loading="loading"
          :disabled="readonly || !enabledCount"
          @click="checkinAll"
        >
          一键签到
        </a-button>
        <a-button v-if="!readonly" size="small" class="ghost-btn" :loading="phoneLoading" @click="refreshPhone">
          补手机号
        </a-button>
        <TrashButton channel="traework" @restored="load" />
        <a-button size="small" class="ghost-btn" :loading="loading" @click="load">刷新</a-button>
        <AccountTransferCard v-if="!readonly" @imported="load" />
        <a-button v-if="!readonly" type="primary" size="small" @click="openLogin">添加账号</a-button>
      </template>
    </PageHeader>

    <!-- 这条通道的结构说明。三条通道现在都是凭证自持，但登录方式不同，
         不写清楚的话用户会以为 TRAE 也能像千问那样「浏览器登录完自动取票」。
         文案按当前区域视图出——国际视图下说明国际版的边界（无签到等） -->
    <a-alert type="info" show-icon>
      <template #message>TRAE {{ isIntlRegion() ? '国际版' : '国内版' }}的凭证由本项目自己持有</template>
      <template #description>
        <div>
          凭证是我们自己走 OAuth 换来的，存在
          <code>data/traework-accounts.json</code>，不依赖 TRAE 客户端。
        </div>
        <div class="mt-1">
          所以这里可以<b>多账号并存、可增删</b>。换账号不用开 TRAE 客户端。
        </div>
        <div class="mt-1 text-xs">
          <template v-if="isIntlRegion()">
            当前是<b>国际版（trae.ai）</b>视图。国际版没有签到/活动接口（上游不提供），
            额度是订阅制按请求数计；对话与额度查询不受影响。要加国内账号请切回「国内版」。
          </template>
          <template v-else>
            当前是<b>国内版（trae.cn）</b>视图，只显示国内账号。与国际版（trae.ai）
            是两套独立账号，要加国际账号请切到「国际版」。
          </template>
        </div>
        <div class="mt-1 text-xs">
          与千问办公的差别：TRAE 登录后要<b>把回调地址粘回来</b>（千问是程序自动取票）；
          TRAE 也<b>拿不到手机号</b>——它的用户信息接口已失效，只能从昵称碰运气抽。
        </div>
      </template>
    </a-alert>

    <a-alert
      v-if="status && !status.ready && !isEmptyPoolError(status.error)"
      type="warning"
      show-icon
      :message="status.error || '通道不可用'"
      description="先看下方账号卡：被停用的打开「启用」；refresh token 过期或收到 401 的账号，删除后重新登录。"
    />
    <a-alert v-if="creditsErr" type="warning" show-icon class="mb-3"
      :message="`额度/签到状态查询失败：${creditsErr}`"
      description="下方账号卡的「今日签到 / 余额」会显示查询失败而不是 0——点「刷新」重试。" />

    <a-card :bordered="false">
      <div class="flex items-center justify-between mb-3 flex-wrap gap-2">
        <div>
          <span class="section-title">账号列表</span>
          <span class="hint-text ml-2">
            共 {{ rows.length }} 个 · 启用 {{ enabledCount }} 个
          </span>
        </div>
        <!-- 批量运维（调研 P2-14）：多选后一次对多个账号执行，逐条隔离，
             单条失败不影响其余。「恢复」默认保留上游冷却，force 才清。 -->
        <!-- 批量运维工具条：wrap —— 六个按钮在 ≤1024px 下排成两行，
             不换行的话整条溢出卡片右缘（实测 900px 下「导出」被裁一半）。 -->
        <a-space v-if="selectedIds.length" size="6" wrap>
          <span class="text-xs text-slate-400">已选 {{ selectedIds.length }} 个</span>
          <a-button v-if="!readonly" size="small" :loading="batchBusy" @click="runBatch('checkin')">批量签到</a-button>
          <a-button size="small" :loading="batchBusy" :disabled="batchBusy" @click="runBatch('probe')">探活</a-button>
          <a-popconfirm
            v-if="!readonly"
            :title="`暂停选中的 ${selectedIds.length} 个账号？暂停后停止签到 / 额度查询 / 请求调度，可再点「恢复」`"
            ok-text="暂停" cancel-text="取消" @confirm="runBatch('pause')"
          >
            <a-button size="small" :loading="batchBusy">暂停</a-button>
          </a-popconfirm>
          <a-button v-if="!readonly" size="small" :loading="batchBusy" @click="runBatch('resume')">恢复</a-button>
          <a-button size="small" :loading="batchBusy" :disabled="batchBusy" @click="runBatch('export')">导出</a-button>
          <a-button size="small" type="link" @click="selectedIds = []">取消选择</a-button>
        </a-space>
      </div>

      <!-- 三态：加载中（skeleton）/ 通道不可用（status.error 见上方横幅）/
           真没账号。通道挂了时说「还没有 TRAE 账号」会把故障说成配置问题 -->
      <a-empty v-if="!rows.length && !loading"
        :description="status && !status.ready && !isEmptyPoolError(status.error)
          ? `通道不可用，账号列表读不到：${status.error || '未知原因'}`
          : `还没有${isIntlRegion() ? '国际' : '国内'}版 TRAE 账号`">
        <a-button v-if="!readonly" type="primary" @click="openLogin">添加第一个账号</a-button>
      </a-empty>

      <a-skeleton v-if="loading && !rows.length" active :paragraph="{ rows: 4 }" />

      <a-row v-else :gutter="[16, 16]">
        <a-col v-for="a in sortedRows" :key="a.id" :span="8" :xs="24" :md="8">
          <a-card size="small" :bordered="true" class="h-full">
            <div class="flex items-start justify-between">
              <div class="min-w-0 flex items-start gap-2">
                <!-- 批量选择（P2-14）：勾上后页头出现批量操作条 -->
                <a-checkbox
                  v-if="!readonly"
                  :aria-label="`选择账号 ${a.nickname || a.uid || a.id}`"
                  :checked="selectedIds.includes(a.id)"
                  class="mt-0.5 shrink-0"
                  @change="(e: any) => toggleSelect(a.id, e.target.checked)"
                />
                <div class="min-w-0">
                  <div class="font-medium truncate">
                    {{ a.nickname || a.uid || '未命名' }}
                    <a-tag v-if="!a.enabled" color="default" class="ml-1">已停用</a-tag>
                    <!-- 两态开关：模型请求关掉后签到/额度照常，不与「停用」混淆 -->
                    <a-tag v-else-if="a.modelEnabled === false" color="orange" class="ml-1">不接模型</a-tag>
                  </div>
                  <div class="text-xs text-slate-400 font-mono mt-1 truncate">
                    UID {{ a.uid || '—' }}
                  </div>
                  <!-- 手机号：TRAE 没有官方手机号接口，多数账号取不到。
                       取不到就显示「手机号未知」，并说明原因——不猜、不补。 -->
                  <div class="text-xs text-slate-400 font-mono mt-1 truncate">
                    <template v-if="a.phone">{{ a.phone }}</template>
                    <span v-else class="text-slate-500" :title="PHONE_NOTE">手机号未知</span>
                  </div>
                </div>
              </div>
              <!-- 两个开关语义不同，必须各自带文字标签：
                     · 总闸   停用后签到/额度/状态刷新全停
                     · 模型   只拦新对话请求，签到与额度照常
                   小尺寸 a-switch 不渲染 checked-children 文字，两个外观完全
                   一样的开关相邻会被读成「只有一个开关」——所以标签写在外面。
                   （2026-11-08 真机走查发现：DOM 里有两个，截图里看不出） -->
              <div class="flex flex-col items-end gap-1.5 shrink-0">
                <label class="flex items-center gap-1.5 cursor-pointer" title="总闸：停用后签到、额度查询、状态刷新全部停止">
                  <span class="text-xs text-slate-400 whitespace-nowrap">启用</span>
                  <a-switch
                    :aria-label="`总闸：启用账号 ${a.nickname || a.uid || a.id}`"
                    size="small"
                    :checked="a.enabled"
                    :disabled="readonly || busy[a.id]"
                    @change="(v: boolean) => toggle(a, v)"
                  />
                </label>
                <label class="flex items-center gap-1.5 cursor-pointer" title="只拦新模型请求；签到、额度查询、状态刷新照常">
                  <span class="text-xs whitespace-nowrap" :class="a.modelEnabled === false ? 'text-orange-500' : 'text-slate-400'">接模型</span>
                  <a-switch
                    :aria-label="`允许账号 ${a.nickname || a.uid || a.id} 接模型请求`"
                    size="small"
                    :checked="a.modelEnabled !== false"
                    :disabled="readonly || busy[a.id]"
                    @change="(v: boolean) => toggleModel(a, v)"
                  />
                </label>
              </div>
            </div>

            <!-- 临期角标（批次二十一）：expiring-snapshot 透出，快照陈旧不显示 -->
            <div v-if="entryOf(a.id)" class="mt-2">
              <ExpiringTag :entry="entryOf(a.id)" :fresh="expFresh" :preferred="preferredOf(a.id)" :window-days="expWindow" />
            </div>

            <ErrorBanner v-if="a.lastError" :type="errFresh(a) ? 'error' : 'warning'"
              :message="errorWhen(errAt(a)) + a.lastError" cls="mt-2" alert-style="padding: 4px 8px" />

            <!-- 每个账号的额度：credits 是落盘值（上次签到时刷的），
                 remain 是本次实时查的。两个都给，因为落盘值可能过期。
                 国际版是订阅制（按请求数计），积分口径恒 null——显示
                 套餐名而不是 0，0 会被读成「额度用完了」 -->
            <div class="mt-3 grid grid-cols-2 gap-2 text-sm">
              <div>
                <div class="text-xs text-slate-400">剩余额度</div>
                <div class="num" v-if="creditOf(a.id)?.intlPlan"
                  :title="intlPlanTitle(creditOf(a.id)!.intlPlan!)">
                  {{ creditOf(a.id)!.intlPlan!.name }}
                  <span class="text-xs text-slate-400">按请求数计</span>
                </div>
                <div class="num" v-else>
                  {{ creditOf(a.id)?.remain ?? a.credits ?? '—' }}
                  <span v-if="creditOf(a.id)?.limit" class="text-xs text-slate-400 num">
                    / {{ creditOf(a.id)!.limit }}
                  </span>
                </div>
              </div>
              <div>
                <div class="text-xs text-slate-400">今日签到</div>
                <div>
                  <a-tag :color="checkinColor(a)">
                    {{ checkinText(a) }}
                  </a-tag>
                </div>
              </div>
              <div>
                <div class="text-xs text-slate-400">上次签到</div>
                <div class="text-xs">{{ a.lastCheckin ? dateText(a.lastCheckin) : '从未' }}</div>
              </div>
              <div>
                <div class="text-xs text-slate-400">token 到期</div>
                <div class="text-xs" :class="tokenExpired(a) ? 'text-red-600' : ''">
                  {{ a.expiresAt ? dateText(a.expiresAt) : '—' }}
                </div>
                <!-- 预刷新提示：到期前 24h 内 needsRefresh 会自动换票，不是故障 -->
                <div
                  v-if="a.expiresAt && !tokenExpired(a) && a.expiresAt - Date.now() < 24 * 3600 * 1000"
                  class="text-xs text-slate-400"
                >
                  将自动预刷新
                </div>
              </div>
            </div>

            <div class="mt-3 flex flex-wrap gap-1">
              <a-button v-if="!readonly" size="small" :loading="busy[a.id]" @click="checkin(a)">签到</a-button>
              <!-- 人工恢复（P0-3）：冷却/熔断/凭证拒绝的号，这条是唯一出口。
                   与上面的「恢复」批量按钮不同——它总是清，不保留上游冷却 -->
              <a-button v-if="!readonly" size="small" :loading="busy[a.id]" @click="recover(a)">恢复</a-button>
              <a-popconfirm v-if="!readonly" title="删除并移入回收站（30 天内可恢复）？" @confirm="remove(a)">
                <a-button size="small" danger :loading="busy[a.id]" :disabled="busy[a.id]">删除</a-button>
              </a-popconfirm>
            </div>

            <div class="mt-2 text-xs text-slate-400 font-mono break-all">
              设备 {{ a.deviceId ? a.deviceId.slice(0, 12) + '…' : '—' }}
              <a-tooltip
                v-if="a.deviceGeneration != null && a.deviceGeneration > 0"
                title="9074 自愈换过设备：gen 代数表示按账号种子重派生了多少代设备标识"
              >
                <span class="text-orange-500 ml-1">gen {{ a.deviceGeneration }}</span>
              </a-tooltip>
            </div>
            <div class="text-xs text-slate-400">
              refresh …{{ a.refreshTail || '—' }}
            </div>
          </a-card>
        </a-col>
      </a-row>

      <div class="text-xs text-slate-400 mt-3">
        设备标识（device_id / machine_id）在登录时就与账号绑定，之后不要改——
        改了会被判成换设备，需要重新登录。
      </div>
    </a-card>

    <!-- 签到结果：逐账号反馈。幂等，已签的会标「已签到过」而不是报错 -->
    <a-alert
      v-if="checkinMsg"
      :type="checkinMsgType"
      show-icon
      class="mt-4"
      message="签到结果"
    >
      <template #description>
        <ul class="pl-4 mb-0 text-xs">
          <li v-for="(l, i) in checkinDetail" :key="i">{{ l }}</li>
        </ul>
      </template>
    </a-alert>

    <!-- 批量运维结果：toast 只报一句汇总，逐账号失败原因要能回看 -->
    <a-alert v-if="batchNote" :type="batchNoteType" show-icon class="mt-4" :message="batchNote" />

    <!-- 登录：两条路并存（2026-11-16 P0-2a）。
         主路是**回环自动回调**：发起时在 127.0.0.1 起临时监听，授权页自己跳回来
         就完成入库；退路是手动粘贴（浏览器与网关不同机 / 容器部署 / 端口被占用）。 -->
    <a-modal v-model:open="loginOpen" title="添加 TRAE Work 账号" :footer="null" width="min(620px, calc(100vw - 32px))" @cancel="closeLogin">
      <a-steps :current="loginStep" size="small" class="mb-4">
        <a-step title="获取登录链接" />
        <a-step title="浏览器登录（自动回调）" />
        <a-step title="粘贴回调（退路）" />
      </a-steps>

      <template v-if="loginStep === 0">
        <a-alert type="info" show-icon class="mb-3">
          <template #message>
            将登录{{ isIntlRegion() ? '国际版（www.trae.ai）' : '国内版（www.trae.cn）' }}账号
          </template>
          <template #description>
            区域跟随顶栏切换器（当前{{ isIntlRegion() ? '国际版' : '国内版' }}视图）。
            每次登录会生成一组新的设备标识（device_id / machine_id），
            它们会与这次登录的账号绑定。
          </template>
        </a-alert>
        <!-- 生成链接失败（含回环降级失败）原本只写 loginError，
             错误框要等到粘贴步骤才渲染——停在第一步按下按钮看起来毫无反应 -->
        <a-alert v-if="loginError" type="error" show-icon class="mb-3" :message="loginError" />
        <a-button type="primary" block :loading="urlLoading" @click="genLoginUrl">
          生成登录链接
        </a-button>
      </template>

      <template v-else-if="loginStep === 1">
        <a-alert type="info" show-icon class="mb-3">
          <template #message>
            <a :href="loginUrl" target="_blank" rel="noopener">① 点此打开登录页 →</a>
          </template>
          <template #description>
            <ol class="pl-4 mb-0 mt-1 text-xs">
              <li>在打开的页面里登录 TRAE 账号并完成授权</li>
              <li>授权完成后会跳到 <code>{{ loginRedirect }}</code>，本页会<b>自动接住并入库</b></li>
              <li>浏览器与网关不在同一台机器？用下面的「粘贴回调」退路</li>
            </ol>
          </template>
        </a-alert>

        <a-alert v-if="loginError" type="warning" show-icon class="mb-2" :message="loginError" />
        <div class="flex items-center justify-between mb-2">
          <span class="text-xs text-slate-500">
            <template v-if="!loginSessionId">手动粘贴模式（未启用本机回调）</template>
            <template v-else-if="loginStatus === 'pending'">
              <a-spin size="small" /> 等待浏览器回调…（{{ loginRemain }} 秒后过期）
            </template>
            <template v-else-if="loginStatus === 'exchanging'">已收到回调，正在换票…</template>
            <template v-else-if="loginStatus === 'success'">已入库</template>
            <template v-else-if="loginStatus === 'failed'">换票失败</template>
            <template v-else-if="loginStatus === 'expired'">会话已过期</template>
            <template v-else-if="loginStatus === 'cancelled'">已取消</template>
          </span>
          <span v-if="loginSessionId && loginTraceVerified === false" class="text-xs text-amber-600">
            上游未回显 state（已放行，仅记录）
          </span>
        </div>

        <div class="text-xs text-slate-400 mb-2">登录链接（如按钮失效可手动复制）</div>
        <a-textarea :value="loginUrl" aria-label="登录授权链接" :rows="3" readonly class="font-mono text-xs" />
        <div class="mt-3 flex flex-wrap gap-2">
          <a-button @click="closeLogin">关闭</a-button>
          <a-button v-if="loginSessionId" danger :loading="cancelLoading" @click="cancelLogin">取消这次登录</a-button>
          <a-button type="primary" @click="gotoPaste">收不到回调？手动粘贴</a-button>
        </div>
      </template>

      <template v-else>
        <a-alert type="warning" show-icon class="mb-3">
          <template #message>粘贴回调地址</template>
          <template #description>
            形如 <code>http://127.0.0.1:18080/authorize?refreshToken=...&amp;userInfo=...</code>
            ——必须带完整参数，只粘域名换不到凭证。
          </template>
        </a-alert>
        <a-textarea
          v-model:value="callbackText"
          aria-label="回调地址"
          :rows="4"
          placeholder="把浏览器地址栏的完整 URL 粘在这里"
        />
        <a-alert
          v-if="loginError"
          type="error"
          show-icon
          class="mt-3"
          :message="loginError"
        />
        <div class="mt-3 flex gap-2">
          <a-button @click="loginStep = 1">上一步</a-button>
          <a-button type="primary" block :loading="submitting" @click="submitCallback">
            完成添加
          </a-button>
        </div>
      </template>
    </a-modal>
  </div>
</template>

<script setup lang="ts">
import { errText } from '@/utils/errText'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { isEmptyPoolError } from '@/utils/accountErr'
import { App } from '@/components/antd'
import PageHeader from '@/components/PageHeader.vue'
import ErrorBanner from '@/components/ErrorBanner.vue'
import TrashButton from '@/components/TrashButton.vue'
import AccountTransferCard from '@/components/AccountTransferCard.vue'
import { channelStore, isTraework } from '@/stores/channel'
import { regionStore, regionParam, isIntlRegion } from '@/stores/region'
import { isAdmin } from '@/stores/auth'
import { traeworkApi } from '@/api/traework'
import type { TraeworkAccount, TraeworkCreditRow, TraeworkIntlPlan, TraeworkStatus } from '@/api/traework'
import { lastErrorFresh, errorWhen } from '@/utils/lastError'
import ExpiringTag from '@/components/ExpiringTag.vue'
import { useExpiring } from '@/utils/expiringBadge'
import { fmtTime } from '@/utils/format'

// message 走 App.useApp() 的实例（App.vue 已包 <a-app>），静态 import 拿不到上下文
const { message } = App.useApp()

// viewer 只读：写按钮藏/禁（服务端本就 403）
const readonly = computed(() => !isAdmin.value)

const status = ref<TraeworkStatus | null>(null)
const credits = ref<{ count: number; rows: TraeworkCreditRow[] } | null>(null)
const loading = ref(false)
const rows = computed(() => status.value?.rows ?? [])

// 临期角标（批次二十一）：快照通道之一，窗口 7 天（额度包到期即消失）
const { entryOf, preferredOf, loadExpiring, reorder, expFresh, expWindow } = useExpiring('traework')
const sortedRows = computed(() => reorder(rows.value, (x) => x.id))

// TRAE 没有官方手机号接口（GetUserInfo 已 401），只在昵称恰好形如
// 「用户13800138000」时才能取到。这段文案在取不到时作为 title 提示。
const PHONE_NOTE = 'TRAE Work 无官方手机号接口（GetUserInfo 已 401），'
  + '仅当昵称形如「用户13800138000」时才能取到。'

const phoneLoading = ref(false)

/**
 * 回填手机号。
 *
 * 这条不发网络请求——只重扫一遍已有的 nickname。实测本机账号的昵称
 * （用户23062830688）不是手机号格式，所以多数情况下会「没拿到」，
 * 那是正确结果，不是失败。
 */
async function refreshPhone() {
  if (readonly.value) return
  phoneLoading.value = true
  try {
    const { data } = await traeworkApi.refreshPhone()
    const ok = (data.results || []).filter((r) => r.ok).length
    if (ok) {
      message.success(`已取到 ${ok} 个账号的手机号`)
      await load()
    } else {
      message.warning('没能从昵称取到手机号——TRAE 侧无官方手机号接口')
    }
  } catch (e: any) {
    message.error(errText(e, '回填失败'))
  } finally {
    phoneLoading.value = false
  }
}

const busy = reactive<Record<number, boolean>>({})

// 批量运维（调研 P2-14）：选中的账号 id。切区域/通道后列表会变，
// 选中集合一并清空——否则会把 A 区域的账号带到 B 区域的批量操作里。
const selectedIds = ref<number[]>([])
const batchBusy = ref(false)

function toggleSelect(id: number, checked: boolean) {
  const set = new Set(selectedIds.value)
  if (checked) set.add(id); else set.delete(id)
  selectedIds.value = [...set]
}

/**
 * 批量动作。逐条隔离由服务端保证（每条结果单独给 ok/error），
 * 所以这里只负责把「哪几条成功、哪几条为什么失败」如实摊出来。
 */
const BATCH_LABEL: Record<string, string> = { checkin: '批量签到', probe: '探活', pause: '暂停', resume: '恢复', export: '导出' }
async function runBatch(action: 'checkin' | 'probe' | 'pause' | 'resume' | 'export') {
  if (readonly.value && action !== 'probe' && action !== 'export') return
  if (batchBusy.value) return
  if (!selectedIds.value.length) return
  batchBusy.value = true
  batchNote.value = ''
  try {
    const { data } = await traeworkApi.batchAccounts(selectedIds.value, action)
    if (!data.ok) {
      batchNote.value = data.error || '批量操作失败'
      batchNoteType.value = 'error'
      message.error(batchNote.value)
      return
    }
    const failed = data.results.filter((r) => !r.ok)
    const label = BATCH_LABEL[action] || action
    if (action === 'export') {
      // 导出：把脱敏后的账号直接下成 JSON，不写进剪贴板（避免误粘贴到聊天窗口）
      const blob = new Blob([JSON.stringify(data.results.map((r: any) => r.account).filter(Boolean), null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `traework-accounts-${new Date().toISOString().slice(0, 10)}.json`
      a.click()
      URL.revokeObjectURL(url)
      batchNote.value = `已导出 ${data.succeeded} 个账号（脱敏，不含 token）`
      batchNoteType.value = 'success'
      message.success(batchNote.value)
    } else if (failed.length) {
      batchNote.value = `${label}：成功 ${data.succeeded} · 失败 ${failed.length}；`
        + failed.map((f) => `#${f.id} ${f.error || '未说明原因'}`).join('；')
      batchNoteType.value = 'warning'
      message.warning(`${label}：成功 ${data.succeeded}，失败 ${failed.length}（明细见页面下方）`)
    } else {
      batchNote.value = `${label}：${data.succeeded} 个账号处理完成`
      batchNoteType.value = 'success'
      message.success(batchNote.value)
    }
    if (action !== 'export' && action !== 'probe') await load()
  } catch (e: any) {
    batchNote.value = errText(e, '批量操作失败')
    batchNoteType.value = 'error'
    message.error(batchNote.value)
  } finally {
    batchBusy.value = false
  }
}

// 登录弹窗
const loginOpen = ref(false)
const loginStep = ref(0)
// 回环登录（P0-2a）：sessionId 非空表示这次登录有本机回调在等
const loginSessionId = ref('')
const loginRedirect = ref('')
const loginStatus = ref<'pending' | 'exchanging' | 'success' | 'failed' | 'expired' | 'cancelled' | 'not_found' | ''>('')
const loginTraceVerified = ref<boolean | null>(null)
const loginExpiresAt = ref(0)
const loginRemain = ref(0)
const cancelLoading = ref(false)
let loginTimer: ReturnType<typeof setTimeout> | null = null
// 连续失败计数：供轮询退避用（成功后清零）
let loginPollFails = 0
let loginTick: ReturnType<typeof setInterval> | null = null
// 卸载后仍在 await 的那一次轮询不能再弹 toast / 写状态；stopLoginTimers 只清未来 tick
let alive = true
// 账号区域跟随顶栏切换器（当前区域视图）——两个独立视图各登各区的账号
const loginRegion = computed<'cn' | 'intl'>(() => regionStore.current)
const loginUrl = ref('')
const callbackText = ref('')
const loginError = ref('')
const urlLoading = ref(false)
const submitting = ref(false)
// 设备标识由后端生成并返回，前端只负责原样回传——
// 自己生成会导致登录时的标识与换票时的不一致，上游判为换设备
const deviceIds = reactive({ deviceId: '', machineId: '' })

const checkinMsg = ref('')
const checkinMsgType = ref<'success' | 'warning' | 'error'>('success')
const checkinDetail = ref<string[]>([])
// 批量运维结果（持久展示，失败账号与原因不能只活在 toast 里）
const batchNote = ref('')
const batchNoteType = ref<'success' | 'warning' | 'error'>('success')

const subText = computed(() => {
  const r = isIntlRegion() ? '国际版' : '国内版'
  if (!status.value) return `TRAE Work ${r}账号（多账号，可增删）`
  // 空池（还没加账号）是正常态，不该在页头断言「通道不可用」
  if (!status.value.ready && !isEmptyPoolError(status.value.error)) return `TRAE Work ${r}账号 · 通道不可用`
  return `TRAE Work ${r}账号 · 可用 ${status.value.accounts} 个`
})

const enabledCount = computed(() => rows.value.filter((a) => a.enabled).length)

// 按 id 建索引：账号卡模板里 creditOf(a.id) 重复出现多次，逐次 Array.find
// 在几十个账号时是 O(行×卡) 的线性扫描。credits 一变就重建 Map。
const creditById = computed(() => new Map(credits.value?.rows.map((c) => [c.id, c]) ?? []))
function creditOf(id: number): TraeworkCreditRow | undefined {
  return creditById.value.get(id)
}

/** 国际版订阅限额的悬停说明（premium fast/slow / advanced / 自动补全） */
function intlPlanTitle(p: TraeworkIntlPlan) {
  const f = (v: number | null, label: string) => (v == null ? '' : `${label} ${v}`)
  return [
    f(p.premiumFast, '高级模型·快'),
    f(p.premiumSlow, '高级模型·慢'),
    f(p.advanced, '高级请求'),
    f(p.autoCompletion, '自动补全'),
    f(p.soloParallel, 'SOLO 并行'),
  ].filter(Boolean).join(' · ')
}

function checkinColor(a: TraeworkAccount) {
  // 9074 退避中是「等自动重试」，不是故障也不是可签到——单独一档橙色
  if (backoffLeft(a) > 0) return 'orange'
  const c = creditOf(a.id)
  if (!c) return 'default'
  // 「查询失败」是警告不是未知：橙色（灰色留给「没有数据」）
  if (c.error) return 'orange'
  if (c.checkedIn == null) return 'default'
  return c.checkedIn ? 'green' : 'orange'
}
function checkinText(a: TraeworkAccount) {
  const left = backoffLeft(a)
  if (left > 0) return `9074 退避 ${Math.ceil(left / 1000)}s`
  const c = creditOf(a.id)
  if (!c) return creditsErr.value ? '查询失败' : '刷新中'
  if (c.error) return '查询失败'
  if (c.checkedIn == null) return '—'
  return c.checkedIn ? '今日已签' : '未签到'
}

/** 9074 退避剩余毫秒。自愈闭环（claimWithRetry）记的账，到期由轮询自然重试 */
function backoffLeft(a: TraeworkAccount) {
  const until = a.checkin9074Until || 0
  return until > Date.now() ? until - Date.now() : 0
}

function tokenExpired(a: TraeworkAccount) {
  return !!a.expiresAt && Date.now() >= a.expiresAt
}

const dateText = fmtTime

// lastError 只在换票/请求成功时才清空，会停在旧错误上。新鲜度判定收敛到
// utils/lastError.ts（无时间戳的旧数据一律当陈旧，不当成当前故障）。
const errAt = (a: TraeworkAccount) => a.lastErrorAt ?? null
const errFresh = (a: TraeworkAccount) => lastErrorFresh(a)
// 额度/签到状态查询失败原因：失败不能只表现成每张卡的「刷新中」（那看起来像还在加载）
const creditsErr = ref('')

let loadSeq = 0
async function load() {
  const seq = ++loadSeq
  loading.value = true
  loadExpiring() // 独立数据源（临期快照），不阻塞账号列表
  try {
    const r = regionParam() as 'cn' | 'intl' | undefined
    const [s, c] = await Promise.all([
      traeworkApi.status(r).catch((e: any) => ({
        data: { ready: false, error: errText(e, '读取失败'), accounts: 0, mode: 'multi', modeNote: '', rows: [] },
      })),
      traeworkApi.credits(r).catch((e: any) => ({
        data: { count: 0, rows: [], _err: errText(e, '额度查询失败') },
      })),
    ])
    if (seq !== loadSeq) return
    status.value = s.data as TraeworkStatus
    credits.value = c.data
    // 后端也可能 200 + {error}（上游查询失败但账号表可读）
    creditsErr.value = (c.data as any)._err || (c.data as any).error || ''
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

async function toggle(a: TraeworkAccount, v: boolean) {
  if (readonly.value) return
  // 在途防重：连续拨动开关的两次 patch 乱序到达，最终态会是先发后到的那个，
  // 而不是用户拨到的终态（别的通道同款守卫）
  if (busy[a.id]) return
  busy[a.id] = true
  try {
    await traeworkApi.patchAccount(a.id, { enabled: v })
    await load()
  } catch (e: any) {
    // 失败要让开关回弹到真实状态（load 拿服务端数据覆盖）并说明原因
    message.error(errText(e, '切换失败'))
    await load()
  } finally {
    busy[a.id] = false
  }
}

/** 模型请求开关（P0-4）：与总闸分开，关闭后账号仍能签到领积分 */
async function toggleModel(a: TraeworkAccount, v: boolean) {
  if (readonly.value) return
  if (busy[a.id]) return
  busy[a.id] = true
  try {
    await traeworkApi.patchAccount(a.id, { modelEnabled: v })
    await load()
  } catch (e: any) {
    message.error(errText(e, '切换失败'))
    await load()
  } finally {
    busy[a.id] = false
  }
}

/** 单账号人工恢复：清冷却/熔断/401 计数并清掉 lastError 牌子 */
async function recover(a: TraeworkAccount) {
  if (readonly.value) return
  if (busy[a.id]) return
  busy[a.id] = true
  try {
    const { data } = await traeworkApi.recoverAccount(a.id)
    message.success(data.revived ? '已恢复（冷却/熔断/计数已清）' : '已恢复（本来就没有冷却）')
    await load()
  } catch (e: any) {
    message.error(errText(e, '恢复失败'))
  } finally {
    busy[a.id] = false
  }
}

async function remove(a: TraeworkAccount) {
  if (readonly.value) return
  if (busy[a.id]) return
  busy[a.id] = true
  try {
    await traeworkApi.removeAccount(a.id)
    message.success('已移入回收站（30 天内可恢复）')
    await load()
  } catch (e: any) {
    message.error(errText(e, '删除失败'))
  } finally {
    busy[a.id] = false
  }
}

async function checkin(a: TraeworkAccount) {
  if (readonly.value) return
  if (busy[a.id]) return
  busy[a.id] = true
  // 失败前先清掉上一轮的签到结果：否则一次失败后旧横幅仍挂着，读成
  // 「这一轮也成功了」（其他通道同款）
  checkinMsg.value = ''
  checkinDetail.value = []
  try {
    const { data } = await traeworkApi.checkin(a.id)
    reportCheckin(data)
    await load()
  } catch (e: any) {
    message.error(errText(e, '签到失败'))
  } finally {
    busy[a.id] = false
  }
}

async function checkinAll() {
  if (readonly.value) return
  if (loading.value) return
  loading.value = true
  // 同上：重跑前清旧横幅，失败时界面是「本轮没结果」而不是上一轮的结果
  checkinMsg.value = ''
  checkinDetail.value = []
  try {
    const { data } = await traeworkApi.checkin(undefined, regionStore.current)
    reportCheckin(data)
    await load()
  } catch (e: any) {
    message.error(errText(e, '签到失败'))
  } finally {
    loading.value = false
  }
}

/**
 * 渲染签到结果。
 *
 * `gained` 是网关**实测的到账差值**（签到后余额 − 签到前余额），不是上游
 * 返回的发放数额——上游 claim 只回 {code:0,message:"success"}，从不报发了多少。
 * 所以这里把「签到前 → 签到后」一并写出来：只报一个总额时，用户看到
 * 「签到成功 + 余额」无从判断签到到底生效没有（上游 status 与 usage 不同步
 * 时还会出现「签到成功但余额没变」，被读成「显示的是旧积分」）。
 */
function reportCheckin(data: any) {
  // 后端明确失败（没有可用账号等）时不能落到 list=[] 的「全部完成」分支——
  // 那会把一次失败播报成绿色的成功
  if (data && data.ok === false) {
    checkinDetail.value = [data.error || '签到失败']
    checkinMsgType.value = 'error'
    checkinMsg.value = '签到失败'
    return
  }
  const list = data?.results ?? []
  if (!list.length) {
    checkinDetail.value = []
    checkinMsgType.value = 'warning'
    checkinMsg.value = '没有可签到的账号'
    return
  }
  checkinDetail.value = list.map((r: any) => {
    const name = r.nickname || r.id
    if (!r.ok) return `${name}：失败 — ${r.error || '未知错误'}`
    const c = r.credits != null ? `，当前剩余 ${r.credits}` : ''
    // 已签到的分支也要给余额：跳过 ≠ 没有数据
    if (r.already) return `${name}：今日已签到过（跳过）${c}`
    // 差值 0 或负数如实说，不粉饰——它意味着奖励延迟入账或上游没发
    let g = ''
    if (r.gained != null && r.gained > 0) g = `，本次到账 ${r.gained}`
    else if (r.gained === 0) g = '，本次到账 0（奖励可能延迟入账）'
    else if (r.gained != null && r.gained < 0) g = `，本次到账 ${r.gained}（余额反降，请核对上游）`
    const b = (r.creditsBefore != null && r.credits != null)
      ? `（${r.creditsBefore} → ${r.credits}）` : ''
    return `${name}：签到成功${g}${b}${c}`
  })
  const failed = list.filter((r: any) => !r.ok).length
  checkinMsgType.value = failed ? (failed === list.length ? 'error' : 'warning') : 'success'
  checkinMsg.value = failed ? `${failed} 个失败` : '全部完成'
}

function openLogin() {
  loginStep.value = 0
  loginUrl.value = ''
  callbackText.value = ''
  loginError.value = ''
  deviceIds.deviceId = ''
  deviceIds.machineId = ''
  loginSessionId.value = ''
  loginRedirect.value = ''
  loginStatus.value = ''
  loginTraceVerified.value = null
  loginOpen.value = true
}

/** 停掉轮询/倒计时（任何终态与关闭都要走到这里，否则定时器会一直跑） */
function stopLoginTimers() {
  if (loginTimer) { clearTimeout(loginTimer); loginTimer = null }
  if (loginTick) { clearInterval(loginTick); loginTick = null }
}

/** 关闭登录弹窗：有在等回调的会话就先取消（不留悬空监听） */
function closeLogin() {
  stopLoginTimers()
  const sid = loginSessionId.value
  loginSessionId.value = ''
  loginOpen.value = false
  if (sid) traeworkApi.loginCancel(sid).catch(() => { /* 关掉弹窗时取消失败不值得打扰用户 */ })
}

function gotoPaste() {
  // 手动粘贴：会话仍然有效（后端按 sessionId 单次消费），直接进第 3 步
  loginStep.value = 2
}

/** 轮询回环登录状态直到终态 */
function scheduleLoginPoll(delayMs = 1500) {
  const sid = loginSessionId.value
  if (!sid) return
  loginTimer = setTimeout(async () => {
    if (!loginSessionId.value) return
    try {
      const { data } = await traeworkApi.loginStatus(sid)
      if (!alive) return
      loginStatus.value = data.status
      if (data.trace_verified != null) loginTraceVerified.value = data.trace_verified
      if (data.status === 'success') {
        stopLoginTimers()
        message.success(`已添加账号：${data.account?.nickname || data.account?.uid || ''}`)
        loginOpen.value = false
        loginSessionId.value = ''
        await load()
        return
      }
      if (data.status === 'failed' || data.status === 'expired' || data.status === 'cancelled' || data.status === 'not_found') {
        stopLoginTimers()
        if (data.error) loginError.value = data.error
        return
      }
      loginPollFails = 0
      scheduleLoginPoll()
    } catch (e: any) {
      // 卸载后不要再排下一轮：否则 onBeforeUnmount 跑过之后仍会新建定时器，
      // 每轮失败又自我续命，整条轮询链在页面之外一直活着
      if (!alive) return
      // 网络抖动不该打死整个流程：继续轮询（终态由后端给）。
      // 但恒定 1.5s 重打在后端重启期间是持续风暴——连续失败指数退避，封顶 15s
      loginPollFails += 1
      scheduleLoginPoll(Math.min(1500 * 2 ** (loginPollFails - 1), 15000))
    }
  }, delayMs)
}

/** 取消这次回环登录：停轮询 + 让后端关掉监听 */
async function cancelLogin() {
  const sid = loginSessionId.value
  stopLoginTimers()
  if (!sid) return
  cancelLoading.value = true
  try {
    await traeworkApi.loginCancel(sid)
    loginStatus.value = 'cancelled'
  } finally {
    cancelLoading.value = false
  }
}

async function genLoginUrl() {
  if (readonly.value) return
  if (urlLoading.value) return
  urlLoading.value = true
  loginError.value = ''
  try {
    // 先试回环自动回调（P0-2a）；端口占用/浏览器不同机等情况下退回手动粘贴，
    // 但**把原因显示出来**——静默降级会让人以为功能没做
    const { data } = await traeworkApi.loginStart({ region: loginRegion.value })
    // 卸载后才回来的响应：不能再建倒计时/轮询（onBeforeUnmount 已经跑过，
    // 新建的 interval 没人清，会永久泄漏）
    if (!alive) return
    loginUrl.value = data.url
    loginRedirect.value = data.redirect
    loginSessionId.value = data.sessionId
    deviceIds.deviceId = data.deviceId
    deviceIds.machineId = data.machineId
    loginStatus.value = 'pending'
    loginExpiresAt.value = data.expiresAt || 0
    loginStep.value = 1
    loginRemain.value = Math.max(0, Math.round((loginExpiresAt.value - Date.now()) / 1000))
    loginTick = setInterval(() => {
      loginRemain.value = Math.max(0, Math.round((loginExpiresAt.value - Date.now()) / 1000))
    }, 1000)
    scheduleLoginPoll()
  } catch (e: any) {
    const status = e?.response?.status
    const msg = errText(e, '')
    if (status === 503) {
      // 回环起不来（多半是端口被占用）：退回老路径，并把原因写在弹窗里
      try {
        const { data } = await traeworkApi.loginUrl(loginRegion.value)
        if (!alive) return
        loginUrl.value = data.url
        deviceIds.deviceId = data.deviceId
        deviceIds.machineId = data.machineId
        loginSessionId.value = ''
        loginStep.value = 1
        loginError.value = `本机回调不可用（${msg}），已退回手动粘贴`
        return
      } catch (e2: any) {
        loginError.value = e2?.response?.data?.error || '生成登录链接失败'
        return
      }
    }
    loginError.value = msg || '生成登录链接失败'
  } finally {
    urlLoading.value = false
  }
}

async function submitCallback() {
  if (readonly.value) return
  if (submitting.value) return
  if (!callbackText.value.trim()) {
    loginError.value = '请粘贴回调地址'
    return
  }
  submitting.value = true
  loginError.value = ''
  try {
    const sid = loginSessionId.value
    const { data } = sid
      ? await traeworkApi.loginComplete(sid, callbackText.value.trim())
      : await traeworkApi.loginCallback({
        callback: callbackText.value.trim(),
        deviceId: deviceIds.deviceId,
        machineId: deviceIds.machineId,
        region: loginRegion.value,
      })
    if (!data.ok) {
      loginError.value = data.error || '换票失败'
      return
    }
    // 卸载后的慢响应：不要 toast、不要重拉列表
    if (!alive) return
    message.success(`已添加账号：${data.account?.nickname || data.account?.uid || ''}`)
    stopLoginTimers()
    loginOpen.value = false
    loginSessionId.value = ''
    await load()
  } catch (e: any) {
    loginError.value = errText(e, '添加失败')
  } finally {
    submitting.value = false
  }
}

// 本页只在 TRAE 通道下有意义——其余通道由 WebAccountsView 的对应分支渲染
onMounted(() => { if (isTraework()) load() })
// 用户停在登录弹窗直接切路由：不清理的话轮询链与倒计时在卸载后继续跑
onBeforeUnmount(() => {
  alive = false
  stopLoginTimers()
})
watch(() => channelStore.current, () => { selectedIds.value = []; if (isTraework()) load() })
// 切区域重拉：账号列表与额度都按当前区域视图。选中集合一并清空——批量操作
// 只应作用于当前视图里看得见的账号。
watch(() => regionStore.current, () => { selectedIds.value = []; if (isTraework()) load() })
</script>
