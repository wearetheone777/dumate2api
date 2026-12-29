<template>
  <div class="page">
    <PageHeader
      :title="isTw ? 'TRAE 额度' : isQw ? '千问积分' : isQd ? 'Qoder 积分' : isWb ? 'WorkBuddy 额度' : '积分明细'"
      :sub="isTw ? 'TRAE Work 额度与签到（按账号独立）'
        : isQw ? '千问办公积分池与逐笔消耗（真实数据）'
        : isQd ? 'Qoder 真实消耗（上游 quota/usage 直给）'
        : isWb ? 'WorkBuddy 套餐包台账（按账号独立，无逐笔消耗）' : undefined"
    >
      <template #sub>
        <template v-if="isTw">
          TRAE Work 的额度按账号独立 · 与搭子积分、千问积分是三套账
        </template>
        <template v-else-if="isQw">
          千问办公积分池与逐笔消耗 · 经本网关的请求
        </template>
        <template v-else-if="isQd">
          已消耗与剩余来自上游 quota/usage · 逐笔明细只覆盖本网关记录
        </template>
        <template v-else-if="isWb">
          billing 套餐包按账号独立 · 到期即作废 · 国际版是订阅制无套餐包
        </template>
        <template v-else-if="loading">加载中…</template>
        <template v-else-if="current">共 {{ accountOptions.length }} 个账号可选</template>
        <template v-else>没有可用数据</template>
      </template>
      <template #actions>
        <a-button
          size="small"
          class="ghost-btn"
          :loading="loading"
          @click="isTw ? loadTw() : isQw ? loadQw() : isQd ? loadQd() : isWb ? loadWb() : load(true)"
        >
          刷新
        </a-button>
        <TableDensitySwitch />
      </template>
    </PageHeader>

    <!-- ============ TRAE Work：单一 credits + 签到，与千问三个池子不同 ============ -->
    <template v-if="isTw">
      <EmptyState v-if="!twRows.length" :count="0" :loading="twStatus == null"
        :error="twStatus && !twStatus.ready
          ? withActionHint(twStatus.error || '通道不可用')
          : withActionHint(twCreditErr || '')"
        description="还没有 TRAE Work 账号——到「账号管理」添加后，这里会显示按账号的额度与签到" />
      <template v-else>
        <a-row :gutter="[16, 16]">
          <a-col :xs="24" :sm="12" :md="8">
            <!-- 浮点累加会把 5392.629999999999 原样画出来（实测截图露过）：
                 与 WorkBuddy 卡同款，非整数时按 2 位小数显示 -->
            <StatCard title="剩余额度合计" :value="twTotals.remain ?? '—'"
              :precision="smartPrecision(twTotals.remain)">
              <template v-if="isIntlRegion()">国际版订阅制按请求数计，无积分口径</template>
              <template v-else-if="twTotals.limit">
                上限合计 <span class="num">{{ fmtInt(twTotals.limit) }}</span>
              </template>
              <span v-else>上游未给出额度上限</span>
            </StatCard>
          </a-col>
          <a-col :xs="24" :sm="12" :md="8">
            <StatCard
              :title="isIntlRegion() ? '今日已签到（国际版无签到接口）' : '今日已签到'"
              :value="isIntlRegion() ? '—' : `${twTotals.checked} / ${twRows.length}`">
              {{ isIntlRegion() ? '国际版只有订阅制额度，没有签到' : '签到每日一次，幂等——重复点不会多领' }}
            </StatCard>
          </a-col>
          <a-col :xs="24" :sm="12" :md="8">
            <StatCard title="启用账号" :value="`${twRows.length}`">
              额度按账号独立计算，不共享
            </StatCard>
          </a-col>
        </a-row>

        <a-card title="按账号额度" :bordered="false">
          <a-table
            :size="tableSize()"
            :pagination="false"
            :data-source="twRows"
            :columns="twColumns"
            row-key="id"
            :scroll="{ x: 900 }"
            :sticky="{ offsetHeader: 58 }"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'name'">
                <div>{{ record.nickname || record.uid || '未命名' }}</div>
                <div class="text-xs text-slate-400 font-mono">UID {{ record.uid || '—' }}</div>
              </template>
              <template v-else-if="column.key === 'region'">
                <span class="text-xs text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'remain'">
                <!-- 国际版是订阅制（按请求数计），积分口径恒 null——显示套餐名，
                     补 0 会被读成「额度用完了」 -->
                <span v-if="record.intlPlan" class="font-medium">
                  {{ record.intlPlan.name }}
                  <span class="text-xs text-slate-400">按请求数计</span>
                </span>
                <span v-else-if="record.remain != null" class="font-medium num">
                  {{ fmtInt(record.remain) }}
                </span>
                <span v-else class="text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'limit'">
                <span v-if="record.limit" class="num">{{ fmtInt(record.limit) }}</span>
                <span v-else class="text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'consumed'">
                <span v-if="record.consumed != null" class="num">
                  {{ fmtInt(record.consumed) }}
                </span>
                <span v-else class="text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'checkinCredits'">
                <span v-if="record.checkinCredits != null" class="num">
                  {{ fmtInt(record.checkinCredits) }}
                </span>
                <span v-else class="text-slate-400">—</span>
                <div v-if="record.checkinExtra" class="text-xs text-slate-400 num">
                  +{{ fmtInt(record.checkinExtra) }} 额外
                </div>
              </template>
              <template v-else-if="column.key === 'checkin'">
                <a-tag v-if="record.checkedIn == null" color="default">—</a-tag>
                <a-tag v-else :color="record.checkedIn ? 'green' : 'orange'">
                  {{ record.checkedIn ? '已签到' : '未签到' }}
                </a-tag>
              </template>
              <template v-else-if="column.key === 'last'">
                <span v-if="record.lastCheckin" class="text-xs">
                  {{ dateText(record.lastCheckin) }}
                </span>
                <span v-else class="text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'err'">
                <span v-if="record.error" class="text-xs text-red-600">{{ record.error }}</span>
                <span v-else class="text-slate-400">—</span>
              </template>
            </template>
          </a-table>
          <div class="text-xs text-slate-400 mt-2">
            「剩余额度」= 额度上限 − 已消耗（上游 usage_summary 的实时值）；
            「签到可得」是今天签到能领到的额度，不是余额。
            取不到时显示 —，不补 0——0 会被读成「额度用完了」。
          </div>
        </a-card>

        <!-- 逐笔消耗：按账号的 consumed 游标做差（不是累计值） -->
        <a-card title="积分消耗明细" :bordered="false">
          <template #extra>
            <span class="text-xs text-slate-400">
              最近 {{ twRecords.length }} 条 · 合计 {{ fmtTw(twWindow.cost) }}
              <template v-if="twWindow.requests !== twWindow.exact">
                · {{ twWindow.requests - twWindow.exact }} 条并发（差值可能含相邻请求）
              </template>
            </span>
          </template>
          <a-spin v-if="loading && !twStatus" size="small" />
          <a-empty v-else-if="!twRecords.length" :description="twRecordErr || '还没有经网关的积分记录'" />
          <a-table
            v-else
            :size="tableSize()"
            :data-source="twRecords"
            :columns="twRecordColumns"
            row-key="req_id"
            :pagination="{ pageSize: 20, size: 'small', showSizeChanger: false }"
            :scroll="{ x: 760 }"
            :sticky="{ offsetHeader: 58 }"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'ts'">
                <span class="text-xs">{{ dateTimeText(record.ts) }}</span>
              </template>
              <template v-else-if="column.key === 'model'">
                <span class="font-mono text-xs">{{ record.model || '—' }}</span>
              </template>
              <template v-else-if="column.key === 'cost'">
                <!-- 国际订阅行没有积分口径——「订阅制」与「无参照点」是两回事 -->
                <span v-if="record.region === 'intl'" class="text-xs text-slate-400">— 订阅制不计积分</span>
                <span v-else-if="record.cost != null" class="font-medium num">{{ fmtTw(record.cost) }}</span>
                <span v-else class="text-xs text-slate-400">— 无参照点</span>
                <!-- 口径标记（2026-11-06）：session_usage 是上游单请求账单（精确，
                     不受并发/结算延迟影响）；consumed_delta 是差值推断 -->
                <a-tooltip v-if="record.source === 'session_usage'" title="上游逐轮账单（get_session_usage），单请求精确扣费">
                  <a-tag color="green" class="ml-1">精确</a-tag>
                </a-tooltip>
                <!-- 并发时的差值里可能混着相邻请求的消耗，必须标出来 -->
                <a-tooltip
                  v-else-if="!record.exact && record.region !== 'intl'"
                  title="与相邻请求并发，差值可能含对方的消耗"
                >
                  <a-tag color="orange" class="ml-1">并发</a-tag>
                </a-tooltip>
                <!-- turn_id：逐轮账单键，排障时可拿它手工查 get_session_usage 对账 -->
                <a-tooltip v-if="record.turn_id" :title="`账单键 ${record.turn_id}（可手工查 get_session_usage 对账）`">
                  <span class="text-xs text-slate-400 ml-1 font-mono cursor-help">#</span>
                </a-tooltip>
              </template>
              <template v-else-if="column.key === 'cache'">
                <!-- 缓存命中来自账单 extra_info（权威口径）——SSE 报 0 不能证明未命中，
                     没有补充行时缺省不占位，不把「没查到」显示成 0 -->
                <span v-if="record.cache_read != null || record.cache_write != null" class="text-xs num">
                  <span class="text-emerald-600">读 {{ fmtTwCache(record.cache_read) }}</span>
                  <span v-if="record.cache_write != null && record.cache_write > 0" class="text-sky-600 ml-1">写 {{ fmtTwCache(record.cache_write) }}</span>
                </span>
                <span v-else class="text-xs text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'ms'">
                <span v-if="record.ms != null" class="text-xs num">{{ fmtMs(record.ms) }}</span>
                <span v-else class="text-xs text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'remain'">
                <span v-if="record.remain != null" class="text-xs text-slate-400 num">
                  {{ fmtInt(record.remain) }}
                </span>
                <span v-else class="text-xs text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'account'">
                <span class="text-xs">{{ record.account || '—' }}</span>
              </template>
            </template>
          </a-table>
          <div class="text-xs text-slate-400 mt-2">
            消耗优先取<b>上游逐轮账单</b>（标「精确」，单请求扣费，不受并发与结算延迟影响），
            查不到才退回相邻请求的「已消耗」差值。首条没有参照点显示「无参照点」而不补 0；
            并发请求的差值可能含对方的消耗，已标「并发」。缓存列为账单权威口径
            （流内 SSE 报 0 不能证明未命中）。合计只统计本页这段窗口。
          </div>
        </a-card>
      </template>
    </template>

    <!-- ============ 千问办公积分：三个池子 + 逐笔消耗 ============ -->
    <template v-else-if="isQw">
      <a-alert
        v-if="qwCredits && !qwCredits.ok"
        type="error"
        show-icon
        :message="qwCredits.error || '取不到千问积分'"
      />
      <template v-else-if="qwCredits">
        <a-row :gutter="[16, 16]">
          <!-- 响应式栅格：桌面四列（span 6），≤992px 两列，≤576px 单列。
               原先只写 :span="6"，窄屏下四个池子挤在一行里各 ~90px，
               余额数字换行成竖排。 -->
          <a-col v-for="w in qwCredits.wallets" :key="w.id" :xs="24" :sm="12" :md="6" :span="6">
            <a-card :bordered="false" class="h-full">
              <a-statistic
                :title="w.label"
                :value="fmtQw(w.balance)"
                :value-style="{ color: 'var(--lab-info)' }"
              />
              <div class="text-xs text-slate-500 mt-2">
                <a-tag color="blue">付费</a-tag>
                <template v-if="w.id === 'monthly'">
                  <template v-if="qwCredits.accountCount > 1">{{ qwCredits.accountCount }} 个账号合计 · </template>
                  按有效期<template v-if="w.resetAt"> · {{ fmtReset(w.resetAt) }} 刷新</template>
                </template>
                <template v-else>充值 / 赠送</template>
              </div>
            </a-card>
          </a-col>
          <a-col :xs="12" :sm="12" :md="6">
            <a-card :bordered="false" class="h-full">
              <a-statistic
                title="今日消耗"
                :value="fmtQw(qwCredits.today.total)"
                :value-style="{ color: 'var(--lab-warn)' }"
              />
              <div class="text-xs text-slate-500 mt-2">
                经本网关 · {{ qwCredits.today.requests }} 次请求
              </div>
            </a-card>
          </a-col>
        </a-row>

        <!-- 消耗口径：只有「经本网关」这一套是实测的。
             「今日全部消耗（含客户端内对话）」需要「每日上限 − 余额」，
             而上游已不再发放每日额度（2026-11-01 起 daily 恒 0），推不出来——
             与其编一个数，不如如实说明缺什么。 -->
        <a-alert type="info" show-icon>
          <template #message>消耗口径</template>
          <template #description>
            <div>
              「今日消耗」= {{ fmtQw(qwCredits.today.total) }}
              —— 只统计经过本网关转发的请求，按 req_id 逐条实测（前后余额差值）。
            </div>
            <div class="text-slate-400">
              在千问客户端 / 网页里直接对话的消耗<b>不经过本网关</b>，这里看不到。
              上游已停止发放每日免费额度（2026-11-01 起 daily 池恒 0），
              因此也无法再用「上限 − 余额」推算全天消耗。
            </div>
            <div v-if="qwCredits.partial" class="text-orange-700">
              注意：{{ qwCredits.accountCount - qwCredits.totalKnown }} 个账号余额未知，
              上面各池合计只含余额已知的 {{ qwCredits.totalKnown }} 个账号。
            </div>
            <div v-if="qwCredits.failedAccounts > 0" class="text-orange-700">
              另有 {{ qwCredits.failedAccounts }} 个账号余额查询失败。
            </div>
          </template>
        </a-alert>
      </template>

      <!-- 逐笔消耗：来自积分归因（按 req_id 与请求日志配对） -->
      <a-card title="逐笔消耗" :bordered="false">
        <template #extra>
          <span class="text-xs text-slate-400">
            最近 {{ qwRecords.length }} 条 · 合计 {{ fmtQw(qwWindow.total) }}
          </span>
        </template>
        <a-spin v-if="loading && !qwCredits" size="small" />
        <a-empty v-else-if="!qwRecords.length" :description="qwRecordErr || '还没有经网关的积分记录'" />
        <a-table
          v-else
          :size="tableSize()"
          :data-source="qwRecords"
          :columns="qwRecordColumns"
          row-key="req_id"
          :pagination="{ pageSize: 20, size: 'small', showSizeChanger: false }"
          :scroll="{ x: 640 }"
          :sticky="{ offsetHeader: 58 }"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'ts'">
              <span class="text-xs">{{ dateTimeText(record.ts) }}</span>
            </template>
            <template v-else-if="column.key === 'model'">
              <span class="font-mono text-xs">{{ record.model }}</span>
            </template>
            <template v-else-if="column.key === 'total'">
              <span class="font-medium">{{ fmtQw(record.total) }}</span>
              <a-tooltip v-if="record.concurrent" title="与相邻请求并发，差值可能含其它请求的消耗">
                <a-tag color="orange" class="ml-1">并发</a-tag>
              </a-tooltip>
            </template>
            <template v-else-if="column.key === 'balance'">
              <!-- 余额快照只给两个付费池：daily 池上游已停发，不再展示 -->
              <span v-if="record.balance" class="text-xs text-slate-400">
                月 {{ fmtQw(record.balance.monthly) }} · 长 {{ fmtQw(record.balance.longterm) }}
              </span>
              <span v-else class="text-slate-400">—</span>
            </template>
            <template v-else-if="column.key === 'account'">
              <span v-if="record.account" class="text-xs">{{ record.account.name }}</span>
              <span v-else class="text-xs text-slate-400">—</span>
            </template>
          </template>
        </a-table>
      </a-card>
    </template>

    <!-- ============ Qoder：两份额度（不可相加）+ 逐笔消耗 ============ -->
    <template v-else-if="isQd">
      <EmptyState v-if="!qdRows.length" :count="0" :loading="!qdLoaded" :error="withActionHint(qdError || '')"
        description="还没有 Qoder 账号——到「账号管理」添加并签到领取积分后，这里才有额度数据" />
      <template v-else>
        <!-- 真实消耗放最上面：这三个数字是上游 quota/usage 直接给的累积值，
             含客户端直连对话，是「这个账号到底花了多少」的唯一真值。 -->
        <a-row :gutter="[16, 16]">
          <a-col :xs="12" :sm="12" :md="6">
            <a-card :bordered="false" class="h-full">
              <a-statistic
                title="已消耗（签到积分）"
                :value="qdUsed.addOn != null ? fmtQw(qdUsed.addOn) : '—'"
                :value-style="{ color: 'var(--lab-warn)' }"
              />
              <div class="text-xs text-slate-500 mt-2">
                上游累积真值 · 含客户端直连
              </div>
            </a-card>
          </a-col>
          <a-col :xs="12" :sm="12" :md="6">
            <a-card :bordered="false" class="h-full">
              <a-statistic
                title="已消耗（订阅额度）"
                :value="qdUsed.user != null ? fmtQw(qdUsed.user) : '—'"
                :value-style="{ color: 'var(--lab-warn)' }"
              />
              <div class="text-xs text-slate-500 mt-2">
                Free 套餐恒为 0
              </div>
            </a-card>
          </a-col>
          <a-col :xs="12" :sm="12" :md="6">
            <a-card :bordered="false" class="h-full">
              <a-statistic
                title="剩余可用合计"
                :value="qdTotals.left != null ? fmtQw(qdTotals.left) : '—'"
                :value-style="{ color: 'var(--lab-primary)' }"
              />
              <div class="text-xs text-slate-500 mt-2">
                签到 {{ fmtQw(qdTotals.addOn) }} · 订阅 {{ fmtQw(qdTotals.user) }}
                <span v-if="qdUnknown" class="text-orange-700"> · {{ qdUnknown }} 个账号未知（未计入）</span>
              </div>
            </a-card>
          </a-col>
          <a-col :xs="12" :sm="12" :md="6">
            <a-card :bordered="false" class="h-full">
              <a-statistic
                title="今日已签到"
                :value="`${qdTotals.checked} / ${qdRows.length}`"
              />
              <div class="text-xs text-slate-500 mt-2">
                <template v-if="qdTotals.pending">
                  有 {{ qdTotals.pending }} 个账号待领取
                </template>
                <template v-else>每日 10:00（UTC+8）刷新，不是 00:00</template>
              </div>
            </a-card>
          </a-col>
        </a-row>

        <!-- 两份额度分开报：相加会得出一个既不是订阅也不是签到的数字 -->
        <a-alert type="info" show-icon>
          <template #message>两份额度，<b>不要相加</b></template>
          <template #description>
            <div>
              签到积分（addOnQuota）是签到 / 赠送得到的，订阅额度（userQuota）是套餐内的——
              上游分两个池子返回，合起来没有意义。
            </div>
            <div v-if="qdExpiring.count" class="text-orange-700">
              {{ qdExpiring.count }} 个批次将在 7 天内到期，按先领先扣推算还剩
              {{ fmtQw(qdExpiring.amount) }}
              <template v-if="qdExpiring.estimated === false">（余额没查到，此为领取额口径）</template>
              <template v-else-if="qdExpiring.amount === 0">——这些批次按消耗顺序已用完，到期不损失余额</template>
            </div>
            <!-- 本周期扣费（P1-10）：按各账号的订阅周期边界切分账本。
                 bounded=false 说明有账号还没观察到边界——那部分按全量累计计入，
                 必须标注，否则「本周期扣费」会被读成真的只花了这么多。 -->
            <div v-if="qdPeriod" class="mt-1">
              本周期扣费 <b class="num">{{ fmtQw(qdPeriod.cost) }}</b>
              （计费 {{ qdPeriod.billedRequests }} 次<template v-if="qdPeriod.avgPerBilledRequest != null">，
              均价 {{ fmtQw(qdPeriod.avgPerBilledRequest) }}/次</template>）
              <template v-if="qdPeriod.bounded === false">
                <span class="text-slate-500">· 部分账号未观察到周期边界，此为<b>全量累计</b>口径</span>
              </template>
            </div>
          </template>
        </a-alert>

        <a-card title="按账号真实消耗" :bordered="false">
          <template #extra>
            <span class="text-xs text-slate-400">
              上游 quota/usage 直接给的累积值，不是本网关估算
            </span>
          </template>
          <a-table
            :size="tableSize()"
            :pagination="qdRows.length > 20 ? { pageSize: 20, size: 'small', showSizeChanger: false } : false"
            :data-source="qdRows"
            :columns="qdColumns"
            row-key="id"
            :scroll="{ x: 720 }"
            :sticky="{ offsetHeader: 58 }"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'name'">
                <div>{{ record.nickname || `账号 ${record.id}` }}</div>
                <div class="text-xs text-slate-400 font-mono">{{ record.region }}<template v-if="record.planName"> · {{ record.planName }}</template></div>
              </template>
              <!-- 已消耗：上游累积真值。带占比条——只有数字看不出还剩多少 -->
              <template v-else-if="column.key === 'used'">
                <template v-if="record.addOnQuota || record.userQuota">
                  <div v-if="record.addOnQuota" class="mb-1">
                    <div class="flex items-center justify-between text-xs">
                      <span class="text-slate-400">签到</span>
                      <span class="num">
                        <b>{{ fmtQw(record.addOnQuota.used) }}</b>
                        <span class="text-slate-400"> / {{ fmtQw(record.addOnQuota.total) }}</span>
                      </span>
                    </div>
                    <div class="used-bar-wrap">
                      <div class="used-bar" :class="usedClass(record.addOnQuota.percentage)" :style="{ width: pctWidth(record.addOnQuota.percentage) }" />
                    </div>
                    <div class="text-xs text-slate-400">
                      已用 {{ pctText(record.addOnQuota.percentage) }}
                      <span v-if="record.addOnQuota.used === 0" class="text-slate-500">（额度整数粒度，小额请求可能不累加）</span>
                    </div>
                  </div>
                  <div v-if="record.userQuota">
                    <div class="flex items-center justify-between text-xs">
                      <span class="text-slate-400">订阅</span>
                      <span class="num">
                        <b>{{ fmtQw(record.userQuota.used) }}</b>
                        <span class="text-slate-400"> / {{ fmtQw(record.userQuota.total) }}</span>
                      </span>
                    </div>
                    <div class="used-bar-wrap">
                      <div class="used-bar" :class="usedClass(record.userQuota.percentage)" :style="{ width: pctWidth(record.userQuota.percentage) }" />
                    </div>
                  </div>
                </template>
                <span v-else class="text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'addOn'">
                <span v-if="record.addOnQuota" class="font-medium num">
                  {{ fmtQw(record.addOnQuota.remaining) }}
                </span>
                <span v-else class="text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'user'">
                <span v-if="record.userQuota" class="num">{{ fmtQw(record.userQuota.remaining) }}</span>
                <span v-else class="text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'checkin'">
                <a-tag v-if="record.checkedIn === true" color="green">今日已签</a-tag>
                <a-tag v-else-if="record.checkedIn === false" color="orange">未签</a-tag>
                <span v-else class="text-xs text-slate-400">查不出</span>
                <div v-if="record.checkinPending" class="text-xs text-slate-400">
                  待领 {{ fmtQw(record.checkinPending) }}
                </div>
              </template>
              <template v-else-if="column.key === 'err'">
                <span v-if="record.error" class="text-xs text-red-600">{{ record.error }}</span>
                <a-tag v-else-if="record.isQuotaExceeded" color="red">已超限</a-tag>
                <span v-else class="text-slate-400">—</span>
              </template>
            </template>
          </a-table>
          <div class="text-xs text-slate-400 mt-2">
            这些数字由上游 <span class="font-mono">/api/v2/quota/usage</span> 直接返回，
            含你在 Qoder 客户端 / 网页里的对话——不是本网关的估算。
            <b>已消耗是整数粒度</b>：单条小额请求（约 0.02 credits）不会立刻推动它，
            所以「已消耗」会滞后于逐笔明细的累加值。
            <template v-if="qdError">（{{ qdError }}）</template>
          </div>
        </a-card>

        <!-- 用量分析（P2-17）：reqlog ⨝ credits 账本。与上面的「积分消耗明细」
             分工：那个是**账**（每笔扣了多少），这个是**量**（请求/token/速率/
             按账号归因/积分密度）。两个口径都来自「经本网关的请求」。 -->
        <a-card title="用量分析" :bordered="false">
          <template #extra>
            <span class="text-xs text-slate-400">近 {{ qdUsageDays }} 天 · 经本网关的请求</span>
          </template>

          <a-spin v-if="qdUsageLoading" size="small" />
          <template v-else-if="qdUsage">
            <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
              <div>
                <div class="block-label">请求</div>
                <div class="num text-lg">{{ qdUsage.totals.requests }}</div>
                <div v-if="qdUsage.totals.failed" class="text-xs text-red-600">失败 {{ qdUsage.totals.failed }}</div>
              </div>
              <div>
                <div class="block-label">Token</div>
                <div class="num text-lg">{{ compactNum(qdUsage.totals.totalTokens) }}</div>
                <div class="text-xs text-slate-400">入 {{ compactNum(qdUsage.totals.inputTokens) }} / 出 {{ compactNum(qdUsage.totals.outputTokens) }}</div>
              </div>
              <div>
                <div class="block-label">credits</div>
                <div class="num text-lg text-cyan-700">{{ fmtQw(qdUsage.totals.credits) }}</div>
                <div class="text-xs text-slate-400">上游直给，精确</div>
              </div>
              <div>
                <div class="block-label">平均耗时</div>
                <div class="num text-lg">{{ fmtMs(qdUsage.totals.avgMs) }}</div>
                <div v-if="qdUsage.totals.avgFirstTokenMs != null" class="text-xs text-slate-400">首字 {{ fmtMs(qdUsage.totals.avgFirstTokenMs) }}</div>
              </div>
              <div>
                <div class="block-label">吐字速率</div>
                <div class="num text-lg">{{ qdUsage.totals.avgTokPerSec != null ? qdUsage.totals.avgTokPerSec : '—' }} <span class="text-xs text-slate-400">tok/s</span></div>
                <div class="text-xs text-slate-400">只统计有值的流式请求</div>
              </div>
              <div>
                <div class="block-label">积分密度</div>
                <div class="num text-lg">
                  {{ qdDensityPer1M != null ? fmtQw(qdDensityPer1M) : '—' }}
                  <span class="text-xs text-slate-400">/1M tok</span>
                </div>
                <div class="text-xs text-slate-400">credits ÷ tokens，实测成本密度</div>
              </div>
            </div>

            <a-divider style="margin: 12px 0" />

            <!-- 按账号归因：FEFO / 护栏调参的依据。老行（埋点上线前）如实归
                 「未标注」——不按模型表猜归属。 -->
            <div class="text-xs text-slate-400 mb-1">按账号</div>
            <a-table
              :size="tableSize()"
              :pagination="false"
              :data-source="qdUsage.byAccount"
              :columns="qdUsageAccountColumns"
              row-key="key"
              :scroll="{ x: 680 }"
              :sticky="{ offsetHeader: 58 }"
            >
              <template #bodyCell="{ column, record }">
                <template v-if="column.key === 'name'">
                  <span>{{ record.name }}</span>
                </template>
                <template v-else-if="column.key === 'tokens'">
                  <span class="num">{{ compactNum(record.totalTokens) }}</span>
                </template>
                <template v-else-if="column.key === 'credits'">
                  <span class="num text-cyan-700">{{ fmtQw(record.credits) }}</span>
                </template>
                <template v-else-if="column.key === 'per1M'">
                  <span class="num">{{ record.creditsPer1M != null ? fmtQw(record.creditsPer1M) : '—' }}</span>
                </template>
                <template v-else-if="column.key === 'tokps'">
                  <span class="num">{{ record.avgTokPerSec != null ? record.avgTokPerSec : '—' }}</span>
                </template>
              </template>
            </a-table>

            <div class="text-xs text-slate-400 mt-3">按模型（Top 8）</div>
            <a-table
              :size="tableSize()"
              :pagination="false"
              :data-source="qdUsage.byModel.slice(0, 8)"
              :columns="qdUsageModelColumns"
              row-key="key"
              :scroll="{ x: 640 }"
            >
              <template #bodyCell="{ column, record }">
                <template v-if="column.key === 'credits'">
                  <span class="num text-cyan-700">{{ fmtQw(record.credits) }}</span>
                </template>
                <template v-else-if="column.key === 'per1M'">
                  <span class="num">{{ record.creditsPer1M != null ? fmtQw(record.creditsPer1M) : '—' }}</span>
                </template>
                <template v-else-if="column.key === 'tokens'">
                  <span class="num">{{ compactNum(record.totalTokens) }}</span>
                </template>
              </template>
            </a-table>

            <div class="text-xs text-slate-400 mt-3">
              {{ qdUsage.note }}
              <template v-if="qdUsagePeriodBounded === false">
                <div class="mt-1">
                  本订阅周期扣费 <b class="num">{{ fmtQw(qdUsage.period.cost) }}</b>
                  （计费 {{ qdUsage.period.billedRequests }} 次）——
                  <span class="text-slate-500">部分账号未观察到周期边界，此为全量累计口径</span>
                </div>
              </template>
            </div>
          </template>
          <a-empty v-else-if="qdUsageErr" :description="`用量读取失败：${qdUsageErr}`" />
          <a-empty v-else description="还没有经网关的请求" />
        </a-card>

        <!-- 逐笔消耗：上游 usage.credits 直给，不做游标差。
             两个口径必须并列——只给逐笔合计会让人以为「总共才花了这么点」，
             而它的账本起点晚于通道接入时间，之前的消耗没有逐笔记录。 -->
        <a-card title="积分消耗明细" :bordered="false">
          <template #extra>
            <span class="text-xs text-slate-400">
              <template v-if="qdRecords.length">
                本账本 {{ qdRecords.length }} 条 · 合计 {{ fmtQw(qdWindow.cost) }}
                <span class="text-slate-500">· 上游直给，精确</span>
              </template>
            </span>
          </template>

          <a-alert type="warning" show-icon class="mb-3">
            <template #message>逐笔合计 <b>不等于</b>你的总消耗</template>
            <template #description>
              <div>
                上游累积已消耗（上方「已消耗」卡）：
                <!-- 两池都取不到时是「不知道」，不是 0 消耗。原先用
                     `(qdUsed.addOn ?? 0) + (qdUsed.user ?? 0)` 把「查不到」
                     画成 0，与上方卡片的「—」当页打架 -->
                <b class="num">{{ qdUsed.addOn == null && qdUsed.user == null
                  ? '—'
                  : (qdUsed.addOn == null || qdUsed.user == null ? '≥ ' : '') + fmtQw((qdUsed.addOn ?? 0) + (qdUsed.user ?? 0)) }}</b>
                <span v-if="qdUsed.addOn == null || qdUsed.user == null" class="text-xs text-slate-400">（有一池未取到，这是下界）</span>
                ——这是<b>全部</b>消耗，含本网关之外的客户端直连对话。
              </div>
              <div>
                本页逐笔合计（本网关账本）：
                <b class="num">{{ fmtQw(qdWindow.cost) }}</b>
                <template v-if="qdSince">
                  ——只覆盖 <b>{{ dateTimeText(qdSince) }}</b> 之后
                  （账本从那时才开始记，更早的请求<b>没有逐笔记录、无法追溯</b>）。
                </template>
                <template v-else>——账本还没有记录。</template>
              </div>
              <div class="text-slate-400">
                两份数字<b>不该相等</b>：一个是上游全量，一个是本网关的部分窗口。
                差值是账本起点之前的消耗与客户端直连部分。
              </div>
            </template>
          </a-alert>

          <a-spin v-if="loading && !qdLoaded" size="small" />
          <a-empty v-else-if="!qdRecords.length" :description="qdRecordErr || '账本还没有记录（本功能上线前的请求无法追溯）'" />
          <a-table
            v-else
            :size="tableSize()"
            :data-source="qdRecords"
            :columns="qdRecordColumns"
            row-key="req_id"
            :pagination="{ pageSize: 20, size: 'small', showSizeChanger: false }"
            :scroll="{ x: 640 }"
            :sticky="{ offsetHeader: 58 }"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'ts'">
                <span class="text-xs">{{ dateTimeText(record.ts) }}</span>
              </template>
              <template v-else-if="column.key === 'model'">
                <span class="font-mono text-xs">{{ record.model || '—' }}</span>
              </template>
              <template v-else-if="column.key === 'cost'">
                <span v-if="record.cost != null" class="font-medium num">{{ fmtQw(record.cost) }}</span>
                <span v-else class="text-xs text-slate-400">— 上游未给</span>
              </template>
              <template v-else-if="column.key === 'ms'">
                <span v-if="record.ms != null" class="text-xs num">{{ fmtMs(record.ms) }}</span>
                <span v-else class="text-xs text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'account'">
                <span class="text-xs">{{ record.account || '—' }}</span>
              </template>
            </template>
          </a-table>
          <div class="text-xs text-slate-400 mt-2">
            每条的消耗是上游 <span class="font-mono">usage.credits</span> 直给的单请求值
            （倍率 × 用量），不是余额差——所以不受并发影响。实测值很小（1 万 token
            的请求约 0.02），因为它就是「credits」数，与额度卡的积分同单位。
            已消耗掉的积分来自哪一份（订阅 / 签到）上游不区分，这里无法拆分。
          </div>
        </a-card>
      </template>
    </template>

    <!-- ============ WorkBuddy：套餐包台账（按账号独立，无逐笔消耗） ============ -->
    <template v-else-if="isWb">
      <!-- 账号健康速览（2026-11-08 融合批）：积分页的定位是「看数字」，
           所以这里放最需要一眼看到的两个只读信号——成长状态与模型繁忙度。
           配置项（开关/阈值/巡检间隔）留在账号页，不重复。 -->
      <a-row :gutter="[16, 16]">
        <a-col :xs="24" :lg="12">
          <a-card :bordered="false" class="h-full">
            <template #title>
              <span class="section-title">成长状态</span>
              <a-button size="small" class="ml-2" :loading="wbGrowthLoading" @click="loadWbGrowth">
                查询
              </a-button>
            </template>
            <template #extra>
              <span class="text-xs text-slate-400">只读</span>
            </template>
            <div v-if="!wbGrowth" class="text-xs text-slate-400">尚未查询</div>
            <div v-else-if="!wbGrowth.ok" class="text-xs text-red-600">
              查询失败：{{ wbGrowth.error || Object.values(wbGrowth.errors)[0] || '未知原因' }}
            </div>
            <div v-else class="text-xs space-y-1">
              <div>
                连登
                <span class="num ml-1">
                  {{ wbGrowth.streak?.days != null ? `${wbGrowth.streak.days} 天` : '查不到' }}
                </span>
                <span v-if="wbGrowth.streak?.nextTierRemaining != null" class="text-slate-400 ml-1">
                  （再 {{ wbGrowth.streak.nextTierRemaining }} 天到 {{ wbGrowth.streak.nextTier }}）
                </span>
                <span class="ml-3 text-slate-400">今日点亮</span>
                <!-- null（查不到）与 0（没点亮）必须分开说 -->
                <span class="ml-1" :class="wbGrowth.heatmap?.todayScore ? 'text-green-700' : 'text-orange-700'">
                  <template v-if="wbGrowth.heatmap?.todayScore == null">查不到</template>
                  <template v-else-if="wbGrowth.heatmap.todayScore > 0">已点亮</template>
                  <template v-else>未点亮</template>
                </span>
              </div>
              <div>
                任务
                <span class="num ml-1">
                  <template v-if="wbGrowth.tasks">
                    已领 {{ wbGrowth.tasks.claimed }}/{{ wbGrowth.tasks.total }}，可做 {{ wbGrowth.tasks.claimable }}
                  </template>
                  <template v-else>查不到</template>
                </span>
                <span class="ml-3 text-slate-400">能量</span>
                <span class="num ml-1">{{ wbGrowth.energy?.balance ?? '查不到' }}</span>
              </div>
              <div v-if="wbGrowth.streak?.redeemable?.length" class="text-orange-700">
                连登档位 {{ wbGrowth.streak.redeemable.join(' / ') }} 天已解锁未领取（不领会过期，需到官方客户端领）
              </div>
              <div v-if="Object.keys(wbGrowth.errors).length" class="text-orange-700">
                部分端点失败：{{ Object.entries(wbGrowth.errors).map(([k, v]) => `${k}: ${v}`).join('；') }}
              </div>
            </div>
          </a-card>
        </a-col>
        <a-col :xs="24" :lg="12">
          <a-card :bordered="false" class="h-full">
            <template #title>
              <span class="section-title">模型繁忙度</span>
              <a-button size="small" class="ml-2" :loading="wbBusyLoading" @click="loadWbBusy">探测</a-button>
            </template>
            <template #extra>
              <span class="text-xs text-slate-400">免费只读</span>
            </template>
            <div v-if="!wbBusy" class="text-xs text-slate-400">尚未探测</div>
            <div v-else-if="wbBusy.unsupported" class="text-xs text-slate-400">
              国际版没有该接口（上游 404）——查不到，不是通道故障
            </div>
            <div v-else-if="!wbBusy.ok" class="text-xs text-red-600">探测失败：{{ wbBusy.error }}</div>
            <div v-else class="text-xs">
              <div v-if="wbBusy.crowded.length" class="text-orange-700">
                {{ wbBusy.crowded.length }} 个模型明显拥挤（{{ wbBusy.crowded.slice(0, 5).join('、') }}），建议换模型
              </div>
              <div v-else class="text-green-700">没有明显拥挤的模型</div>
              <div class="text-slate-400 mt-1">
                共 {{ wbBusy.models.length }} 个模型 · 探测于 {{ fmtClock(wbBusy.at) }}
                <template v-if="!wbBusy.guardEnabled">· 仅提示，不参与选号</template>
              </div>
            </div>
          </a-card>
        </a-col>
      </a-row>

      <!-- 6004 模型额度窗口（批次十）：后端 /windows + /windows/run 一直在，
           界面此前没有任何入口——「网关有的功能管理端没显示」。窗口 = 上游
           6004 model_cap 报的重置墙钟，探针到点发最小请求钉住窗口起点。 -->
      <a-card :bordered="false">
        <template #title>
          <span class="section-title">模型额度窗口</span>
          <a-button size="small" class="ml-2" :loading="wbWindowsLoading" @click="loadWbWindows">刷新</a-button>
          <a-button
            v-if="isAdmin"
            size="small" class="ml-2" type="primary" ghost
            :loading="wbProbeRunning"
            :disabled="!wbWindows || !wbWindows.windows.some((w) => w.due)"
            @click="runWbWindowProbe"
          >探到点窗口</a-button>
        </template>
        <template #extra>
          <span class="text-xs text-slate-400">
            {{ wbWindows?.enabled ? '探针已启用' : '探针已关闭（DUMATE_WORKBUDDY_WINDOW_PROBE=0）' }}
          </span>
        </template>
        <div v-if="!wbWindows" class="text-xs text-slate-400">尚未读取</div>
        <a-alert v-else-if="wbWindows.error" type="error" show-icon
          :message="`窗口表读取失败：${wbWindows.error}`"
          description="窗口表是本地 JSON 读数，读取失败不代表没有窗口；可点「刷新」重试。" />
        <div v-else-if="!wbWindows.windows.length" class="text-xs text-slate-400">
          没有已登记的窗口——只有撞过 6004 model_cap 的 账号+模型 组合才会登记，空表是正常态不是故障
        </div>
        <div v-else class="text-xs space-y-2">
          <div class="flex flex-wrap gap-x-6 gap-y-1">
            <span>窗口 <span class="num">{{ wbWindows.windows.length }}</span></span>
            <span>已到点 <span class="num text-orange-700">{{ wbDueCount }}</span></span>
            <span v-if="wbWindows.next_due_in_ms != null">
              下一个到点 <span class="num">{{ Math.ceil(wbWindows.next_due_in_ms / 60000) }}</span> 分钟后
            </span>
          </div>
          <a-table
            :size="tableSize()"
            :columns="wbWindowColumns"
            :data-source="wbWindows.windows"
            :pagination="false"
            row-key="rowKey"
            :scroll="{ x: 680 }"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'resetAt'">
                <span class="num">{{ fmtTime(record.resetAt) }}</span>
                <a-tag v-if="record.due" color="orange" class="ml-1">已到点</a-tag>
                <span v-else class="text-slate-400 ml-1 num">{{ Math.ceil(record.in_ms / 60000) }} 分钟后</span>
              </template>
              <template v-else-if="column.key === 'detail'">
                <span class="wb-win-detail" :title="record.detail">{{ record.detail || '—' }}</span>
              </template>
            </template>
          </a-table>
          <div class="text-slate-400">
            「探到点窗口」会对已到点的窗口各发一次<b>真实计费</b>的最小请求（auxiliary），把新窗口的起点钉住；
            未到点的窗口后端会拒绝提前探。
          </div>
          <div v-if="wbProbeNote" class="text-slate-500">{{ wbProbeNote }}</div>
          <div v-if="wbProbeResults.length" class="mt-1 space-y-1">
            <div v-for="(r, i) in wbProbeResults" :key="i" class="text-xs">
              <b class="num">{{ r.label }}</b>：
              <LongErrorCell :message="r.detail" :limit="160" :cls="r.ok ? 'text-xs text-emerald-600' : 'text-xs text-orange-700'" />
            </div>
          </div>
        </div>
      </a-card>
      <!-- 官方逐请求用量账本（P1-6）：R2 两本账的官方那本——含官方客户端直连的
           消耗（reqlog 看不到的一半）。与下面的套餐包台账并列，不是相加关系。
           credit 缺失/0 = 「这条记录没带」= 不知道，不是免费。 -->
      <a-card :bordered="false">
        <template #title>
          <span class="section-title">官方账本（逐请求）</span>
          <a-button size="small" class="ml-2" :loading="wbUsageOfficialLoading" @click="loadWbUsageOfficial">
            拉取
          </a-button>
          <a-radio-group
            v-model:value="wbUsageOfficialHours"
            size="small"
            class="ml-2"
            :options="[
              { label: '72h', value: 72 },
              { label: '7d', value: 168 },
              { label: '30d', value: 720 },
            ]"
          />
        </template>
        <template #extra>
          <span class="text-xs text-slate-400">含官方客户端直连的消耗 · 只读</span>
        </template>
        <!-- 拉取中：区分「还在等」与「拉到了空数据」——只靠按钮 loading，
             正文还停在「尚未拉取」会被读成接口没反应 -->
        <a-spin v-if="wbUsageOfficialLoading" size="small" />
        <div v-else-if="!wbUsageOfficial" class="text-xs text-slate-400">尚未拉取（窗口可选 72h / 7d / 30d）</div>
        <div v-else-if="!wbUsageOfficial.ok" class="text-xs text-red-600">
          拉取失败：{{ (wbUsageOfficial.errors || []).map((e) => e.error).filter(Boolean).join('；') || '上游未说明原因' }}
        </div>
        <div v-else class="text-xs space-y-2">
          <div class="flex flex-wrap gap-x-6 gap-y-1">
            <span>请求 <span class="num">{{ wbUsageOfficial.totals.requests }}</span></span>
            <span>
              积分 <span class="num">{{ wbUsageOfficial.totals.credits.toFixed(2) }}</span>
              <span
                v-if="wbUsageOfficial.totals.creditsUnknown"
                class="text-orange-700 ml-1"
              >（另有 {{ wbUsageOfficial.totals.creditsUnknown }} 条未带金额，未计入）</span>
            </span>
            <span>有消耗账号 <span class="num">{{ wbUsageOfficial.totals.active }}/{{ wbUsageOfficial.totals.accounts }}</span></span>
            <span v-if="wbUsageOfficial.totals.truncated" class="text-orange-700">数据被截断（窗口过大），数字偏小</span>
            <span v-if="wbUsageOfficial.skipped_enterprise" class="text-slate-400">
              跳过 {{ wbUsageOfficial.skipped_enterprise }} 个企业号
            </span>
          </div>
          <div v-if="wbUsageOfficial.by_model.length">
            <span class="text-slate-400 mr-2">按模型</span>
            <span v-for="m in wbUsageOfficial.by_model.slice(0, 8)" :key="m.model" class="mr-3">
              {{ m.model || '未知' }} <span class="num">{{ m.credits.toFixed(2) }}</span>
              <span class="text-slate-400">（{{ m.requests }} 次）</span>
            </span>
          </div>
          <div v-if="wbUsageOfficial.series.length">
            <span class="text-slate-400 mr-2">按日</span>
            <span v-for="d in wbUsageOfficial.series.slice(-7)" :key="d.day" class="mr-3">
              {{ d.day }} <span class="num">{{ d.credits.toFixed(2) }}</span>
              <span class="text-slate-400">（{{ d.requests }}）</span>
            </span>
          </div>
          <!-- 部分失败：合计只算成功账号，失败账号逐条给全文（原来只列前 3 个且
               无全文入口，名字被截就查不到是哪个号失败） -->
          <div v-if="wbUsageOfficial.errors.length" class="text-orange-700">
            {{ wbUsageOfficial.errors.length }} 个账号拉取失败（合计只覆盖成功账号）：
            <div v-for="(e, i) in wbUsageOfficial.errors" :key="i" class="text-xs">
              <b>{{ e.name }}</b>：<LongErrorCell :message="e.error || '未说明原因'" :limit="160" cls="text-xs text-orange-700" />
            </div>
          </div>
          <div class="text-slate-400">窗口 {{ wbUsageOfficial.window_hours }}h（{{ wbUsageOfficial.start }} ~ {{ wbUsageOfficial.end }}）。覆盖官方客户端直连；经本网关的请求在用量页。</div>
        </div>
      </a-card>

      <EmptyState v-if="!wbRows.length" :count="0" :loading="!wbLoaded" :error="wbError || ''"
        :description="`还没有${isIntlRegion() ? '国际' : '国内'}版账号`" />
      <template v-else>
        <a-row :gutter="[16, 16]">
          <!-- 点名补刷（P0-3）：只对「额度 null / 报错」的账号重新查一遍，
               其余账号一次不发（每号一次刷新要打三个上游端点） -->
          <a-col :span="24">
            <a-alert :type="wbNeedRefresh.length ? 'warning' : 'success'" show-icon>
              <template #message>
                <span class="flex items-center gap-2 flex-wrap">
                  余额覆盖 {{ wbRows.length - wbNeedRefresh.length }} / {{ wbRows.length }} 个账号
                  <a-button
                    size="small"
                    :loading="wbRefreshing"
                    :disabled="!wbNeedRefresh.length"
                    @click="refreshWbMissing"
                  >
                    只补刷缺失的 {{ wbNeedRefresh.length }} 个
                  </a-button>
                  <span v-if="wbMissingHint" class="text-xs text-orange-700">{{ wbMissingHint }}</span>
                </span>
              </template>
              <template #description>
                <span class="text-xs">
                  查询失败的账号<b>不补 0</b>（余额未知 ≠ 余额为零）。补刷只打这些账号，
                  其余账号沿用进页面时那次全量结果。
                </span>
              </template>
            </a-alert>
          </a-col>
          <a-col :xs="12" :lg="6">
            <StatCard title="剩余积分合计" :value="wbTotals.remain ?? '—'"
              :precision="smartPrecision(wbTotals.remain)"
              :value-style="{ color: 'var(--lab-primary)' }">
              billing 套餐包按账号独立，不共享
            </StatCard>
          </a-col>
          <a-col :xs="12" :lg="6">
            <StatCard title="今日已签到"
              :value="isIntlRegion() ? '—' : `${wbTotals.checked} / ${wbRows.length}`">
              {{ isIntlRegion() ? '国际版没有签到接口' : '签到每日一次，幂等' }}
            </StatCard>
          </a-col>
          <a-col :xs="12" :lg="6">
            <StatCard title="7 天内到期积分"
              :value="wbTotals.unknown && wbTotals.remain == null ? '—' : wbExpiring.amount"
              :precision="wbTotals.unknown && wbTotals.remain == null ? undefined : smartPrecision(wbExpiring.amount)"
              :value-style="wbExpiring.amount > 0 ? { color: 'var(--lab-warn)' } : {}">
              <template v-if="wbExpiring.count">
                {{ wbExpiring.count }} 个套餐包临期 · 到期即作废
                <span v-if="wbTotals.unknown" class="text-orange-700"> · {{ wbTotals.unknown }} 个账号未读取（未计入）</span>
              </template>
              <template v-else-if="wbTotals.unknown">
                暂无已知临期 · <span class="text-orange-700">{{ wbTotals.unknown }} 个账号套餐未读取（未计入）</span>
              </template>
              <template v-else>暂无临期套餐包</template>
            </StatCard>
          </a-col>
          <a-col :xs="12" :lg="6">
            <StatCard title="可用账号" :value="wbRows.length">
              <template #suffix><span class="text-sm text-slate-400">个</span></template>
              <template v-if="wbTotals.unknown">
                {{ wbTotals.unknown }} 个额度未知（查询失败）
              </template>
              <template v-else>全部余额已获取</template>
            </StatCard>
          </a-col>
        </a-row>

        <!-- 口径说明：套餐包结构、FEFO 快照覆盖范围——账本里没有会被读成没有 -->
        <a-alert type="info" show-icon>
          <template #message>套餐包台账，不是逐笔消耗</template>
          <template #description>
            <div>
              WorkBuddy 对话当前<b>不实时扣套餐</b>（公测/活动口径，与 usage.credit=0 一致），
              所以本页只有「还剩多少」，没有「花了多少」——逐笔消耗经本网关的请求可在
              「请求日志」按 channel=WorkBuddy 查。
            </div>
            <div v-if="wbFefo && wbFefo.at" class="text-slate-500">
              临期选号（FEFO）快照：{{ dateTimeText(wbFefo.at) }} 更新 ·
              覆盖 {{ wbFefo.accounts }} 个账号 · 窗口 {{ wbFefo.windowDays }} 天
              <template v-if="wbFefo.fresh === false">
                <span class="text-orange-700">· 已超 TTL，选号退回普通轮询</span>
              </template>
            </div>
            <div v-else class="text-slate-500">
              FEFO 快照还没有数据（打开一次「账号管理」页刷新额度后生成）
            </div>
          </template>
        </a-alert>

        <a-card title="按账号套餐包" :bordered="false">
          <a-table
            :size="tableSize()"
            :pagination="false"
            :data-source="wbRows"
            :columns="wbColumns"
            row-key="id"
            :scroll="{ x: 640 }"
            :sticky="{ offsetHeader: 58 }"
            :expand-row-by-click="true"
          >
            <template #expandedRowRender="{ record }">
              <div v-if="record.packages && record.packages.length" class="pl-1">
                <div v-for="(p, i) in record.packages" :key="i"
                  class="flex items-center justify-between text-xs py-1"
                  :class="packSoon(p) ? 'text-orange-700' : ''">
                  <span>
                    {{ p.name }}
                    <a-tag v-if="p.renewable" color="blue" class="ml-1" size="small">按月刷新</a-tag>
                    <a-tag v-if="packSoon(p)" color="orange" class="ml-1" size="small">
                      {{ remainText(p.expireAt) }}
                    </a-tag>
                  </span>
                  <span class="num">
                    {{ p.remainPrecise != null ? p.remainPrecise : p.remain }}
                    <span class="text-slate-400">/ {{ p.size || '—' }}</span>
                    <span class="text-slate-400 ml-2">
                      {{ p.expireAt ? `到期 ${fmtDate(p.expireAt)}` : '到期未知' }}
                    </span>
                  </span>
                </div>
              </div>
              <div v-else class="text-xs text-slate-400 pl-1">
                {{ record.region === 'global' ? '国际版是订阅制，无套餐包明细' : '该账号没有套餐包明细' }}
              </div>
            </template>
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'name'">
                <div>{{ record.nickname || `账号 ${record.id}` }}</div>
                <div class="text-xs text-slate-400 font-mono">
                  {{ record.region === 'global' ? '国际' : '国内' }}
                  <template v-if="record.tier"> · {{ record.tier.paid ? record.tier.package || '付费' : '免费' }}</template>
                </div>
              </template>
              <template v-else-if="column.key === 'remain'">
                <span v-if="record.total != null" class="num font-medium">
                  {{ record.totalPrecise != null ? record.totalPrecise : record.total }}
                </span>
                <span v-else class="text-xs text-slate-400">— 查询失败</span>
              </template>
              <template v-else-if="column.key === 'checkin'">
                <a-tag v-if="record.unsupportedCheckin || record.region === 'global'" color="default">不支持</a-tag>
                <a-tag v-else-if="record.checkedIn === true" color="green">今日已签</a-tag>
                <a-tag v-else-if="record.checkedIn === false" color="orange">未签到</a-tag>
                <span v-else class="text-xs text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'expiring'">
                <span v-if="wbRowExpiring(record) > 0" class="num text-orange-700">
                  {{ wbRowExpiring(record) }}
                </span>
                <span v-else class="text-xs text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'err'">
                <span v-if="record.error" class="text-xs text-red-600">{{ record.error }}</span>
                <span v-else class="text-xs text-slate-400">正常</span>
              </template>
            </template>
          </a-table>
          <div class="text-xs text-slate-400 mt-2">
            点击行展开逐包明细（名称 / 剩余 / 到期）。整数剩余是上游 floor 口径，
            带 precise 的账号显示精确小数。
          </div>
        </a-card>
      </template>
    </template>

    <!-- ============ 百度搭子：原有页面 ============ -->
    <template v-else>
    <!-- 多账号总览：账号管理里添加的每份网页凭证都能独立查积分。
         点行即切换下方明细，避免「看汇总」和「看明细」要操作两次。 -->
    <a-card title="多账号总览" :bordered="false">
      <template v-if="allPoints && allPoints.accounts.length">
        <a-row :gutter="[16, 16]" class="mb-3">
          <a-col :xs="24" :sm="12" :md="8">
            <a-card :bordered="false" class="h-full">
              <a-statistic
                title="账号总余额"
                :value="allPoints.totals.left"
                :precision="smartPrecision(allPoints.totals.left)"
              />
              <div class="text-xs text-slate-500 mt-2">
                {{ allPoints.totals.ok_accounts }} / {{ allPoints.totals.accounts }} 个账号取到数据
              </div>
              <div v-if="allPoints.totals.partial" class="text-xs text-orange-600 mt-1">
                其中 {{ allPoints.totals.unknown_accounts }} 个账号余额未知，未计入合计
              </div>
              <div v-else-if="!allPoints.totals.known_accounts" class="text-xs text-orange-600 mt-1">
                没有账号返回可用余额读数，合计不代表 0
              </div>
            </a-card>
          </a-col>
          <a-col :xs="24" :sm="12" :md="8">
            <a-card :bordered="false" class="h-full">
              <a-statistic title="账号总量" :value="allPoints.totals.total" :precision="smartPrecision(allPoints.totals.total)" />
              <div class="text-xs text-slate-500 mt-2">由上游额度包累计</div>
            </a-card>
          </a-col>
          <a-col :xs="24" :sm="12" :md="8">
            <a-card :bordered="false" class="h-full">
              <a-statistic title="账号已用" :value="allPoints.totals.used" :precision="smartPrecision(allPoints.totals.used)" />
              <div class="text-xs text-slate-500 mt-2">由上游额度包累计</div>
            </a-card>
          </a-col>
        </a-row>

        <a-table
          :size="tableSize()"
          :pagination="allPoints.accounts.length > 20 ? { pageSize: 20, size: 'small', showSizeChanger: false, showTotal: (t: number) => `共 ${t} 个账号` } : false"
          :data-source="allPoints.accounts"
          :columns="acctColumns"
          row-key="id"
          :scroll="{ x: 640 }"
          :sticky="{ offsetHeader: 58 }"
          :row-class-name="rowClass"
          :custom-row="customRow"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'name'">
              <div>{{ record.name }}</div>
              <div v-if="!record.ok" class="text-xs text-red-600">
                <LongErrorCell :message="record.error || '额度查询失败'" :limit="90" />
              </div>
            </template>
            <template v-else-if="column.key === 'left'">
              <span v-if="record.ok" class="font-medium num">{{ fmt(record.left) }}</span>
              <span v-else class="text-slate-400">—</span>
            </template>
            <template v-else-if="column.key === 'total'">
              <span v-if="record.ok" class="num">{{ fmt(record.total) }}</span>
              <span v-else class="text-slate-400">—</span>
            </template>
            <template v-else-if="column.key === 'used'">
              <span v-if="record.ok" class="num">{{ fmt(record.used) }}</span>
              <span v-else class="text-slate-400">—</span>
            </template>
            <template v-else-if="column.key === 'state'">
              <a-tag v-if="!record.ok" color="red">失效</a-tag>
              <a-tag v-else-if="record.throttled" color="orange">限流</a-tag>
              <a-tag v-else color="green">正常</a-tag>
            </template>
          </template>
        </a-table>
      </template>
      <a-spin v-else-if="loading && !allPoints" size="small" />
      <a-empty v-else :description="allPointsErr || '还没有添加账号。到「账号管理」里添加后，这里会显示每个账号的积分。'" />
    </a-card>

    <!-- 账号切换：下面所有区块都跟随这里选中的账号。
         原先只有一个小 radio 组，切了之后下方变化不明显，容易被读成「没切换成功」，
         所以改成大号分段控件 + 顶部大标题，并把选中行在总览表里同步高亮。 -->
    <a-card :bordered="false">
      <template #title>
        <span class="text-base font-medium">查看账号</span>
      </template>
      <template #extra>
        <span v-if="detailCached" class="text-xs text-slate-400">本次为缓存数据</span>
      </template>

      <a-radio-group
        v-model:value="selectedId"
        button-style="solid"
        size="large"
        class="flex flex-wrap gap-2"
      >
        <a-radio-button
          v-for="o in accountOptions"
          :key="o.key"
          :value="o.key"
          :disabled="!o.ok"
          class="acct-btn text-center"
        >
          {{ o.label }}
          <span v-if="!o.ok" class="text-xs opacity-70">（不可用）</span>
        </a-radio-button>
      </a-radio-group>

      <div class="text-xs text-slate-500 mt-2">
        切换账号不会重新请求——每个账号的完整明细已随列表一次性取回。点「刷新」才重新打上游。
      </div>
    </a-card>

    <!-- 当前账号大标题：切换后最先看到的反馈 -->
    <div
      v-if="current"
      class="acct-banner flex items-center justify-between flex-wrap gap-2"
    >
      <div class="flex items-center gap-3">
        <span class="text-xs text-slate-500">当前查看</span>
        <span class="text-xl font-semibold text-slate-800">{{ currentLabel }}</span>
        <a-tag v-if="selectedId === 'local'" color="blue">桌面凭证</a-tag>
        <a-tag v-else color="purple">网页凭证</a-tag>
      </div>
      <div class="text-sm text-slate-600">
        余额 <b class="text-base num">{{ fmt(current.left) }}</b>
        <span class="text-slate-400 ml-2 num">共 {{ fmt(current.total) }} · 已用 {{ fmt(current.used) }}</span>
      </div>
    </div>

    <!-- 每日奖励（2026-12-29 P47）：分享广场可自动；新手引导只领「已就绪」
         的奖励，偏好选择（人设/风格/称呼/技能包）是用户决定，网关不代做。 -->
    <a-card title="每日奖励（分享广场 / 新手引导）" :bordered="false">
      <a-alert type="info" show-icon class="mb-3">
        <template #message>分享广场可自动领取；新手引导只领「已就绪」的奖励</template>
        <template #description>
          <div>
            新手引导的开头是选择助手人设 / 风格 / 称呼 / 技能包——这是用户偏好，
            网关不会替你选（不伪造行为）。在客户端完成这些选择后（stage =
            start_task），这里才能一键领奖；更早的阶段会如实显示「需手动」。
          </div>
          <div class="text-slate-500">
            积分按领取前后 <span class="font-mono">totalPoints</span> 差额入账；
            差额测不到时显示「积分未知」而不是 0。额度已领过的当天重复点不会重复入账。
          </div>
        </template>
      </a-alert>
      <!-- 用普通 flex 容器而不是 a-space：按钮 + 说明 + 开关是一组常驻控件，
           块级 flex 的高度/换行不依赖 AntD Space 的排版实现。 -->
      <div class="flex flex-wrap items-center gap-2 mb-2">
        <a-button
          type="primary"
          :loading="rewardClaiming"
          :disabled="!canClaimCurrentRewards"
          @click="claimCurrentRewards"
        >
          领取当前账号
        </a-button>
        <a-button
          :loading="rewardClaimingAll"
          :disabled="!(allPoints?.accounts?.length)"
          @click="claimAllRewards"
        >
          一键领取全部账号
        </a-button>
        <span class="text-xs text-slate-500">随每日自动签到一起领取</span>
        <a-switch
          size="small"
          aria-label="随每日自动签到一起领取每日奖励"
          :checked="rewardAutoEnabled"
          :loading="rewardAutoSaving"
          :disabled="readonly"
          @change="toggleRewardAuto"
        />
      </div>
      <div v-if="rewardAutoEnabled && !rewardAutoScheduleOn" class="text-xs text-orange-700 mb-2">
        自动签到排程尚未开启——此开关要等排程开启后才会实际执行。
      </div>
      <div v-if="rewardMsg" class="text-xs mb-2" :class="rewardMsgFailed ? 'text-red-600' : 'text-slate-600'">
        {{ rewardMsg }}
      </div>
      <div class="text-xs text-slate-500">
        今日已入账：
        <template v-if="rewardRows.length">
          <a-tag v-for="(r, i) in rewardRows" :key="i" :color="r.kind === 'share' ? 'green' : 'purple'" class="mr-1">
            {{ r.account || `账号 ${r.account_id}` }} · {{ r.kind === 'share' ? '分享广场' : '新手引导' }}
            {{ r.points == null ? '积分未知' : `+${r.points}` }}
          </a-tag>
        </template>
        <span v-else>没有记录（本系统今日未领；在客户端里直接领的看不到）</span>
      </div>
    </a-card>

    <div v-if="!accountOptions.length" class="text-xs text-slate-500">
      <template v-if="allPointsErr">账号列表读取失败：{{ allPointsErr }}（可刷新重试）</template>
      <template v-else-if="loading">正在读取账号…</template>
      <template v-else>还没有添加网页账号。到「账号管理」里添加后，可与本地后端账号一起切换查看。</template>
    </div>

    <ErrorBanner v-if="currentError" type="warning" :message="`积分获取失败：${currentError}`" />

    <!-- 明细区按账号 key 化：切换时整块重新挂载并淡入，视觉上能确认「换了一份数据」 -->
    <div :key="selectedId" class="detail-block">

    <a-row :gutter="[16, 16]">
      <a-col :xs="12" :sm="12" :md="6">
        <StatCard title="可用余额" :value="current?.left ?? '—'"
          :precision="smartPrecision(current?.left)" :loading="loading && !current">
          共 {{ current ? fmt(current.total) : '—' }} · 已用 {{ current ? fmt(current.used) : '—' }}
        </StatCard>
      </a-col>
      <a-col :xs="12" :sm="12" :md="6">
        <StatCard title="额度包数量" :value="current ? (current.packages?.length ?? 0) : '—'"
          :loading="loading && !current">
          订阅 + 增量包
        </StatCard>
      </a-col>
      <a-col :xs="12" :sm="12" :md="6">
        <StatCard title="即将过期" :value="current ? (current.expiring?.length ?? 0) : '—'"
          :loading="loading && !current">
          <template v-if="current?.expiring?.length">
            最近 {{ dateText(current?.expiring?.[0]?.expire_at ?? null) }}
          </template>
          <span v-else>没有未用完且临期的额度</span>
        </StatCard>
      </a-col>
      <a-col :xs="12" :sm="12" :md="6">
        <StatCard title="已过期未用完" :value="current ? (current.expired_unused?.length ?? 0) : '—'"
          :loading="loading && !current">
          <template v-if="current?.expired_unused?.length">
            这部分额度已经用不上了
          </template>
          <span v-else>没有浪费的额度</span>
        </StatCard>
      </a-col>
    </a-row>

    <a-card title="按来源统计" :bordered="false">
      <a-alert
        type="info"
        show-icon
        class="mb-3"
        message="积分发放分「服务端自动发」与「可手动领取」两类"
        description="登录奖励（login_bonus）为服务端按天自动发放，成长计划奖励（growth_plan_*）由服务端按账号状态发放；签到（网页端 / PC 端）、分享广场每日奖励与新手引导奖励是可领取动作——入口在账号管理页与上方「每日奖励」卡。本表只汇总查询到的额度包，领取记录在操作流水里。"
      />
      <a-spin v-if="loading && !current" size="small" />
      <a-table
        v-else
        :size="tableSize()"
        :pagination="false"
        :data-source="current?.sources ?? []"
        :columns="sourceColumns"
        row-key="source"
        :scroll="{ x: 760 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'source'">
            <span class="font-mono text-xs">{{ record.source }}</span>
          </template>
          <template v-else-if="column.key === 'num'">
            <span class="num">{{ fmt(record.total) }}</span>
          </template>
          <template v-else-if="column.key === 'used'">
            <span class="num">{{ fmt(record.used) }}</span>
          </template>
          <template v-else-if="column.key === 'left'">
            <span class="font-medium num">{{ fmt(record.left) }}</span>
          </template>
          <template v-else-if="column.key === 'last'">
            <template v-if="record.last_at">
              {{ dateText(record.last_at) }}
              <a-tag :color="record.days_since_last === 0 ? 'green' : record.days_since_last > 3 ? 'orange' : 'default'" class="ml-1">
                {{ record.days_since_last === 0 ? '今天' : record.days_since_last + ' 天前' }}
              </a-tag>
            </template>
            <span v-else>—</span>
          </template>
        </template>
      </a-table>
    </a-card>

    <a-card title="每日发放与消耗" :bordered="false">
      <a-spin v-if="loading && !current" size="small" />
      <a-empty v-else-if="!current || !current.daily_grant?.length" :description="currentError || '没有发放记录'" />
      <!-- 发放与消耗同为「积分」量纲，所以能共图共用一张 Y 轴；
           先前手写的柱状图只画了发放，消耗藏在 title 里要悬停才看得到，
           而「发了多少、用了多少」恰恰是这张图要回答的。 -->
      <div v-else ref="grantChartEl" class="grant-chart" role="img" aria-label="每日积分发放与消耗对比图" />
    </a-card>

    <a-card title="逐笔发放记录" :bordered="false">
      <a-spin v-if="loading && !current" size="small" />
      <a-table
        v-else
        :size="tableSize()"
        :data-source="pkgRows"
        :columns="pkgColumns"
        row-key="rowKey"
        :pagination="{ pageSize: 15, size: 'small', showSizeChanger: false }"
        :scroll="{ x: 800 }"
        :sticky="{ offsetHeader: 58 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'source'">
            <span class="font-mono text-xs">{{ record.source || record.package_type || '—' }}</span>
          </template>
          <template v-else-if="column.key === 'granted'">
            {{ dateTimeText(record.granted_at) }}
          </template>
          <template v-else-if="column.key === 'expire'">
            {{ dateTimeText(record.expire_at) }}
          </template>
          <template v-else-if="column.key === 'total'">
            <span class="num">{{ fmt(record.total) }}</span>
          </template>
          <template v-else-if="column.key === 'used'">
            <span class="num">{{ fmt(record.used) }}</span>
          </template>
          <template v-else-if="column.key === 'left'">
            <a-tag :color="record.left > 0 ? 'green' : 'default'"><span class="num">{{ fmt(record.left) }}</span></a-tag>
          </template>
          <template v-else-if="column.key === 'status'">
            <a-tag :color="pkgStateColor(record)">{{ pkgStateText(record) }}</a-tag>
          </template>
        </template>
      </a-table>
    </a-card>
    </div>

    <!-- ============ 操作流水（签到 / 任务 / 抽奖 / 自动发放）============
         原来这是独立的「任务记录」页。并入积分明细的理由：这些动作**全都是
         积分的来源**，而本页其余区块（额度包、按来源、每日发放、逐笔发放）
         回答的是同一个问题——「积分从哪来、怎么没的」。拆成两页会让
         「查一笔积分的来历」要在两页之间来回跳。
         账号管理页保留的是**操作台**（增删账号、跑任务、开轮询），
         记录是结果，不该堆在操作台上。 -->
    <a-card title="操作流水" :bordered="false">
      <template #extra>
        <a-space wrap>
          <LabSelect label="操作类型" v-model:value="opType" size="small" style="width: 110px" :options="opTypeOptions" />
          <LabSelect label="操作账号" v-model:value="opAccount" size="small" style="width: 140px" :options="opAccountOptions" />
          <LabSelect label="操作天数" v-model:value="opDays" size="small" style="width: 100px" :options="opDayOptions" />
          <a-button size="small" class="ghost-btn" :loading="opLoading" @click="loadOps">刷新</a-button>
          <a-button
            v-if="ops?.rows?.length"
            size="small"
            class="ghost-btn"
            @click="exportOpsCsv"
          >
            导出明细 CSV
          </a-button>
        </a-space>
      </template>

      <!-- 按天聚合：一眼看出哪天做了什么。只标类型不显示次数——
           「哪天做过什么」是这张表要回答的，次数在下面明细里能数。 -->
      <a-alert v-if="opError" type="error" show-icon :message="opError" class="mb-2" />
      <a-spin v-else-if="!ops" size="small" />
      <!-- 空态只出一个：按天聚合与明细是同一份数据的两个视图，整段没有记录时
           两个空态（「还没有操作记录」+ 表格自带的「暂无数据」）会叠着渲染，
           看起来像出了两次故障。两张表一起进 v-else，空时整段只留一个空态 -->
      <!-- 空态三态：读取中（spinner）/ 读取失败（opError，见上方横幅）/
           筛选太窄 / 真没记录。原先「还没有操作记录」在筛选后无结果时也
           出现，读者会以为账本被清空了 -->
      <a-empty v-else-if="!ops.daily?.length"
        :description="(opType || opAccount != null) ? '当前筛选条件下没有操作记录——放宽类型 / 账号 / 天数再看' : '还没有操作记录'" />
      <template v-else>
      <a-table
        :size="tableSize()"
        :pagination="ops.daily.length > 20 ? { pageSize: 20, size: 'small', showSizeChanger: false } : false"
        :data-source="ops.daily"
        :columns="opDailyColumns"
        row-key="account_id"
        :sticky="{ offsetHeader: 58 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'name'">{{ record.account }}</template>
          <template v-else-if="column.key === 'days'">
            <div v-for="(acts, day) in record.days" :key="day" class="text-xs leading-5">
              <span class="text-slate-400">{{ day }}</span>
              <a-tag v-for="(_, t) in acts" :key="t" :color="opTypeColor(String(t))" class="ml-1">
                {{ opTypeText(String(t)) }}
              </a-tag>
            </div>
          </template>
        </template>
      </a-table>

      <a-table
        :size="tableSize()"
        :data-source="ops?.rows ?? []"
        :columns="opColumns"
        row-key="rowKey"
        :pagination="{ pageSize: 20, size: 'small', showSizeChanger: false }"
        :scroll="{ x: 640 }"
        :sticky="{ offsetHeader: 58 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'ts'">
            <!-- 自动发放显示真实发放时刻（服务端 00:00 发的），不是「我们查到的时刻」
                 ——否则会看起来像点签到才发的 -->
            <span class="text-xs">
              {{ dateTimeText(record.type === 'grant' && record.granted_at ? record.granted_at : record.ts) }}
            </span>
          </template>
          <template v-else-if="column.key === 'type'">
            <a-tag :color="opTypeColor(record.type)">{{ opTypeText(record.type) }}</a-tag>
          </template>
          <template v-else-if="column.key === 'account'">{{ record.account }}</template>
          <template v-else-if="column.key === 'detail'">
            <template v-if="record.type === 'checkin'">
              <!-- 双端签到（2026-12-29 P45）：活动记录显示两端两行，各自积分差额与失败原因 -->
              <template v-if="record.web || record.pc">
                <div v-if="record.web" class="flex items-center gap-1">
                  <span class="text-xs text-slate-400">网页端</span>
                  {{ opEndText(record.web.result) }}
                  <span v-if="record.web.points != null" class="num">+{{ record.web.points }}</span>
                  <span v-if="record.web.error" class="text-xs text-red-600">{{ record.web.error }}</span>
                </div>
                <div v-if="record.pc" class="flex items-center gap-1">
                  <span class="text-xs text-slate-400">PC 端</span>
                  {{ opEndText(record.pc.result) }}
                  <span v-if="record.pc.points != null" class="num">+{{ record.pc.points }}</span>
                  <span v-if="record.pc.error" class="text-xs text-red-600">{{ record.pc.error }}</span>
                </div>
                <a-tag v-if="!record.ok" color="red" class="ml-1">失败</a-tag>
              </template>
              <template v-else>
                {{ opCheckinText(record.result) }}
                <a-tag v-if="!record.ok" color="red" class="ml-1">失败</a-tag>
                <span v-if="record.error" class="text-xs text-red-600 ml-1">{{ record.error }}</span>
              </template>
            </template>
            <template v-else-if="record.type === 'reward'">
              {{ record.kind === 'share' ? '分享广场每日奖励' : '新手引导奖励' }}
              <a-tag color="purple" class="ml-1">已领取</a-tag>
              <!-- points_confirmed === false：上游确认了动作（stage 已完成），
                   但 totalPoints 差额不可测——显示「未知」，不写 +0 -->
              <span v-if="record.points_confirmed === false" class="text-xs text-orange-700 ml-1">
                积分差额未观测到
              </span>
              <span v-if="record.note" class="text-xs text-slate-400 ml-1">{{ record.note }}</span>
            </template>
            <template v-else-if="record.type === 'task'">
              {{ record.title }}
              <a-tag v-if="record.already" color="default" class="ml-1">已发放</a-tag>
              <a-tag v-if="!record.ok" color="red" class="ml-1">失败</a-tag>
              <span v-if="record.error" class="text-xs text-red-600 ml-1">{{ record.error }}</span>
              <div class="text-xs text-slate-400 mt-1">
                <span v-if="record.via === 'query-then-complete'">发消息+上报</span>
                <span v-else-if="record.via === 'complete-only'">仅上报</span>
                <span v-else-if="record.via === 'noop'">无事可做</span>
                <template v-if="record.ms != null">
                  <span class="mx-1">·</span>耗时 {{ fmtMs(record.ms) }}
                </template>
                <template v-if="record.expected_points">
                  <span class="mx-1">·</span>声明奖励 {{ record.expected_points }} 积分
                </template>
              </div>
            </template>
            <template v-else-if="record.type === 'draw'">
              <template v-if="record.prize">抽到 <span class="font-medium">{{ record.prize }}</span></template>
              <template v-else>抽了 {{ record.count || 1 }} 次</template>
            </template>
            <template v-else-if="record.type === 'grant'">
              登录奖励 <span class="font-medium num">+{{ record.points_delta }}</span>
              <a-tag color="blue" class="ml-1">自动</a-tag>
              <span class="text-xs text-slate-400 ml-1">{{ record.note }}</span>
            </template>
          </template>
          <template v-else-if="column.key === 'points'">
            <template v-if="record.points_delta !== null && record.points_delta !== undefined">
              <span class="num" :class="record.points_delta > 0 ? 'text-green-700' : 'text-slate-400'">
                余额 {{ record.points_delta > 0 ? '+' + record.points_delta : record.points_delta }}
                <span v-if="record.points_before !== null && record.points_after !== null" class="text-xs text-slate-400 num">
                  ({{ fmt(record.points_before) }} → {{ fmt(record.points_after) }})
                </span>
              </span>
            </template>
            <!-- 没有 delta 与「delta 为 0」是两回事：前者是没打发放接口（今日已签），
                 后者才是真发了但没增加。如实显示 —，不折成 0。 -->
            <span v-else class="text-slate-400">— <span class="text-xs">本次未发放</span></span>
          </template>
        </template>
      </a-table>
      </template>
    </a-card>
    </template>

    <!-- 签到详情：按月份/年份查看。千问办公没有签到体系，不渲染。 -->
    <!-- 签到详情：WorkBuddy 也接了（2026-11-08）。账本由 autocheckin/手动签到
         写入，上游不提供历史——note 里如实标注覆盖起点；国际版账号标「不支持」 -->
    <CheckinDetailCard v-if="!isQw" />

    <!-- 计费对账（跨通道）：qoder/traework 的逐模型实扣聚合，倍率漂移一页可见 -->
    <ReconcileCard />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { App } from '@/components/antd'
import type { ECharts } from '@/utils/chartInit'
import { ensureChart } from '@/utils/chartInit'
import ReconcileCard from '@/components/ReconcileCard.vue'
import PageHeader from '@/components/PageHeader.vue'
import StatCard from '@/components/StatCard.vue'
import EmptyState from '@/components/EmptyState.vue'
import ErrorBanner from '@/components/ErrorBanner.vue'
import LongErrorCell from '@/components/LongErrorCell.vue'
import CheckinDetailCard from '@/components/CheckinDetailCard.vue'
import client from '@/api/client'
import { smartPrecision } from '@/utils/statPrecision'
import { channelStore, isTraework, isQwenwork, isQoder, isWorkBuddy } from '@/stores/channel'
import { isAdmin } from '@/stores/auth'
import { regionParam, regionStore, isIntlRegion } from '@/stores/region'
import { traeworkApi } from '@/api/traework'
import type { TraeworkCreditRow, TraeworkStatus, TraeworkCreditRecord } from '@/api/traework'
import { qwenworkApi } from '@/api/qwenwork'
import type { QwCredits, QwCreditRecord } from '@/api/qwenwork'
import { qoderApi } from '@/api/qoder'
import type { QoderCreditRow, QoderCreditRecord } from '@/api/qoder'
import { workbuddyApi } from '@/api/workbuddy'
import type { WorkBuddyCreditRow, WorkBuddyBusy, WorkBuddyGrowth, WorkBuddyUsageOfficial, WorkBuddyWindowsResp } from '@/api/workbuddy'
import type { PointsData, PointsPackage, AllPointsData, AccountPoints } from '@/api/points'
import type { ActivityRecord, RecordsData } from '@/api/records'
import { SERIES, INK, TOOLTIP_BASE, axisStyle, compactNum, exactNum, barSeries } from '@/utils/chartTheme'
import { fmtDate, fmtMs, fmtQw, fmtNum, fmtInt, fmtTime, fmtClock } from '@/utils/format'
import { throttle } from '@/utils/debounce'
import { remainText } from '@/utils/remain'
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import LabSelect from '@/components/LabSelect.vue'
import { exportRowsCsv } from '@/utils/exportCsv'
import { errText, withActionHint } from '@/utils/errText'
import { rewardLine } from '@/utils/dailyRewards'

// message 走 App.useApp() 的上下文实例（App.vue 已包 <a-app>）
const { message } = App.useApp()

// 当前展示的账号统一成一份「明细视图」：本地后端与网页账号字段对齐后，
// 下面的统计卡 / 按来源 / 每日发放 / 逐笔四块都只读它，切换账号时整套跟着变。
interface PointsView2 {
  // 网页账号可能 ok:true 但余额是 null（上游没给 totalPoints/usedPoints）——
  // 未知就该显示 —，不能补 0 冒充「余额为零」
  left: number | null
  total: number | null
  used: number | null
  packages: PointsPackage[]
  expiring: PointsPackage[]
  expired_unused: PointsPackage[]
  sources: any[]
  daily_grant: any[]
}

const data = ref<PointsData | null>(null)
const allPoints = ref<AllPointsData | null>(null)
// /web-accounts/points-all 失败时 allPoints 保持 null，与「还没配网页账号」同形
const allPointsErr = ref('')
const loading = ref(false)
const error = ref('')
const selectedId = ref<string>('local')

// TRAE Work 的额度：单一 credits，按账号独立，靠签到领取。
// 与千问的「三个积分池」是两套账，不合并显示。
const isTw = computed(() => isTraework())
const twStatus = ref<TraeworkStatus | null>(null)
const twRows = ref<TraeworkCreditRow[]>([])
/** TRAE 额度查询失败原因：空态要据此报「查询失败」而不是「还没有账号」 */
const twCreditErr = ref('')

// 数值列排序：积分表里「谁花得多/谁剩得少」是高频问题，原来只能肉眼看
const numSorter = (key: string) => (a: any, b: any) => (a[key] ?? 0) - (b[key] ?? 0)

const twColumns = [
  { title: '账号', key: 'name', width: '16%' },
  // 数值列可排序：TRAE 的账是单一 credits，「谁剩得多/谁花得多」是高频问题
  { title: '剩余额度', key: 'remain', width: '12%', sorter: numSorter('remain') },
  { title: '额度上限', key: 'limit', width: '12%', sorter: numSorter('limit') },
  { title: '已消耗', key: 'consumed', width: '12%', sorter: numSorter('consumed') },
  { title: '签到可得', key: 'checkinCredits', width: '12%', sorter: numSorter('checkinCredits') },
  { title: '今日签到', key: 'checkin', width: '10%' },
  { title: '上次签到', key: 'last', width: '14%' },
  // 错误列必须有宽度：其余列占满后它被挤到 2%，长文案一字一行竖排、
  // 行高被撑到两百像素（国际版「没有签到接口」的提示整柱竖排，实测截图）
  { title: '错误', key: 'err', width: '12%' },
]

const twRecordColumns = [
  { title: '时间', key: 'ts', width: '18%' },
  { title: '模型', key: 'model', width: '15%' },
  { title: '消耗', key: 'cost', width: '17%' },
  { title: '缓存', key: 'cache', width: '13%' },
  { title: '耗时', key: 'ms', width: '10%' },
  { title: '请求后剩余', key: 'remain', width: '14%' },
  { title: '账号', key: 'account', width: '13%' },
]

const twRecords = ref<TraeworkCreditRecord[]>([])
const twWindow = ref({ cost: 0, requests: 0, exact: 0 })

// TRAE 的账与千问不同：单一 credits，数值是「次」不是积分小数。
// 统一走共享的 fmtNum(2)（千分位 + 2 位小数，空值 '—'），不再各写一份 toFixed——
// 后者没有千分位，大数时与全站其它数字列对不上。
const fmtTw = (n: number | null) => (n == null ? '—' : fmtNum(n, 2))

// 缓存计数整数显示（token 数）；null/undefined 显示 0 占位由模板的缺省分支兜
const fmtTwCache = (n: number | null | undefined) => (n == null ? '0' : fmtInt(n))

// 合计只对**取到值**的账号求和：把 null 当 0 会让「一个账号取不到」
// 表现成「总额度变少了」，而真相是没测到。区域视图下整页只有当前区域的账号
const twTotals = computed(() => {
  let remain = 0
  let limit = 0
  let checked = 0
  let anyRemain = false
  let anyLimit = false
  for (const r of twRows.value) {
    if (r.remain != null) { remain += r.remain; anyRemain = true }
    if (r.limit != null) { limit += r.limit; anyLimit = true }
    if (r.checkedIn) checked++
  }
  return {
    remain: anyRemain ? remain : null,
    limit: anyLimit ? limit : null,
    checked,
  }
})

// 竞态守卫：切通道/区域时两组并发在途，慢的旧响应晚到会把 rows/loading
// 覆盖成旧通道数据。所有分支共用同一个序号：任何新触发都让旧响应作废。
let ptsSeq = 0
// 操作流水用自己的序号：它与主 load() 拉的是不同接口、渲染的是不同区块，
// 不该共用 ptsSeq。共用时 onMounted 里 load()→loadOps() 连续调用会把序号
// 抬高，主 load() 的 points-all 响应回来后被判成「旧通道」作废——表现为
// points-all 200 且数据正确，页面却永远停在「加载中…」、账号列表空。
let opSeq = 0

async function loadTw() {
  const seq = ++ptsSeq
  loading.value = true
  try {
    const r = regionParam() as 'cn' | 'intl' | undefined
    const [s, c] = await Promise.all([
      traeworkApi.status(r).catch((e: any) => ({
        data: { ready: false, error: errText(e, '读取失败'), accounts: 0, mode: 'multi', modeNote: '', rows: [] },
      })),
      traeworkApi.credits(r).catch((e: any) => ({
        data: { count: 0, rows: [], error: errText(e, '额度查询失败') },
      })),
    ])
    if (seq !== ptsSeq) return // 旧通道的慢响应，作废
    twStatus.value = s.data as TraeworkStatus
    twRows.value = c.data.rows || []
    // 额度单独失败时把原因记下来：空态不这样就会被读成「还没有 TRAE 账号」，
    // 而实际是额度这个端点没取到
    twCreditErr.value = (c.data as any)?.error || ''
    // 逐笔明细单独拉：额度表与明细是两个端点，一个失败不该拖垮另一个
    let recErr = ''
    const rec = await traeworkApi.creditRecords(200, r)
      .catch((e: any) => { recErr = errText(e, '逐笔明细读取失败'); return { data: { rows: [], window: { cost: 0, requests: 0, exact: 0 } } } })
    if (seq !== ptsSeq) return // 第二个 await 后同样要判，否则旧区域明细覆盖新区域
    twRecordErr.value = recErr
    twRecords.value = rec.data.rows || []
    twWindow.value = rec.data.window || { cost: 0, requests: 0, exact: 0 }
  } finally {
    // 序号守卫：旧通道的慢响应已在上面 return，不能顺带把新请求的 spinner 关掉
    if (seq === ptsSeq) loading.value = false
  }
}

// ---- Qoder 积分（两份额度 + 逐笔消耗，与 TRAE / 千问都是各自的账）----
const isQd = computed(() => isQoder())
const qdRows = ref<QoderCreditRow[]>([])
const qdError = ref('')
/** 首次加载完成前，空态显示「正在读取」而不是「还没有账号」——
    加载窗口里的「还没有」会被读成「确认没有」 */
const qdLoaded = ref(false)
const qdRecords = ref<QoderCreditRecord[]>([])
const twRecordErr = ref('')
const qdRecordErr = ref('')
const qwRecordErr = ref('')
const qdWindow = ref({ cost: 0, requests: 0, exact: 0 })
/** 账本起点。本功能上线前的请求没有逐笔记录，必须标出来 */
const qdSince = ref<number | null>(null)
// 已消耗（上游累积真值）。两份额度**分开合计**——与剩余额同口径，不相加。
// 取不到（查询失败）的账号不计入，返回 null，不补 0。
const qdUsed = computed(() => {
  let addOn: number | null = null
  let user: number | null = null
  for (const r of qdRows.value) {
    if (r.addOnQuota) addOn = (addOn || 0) + r.addOnQuota.used
    if (r.userQuota) user = (user || 0) + r.userQuota.used
  }
  return { addOn, user }
})
// 两池都为 null 的账号 = 额度未知（上游查询失败），合计只覆盖已知账号，
// 卡片与说明里必须标出未知个数，避免把部分和当成全量
const qdUnknown = computed(() =>
  qdRows.value.filter((r) => !r.addOnQuota && !r.userQuota).length)

/** 7 天内到期的批次（推算剩余口径，先领先扣；estimated=false = 领取额降级） */
const qdExpiring = ref<{ count: number; amount: number; estimated?: boolean }>({ count: 0, amount: 0 })
// 本周期扣费（P1-10）。null = 后端没给 period 字段（老版本）
const qdPeriod = ref<{ bounded: boolean; cost: number; billedRequests: number; avgPerBilledRequest: number | null } | null>(null)

// ---- 用量分析（P2-17）：reqlog ⨝ credits，按账号归因 + 积分密度 ----
const qdUsage = ref<import('@/api/qoder').QoderUsageBucket extends never ? never : any | null>(null)
const qdUsageLoading = ref(false)
const qdUsageErr = ref('')
const qdUsageDays = 30
const qdUsageAccountColumns = [
  { title: '账号', key: 'name' },
  { title: '请求', dataIndex: 'requests', width: 80 },
  { title: 'Token', key: 'tokens', width: 120 },
  { title: 'credits', key: 'credits', width: 110 },
  { title: '积分/1M', key: 'per1M', width: 110 },
  { title: 'tok/s', key: 'tokps', width: 90 },
]
const qdUsageModelColumns = [
  { title: '模型', dataIndex: 'key' },
  { title: '请求', dataIndex: 'requests', width: 80 },
  { title: 'Token', key: 'tokens', width: 120 },
  { title: 'credits', key: 'credits', width: 110 },
  { title: '积分/1M', key: 'per1M', width: 110 },
]
/** 全窗口的积分密度（credits ÷ totalTokens × 1M），null = 没有可折算的请求 */
const qdDensityPer1M = computed(() => {
  if (!qdUsage.value) return null
  const t = qdUsage.value.totals
  if (!t.totalTokens || !t.credits) return null
  return Math.round((t.credits / t.totalTokens) * 1000000 * 10000) / 10000
})
const qdUsagePeriodBounded = computed(() => qdUsage.value?.period?.bounded)

// 区域相关的子卡各自有 loading，切区域后旧响应不能再写新卡。
// 每张卡用独立序号（同一张卡可能被多次手动刷新，互不干扰）
const subCardSeq: Record<string, number> = {}
const nextSubSeq = (key: string) => (subCardSeq[key] = (subCardSeq[key] || 0) + 1)

async function loadQdUsage() {
  const seq = nextSubSeq('qdUsage')
  qdUsageLoading.value = true
  try {
    const reg = regionParam() as 'cn' | 'intl' | undefined
    const r = await qoderApi.usage(qdUsageDays, reg)
    if (seq === subCardSeq.qdUsage) { qdUsage.value = r.data; qdUsageErr.value = '' }
  } catch (e: any) {
    // 读不到不挡本页其它卡，但本卡不能把失败说成「还没有请求」——记错误态
    if (seq === subCardSeq.qdUsage) qdUsageErr.value = errText(e, '用量读取失败')
  }
  finally { if (seq === subCardSeq.qdUsage) qdUsageLoading.value = false }
}

// 占用百分比：上游 percentage 是 0~1 的小数；拿不到时显示 —，不编 0
const pctWidth = (p: number | null) => {
  const v = p == null ? 0 : (p > 1 ? p : p * 100)
  return `${Math.max(0, Math.min(100, v))}%`
}
const pctText = (p: number | null) => (p == null ? '—' : `${((p > 1 ? p : p * 100)).toFixed(0)}%`)
const usedClass = (p: number | null) => {
  const v = p == null ? 0 : (p > 1 ? p : p * 100)
  if (v >= 80) return 'used-high'
  if (v >= 50) return 'used-mid'
  return 'used-low'
}

// 两份额度**分开合计**，不合并。取不到的账号不计入（与 TRAE 同口径）
const qdTotals = computed(() => {
  let addOn: number | null = null
  let user: number | null = null
  let left: number | null = null
  let checked = 0
  let pending = 0
  for (const r of qdRows.value) {
    if (r.addOnQuota) { addOn = (addOn || 0) + r.addOnQuota.remaining; left = (left || 0) + r.addOnQuota.remaining }
    if (r.userQuota) { user = (user || 0) + r.userQuota.remaining; left = (left || 0) + r.userQuota.remaining }
    // 只数明确 true 的——查不出的（null）不计入，否则「已签 2/2」会把
    // 查不出的也当成已签，比不显示更糟
    if (r.checkedIn === true) checked++
    if (r.checkinPending) pending++
  }
  return { addOn, user, left, checked, pending }
})

const qdColumns = [
  { title: '账号', key: 'name', width: '18%' },
  { title: '已消耗（上游真值）', key: 'used', width: '26%', sorter: numSorter('used') },
  { title: '剩余（签到）', key: 'addOn', width: '12%', sorter: numSorter('addOn') },
  { title: '剩余（订阅）', key: 'user', width: '12%', sorter: numSorter('user') },
  { title: '今日签到', key: 'checkin', width: '12%' },
  { title: '状态', key: 'err' },
]

const qdRecordColumns = [
  { title: '时间', key: 'ts', width: '24%' },
  { title: '模型', key: 'model', width: '20%' },
  { title: '消耗', key: 'cost', width: '18%' },
  { title: '耗时', key: 'ms', width: '13%' },
  { title: '账号', key: 'account', width: '25%' },
]

async function loadQd() {
  const seq = ++ptsSeq
  loading.value = true
  // 每轮先清上一轮的逐笔明细错误：否则一次失败后即使后续成功，空态仍挂着旧错误文案
  qdRecordErr.value = ''
  try {
    const r = regionParam() as 'cn' | 'intl' | undefined
    const [c, rec] = await Promise.all([
      qoderApi.credits(r).catch((e: any) => ({
        data: {
          count: 0,
          rows: [] as QoderCreditRow[],
          summary: { total: 0, valid: 0, unknown: 0, checkedIn: 0, addOnTotal: 0, userTotal: 0, exceeded: 0, expiringCount: 0, expiringAmount: 0, expiringEstimated: false, expiringGrantedAmount: 0 },
          note: '',
          // 失败必须带原因：空 rows + 空 error 会被空态说成「还没有 Qoder 账号」
          error: errText(e, '额度查询失败'),
        },
      })),
      qoderApi.creditRecords(200, r).catch((e: any) => {
        if (seq === ptsSeq) qdRecordErr.value = errText(e, '逐笔明细读取失败')
        return {
          data: { rows: [] as QoderCreditRecord[], window: { cost: 0, requests: 0, exact: 0 }, since: null, recorded: 0 },
        }
      }),
    ])
    if (seq !== ptsSeq) return // 旧通道的慢响应，作废
    qdRows.value = c.data.rows || []
    qdExpiring.value = {
      count: c.data.summary?.expiringCount || 0,
      amount: c.data.summary?.expiringAmount || 0,
      estimated: c.data.summary?.expiringEstimated,
    }
    qdPeriod.value = (c.data.summary as any)?.period || null
    // 用量分析与主数据并行拉（读不到不挡其它卡）
    loadQdUsage()
    qdRecords.value = rec.data.rows || []
    qdWindow.value = rec.data.window || { cost: 0, requests: 0, exact: 0 }
    qdSince.value = rec.data.since ?? null
    // 额度接口 200 + {error} 也算失败：不能把空表读成「没有账号」
    qdError.value = (c.data as any)?.error || ''
    qdLoaded.value = true
  } catch (e: any) {
    if (seq !== ptsSeq) return // 旧通道的慢响应失败，不能写新视图的错误态
    qdRows.value = []
    qdRecords.value = []
    qdRecordErr.value = errText(e, '读取 Qoder 积分失败')
    qdError.value = qdRecordErr.value
    qdLoaded.value = true
  } finally {
    // 序号守卫：旧通道的慢响应已在上面 return，不能顺带把新请求的 spinner 关掉
    if (seq === ptsSeq) loading.value = false
  }
}

// ---- WorkBuddy 额度（套餐包台账；无逐笔消耗——公测口径 usage.credit=0）----
const isWb = computed(() => isWorkBuddy())
const wbRows = ref<WorkBuddyCreditRow[]>([])
const wbError = ref('')
const wbLoaded = ref(false)
/** FEFO 快照新鲜度（后端 expiring.info()；at=null = 还没有快照） */
const wbFefo = ref<{ at: number | null; fresh: boolean; accounts: number; windowDays: number } | null>(null)

/** 单账号 7 天内到期的套餐包剩余合计（已用完的包不计入——到期不构成损失） */
/**
 * 7 天内到期的积分合计（精确口径：`remainPrecise` 是浮点，整数 `remain` 是 floor）。
 *
 * **必须 round**：表格里直接插值会渲染成 `1569.420000000061`——浮点累加的
 * 经典表现。截图当场看到才发现（`toLocaleString` 修的是账号页那一处，
 * 这里是另一处渲染路径）。留两位小数即可，精确口径本身不需要更多精度：
 * 上游给的 `…Precise` 就叫两位小数。
 */
function wbRowExpiring(r: WorkBuddyCreditRow): number {
  const now = Date.now()
  let sum = 0
  for (const p of r.packages || []) {
    if (p.renewable) continue // 月度刷新池：到期是刷新点不是作废点
    if (p.expireAt && p.expireAt > now && p.expireAt <= now + 7 * 86400000 && p.remain > 0) {
      sum += p.remainPrecise != null ? p.remainPrecise : p.remain
    }
  }
  // 没有临期包时返回 0（模板用 `> 0` 判断），不要 round 成 -0
  return sum > 0 ? Math.round(sum * 100) / 100 : 0
}

/** 单个包是否临期（7 天窗口，与 FEFO 选号展示同口径） */
function packSoon(p: WorkBuddyCreditRow['packages'][number]): boolean {
  if (p.renewable) return false // 月度刷新池，到期不构成损失（与仪表盘同判据）
  const now = Date.now()
  return !!(p.expireAt && p.expireAt > now && p.expireAt <= now + 7 * 86400000 && p.remain > 0)
}

// 全部账号的临期合计。取不到余额的账号无法判断临期，不计入——不编 0
const wbExpiring = computed(() => {
  let amount = 0
  let count = 0
  for (const r of wbRows.value) {
    for (const p of r.packages || []) {
      if (packSoon(p)) {
        amount += p.remainPrecise != null ? p.remainPrecise : p.remain
        count++
      }
    }
  }
  // 浮点累加会得到 1569.4200000000001 这种值。`a-statistic` 的 precision 只在
  // 值非整数时才生效，而 1569.4200000000001 确实「非整数」——precision=2 能显示
  // 成 1,569.42，但同一份数据在别的渲染点（表格里）没有 precision，就露馅了。
  // 统一在这里 round 到两位，两处渲染都干净。
  return { amount: amount > 0 ? Math.round(amount * 100) / 100 : 0, count }
})

// 合计优先精确口径（totalPrecise）；任一账号 total 缺失时仍合计已知部分，
// 「额度未知」数量单独报——不因一个账号失败把整块显示成 —
const wbTotals = computed(() => {
  let remain: number | null = null
  let checked = 0
  let unknown = 0
  for (const r of wbRows.value) {
    if (r.total != null) remain = (remain || 0) + (r.totalPrecise != null ? r.totalPrecise : r.total)
    else unknown++
    if (r.checkedIn === true) checked++
  }
  return { remain, checked, unknown }
})

const wbColumns = [
  { title: '账号', key: 'name', width: '22%' },
  { title: '套餐剩余', key: 'remain', width: '16%', sorter: numSorter('remain') },
  { title: '今日签到', key: 'checkin', width: '13%' },
  { title: '7 天内到期', key: 'expiring', width: '15%' },
  { title: '状态', key: 'err' },
]

async function loadWb(uids?: number[]) {
  const seq = ++ptsSeq
  loading.value = true
  try {
    const r = regionParam() as 'cn' | 'intl' | undefined
    const { data } = await workbuddyApi.credits(r, uids)
    // 序号守卫必须在**所有写库分支之前**：原来只写在点名补刷分支，
    // 快速切通道/区域时，旧区域的全量响应会把新区域的行整表覆盖（串账）
    if (seq !== ptsSeq) return
    if (uids && uids.length) {
      // 点名补刷（P0-3）：只替换被点名的行，其余行保留当前显示值——接口只
      // 返回被刷新的账号，整表覆盖会让「没点名的行」凭空消失。
      const byId = new Map((data.rows || []).map((x) => [x.id, x]))
      wbRows.value = wbRows.value.map((row) => byId.get(row.id) || row)
      const missed = uids.filter((id) => !byId.has(id))
      if (missed.length) wbMissingHint.value = `${missed.length} 个账号未返回结果（可能已停用或被删除）`
      else wbMissingHint.value = ''
    } else {
      wbRows.value = data.rows || []
      wbMissingHint.value = ''
    }
    wbFefo.value = data.fefo || null
    // 后端可能 200 + {error}（账号库读不到 / 全部查询失败）：保留原因，
    // 空表时让空态说「读取失败」而不是「还没有账号」
    wbError.value = (data as any).error || ''
    wbLoaded.value = true
  } catch (e: any) {
    if (seq !== ptsSeq) return
    if (!uids || !uids.length) wbRows.value = []
    wbFefo.value = uids && uids.length ? wbFefo.value : null
    wbError.value = errText(e, '读取 WorkBuddy 额度失败')
    wbLoaded.value = true
  } finally {
    if (seq === ptsSeq) loading.value = false
  }
}

/**
 * 只点名「额度为 null 或查询报错」的账号补刷（P0-3，hub Unreleased）。
 *
 * 为什么需要：每号一次刷新要打三个上游端点（签到状态 + 额度 + 按 TTL 的档位），
 * 账号一多既慢又更容易被风控注意到。进页面时已经全量刷过一次，这里只补失败
 * 的那几个。**没有可补的号就不发请求**（按钮同时 disabled）。
 */
const wbRefreshing = ref(false)
const wbMissingHint = ref('')

// 成长状态与模型繁忙度（2026-11-08 融合批）：积分页只放「一眼看健康」的只读信号。
// 都是按需触发（各打 5 个 / 1 个上游端点），**不进轮询**——与账号页同口径。
const wbGrowth = ref<WorkBuddyGrowth | null>(null)
const wbGrowthLoading = ref(false)
const wbBusy = ref<WorkBuddyBusy | null>(null)
const wbBusyLoading = ref(false)
// 6004 模型额度窗口（批次十）：读 /windows、探 /windows/run（真实计费按钮）
const wbWindows = ref<WorkBuddyWindowsResp | null>(null)
const wbWindowsLoading = ref(false)
// 「已到点 N」原先在模板里 .filter(...).length：窗口表虽不长，但每次
// 重渲染（自动刷新、主题切换、切页）都新建一遍数组。收敛成 computed。
const wbDueCount = computed(() => wbWindows.value?.windows.filter((w) => w.due).length ?? 0)
const wbProbeRunning = ref(false)
const wbProbeNote = ref('')
// 窗口探针逐条结果：sent 计数把限流/失败也算进去，必须逐条展示
const wbProbeResults = ref<Array<{ label: string; detail: string; ok: boolean }>>([])
const wbWindowColumns = [
  { title: '账号', dataIndex: 'accountId', key: 'accountId', width: 70 },
  { title: '区域', dataIndex: 'region', width: 70 },
  { title: '模型', dataIndex: 'model' },
  { title: '尝试次数', dataIndex: 'attempts', width: 90 },
  { title: '重置时刻', key: 'resetAt', width: 230 },
  // 上游 6004 的 detail 是一整段 JSON，不设宽会撑宽整表；全文走 title tooltip
  { title: '登记详情', key: 'detail', width: 220 },
]
// 官方逐请求用量账本（P1-6）：与网关侧账本并列的官方那本（含客户端直连消耗）
const wbUsageOfficial = ref<WorkBuddyUsageOfficial | null>(null)
const wbUsageOfficialLoading = ref(false)
const wbUsageOfficialHours = ref(72)

async function loadWbUsageOfficial() {
  const seq = nextSubSeq('wbUsageOfficial')
  wbUsageOfficialLoading.value = true
  try {
    const r = regionParam() as 'cn' | 'intl' | undefined
    const { data } = await workbuddyApi.usageOfficial({ hours: wbUsageOfficialHours.value, region: r })
    if (seq !== subCardSeq.wbUsageOfficial) return
    // 后端「没有可拉取账号」是 HTTP 200 + { ok:false, error }，不带 errors 数组。
    // 直接赋值会让模板的 errors.map 崩在 undefined 上——归一化成与 catch 同形状。
    if (data && data.ok === false && !Array.isArray(data.errors)) {
      wbUsageOfficial.value = {
        ok: false,
        window_hours: wbUsageOfficialHours.value,
        start: '', end: '',
        totals: { requests: 0, credits: 0, creditsUnknown: 0, accounts: 0, active: 0, truncated: false },
        by_account: [], by_model: [], series: [],
        errors: [{ id: 0, name: '', error: (data as any).error || '没有可拉取账号' }],
      }
      return
    }
    wbUsageOfficial.value = data
  } catch (e: any) {
    if (seq !== subCardSeq.wbUsageOfficial) return
    wbUsageOfficial.value = {
      ok: false,
      window_hours: wbUsageOfficialHours.value,
      start: '', end: '',
      totals: { requests: 0, credits: 0, creditsUnknown: 0, accounts: 0, active: 0, truncated: false },
      by_account: [], by_model: [], series: [],
      errors: [{ id: 0, name: '', error: errText(e, '拉取失败') }],
    }
  } finally {
    if (seq === subCardSeq.wbUsageOfficial) wbUsageOfficialLoading.value = false
  }
}

async function loadWbGrowth() {
  const seq = nextSubSeq('WbGrowth')
  wbGrowthLoading.value = true
  try {
    const r = regionParam() as 'cn' | 'intl' | undefined
    const { data } = await workbuddyApi.growth({ region: r })
    if (seq !== subCardSeq.WbGrowth) return
    wbGrowth.value = data
  } catch (e: any) {
    if (seq !== subCardSeq.WbGrowth) return
    wbGrowth.value = {
      ok: false, region: 'cn', streak: null, heatmap: null, tasks: null,
      energy: null, buddyQuota: null, errors: {},
      error: errText(e, '查询失败'), note: '', at: Date.now(),
    }
  } finally {
    if (seq === subCardSeq.WbGrowth) wbGrowthLoading.value = false
  }
}

async function loadWbBusy() {
  const seq = nextSubSeq('WbBusy')
  wbBusyLoading.value = true
  try {
    const r = regionParam() as 'cn' | 'intl' | undefined
    const { data } = await workbuddyApi.busy({ region: r })
    if (seq !== subCardSeq.WbBusy) return
    wbBusy.value = data
  } catch (e: any) {
    if (seq !== subCardSeq.WbBusy) return
    wbBusy.value = {
      ok: false, region: 'cn', models: [], levels: {}, crowded: [],
      unsupported: false, guardEnabled: false,
      error: errText(e, '探测失败'), note: '', at: Date.now(),
    }
  } finally {
    if (seq === subCardSeq.WbBusy) wbBusyLoading.value = false
  }
}

async function loadWbWindows() {
  const seq = nextSubSeq('WbWindows')
  wbWindowsLoading.value = true
  try {
    const { data } = await workbuddyApi.windows()
    if (seq !== subCardSeq.WbWindows) return
    // 行键：后端窗口记录没有 rowKey 字段，表格原来 row-key="rowKey" 全为 undefined；
    // 用 (账号, 模型, 区域, 序号) 稳定拼一个，避免表格复用错行。
    wbWindows.value = {
      ...data,
      windows: (data.windows || []).map((w, i) => ({ ...w, rowKey: `${w.accountId}-${w.model}-${w.region}-${i}` })),
    }
  } catch (e: any) {
    if (seq !== subCardSeq.WbWindows) return
    wbWindows.value = {
      ok: false, enabled: false, next_due_in_ms: null, windows: [],
      error: errText(e, '读取失败'),
    }
  } finally {
    if (seq === subCardSeq.WbWindows) wbWindowsLoading.value = false
  }
}

async function runWbWindowProbe() {
  if (!isAdmin.value || wbProbeRunning.value) return
  wbProbeRunning.value = true
  wbProbeNote.value = ''
  try {
    const { data } = await workbuddyApi.runWindowsProbe()
    if (!data.ok) {
      const err = data.error || '探针失败'
      wbProbeNote.value = err
      message.error(err)
      return
    }
    const results = data.results || []
    // sent 把限流 / 探针错误也算进去了（后端 action !== dropped 就 +1）：
    // 只看 sent 会把「2 个窗口都失败」播报成「已探 2 个窗口」的假成功
    const opened = results.filter((r: any) => r.opened).length
    const limited = results.filter((r: any) => r.limited).length
    const failed = results.filter((r: any) => !r.opened && !r.limited).length
    const note = results.length
      ? `窗口探针：成功钉住 ${opened} · 限流重排 ${limited} · 失败 ${failed}${data.not_due ? ` · 未到点 ${data.not_due}` : ''}`
      : (data.note || '没有到点的窗口')
    wbProbeNote.value = note
    wbProbeResults.value = results.map((r: any) => ({
      label: `账号 ${r.accountId} · ${r.model}`,
      detail: r.detail || (r.opened ? '已钉住窗口' : r.limited ? '被限流，已重排' : '探针未成功'),
      ok: !!r.opened,
    }))
    // 探针是真实计费请求，结果必须有持久展示（toast 一消就没了）
    if (failed || limited) message.warning(note)
    else message.success(note)
    // 探完重读窗口表：resetAt 已被探针更新
    await loadWbWindows()
  } catch (e: any) {
    const err = errText(e, '探针失败')
    wbProbeNote.value = err
    message.error(err)
  } finally {
    wbProbeRunning.value = false
  }
}
const wbNeedRefresh = computed(() =>
  wbRows.value.filter((r) => r.total == null || !!r.error).map((r) => r.id))
async function refreshWbMissing() {
  const ids = wbNeedRefresh.value
  if (!ids.length) return
  // 全量加载在途时不要发部分刷新：两者共用 ptsSeq，部分请求会让全量
  // 结果作废，而 ids 还来自上一区域的行 → 新区域视图被旧行占住
  if (loading.value) return
  wbRefreshing.value = true
  try {
    await loadWb(ids)
    // 补刷失败时 wbError 只在空列表时渲染，有行时界面毫无变化——
    // 会被读成「点了没反应」，这里补一条明确失败反馈
    if (wbError.value) message.error(wbError.value || '补刷失败')
  } catch (e: any) {
    message.error(errText(e, '补刷失败'))
  } finally {
    wbRefreshing.value = false
  }
}

// ---- 千问办公积分（与搭子、TRAE 都是两套账）----
const isQw = computed(() => isQwenwork())
const qwCredits = ref<QwCredits | null>(null)
const qwRecords = ref<QwCreditRecord[]>([])
const qwWindow = ref({ total: 0, requests: 0 })

// 千问逐笔消耗的列。不再有「扣费池 / 免费 / 付费」三列：上游已停发
// 每日免费额度，新记录恒为 free=0、pool=paid，那三列只会显示一排零。
const qwRecordColumns = [
  { title: '时间', key: 'ts', width: '23%' },
  { title: '模型', key: 'model', width: '18%' },
  { title: '消耗', key: 'total', width: '18%' },
  { title: '请求后余额', key: 'balance', width: '25%' },
  { title: '账号', key: 'account', width: '16%' },
]

// ---- 操作流水（签到 / 任务 / 抽奖 / 自动发放）----
// 原来是一个独立的「任务记录」页，并入本页的理由见模板里的注释。
// 数据是搭子网页端（dumate.baidu.com）的，与千问/TRAE 无关，所以只在搭子分支渲染。
const ops = ref<RecordsData | null>(null)
const opLoading = ref(false)
// 拉取失败与「确实没有记录」必须分开：前者是故障，后者是正常空态。
// 折成一个空态等于把一次失败断言成「确实没签到过」。
const opError = ref('')
const opType = ref('')
const opAccount = ref<number | null>(null)
const opDays = ref(30)

const opTypeOptions = [
  { label: '全部类型', value: '' },
  { label: '签到', value: 'checkin' },
  { label: '任务', value: 'task' },
  { label: '抽奖', value: 'draw' },
  { label: '每日奖励', value: 'reward' },
  { label: '自动发放', value: 'grant' },
]
const opDayOptions = [
  { label: '近 7 天', value: 7 },
  { label: '近 30 天', value: 30 },
  { label: '近 90 天', value: 90 },
  // 「全部」出口：后端 days 上限 180（Math.min(180, …)），传 0 会被夹到 1 天——
  // 所以「全部」实际是请求上限，不是无限（账本本身也只保留滚动窗口）
  { label: '全部（近 180 天）', value: 180 },
]
const opAccountOptions = ref<Array<{ label: string; value: number | null }>>([
  { label: '全部账号', value: null },
])
const opDailyColumns = [
  { title: '账号', key: 'name', width: '20%' },
  { title: '按天', key: 'days' },
]
const opColumns = [
  { title: '时间', key: 'ts', width: '16%' },
  { title: '类型', key: 'type', width: '9%' },
  { title: '账号', key: 'account', width: '14%' },
  { title: '结果', key: 'detail' },
  { title: '积分', key: 'points', width: '19%' },
]

// ---- 每日奖励（2026-12-29 P47）----
// 分享广场（纯领取）+ 新手引导（只领 start_task 阶段）。账本只覆盖本系统
// 成功领到的；客户端里直接领过的在这页看不到，文案里必须说清楚。
// viewer 只读：服务端对写操作一律 403，按钮/开关要藏或禁用
const readonly = computed(() => !isAdmin.value)
const rewardRows = ref<Array<{ account_id: number; account: string; kind: 'share' | 'newbie'; points: number | null }>>([])
const rewardClaiming = ref(false)
const rewardClaimingAll = ref(false)
const rewardAutoEnabled = ref(false)
const rewardAutoScheduleOn = ref(false)
const rewardAutoSaving = ref(false)
const rewardMsg = ref('')
const rewardMsgFailed = ref(false)
const canClaimCurrentRewards = computed(() => selectedId.value !== 'local' && !!current.value)

async function loadRewards() {
  try {
    const { data } = await client.get('/web-accounts/rewards')
    rewardRows.value = data.rows || []
  } catch (e) {
    // 只读账本失败不影响这页其它区块；不弹 toast（进页即可见，别刷屏）
    rewardRows.value = []
  }
  try {
    const { data } = await client.get('/auto-checkin')
    rewardAutoEnabled.value = !!data.rewards
    rewardAutoScheduleOn.value = !!data.enabled
  } catch (e) {
    // 排程读数失败时开关保持「关」，不凭空断言排程在跑
    rewardAutoEnabled.value = false
    rewardAutoScheduleOn.value = false
  }
}

async function claimCurrentRewards() {
  if (readonly.value || rewardClaiming.value) return
  const id = Number(selectedId.value)
  if (!id) return
  rewardClaiming.value = true
  try {
    const { data } = await client.post(`/web-accounts/${id}/rewards`)
    rewardMsg.value = [rewardLine('分享广场', data.share), rewardLine('新手引导', data.newbie)].join('；')
    rewardMsgFailed.value = [data.share, data.newbie].some((r) => r && r.state === 'failed')
    if (rewardMsgFailed.value) message.error(rewardMsg.value)
    else message.success(rewardMsg.value)
    await loadRewards()
  } catch (e: any) {
    rewardMsg.value = errText(e, '领取每日奖励失败')
    rewardMsgFailed.value = true
    message.error(rewardMsg.value)
  } finally {
    rewardClaiming.value = false
  }
}

async function claimAllRewards() {
  if (readonly.value || rewardClaimingAll.value) return
  rewardClaimingAll.value = true
  try {
    const { data } = await client.post('/web-accounts/rewards-all')
    const total = (data.results || []).length
    if (!total) {
      rewardMsg.value = '没有可领取的账号'
      rewardMsgFailed.value = false
      message.info(rewardMsg.value)
      return
    }
    rewardMsg.value = `成功 ${data.ok_count} / ${total}`
      + `${data.fail_count ? `，失败 ${data.fail_count}` : ''}`
      + `${data.manual_count ? `，${data.manual_count} 个新手引导需手动` : ''}`
    rewardMsgFailed.value = !!data.fail_count
    if (data.fail_count) message.warning(rewardMsg.value)
    else message.success(rewardMsg.value)
    await loadRewards()
  } catch (e: any) {
    rewardMsg.value = errText(e, '批量领取每日奖励失败')
    rewardMsgFailed.value = true
    message.error(rewardMsg.value)
  } finally {
    rewardClaimingAll.value = false
  }
}

async function toggleRewardAuto(v: boolean) {
  if (readonly.value || rewardAutoSaving.value) return
  rewardAutoSaving.value = true
  try {
    const { data } = await client.post('/auto-checkin', { rewards: v })
    rewardAutoEnabled.value = !!data.rewards
    rewardAutoScheduleOn.value = !!data.enabled
    message.success(v ? '已开启：每日定时任务将同时领取每日奖励' : '已关闭：每日奖励只手动领取')
  } catch (e: any) {
    // 保存失败要把开关拨回去，不能显示成已开启
    rewardAutoEnabled.value = !v
    message.error(errText(e, '保存失败'))
  } finally {
    rewardAutoSaving.value = false
  }
}

const opTypeText = (t: string) => ops.value?.types?.[t] || t
const opTypeColor = (t: string) =>
  t === 'checkin' ? 'green' : t === 'task' ? 'blue' : t === 'draw' ? 'orange'
    : t === 'reward' ? 'purple' : t === 'grant' ? 'cyan' : 'default'

// 导出操作明细为 CSV。取的是当前已拉到的 ops.rows（服务端按天数/类型/账号
// 过滤后的当前结果，导出即当前视图），不改数据获取逻辑。自动发放行的时间
// 与界面一致取 granted_at，避免导出值与界面对不上。
function exportOpsCsv() {
  const rows = ops.value?.rows ?? []
  if (!rows.length) { message.warning('操作明细当前没有可导出的行'); return }
  exportRowsCsv(
    `dumate2api-ops-${opDays.value}d.csv`,
    ['时间', '类型', '账号', '结果', '积分'],
    rows,
    (r: ActivityRecord) => [
      fmtTime(r.type === 'grant' && r.granted_at ? r.granted_at : r.ts),
      r.type, r.account,
      r.result || r.title || r.prize || r.note || (r.ok ? '' : r.error || '失败') || '',
      r.points_delta ?? r.total_points ?? '',
    ],
  )
  message.success(`已导出操作明细 ${rows.length} 行`)
}

// 「今日已签」不等于这次发了分：签到是幂等的，已签就不再打发放接口，
// 所以这行没有本次发放金额。当天额度通常已由服务端在 00:00 自动发过，
// 那份属于当天早些时候的发放，不记在这次调用头上。
function opCheckinText(r?: string) {
  return r === 'claimed' ? '签到成功'
    : r === 'already' ? '今日已签（本次未发放）'
    : r === 'failed' ? '签到失败' : '—'
}

/** 双端签到单端状态文案（state 是 claimed/done/failed，与活动记录字段一致） */
function opEndText(r?: string) {
  return r === 'claimed' ? '签到成功'
    : r === 'done' ? '今日已签'
    : r === 'failed' ? '签到失败' : '—'
}

async function loadOps() {
  const seq = ++opSeq
  opLoading.value = true
  opError.value = ''
  try {
    const params = new URLSearchParams()
    if (opType.value) params.set('type', opType.value)
    if (opAccount.value) params.set('account_id', String(opAccount.value))
    params.set('days', String(opDays.value))
    params.set('limit', '500')
    const { data } = await client.get(`/web-accounts/records?${params}`)
    // rowKey：ts 可能撞（同一毫秒多条），补上类型与序号
    if (seq !== opSeq) return // 旧筛选的慢响应，作废
    ops.value = {
      ...data,
      rows: (data.rows || []).map((r: any, i: number) => ({ ...r, rowKey: `${r.ts}-${r.type}-${i}` })),
    }
  } catch (e: any) {
    if (seq !== opSeq) return // 旧筛选的慢失败不能盖到新筛选的错误横幅与空表上
    // 取不到要如实说「拉取失败」，不能渲染成「还没有操作记录」——
    // 那是把一次失败断言成「确实没签到过」，用户会据此以为账号没问题
    opError.value = errText(e, '操作流水加载失败')
    ops.value = null
  } finally {
    // 序号守卫：旧筛选的慢响应已在上面 return，不能顺带把新请求的 spinner 关掉
    if (seq === opSeq) opLoading.value = false
  }
}

/**
 * 账号筛选选项**独立拉取**，不从记录里反推。
 *
 * 原来是从 /records 的 daily 里补全，且只在 `length===1 && daily?.length`
 * 时填一次。两个后果：首次响应没有记录（默认 30 天窗口内无活动）就永远
 * 停在「全部账号」；窗口外有记录的账号也选不到。账号列表本来就有一个
 * 现成接口，直接用它更准也更简单。
 */
async function loadOpAccounts() {
  try {
    const { data } = await client.get('/web-accounts')
    opAccountOptions.value = [
      { label: '全部账号', value: null },
      ...(data.accounts || []).map((a: any) => ({ label: a.name, value: a.id })),
    ]
  } catch (e) { /* 取不到就保持「全部账号」，不影响主列表 */ }
}

async function loadQw() {
  const seq = ++ptsSeq
  loading.value = true
  // 逐笔明细错误每轮先清：一次失败后即使后续成功，空态仍会挂着旧错误
  qwRecordErr.value = ''
  try {
    const [credits, records] = await Promise.all([
      qwenworkApi.credits().catch((e: any) => ({ data: { ok: false, error: errText(e, '取不到千问积分') } })),
      qwenworkApi.creditRecords(200).catch((e: any) => {
        // 旧通道的慢失败不能写进新通道的逐笔错误态（与 loadQd 同款判废）
        if (seq === ptsSeq) qwRecordErr.value = errText(e, '逐笔明细读取失败')
        return { data: { rows: [], window: { total: 0, requests: 0 } } }
      }),
    ])
    if (seq !== ptsSeq) return // 旧通道的慢响应，作废
    qwCredits.value = credits.data as QwCredits
    qwRecords.value = records.data.rows || []
    qwWindow.value = records.data.window || { total: 0, requests: 0 }
  } finally {
    // 序号守卫：旧通道的慢响应已在上面 return，不能顺带把新请求的 spinner 关掉
    if (seq === ptsSeq) loading.value = false
  }
}

// 可切换的账号：本地后端 + 每个网页账号。取不到数据的也列出来（禁用），
// 否则用户不知道自己有这个账号、只是这次查询失败了。
const accountOptions = computed(() => {
  const opts: Array<{ key: string; label: string; ok: boolean }> = []
  for (const a of allPoints.value?.accounts ?? []) {
    opts.push({ key: String(a.id), label: a.name, ok: !!a.ok })
  }
  // 「local」是网关主链路的视图（桌面凭证，失效时回落网页凭证）。它不是
  // 网页池里的第 N 个账号——不加前缀时三个签会出现两个「我谁敌」，
  // 读成重复账号（实测截图混淆）。
  // 网页凭证链路（via === 'web'，默认）下主链路**就是**那个网页账号——
  // account_id 已指回它，再列一个「主链路 · 同名」chip 是纯粹的重复项，
  // 且选中态亮青底让整排更乱（2026-11-29 截图核对）。只有桌面链路才值得单列。
  const via = data.value?.via
  if (via !== 'web' && data.value) {
    opts.push({ key: 'local', label: `主链路 · ${data.value?.account_name || '本地后端'}`, ok: !!data.value })
  }
  return opts
})

// 选中的账号明细。网页账号的 id 是数字，本地后端固定 'local'。
const current = computed<PointsView2 | null>(() => {
  if (selectedId.value === 'local') {
    const d = data.value
    if (!d) return null
    return {
      left: d.left, total: d.total, used: d.used,
      packages: d.packages, expiring: d.expiring,
      expired_unused: d.expired_unused, sources: d.sources, daily_grant: d.daily_grant,
    }
  }
  const a = (allPoints.value?.accounts ?? []).find((x) => String(x.id) === selectedId.value)
  if (!a || !a.ok) return null
  return {
    left: a.left ?? null, total: a.total ?? null, used: a.used ?? null,
    packages: a.packages ?? [], expiring: a.expiring ?? [],
    expired_unused: a.expired_unused ?? [], sources: a.sources ?? [], daily_grant: a.daily_grant ?? [],
  }
})

// 当前选中的账号查询失败时，把原因显示在当前位置而不是顶部——顶部那一条
// 是留给整体加载失败的，两个来源的错误不该混在一起
const currentError = computed(() => {
  if (selectedId.value === 'local') return error.value
  const a = (allPoints.value?.accounts ?? []).find((x) => String(x.id) === selectedId.value)
  return a && !a.ok ? (a.error || '查询失败') : ''
})

const detailCached = computed(() => {
  if (selectedId.value === 'local') return !!data.value?.cached
  const a = (allPoints.value?.accounts ?? []).find((x) => String(x.id) === selectedId.value)
  return !!a?.cached
})

const currentLabel = computed(() =>
  accountOptions.value.find((o) => o.key === selectedId.value)?.label ?? '—')

// 总览表点行切换下方明细：汇总与明细是同一批账号的两种视图，
// 让用户来回找切换器没有意义
function customRow(record: AccountPoints) {
  return {
    onClick: () => {
      if (record.ok) selectedId.value = String(record.id)
    },
  }
}
function rowClass(record: AccountPoints) {
  return String(record.id) === selectedId.value ? 'row-selected' : ''
}

// 多账号表的列
const acctColumns = [
  { title: '账号', key: 'name' },
  { title: '余额', key: 'left', width: '18%', sorter: numSorter('left') },
  { title: '总量', key: 'total', width: '16%', sorter: numSorter('total') },
  { title: '已用', key: 'used', width: '16%', sorter: numSorter('used') },
  { title: '状态', key: 'state', width: '12%' },
]

const sourceColumns = [
  { title: '来源', key: 'source', width: '26%' },
  { title: '笔数', key: 'count', width: '10%', sorter: numSorter('count') },
  { title: '发放总额', key: 'num', width: '16%', sorter: numSorter('num') },
  { title: '已用', key: 'used', width: '16%', sorter: numSorter('used') },
  { title: '剩余', key: 'left', width: '16%', sorter: numSorter('left') },
  { title: '最近发放', key: 'last', width: '16%' },
]
const pkgColumns = [
  { title: '来源', key: 'source', width: '20%' },
  { title: '发放时间', key: 'granted', width: '18%' },
  { title: '到期时间', key: 'expire', width: '18%' },
  { title: '总额', key: 'total', width: '12%' },
  { title: '已用', key: 'used', width: '12%' },
  { title: '剩余', key: 'left', width: '10%' },
  { title: '状态', key: 'status', width: '10%' },
]

// 逐笔记录要按发放时间倒序，且补一个稳定的 key（包 ID 可能重复）
const recentDaily = computed(() => (current.value?.daily_grant ?? []).slice(-14))

const pkgRows = computed(() =>
  (current.value?.packages ?? [])
    .slice()
    .sort((a, b) => (b.granted_at || 0) - (a.granted_at || 0))
    .map((p, i) => ({ ...p, rowKey: `${p.source}-${p.granted_at}-${i}` })))

// null（余额未知）→ fmtNum 的 '—'，不补 0
const fmt = (n: number | null | undefined) => fmtNum(n)
/** 额度刷新时刻（上游 active_wallet 的 valid_to）。空值显示 —，不编日期 */
const fmtReset = (iso?: string | null) => {
  const t = Date.parse(iso || '')
  return Number.isFinite(t) ? fmtTime(t) : '—'
}
// 纯日期统一走共享 fmtDate（轮次 13 已建，本页残留了最后一份本地拷贝——
// 空值/非法值口径与其它页保持一致，不再各写一份 toLocaleDateString）
const dateText = fmtDate
// 发放/到期时间精确到秒：同一天会发多笔（实测一天 61 笔），只到日期的话
// 逐笔记录里几十行显示完全一样，分不出先后顺序
const dateTimeText = (ts: number | null) => fmtTime(ts)

// 每日发放与消耗。两个序列同量纲（积分），共用一个 Y 轴与图例。
function renderGrantChart() {
  if (!grantChartEl.value) return
  const rows = recentDaily.value
  // 先判数据与尺寸再 init：容器在 v-else 里，空数据/隐藏时宽高为 0，
  // 先 ensureChart 会触发 ECharts 零宽告警并留下无效实例
  if (!rows.length || !grantChartEl.value.clientWidth || !grantChartEl.value.clientHeight) return
  // 局部变量接住实例：模块级 let 被卸载回调赋值过，TS 不在此窄化
  const chart = ensureChart(grantChart, grantChartEl.value!)
  grantChart = chart

  chart.setOption({
    grid: { left: 60, right: 12, top: 34, bottom: 26 },
    legend: {
      data: ['发放', '消耗'],
      right: 0,
      top: 0,
      itemWidth: 12,
      itemHeight: 8,
      textStyle: { color: INK.secondary, fontSize: 12 },
    },
    tooltip: {
      ...TOOLTIP_BASE,
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: any[]) => {
        const r = rows[params[0].dataIndex]
        return `<div style="color:${INK.muted};font-size:11px">${r.day}</div>`
          + `<div style="margin-top:2px">发放 <b>${exactNum(r.granted)}</b></div>`
          + `<div>消耗 <b>${exactNum(r.used)}</b></div>`
          + `<div style="color:${INK.muted}">${r.count} 笔</div>`
      },
    },
    xAxis: {
      type: 'category',
      data: rows.map((r) => r.day.slice(5)),
      ...axisStyle({ showGrid: false }),
    },
    yAxis: { type: 'value', ...axisStyle({ formatter: (v: number) => compactNum(v) }) },
    series: [
      barSeries({ name: '发放', data: rows.map((r) => r.granted), color: SERIES[0] }),
      barSeries({ name: '消耗', data: rows.map((r) => r.used), color: SERIES[1] }),
    ],
  })
}

function pkgStateText(p: PointsPackage) {
  if (p.expire_at && p.expire_at < Date.now()) return p.left > 0 ? '已过期(有剩余)' : '已过期'
  if (p.left <= 0) return '已用尽'
  return '可用'
}
function pkgStateColor(p: PointsPackage) {
  if (p.expire_at && p.expire_at < Date.now()) return 'red'
  if (p.left <= 0) return 'default'
  return 'green'
}

async function load(force = false) {
  const seq = ++ptsSeq
  loading.value = true
  error.value = ''
  try {
    // 多账号（网页凭证）与单账号（本地后端）分别拉：一个失败不影响另一个显示
    try {
      const { data: ap } = await client.get('/web-accounts/points-all' + (force ? '?refresh=1' : ''))
      if (seq !== ptsSeq) return // 旧通道的慢响应，作废
      allPoints.value = ap
      allPointsErr.value = ''
    } catch (e: any) {
      if (seq !== ptsSeq) return
      // 取不到网页账号时下面的主链路明细照样能看，但「还没有添加账号」这句
      // 会把一次读取失败断言成配置结论——记下错误给空态用。
      // 清掉旧的多账号表：否则页面会继续显示上一次成功读取的余额，且
      // allPointsErr 只在空表分支渲染，用户看不到任何「这是旧数据」的提示。
      allPoints.value = null
      allPointsErr.value = errText(e, '账号列表读取失败')
    }

    try {
      const { data: d } = await client.get('/points/points' + (force ? '?refresh=1' : ''))
      if (seq !== ptsSeq) return // 第二个 await 后同样要判：旧通道会让明细串到新通道
      data.value = d
    } catch (e: any) {
      if (seq !== ptsSeq) return
      // 本地后端起不来时不能把整页判死：网页账号的明细照样要看得到
      error.value = errText(e, '未知错误')
    }

    // 首次加载默认选中第一个可用账号（网页账号优先）。之后刷新保留用户选择，
    // 否则每次点刷新都会跳回去，正在对比的账号被切走。
    const valid = accountOptions.value.filter((o) => o.ok).map((o) => o.key)
    if (!valid.includes(selectedId.value)) {
      selectedId.value = valid[0] ?? 'local'
    }
  } finally {
    // 序号守卫：旧通道的慢响应已在上面的分支 return，不能顺带把新请求的 spinner 关掉
    if (seq === ptsSeq) loading.value = false
  }
}

// 图表实例：切换账号或刷新后要重画，组件卸载要销毁（否则 resize 监听会持有已卸载的实例）
const grantChartEl = ref<HTMLElement | null>(null)
let grantChart: ECharts | null = null

// 数据或所选账号变化时重画。用 watch 而不是在 load() 里直接调用：
// 切换账号不重新请求，但图必须跟着换。
watch([current, recentDaily], async () => {
  await nextTick()
  renderGrantChart()
}, { deep: false })

const onResize = throttle(() => { grantChart?.resize() }, 120)

// 操作流水只在搭子通道有意义（签到/抽奖/任务是网页端独有），
// 千问与 TRAE 各自的账在各自的区块里，切过去时不请求、也不渲染。
watch([opType, opAccount, opDays], () => { if (!isTw.value && !isQw.value && !isQd.value && !isWb.value) loadOps() })

onMounted(() => {
  // 按当前通道初始化：顶栏已切到 TRAE/千问/Qoder/WorkBuddy 时进这个页面，
  // 该拉的是对应通道的账，而不是搭子的额度包
  if (isTw.value) loadTw()
  else if (isQw.value) loadQw()
  else if (isQd.value) loadQd()
  else if (isWb.value) {
    loadWb()
    loadWbWindows() // 窗口表是本地 JSON 读数（不打上游），进页自动带出
  }
  else {
    load()
    loadOps()
    loadOpAccounts()
    loadRewards()
  }
  window.addEventListener('resize', onResize)
  window.addEventListener('lab:theme', onThemePaint)
})

// 主题切换（夜间模式）重绘：canvas 读不到 CSS 变量，按新主题常量重建 option
function onThemePaint() { renderGrantChart() }

// 切通道重拉：各通道的数据源与结构都不同
watch(() => channelStore.current, () => {
  if (isTw.value) loadTw()
  else if (isQw.value) loadQw()
  else if (isQd.value) loadQd()
  else if (isWb.value) {
    loadWb()
    loadWbWindows()
  }
  else {
    load()
    loadOps()
    loadOpAccounts()
    loadRewards()
  }
})

// 切区域重拉（顶栏统一切换）：TRAE/Qoder/WorkBuddy 的明细与额度按区域过滤；
// 搭子/千问没有国际版（regionParam 为空），不用重拉
watch(() => regionStore.current, () => {
  if (!regionParam()) return
  // 切区先清当前通道的行与 loaded 标志：慢响应回来前不能把上一区域的行
  // 挂在新区视图里（页头已显示新区）
  if (isTw.value) {
    twRows.value = []; twRecords.value = []; twStatus.value = null
    loadTw()
  } else if (isQw.value) loadQw()
  else if (isQd.value) {
    qdRows.value = []; qdRecords.value = []; qdLoaded.value = false; qdError.value = ''
    loadQd()
  } else if (isWb.value) {
    wbRows.value = []; wbFefo.value = null; wbLoaded.value = false; wbError.value = ''
    loadWb()
    loadWbWindows()
  }
})

onBeforeUnmount(() => {
  onResize.cancel()
  window.removeEventListener('resize', onResize)
  window.removeEventListener('lab:theme', onThemePaint)
  grantChart?.dispose()
  grantChart = null
})
</script>

<style scoped>
/* 高度含 X 轴标签带，避免卡片里出现内嵌滚动条 */
.grant-chart {
  height: 240px;
  width: 100%;
}

/* 选中行给左侧色条 + 底色，让「下方明细属于哪一行」一眼可见 */
:deep(.row-selected) > td {
  background: var(--lab-primary-dim) !important;
}
:deep(.row-selected) > td:first-child {
  box-shadow: inset 3px 0 0 var(--lab-primary);
}

/* 已消耗占比条：只有数字看不出「还剩多少」，条给出一眼的量感 */
.used-bar-wrap {
  height: 6px;
  border-radius: 3px;
  background: var(--lab-surface-3);
  overflow: hidden;
  margin-top: 2px;
}
.used-bar {
  height: 100%;
  border-radius: 3px;
  transition: width 0.3s cubic-bezier(0.22, 1, 0.36, 1);
}
.used-bar.used-high { background: var(--lab-danger); }
.used-bar.used-mid { background: var(--lab-warn); }
.used-bar.used-low { background: var(--lab-ok); }

/* 切换按钮加大：默认 solid 按钮太小，点完看不出选中态变化。
   账号多时按钮换行，所以行高用倍数而不是固定像素，否则两行的按钮会撑歪 */
:deep(.acct-btn) {
  min-height: 40px;
  min-width: 96px;
  max-width: 100%;
  line-height: 1.2;
  padding: 6px 16px;
  font-size: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
/* 窄屏：账号按钮会变多（每行一个），min-width:96px 在这种宽度下
   挤不进一行两个——降到 88px 并允许按行宽收缩，选中态仍可辨认。 */
@media (max-width: 768px) {
  :deep(.acct-btn) {
    min-width: 88px;
  }
}

/* 选中态文字对比度：深色主题下 solid 选中是亮青底，继承的文字色也是
   青系（实测截图上看不清），钉死成深色文字压在青底上——主色底配深字
   与侧栏选中态同一套语言 */
:deep(.acct-btn.ant-radio-button-wrapper-checked) {
  color: var(--lab-on-primary-dark) !important;
  font-weight: 600;
}

/* 当前账号大标题：青色信号条 + 极淡渐变，与侧栏选中态同一套语言 */
.acct-banner {
  background: linear-gradient(90deg, var(--lab-primary-dim) 0%, transparent 100%);
  border: 1px solid var(--lab-border-strong);
  border-left: 3px solid var(--lab-primary);
  border-radius: var(--lab-radius-sm);
  padding: 14px 18px;
}

/* 6004 登记详情是整段 JSON：单行省略，全文走 title tooltip。
   Tailwind arbitrary 类在本项目未生效（实测 computed maxWidth=none），
   用 scoped CSS 钉住宽度——列宽 220px，留 10px 内边距 */
.wb-win-detail {
  display: block;
  max-width: 210px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--lab-text-mute);
}

/* 切换账号时整块淡入：数据换了要有个视觉确认 */
.detail-block {
  animation: fade-in 0.22s ease-out;
}
@keyframes fade-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: none; }
}
</style>
