<template>
  <div class="page chatlab">
    <!-- 顶部标题栏 -->
    <PageHeader
      title="聊天测试台"
      sub="走管理端登录态，不经密钥与 IP 管控 · 真实消耗积分，仅管理员可用"
    >
      <template #actions>
        <a-button size="small" class="ghost-btn" :loading="modelsLoading" :disabled="modelsLoading || !isAdmin" @click="refreshModels">
          <template #icon><ReloadOutlined /></template>
          刷新模型
        </a-button>
        <a-popconfirm v-if="isAdmin" title="清空当前对话？" description="历史消息和本次计费基准都会重置，无法撤销。" ok-text="清空" cancel-text="取消" @confirm="clearChat">
          <a-button size="small" class="ghost-btn" :disabled="!messages.length">
            <template #icon><DeleteOutlined /></template>
            清空对话
          </a-button>
        </a-popconfirm>
      </template>
    </PageHeader>

    <!-- 模型表加载失败：不挡对话区（历史消息仍可看），明示原因与重试入口 -->
    <a-alert v-if="modelsError" type="error" show-icon :message="modelsError">
      <template #description>
        <a-button type="link" size="small" class="text-cyan-600" :disabled="!isAdmin" @click="refreshModels">重试加载模型表</a-button>
      </template>
    </a-alert>

    <!-- P2-2：接入片段 Tab（只读展示，与一键配置同一份生成器） -->
    <a-tabs v-model:activeKey="labTab" class="lab-tabs" size="small">
      <a-tab-pane key="chat" tab="对话试调">
    <!-- 对话主体 -->
    <div class="lab-body">
      <div ref="scrollEl" class="chat-scroll">
        <!-- 空态 -->
        <div v-if="!messages.length" class="empty">
          <div class="empty-icon">
            <CommentOutlined />
          </div>
          <div class="empty-title">开始一次试调</div>
          <div class="empty-desc">
            在下方输入内容并回车即可。请求会经本管理端转发到上游，与下游调用走同一套账号池；<br>
            回答支持流式输出，每条回答的实际消耗积分会标在气泡下方。
          </div>
          <div class="empty-model">
            当前模型 <span>{{ model || '—' }}</span>
          </div>
        </div>

        <!-- 消息列表 -->
        <div
          v-for="(m, i) in messages"
          :key="i"
          class="msg"
          :class="m.role === 'user' ? 'msg-user' : 'msg-bot'"
        >
          <div class="avatar" :class="m.role === 'user' ? 'avatar-user' : 'avatar-bot'">
            <UserOutlined v-if="m.role === 'user'" />
            <RobotOutlined v-else />
          </div>

          <div class="msg-main">
            <div class="bubble" :class="m.role === 'user' ? 'bubble-user' : 'bubble-bot'">
              <!-- 思维链：默认折叠，正文才是要看的 -->
              <div v-if="m.reasoning" class="reason">
                <button class="reason-toggle" :aria-expanded="!!m.showReasoning" :aria-label="`${m.showReasoning ? '收起' : '展开'}思维链（${m.reasoning.length} 字）`" @click="m.showReasoning = !m.showReasoning">
                  <BulbOutlined />
                  思维链
                  <span class="reason-len num">{{ m.reasoning.length }} 字</span>
                  <DownOutlined class="reason-arrow" :class="{ open: m.showReasoning }" />
                </button>
                <pre v-if="m.showReasoning" class="reason-text">{{ m.reasoning }}</pre>
              </div>

              <div class="bubble-text">
                <span class="whitespace-pre-wrap">{{ m.content }}</span>
                <span v-if="m.streaming" class="caret" />
                <span v-if="m.streaming && !m.content && !m.reasoning" class="thinking">
                  <span class="dot" /><span class="dot" /><span class="dot" />
                </span>
              </div>

              <div v-if="m.error" class="bubble-error">
                <ExclamationCircleOutlined />
                {{ m.error }}
              </div>
            </div>

            <!-- 元信息：实测消耗、账号、token、耗时 -->
            <div v-if="m.role === 'assistant' && !m.streaming" class="meta">
              <span v-if="m.interrupted" class="chip chip-cost">已中断（只收到部分内容）</span>
              <span class="chip chip-cost num" :class="{ muted: m.cost === null || m.cost === undefined }">
                <ThunderboltOutlined />
                <template v-if="m.cost !== null && m.cost !== undefined">{{ fmtNum(m.cost, 6) }} 积分</template>
                <template v-else>{{ m.costNote || '未测到消耗' }}</template>
              </span>
              <span v-if="m.account" class="chip">{{ m.account }}</span>
              <span v-if="m.usage" class="chip num">{{ fmtNum(m.usage.total) }} Token</span>
              <span v-if="m.ms" class="chip num">{{ fmtMs(m.ms) }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 输入区：viewer 是只读角色，服务端会拒非 GET，不把必然 403 的输入框摆出来 -->
      <div v-if="!isAdmin" class="composer" role="note">
        <a-alert type="warning" show-icon
          message="当前为只读（viewer）角色"
          description="聊天试调会真实消耗上游积分，仅管理员可用；「接入片段」页签为只读内容，仍可查看。" />
      </div>
      <div v-else class="composer">
        <a-textarea
          v-model:value="input"
          aria-label="消息输入框"
          class="composer-input"
          :auto-size="{ minRows: 2, maxRows: 6 }"
          placeholder="输入内容，Enter 发送，Shift+Enter 换行"
          :disabled="sending"
          @pressEnter="onEnter"
        />

        <div class="composer-bar">
          <div class="bar-left">
            <!-- 通道选择器：不选的话用户得手打 qwen/ 前缀才知道走哪条通道 -->
            <LabSelect
              label="试调通道"
              v-model:value="labChannel"
              size="small"
              style="width: 122px"
              :options="channelOptions"
              @change="onChannelChange"
            />
            <!-- 区域切换在顶栏（国内版/国际版），这里只读当前区域——
                 模型表与试调请求都按它走，两区账号与模型不同 -->
            <a-tag v-if="labChannel === 'traework' || labChannel === 'qoder' || labChannel === 'workbuddy'"
              :color="regionStore.current === 'intl' ? 'purple' : 'blue'" size="small">
              {{ regionStore.current === 'intl' ? '国际' : '国内' }}
            </a-tag>
            <LabSelect
              label="试调模型"
              v-model:value="model"
              class="model-select"
              size="small"
              :options="modelOptions"
              show-search
              option-filter-prop="label"
            />
            <LabSelect label="流式模式" v-model:value="streamMode" size="small" style="width: 104px" :options="streamOptions" />
            <!-- 链路指定（2026-11-06，#15）：traework 三条链路显式试调——
                 自动分流排障时用「按配置」之外的两档压过它。其他通道不显示 -->
            <LabSelect
              label="链路指定"
              v-if="labChannel === 'traework'"
              v-model:value="linkOverride"
              size="small"
              style="width: 96px"
              :options="linkOptions"
            />
          </div>

          <div class="bar-right">
            <span class="hint num">共 {{ modelCount }} 个可用模型</span>
            <span class="hint session-cost">
              本次消耗
              <!-- 与单条消息同口径（max 6 位）：合计是浮点累加，不过 format 会露长尾 -->
              <b class="num">{{ sessionCost === null ? '—' : fmtNum(sessionCost, 6) }}</b>
            </span>
            <button
              class="send-btn"
              :class="{ ready: input.trim() && !sending }"
              :disabled="!input.trim() || sending"
              aria-label="发送"
              :title="sending ? '生成中…' : '发送'"
              @click="send"
            >
              <LoadingOutlined v-if="sending" />
              <SendOutlined v-else />
            </button>
          </div>
        </div>
      </div>
    </div>

    <footer class="lab-foot">
      测试台仅用于调试（走管理端登录态，不经密钥与 IP 管控）· 正式接入请用「API 密钥」页签发的密钥<br>
      不支持的推理档位上游会自动降级
    </footer>
      </a-tab-pane>
      <a-tab-pane key="snippets" tab="接入片段（Qoder）">
        <div class="snippet-pane">
          <a-alert type="info" show-icon class="mb-3"
            message="只读展示，不写文件；token 用占位符"
            description="片段由「智能体一键配置」的同一份生成器产出——这里展示什么，写进去就是什么。真正写入请到智能体配置页。" />
          <a-spin :spinning="snippetLoading">
            <div v-if="snippetError" class="text-xs text-red-500 mb-2">{{ snippetError }}</div>
            <template v-if="snippet">
              <div class="snippet-title">Claude Code（~/.claude/settings.json 的 env）</div>
              <pre class="snippet-code">{{ snippet.claude }}</pre>
              <div class="snippet-title">Codex CLI（~/.codex/config.toml 的托管块）</div>
              <pre class="snippet-code">{{ snippet.codex }}</pre>
              <div v-if="snippet.accountNote" class="text-xs text-slate-400 mt-2">{{ snippet.accountNote }}</div>
            </template>
          </a-spin>
        </div>
      </a-tab-pane>
    </a-tabs>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, computed, nextTick, onMounted, ref, watch } from 'vue'
import {
  ReloadOutlined, DeleteOutlined, UserOutlined, RobotOutlined,
  SendOutlined, LoadingOutlined, BulbOutlined, DownOutlined,
  ExclamationCircleOutlined, CommentOutlined, ThunderboltOutlined,
} from '@ant-design/icons-vue'
import client from '@/api/client'
import { agentSetupApi } from '@/api/agentsetup'
import { isAdmin } from '@/stores/auth'
import LabSelect from '@/components/LabSelect.vue'
import PageHeader from '@/components/PageHeader.vue'
import { channelStore, CHANNELS, isDirectChannel } from '@/stores/channel'
import { qwenworkApi as qwenApi } from '@/api/qwenwork'
import { traeworkApi } from '@/api/traework'
import { qoderApi } from '@/api/qoder'
import { errText, withActionHint } from '@/utils/errText'
import type { ChatLabModels } from '@/api/chatlab'

const labTab = ref('chat')
const snippet = ref<{ claude: string; codex: string; accountNote?: string } | null>(null)
const snippetLoading = ref(false)
const snippetError = ref('')

async function loadSnippets() {
  if (snippet.value) return
  snippetLoading.value = true
  snippetError.value = ''
  try {
    const { data } = await agentSetupApi.snippets('qoder')
    if (!data.ok) { snippetError.value = data.error || '读取片段失败'; return }
    snippet.value = data
  } catch (e: any) {
    snippetError.value = errText(e, '读取片段失败')
  } finally {
    snippetLoading.value = false
  }
}

vueWatch(labTab, (v) => { if (v === 'snippets') loadSnippets() })

interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  showReasoning?: boolean
  streaming?: boolean
  error?: string
  cost?: number | null
  /** 直连通道测不到消耗时的说明（计费不在搭子余额里） */
  costNote?: string
  account?: string
  usage?: { input: number; output: number; total: number }
  ms?: number
  /** 被中断（切通道/主动 abort）——半截正文不能伪装成正常完成的短回答 */
  interrupted?: boolean
}

const models = ref<ChatLabModels | null>(null)
const modelsLoading = ref(false)
const modelsError = ref('')
const model = ref('')
const input = ref('')
const sending = ref(false)
// 流式 fetch 的中断句柄：发消息后切页时 abort，别让 SSE 占着连接写已卸载组件
let streamCtl: AbortController | null = null
const streamMode = ref('stream')
const messages = ref<ChatMessage[]>([])
const sessionCost = ref<number | null>(null)
const scrollEl = ref<HTMLElement | null>(null)

const streamOptions = [
  { label: '流式输出', value: 'stream' },
  { label: '非流式', value: 'plain' },
]

// 链路指定（2026-11-06，#15）：仅 traework 显示。「按配置」走自动分流
// （REMOTE/SOLO 开关的优先级）；另两档显式压过自动分流做链路对照试调。
// solo 强制时带 tools 的请求会如实失败（上游 400 已知）——这正是实验价值。
const linkOverride = ref('')
const linkOptions = [
  { label: '按配置', value: '' },
  { label: 'utils_chat', value: 'utils' },
  { label: 'remote', value: 'remote' },
  { label: 'solo raw', value: 'solo' },
]

// 通道选择：测试台原本只能靠手打 `qwen/` 前缀走千问，这里给个下拉。
// 选项与全局切换器同源（stores/channel），避免两处各维护一份通道表。
// 它跟随顶栏的全局切换：两处必须一致，否则会出现「顶栏显示千问、
// 测试台下拉却是搭子」这种自相矛盾的状态。
const labChannel = ref(channelStore.current)
const channelOptions = CHANNELS.map((c) => ({ label: c.label, value: c.id }))

// 千问模型：从管理端接口拿（含中文名），选中的值带上 `qwen/` 前缀
const qwModels = ref<Array<{ id: string; name: string; prefixed: string }>>([])
const qwModelsLoading = ref(false)

// TRAE 模型：同样从管理端拿。与千问分开存——两者前缀不同（qwen/ vs
// traework/），混在一份里会让「切通道后下拉还留着上一个通道的模型名」，
// 而那个名字在新通道下根本不存在。内容是**可用对话模型 + TRAE 宝两条**
// （loadTwModels 里过滤），不是上游表全量——全量里 subagent / 占位条目
// 只会让下拉错乱。
const twModels = ref<Array<{ id: string; name: string; prefixed: string }>>([])
const twModelsLoading = ref(false)

// Qoder 模型：同样从管理端拿，且**必须带 `qoder/` 前缀**。
// 不带前缀的名字会被网关判成搭子——「选了 Qoder 模型却跑搭子」正是这么来的。
// rate 用来挑默认模型（倍率最低档）；上游模型表已从内部代号改成显示名，
// 按名字硬编码的「便宜档清单」匹配不到任何条目。
const qdModels = ref<Array<{ id: string; name: string; prefixed: string; rate?: number | null }>>([])
const qdModelsLoading = ref(false)

// WorkBuddy 模型（第五通道，双区域目录）
const wbModels = ref<Array<{ id: string; name: string; prefixed: string; rate?: number | null }>>([])
const wbModelsLoading = ref(false)

async function loadWbModels() {
  // 不因「上一轮还在跑」直接 return：区域在请求期间切换时，旧请求会因
  // 区域不匹配被丢弃，return 会让新区域永远等不到模型表（下拉空白）。
  // 旧响应由区域/通道校验判废，新请求照常发出。
  wbModelsLoading.value = true
  // 请求发出时钉住通道与区域：慢响应回来时若已经切走，旧数据不能落库——
  // applyChannel 的「列表非空就跳过」缓存随后会直接采用这批错通道的模型。
  const chAtStart = labChannel.value
  const rgAtStart = regionStore.current
  try {
    const { data } = await client.get(`/chatlab/workbuddy-models?region=${regionStore.current}`)
    if (labChannel.value !== chAtStart || regionStore.current !== rgAtStart) return
    wbModels.value = data.models || []
    // 后端「没有该区域账号 / 上游目录拉取失败」是 200 + {error}，不是 HTTP 错误。
    // 只清横幅会把一次真实失败留成空下拉——用户读成「该通道没模型」。
    if (labChannel.value === 'workbuddy') {
      modelsError.value = data.error ? withActionHint(data.error) : ''
    }
  } catch (e: any) {
    // 空下拉会让用户读成「该通道没模型」——复用顶部 modelsError 横幅与重试入口
    // 写错前判通道：旧通道的慢失败不能把新通道的横幅挂错
    if (labChannel.value === 'workbuddy') modelsError.value = withActionHint(errText(e, '加载WorkBuddy模型表失败'))
  } finally {
    wbModelsLoading.value = false
  }
}

// 区域（2026-11-03）：顶栏统一切换（国内版/国际版），测试台只读。
// 单选器统一用 'cn'|'intl'，发请求时按通道映射（qoder/workbuddy 的后端都认 intl）
import { regionStore } from '@/stores/region'
import { watch as vueWatch } from 'vue'
import { fmtMs, fmtNum } from '@/utils/format'

function regionParam(): 'cn' | 'intl' | 'global' | undefined {
  if (labChannel.value === 'traework' || labChannel.value === 'workbuddy') return regionStore.current
  if (labChannel.value === 'qoder') return regionStore.current === 'intl' ? 'global' : 'cn'
  return undefined
}

// 区域切换后**强制**重拉当前通道的模型表（顶栏切换不经过本页的 change 事件）。
// 必须 force：模型表按区域过滤（TRAE 宝仅国内、Qoder/WorkBuddy 双区域各一套），
// 原实现走「列表非空就跳过」的缓存守卫，切区后下拉仍是旧区域的模型——
// 国际视图里出现仅国内可用的 traebao/auto 是实测踩过的。
vueWatch(() => regionStore.current, () => {
  model.value = ''
  if (['qwenwork', 'traework', 'qoder', 'workbuddy'].includes(labChannel.value)) {
    applyChannel(labChannel.value, true)
  }
})

async function loadQdModels() {
  // 同上：区域切换时旧请求会被判废，不能因为 loading 就拒绝新请求
  qdModelsLoading.value = true
  const chAtStart = labChannel.value
  const rgAtStart = regionStore.current
  try {
    const { data } = await qoderApi.chatlabModels(regionParam() as 'cn' | 'global' | undefined)
    if (labChannel.value !== chAtStart || regionStore.current !== rgAtStart) return
    qdModels.value = data.models || []
    // 200 + {error}（无该区域账号 / 上游目录失败）必须显式露出，别清成空下拉
    if (labChannel.value === 'qoder') {
      modelsError.value = (data as any).error ? withActionHint((data as any).error) : ''
    }
  } catch (e: any) {
    // 空下拉会让用户读成「该通道没模型」——复用顶部 modelsError 横幅与重试入口
    // 写错前判通道：旧通道的慢失败不能把新通道的横幅挂错
    if (labChannel.value === 'qoder') modelsError.value = withActionHint(errText(e, '加载Qoder模型表失败'))
  } finally {
    qdModelsLoading.value = false
  }
}

async function loadTwModels() {
  // 同上：区域切换期间允许并发，旧响应由区域校验丢弃
  twModelsLoading.value = true
  const chAtStart = labChannel.value
  const rgAtStart = regionStore.current
  try {
    const { data } = await traeworkApi.models({ region: regionParam() as 'cn' | 'intl' | undefined })
    // 与网关 /v1/models 的 usableIds 同口径（可见 + 对话用途）——上游全量表
    // 里混着 computer_use_subagent 这类内部模型、custom_model_* 占位与
    // summary，全列出来下拉就是「错乱」的；模型名调不通的也不该出现
    const chat = (data.models || []).filter(
      (m) => m.visible && (m.usage === 'chat_completion' || !m.usage),
    )
    const list = chat.map((m) => ({ id: m.id, name: m.name, prefixed: m.prefixed }))
    // TRAE 宝（traebao/ 前缀 → personal_assistant 身份）。
    // 实测白名单只有 deepseek-v4.1-flash（其余上游 4001），不列调不通的。
    // **国内身份**：国际区域不列。免费豁免已于 2026-11-04 实测失效
    // （1022 输出 tokens 扣 0.17，与 solo 同量级），不再标「免费」。
    if (regionStore.current === 'cn') {
      list.push({ id: 'auto', name: 'TRAE 宝自动档', prefixed: 'traebao/auto' })
      if (chat.some((m) => m.id === 'deepseek-v4.1-flash')) {
        list.push({
          id: 'deepseek-v4.1-flash',
          name: 'TRAE 宝 · DeepSeek-V4.1-Flash',
          prefixed: 'traebao/deepseek-v4.1-flash',
        })
      }
    }
    if (labChannel.value !== chAtStart || regionStore.current !== rgAtStart) return
    twModels.value = list
    // 200 + {error}（无该区域账号 / 上游表拉取失败）不能当成功清掉横幅
    if (labChannel.value === 'traework') {
      modelsError.value = data.error ? withActionHint(data.error) : ''
    }
  } catch (e: any) {
    // 空下拉会让用户读成「该通道没模型」——复用顶部 modelsError 横幅与重试入口
    // 写错前判通道：旧通道的慢失败不能把新通道的横幅挂错
    if (labChannel.value === 'traework') modelsError.value = withActionHint(errText(e, '加载TRAE模型表失败'))
  } finally {
    twModelsLoading.value = false
  }
}

async function loadQwModels() {
  // 同上：并发请求由通道校验判废，旧响应不会落库
  qwModelsLoading.value = true
  const chAtStart = labChannel.value
  try {
    const { data } = await qwenApi.models()
    if (labChannel.value !== chAtStart) return
    const list = data.models || []
    // ACP 是独立会话链路（REST 建会话 + WebSocket），模型页的计费自检也走它。
    // chat 桥被账号级模型权限拦住（403 Model is not available for this user）
    // 时 ACP 仍可用——同一 accessToken 两条链路可以一封一通。这里把它加进
    // 列表，测试台才能直接试 ACP；上游按账号/套餐定档，id 只是调用方标签。
    const acpEntry = { id: 'acp/auto', name: 'ACP 会话（agent 链路）', prefixed: 'qwen-acp/auto' }
    qwModels.value = list.some((m) => m.prefixed === 'qwen-acp/auto') ? list : [...list, acpEntry]
    // 200 + {error}（未添加账号 / 聊天桥不可用）也要露出原因
    if (labChannel.value === 'qwenwork') {
      modelsError.value = (data as any).error ? withActionHint((data as any).error) : ''
    }
  } catch (e: any) {
    // 空下拉会让用户读成「该通道没模型」——复用顶部 modelsError 横幅与重试入口
    // 写错前判通道：旧通道的慢失败不能把新通道的横幅挂错
    if (labChannel.value === 'qwenwork') modelsError.value = withActionHint(errText(e, '加载千问模型表失败'))
  } finally {
    qwModelsLoading.value = false
  }
}

// 按通道切换模型列表。**必须清空已选模型**：搭子的模型名（如 glm-5）
// 在直连通道下无效，留着会让「当前模型」显示一个根本不存在的名字。
async function applyChannel(id: string, force = false) {
  model.value = ''
  if (id === 'qwenwork') {
    if (!qwModels.value.length || force) await loadQwModels()
    if (labChannel.value !== id) return // 快速切通道：旧加载器晚到，别再覆盖当前模型
    model.value = qwModels.value[0]?.prefixed || ''
  } else if (id === 'traework') {
    if (!twModels.value.length || force) await loadTwModels()
    if (labChannel.value !== id) return
    // 默认 TRAE 宝自动档：deepseek-flash 档位最便宜，试调不该默认烧贵的
    // （豁免 2026-11-04 已失效，但仍是最省的默认）；活动异常时退第一个
    model.value = twModels.value.find((m) => m.prefixed === 'traebao/auto')?.prefixed
      || twModels.value[0]?.prefixed || ''
  } else if (id === 'qoder') {
    if (!qdModels.value.length || force) await loadQdModels()
    if (labChannel.value !== id) return
    // 默认挑**倍率最低**的：档位差 14 倍，试调不该默认烧最贵的那个。
    // rate>0 才参与（price_factor=0 是错峰免费档，窗口外按原价计费，
    // 拿它当「默认便宜」会误导）；倍率全缺失退列表第一个
    const cheapest = qdModels.value
      .filter((m) => m.rate != null && m.rate > 0)
      .sort((a, b) => (a.rate as number) - (b.rate as number))[0]
    model.value = cheapest?.prefixed || qdModels.value[0]?.prefixed || ''
  } else if (id === 'workbuddy') {
    if (!wbModels.value.length || force) await loadWbModels()
    if (labChannel.value !== id) return
    // 默认挑**免费档**（credits x0.00 的模型），没有免费再挑倍率最低的
    const free = wbModels.value.find((m) => (m.rate ?? 1) === 0)
    const cheapest = wbModels.value
      .filter((m) => m.rate != null && m.rate > 0)
      .sort((a, b) => (a.rate as number) - (b.rate as number))[0]
    model.value = free?.prefixed || cheapest?.prefixed || wbModels.value[0]?.prefixed || ''
  } else {
    if (!models.value) await loadModels()
    if (labChannel.value !== id) return
    model.value = models.value?.exposed?.[0]?.id || ''
  }
}

// 顶栏切换通道时同步过来（下拉自己的 change 走 onChannelChange）
watch(() => channelStore.current, (id) => {
  if (labChannel.value === id) return
  labChannel.value = id
  // 切通道时中断在途 SSE：否则旧通道的 delta 会继续写进同一条消息，
  // 表现为「切过去之后回答还在蹦，内容是上一个通道的模型」
  if (streamCtl) { streamCtl.abort(); streamCtl = null }
  applyChannel(id)
})

function onChannelChange(id: string) {
  if (streamCtl) { streamCtl.abort(); streamCtl = null }
  channelStore.set(id)
  applyChannel(id)
}

// 上游模型与别名都列出来：别名能不能用恰恰是要试的东西
const modelOptions = computed(() => {
  const out: Array<{ label: string; value: string }> = []
  if (labChannel.value === 'qwenwork') {
    for (const m of qwModels.value) {
      // value 带前缀：网关靠前缀分流，不带就跑到搭子上去了
      out.push({ label: `${m.name} (${m.prefixed})`, value: m.prefixed })
    }
    return out
  }
  if (labChannel.value === 'traework') {
    for (const m of twModels.value) {
      out.push({ label: `${m.name} (${m.prefixed})`, value: m.prefixed })
    }
    return out
  }
  if (labChannel.value === 'qoder') {
    for (const m of qdModels.value) {
      // value 必须是带前缀的全名——网关靠前缀分流
      out.push({ label: `${m.name} (${m.prefixed})`, value: m.prefixed })
    }
    return out
  }
  if (labChannel.value === 'workbuddy') {
    for (const m of wbModels.value) {
      out.push({ label: `${m.name} (${m.prefixed})`, value: m.prefixed })
    }
    return out
  }
  // 只列真实模型。aliases 是 17 个全部指向同一后端的兼容名
  // （gpt-4o / claude-3-5-sonnet / o1 / gpt-5 …），混进来会让人以为
  // 「有 20 个模型可选」，实际只有这几个真后端。它们仍可手填使用，
  // 但不在下拉框里占位。
  // 搭子的档位与千帆透传（后端 /chatlab/models 的 tiers/qianfan 字段）：
  // 网关支持但此前下拉选不到——自动档/视觉档是 router 显式认领的全名透传，
  // qianfan/ 是唯一 JSON mode 入口（provider 走 qianfan-raw）。分组列出，
  // note 进 label 让「这是什么」不用猜。
  const exposed = models.value?.exposed ?? []
  const tiers = models.value?.tiers ?? []
  const qianfan = models.value?.qianfan ?? []
  const group = (items: Array<{ id: string; note?: string }>, tag: string) =>
    items.map((m) => ({ label: `${tag} · ${m.id}${m.note ? `（${m.note}）` : ''}`, value: m.id }))
  out.push(...group(exposed, '原生'))
  if (tiers.length) out.push(...group(tiers, '档位'))
  if (qianfan.length) out.push(...group(qianfan, '千帆'))
  return out
})
const modelCount = computed(() => modelOptions.value.length)

async function loadModels() {
  if (modelsLoading.value) return
  modelsLoading.value = true
  try {
    const { data } = await client.get('/chatlab/models')
    models.value = data
    modelsError.value = ''
    // 只在搭子通道下补默认值——直连通道的模型名不带前缀会跑到搭子上。
    // 用 isDirectChannel() 而不是逐个比对 id：Qoder 接入时这里漏过一次
    // （判定只写了 qwenwork / traework），漏了会把 Qoder 当搭子补默认值。
    if (!model.value && !isDirectChannel(labChannel.value)) {
      model.value = data.exposed?.[0]?.id || ''
    }
  } catch (e: any) {
    // 原实现无 catch：失败只剩 console（游离 rejection）。模型表是本页
    // 一切操作的前提，失败要在页面里明示，不能让用户对着空下拉猜
    modelsError.value = withActionHint(errText(e, '加载模型表失败'))
  } finally {
    modelsLoading.value = false
  }
}

/** 刷新按钮：跟着当前通道走，别在直连通道下刷搭子的模型表 */
function refreshModels() {
  if (!isAdmin.value) return
  // 直连通道各自有独立 loading 标志，与搭子的 modelsLoading 统一到这里，
  // 否则直连通道连点「刷新模型」会并发多份请求、慢响应还会互相覆盖横幅
  if (modelsLoading.value || qwModelsLoading.value || twModelsLoading.value
    || qdModelsLoading.value || wbModelsLoading.value) return
  modelsLoading.value = true
  const p = labChannel.value === 'qwenwork' ? loadQwModels()
    : labChannel.value === 'traework' ? loadTwModels()
    : labChannel.value === 'qoder' ? loadQdModels()
    : labChannel.value === 'workbuddy' ? loadWbModels()
    : loadModels()
  return Promise.resolve(p).finally(() => { modelsLoading.value = false })
}

async function loadSessionCost() {
  try {
    const { data } = await client.get('/chatlab/session-cost')
    sessionCost.value = data.consumed ?? null
  } catch (e) { /* 拿不到就显示 — */ }
}

function onEnter(e: KeyboardEvent) {
  // Shift+Enter 换行，单独 Enter 发送
  if (e.shiftKey) return
  e.preventDefault()
  send()
}

function clearChat() {
  if (!isAdmin.value) return
  // 流式在途时清空会留下孤儿流：SSE 继续写已清空的列表，且 sending 卡在 true
  // （发送键和输入框被永久禁用）。先 abort 并复位 in-flight 标志，再清列表。
  if (streamCtl) {
    streamCtl.abort()
    streamCtl = null
  }
  sending.value = false
  messages.value = []
  // 基准重置：否则「本次消耗」会把清空前的那部分也算进来
  client.post('/chatlab/session-cost/reset').then(() => loadSessionCost()).catch(() => {})
}

async function scrollToBottom() {
  await nextTick()
  if (scrollEl.value) scrollEl.value.scrollTop = scrollEl.value.scrollHeight
}

// 每次发送领号：切通道会 abort 并清空 streamCtl，若 finally 仍用
// 「streamCtl === ctl」判断，那个比较必然为 false，sending 就永远卡在 true
// （输入框与发送按钮再也点不了，只能清空对话或刷新）。用发送序号判身份。
let sendSeq = 0

async function send() {
  if (!isAdmin.value) return
  const text = input.value.trim()
  if (!text || sending.value) return
  // 模型名是必填：下拉为空（模型表读取失败/正在加载）时发出去必然 400，
  // 在本地拦住并说明下一步。本页不用 toast（ChatLab 的错误都走气泡内 error 字段）
  if (!model.value.trim()) {
    messages.value.push({ role: 'user', content: text })
    messages.value.push({
      role: 'assistant', content: '', streaming: false,
      error: '还没有选择模型——先在上方选一个（模型表为空时点右上角「刷新模型」）',
    })
    input.value = ''
    await scrollToBottom()
    return
  }
  const my = ++sendSeq
  input.value = ''
  messages.value.push({ role: 'user', content: text })
  messages.value.push({
    role: 'assistant', content: '', reasoning: '', streaming: true, showReasoning: false,
  })
  const target = messages.value[messages.value.length - 1]
  sending.value = true
  await scrollToBottom()

  const history = messages.value
    // 只回传完整成功的轮次：带 error 的失败、interrupted 的半截回答
    // 成为后续对话的先验上下文会污染后续回答
    .filter((m) => m.content && !m.streaming && !m.error && !m.interrupted)
    .map((m) => ({ role: m.role, content: m.content }))

  let ctl: AbortController | null = null
  try {
    if (streamMode.value === 'plain') {
      // 非流式也要可中断：否则切通道/卸载后请求继续跑最长约 10 分钟，
      // 结束后写已卸载组件的 ref。用 AbortController 挂进 axios，
      // 与流式共用同一套中断口径（abort 后 catch 按「已中断」处理）
      ctl = new AbortController()
      streamCtl = ctl
      const { data } = await client.post('/chatlab/chat', {
        model: model.value, messages: history, stream: false,
        region: regionParam(), linkOverride: linkOverride.value,
      // 非流式一次生成可能几分钟（后端对搭子给 300s，直连通道更久）。
      // 用 axios 默认 30s 会在真出结果前判超时：界面报错、真实回答被丢掉，
      // 而上游已经生成并扣了积分。
      }, { timeout: 600000, signal: ctl.signal })
      target.content = data.content || '(空回答)'
      target.reasoning = data.reasoning || ''
      target.account = data.account
      target.usage = data.usage
      target.cost = data.cost
      target.costNote = data.costNote
      target.ms = data.ms
      target.streaming = false
      await loadSessionCost()
      return
    }

    // 流式：用 fetch 读 SSE（axios 不方便逐块读）
    ctl = new AbortController()
    streamCtl = ctl
    const resp = await fetch('/api/admin/chatlab/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      signal: ctl.signal,
      body: JSON.stringify({ model: model.value, messages: history, stream: true, region: regionParam(), linkOverride: linkOverride.value }),
    })
    if (!resp.ok) {
      const j = await resp.json().catch(() => ({}))
      throw new Error(j.error || `HTTP ${resp.status}`)
    }

    const reader = resp.body!.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    // 收尾判据：只有收到 done 或 error 帧才算正常收尾。连接中途断开、
    // 既无 done 也无 error 时，半截正文会被呈现成「正常完成的短回答」
    let gotDone = false
    let gotError = false
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const parts = buf.split('\n\n')
      buf = parts.pop() || ''
      for (const part of parts) {
        const line = part.split('\n').find((l) => l.startsWith('data:'))
        if (!line) continue
        let evt: any
        try { evt = JSON.parse(line.slice(5).trim()) } catch (e) { continue }
        if (evt.type === 'delta') { target.content += evt.text; await scrollToBottom() }
        else if (evt.type === 'reasoning') {
          target.reasoning = (target.reasoning || '') + evt.text
          // 思维链默认折叠：只有用户展开时才跟着滚，否则每帧都强制滚到底
          if (target.showReasoning) await scrollToBottom()
        }
        else if (evt.type === 'meta') { target.account = evt.account }
        else if (evt.type === 'usage') { target.usage = evt.usage }
        else if (evt.type === 'error') {
          gotError = true
          target.error = withActionHint(evt.error || '请求失败')
          // 上游发完 error 后不一定立即断连：不复位 streaming 会让消息
          // 永远停在流式态（光标闪烁、meta 行不出现）
          target.streaming = false
        }
        else if (evt.type === 'done') {
          gotDone = true
          target.usage = evt.usage
          target.account = evt.account || target.account
          target.cost = evt.cost
          target.costNote = evt.costNote
        }
      }
    }
    target.streaming = false
    // 既没 done 也没 error 的断开（非用户中断）：半截正文必须打「已中断」
    if (!gotDone && !gotError) target.interrupted = true
    if (!target.content) target.content = target.error ? '' : '(空回答)'
    await loadSessionCost()
  } catch (e: any) {
    // fetch 中断抛 AbortError；axios 1.x 的 AbortController 取消抛 CanceledError
    // （code: ERR_CANCELED）——两种都要按「已中断」处理，不能误报成请求失败
    const aborted = e?.name === 'AbortError' || e?.name === 'CanceledError' || e?.code === 'ERR_CANCELED'
    if (aborted) {
      // 用户切通道/离开页面主动中断——不是请求失败，不往消息上贴错误；
      // 但半截正文必须打上「已中断」，否则 meta 行会把它呈现成正常完成
      target.streaming = false
      target.interrupted = true
    } else {
      // 非流式路径的 axios 失败只有一句「Request failed with status code 503」，
      // 后端 error 字段丢了；这里统一走 errText + 下一步指引，别让用户对着状态码猜
      target.error = withActionHint(streamMode.value === 'plain' ? errText(e, '请求失败') : (errText(e, '请求失败')))
      target.streaming = false
    }
  } finally {
    // 只由**最近一次** send 收尾；被切通道 abort 的那次仍要把 sending 复位，
    // 否则 composer 永久禁用。新 send 已领到更大序号时不能替它清状态。
    if (my === sendSeq) {
      sending.value = false
      streamCtl = null
    }
    await scrollToBottom()
  }
}

// 发消息后切走页面：SSE 读到 done 前会一直占连接并写已卸载组件的 ref
onBeforeUnmount(() => {
  streamCtl?.abort()
  streamCtl = null
})

onMounted(async () => {
  // 按**当前通道**初始化，而不是永远先加载搭子的模型表：
  // 顶栏已切到千问时进这个页面，下拉与模型列表都该是千问的
  await applyChannel(labChannel.value)
  loadSessionCost()
})
</script>

<style scoped>
/* 整页铺满内容区：对话要占满高度，输入框贴底。
   纵向布局与间距由全局 .page（flex + gap）负责，这里只补高度。
   顶栏高度走 --lab-header-h（MainLayout 实测写入）：桌面 58px，
   ≤1366px 顶栏换行后会变高——原先写死 96px 会让对话区被顶栏盖住。
   上下各留 20px 余量给内容区的 margin 与页面 gap。 */
.chatlab {
  height: calc(100vh - var(--lab-header-h, 58px) - 40px);
  /* 手机软键盘弹出时 100vh 不随视觉视口收缩，输入区会被顶到屏幕外。
     支持 dvh 的浏览器（现代移动端）改用动态视口高度，键盘一弹高度跟着缩，
     发送键始终留在可视区内；不支持的老浏览器保留上面的 vh 兜底。 */
  height: calc(100dvh - var(--lab-header-h, 58px) - 40px);
  min-height: 480px;
}

.lab-tabs {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.lab-tabs :deep(.ant-tabs-content-holder) {
  flex: 1;
  min-height: 0;
}
.lab-tabs :deep(.ant-tabs-content),
.lab-tabs :deep(.ant-tabs-tabpane) {
  height: 100%;
  min-height: 0;
}
.lab-tabs :deep(.ant-tabs-tabpane) {
  display: flex;
  flex-direction: column;
}
.snippet-pane {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  background: var(--lab-surface);
  border: 1px solid var(--lab-border);
  border-radius: var(--lab-radius);
  padding: 16px;
}
.snippet-title {
  font-size: 12px;
  color: var(--lab-text-mute);
  margin: 10px 0 4px;
}
.snippet-code {
  background: var(--lab-bg-2);
  border: 1px solid var(--lab-border);
  border-radius: var(--lab-radius-xs);
  padding: 10px 12px;
  overflow-x: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
}

/* ---------- 主体 ---------- */
.lab-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--lab-surface);
  border: 1px solid var(--lab-border);
  border-radius: var(--lab-radius);
  box-shadow: var(--lab-shadow);
  overflow: hidden;
}

.chat-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 28px 28px 12px;
  scroll-behavior: smooth;
}
.chat-scroll::-webkit-scrollbar {
  width: 6px;
}
.chat-scroll::-webkit-scrollbar-thumb {
  background: var(--lab-scroll-thumb);
  border-radius: 3px;
}
.chat-scroll::-webkit-scrollbar-thumb:hover {
  background: var(--lab-scroll-thumb-hover);
}

/* ---------- 空态 ---------- */
.empty {
  height: 100%;
  min-height: 320px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 48px 24px;
  animation: empty-in 0.5s cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes empty-in {
  from { opacity: 0; transform: translateY(12px); }
  to { opacity: 1; transform: none; }
}
.empty-icon {
  width: 64px;
  height: 64px;
  border-radius: 20px;
  background: linear-gradient(135deg, var(--lab-primary-dim), rgba(var(--lab-primary-base-rgb), 0.15));
  color: var(--lab-primary);
  font-size: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 20px;
  box-shadow: 0 4px 16px rgba(var(--lab-primary-base-rgb), 0.12);
}
.empty-title {
  font-size: 17px;
  font-weight: 600;
  color: var(--lab-text);
  margin-bottom: 10px;
  letter-spacing: 0.3px;
}
.empty-desc {
  font-size: 12.5px;
  color: var(--lab-text-mute);
  line-height: 2;
}
.empty-model {
  margin-top: 20px;
  font-size: 12px;
  color: var(--lab-text-mute);
}
.empty-model span {
  display: inline-block;
  margin-left: 6px;
  padding: 3px 12px;
  border-radius: var(--lab-radius-pill);
  background: var(--lab-primary-dim);
  color: var(--lab-primary);
  font-family: var(--lab-mono);
  font-weight: 500;
  font-size: 11.5px;
}

/* ---------- 消息 ---------- */
.msg {
  display: flex;
  gap: 12px;
  margin-bottom: 24px;
  align-items: flex-start;
  animation: msg-in 0.35s cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes msg-in {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: none; }
}
.msg-user {
  flex-direction: row-reverse;
}
.msg-main {
  min-width: 0;
  max-width: 76%;
  display: flex;
  flex-direction: column;
}
.msg-user .msg-main {
  align-items: flex-end;
}

.avatar {
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: var(--lab-radius-sm);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  margin-top: 2px;
  flex-shrink: 0;
}
.avatar-user {
  background: linear-gradient(135deg, var(--lab-primary-base), var(--lab-primary-deep));
  color: var(--lab-on-primary-light);
  box-shadow: 0 2px 8px rgba(var(--lab-primary-base-rgb), 0.25);
}
.avatar-bot {
  background: var(--lab-surface-3);
  color: var(--lab-text-sub);
  border: 1px solid var(--lab-border);
}

.bubble {
  padding: 12px 16px;
  border-radius: var(--lab-radius);
  font-size: 14px;
  line-height: 1.8;
  word-break: break-word;
  transition: box-shadow 0.2s ease;
}
.bubble-user {
  background: linear-gradient(135deg, var(--lab-primary-deep), var(--lab-primary-darker));
  color: var(--lab-on-primary-soft);
  border-top-right-radius: 4px;
  box-shadow: 0 2px 12px rgba(var(--lab-primary-deep-rgb), 0.3);
}
.bubble-user:hover {
  box-shadow: 0 4px 18px rgba(var(--lab-primary-deep-rgb), 0.38);
}
.bubble-bot {
  background: var(--lab-surface-2);
  color: var(--lab-text);
  border: 1px solid var(--lab-border);
  border-top-left-radius: 4px;
}
.bubble-bot:hover {
  box-shadow: var(--lab-shadow-card);
}
.bubble-error {
  margin-top: 10px;
  padding: 8px 12px;
  border-top: 1px dashed rgba(var(--lab-danger-base-rgb), 0.35);
  font-size: 12px;
  color: var(--lab-danger);
  display: flex;
  align-items: center;
  gap: 6px;
  background: var(--lab-danger-dim);
  border-radius: var(--lab-radius-sm);
}

/* 思维链 */
.reason {
  margin-bottom: 10px;
}
.reason-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px;
  border: 1px solid var(--lab-border-strong);
  background: var(--lab-surface);
  border-radius: var(--lab-radius-pill);
  font-size: 12px;
  color: var(--lab-text-sub);
  cursor: pointer;
  transition: all 0.2s ease;
}
.reason-toggle:hover {
  border-color: var(--lab-primary-line);
  color: var(--lab-primary);
  background: var(--lab-primary-dim);
}
.reason-toggle:active {
  transform: scale(0.98);
}
.reason-len {
  color: var(--lab-text-mute);
  font-size: 11px;
}
.reason-arrow {
  font-size: 10px;
  transition: transform 0.25s ease;
}
.reason-arrow.open {
  transform: rotate(180deg);
}
.reason-text {
  margin: 10px 0 0;
  padding: 12px 14px;
  background: var(--lab-bg-2);
  border: 1px solid var(--lab-border);
  border-left: 3px solid var(--lab-primary);
  border-radius: var(--lab-radius-sm);
  font-size: 12px;
  line-height: 1.8;
  color: var(--lab-text-sub);
  white-space: pre-wrap;
  max-height: 240px;
  overflow-y: auto;
  font-family: var(--lab-mono);
}

/* 流式光标与等待点 */
.caret {
  display: inline-block;
  width: 2px;
  height: 16px;
  margin-left: 3px;
  vertical-align: -2px;
  background: var(--lab-primary);
  border-radius: 1px;
  animation: blink 0.9s step-end infinite;
}
@keyframes blink {
  50% { opacity: 0; }
}
.thinking {
  display: inline-flex;
  gap: 5px;
  margin-left: 6px;
}
.thinking .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--lab-text-mute);
  animation: bounce 1.3s infinite ease-in-out;
}
.thinking .dot:nth-child(2) { animation-delay: 0.18s; }
.thinking .dot:nth-child(3) { animation-delay: 0.36s; }
@keyframes bounce {
  0%, 60%, 100% { transform: translateY(0); opacity: 0.4; }
  30% { transform: translateY(-5px); opacity: 1; }
}

/* 元信息芯片 */
.meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px;
  border-radius: var(--lab-radius-pill);
  background: var(--lab-surface-2);
  border: 1px solid var(--lab-border);
  font-size: 11px;
  color: var(--lab-text-mute);
  transition: all 0.15s ease;
}
.chip:hover {
  border-color: var(--lab-border-strong);
  background: var(--lab-surface);
}
.chip:active {
  transform: scale(0.97);
}
.chip-cost {
  background: var(--lab-ok-dim);
  border-color: rgba(var(--lab-ok-base-rgb), 0.25);
  color: var(--lab-ok);
  font-weight: 500;
}
.chip-cost.muted {
  background: var(--lab-surface-2);
  border-color: var(--lab-border);
  color: var(--lab-text-mute);
  font-weight: 400;
}

/* ---------- 输入区 ---------- */
.composer {
  flex: none;
  border-top: 1px solid var(--lab-border);
  padding: 14px 20px 16px;
  background: var(--lab-bg-2);
}
.composer-input {
  border-radius: var(--lab-radius-sm) !important;
  border-color: var(--lab-border) !important;
  font-size: 14px;
  resize: none;
  background: var(--lab-surface) !important;
  transition: all 0.2s ease;
}
.composer-input:hover {
  border-color: var(--lab-border-strong) !important;
}
.composer-input:focus,
.composer-input:focus-within {
  border-color: var(--lab-primary) !important;
  box-shadow: 0 0 0 3px var(--lab-primary-dim) !important;
}
.composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 12px;
  flex-wrap: wrap;
}
.bar-left,
.bar-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
/* 通道/模型/模式三个下拉在窄屏放不下时换行，别把右侧按钮挤出去 */
.bar-left {
  flex-wrap: wrap;
}
.model-select {
  min-width: 240px;
}
.hint {
  font-size: 11px;
  color: var(--lab-text-mute);
}
.session-cost b {
  color: var(--lab-text-sub);
  font-weight: 600;
  font-family: var(--lab-mono);
}
/* 触屏可达尺寸：发送键是页面最常用的按钮，36×36 在触屏上偏小
   （手指命中区 < 44px 容易误触旁边的东西）。桌面端保持 36px 的紧凑外观，
   ≤768px 放大到 44×44。 */
.send-btn {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  border: none;
  background: var(--lab-surface-3);
  color: var(--lab-text-mute);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: not-allowed;
  transition: all 0.2s cubic-bezier(0.22, 1, 0.36, 1);
  font-size: 15px;
}
.send-btn.ready {
  background: linear-gradient(135deg, var(--lab-primary-base), var(--lab-primary-deep));
  color: var(--lab-on-primary-light);
  cursor: pointer;
  box-shadow: 0 3px 12px rgba(var(--lab-primary-base-rgb), 0.28);
}
.send-btn.ready:hover {
  transform: translateY(-2px) scale(1.05);
  box-shadow: 0 6px 20px rgba(var(--lab-primary-base-rgb), 0.36);
}
.send-btn.ready:active {
  transform: translateY(0) scale(1);
}

/* ---------- 页脚 ---------- */
.lab-foot {
  flex: none;
  text-align: center;
  font-size: 11px;
  color: var(--lab-text-mute);
  line-height: 1.9;
  opacity: 0.75;
}

/* 窄屏：模型下拉允许收缩换行。断点提到 1024px——768~1024px 这一档
   试调模型名较长时 240px 的硬下限会把右侧「流式模式」挤走、整行错位。 */
@media (max-width: 1024px) {
  .model-select {
    flex: 1 1 160px;
    min-width: 0;
  }
}

/* 触屏命中区 ≥44px（发送键）。断点跟 pointer 而不是宽度——
   触屏笔记本（宽屏 + coarse pointer）也该放大；
   纯桌面窄窗口（1024px，无触屏）保持 36px 的紧凑外观。 */
@media (max-width: 768px), (pointer: coarse) {
  .send-btn {
    width: 44px;
    height: 44px;
    font-size: 17px;
  }
  /* 输入区的三个下拉也是高频触控目标：AntD small 只有 24px，手指易点错 */
  .bar-left :deep(.ant-select-single .ant-select-selector) {
    height: 44px !important;
  }
  .bar-left :deep(.ant-select-selection-item),
  .bar-left :deep(.ant-select-selection-placeholder) {
    line-height: 42px !important;
  }
}

/* 用户要求减少动效时：只保留静态呈现 */
@media (prefers-reduced-motion: reduce) {
  .empty, .msg, .caret, .thinking .dot {
    animation: none;
  }
}
</style>
