<template>
  <div class="page">
    <PageHeader title="账户管理" sub="管理端多账户：admin 全权限，viewer 只读">
      <template #actions>
        <TableDensitySwitch />
      </template>
    </PageHeader>

    <a-alert type="info" show-icon>
      <template #message>角色权限</template>
      <template #description>
        <b>admin</b>：全部操作，含查看/复制完整 API key。<b>viewer</b>：只读——
        可以看仪表盘、用量、模型、key 列表（名称与前缀），但看不到完整 key，
        所有写操作（创建/编辑/删除/签到/发消息）服务端一律拒绝。
        至少保留一个 admin；不能删除当前登录的账户。
      </template>
    </a-alert>

    <a-card :bordered="false" title="账户">
      <template #extra>
        <a-button type="primary" size="small" @click="openCreate">新建账户</a-button>
      </template>
      <a-alert v-if="loadErr" type="error" show-icon :message="loadErr" class="mb-2" />
      <a-table
        :size="tableSize()"
        :pagination="false"
        :columns="columns"
        :data-source="users"
        row-key="username"
        :loading="loading"
        :scroll="{ x: 550 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'username'">
            <span>{{ record.username }}</span>
            <a-tag v-if="record.username === me" color="blue" class="ml-2">当前登录</a-tag>
          </template>
          <template v-else-if="column.key === 'role'">
            <a-tag :color="record.role === 'admin' ? 'gold' : 'default'">
              {{ record.role === 'admin' ? '管理员' : '只读' }}
            </a-tag>
          </template>
          <template v-else-if="column.key === 'created_at'">
            <span class="num">{{ fmtTime(record.created_at) }}</span>
          </template>
          <template v-else-if="column.key === 'ops'">
            <a-button type="link" size="small" @click="openPassword(record)">改密码</a-button>
            <a-button
              v-if="record.role === 'viewer'"
              type="link" size="small"
              :loading="opBusy === record.username + ':role'"
              :disabled="record.username === me || !!opBusy"
              @click="setRole(record, 'admin')"
            >提升为管理员</a-button>
            <a-button
              v-else
              type="link" size="small"
              :loading="opBusy === record.username + ':role'"
              :disabled="record.username === me || !!opBusy"
              title="不能降级最后一个管理员"
              @click="setRole(record, 'viewer')"
            >降为只读</a-button>
            <a-popconfirm title="删除后该账户立即无法登录，确定？" @confirm="removeUser(record)">
              <a-button type="link" size="small" danger :loading="opBusy === record.username + ':del'" :disabled="record.username === me || !!opBusy">删除</a-button>
            </a-popconfirm>
          </template>
        </template>
      </a-table>
    </a-card>

    <!-- 审计日志（admin-only，viewer 会 403）：auth.audit 在 15+ 处埋点，
         此前只有落盘没有读取口。倒序展示 + 动作/操作人筛选。 -->
    <a-card v-if="isAdmin" :bordered="false" title="审计日志">
      <template #extra>
        <!-- wrap：窄屏下两个固定宽控件放不下时换行，不把卡片右缘撑破 -->
        <a-space wrap>
          <LabSelect
            label="审计动作"
            v-model:value="auditAction"
            size="small"
            allow-clear
            placeholder="全部动作"
            style="width: 180px; max-width: 100%"
            :options="auditActions.map((a) => ({ label: a, value: a }))"
          />
          <a-input v-model:value="auditActor" size="small" aria-label="审计操作人筛选" placeholder="操作人" style="width: 120px; max-width: 100%" allow-clear />
          <a-button size="small" :loading="auditLoading" @click="loadAudit">刷新</a-button>
        </a-space>
      </template>
      <a-table
        :size="tableSize()"
        :columns="auditColumns"
        :data-source="auditRows"
        row-key="__i"
        :loading="auditLoading"
        :pagination="{ pageSize: 15, showSizeChanger: false }"
        :sticky="{ offsetHeader: 58 }"
        :scroll="{ x: 600 }"
        :locale="{ emptyText: auditEmpty }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'ts'">
            <span class="num">{{ fmtTime(record.ts) }}</span>
          </template>
          <template v-else-if="column.key === 'action'">
            <a-tag :color="auditTagColor(record.action)">{{ record.action }}</a-tag>
          </template>
          <template v-else-if="column.key === 'detail'">
            <!-- 列上写了 ellipsis，但子元素 break-all 会把它顶掉，长详情把行撑高。
                 改为单行截断 + tooltip 看全文，与请求日志的路径/模型列同口径。 -->
            <a-tooltip :title="record.detail || ''">
              <span class="text-xs truncate inline-block max-w-full">{{ record.detail || '—' }}</span>
            </a-tooltip>
          </template>
        </template>
      </a-table>
      <div class="text-xs text-slate-400 mt-2">共 {{ auditTotal }} 条 · 展示最近 {{ auditRows.length }} 条</div>
      <!-- 读取失败时如实说明，不能让空表 + 「共 0 条」被读成「没有审计记录」 -->
      <a-alert v-if="auditError" type="warning" show-icon class="mt-2" :message="auditError" />
    </a-card>

    <!-- 运维动作（admin-only，清单项 11/13/14）：每个写操作都落审计 -->
    <a-card v-if="isAdmin" :bordered="false" title="运维动作">
      <a-alert type="warning" show-icon class="mb-3">
        <template #message>这些是写操作，按下去立即生效</template>
        <template #description>
          池复位会把冷却/熔断/禁用的账号全部拉回健康——只在你确认是「误伤」时用；
          日常恢复走保活的余额解冻闭环（仪表盘 → 排程设置）。
        </template>
      </a-alert>
      <a-descriptions size="small" :column="1" class="max-w-2xl mb-3">
        <a-descriptions-item label="桌面客户端版本">
          <a-tag :color="versionErr ? 'orange' : 'blue'" :title="versionHint">{{ dupeVersion || '读取中…' }}</a-tag>
          <span class="text-xs text-slate-400 ml-2">客户端自动升级会改变端点行为，升级后请复核模型探测与端口假设</span>
        </a-descriptions-item>
      </a-descriptions>
      <a-space wrap>
        <a-popconfirm title="把所有冷却/熔断/禁用账号复位为健康？仅确认是误伤时使用。" @confirm="reviveAll">
          <a-button size="small" :loading="opsBusy.revive" danger>池一键复位</a-button>
        </a-popconfirm>
        <a-popconfirm title="8980 活着就不动；没在跑会拉起一个新 backend（需要 auth.json 有已登录账号）？" @confirm="relaunchUpstream">
          <a-button size="small" :loading="opsBusy.relaunch">拉起上游 8980</a-button>
        </a-popconfirm>
        <a-button size="small" :loading="opsBusy.backup" @click="downloadBackup">导出配置备份</a-button>
        <a-upload
          v-if="isAdmin"
          :show-upload-list="false"
          accept="application/json,.json"
          :before-upload="restoreBackup"
        >
          <a-button size="small" :loading="opsBusy.restore">恢复配置备份</a-button>
        </a-upload>
      </a-space>
      <div class="text-xs text-slate-400 mt-2">
        备份只含配置类文件（model-map / keys / 用户等）+ 账本行数清单；账本本体（requests/credits 等）请直接拷贝 data/ 目录。备份文件含 key 明文与密码哈希，按敏感凭据保管。
      </div>
    </a-card>

    <!-- 热配置开关（livecfg，admin-only 编辑）：保存即时生效（网关按 mtime 重读），
         不需要重启任何进程。viewer 看得到但控件禁用。 -->
    <a-card :bordered="false" title="运行时开关（热配置）">
      <!-- 读取失败必须拦住保存：saveLive 是整包 PUT，失败后表单停在默认值，
           直接保存会把真实热配置覆盖成默认——宁可禁用也不要静默破坏 -->
      <a-alert
        v-if="liveLoadErr"
        type="error"
        show-icon
        class="mb-3"
        :message="liveLoadErr"
        description="保存已禁用：当前表单显示的是默认值，不是网关的真实配置。请刷新重试，读到当前值后再改。"
      />
      <template #extra>
        <a-button
          v-if="isAdmin"
          type="primary"
          size="small"
          :loading="liveSaving"
          :disabled="!!liveLoadErr"
          @click="saveLive"
        >保存</a-button>
      </template>
      <div class="space-y-3 max-w-xl">
        <div class="flex items-center justify-between">
          <div>
            <div>请求日志记录调用来源</div>
            <div class="text-xs text-slate-400">关闭后请求日志不再记录 ip / ua（请求日志页的来源列将恒为空）</div>
          </div>
          <a-switch aria-label="记录客户端信息" v-model:checked="liveForm.recordClientInfo" :disabled="!isAdmin" />
        </div>
        <div>
          <div>隐藏模型（不进 /v1/models，客户端选不到）</div>
          <LabSelect
            label="隐藏模型"
            v-model:value="liveForm.hiddenModels"
            mode="tags"
            :disabled="!isAdmin"
            placeholder="输入模型 ID 后回车，如 gpt-4o"
            style="width: 100%"
            :token-separators="[',', ' ']"
          />
          <div class="text-xs text-slate-400 mt-1">只是不对外列出，客户端显式传这些名字仍然可用</div>
        </div>
        <div>
          <div>请求日志保留策略（只清归档 .1）</div>
          <div class="flex items-center gap-2 flex-wrap mt-1">
            <a-input-number aria-label="请求日志保留天数" v-model:value="liveForm.reqlogRetention.days" :min="0" :disabled="!isAdmin" style="width: 140px; max-width: 100%" />
            <span class="text-xs text-slate-400">天（0 = 不限）</span>
            <a-input-number aria-label="请求日志保留行数" v-model:value="liveForm.reqlogRetention.maxLines" :min="0" :disabled="!isAdmin" style="width: 140px; max-width: 100%" />
            <span class="text-xs text-slate-400">行（0 = 不限）</span>
          </div>
          <div class="text-xs text-slate-400 mt-1">正在写的 requests.jsonl 永不裁剪；仅超 32MB 轮转后的归档会被清理</div>
        </div>
        <div class="flex items-center justify-between">
          <div>
            <div>软冷却基数（毫秒）</div>
            <div class="text-xs text-slate-400">0 = 回退内置默认；改的是 429/限流类退避的基数</div>
          </div>
          <a-input-number aria-label="软冷却基数（毫秒）" v-model:value="liveForm.softCooldownMs" :min="0" :disabled="!isAdmin" style="width: 140px" />
        </div>
      </div>
    </a-card>

    <!-- 新建账户 -->
    <a-modal v-model:open="createOpen" title="新建账户" :confirm-loading="saving" @ok="submitCreate">
      <a-form ref="createFormRef" :model="createForm" layout="vertical">
        <a-form-item label="用户名" name="username" required extra="2-32 位字母/数字/下划线/连字符"
          :rules="[{ required: true, message: '请填用户名' }, { pattern: /^[A-Za-z0-9_-]{2,32}$/, message: '2-32 位，只允许字母/数字/下划线/连字符' }]">
          <a-input v-model:value="createForm.username" aria-label="用户名" placeholder="如 ops-01" />
        </a-form-item>
        <a-form-item label="密码" name="password" required extra="至少 8 位"
          :rules="[{ required: true, message: '请填密码' }, { min: 8, message: '密码至少 8 位' }]">
          <a-input-password v-model:value="createForm.password" aria-label="密码" />
        </a-form-item>
        <a-form-item label="角色" name="role" required
          :rules="[{ required: true, message: '请选角色' }]">
          <LabSelect label="角色" v-model:value="createForm.role" :options="[{ label: '管理员（admin）', value: 'admin' }, { label: '只读（viewer）', value: 'viewer' }]" />
        </a-form-item>
      </a-form>
    </a-modal>

    <!-- 改密码 -->
    <a-modal v-model:open="pwdOpen" :title="`改密码：${pwdTarget?.username || ''}`" :confirm-loading="saving" @ok="submitPassword">
      <a-form ref="pwdFormRef" :model="pwdForm" layout="vertical">
        <a-form-item label="新密码" name="password" required extra="至少 8 位；保存后该账户的现有登录会立即失效"
          :rules="[{ required: true, message: '请填新密码' }, { min: 8, message: '密码至少 8 位' }]">
          <a-input-password v-model:value="pwdForm.password" aria-label="新密码" />
        </a-form-item>
      </a-form>
    </a-modal>
  </div>
</template>

<script setup lang="ts">
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { App as AntApp } from '@/components/antd'
import LabSelect from '@/components/LabSelect.vue'
import PageHeader from '@/components/PageHeader.vue'
import client from '@/api/client'
import { auth } from '@/stores/auth'
import { fmtTimeCompact } from '@/utils/format'
import { errText } from '@/utils/errText'
import { debounce } from '@/utils/debounce'

// message 走 App.useApp() 的上下文实例（App.vue 已包 <a-app>）。
// 不能解构 App 组件对象本身——那是 undefined，调用 message.success()
// 会 TypeError，把成功路径（关弹窗、刷新列表）整个打断
const { message, modal } = AntApp.useApp()

interface AdminUser {
  username: string
  role: 'admin' | 'viewer'
  created_at?: number
}

const users = ref<AdminUser[]>([])
const me = ref('')
const loading = ref(false)
const saving = ref(false)
// 行内写操作（改角色 / 删除）的在途标记：`用户名:动作`。
// 全表共用一个 ref——同一行同类操作并发会互相覆盖 loading 态，
// 宁可整表锁住（!!opBusy 禁用其它行）也不要出现两个同时在飞的写请求。
const opBusy = ref('')

// **必须显式给 columns**：a-table 靠 dataSource 非空时自动生成列，
// loading 阶段 users=[] 时列不存在，bodyCell 里读 column.key 直接
// TypeError——整个渲染树崩掉，之后数据到了也不再渲染（页面永远空表）
const columns = [
  { title: '用户名', key: 'username' },
  { title: '角色', key: 'role', width: 100 },
  { title: '创建时间', key: 'created_at', width: 170 },
  { title: '操作', key: 'ops', width: 280 },
]

const createOpen = ref(false)
// 账户列表读取失败横幅（表空会被读成「没有账户」）
const loadErr = ref('')
const createForm = reactive({ username: '', password: '', role: 'viewer' })
const createFormRef = ref<any>(null)
const pwdOpen = ref(false)
const pwdTarget = ref<AdminUser | null>(null)
const pwdForm = reactive({ password: '' })
const pwdFormRef = ref<any>(null)

const fmtTime = fmtTimeCompact

async function load() {
  loading.value = true
  try {
    const { data } = await client.get('/auth/users')
    users.value = data.users || []
    me.value = data.me || auth.user?.username || ''
    // 成功必须清掉横幅：否则重试成功后仍挂着「读取失败」
    loadErr.value = ''
  } catch (e: any) {
    // 读取失败不能只靠 toast：toast 几秒消失，空表会被读成「没有账户」
    loadErr.value = errText(e, '账户列表加载失败')
    message.error(loadErr.value)
  } finally {
    loading.value = false
  }
}

function openCreate() {
  createForm.username = ''
  createForm.password = ''
  createForm.role = 'viewer'
  createOpen.value = true
}

async function submitCreate() {
  if (!isAdmin.value) return
  // 前端先校验：空用户名/短密码不该先发请求再回一句后端错误
  try {
    await createFormRef.value?.validate()
  } catch {
    return
  }
  if (saving.value) return
  saving.value = true
  try {
    await client.post('/auth/users', { ...createForm })
    message.success(`已创建 ${createForm.username}`)
    createOpen.value = false
    await load()
  } catch (e: any) {
    message.error(errText(e, '创建失败'))
  } finally {
    saving.value = false
  }
}

function openPassword(u: AdminUser) {
  pwdTarget.value = u
  pwdForm.password = ''
  pwdOpen.value = true
}

async function submitPassword() {
  if (!isAdmin.value) return
  if (!pwdTarget.value) return
  try {
    await pwdFormRef.value?.validate()
  } catch {
    return
  }
  if (saving.value) return
  saving.value = true
  try {
    await client.patch(`/auth/users/${encodeURIComponent(pwdTarget.value.username)}`, { password: pwdForm.password })
    message.success('密码已更新，该账户旧会话已失效')
    pwdOpen.value = false
    await load()
  } catch (e: any) {
    message.error(errText(e, '修改失败'))
  } finally {
    saving.value = false
  }
}

async function setRole(u: AdminUser, role: 'admin' | 'viewer') {
  if (!isAdmin.value) return
  const key = `${u.username}:role`
  if (opBusy.value) return
  opBusy.value = key
  try {
    await client.patch(`/auth/users/${encodeURIComponent(u.username)}`, { role })
    message.success(`已将 ${u.username} 设为 ${role === 'admin' ? '管理员' : '只读'}`)
    await load()
  } catch (e: any) {
    message.error(errText(e, '修改失败'))
  } finally {
    opBusy.value = ''
  }
}

async function removeUser(u: AdminUser) {
  if (!isAdmin.value) return
  const key = `${u.username}:del`
  if (opBusy.value) return
  opBusy.value = key
  try {
    await client.delete(`/auth/users/${encodeURIComponent(u.username)}`)
    message.success(`已删除 ${u.username}`)
    await load()
  } catch (e: any) {
    message.error(errText(e, '删除失败'))
  } finally {
    opBusy.value = ''
  }
}

// ── 审计日志（admin-only）──
const isAdmin = computed(() => auth.user?.role === 'admin')
const auditRows = ref<Array<{ ts: number; actor: string; action: string; target: string; detail: string; __i: number }>>([])
const auditActions = ref<string[]>([])
const auditTotal = ref(0)
const auditLoading = ref(false)
// 筛选切换的竞态守卫：只让最后一次查询写表，旧响应作废
let auditSeq = 0
/** 读取失败：空表 + 「共 0 条」会被读成「没有审计记录」，必须另行说明 */
const auditError = ref('')
const auditAction = ref<string | undefined>(undefined)
const auditActor = ref('')

/** 空态三态：读取中 / 读取失败 / 筛选太窄 / 真没记录 */
const auditEmpty = computed(() => {
  if (auditError.value) return `读取审计日志失败：${auditError.value}`
  if (auditAction.value || auditActor.value.trim()) {
    return '当前筛选条件下没有审计记录——放宽动作 / 操作人筛选再看'
  }
  return '还没有审计记录'
})

const auditColumns = [
  { title: '时间', key: 'ts', width: 150 },
  { title: '操作人', dataIndex: 'actor', width: 110 },
  { title: '动作', key: 'action', width: 150 },
  { title: '对象', dataIndex: 'target', width: 150 },
  { title: '详情', key: 'detail', ellipsis: true },
]

function auditTagColor(action: string) {
  // 失败/拒绝必须最先判：login_failed 含 login，按「登录=绿」走就变成
  // 「失败动作满屏绿灯」（实测审计页 5 条 login_failed 全是绿色）。
  // login 只做全等匹配，不再用前缀正则。
  if (/failed|error|denied/i.test(action)) return 'red'
  if (/delete|revoke|disable/i.test(action)) return 'red'
  if (action === 'login' || /create|save|enable/i.test(action)) return 'green'
  return 'blue'
}

async function loadAudit() {
  // 防抖的下拉 + 连续输入会并发查询：旧的慢响应回来会把新筛选的表和总数
  // 覆盖成上一次条件的结果（筛选条件与表格内容对不上）。只接受最后一次请求
  const seq = ++auditSeq
  auditLoading.value = true
  auditError.value = ''
  try {
    const params = new URLSearchParams({ limit: '500' })
    if (auditAction.value) params.set('action', auditAction.value)
    if (auditActor.value.trim()) params.set('actor', auditActor.value.trim())
    const { data } = await client.get(`/auth/audit?${params}`)
    if (seq !== auditSeq) return // 旧筛选的慢响应，作废
    auditRows.value = (data.rows || []).map((r: any, i: number) => ({ ...r, __i: i }))
    auditActions.value = data.actions || []
    auditTotal.value = data.total || 0
  } catch (e: any) {
    if (seq !== auditSeq) return
    if (e?.response?.status === 403) {
      // viewer 无权读审计：这不是故障，也不是「没有记录」——
      // 静默清空会被读成账号从没操作过
      auditRows.value = []
      auditTotal.value = 0
      auditError.value = '当前账户无权读取审计日志（需要 admin 角色）'
    } else {
      auditRows.value = []
      auditTotal.value = 0
      auditError.value = errText(e, '审计加载失败')
      message.error(auditError.value)
    }
  } finally {
    if (seq === auditSeq) auditLoading.value = false
  }
}

// ── 热配置开关（livecfg）──
const liveSaving = ref(false)
// 热配置读取失败标记：阻止整包保存把真实配置覆盖成默认值
const liveLoadErr = ref('')
const liveForm = reactive({
  recordClientInfo: true, hiddenModels: [] as string[], softCooldownMs: 0,
  reqlogRetention: { days: 0, maxLines: 0 },
})

async function loadLive() {
  try {
    const { data } = await client.get('/system/config')
    Object.assign(liveForm, data.config || {})
    liveLoadErr.value = ''
  } catch (e: any) {
    // 不能静默：saveLive 是整包 PUT，表单停在默认值时保存 = 把真实配置
    // 覆盖成默认。标记失败并禁用保存按钮（模板）。
    liveLoadErr.value = errText(e, '读取热配置失败')
  }
}

async function saveLive() {
  if (!isAdmin.value) return
  if (liveSaving.value) return
  liveSaving.value = true
  try {
    await client.put('/system/config', { ...liveForm })
    message.success('已保存，即时生效（网关按 mtime 重读，无需重启）')
  } catch (e: any) {
    message.error(errText(e, '保存失败'))
  } finally {
    liveSaving.value = false
  }
}

// ── 运维动作（清单项 11/13/14）──
const dupeVersion = ref('')
// 版本读取失败标记：失败显示「读取失败」并标红，不与「未检出」混淆
const versionErr = ref(false)
// 后端 200 + {version:null,hint} 同时表示「没装」与「探测失败（如非 Windows）」：
// hint 摊在 tooltip 里，别让一次探测失败只显示成确定的「未检出」
const versionHint = ref('')
const opsBusy = reactive({ revive: false, relaunch: false, backup: false, restore: false })

async function loadVersion() {
  try {
    const { data } = await client.get('/system/dumate-version')
    dupeVersion.value = data.version || '未检出'
    versionHint.value = data.hint || ''
    // 没读到版本但后端给了 hint（注册表查询失败/非 Windows）：这是「没探测到」，
    // 不是确定的「不存在」——标橙并让 tooltip 说明
    versionErr.value = !data.version && !!data.hint
  } catch (e) {
    // 读取失败与「确实没检出」是两回事：标错误态，别让故障被读成结论
    dupeVersion.value = '读取失败'
    versionHint.value = ''
    versionErr.value = true
  }
}

async function reviveAll() {
  if (!isAdmin.value) return
  if (opsBusy.revive) return
  opsBusy.revive = true
  try {
    const { data } = await client.post('/system/pool-revive-all')
    message.success(`已复位 ${data.revived}/${data.sick} 个账号`)
  } catch (e: any) {
    message.error(errText(e, '复位失败'))
  } finally { opsBusy.revive = false }
}

async function relaunchUpstream() {
  if (!isAdmin.value) return
  if (opsBusy.relaunch) return
  opsBusy.relaunch = true
  try {
    const { data } = await client.post('/system/upstream-relaunch', {}, { timeout: 30000 })
    if (data.ok) message.success(data.detail)
    else message.error(data.detail || '失败')
  } catch (e: any) {
    message.error(errText(e, '触发失败'))
  } finally { opsBusy.relaunch = false }
}

async function downloadBackup() {
  if (!isAdmin.value) return
  if (opsBusy.backup) return
  opsBusy.backup = true
  try {
    // POST + 显式 includeSecrets：这是一次「换机迁移」的完整备份，需要可恢复的
    // 明文 key/口令哈希。端点已改为 POST + admin-only + 审计（审计 2026-12-28）。
    const res = await client.post('/system/backup', { includeSecrets: true }, { responseType: 'blob' })
    const url = URL.createObjectURL(res.data)
    const a = document.createElement('a')
    a.href = url
    a.download = `dumate2api-backup-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
    message.success('备份已下载（含 key 明文，按敏感凭据保管）')
  } catch (e: any) {
    message.error(errText(e, '导出失败'))
  } finally { opsBusy.backup = false }
}

/**
 * 恢复配置备份（调研 P1-8）。
 * a-upload 的 before-upload 返回 false 阻止它自己上传；我们自己在前端读
 * 文件、校验 JSON 形状后 POST /system/restore（服务端还会再校验一次白名单）。
 * 服务端恢复前自动备份当前配置，界面把备份文件名摊出来——这是可回退依据。
 */
async function restoreBackup(file: File) {
  if (!isAdmin.value) return false
  if (opsBusy.restore) return false
  let payload: any
  try {
    payload = JSON.parse(await file.text())
  } catch {
    message.error('文件不是合法 JSON')
    return false
  }
  // 恢复会覆盖本机全部配置文件——与 BackupView 的「预览 → 确认 → 写入」对齐：
  // 至少给一次明确确认，说清覆盖范围与当前态会被备份
  const files = payload && payload.config && typeof payload.config === 'object'
    ? Object.keys(payload.config)
    : []
  const ok = await new Promise<boolean>((resolve) => {
    modal.confirm({
      title: '恢复配置备份？',
      content: `备份包含 ${files.length} 个配置文件${files.length ? `（${files.join(' / ')}）` : ''}，`
        + '将覆盖本机当前同名配置（当前态会先自动备份）。账本本体与账号凭证不在此操作范围内。',
      okText: '恢复',
      okType: 'danger',
      cancelText: '取消',
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    })
  })
  if (!ok) return false
  opsBusy.restore = true
  try {
    const { data } = await client.post('/system/restore', payload)
    message.success(`已恢复 ${data.restored.length} 个配置文件；当前态已备份为 ${data.backup}`)
    await loadLive()
  } catch (e: any) {
    message.error(errText(e, '恢复失败'))
  } finally { opsBusy.restore = false }
  return false
}

onMounted(() => {
  load()
  if (isAdmin.value) {
    loadAudit()
    loadLive()
    loadVersion()
  }
})

// 筛选变化自动重查（不用手动点刷新）。auditActor 是连续输入，逐字触发
// 会打 1 次/键的 500 行审计查询；400ms 防抖收敛到停手后一次。
// auditAction 是离散下拉，不做防抖——下拉选择后立即回结果是预期行为。
const loadAuditDebounced = debounce(loadAudit, 400)
watch([auditAction, auditActor], (values, oldValues) => {
  if (!isAdmin.value) return
  if (values[0] !== oldValues?.[0]) loadAudit()
  else loadAuditDebounced()
})
onBeforeUnmount(() => loadAuditDebounced.cancel())
</script>
