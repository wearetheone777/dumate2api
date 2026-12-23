<template>
  <div class="page">
    <PageHeader title="模型管理" :sub="isTw
      ? 'TRAE Work 的模型表由上游下发，本地不可编辑'
      : isQd ? 'Qoder 的模型表由上游下发，带倍率（price_factor）'
        : isQw ? '千问办公的模型表由上游下发，本地不可编辑'
          : isWb ? 'WorkBuddy 的模型表由上游下发（双区域只读目录，带 credits 倍率）'
            : '客户端传来的模型名 → 上游实际使用的 ID'">
      <template #actions>
        <TableDensitySwitch />
      </template>
    </PageHeader>

    <!-- ============ TRAE Work：上游下发的完整模型表（含消耗倍率） ============ -->
    <a-card v-if="isTw" :bordered="false">
      <template #title>
        <span class="section-title">TRAE Work 模型</span>
        <a-tag class="ml-2" color="cyan">只读</a-tag>
        <span v-if="twModels.length" class="text-xs text-slate-500 ml-2">
          上游表 {{ twModels.length }} 个 · 对话可用 {{ twChat.length }} 个
        </span>
        <!-- 上游拉取时间：模型表有 5 分钟缓存，没有这个时间戳就分不清
             「刷新后还是旧的」到底是缓存命中还是上游没变 -->
        <span v-if="twFetchedAt" class="text-xs text-slate-400 ml-2">
          数据时间 {{ fmtFetchedAt(twFetchedAt) }}
        </span>
      </template>
      <template #extra>
        <!-- 区域切换在顶栏（国内版/国际版）：本页只显示当前区域的模型表 -->
        <a-button v-if="!readonly" size="small" class="ghost-btn mr-2" :loading="twBillingChecking" @click="runTwBillingCheck">
          计费自检
        </a-button>
        <!-- 排查「为什么某个名字调不通」时才看上游全量（subagent / 占位条目）；
             默认收窄到可用对话模型，与下方表格口径一致。
             **必须从事件对象取值**：@change 触发时 v-model 还没把新值写回
             twShowAll，直接读 ref 会拿旧值（实测勾上后表格仍是 20 行） -->
        <a-checkbox
          v-model:checked="twShowAll"
          class="mr-2 text-xs"
          @change="(e: any) => { twShowAll = e.target.checked; loadTwModels(false); }"
        >
          含内部模型
        </a-checkbox>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="loadTwModels(true)">
          刷新
        </a-button>
      </template>

      <!-- 通道元信息：这些是通道级的，不随模型变 -->
      <div v-if="twStatus" class="qw-channel-row">
        <div class="qw-channel-cell">
          <div class="cell-label">可用账号</div>
          <div class="cell-value num">{{ twStatus.accounts ?? '—' }}</div>
        </div>
        <div class="qw-channel-cell">
          <div class="cell-label">当前账号</div>
          <div class="cell-value">{{ twStatus.account || '—' }}</div>
        </div>
        <div class="qw-channel-cell">
          <div class="cell-label">Token 状态</div>
          <div class="cell-value">
            <a-tag :color="twStatus.refreshExpired ? 'red' : 'green'">
              {{ twStatus.refreshExpired ? 'refresh token 已过期' : '有效' }}
            </a-tag>
          </div>
        </div>
      </div>

      <a-alert v-if="twError" type="warning" show-icon class="mt-3" :message="withActionHint(twError)" />

      <!-- 链路状态（2026-11-06）：三条链路的开关与优先级。开关在环境变量里，
           这里只读展示——排障「请求实际走了哪条链」看这里 -->
      <a-alert
        v-if="twLinks"
        type="info"
        show-icon
        class="mt-3"
      >
        <template #message>
          对话链路 ·
          <a-tag :color="twLinks.remote !== 'off' ? 'blue' : 'default'">Remote {{ twLinks.remote === 'auto-only' ? '（auto 档）' : twLinks.remote === 'auto+manual' ? '（auto+显式）' : '关' }}</a-tag>
          <a-tag :color="twLinks.solo ? 'blue' : 'default'">SOLO raw {{ twLinks.solo ? '开' : '关' }}</a-tag>
          <a-tag color="default">utils_chat（默认主力）</a-tag>
          <a-tag :color="twLinks.sessionBilling ? 'green' : 'orange'">逐轮精确账单 {{ twLinks.sessionBilling ? '开' : '关' }}</a-tag>
          <!-- 运行期开关（热改，与 env 并联）：一眼看出 Max/降级是不是被管理端打开 -->
          <a-tag v-if="twLinks.runtime?.maxMode.enabled" color="blue">Max 运行期开（{{ twLinks.runtime.maxMode.models.length || '全部' }}）</a-tag>
          <a-tag v-if="twLinks.runtime?.degradeEnabled" color="orange">降级已启用</a-tag>
          <a-tag v-if="twLinks.runtime?.pickStrategy === 'credits-desc'" color="purple">积分优先</a-tag>
          <span class="text-xs text-slate-500 ml-1">优先级：{{ twLinks.priority }}</span>
        </template>
        <template #description>
          <span class="text-xs">
            思考档位：上游声明支持的模型
            <b class="num">{{ twReasoningModels.length }}</b> 个<template v-if="twReasoningModels.length">（{{ twReasoningModels.slice(0, 3).map((m: any) => m.id).join('、') }}<template v-if="twReasoningModels.length > 3"> 等</template>）</template>；
            1M Max：<b class="num">{{ twMaxModels.length }}</b> 个。
            两个能力当前上游目录均为 0/协议已就绪——开关开了没生效是上游未声明，
            不是网关问题。
          </span>
        </template>
      </a-alert>

      <!-- 计费自检结果：TRAE 没有逐笔账单，实测倍率来自 consumed 增量 ÷ tokens。
           billed 为 null（没测到增量）比「比值偏离」更常见，单独标黄 -->
      <a-alert
        v-if="twBillingResult"
        :type="twBillingResult.ok
          ? (twBillingResult.billed == null || twBillingResult.ratio == null
            ? 'warning'
            : (Math.abs(twBillingResult.ratio - 1) > 0.05 ? 'warning' : 'success'))
          : 'error'"
        show-icon class="mt-3"
      >
        <template #message>
          <template v-if="twBillingResult.ok">
            计费自检 · {{ twBillingResult.model }}：标称 {{ twBillingResult.expected ?? '—' }}，
            实测 {{ twBillingResult.billed ?? '—' }}，
            比值 {{ twBillingResult.ratio ?? '—' }}
            <span class="text-slate-500">
              （{{ twBillingResult.account || '账号未知' }}，Δconsumed {{ twBillingResult.delta ?? '—' }}，tokens {{ twBillingResult.tokens?.total ?? '—' }}，{{ twBillingResult.elapsedMs }}ms）
            </span>
          </template>
          <template v-else>计费自检失败：{{ withActionHint(twBillingResult.error) }}</template>
        </template>
        <template #description>
          <span class="text-xs">{{ twBillingResult.warning || twBillingResult.note || '' }}</span>
        </template>
      </a-alert>

      <!-- 模型信息表：倍率 / 折扣 / 上下文 / 输出上限，字段带来源标记。
           与搭子、千问共用同一个组件——三条通道的字段形状统一，
           三份实现必然各自漂移 -->
      <a-alert v-if="twInfoError" type="warning" show-icon class="mb-3 mt-3"
        :message="`模型目录拉取失败，模型信息不可得：${twInfoError}`" />
      <ModelInfoTable
        :channel="'traework'"
        :preloaded="twInfoRows"
        :scope="twInfoMeta.scope"
        :scopes="twInfoMeta.scopes"
        :cached="twInfoMeta.cached"
        :merged="twInfoMeta.merged"
        :clear-cache-loading="twCacheClearing"
        :can-clear="!readonly"
        class="mt-3"
        @clear-cache="clearTwModelCache"
      />

      <div class="text-xs text-slate-500 mt-3">
        调用时用前缀名（如 <span class="font-mono">traework/glm-5.2</span>）；不带前缀的名字一律走搭子。
      </div>
    </a-card>

    <!-- TRAE 的额度：与千问的三个池子不同，这里是每个账号独立的一份 credits，
         签到领取。放在模型页是因为「这个模型花什么」和「还剩多少」是同一问题的两面 -->
    <a-card v-if="isTw" title="TRAE Work 额度" :bordered="false">
      <!-- 三态：正在读取 / 读取失败 / 真没账号。
           原先「还没有 TRAE Work 账号」在加载窗口里也会出现，
           会被读成「确认没有账号」——上方元信息行却显示着账号数 -->
      <a-spin v-if="!twCreditsLoaded && !twCreditsError" size="small" />
      <a-empty v-else-if="!twRows.length && !twCreditsError" description="还没有 TRAE Work 账号——到「账号管理」添加后这里会显示额度" />
      <a-alert v-else-if="!twRows.length" type="error" show-icon class="mb-3">
        <template #message>额度查询失败：{{ withActionHint(twCreditsError) }}</template>
        <template #description>上方模型表来自通道状态（账号文件仍在），是查询失败不是没有账号——点「刷新」重试。</template>
      </a-alert>
      <template v-else>
        <a-row :gutter="[16, 16]">
          <a-col :xs="24" :sm="12" :lg="12">
            <div class="qw-pool">
              <div class="qw-pool-head">
                <span class="qw-pool-label">剩余额度合计</span>
              </div>
              <div class="qw-pool-value num">
                <!-- 浮点累加可能出 5392.629999999999（PointsView 同款问题）：
                     非整数时按 2 位小数 -->
                {{ fmtInt(twTotals.remain) }}
                <span v-if="twTotals.limit" class="qw-pool-cap">/ {{ fmtInt(twTotals.limit) }}</span>
              </div>
              <div class="qw-pool-sub">
                按账号独立计算，不共享
                <template v-if="isIntlRegion()">；国际版订阅制按请求数计，不进积分合计</template>
              </div>
            </div>
          </a-col>
          <a-col :xs="24" :sm="12" :lg="12">
            <div class="qw-pool">
              <div class="qw-pool-head">
                <span class="qw-pool-label">今日已签到</span>
              </div>
              <div class="qw-pool-value num">{{ twTotals.checked }} / {{ twRows.length }}</div>
              <div class="qw-pool-sub">
                签到每日一次，幂等
                <template v-if="isIntlRegion()">· 国际版无签到接口</template>
              </div>
            </div>
          </a-col>
        </a-row>
      </template>
    </a-card>

    <!-- ============ 千问办公：模型表由上游下发，本地改不了，所以只读展示 ============ -->
    <a-card v-else-if="isQw" :bordered="false">
      <template #title>
        <span class="section-title">千问办公模型</span>
        <a-tag class="ml-2" color="blue">开关跟随本机</a-tag>
      </template>
      <template #extra>
        <a-tooltip title="只测免费模型 minimax3.1flash，不消耗积分">
          <a-button v-if="!readonly" size="small" class="ghost-btn mr-2" :loading="qwTesting" @click="testQwModels()">
            {{ qwTesting ? '测试中…' : '测免费模型' }}
          </a-button>
        </a-tooltip>
        <a-button v-if="!readonly" size="small" class="ghost-btn mr-2" :loading="qwBillingChecking" @click="runQwBillingCheck">
          计费自检
        </a-button>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="load(true)">刷新</a-button>
      </template>
      <EmptyState v-if="!qwModels.length" :count="0" :error="withActionHint(qwError)"
        :loading="loading" description="未取到模型列表——先确认「账号管理」里有可用的千问办公账号，再点「刷新」" />
      <template v-else>
        <!-- 顶部三张并排：账号、套餐、token 状态。
             不放主表里是因为这些是「通道」级别的元信息，不随模型变 -->
        <div v-if="qwStatus" class="qw-channel-row">
          <div class="qw-channel-cell">
            <div class="cell-label">账号</div>
            <div class="cell-value">{{ qwStatus.account || '—' }}</div>
          </div>
          <div class="qw-channel-cell">
            <div class="cell-label">套餐</div>
            <div class="cell-value">
              {{ qwStatus.tier || '—' }}
              <span v-if="qwStatus.planId" class="cell-sub">({{ qwStatus.planId }})</span>
            </div>
          </div>
          <div class="qw-channel-cell">
            <div class="cell-label">Token 状态</div>
            <div class="cell-value">
              <a-tag :color="qwStatus.refreshExpired ? 'red' : (qwStatus.tokenExpired ? 'orange' : 'green')">
                {{ qwStatus.refreshExpired ? 'refresh token 已过期' : (qwStatus.tokenExpired ? 'token 已过期' : '有效') }}
              </a-tag>
            </div>
          </div>
          <div class="qw-channel-cell">
            <div class="cell-label">ACP 实定档位</div>
            <div class="cell-value">
              <!-- new_prompt 不接受逐轮指定模型，档位由上游按账号/套餐定——
                   建会话响应的 extra_data.mode 是唯一观测口 -->
              <span class="font-mono text-xs">{{ qwStatus.acpMode || '—' }}</span>
              <span v-if="!qwStatus.acpMode" class="cell-sub">尚无 ACP 会话</span>
            </div>
          </div>
          <div class="qw-channel-cell" v-if="qwStatus.maas">
            <div class="cell-label">MaaS 直连</div>
            <div class="cell-value">
              <a-tag :color="qwStatus.maas.available ? 'green' : 'default'">
                {{ qwStatus.maas.available ? '可用' : (qwStatus.maas.enabled ? '凭证不可用' : '未启用') }}
              </a-tag>
              <span v-if="qwStatus.maas.expiresAtMs" class="cell-sub">
                到期 {{ fmtTime(qwStatus.maas.expiresAtMs) }}
              </span>
            </div>
          </div>
          <div class="qw-channel-cell" v-if="qwStatus.langfuse">
            <div class="cell-label">Langfuse</div>
            <div class="cell-value">
              <a-tag :color="qwStatus.langfuse.configured ? 'green' : 'default'">
                {{ qwStatus.langfuse.configured ? '导出中' : '未配置' }}
              </a-tag>
              <span v-if="qwStatus.langfuse.queued" class="cell-sub">队列 {{ qwStatus.langfuse.queued }}</span>
            </div>
          </div>
        </div>

        <!-- 计费自检结果：千问没有标称倍率，只有实测成本（三池余额差值）。
             成本为 null（没测到）比数字本身更需要醒目 -->
        <a-alert
          v-if="qwBillingResult"
          :type="qwBillingResult.ok ? (qwBillingResult.cost == null ? 'warning' : 'info') : 'error'"
          show-icon class="mt-3"
        >
          <template #message>
            <template v-if="qwBillingResult.ok">
              计费自检 · {{ qwBillingResult.model }}：本次成本 {{ qwBillingResult.cost ?? '—' }} 积分，
              每千 token {{ qwBillingResult.billed ?? '—' }}
              <span class="text-slate-500">
                （{{ qwBillingResult.account || '账号未知' }}，tokens {{ qwBillingResult.tokens?.total ?? '—' }}，
                付费池 {{ qwBillingResult.pools?.paid ?? '—' }}，{{ qwBillingResult.elapsedMs }}ms）
              </span>
            </template>
            <template v-else>计费自检失败：{{ withActionHint(qwBillingResult.error) }}</template>
          </template>
          <template #description>
            <span class="text-xs">{{ qwBillingResult.warning || qwBillingResult.note || '' }}</span>
          </template>
        </a-alert>

        <!-- 测试结果：每个模型一个档位标签，失败原因 hover 可见 -->
        <div v-if="qwTestResults.length" class="mt-3">
          <div class="text-xs text-slate-400 mb-1">测试结果（串行 · max_tokens=8 · 首字即停）</div>
          <div class="flex flex-wrap gap-2">
            <a-tooltip v-for="r in qwTestResults" :key="r.model" :title="r.message || `${r.status} · ${r.latencyMs}ms`">
              <a-tag :color="TIER_COLORS[r.tier] || 'default'">
                {{ r.model }} · {{ r.label }} · {{ r.latencyMs }}ms
              </a-tag>
            </a-tooltip>
          </div>
        </div>

        <a-table
          :size="tableSize()"
          :pagination="false"
          :data-source="modelRows"
          :columns="modelColumns"
          row-key="id"
          class="mt-3"
          :scroll="{ x: 760 }"
          :sticky="{ offsetHeader: 58 }"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'enabled'">
              <label class="inline-flex items-center gap-1 cursor-pointer">
                <a-switch
                  :aria-label="`${record.disabled ? '启用' : '停用'}模型 ${record.name}`"
                  size="small"
                  :checked="!record.disabled"
                  :disabled="qwTesting || readonly"
                  @change="(v: boolean) => toggleQwModel(record.id, !v)"
                />
                <span :class="record.disabled ? 'text-slate-500' : 'text-green-700'">
                  {{ record.disabled ? '已关' : '启用' }}
                </span>
              </label>
            </template>
            <template v-else-if="column.key === 'test'">
              <a-tooltip v-if="!record.free" title="非免费模型，测试会消耗真实积分，已禁用">
                <a-button size="small" type="link" disabled>测试</a-button>
              </a-tooltip>
              <a-button v-else size="small" type="link" :disabled="qwTesting || readonly" @click="testQwModels(record.id)">测试</a-button>
            </template>
            <template v-else-if="column.key === 'name'">
              <div class="font-medium">{{ record.name }}</div>
              <div class="text-xs text-slate-400">中文显示名（来自上游）</div>
            </template>
            <template v-else-if="column.key === 'id'">
              <span class="font-mono text-xs">{{ record.id }}</span>
            </template>
            <template v-else-if="column.key === 'prefixed'">
              <span class="font-mono text-xs">{{ record.prefixed }}</span>
              <div class="text-xs text-slate-400">调用时使用的全名</div>
            </template>
            <template v-else-if="column.key === 'rate'">
              <span v-if="record.rate != null" class="font-medium num">{{ record.rate.toFixed(2) }}×</span>
              <span v-else class="text-xs text-slate-400">—</span>
            </template>
            <template v-else-if="column.key === 'usage'">
              <div v-if="record.usage" class="qw-model-usage">
                <span class="font-medium num">{{ record.usage.requests }}</span>
                <span class="text-xs text-slate-400 ml-1">次</span>
                <div class="text-xs text-slate-500">
                  {{ fmtQw(record.usage.total) }} 积分
                </div>
              </div>
              <span v-else class="text-xs text-slate-400">—</span>
            </template>
            <template v-else-if="column.key === 'last'">
              <span v-if="record.last" class="text-xs num">{{ fmtTime(record.last) }}</span>
              <span v-else class="text-xs text-slate-400">—</span>
            </template>
          </template>
        </a-table>

        <div class="text-xs text-slate-500 mt-3">
          调用时用前缀名（如 <span class="font-mono">qwen/{{ qwModels[0]?.id || 'pro' }}</span>）；
          不带前缀的名字一律走搭子。模型开关是本机的，刷新目录不会重置；目录删掉的模型自动清理。
        </div>

        <!-- 三项能力覆盖层：没动过跟随目录，动过标「已改」+ 可撤回 -->
        <div class="mt-4 border-t border-slate-200 dark:border-slate-700 pt-3">
          <div class="section-title mb-2">能力覆盖 <span class="text-xs text-slate-500 font-normal">（跟随上游目录 · 改后本机生效）</span></div>
          <div v-for="o in qwOverrides" :key="o.key" class="qw-override-row">
            <div class="qw-override-head">
              <span class="font-mono text-xs">{{ o.key }}</span>
              <a-tag v-if="o.dirty" color="orange" class="ml-2">已改</a-tag>
              <a-button v-if="o.dirty && !readonly" type="link" size="small" class="ml-auto" @click="clearQwOverride(o.key)">跟随目录</a-button>
            </div>
            <div class="qw-override-fields">
              <label class="qw-override-field">
                <span>上下文</span>
                <a-select
                  size="small"
                  :aria-label="`${o.key} 上下文上限`"
                  :value="String(o.effectiveContext ?? '')"
                  :options="[
                    { label: '跟随目录', value: '' },
                    { label: '200K', value: '200000' },
                    { label: '500K', value: '500000' },
                    { label: '1M', value: '1000000' },
                    { label: '2M', value: '2000000' },
                  ]"
                  style="width: 130px; max-width: 100%"
                  :disabled="readonly"
                  @change="(v: string) => v ? saveQwOverride(o.key, 'context', v) : clearQwOverride(o.key)"
                />
              </label>
              <label class="qw-override-field">
                <span>图片输入</span>
                <a-switch
                  :aria-label="`${o.key} 图片输入能力`"
                  size="small"
                  :checked="!!o.effectiveVision"
                  :disabled="readonly"
                  @change="(v: boolean) => saveQwOverride(o.key, 'vision', v)"
                />
              </label>
              <label class="qw-override-field" v-if="o.reasoning">
                <span>思考强度</span>
                <a-select
                  size="small"
                  :value="String(o.effectiveReasoning ?? 'auto')"
                  :options="[
                    { label: '跟随目录', value: 'auto' },
                    { label: '关闭', value: 'none' },
                    { label: '低', value: 'low' },
                    { label: '中', value: 'medium' },
                    { label: '高', value: 'high' },
                  ]"
                  style="width: 120px; max-width: 100%"
                  :disabled="readonly"
                  @change="(v: string) => v === 'auto' ? clearQwOverride(o.key) : saveQwOverride(o.key, 'reasoning', v)"
                />
              </label>
            </div>
          </div>
        </div>
      </template>
    </a-card>

    <!-- 千问模型信息：上下文 / 输出上限 / 倍率（price_factor，上游下发）。
         拉表失败（凭证过期等）时显示横幅说明为什么倍率为空 -->
    <a-card v-if="isQw" :bordered="false">
      <template #title>
        <span class="section-title">模型信息</span>
        <a-tag class="ml-2" color="cyan">上游下发 · 可覆盖</a-tag>
      </template>
      <a-alert v-if="qwInfoError" type="warning" show-icon class="mb-3"
        :message="withActionHint(`模型目录拉取失败，倍率/上下文不可得：${qwInfoError}`)" />
      <ModelInfoTable :channel="'qwenwork'" :preloaded="qwInfoRows" />
    </a-card>

    <!-- 千问办公的积分池：这条通道的模型消耗走这里的额度，
         与搭子的积分是两套账。放在模型页是因为「这个模型要花什么」
         和「还剩多少」是同一个问题的两面。 -->
    <a-card v-if="isQw" title="千问办公积分" :bordered="false">
      <EmptyState v-if="!qw?.ok" :count="0" :error="withActionHint(qw?.error || '')"
        :loading="loading" description="取不到千问积分——先确认「账号管理」里有可用的千问办公账号，再点「刷新」" />
      <template v-else>
        <a-row :gutter="[16, 16]">
          <a-col v-for="w in qw.wallets" :key="w.id" :xs="24" :sm="12" :lg="6">
            <div class="qw-pool">
              <div class="qw-pool-head">
                <span class="qw-pool-label">{{ w.label }}</span>
                <a-tag color="blue" class="qw-mini">付费</a-tag>
              </div>
              <div class="qw-pool-value num">
                {{ fmtQw(w.balance) }}
              </div>
              <div class="qw-pool-sub">
                <template v-if="w.id === 'monthly'">
                  <template v-if="qw.accountCount > 1">{{ qw.accountCount }} 个账号合计 · </template>
                  按有效期<template v-if="w.resetAt"> · {{ fmtReset(w.resetAt) }} 刷新</template>
                </template>
                <template v-else>充值 / 赠送</template>
              </div>
            </div>
          </a-col>
          <a-col :xs="24" :sm="12" :lg="6">
            <div class="qw-pool">
              <div class="qw-pool-head">
                <span class="qw-pool-label">今日消耗</span>
                <a-tag class="qw-mini">经本网关</a-tag>
              </div>
              <div class="qw-pool-value num">{{ fmtQw(qw.today.total) }}</div>
              <div class="qw-pool-sub">{{ qw.today.requests }} 次请求</div>
            </div>
          </a-col>
        </a-row>
        <!-- 部分和披露：余额查询失败的账号不计入合计，不说出来会被读成全量读数 -->
        <a-alert v-if="qw.partial || qw.failedAccounts > 0" type="warning" show-icon class="mt-3"
          :message="`有 ${qw.failedAccounts} 个账号余额未知，以上各池合计只含已知部分（${qw.totalKnown} / ${qw.accountCount} 个账号）`" />
        <a-alert v-if="qw.misreadAccounts > 0" type="info" show-icon class="mt-2"
          :message="`其中 ${qw.misreadAccounts} 个账号余额已用权威总数校正（池子分配未知，total 可信，不代表已用光）`" />
      </template>
    </a-card>

    <!-- ============ Qoder：模型表上游下发，带倍率（price_factor） ============ -->
    <a-card v-if="isQd" :bordered="false">
      <template #title>
        <span class="section-title">Qoder 模型</span>
        <a-tag class="ml-2" color="cyan">只读</a-tag>
        <span v-if="qdModels.length" class="text-xs text-slate-500 ml-2">
          共 {{ qdModels.length }} 个 · 低倍率 {{ qdCheapCount }} 个
        </span>
      </template>
      <template #extra>
        <!-- 区域切换在顶栏（国内版/国际版）：本页只显示当前区域的模型表 -->
        <a-button v-if="!readonly" size="small" class="ghost-btn mr-2" :loading="billingChecking" @click="runBillingCheck">计费自检</a-button>
        <!-- 输出上限探测（P2-20）：模型表声称的上限普遍虚高（实测 16 个模型
             8 个被静默钳制，最狠声称 1M 实际 32K）。这是**显式运维动作**，
             一次要跑 4 档长输出——不在页面加载时自动跑。 -->
        <a-button v-if="!readonly" size="small" class="ghost-btn mr-2" :loading="probeRunning" :disabled="probeRunning" @click="runOutputProbe">输出上限探测</a-button>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="loadQd(true)">刷新</a-button>
      </template>

      <!-- 通道元信息：账号数 / 当前账号 / token 状态。Qoder 不需要客户端，
           所以这里没有 wasm 那一栏 -->
      <div v-if="qdStatus" class="qw-channel-row">
        <div class="qw-channel-cell">
          <div class="cell-label">可用账号</div>
          <div class="cell-value num">{{ qdStatus.accounts ?? '—' }}</div>
        </div>
        <div class="qw-channel-cell">
          <div class="cell-label">当前账号</div>
          <div class="cell-value">
            {{ qdStatus.account || '—' }}
            <span class="cell-sub">无需客户端</span>
          </div>
        </div>
        <div class="qw-channel-cell">
          <div class="cell-label">Token 状态</div>
          <div class="cell-value">
            <a-tag :color="qdStatus.refreshExpired ? 'red' : 'green'">
              {{ qdStatus.refreshExpired ? 'refresh token 已过期' : '有效' }}
            </a-tag>
          </div>
        </div>
      </div>

      <a-alert v-if="qdError" type="warning" show-icon class="mt-3" :message="withActionHint(qdError)" />

      <!-- 计费自检结果：上游静默改路由的可见性（billed_rate vs 标称倍率）。
           ratio≠1 不一定是改路由——错峰优惠与倍率元数据过期都是合法偏差 -->
      <a-alert
        v-if="billingResult"
        :type="billingResult.ok ? (billingResult.ratio != null && Math.abs(billingResult.ratio - 1) > 0.05 ? 'warning' : 'success') : 'error'"
        show-icon class="mt-3"
      >
        <template #message>
          <template v-if="billingResult.ok">
            计费自检 · {{ billingResult.model }}：标称 {{ billingResult.expected ?? '—' }}，
            实测 {{ billingResult.billed ?? '—' }}，
            比值 {{ billingResult.ratio ?? '—' }}
            <span v-if="billingResult.account" class="text-slate-500">（{{ billingResult.account }}，{{ billingResult.elapsedMs }}ms）</span>
          </template>
          <template v-else>计费自检失败：{{ withActionHint(billingResult.error) }}</template>
        </template>
        <template #description>
          <span class="text-xs">{{ billingResult.note || '比值≈1 正常；≠1 不一定是改路由——错峰优惠与倍率元数据过期都会造成偏差，结合模型页标称值人工判读。' }}</span>
        </template>
      </a-alert>

      <!-- 模型信息表：倍率（可排序）/ 上下文 / 输出上限，字段带来源标记。
           与搭子、千问、TRAE 共用同一个组件——Qoder 原本是单独一份 a-table，
           那份没有输出上限、也没有倍率排序 -->
      <a-alert v-if="qdInfoError" type="warning" show-icon class="mb-3 mt-3"
        :message="`模型目录拉取失败，模型信息不可得：${qdInfoError}`" />
      <ModelInfoTable :channel="'qoder'" :preloaded="qdInfoRows" class="mt-3" />

      <!-- 输出上限实测结论（P2-20）：clamped 标「32K ⚠ 钳制 4×」、at_least 标「64K ✓」。
           **没测过的模型不在此表**——没测 ≠ 没钳制。 -->
      <a-alert
        v-if="probeResult"
        :type="probeResult.ok ? (probeResult.verdict === 'clamped' ? 'warning' : 'success') : 'error'"
        show-icon class="mt-3"
      >
        <template #message>
          <template v-if="probeResult.ok">
            输出上限探测 · {{ probeResult.model }}：
            <template v-if="probeResult.verdict === 'unbounded'">
              <b>上游不理 max_tokens</b>——传 {{ fmtK(probeResult.unbounded?.requested) }} 回来
              {{ fmtK(probeResult.unbounded?.completion) }}，说明没有可测的上限
            </template>
            <template v-else-if="probeResult.verdict === 'clamped'">
              声明 {{ fmtK(probeResult.modelMaxTokens) }}，
              <b>实测 {{ fmtK(probeResult.clamped) }}（被钳制）</b>
            </template>
            <template v-else-if="probeResult.verdict === 'at_least'">
              至少 {{ fmtK(probeResult.atLeast) }}（追平过该档，未撞顶）
            </template>
            <template v-else>测不出（{{ probeResult.verdict }}）——如实记录，不猜</template>
            <span class="text-slate-500">（{{ Math.round((probeResult.elapsedMs || 0) / 1000) }}s，{{ probeResult.steps?.length || 0 }} 档）</span>
          </template>
          <template v-else>输出上限探测失败：{{ withActionHint(probeResult.error) }}</template>
        </template>
        <template #description>
          <span class="text-xs">
            「۞ 不受 max_tokens」不是「上限很大」，是<b>上游压根不看这个字段</b>（真机实测：传 4096 回来 24706，其中 reasoning 23513）。
            所以别再指望靠 max_tokens 钳制 Qoder 的输出量——要控长度只能用提示词。
          </span>
        </template>
      </a-alert>
      <!-- 探测进度：单档 3~4 分钟，四档十几分钟。轮询期间要给看得见的进度 -->
      <a-alert v-else-if="probeRunning && probeStatus" type="info" show-icon class="mt-3">
        <template #message>
          正在探测 {{ probeStatus.model }}（{{ probeStatus.region }}）…
          已用 {{ Math.round((probeStatus.elapsedMs || 0) / 1000) }}s（单档约 3~4 分钟，四档可能十几分钟；
          超过 20 分钟会自动终止本页等待并提示，上游任务不受影响）
        </template>
        <template #description>
          <span class="text-xs">
            单档真机约 3~4 分钟（{{ probeStatus.model }} 的四档串行可能十几分钟）。
            可以离开本页，结果会落盘；回来点「刷新」看结论。
          </span>
        </template>
      </a-alert>

      <div v-if="qdProbeRows.length" class="text-xs text-slate-500 mt-2">
        已实测 {{ qdProbeRows.length }} 个模型：
        <span v-for="(p, i) in qdProbeRows.slice(0, 8)" :key="p.model" class="ml-1">
          <span class="font-mono">{{ p.model }}</span>
          <span :class="p.verdict === 'clamped' ? 'text-orange-600' : p.verdict === 'at_least' ? 'text-cyan-700' : 'text-slate-400'">
            {{ p.label }}<template v-if="p.stale">（陈旧）</template>
          </span><template v-if="i < Math.min(7, qdProbeRows.length - 1)">、</template>
        </span>
      </div>

      <div class="text-xs text-slate-500 mt-3">
        调用时用前缀名（如 <span class="font-mono">qoder/gfmodel</span>）；不带前缀的名字一律走搭子。
        <span class="text-amber-700">倍率是相对值（上游 price_factor），实际扣费 = 倍率 × 用量；开发调试请挑「省额度」的 0.1 档。</span>
        <span class="text-slate-500">倍率为 0 的是错峰/免费模型，旁边并列显示原价——0 表示当前不扣费，不是「这个模型不要钱」。</span>
      </div>
    </a-card>

    <!-- Qoder 的额度：userQuota（订阅内）与 addOnQuota（签到/赠送）**分开显示**，
         不能相加——Free 套餐的 userQuota 恒为 0，免费用户实际能用的就是 addOnQuota -->
    <a-card v-if="isQd" title="Qoder 额度" :bordered="false">
      <a-spin v-if="!qdCreditsLoaded && !qdCreditsError" size="small" />
      <a-empty v-else-if="!qdCredits.length && !qdCreditsError" description="还没有 Qoder 账号——到「账号管理」添加并签到领取积分后这里才有额度" />
      <a-alert v-else-if="!qdCredits.length" type="error" show-icon class="mb-3">
        <template #message>额度查询失败：{{ withActionHint(qdCreditsError) }}</template>
        <template #description>是查询失败不是没有账号——点「刷新」重试。</template>
      </a-alert>
      <template v-else>
        <!-- 部分失败：有账号行但某些账号额度取不到。不能整体当失败（其他账号
             的额度是真的），也不能静默吞掉——失败账号在下方行里有 error，
             这里给一条汇总横幅说明本次是部分成功 -->
        <a-alert v-if="qdCreditsError" type="warning" show-icon class="mb-3"
          :message="`部分账号额度查询失败：${qdCreditsError}`"
          description="下方只显示取到额度的账号；失败账号的额度为「—」，不是 0。" />
        <a-row :gutter="[16, 16]">
          <a-col :xs="24" :sm="12" :lg="12">
            <div class="qw-pool">
              <div class="qw-pool-head"><span class="qw-pool-label">签到积分合计</span></div>
              <div class="qw-pool-value num text-cyan-700">{{ fmtQw(qdTotals.addOn) }}</div>
              <div class="qw-pool-sub">签到/赠送得到，免费用户实际可用</div>
            </div>
          </a-col>
          <a-col :xs="24" :sm="12" :lg="12">
            <div class="qw-pool">
              <div class="qw-pool-head"><span class="qw-pool-label">套餐内额度合计</span></div>
              <div class="qw-pool-value num">{{ fmtQw(qdTotals.user) }}</div>
              <div class="qw-pool-sub">订阅套餐内，Free 套餐恒为 0</div>
            </div>
          </a-col>
        </a-row>
        <div class="text-xs text-slate-500 mt-3">
          两份额度<b>不可相加</b>：前者是签到/赠送，后者是订阅套餐内。
        </div>
      </template>
    </a-card>

    <!-- ============ WorkBuddy：第五通道，模型表双区域（credits 标倍率） ============ -->
    <a-card v-if="isWb" :bordered="false">
      <template #title>
        <span class="section-title">WorkBuddy 模型</span>
        <a-tag class="ml-2" color="cyan">只读</a-tag>
        <a-tag :color="regionStore.current === 'intl' ? 'purple' : 'blue'" class="ml-1">
          {{ regionStore.current === 'intl' ? '国际目录' : '国内目录' }}
        </a-tag>
        <span v-if="wbModels.length" class="text-xs text-slate-500 ml-2">
          共 {{ wbModels.length }} 个 · 免费 {{ wbFreeCount }} 个
        </span>
      </template>
      <template #extra>
        <a-button v-if="!readonly" size="small" class="ghost-btn mr-2" :loading="wbBillingChecking" @click="runWbBillingCheck">
          计费自检
        </a-button>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="loadWb(true)">刷新</a-button>
      </template>

      <div v-if="wbStatus" class="qw-channel-row">
        <div class="qw-channel-cell">
          <div class="cell-label">可用账号</div>
          <div class="cell-value num">{{ wbStatus.accounts ?? '—' }}</div>
        </div>
        <div class="qw-channel-cell">
          <div class="cell-label">上游端点</div>
          <div class="cell-value font-mono text-xs">
            {{ regionStore.current === 'intl' ? 'www.workbuddy.ai' : 'copilot.tencent.com' }}
          </div>
        </div>
        <div class="qw-channel-cell">
          <div class="cell-label">协议</div>
          <div class="cell-value">标准 OpenAI（SSE）</div>
        </div>
      </div>

      <a-alert v-if="wbError" type="warning" show-icon class="mt-3" :message="withActionHint(wbError)" />

      <!-- 计费自检结果：口径同 TRAE（套餐剩余额前后差值），国际版无 credits 接口时如实报 unsupported -->
      <a-alert
        v-if="wbBillingResult"
        :type="wbBillingResult.ok
          ? (wbBillingResult.billed == null || wbBillingResult.ratio == null
            ? 'warning'
            : (Math.abs(wbBillingResult.ratio - 1) > 0.05 ? 'warning' : 'success'))
          : (wbBillingResult.unsupported ? 'info' : 'error')"
        show-icon class="mt-3"
      >
        <template #message>
          <template v-if="wbBillingResult.ok">
            计费自检 · {{ wbBillingResult.model }}：标称 {{ wbBillingResult.expected ?? '—' }}，
            实测 {{ wbBillingResult.billed ?? '—' }}，
            比值 {{ wbBillingResult.ratio ?? '—' }}
            <span class="text-slate-500">
              （{{ wbBillingResult.account || '账号未知' }}，Δ {{ wbBillingResult.delta ?? '—' }}，tokens {{ wbBillingResult.tokens?.total ?? '—' }}，{{ wbBillingResult.elapsedMs }}ms）
            </span>
          </template>
          <template v-else>计费自检未完成：{{ withActionHint(wbBillingResult.error) }}</template>
        </template>
        <template #description>
          <span class="text-xs">{{ wbBillingResult.warning || wbBillingResult.note || '' }}</span>
        </template>
      </a-alert>

      <a-spin v-if="loading && !wbModels.length" size="small" />
      <a-empty v-else-if="!wbModels.length" :description="withActionHint(wbError) || '未取到模型列表——先确认「账号管理」里有该区域的 WorkBuddy 账号'" />
      <a-table v-else :size="tableSize()" :data-source="wbModels" :columns="wbColumns" row-key="id"
        :pagination="{ pageSize: 20, size: 'small', showSizeChanger: false }"
        :scroll="{ x: 760 }"
        :sticky="{ offsetHeader: 58 }">
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'name'">
            <span>{{ record.name }}</span>
            <a-tag v-for="b in record.badges" :key="b" color="orange" class="ml-1" size="small">{{ b }}</a-tag>
          </template>
          <template v-else-if="column.key === 'prefixed'">
            <span class="font-mono text-xs">workbuddy/{{ record.id }}</span>
          </template>
          <template v-else-if="column.key === 'rate'">
            <a-tag v-if="record.free" color="green">免费</a-tag>
            <span v-else-if="record.rate != null" class="num">×{{ record.rate }}</span>
            <span v-else class="text-slate-400">—</span>
          </template>
          <template v-else-if="column.key === 'ctx'">
            <span class="num">{{ fmtInt(record.contextWindow) }}</span>
            <span v-if="record.contextWindowDefault" class="text-xs text-slate-400">
              （默认 {{ fmtInt(record.contextWindowDefault) }}）
            </span>
          </template>
          <template v-else-if="column.key === 'maxTokens'">
            <span class="num">{{ fmtInt(record.maxTokens) }}</span>
          </template>
          <template v-else-if="column.key === 'reasoning'">
            <span v-if="record.reasoning && record.reasoning.efforts.length" class="text-xs">
              {{ record.reasoning.efforts.join(' / ') }}
            </span>
            <span v-else-if="record.reasoning && record.reasoning.defaultEffort" class="text-xs">
              默认 {{ record.reasoning.defaultEffort }}
            </span>
            <span v-else class="text-slate-400">—</span>
          </template>
          <template v-else-if="column.key === 'multimodal'">
            <a-tag :color="record.multimodal ? 'green' : 'default'">{{ record.multimodal ? '是' : '否' }}</a-tag>
          </template>
        </template>
      </a-table>
      <div class="text-xs text-slate-500 mt-3">
        调用时用前缀名（如 <span class="font-mono">workbuddy/glm-5.3</span>）；不带前缀的名字一律走搭子。
        credits 倍率是上游标注（x0.00 = 免费）；上下文给的是<b>上限档</b>（maxInputTokens），
        括号里是上游默认档——两档别混。
      </div>
    </a-card>

    <!-- WorkBuddy 额度：billing 域的套餐包（签到仅国内版） -->
    <a-card v-if="isWb" title="WorkBuddy 额度" :bordered="false">
      <a-spin v-if="!wbCreditsLoaded && !wbCreditsError" size="small" />
      <a-empty v-else-if="!wbCredits.length && !wbCreditsError" description="还没有 WorkBuddy 账号——到「账号管理」添加后这里会显示套餐额度" />
      <a-alert v-else-if="!wbCredits.length" type="error" show-icon class="mb-3">
        <template #message>额度查询失败：{{ withActionHint(wbCreditsError) }}</template>
        <template #description>是查询失败不是没有账号——点「刷新」重试。</template>
      </a-alert>
      <template v-else>
        <!-- 部分失败：整体失败（上面 error 分支）与全成功之间还有这一档——
             有账号行、但部分号的额度查询失败。不能整体报失败抹掉成功行 -->
        <a-alert v-if="wbCreditsError" type="warning" show-icon class="mb-3"
          :message="`部分账号额度查询失败：${wbCreditsError}`"
          description="下方只显示取到额度的账号；失败账号的额度为「—」，不是 0。" />
        <a-row :gutter="[16, 16]">
          <a-col :xs="24" :sm="12" :lg="12">
            <div class="qw-pool">
              <div class="qw-pool-head"><span class="qw-pool-label">剩余积分合计</span></div>
              <div class="qw-pool-value num">{{ fmtQw(wbTotals.remain) }}</div>
              <div class="qw-pool-sub">billing 套餐包按账号独立，不共享</div>
            </div>
          </a-col>
          <a-col :xs="24" :sm="12" :lg="12">
            <div class="qw-pool">
              <div class="qw-pool-head"><span class="qw-pool-label">今日已签到</span></div>
              <div class="qw-pool-value num">{{ isIntlRegion() ? '—' : `${wbTotals.checked} / ${wbCredits.length}` }}</div>
              <div class="qw-pool-sub">{{ isIntlRegion() ? '国际版没有签到接口' : '签到每日一次，幂等' }}</div>
            </div>
          </a-col>
        </a-row>
      </template>
    </a-card>

    <!-- 以下全部是搭子专用：别名映射、上游原生模型、对外暴露、网关实际返回。
         切到千问时不显示——它们描述的是搭子那条链路。 -->
    <template v-if="!isQw && !isTw && !isQd && !isWb">
    <!-- 通道元信息行：与 TRAE 模型页同构（上游端口 / 托管 / 登录账号）。
         放在模型表上方是因为这些是**通道级**的，不随模型变 -->
    <div class="qw-channel-row">
      <div class="qw-channel-cell">
        <div class="cell-label">上游端口</div>
        <div class="cell-value">
          <span class="num">{{ dumateMeta.port ?? '—' }}</span>
          <a-tag v-if="dumateMeta.managed" color="blue" class="ml-1">自建</a-tag>
        </div>
      </div>
      <div class="qw-channel-cell">
        <div class="cell-label">桌面登录账号</div>
        <div class="cell-value">
          <!-- 桌面凭证失效时 activeProfile() 就是 null，这里必然显示 —。
               与「凭证来源：网页凭证回落」并排时容易被读成「桌面账号丢了」，
               所以补一句说明：此刻请求走的是网页池，— 是预期而不是故障。 -->
          <template v-if="dumateMeta.account">{{ dumateMeta.account }}</template>
          <template v-else>
            <span class="text-slate-400">—</span>
            <span v-if="dumateOnWebFallback" class="cell-sub">桌面凭证失效，当前走网页池</span>
          </template>
        </div>
      </div>
      <div class="qw-channel-cell">
        <div class="cell-label">凭证来源</div>
        <div class="cell-value">
          <!-- 桌面凭证不可用时会自动回落到网页池（见 fallback-web.js）。
               **两种「不可用」必须分开**：ready=false 且 fallback.available=true
               → 请求仍能成功（走网页池）；两者都不可用 → 请求真的全失败。
               把后者说成「网页凭证回落」会把排查引向错误方向。
               infos 未加载时显示 —，不下任何结论。 -->
          <template v-if="!channelStore.infos['dumate']">
            <span class="text-slate-400">—</span>
          </template>
          <template v-else-if="channelStore.infos['dumate']!.ready">
            <a-tag color="green">桌面凭证</a-tag>
          </template>
          <template v-else-if="channelStore.infos['dumate']!.fallback?.available">
            <a-tag color="orange">网页凭证回落</a-tag>
          </template>
          <template v-else>
            <a-tag color="red">凭证不可用</a-tag>
            <span class="cell-sub">回落也不可用</span>
          </template>
        </div>
      </div>
    </div>

    <!-- 模型信息：上下文 / 输出上限 / 类型。**没有倍率**——搭子的计费在
         上游账单里，本地拿不到单价，如实显示「无此数据」而不是估算一个 -->
    <a-card :bordered="false">
      <template #title>
        <span class="section-title">模型信息</span>
        <a-tag class="ml-2" color="blue">只读</a-tag>
        <span v-if="map && map.catalog" class="text-xs text-slate-500 ml-2">
          目录 {{ catalogSourceText(map.catalog.source) }} · {{ map.catalog.count }} 个
          <template v-if="map.catalog.asOf"> · {{ map.catalog.asOf }}</template>
        </span>
      </template>
      <template #extra>
        <a-button v-if="!readonly" size="small" class="ghost-btn mr-2" :loading="dmBillingChecking" @click="runDmBillingCheck">
          计费自检
        </a-button>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="load(true)">刷新</a-button>
      </template>
      <a-alert v-if="dumateInfoError" type="warning" show-icon class="mb-3"
        :message="`模型目录拉取失败，模型信息不可得：${dumateInfoError}`" />
      <ModelInfoTable :channel="'dumate'" :preloaded="dumateInfoRows" />
      <!-- 计费自检结果：搭子没有标称倍率，只有实测「每千 token 积分成本」
           （网页余额差值口径，与 chatlab 的消耗同源）。cost=null 是「没测到」
           不是 0——界面要把它和 0 分开说，否则会被读成「这次没花钱」 -->
      <a-alert
        v-if="dmBillingResult"
        class="mt-3"
        :type="dmBillingResult.ok ? (dmBillingResult.costState === 'ok' ? 'success' : 'warning') : 'error'"
        show-icon
      >
        <template #message>
          <template v-if="dmBillingResult.ok">
            计费自检 · {{ dmBillingResult.model }}（映射到 {{ dmBillingResult.mapped }}）：
            实测成本 <span class="num">{{ dmBillingResult.cost ?? '—' }}</span> 积分 /
            <span class="num">{{ dmBillingResult.tokens ?? '—' }}</span> tokens
            <template v-if="dmBillingResult.billed != null">
              ≈ <span class="num">{{ dmBillingResult.billed }}</span> 积分/千token
            </template>
            <template v-else-if="dmBillingResult.costState === 'unmeasured'">
              （没测到：并发流量混入或结算延迟，不按 0 报）
            </template>
            <template v-else-if="dmBillingResult.costState === 'zero'">
              （成本 0：请求太小低于余额精度，换个更长的探针或看多次均值）
            </template>
            <template v-else-if="dmBillingResult.costState === 'negative'">
              （负值：上游结算异常，如实标注）
            </template>
            <span class="text-slate-500">· {{ dmBillingResult.elapsedMs }}ms</span>
          </template>
          <template v-else>计费自检失败：{{ withActionHint(dmBillingResult.error) }}</template>
        </template>
      </a-alert>
    </a-card>

    <!-- 路由组（P1-7）：一个对外模型名 → 多条通道按可用性择优。
         为什么只读：组的写入是「改路由表」，写错的后果是请求静默走错通道（响应仍 200）。
         先让「此刻会走谁 / 跳过了谁 / 为什么」可见，编辑后面再做 -->
    <a-card title="路由组" :bordered="false">
      <template #extra>
        <span class="text-xs text-slate-400 mr-2">{{ rgFile }}</span>
        <a-button size="small" class="ghost-btn" :loading="rgLoading" @click="loadRouteGroups">刷新</a-button>
      </template>
      <a-alert v-if="rgError" type="error" show-icon :message="rgError" class="mb-2" />
      <a-empty v-else-if="!rgLoading && !rgGroups.length" description="未配置路由组——在 data/route-groups.json 里添加组定义（改完网关按 mtime 热读，无需重启）" />
      <div v-else class="space-y-3">
        <div v-for="g in rgGroups" :key="g.name">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-mono">{{ g.name }}</span>
            <a-tag :color="g.chosen ? 'green' : 'red'">
              {{ g.chosen ? `此刻走第 ${g.chosen.index} 个：${g.chosen.model}` : '此刻全部不可用（请求会回 503 并逐条说明）' }}
            </a-tag>
          </div>
          <div class="text-xs mt-1 space-y-0.5">
            <div v-for="m in g.members" :key="m.index">
              <span class="text-slate-500">{{ m.index }}.</span>
              <span class="font-mono ml-1">{{ m.model }}</span>
              <span class="text-slate-500 ml-1">→ {{ m.channel }}</span>
              <a-tag :color="m.ok ? 'green' : 'default'" class="ml-1">{{ m.ok ? '可用' : '不可用' }}</a-tag>
              <span v-if="!m.ok" class="text-orange-600 ml-1">{{ m.reason }}</span>
            </div>
          </div>
        </div>
      </div>
      <a-alert v-if="rgDropped.length" type="warning" show-icon class="mt-2" :message="`配置里有 ${rgDropped.length} 条未生效`">
        <div v-for="(d, i) in rgDropped" :key="i" class="text-xs">{{ d.name || '(无名)' }}：{{ d.why }}</div>
      </a-alert>
    </a-card>

    <!-- 搭子的积分：与 TRAE 的额度卡同构，回答「这些模型花的是哪份额度」。
         与千问的三池、TRAE 的 credits 是三套账，数字不能相加 -->
    <a-card title="搭子积分" :bordered="false">
      <EmptyState v-if="!dumatePoints" :count="0" :loading="loading" :error="dumatePtsErr"
        description="取不到搭子积分——确认网关在线，且「账号管理」里有可用的搭子网页账号" />
      <template v-else>
        <!-- 数据来源与账号：网页凭证链路下这是**单个账号**的额度，与仪表盘
             「积分余额」卡（多账号合计）口径不同，必须说清否则会被当成合计 -->
        <div class="text-xs text-slate-500 mb-3">
          <template v-if="dumatePoints.via === 'web'">
            来源：网页凭证 · 账号「{{ dumatePoints.account_name }}」（单账号口径；
            多账号合计见仪表盘「积分余额」卡）
          </template>
          <template v-else>
            来源：本地后端（桌面凭证）{{ dumatePoints.account_name ? '· ' + dumatePoints.account_name : '' }}
          </template>
        </div>
        <a-row :gutter="[16, 16]">
          <a-col :xs="24" :sm="12" :lg="8">
            <div class="qw-pool">
              <div class="qw-pool-head">
                <span class="qw-pool-label">可用余额</span>
                <a-tag class="qw-mini">上游账单</a-tag>
              </div>
              <div class="qw-pool-value num">
                {{ fmtQw(dumatePoints.left) }}
                <span class="qw-pool-cap">/ {{ fmtQw(dumatePoints.total) }}</span>
              </div>
              <div class="qw-pool-sub">已用 {{ fmtQw(dumatePoints.used) }}</div>
            </div>
          </a-col>
          <a-col :xs="24" :sm="12" :lg="8">
            <div class="qw-pool">
              <div class="qw-pool-head">
                <span class="qw-pool-label">额度包</span>
              </div>
              <div class="qw-pool-value num">{{ dumatePoints.packages?.length ?? '—' }}</div>
              <div class="qw-pool-sub">订阅 + 增量包</div>
            </div>
          </a-col>
          <a-col :xs="24" :sm="12" :lg="8">
            <div class="qw-pool">
              <div class="qw-pool-head">
                <span class="qw-pool-label">今日消耗</span>
                <a-tag class="qw-mini">经本网关</a-tag>
              </div>
              <div class="qw-pool-value num">
                {{ dumateTodayCost == null ? '—' : fmtQw(dumateTodayCost) }}
              </div>
              <div class="qw-pool-sub">
                <!-- 上游账单无法逐笔归因，这个数是余额游标差（见 points-cursor.js）。
                     取不到就显示 —，不补 0——0 会被读成「今天没花钱」 -->
                <template v-if="dumateTodayCost == null">上游未给出账单</template>
                <template v-else>来自上游账单</template>
              </div>
            </div>
          </a-col>
        </a-row>
      </template>
    </a-card>

    <a-card v-if="!readonly" :bordered="false">
      <div class="card-head-row">
        <div>
          <span class="section-title">模型映射</span>
        </div>
        <a-space>
          <a-button size="small" :loading="probing" @click="probeAll">探测上游</a-button>
          <a-button size="small" @click="addAlias">新增别名</a-button>
          <a-popconfirm title="恢复为默认映射？当前改动会丢失" @confirm="reset">
            <a-button size="small" danger :loading="saving" :disabled="saving">恢复默认</a-button>
          </a-popconfirm>
          <a-button type="primary" size="small" :loading="saving" @click="save">保存</a-button>
        </a-space>
      </div>

      <a-alert v-if="dmMapErr" type="error" show-icon class="mb-3" :message="dmMapErr" />
      <a-alert
        type="info"
        show-icon
        class="mb-3"
        message="云端模型目录可自动同步；探针用于确认某个名字上游是否真的接受。探测会向上游发一个 1 token 的最小请求。"
      />

      <a-table
        :size="tableSize()"
        :pagination="false"
        :data-source="rows"
        :columns="columns"
        row-key="name"
        :scroll="{ x: 680 }"
      >
        <template #bodyCell="{ column, record, index }">
          <template v-if="column.key === 'name'">
            <a-input v-model:value="record.name" aria-label="客户端模型名" size="small" placeholder="客户端模型名" />
          </template>
          <template v-else-if="column.key === 'target'">
            <!-- 每行一个同名选择器，靠行内容区分：屏幕阅读器要能听出
                 是哪个客户端模型名映射到哪个上游目标（AntD Select 不透传
                 aria-label 到内部 input，故用 label 包裹） -->
            <LabSelect
              :label="`上游目标 · ${record.name || '未命名'}`"
              v-model:value="record.target"
              size="small"
              style="width: 100%"
              :options="targetOptions"
            />
          </template>
          <template v-else-if="column.key === 'native'">
            <a-tag v-if="record.upstream_native" color="green">上游原生</a-tag>
            <a-tag v-else color="default">别名转换</a-tag>
          </template>
          <template v-else-if="column.key === 'probe'">
            <template v-if="probeMap[record.name]">
              <a-tag v-if="probeMap[record.name].ok" color="green">接受</a-tag>
              <a-tooltip v-else :title="probeMap[record.name].error">
                <a-tag color="red">{{ probeMap[record.name].status || '错误' }}</a-tag>
              </a-tooltip>
            </template>
            <span v-else class="text-slate-400 text-xs">—</span>
          </template>
          <template v-else-if="column.key === 'action'">
            <a-button type="link" size="small" danger @click="removeRow(index)">删除</a-button>
          </template>
        </template>
      </a-table>
    </a-card>

    <a-row :gutter="[16, 16]">
      <a-col :xs="24" :sm="12" :lg="12">
        <a-card title="上游原生模型" :bordered="false">
          <div class="text-xs text-slate-500 mb-2">
            上游直接认识的 ID，无需转换。上游<b>没有模型列表接口</b>，这三个是探测出来的；
            其余名字（glm-5.2 / glm-5.1 / glm-4.6 等）实测一律 404。
          </div>
          <a-tag v-for="m in upstreamModels" :key="m" color="green" class="mb-1">{{ dumateLabel(m) }}</a-tag>
        </a-card>
      </a-col>
      <a-col :xs="24" :sm="12" :lg="12">
        <a-card title="对外暴露给客户端" :bordered="false">
          <div class="text-xs text-slate-500 mb-2">
            网关 /v1/models 返回的条目，Codex 与 Claude Code 从这里选模型。
          </div>
          <a-tag v-for="m in exposed" :key="m" color="blue" class="mb-1">
            {{ dumateLabel(m) }}
            <!-- 别名要标出实际落到哪个上游模型：不标的话「claude-3-5-sonnet」
                 看起来像独立模型，实际走的是 model-text -->
            <span v-if="dumateTarget(m)" class="opacity-70"> → {{ dumateTarget(m) }}</span>
          </a-tag>
          <div class="text-xs text-slate-500 mt-2">默认回落模型：{{ map?.fallback }}</div>
        </a-card>
      </a-col>
    </a-row>

    <a-card title="云端网关模型（本地回落链路）" :bordered="false">
      <div class="text-xs text-slate-500 mb-3">
        桌面链路挂掉回落到云端网关时用的模型名空间。2026-11-06 真机实测定案：
        云端只认下面 6 个路由名（社区对外别名与本地后端真名一律 404）。
        云端名清单<b>只读</b>——它来自探测结果，手改只会造出必失败的模型；
        可编辑的是<b>本地名 → 云端名</b>的回落映射（fallback-web 回落时共用，
        目标必须在上面清单里，保存时后端会校验）。
      </div>
      <div class="mb-4">
        <div class="text-sm font-medium mb-2">云端路由名（只读，实跑身份见括号）</div>
        <a-tag v-for="m in cloudUpstream" :key="m" color="purple" class="mb-1">{{ dumateLabel(m) }}</a-tag>
      </div>
      <div>
        <div class="flex items-center justify-between mb-2">
          <span class="text-sm font-medium">回落映射（本地名 → 云端名）</span>
          <a-button v-if="!readonly" size="small" @click="addCloudAlias">新增映射</a-button>
        </div>
        <a-table
          :size="tableSize()"
          :pagination="false"
          :data-source="cloudAliasRows"
          :columns="cloudAliasColumns"
          row-key="__k"
        >
          <template #bodyCell="{ column, record, index }">
            <template v-if="column.key === 'from'">
              <a-input v-model:value="record.from" aria-label="本地模型名" size="small" placeholder="本地模型名，如 glm-5" :disabled="readonly" />
            </template>
            <template v-else-if="column.key === 'to'">
              <a-select
                v-model:value="record.to"
                aria-label="云端目标模型名"
                size="small"
                style="width: 100%"
                :options="cloudTargetOptions"
                :disabled="readonly"
              />
            </template>
            <template v-else-if="column.key === 'action'">
              <a-button v-if="!readonly" type="link" size="small" danger @click="removeCloudAliasRow(index)">删除</a-button>
            </template>
          </template>
        </a-table>
        <div class="text-xs text-slate-400 mt-1">
          内置映射 glm-5 → glm-53 是同系换代代偿（本地实跑 5.2、云端最接近的是 5.3）；
          model-artifact-validate 在云端没有对应物，刻意不映射——404 如实失败，不悄悄变成普通聊天。
        </div>
      </div>
    </a-card>

    <!-- 上游 max_tokens 上限自学习观测：上游模型表不带 maxOutputTokens，
         撞 400 时网关学习 N 并落盘（7 天 TTL），之后自动 clamp。这张卡让
         「网关帮我兜了什么」第一次可见。 -->
    <a-card title="上游 max_tokens 上限（自学习）" :bordered="false">
      <template #extra>
        <a-button size="small" :loading="capsLoading" @click="loadCaps">刷新</a-button>
      </template>
      <div class="text-xs text-slate-500 mb-2">
        上游模型表不带输出上限——第一次撞上限（400）时网关记下 N 并自动钳制后续请求，
        学习条目 7 天过期。expired 的条目会在下次撞限时重新学习。
      </div>
      <a-table
        :size="tableSize()"
        :data-source="capsRows"
        :columns="capsColumns"
        row-key="model"
        :pagination="false"
        :scroll="{ x: 560 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'cap'">
            <span class="num">{{ fmtInt(record.cap) }}</span>
          </template>
          <template v-else-if="column.key === 'source'">
            <a-tag v-if="record.source === 'learned'" color="purple">已学习</a-tag>
            <a-tag v-else-if="record.source === 'builtin'" color="green">内置表</a-tag>
            <a-tag v-else color="default">未知</a-tag>
          </template>
          <template v-else-if="column.key === 'learned_at'">
            <span v-if="record.expired" class="text-slate-400">已过期</span>
            <span v-else-if="record.learned_at" class="num">{{ fmtTime(record.learned_at) }}</span>
            <span v-else class="text-slate-400">—</span>
          </template>
        </template>
      </a-table>
    </a-card>

    <a-card title="网关实际返回" :bordered="false">
      <div class="flex items-center justify-between mb-2">
        <span class="text-xs text-slate-500">
          直接读取网关的 /v1/models，确认改动已生效
          <template v-if="gatewayViaKey">
            · 网关按 key 通道过滤，当前为 key「{{ gatewayViaKey }}」的视角
          </template>
        </span>
        <a-button size="small" :loading="loadingGateway" @click="loadGateway">刷新</a-button>
      </div>
      <a-table
        :size="tableSize()"
        :pagination="false"
        :data-source="gatewayList"
        :columns="gatewayColumns"
        row-key="id"
        :sticky="{ offsetHeader: 58 }"
        :locale="{ emptyText: gatewayError || '网关列表为空（上游未返回任何模型条目）' }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'owned'">
            <!-- TRAE 宝 / 千帆是**同一份凭证下的另一种对话身份**，不是普通
                 代理转换——笼统标「代理转换」会让它们看起来像 TRAE/搭子
                 的普通别名，分不清免费豁免与 JSON mode 的边界 -->
            <a-tag v-if="String(record.id || '').startsWith('traebao/')" color="geekblue">
              TRAE 宝（免费）
            </a-tag>
            <a-tag v-else-if="String(record.id || '').startsWith('qianfan/')" color="purple">
              千帆透传
            </a-tag>
            <a-tag v-else :color="record.owned_by === 'dumate' ? 'green' : 'default'">
              {{ record.owned_by === 'dumate' ? '上游原生' : '代理转换' }}
            </a-tag>
          </template>
        </template>
      </a-table>
    </a-card>
    </template>
  </div>
</template>

<script setup lang="ts">
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import LabSelect from '@/components/LabSelect.vue'
import PageHeader from '@/components/PageHeader.vue'
import EmptyState from '@/components/EmptyState.vue'
import { App } from '@/components/antd'

const { message } = App.useApp()
import client from '@/api/client'
import { channelStore, isTraework, isQwenwork, isQoder, isWorkBuddy } from '@/stores/channel'
import { regionStore, regionParam, isIntlRegion } from '@/stores/region'
import { qwenworkApi } from '@/api/qwenwork'
import { traeworkApi } from '@/api/traework'
import { qoderApi, type QoderModel, type QoderCreditRow } from '@/api/qoder'
import { workbuddyApi } from '@/api/workbuddy'
import type { TraeworkCreditRow, TraeworkModel, TraeworkLinks } from '@/api/traework'
import type { QwCredits } from '@/api/qwenwork'
import type { ModelMapData, ProbeResult } from '@/api/models'
import type { SystemStatus } from '@/api/system'
import type { PointsData } from '@/api/points'
import { modelInfoApi, type ModelInfoRow } from '@/api/modelinfo'
import ModelInfoTable from '@/components/ModelInfoTable.vue'
import { isAdmin } from '@/stores/auth'
import { fmtTimeShort, fmtQw, fmtInt } from '@/utils/format'
import { errText, withActionHint } from '@/utils/errText'

// viewer 只读：计费自检 / 输出上限探测 / 测免费模型都是 POST 且真实消耗积分，
// 映射编辑整个是运维配置——对 viewer 一律不给入口（服务端本就 403）
const readonly = computed(() => !isAdmin.value)

interface Row {
  name: string
  target: string
  upstream_native: boolean
}

const map = ref<ModelMapData | null>(null)
// 搭子映射表读取失败原因（空 = 正常）。不能只靠全局 toast——那会让
// 「刷新后别名表没变」看起来像成功。
const dmMapErr = ref('')
// 路由组（P1-7）：只读观测面
const rgGroups = ref<Array<any>>([])
const rgDropped = ref<Array<{ name: string; why: string }>>([])
const rgFile = ref('route-groups.json')
const rgLoading = ref(false)
const rgError = ref('')
async function loadRouteGroups() {
  rgLoading.value = true
  rgError.value = ''
  try {
    const { data } = await client.get('/route-groups')
    rgGroups.value = data.groups || []
    rgDropped.value = data.dropped || []
    rgFile.value = data.file || 'route-groups.json'
  } catch (e: any) {
    const status = e?.response?.status
    // 403 / 404 才按「没有这个能力」处理，其他失败必须如实报出来：
    // 500 / 网络错时把 groups 清成空数组，界面会说「未配置路由组」——
    // 这是把故障断言成一个配置结论。
    if (status === 403 || status === 404) {
      rgGroups.value = []
    } else {
      rgError.value = errText(e, '读取路由组失败')
    }
  } finally { rgLoading.value = false }
}
// 当前通道。千问与 TRAE 的模型表都由上游下发（只读），搭子的别名映射是
// 另一套——三者互不适用，同页并列只会让人以为改别名能影响直连通道的路由。
// 千问与 TRAE 分开判定：两者的账不同（三池 vs 单 credits），
// 模型页下半部分的「额度」区块结构也不同。
const isTw = computed(() => isTraework())
const isQw = computed(() => isQwenwork())
const isQd = computed(() => isQoder())
const isWb = computed(() => isWorkBuddy())

// WorkBuddy 模型表与额度（第五通道，双区域目录）
const wbModels = ref<Array<any>>([])
const wbError = ref('')
const wbCredits = ref<Array<{ id: number; total: number | null; checkedIn: boolean | null }>>([])
// 额度查询失败 ≠ 没有账号：catch 吞成空数组会把「查询失败」显示成
// 「还没有账号」（2026-11-29 截图实锤：上方可用账号 2、下方额度卡空态）。
// 错误态单独记，空态三岔显示。
const wbCreditsError = ref('')
/** 额度卡首次加载完成前，空态说「正在读取」而不是「还没有账号」——
    加载窗口里的「还没有」会被读成「确认没有」 */
const wbCreditsLoaded = ref(false)
const wbStatus = ref<{ accounts: number } | null>(null)
const wbFreeCount = computed(() => wbModels.value.filter((m) => m.free).length)
const wbTotals = computed(() => {
  let remain = 0
  let any = false
  let checked = 0
  for (const r of wbCredits.value) {
    if (r.total != null) { remain += r.total; any = true }
    if (r.checkedIn) checked++
  }
  return { remain: any ? Number(remain.toFixed(2)) : null, checked }
})
const wbColumns = [
  { title: '模型', key: 'name', width: '26%' },
  { title: '调用前缀', key: 'prefixed', width: '20%' },
  { title: '倍率', key: 'rate', width: '10%' },
  { title: '上下文（上限）', key: 'ctx', width: '16%' },
  { title: '输出上限', key: 'maxTokens', width: '10%' },
  { title: '思考档位', key: 'reasoning', width: '10%' },
  { title: '多模态', key: 'multimodal', width: '8%' },
]

// WorkBuddy 计费自检：挑倍率最低的付费对话模型（免费档 billed 恒 0，ratio 恒 null）
const wbBillingChecking = ref(false)
const wbBillingResult = ref<Awaited<ReturnType<typeof workbuddyApi.billingCheck>>['data'] | null>(null)
async function runWbBillingCheck() {
  const ranked = [...wbModels.value]
    .filter((m) => m.id)
    .sort((a, b) => {
      const ra = a.rate != null && a.rate > 0 ? a.rate : (a.free ? 0 : 99)
      const rb = b.rate != null && b.rate > 0 ? b.rate : (b.free ? 0 : 99)
      return ra - rb
    })
  const paid = ranked.filter((m) => !m.free && m.rate != null && m.rate > 0)
  const target = (paid[0] || ranked[0])?.id
  if (!target) {
    wbBillingResult.value = {
      ok: false, model: '', account: null, accountId: null, expected: null,
      billed: null, ratio: null, delta: null, tokens: null, charged: [],
      singleAccount: false, elapsedMs: 0, error: '模型表未加载，先刷新',
    }
    return
  }
  wbBillingChecking.value = true
  try {
    const r = await workbuddyApi.billingCheck(target, regionStore.current)
    wbBillingResult.value = r.data
  } catch (e: any) {
    wbBillingResult.value = {
      ok: false, model: target, account: null, accountId: null, expected: null,
      billed: null, ratio: null, delta: null, tokens: null, charged: [],
      singleAccount: false, elapsedMs: 0, error: errText(e, '请求失败'),
    }
  } finally {
    wbBillingChecking.value = false
  }
}

let modelsSeq = 0
async function loadWb(force = false) {
  const seq = ++modelsSeq
  loading.value = true
  const r = regionParam() as 'cn' | 'intl' | undefined
  try {
    const [m, c, s] = await Promise.all([
      workbuddyApi.models({ refresh: force, region: r }).catch((e: any) => ({
        data: { models: [], total: 0, error: errText(e, '取模型列表失败'), fetchedAt: 0, rateNote: '' },
      })),
      workbuddyApi.credits(r).catch((e: any) => ({ data: { count: 0, rows: [], error: errText(e, '查询失败') } })),
      // 状态读取失败时账号数未知（null → 界面显示 —），不能补 0 冒充「零个账号」
      workbuddyApi.status(r).catch((e: any) => ({ data: { ready: false, accounts: null, rows: [], error: errText(e, '状态读取失败') } })),
    ])
    if (seq !== modelsSeq) return // 旧区域的慢响应，作废
    wbModels.value = m.data.models || []
    wbError.value = m.data.error || ''
    wbCredits.value = c.data.rows || []
    wbCreditsError.value = (c.data as any).error || ''
    // 请求回来了才算「查过」——失败时 loaded 保持 false，
    // 空态走「读取失败」分支而不是「还没有账号」
    wbCreditsLoaded.value = !wbCreditsError.value
    wbStatus.value = s.data as any
  } catch (e: any) {
    if (seq !== modelsSeq) return // 旧区域的慢失败不能清掉新区域刚落的表
    wbModels.value = []
    wbError.value = errText(e, '读取 WorkBuddy 模型失败')
    wbCreditsError.value = errText(e, '读取 WorkBuddy 额度失败')
    wbCreditsLoaded.value = false
  } finally {
    if (seq === modelsSeq) loading.value = false
  }
}

// Qoder 模型表（上游下发，带倍率）与额度
const qdModels = ref<QoderModel[]>([])
const qdError = ref('')
// 区域视图（2026-11-03）：顶栏统一切换（国内版/国际版），本页只读。
// 模型表、计费自检、额度全部按当前区域走
const qdRegion = computed<'cn' | 'global'>(() => (regionStore.current === 'intl' ? 'global' : 'cn'))
const qdCredits = ref<QoderCreditRow[]>([])
const qdCreditsError = ref('')
/** 同 wbCreditsLoaded：首次加载完成前不报「还没有 Qoder 账号」 */
const qdCreditsLoaded = ref(false)
// 计费自检：对最低倍率模型发探针，比对实测倍率与标称（上游改路由的可见性）
const billingChecking = ref(false)
const billingResult = ref<Awaited<ReturnType<typeof qoderApi.billingCheck>>['data'] | null>(null)
async function runBillingCheck() {
  // 选一个最低倍率的模型（免费/0.1 档即可验证，不烧高倍率额度）
  const ranked = [...qdModels.value]
    .filter((m) => m.key)
    .sort((a, b) => {
      const ra = a.rate != null && a.rate > 0 ? a.rate : (a.rateOriginal ?? 99)
      const rb = b.rate != null && b.rate > 0 ? b.rate : (b.rateOriginal ?? 99)
      return ra - rb
    })
  const target = ranked[0]?.key
  if (!target) {
    billingResult.value = { ok: false, model: '', account: null, expected: null, billed: null, ratio: null, credits: null, error: '模型表未加载，先刷新' }
    return
  }
  billingChecking.value = true
  try {
    // 探针按当前区域走（global 的模型拿国内账号打必然失败）
    const r = await qoderApi.billingCheck(target, qdRegion.value)
    billingResult.value = r.data
  } catch (e: any) {
    billingResult.value = { ok: false, model: target, account: null, expected: null, billed: null, ratio: null, credits: null, error: errText(e, '请求失败') }
  } finally {
    billingChecking.value = false
  }
}
// ---- 输出上限主动探测（P2-20）----
// 与 max-output.js 的分工：那个是「撞 400 才学」（第一次必然先撞一次，用户
// 那一轮是失败的）；这个提前测出来。
//
// **触发式**（真机实测决定）：单档 `max_tokens=4096` 要 214 秒（completion
// 24706 / reasoning 23513）。四档串行十几分钟——同步 HTTP 必然超时、浏览器
// 先断。所以点按钮后立刻返回，进度靠轮询 /output-probe/status。
const probeRunning = ref(false)
const probeResult = ref<any>(null)
const probeStatus = ref<any>(null)
const qdProbeRows = ref<Array<{ model: string; label: string; verdict: string; stale: boolean }>>([])
let probeTimer: ReturnType<typeof setInterval> | null = null

/** 千级缩写按 1024（与上下游文档的 32K/64K 读法一致；后端同口径） */
function fmtK(n: number | null | undefined) {
  const v = Number(n)
  if (!Number.isFinite(v) || v <= 0) return '—'
  return v >= 1024 ? `${Math.round(v / 1024)}K` : String(v)
}

// 探测结论也是「按区域的一份」，与 loadQd 同款竞态：两次快速切区时，
// 旧区域的慢响应晚到会覆盖新区结论。独立领号（与模型表的 modelsSeq 无关）。
let probeSeq = 0
async function loadProbes() {
  const seq = ++probeSeq
  try {
    // 探测结论按区域隔离（cn 的结论不套到 global）；区域参数用 intl 口径
    const reg = qdRegion.value === 'global' ? 'intl' : 'cn'
    const r = await qoderApi.outputProbes(reg as 'cn' | 'intl')
    if (seq !== probeSeq) return // 旧区域的慢响应，作废
    qdProbeRows.value = (r.data.rows || []) as any
  } catch (e) { /* 探测结果读不到不挡页面 */ }
}

/** 停掉轮询（组件卸载/探测结束后） */
function stopProbePolling() {
  if (probeTimer) { clearInterval(probeTimer); probeTimer = null }
}

async function runOutputProbe() {
  if (probeRunning.value) return
  // 选最低倍率的模型：探测会真烧额度（**单档就 3~4 分钟**），挑最省的
  const ranked = [...qdModels.value]
    .filter((m) => m.key)
    .sort((a, b) => {
      const ra = a.rate != null && a.rate > 0 ? a.rate : (a.rateOriginal ?? 99)
      const rb = b.rate != null && b.rate > 0 ? b.rate : (b.rateOriginal ?? 99)
      return ra - rb
    })
  const target = ranked[0]?.key
  if (!target) {
    probeResult.value = { ok: false, model: '', error: '模型表未加载，先刷新' }
    return
  }
  probeRunning.value = true
  probeResult.value = null
  // 上一轮的进度不能冒充本轮（第一次 status 失败时旧 model/elapsed 会留在界面）
  probeStatus.value = null
  const probeStarted = Date.now()
  let probePollFails = 0
  try {
    const r = await qoderApi.outputProbe(target, qdRegion.value)
    if (!r.data.ok && !r.data.started) {
      // 409 = 已有探测在跑（重额度动作，同一时刻只允许一个）
      probeResult.value = { ok: false, model: target, error: r.data.error || '已有探测在跑' }
      probeRunning.value = false
      return
    }
    probeStatus.value = r.data.status || null
    // 轮询进度。单档 3~4 分钟、四档十几分钟，所以每 10 秒看一次足够
    stopProbePolling()
    probeTimer = setInterval(async () => {
      // 20 分钟展示层上限：后端状态是进程内的，进程重启后 running 会变 false
      // 且 last 为空——没有这个上限界面会静默回到「既没进度也没结论」
      if (Date.now() - probeStarted > 20 * 60 * 1000) {
        stopProbePolling()
        probeRunning.value = false
        probeResult.value = { ok: false, model: target, error: '探测等待超时（20 分钟），结果可稍后点「刷新」查看' }
        return
      }
      try {
        const s = await qoderApi.outputProbeStatus()
        probePollFails = 0
        probeStatus.value = s.data
        if (!s.data.running) {
          stopProbePolling()
          probeRunning.value = false
          // 结论在 status.last 里（触发式编排的交付形态）
          probeResult.value = s.data.last ? { ok: true, ...s.data.last } : null
          await loadProbes()
          // 探测完成只刷 Qoder；若期间已切走，这次回读会无谓地抢占
          // modelsSeq，把新通道在途的请求判成旧响应
          if (isQd.value) await loadQd(false)
        }
      } catch (e) {
        // 单次失败不打断，但连续 5 次要说人话：否则「正在探测」永远不结束
        probePollFails += 1
        if (probePollFails >= 5) {
          stopProbePolling()
          probeRunning.value = false
          probeResult.value = { ok: false, model: target, error: `进度查询连续失败 5 次（已等 ${Math.round((Date.now() - probeStarted) / 1000)}s），探测可能仍在上游执行` }
        }
      }
    }, 10000)
  } catch (e: any) {
    probeResult.value = { ok: false, model: target, error: errText(e, '请求失败') }
    probeRunning.value = false
  }
}

onUnmounted(stopProbePolling)

// 通道元信息（账号数 / 当前账号 / token 到期）来自 /system/status 的 channels.qoder
const qdStatus = computed(() => channelStore.infos['qoder'] || null)
const qdCheapCount = computed(() => qdModels.value.filter((m) => m.cheap).length)
// 统一形状的模型信息行（倍率 / 原价 / 上下文 / 输出上限），交给 ModelInfoTable 排序
const qdInfoRows = ref<ModelInfoRow[] | null>(null)
/** Qoder 模型目录拉取失败原因（空 = 正常）。驱动模型信息卡横幅 */
const qdInfoError = ref('')
const qdTotals = computed(() => {
  let addOn = 0, user = 0, ok = 0
  for (const r of qdCredits.value) {
    if (r.addOnQuota) { addOn += r.addOnQuota.remaining || 0; ok++ }
    if (r.userQuota) user += r.userQuota.remaining || 0
  }
  // 有账号行但两池的 remaining 全取不到（上游失败时给 null）时合计是
  // **不知道**，不是 0——0 会被读成「一分签到积分都没有」。
  // 与 DashboardView 的 qdTotals 同一口径（那边已判 known==0 → null）。
  if (qdCredits.value.length && !ok) return { addOn: null, user: null, known: 0 }
  return { addOn, user, known: ok }
})

async function loadQd(force = false) {
  const seq = ++modelsSeq
  loading.value = true
  try {
    // 三份并行：/qoder/models（倍率 + 上下文，顶部计数用）、
    // /models/info?channel=qoder（统一形状，表格与倍率排序用）、额度。
    // 三份都带区域——顶栏切区域时整页重拉当前区域的数据。
    // **模型表必须自己 catch**：它在 Promise.all 里没有兜底时，任一失败会
    // 连坐丢掉已成功的额度/信息，且 catch 分支不置 qdCreditsError，额度卡
    // 就永远停在转圈（模板是 !loaded && !error 才画 spin）。
    const [m, info, c] = await Promise.all([
      qoderApi.models({ refresh: force, region: qdRegion.value })
        .catch((e: any) => ({ data: { models: [], error: errText(e, '取模型列表失败') } })),
      modelInfoApi.list({ channel: 'qoder', refresh: force, region: qdRegion.value })
        .catch((e: any) => ({ data: { rows: [] as ModelInfoRow[], error: errText(e, '模型目录拉取失败') } })),
      qoderApi.credits(regionStore.current).catch((e: any) => ({ data: { rows: [] as QoderCreditRow[], error: errText(e, '查询失败') } })),
    ])
    if (seq !== modelsSeq) return // 旧区域的慢响应，作废
    qdModels.value = (m.data.models || []).slice().sort((a, b) => (a.rate ?? 99) - (b.rate ?? 99))
    qdError.value = m.data.error || ''
    qdInfoRows.value = info.data.rows || []
    qdInfoError.value = (info.data as any).error || ''
    qdCredits.value = (c.data.rows || []) as QoderCreditRow[]
    qdCreditsError.value = (c.data as any).error || ''
    // 请求回来了才算「查过」——失败时 loaded 保持 false，
    // 空态走「读取失败」分支而不是「还没有账号」
    qdCreditsLoaded.value = !qdCreditsError.value
    // 已探测的输出上限结论（本地落盘，不打上游）。**不阻塞主表**：
    // 读不到就不显示那行小字，不影响模型表本身
    loadProbes().catch(() => { /* 同上 */ })
  } catch (e: any) {
    if (seq !== modelsSeq) return // 旧区域的慢失败不能清掉新区域刚落的表
    qdModels.value = []
    qdInfoRows.value = []
    qdCreditsLoaded.value = false
    // 兜底失败也要留下原因，否则额度卡会一直转圈而不是显示「读取失败」
    qdCreditsError.value = errText(e, '读取 Qoder 模型失败')
    qdError.value = qdCreditsError.value
  } finally {
    if (seq === modelsSeq) loading.value = false
  }
}

// TRAE 模型表与额度
const twModels = ref<TraeworkModel[]>([])
// 区域视图（2026-11-03 国际版接入）：顶栏统一切换，本页只读当前区域的模型表
const twRegion = computed<'cn' | 'intl'>(() => regionStore.current)
// 上游模型表的拉取时间（/traework/models 的 fetchedAt）。缓存命中时是上次
// 实际拉取的时刻，正好用来判断「刷新有没有真的打到上游」
const twFetchedAt = ref(0)
const fmtFetchedAt = (ts: number) => {
  if (!ts) return ''
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
const twError = ref('')
const twRateNote = ref('')
// 统一形状的模型信息行（倍率 / 上下文 / 输出上限，字段带来源标记）。
// 由 /models/info 拉一次，三条通道共用同一个展示组件
const twInfoRows = ref<ModelInfoRow[] | null>(null)
/** TRAE 模型目录拉取失败原因（空 = 正常）。驱动模型信息卡横幅 */
const twInfoError = ref('')
const qwInfoRows = ref<ModelInfoRow[] | null>(null)
/** 模型目录拉取失败原因（空 = 正常）。驱动「模型信息」卡的横幅 */
const qwInfoError = ref('')
const dumateInfoRows = ref<ModelInfoRow[] | null>(null)
/** 搭子模型目录拉取失败原因（空 = 正常）。驱动「模型信息」卡的横幅 */
const dumateInfoError = ref('')

// 搭子的可读名与别名目标：来自 /models/info?channel=dumate（后端已按
// modelmap.displayName + 实际 target 给好），这里只做查表——前端不重复维护
// 一份名字映射，否则改一处漏一处
const dumateRowById = computed(() => {
  const m = new Map<string, ModelInfoRow>()
  for (const r of dumateInfoRows.value || []) m.set(r.id, r)
  return m
})
function dumateLabel(id: string) {
  const r = dumateRowById.value.get(id)
  return r && r.name && r.name !== id ? `${r.name}（${id}）` : id
}
function dumateTarget(id: string) {
  const r = dumateRowById.value.get(id)
  return r && r.target && r.target !== id ? r.target : ''
}
// 通道元信息（账号数 / 当前账号 / token 到期）来自 /system/status 的
// channels.traework——/traework/status 给的是账号数组，没有聚合后的这些字段
const twStatus = computed(() => channelStore.infos['traework'] || null)
const twRows = ref<TraeworkCreditRow[]>([])
const twCreditsError = ref('')
/** 同 wbCreditsLoaded：首次加载完成前不报「还没有 TRAE Work 账号」 */
const twCreditsLoaded = ref(false)
const twUsage = ref<Array<{ model: string; ts: number }>>([])

// 计费自检：对最便宜的对话模型发探针（消耗真实积分，故挑最低倍率档），
// 比对实测倍率（consumed 增量 ÷ tokens/1000）与模型表标称值
const twBillingChecking = ref(false)
const twBillingResult = ref<Awaited<ReturnType<typeof traeworkApi.billingCheck>>['data'] | null>(null)
async function runTwBillingCheck() {
  const ranked = [...twModels.value]
    .filter((m) => m.id && m.usage === 'chat_completion')
    .sort((a, b) => {
      const ra = a.rate != null && a.rate > 0 ? a.rate : 99
      const rb = b.rate != null && b.rate > 0 ? b.rate : 99
      return ra - rb
    })
  const target = ranked[0]?.id
  if (!target) {
    twBillingResult.value = {
      ok: false, model: '', account: null, accountId: null, expected: null,
      billed: null, ratio: null, delta: null, tokens: null, charged: [],
      singleAccount: false, elapsedMs: 0, error: '模型表未加载或没有可对话模型，先刷新',
    }
    return
  }
  twBillingChecking.value = true
  try {
    // 探针按当前区域走（国际模型拿国内账号打必然失败）
    const r = await traeworkApi.billingCheck(target, twRegion.value)
    twBillingResult.value = r.data
  } catch (e: any) {
    twBillingResult.value = {
      ok: false, model: target, account: null, accountId: null, expected: null,
      billed: null, ratio: null, delta: null, tokens: null, charged: [],
      singleAccount: false, elapsedMs: 0, error: errText(e, '请求失败'),
    }
  } finally {
    twBillingChecking.value = false
  }
}

// 搭子的通道元信息与积分。对齐 TRAE 模型页顶部的「通道信息行 + 额度卡」：
// 那条通道把「模型花什么」与「还剩多少」放在同一页，搭子原来只有模型表。
// 数据源与仪表盘/积分页相同（/system/status、/points/points、/usage/overview），
// 不新造接口——同一件事在三个页面必须给出同一个数。
const dumateSys = ref<SystemStatus | null>(null)
const dumatePoints = ref<PointsData | null>(null)
/** 搭子积分读取失败原因（空 = 正常）。区分「读取失败」与「上游确实没给积分」 */
const dumatePtsErr = ref('')
// 今日经网关的积分消耗。来自上游账单，**只有搭子有**（直连通道为 null）
const dumateTodayCost = ref<number | null>(null)
// 通道信息行：上游端口 / 托管方式 / 桌面登录账号
const dumateMeta = computed(() => {
  const s = dumateSys.value
  const ch = channelStore.infos['dumate'] || null
  return {
    port: s?.upstream?.port ?? ch?.port ?? null,
    managed: s?.upstream?.managed ?? !!ch?.managed,
    // **保留 null**，不要在这里折成 '—'：模板要据此区分「有账号」与
    // 「桌面凭证失效」，折成字符串就把两种情况抹平了
    account: s?.account?.name || null,
  }
})

// 桌面凭证失效、但回落可用——此刻请求走网页池，是正常状态不是故障
const dumateOnWebFallback = computed(() => {
  const ch = channelStore.infos['dumate']
  return !!ch && !ch.ready && !!ch.fallback?.available
})

// 「对话可用」与网关 /v1/models 的 usableIds 同口径（可见 + chat_completion）——
// 不是简单 visible：custom_model_* 占位与 summary 是可见的但不是对话模型
const twChat = computed(() => twModels.value.filter((m) => m.visible && (m.usage === 'chat_completion' || !m.usage)))

const twTotals = computed(() => {
  let remain: number | null = null
  let limit: number | null = null
  let checked = 0
  // 区域视图下整页只有当前区域的账号：国际视图没有积分口径（remain/limit
  // 恒 null），合计自然显示 —；国内视图的已签分母就是全部行数
  for (const r of twRows.value) {
    if (r.remain != null) remain = (remain ?? 0) + r.remain
    if (r.limit != null) limit = (limit ?? 0) + r.limit
    if (r.checkedIn) checked++
  }
  return { remain, limit, checked }
})

// TRAE 模型表缓存的元信息（2026-11-16 P0-1）：谁取的表、命中没、是否多账号合并。
// 单独一个 ref 而不是塞进 rows——它是「数据的来源」，不是某一行的字段。
const twInfoMeta = ref<{
  scope: { id: string; accountId: string; fn: string; version: string } | null
  scopes: Array<{ id: string; accountId: string; fn: string; version: string; ageMs: number; stale: boolean; models: number }>
  cached: boolean
  merged: boolean
}>({ scope: null, scopes: [], cached: false, merged: false })

/** 清 TRAE 模型表缓存后重取（换了会员等级 / 新加账号时不必等 TTL） */
const twCacheClearing = ref(false)
async function clearTwModelCache() {
  if (readonly.value) return
  if (twCacheClearing.value) return
  twCacheClearing.value = true
  try {
    await traeworkApi.clearModelCache(twRegion.value)
    await loadTwModels(true)
    message.success('模型表缓存已清除并重取')
  } catch (e: any) {
    message.warning(`清缓存失败：${errText(e, '未知原因')}`)
    await loadTwModels(true)
  } finally {
    twCacheClearing.value = false
  }
}

// 千问模型：直接问 /qwenwork/models，不再从 /models/map 的 channels 里蹭
const qwModels = ref<Array<{ id: string; name: string; prefixed: string; free?: boolean; rate?: number | null }>>([])
const qwError = ref('')
// 逐模型开关 + 能力覆盖层（A1）：effective* 是合并后的最终值
const qwOverrides = ref<import('@/api/qwenwork').QwModelOverrideView[]>([])
const qwTesting = ref(false)
const qwTestResults = ref<import('@/api/qwenwork').QwModelTestResult[]>([])

async function loadQwOverrides() {
  try {
    const r = await qwenworkApi.modelOverrides()
    qwOverrides.value = r.data.entries || []
  } catch { qwOverrides.value = [] }
}

async function toggleQwModel(model: string, disabled: boolean) {
  if (readonly.value) return
  try {
    await qwenworkApi.setModelDisabled(model, disabled)
    await Promise.all([load(), loadQwOverrides()])
  } catch (e: any) { message.error(errText(e, '切换失败')) }
}

async function saveQwOverride(model: string, field: 'context' | 'vision' | 'reasoning', value: unknown) {
  if (readonly.value) return
  try {
    await qwenworkApi.setModelOverride(model, field, value)
    await loadQwOverrides()
    message.success('已保存（跟随目录可撤回）')
  } catch (e: any) { message.error(errText(e, '保存失败')) }
}

async function clearQwOverride(model: string) {
  if (readonly.value) return
  try {
    await qwenworkApi.clearModelOverride(model)
    await loadQwOverrides()
    message.success('已恢复跟随目录')
  } catch (e: any) { message.error(errText(e, '恢复失败')) }
}

const TIER_COLORS: Record<string, string> = {
  available: 'green', no_output: 'orange', unsupported: 'red', auth_failed: 'red',
  quota: 'orange', rate_limited: 'orange', network: 'red', server: 'red',
  forbidden: 'red', unknown: 'default',
}

async function testQwModels(model?: string) {
  if (qwTesting.value) return
  qwTesting.value = true
  qwTestResults.value = []
  try {
    const r = await qwenworkApi.testModels(model)
    if (!r.data.ok && r.data.error) message.error(r.data.error)
    qwTestResults.value = r.data.results || []
  } catch (e: any) {
    message.error(errText(e, '测试失败'))
  } finally {
    qwTesting.value = false
  }
}
// 千问积分池：与模型表一起展示，回答「这些模型花的是哪份额度」
const qw = ref<QwCredits | null>(null)
// 千问通道元信息：账号、套餐、token 状态
const qwStatus = ref<{
  account: string; tier: string; planId: string; refreshExpired: boolean; tokenExpired: boolean; acpMode: string | null;
  maas?: import('@/api/qwenwork').QwStatusMaas | null;
  langfuse?: import('@/api/qwenwork').QwStatusLangfuse | null;
} | null>(null)

// 计费自检：千问没有标称倍率（模型表无 price_factor），探针只报实测成本
// （三池余额差值 ÷ tokens）。默认用 flash——成本量级最小
const qwBillingChecking = ref(false)
const qwBillingResult = ref<Awaited<ReturnType<typeof qwenworkApi.billingCheck>>['data'] | null>(null)
async function runQwBillingCheck() {
  const ids = qwModels.value.map((m) => m.id)
  const target = ids.includes('flash') ? 'flash' : (ids[0] || '')
  if (!target) {
    qwBillingResult.value = {
      ok: false, model: '', account: null, accountId: null, expected: null,
      billed: null, ratio: null, cost: null, pools: null, tokens: null,
      charged: [], singleAccount: false, elapsedMs: 0, error: '模型表未加载，先刷新',
    }
    return
  }
  qwBillingChecking.value = true
  try {
    const r = await qwenworkApi.billingCheck(target)
    qwBillingResult.value = r.data
  } catch (e: any) {
    qwBillingResult.value = {
      ok: false, model: target, account: null, accountId: null, expected: null,
      billed: null, ratio: null, cost: null, pools: null, tokens: null,
      charged: [], singleAccount: false, elapsedMs: 0, error: errText(e, '请求失败'),
    }
  } finally {
    qwBillingChecking.value = false
  }
}

/** 搭子计费自检：数数小请求 + 网页余额前后差（chatlab 同一份 costOf 实现）。
 *  默认打 model-text（上游默认档）；没有标称倍率可比，只报实测。 */
async function runDmBillingCheck() {
  if (dmBillingChecking.value) return
  const target = 'deepseek-v4.1-flash-low-latency'
  dmBillingChecking.value = true
  try {
    const r = await client.get<DmBillingResult>(`/dumate/billing-check?model=${target}`, { timeout: 180000 })
    dmBillingResult.value = r.data
  } catch (e: any) {
    dmBillingResult.value = { ok: false, model: target, mapped: '', account: null, expected: null, cost: null, costState: null, tokens: null, billed: null, elapsedMs: 0, error: errText(e, '请求失败') }
  } finally {
    dmBillingChecking.value = false
  }
}
/** 搭子计费自检结果（/dumate/billing-check）。expected 恒 null：搭子没有标称倍率 */
interface DmBillingResult {
  ok: boolean
  model: string
  mapped: string
  account: string | null
  expected: null
  cost: number | null
  costState: 'ok' | 'zero' | 'negative' | 'unmeasured' | null
  tokens: number | null
  billed: number | null
  elapsedMs: number
  error?: string
  note?: string
}
const dmBillingChecking = ref(false)
const dmBillingResult = ref<DmBillingResult | null>(null)
const rows = ref<Row[]>([])
const saving = ref(false)
const probing = ref(false)
const loading = ref(false)
const loadingGateway = ref(false)
const gatewayError = ref('')
const probeMap = ref<Record<string, ProbeResult>>({})
const gatewayList = ref<Array<{ id: string; owned_by: string }>>([])
// 「网关实际返回」用的 key（网关按 key 通道过滤模型，列表是这把 key 的视角）
const gatewayViaKey = ref('')
const upstreamModels = ref<string[]>([])
const exposed = ref<string[]>([])
// 云端名空间（2026-11-06 实测定案）：清单只读展示，回落映射可编辑。
// cloud_upstream 来自 /models/map 的 cloud_upstream（后端真机探测清单）；
// 编辑态用行数组（__k 只是 a-table 的 row-key，保存时按 from→to 重建对象）。
const cloudUpstream = ref<string[]>([])
const cloudAliasRows = ref<Array<{ __k: number; from: string; to: string }>>([])
let cloudAliasSeq = 0

const cloudAliasColumns = [
  { title: '本地模型名', key: 'from', width: '42%' },
  { title: '映射到云端', key: 'to', width: '42%' },
  { title: '操作', key: 'action', width: '16%' },
]
const cloudTargetOptions = computed(() =>
  cloudUpstream.value.map((m) => ({ label: `${m}（${dumateLabel(m)}）`, value: m })),
)

function addCloudAlias() {
  cloudAliasRows.value.unshift({ __k: ++cloudAliasSeq, from: '', to: cloudUpstream.value[0] || 'model-text' })
}
function removeCloudAliasRow(index: number) {
  cloudAliasRows.value.splice(index, 1)
}

// ── 上游 max_tokens 上限（自学习观测，GET /models/caps）──
const capsRows = ref<Array<{ model: string; cap: number | null; source: string | null; learned_at: number | null; expired: boolean }>>([])
const capsLoading = ref(false)
const capsColumns = [
  { title: '模型', dataIndex: 'model' },
  { title: '生效上限', key: 'cap', width: 130 },
  { title: '来源', key: 'source', width: 110 },
  { title: '学习时间', key: 'learned_at', width: 160 },
]

const fmtTime = fmtTimeShort

async function loadCaps() {
  capsLoading.value = true
  try {
    const { data } = await client.get('/models/caps')
    capsRows.value = data.rows || []
  } catch (e) { /* 拉不到就保持空表 */ }
  finally { capsLoading.value = false }
}

const columns = [
  { title: '客户端模型名', key: 'name', width: '29%' },
  { title: '映射到', key: 'target', width: '26%' },
  { title: '类型', key: 'native', width: '17%' },
  { title: '探测结果', key: 'probe', width: '17%' },
  { title: '操作', key: 'action', width: '11%' },
]
const gatewayColumns = [
  { title: '模型 ID', key: 'id', dataIndex: 'id' },
  { title: '来源', key: 'owned' },
]

// 目标只允许选上游原生 ID：选一个上游不认的名字，请求会在上游 404，
// 而这正是「别名」要避免的事。
const targetOptions = computed(() =>
  upstreamModels.value.map((m) => ({ label: m, value: m })),
)

// 千问积分保留 4 位：实测单次消耗 0.0025，按 2 位显示会变成 0
/** 额度刷新时刻（上游 active_wallet 的 valid_to）。空值显示 —，不编日期 */
const fmtReset = (iso?: string | null) => {
  const t = Date.parse(iso || '')
  return Number.isFinite(t)
    ? fmtTimeShort(t)
    : '—'
}

// 千问通道下，每个模型的「近 7 天调用次数与积分消耗」。
// 数据来自 requests.jsonl（gateway 埋点）与 qwenwork-credits.jsonl（积分归因），
// 两个文件按 req_id 配对：每个模型对应一组 req_id，对每组取 credit.total 求和。
// 直接在前端算——数据量小（百行级），不必走后端聚合。
const modelRows = computed(() => {
  // 只统计合计消耗：上游停发每日免费额度后，free/paid 分列恒为 0 与全额
  const map: Record<string, { id: string; name: string; prefixed: string; free: boolean; rate: number | null; requests: number; last: number | null; total: number; disabled: boolean; dirty: boolean; effectiveContext: any; effectiveVision: boolean; effectiveReasoning: any }> = {}
  const ovMap: Record<string, import('@/api/qwenwork').QwModelOverrideView> = {}
  for (const o of qwOverrides.value) ovMap[o.key] = o
  for (const m of qwModels.value) {
    const ov = ovMap[m.id]
    map[m.id] = {
      id: m.id, name: m.name, prefixed: m.prefixed, free: m.free === true,
      // 上游模型表的 price_factor（标称倍率）。目录拉取失败时为 null
      rate: typeof m.rate === 'number' && Number.isFinite(m.rate) ? m.rate : null,
      requests: 0, last: null, total: 0,
      disabled: ov?.disabled || false,
      dirty: ov?.dirty || false,
      effectiveContext: ov?.effectiveContext ?? null,
      effectiveVision: ov?.effectiveVision ?? false,
      effectiveReasoning: ov?.effectiveReasoning ?? false,
    }
  }
  // 调用次数与最近一次
  const since = Date.now() - 7 * 86400000
  // 这里直接 fetch 后端 /admin/reqlogs 的成本不如复用本项目的客户端：
  // 切到「模型管理」时同时拉一次近 7 天的 qwenwork 行；为了不重复拉接口，
  // 这里由 qwUsagePromise 提供数据，watch qwModels 触发重新计算
  for (const r of qwUsage.value) {
    // r.model 是 qwen/pro 这种带前缀的形式，去掉前缀
    const id = (r.model || '').replace(/^qwen\//, '')
    const m = map[id]; if (!m) continue
    if (r.ts < since) continue
    m.requests++
    if (!m.last || r.ts > m.last) m.last = r.ts
    if (r.qw_total) m.total += r.qw_total
  }
  return Object.values(map).map((m) => ({
    ...m,
    usage: m.requests > 0 ? { requests: m.requests, total: m.total } : null,
  })).sort((a, b) => b.requests - a.requests)
})

const qwUsage = ref<Array<{ model: string; ts: number; qw_total?: number }>>([])

const modelColumns = [
  { title: '启用', key: 'enabled', width: '7%' },
  { title: '显示名', key: 'name', width: '14%' },
  { title: '模型 ID', key: 'id', width: '13%' },
  { title: '调用前缀', key: 'prefixed', width: '13%' },
  // 倍率 = 上游模型表的 price_factor（标称相对倍率）。点表头排序：
  // 升/降两态，null（目录拉取失败）恒排最后
  {
    title: '倍率',
    key: 'rate',
    width: '9%',
    sorter: (a: any, b: any) => {
      const av = a.rate ?? -1
      const bv = b.rate ?? -1
      return av - bv
    },
    sortDirections: ['descend', 'ascend'],
  },
  { title: '近 7 天', key: 'usage', width: '16%' },
  { title: '最近调用', key: 'last', width: '14%' },
  { title: '操作', key: 'test', width: '14%' },
]

// 上游全量表是否包含内部模型（subagent / custom_model 占位 / summary）。
// 默认关：模型信息表只列可用对话模型，排查个别名字时才打开
const twShowAll = ref(false)

// TRAE 链路状态（2026-11-06）：三条链路的开关与优先级——用户需要知道请求
// 实际走哪条链，否则「开关开了没效果」无从排查
const twLinks = ref<TraeworkLinks | null>(null)
// 思考档位 / 1M Max 的上游支持现状（descriptor 显式声明的才计数）
const twReasoningModels = computed(() => twModels.value.filter((m: any) => m.reasoningEfforts?.length))
const twMaxModels = computed(() => twModels.value.filter((m: any) => m.maxMode))

async function loadTwModels(force = false) {
  const seq = ++modelsSeq
  loading.value = true
  try {
  const [m, credits, usage, info, links] = await Promise.all([
    traeworkApi.models({ refresh: force, region: twRegion.value })
      .catch((e: any) => ({ data: { models: [], total: 0, error: errText(e, '取模型列表失败'), fetchedAt: 0, rateNote: '' } })),
    // 额度也要带区域：不带时后端返回全量账号，cn/intl 的剩余额度会加在一起
    traeworkApi.credits(twRegion.value).catch((e: any) => ({ data: { count: 0, rows: [], error: errText(e, '查询失败') } })),
    client.get('/reqlogs?days=7&status=all&channel=traework&limit=200&offset=0')
      .catch(() => ({ data: { rows: [] } })),
    modelInfoApi.list({ channel: 'traework', refresh: force, all: twShowAll.value, region: twRegion.value })
      .catch((e: any) => ({ data: { rows: [], error: errText(e, '模型目录拉取失败') } })),
    traeworkApi.links().catch(() => ({ data: null as TraeworkLinks | null })),
  ])
  if (seq !== modelsSeq) return // 旧区域的慢响应，作废
  twModels.value = m.data.models || []
  twFetchedAt.value = m.data.fetchedAt || 0
  twError.value = m.data.error || ''
  twRateNote.value = m.data.rateNote || ''
  twRows.value = credits.data.rows || []
  twCreditsError.value = (credits.data as any).error || ''
  // 请求回来了才算「查过」——失败时 loaded 保持 false，
  // 空态走「读取失败」分支而不是「还没有账号」
  twCreditsLoaded.value = !twCreditsError.value
  twUsage.value = (usage.data.rows || []) as any
  twInfoRows.value = info.data.rows || []
  twInfoError.value = (info.data as any).error || ''
  twInfoMeta.value = {
    scope: (info.data as any).scope || null,
    scopes: (info.data as any).scopes || [],
    cached: (info.data as any).cached === true,
    merged: (info.data as any).merged === true,
  }
  twLinks.value = links.data || null
  // 元信息（账号数 / token 到期）来自通道状态，进页面时顶栏可能还没拉过
  await channelStore.load()
  } finally {
    if (seq === modelsSeq) loading.value = false
  }
}

/** 搭子模型目录来源的人话（后端 source = server / desktop / snapshot / default / none） */
const catalogSourceText = (s?: string): string =>
  s === 'server' ? '云端'
    : s === 'desktop' ? '桌面清单'
      : s === 'snapshot' ? '本地快照'
        : s === 'default' ? '内置默认'
          : s === 'none' ? '无来源' : (s || '—')

async function load(force = false) {
  // 直连通道的加载器各自领号（loadTwModels / loadQd / loadWb 内部 ++modelsSeq）。
  // 若这里先领号再委托，嵌套调用会让本次 seq 立刻过期，finally 里的
  // loading 永远不复位——刷新按钮一直转圈且点不动（切到 TRAE/Qoder/
  // WorkBuddy 必现）。所以直连分支交给各自的加载器管 loading。
  if (isTw.value) { await loadTwModels(false); return }
  if (isQd.value) { await loadQd(false); await channelStore.load(); return }
  if (isWb.value) { await loadWb(false); return }
  // 与 loadTw/loadQd/loadWb 共用序号：快速切通道时，旧通道的搭子/千问
  // 响应不能再写进新通道的表里（原来这两个分支漏了判废）
  const seq = ++modelsSeq
  loading.value = true
  try {
    // 千问通道只取它自己的模型表，不拉搭子的映射——两者数据结构与
    // 可编辑性都不同，混在一起加载只会白打一次接口
    if (isQw.value) {
      qwError.value = ''
      // 模型表、积分状态、积分池、近 7 天使用、统一模型信息——五份并行拉
      const [models, status, credits, usage, info] = await Promise.all([
        qwenworkApi.models().catch((e: any) => ({ data: { models: [], error: errText(e, '取模型列表失败') } })),
        qwenworkApi.status().catch((e: any) => ({ data: { ready: false, error: errText(e, '状态读取失败'), account: '', tier: '', planId: '', refreshExpired: false, tokenExpired: false, acpMode: null } })),
        qwenworkApi.credits().catch((e: any) => ({ data: { ok: false, error: errText(e, '取不到千问积分') } })),
        client.get('/reqlogs?days=7&status=all&channel=qwenwork&limit=200&offset=0')
          .catch(() => ({ data: { rows: [] } })),
        modelInfoApi.list({ channel: 'qwenwork', refresh: force }).catch((e: any) => ({ data: { rows: [], error: errText(e, '模型目录拉取失败') } })),
      ])
      if (seq !== modelsSeq) return
      qwModels.value = models.data.models || []
      qwError.value = models.data.error || ''
      qw.value = credits.data as QwCredits
      qwStatus.value = status.data as any
      qwUsage.value = (usage.data.rows || []) as any
      qwInfoRows.value = info.data.rows || []
      qwInfoError.value = (info.data as any).error || ''
      await loadQwOverrides()
      return
    }
    // 搭子：映射表 + 统一模型信息（上下文 / 输出上限）+ 通道元信息与积分。
    // 后三样是为了与 TRAE 的模型页对齐——那条通道的模型页把「这个模型花什么」
    // 和「还剩多少」放在一起，搭子这边缺的正是这个视角。
    const [mapRes, info, sys, pts, usg] = await Promise.all([
      // 映射表是这张卡的主体，失败必须自己兜住：不带 catch 时它会把
      // Promise.all 里已经成功的模型信息/积分/用量一起丢掉，页面只剩
      // 全局 toast，别名表停在旧数据上。
      client.get('/models/map').catch((e: any) => ({ data: null, error: e })),
      modelInfoApi.list({ channel: 'dumate', refresh: force }).catch((e: any) => ({ data: { rows: [], error: errText(e, '模型目录拉取失败') } })),
      client.get('/system/status').catch(() => ({ data: null })),
      client.get('/points/points').catch((e: any) => ({ data: null, error: errText(e, '积分读取失败') })),
      client.get('/usage/overview?days=1&channel=dumate').catch(() => ({ data: null })),
    ])
    if (seq !== modelsSeq) return
    // 另外四份先落库：映射表失败不能连坐丢掉模型信息 / 通道状态 / 积分 / 用量
    dumateInfoRows.value = info.data.rows || []
    dumateInfoError.value = (info.data as any).error || ''
    // 刷新时云端目录同步失败的显式提示：否则目录不变、菜单也无错，
    // 用户会以为刷新成功了（后端 error 字段已带同步失败原因）。
    const dmSync = (info.data as any).sync
    if (force && dmSync && dmSync.ok === false) {
      message.warning(`模型目录云端同步失败：${dmSync.error || '未知原因'}（已沿用本地清单）`)
    }
    dumateSys.value = sys.data
    dumatePoints.value = pts.data
    dumatePtsErr.value = (pts as any).error || ''
    dumateTodayCost.value = usg.data?.cards?.today?.consumed_points ?? null
    const data = mapRes.data
    if (!data) {
      // 映射表读不到：如实留痕；上面四份已照常落库
      const e = (mapRes as any).error
      dmMapErr.value = errText(e, '读取模型映射失败——点「刷新」重试')
      return
    }
    dmMapErr.value = ''
    map.value = data
    upstreamModels.value = data.upstream_models
    exposed.value = data.exposed
    cloudUpstream.value = data.cloud_upstream || []
    cloudAliasRows.value = Object.entries(data.cloud_aliases || {}).map(([from, to]) => ({
      __k: ++cloudAliasSeq,
      from,
      to: String(to),
    }))
    rows.value = data.entries.map((e: any) => ({
      name: e.name,
      target: e.target,
      upstream_native: e.upstream_native,
    }))
  } finally {
    if (seq === modelsSeq) loading.value = false
  }
}

async function loadGateway() {
  loadingGateway.value = true
  try {
    const { data } = await client.get('/models/gateway-list')
    gatewayList.value = data.data || []
    // 网关按 key 的通道绑定过滤模型（2026-11-01 起）：列表是这把 key 的
    // 视角，不是全量——不标出来会被读成「模型丢了」
    gatewayViaKey.value = data.via_key || ''
    gatewayError.value = ''
  } catch (e: any) {
    // 原实现无 catch：失败变成游离 rejection。列表是 API Key 页的信息卡，
    // 失败原因写进表格空态，不打断页面其余部分
    gatewayError.value = errText(e, '读取网关列表失败——点「刷新」重试')
    gatewayList.value = []
  } finally {
    loadingGateway.value = false
  }
}

function addAlias() {
  rows.value.unshift({ name: '', target: upstreamModels.value[0] || '', upstream_native: false })
}

function removeRow(index: number) {
  rows.value.splice(index, 1)
}

async function save() {
  if (!readonly.value) return
  if (saving.value) return
  const aliases: Record<string, string> = {}
  for (const r of rows.value) {
    const name = r.name.trim()
    if (!name) {
      message.error('存在空的模型名')
      return
    }
    aliases[name] = r.target
  }
  // 云端回落映射：本地名去空格；目标已在后端校验（必须命中云端清单），
  // 这里前端先挡一道，省一次 400 往返。
  const cloud_aliases: Record<string, string> = {}
  for (const r of cloudAliasRows.value) {
    const from = r.from.trim()
    if (!from) {
      message.error('存在空的云端映射本地名')
      return
    }
    cloud_aliases[from] = r.to
  }
  saving.value = true
  try {
    await client.post('/models/map', {
      aliases,
      upstream_models: upstreamModels.value,
      exposed: exposed.value,
      cloud_aliases,
    })
    message.success('已保存，网关会在下次请求时读取')
    await load()
    await loadGateway()
  } catch (e: any) {
    message.error(errText(e, '保存失败'))
  } finally {
    saving.value = false
  }
}

async function probeAll() {
  if (!readonly.value) return
  if (probing.value) return
  const models = Array.from(new Set(upstreamModels.value.concat(rows.value.map((r) => r.name.trim()).filter(Boolean))))
  if (!models.length) return
  probing.value = true
  try {
    // 后端并发 5，最坏 20 个模型 × 4 轮 × 15s = 60s；默认 30s 会提前断开，
// 服务端仍在跑但页面拿不到结果。截断也如实说明，别让「只测了 20 个」看起来像全测了。
    if (models.length > 20) message.info(`待探测 ${models.length} 个模型，本次只探测前 20 个`)
    const { data } = await client.post('/models/probe', { models: models.slice(0, 20) }, { timeout: 90000 })
    const next: Record<string, ProbeResult> = {}
    for (const r of data.results as ProbeResult[]) next[r.model] = r
    probeMap.value = next
    const failed = (data.results as ProbeResult[]).filter((r) => !r.ok).length
    if (!data.ok) {
      message.error(data.error || '探测未完成')
    } else if (!data.results?.length) {
      message.warning('没有可探测的模型（探测未返回结果）')
    } else if (failed) {
      // 原来无条件 success：表格里一片红色「错误」而 toast 说「已探测 20 个模型」
      message.warning(`已探测 ${data.results.length} 个模型：可用 ${data.results.length - failed}、失败 ${failed}（点表格标签看原因）`)
    } else {
      message.success(`已探测 ${data.results.length} 个模型，全部可用`)
    }
  } catch (e: any) {
    message.error(errText(e, '探测失败'))
  } finally {
    probing.value = false
  }
}

async function reset() {
  if (!readonly.value) return
  if (saving.value) return
  saving.value = true
  try {
    await client.post('/models/map/reset')
    message.success('已恢复默认映射')
    await load()
    await loadGateway()
  } catch (e: any) {
    message.error(errText(e, '恢复默认失败'))
  } finally {
    saving.value = false
  }
}

onMounted(async () => {
  await load()
  await loadRouteGroups()
  if (!isQw.value && !isTw.value && !isQd.value && !isWb.value) {
    // WorkBuddy 与直连通道一样没有「网关模型列表/上限观测」区块——
    // watch 分支已排除 isWb，这里先前漏了，进页面会白打两次
    await loadGateway()
    await loadCaps()
  }
})

// 切通道重拉：四条通道的数据源不同，切换时必须换成对应那份，
// 否则会停在上一通道的模型表上
watch(() => channelStore.current, async () => {
  // 输出上限探测属于上一通道：切走必须停轮询，否则完成时会回读并取消
  // 新通道正在进行的加载
  stopProbePolling()
  probeRunning.value = false
  await load()
  if (!isQw.value && !isTw.value && !isQd.value && !isWb.value) {
    await loadGateway()
    await loadCaps()
    // 路由组是搭子独有的配置，切走再切回时也要重拉：否则停留在首次加载的值，
    // 期间 route-groups.json 被改过也不会反映到界面
    await loadRouteGroups()
  }
})
// 切区域重拉：TRAE/Qoder/WorkBuddy 的模型表按区域走（顶栏统一切换）
// 切区域重拉：TRAE/Qoder/WorkBuddy 的模型表按区域走（顶栏统一切换）。
// 先把上一区域的表/额度清掉并把 loaded 置 false：否则新区视图会在慢响应
// 回来前一直展示旧区的模型与额度（页头已是新区）。
watch(() => regionStore.current, async () => {
  if (isTw.value) {
    twModels.value = []
    twRows.value = []
    twInfoRows.value = null
    twCreditsLoaded.value = false
    await loadTwModels(false)
  } else if (isQd.value) {
    qdModels.value = []
    qdInfoRows.value = null
    qdCredits.value = []
    qdCreditsLoaded.value = false
    qdProbeRows.value = []
    await loadQd(false)
    // 通道状态卡（可用账号/当前账号/token 状态）也按区域出
    await channelStore.load()
  } else if (isWb.value) {
    wbModels.value = []
    wbCredits.value = []
    wbCreditsLoaded.value = false
    wbStatus.value = null
    wbBillingResult.value = null
    await loadWb(false)
  }
})
</script>

<style scoped>
/* 千问积分池 .qw-pool 系列已收敛到全局 style.css（用量 / 模型 / 账号三页共用），
   此处不再重复定义 */

/* 千问通道顶部三联卡（账号 / 套餐 / token 状态）
   自适应栅格：原先固定 repeat(3,1fr)，641~900px 下三列挤成细长条；
   auto-fit + minmax(220px) 让中间档自己收敛成两列，只有 ≤640px 才整行堆叠。 */
.qw-channel-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}
/* 手机：单元格内容本身很薄，两列只省一半空间，堆成单列更易读 */
@media (max-width: 640px) {
  .qw-channel-row {
    grid-template-columns: 1fr;
  }
}
.qw-channel-cell {
  padding: 12px 16px;
  border: 1px solid var(--lab-border);
  border-radius: var(--lab-radius-sm);
  background: var(--lab-surface-2);
  transition: all 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}
.qw-channel-cell:hover {
  background: var(--lab-surface);
  border-color: var(--lab-border-strong);
  box-shadow: var(--lab-shadow-card);
}
.cell-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--lab-text-mute);
  letter-spacing: 0.4px;
  margin-bottom: 5px;
}
.cell-value {
  font-size: 14px;
  font-weight: 600;
  color: var(--lab-text);
}
.cell-sub {
  font-weight: 400;
  font-size: 11px;
  color: var(--lab-text-mute);
  margin-left: 4px;
}
.qw-model-usage {
  font-size: 13px;
  color: var(--lab-text);
}
/* 逐模型能力覆盖层（A1） */
.qw-override-row {
  padding: 8px 10px;
  border: 1px solid var(--lab-border);
  border-radius: var(--lab-radius-xs);
  margin-bottom: 6px;
}
.qw-override-head {
  display: flex;
  align-items: center;
  margin-bottom: 6px;
}
.qw-override-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
}
.qw-override-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--lab-text-mute);
}
</style>
