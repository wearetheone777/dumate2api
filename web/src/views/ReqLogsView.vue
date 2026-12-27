<template>
  <div class="page">
    <PageHeader title="请求日志">
      <template #sub>
        <template v-if="tab === 'gateway'">
          网关每条转发的原始记录，点行看详情
          <template v-if="data"> · 共 {{ data.total }} 条</template>
        </template>
        <!-- 三个页签三种说法。原来只有 v-if/v-else 两支，新加的「按会话分组」
             落进 else，副标题会说成「上游计费记录」——那是积分明细那一页的事 -->
        <template v-else-if="tab === 'sessions'">
          按会话粘性键把同一会话的轮次收成一行，点行看这条会话的逐轮请求
          <template v-if="sessions"> · 共 {{ sessions.total }} 条会话</template>
        </template>
        <template v-else>
          上游计费记录（与网页端「积分消费记录」同源）
          <template v-if="points"> · 共 {{ points.total }} 条 · 合计 {{ fmtNum(points.consumed_points) }}</template>
        </template>
      </template>
      <template #actions>
        <!-- 通道跟随顶栏的全局切换，不另设选择器 -->
        <a-tag :color="isDirect ? 'cyan' : 'blue'" class="mr-1">{{ chLabel }}</a-tag>
        <LabSelect
          v-if="tab === 'gateway'"
          label="状态筛选"
          v-model:value="filterStatus"
          size="small"
          style="width: 100px"
          :options="statusOptions"
        />
        <LabSelect
          v-else-if="tab === 'points'"
          label="账号筛选"
          v-model:value="filterAccount"
          size="small"
          style="width: 130px"
          :options="accountFilterOptions"
        />
        <LabSelect label="时间范围" v-model:value="days" size="small" style="width: 110px" :options="dayOptions" />
        <a-button
          size="small"
          class="ghost-btn"
          :loading="tab === 'gateway' ? loading : tab === 'sessions' ? sessionsLoading : pointsLoading"
          @click="refresh"
        >
          刷新
        </a-button>
        <a-button
          v-if="(tab === 'gateway' && data?.rows?.length) || (tab === 'sessions' && sessions?.sessions?.length) || (tab === 'points' && points?.rows?.length)"
          size="small"
          class="ghost-btn"
          @click="exportLogsCsv"
        >
          导出 CSV
        </a-button>
        <TableDensitySwitch />
      </template>
    </PageHeader>

    <a-tabs v-model:activeKey="tab">
      <a-tab-pane key="gateway" tab="网关请求" />
      <a-tab-pane key="sessions" tab="按会话分组" />
      <!-- 「积分消费明细」是搭子上游的计费账单，两条直连通道都没有这份数据 -->
      <a-tab-pane v-if="!isDirect" key="points" tab="积分消费明细" />
    </a-tabs>

    <a-card v-if="tab === 'gateway'" :bordered="false">
      <ErrorBanner :message="loadError" cls="mb-3" />
      <!-- 会话筛选标记：筛中时必须看得见「正在只看这一条会话」并能一键取消，
           否则分页总数与行内容对不上，会被读成日志少了 -->
      <div v-if="filterSession" class="mb-3">
        <a-tag color="geekblue" class="cursor-pointer select-none" title="点击取消会话筛选"
          role="button" tabindex="0"
          @keydown.enter.prevent="clearSession" @keydown.space.prevent="clearSession"
          closable @click="clearSession" @close.prevent="clearSession">
          只看会话 {{ filterSession }}
        </a-tag>
        <span class="text-xs text-slate-500">共 {{ data?.total ?? 0 }} 轮</span>
      </div>
      <a-table
        :size="tableSize()"
        :data-source="data?.rows ?? []"
        :locale="{ emptyText: reqlogsEmpty }"
        :columns="columns"
        row-key="rowKey"
        :scroll="{ x: 1180 }"
        :sticky="{ offsetHeader: 58 }"
        :pagination="pagination"
        :loading="loading"
        :custom-row="customRow"
        @change="onTableChange"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'ts'">
            <span class="text-xs">{{ fmtTime(record.ts) }}</span>
          </template>
          <template v-else-if="column.key === 'path'">
            <!-- 端点带 query string 时可能很长：tooltip 暴露全文，单行省略不折行 -->
            <a-tooltip :title="record.path">
              <span class="font-mono text-xs block truncate">{{ record.path }}</span>
            </a-tooltip>
          </template>
          <template v-else-if="column.key === 'channel'">
            <!-- 历史记录没有 channel 字段（分通道之前产生的），如实显示「—」
                 而不是默认成搭子——那会让搭子的历史数字凭空变大。
                 服务端过滤时把它们算进搭子，但这里仍标注来源，不伪造字段 -->
            <a-tag v-if="record.channel === 'qwenwork'" color="cyan">千问</a-tag>
            <a-tag v-else-if="record.channel === 'traework'" color="purple">TRAE</a-tag>
            <a-tag v-else-if="record.channel === 'qoder'" color="orange">Qoder</a-tag>
            <a-tag v-else-if="record.channel === 'workbuddy'" color="geekblue">WorkBuddy</a-tag>
            <a-tag v-else-if="record.channel === 'dumate'" color="blue">搭子</a-tag>
            <a-tooltip v-else title="分通道埋点上线前的记录">
              <a-tag color="default">搭子*</a-tag>
            </a-tooltip>
          </template>
          <template v-else-if="column.key === 'model'">
            <a-tooltip :title="record.model || '—'">
              <div class="text-xs truncate">{{ record.model || '—' }}</div>
            </a-tooltip>
            <div v-if="record.mapped_model && record.mapped_model !== record.model" class="text-xs text-slate-500">
              → {{ record.mapped_model }}
            </div>
            <!-- 对话链路（traework 三条，2026-11-06）：同一通道不同上游端点，
                 排障「这条请求走的哪个端点」先看这个；其他通道不显示 -->
            <a-tag
              v-if="record.link"
              :color="record.link === 'remote' ? 'geekblue' : record.link === 'solo' ? 'purple' : 'default'"
              class="mt-0.5"
            >
              {{ record.link === 'remote' ? 'remote' : record.link === 'solo' ? 'solo raw' : 'utils_chat' }}
            </a-tag>
          </template>
          <template v-else-if="column.key === 'account'">
            <!-- 账号名可能很长（千问的显示名、TRAE 的昵称），tooltip 看全 +
                 单行截断：与路径/模型列同口径，否则长名折行把行高撑参差 -->
            <a-tooltip v-if="record.account" :title="record.account">
              <span class="text-xs block truncate">{{ record.account }}</span>
            </a-tooltip>
            <span v-else class="text-xs text-slate-400">—</span>
          </template>
          <template v-else-if="column.key === 'status'">
            <a-tag :color="statusColor(record.status)">{{ record.status || '中断' }}</a-tag>
            <!-- 流式标记放状态列：原来挤在路径列里，路径折行时 tag 掉到第二行，
                 行高参差（实测整页一多半行都高出一截） -->
            <a-tag v-if="record.stream" color="blue" class="ml-1">流式</a-tag>
          </template>
          <template v-else-if="column.key === 'ms'">
            <span class="num text-xs">{{ fmtMs(record.ms) }}</span>
            <div v-if="record.first_token_ms" class="num text-xs text-slate-500">首字 {{ fmtMs(record.first_token_ms) }}</div>
          </template>
          <template v-else-if="column.key === 'tokens'">
            <!-- 无计量（wallet-delta）：ACP 会话帧不带 token 计量，0 是「上游
                 没给数」不是「没花钱」——显示成无计量，别让人读成空转 -->
            <template v-if="record.metering === 'wallet-delta'">
              <a-tag color="purple" class="text-xs">无计量</a-tag>
              <div class="text-xs text-slate-500">ACP 按会话实际推理扣费（三池差值）</div>
            </template>
            <template v-else>
              <span class="num text-xs">{{ compact(record.total_tokens) }}</span>
              <div class="num text-xs text-slate-500">{{ compact(record.input_tokens) }} / {{ compact(record.output_tokens) }}</div>
            </template>
          </template>
          <template v-else-if="column.key === 'client'">
            <!-- 密钥名单行省略 + tooltip 看全（与路径、账号列同一做法）：
                 密钥名没有长度约束，长名字折成五六行会把整张表的行高撑乱 -->
            <a-tooltip :title="record.key || (record.key_id ? `key-${record.key_id}` : '未用密钥')">
              <span class="text-xs block truncate">{{ record.key || (record.key_id ? `key-${record.key_id}` : '未用密钥') }}</span>
            </a-tooltip>
            <!-- 链路来源：搭子上游有两条不同的路——桌面 auth.json 与网页凭证池。
                 模型名与计费相同（都是搭子），但凭证来源与轮询行为不同，
                 排查「为什么这次用了另一个账号」时要看这个 -->
            <div class="text-xs text-slate-500">
              <a-tag v-if="record.upstream === 'web'" color="geekblue">网页凭证</a-tag>
              {{ uaShort(record.ua) }}
            </div>
          </template>
          <template v-else-if="column.key === 'points'">
            <!-- 千问通道：扣的是千问自己的积分池，与搭子的余额游标是两套账。
                 按 req_id 精确配对，归因要等结算，刚发出的请求可能还没值。
                 不再标扣费池——上游停发每日免费额度后只剩付费池一个来源 -->
            <template v-if="record.channel === 'qwenwork'">
              <div v-if="record.qw_total !== undefined" class="text-xs">
                <span class="num text-blue-600">{{ fmtQw(record.qw_total) }}</span>
                <div v-if="record.qw_concurrent" class="text-xs text-slate-500">
                  <a-tooltip title="与相邻请求并发，差值可能含其它请求的消耗">
                    <span class="text-orange-700">并发</span>
                  </a-tooltip>
                </div>
              </div>
              <span v-else class="text-xs text-slate-400">—</span>
            </template>
            <!-- TRAE Work：消耗来自按 req_id 配对的归因记录（账号另有独立列） -->
            <template v-else-if="record.channel === 'traework'">
              <span v-if="record.tw_cost !== undefined" class="text-xs">
                <span class="num text-purple-500">{{ fmtQw(record.tw_cost) }}</span>
                <!-- 口径标记（2026-11-06）：单请求账单精确；差值才有并发问题 -->
                <a-tooltip v-if="record.tw_source === 'session_usage'" title="上游逐轮账单（get_session_usage），单请求精确扣费">
                  <span class="text-xs text-emerald-600">精确</span>
                </a-tooltip>
                <a-tooltip v-else-if="record.tw_exact === false" title="与同账号相邻请求并发，差值可能含对方的消耗">
                  <span class="text-xs text-orange-700">并发</span>
                </a-tooltip>
              </span>
              <div v-else-if="record.tw_account" class="text-xs text-slate-400">
                —
                <div class="text-xs text-slate-500">待下一条</div>
              </div>
              <span v-else class="text-xs text-slate-400">—</span>
            </template>
            <!-- Qoder：上游 usage 直给本条 credits，三条直连通道里唯一精确归因的 -->
            <template v-else-if="record.channel === 'qoder'">
              <span v-if="record.qoder_cost !== undefined" class="num text-xs text-orange-700">
                {{ fmtQw(record.qoder_cost) }}
              </span>
              <span v-else class="text-xs text-slate-400">—</span>
            </template>
            <!-- 搭子通道：余额游标差 -->
            <span v-else-if="record.points_delta !== undefined" class="num text-xs" :class="record.points_delta > 0 ? 'text-green-700' : 'text-slate-600'">
              {{ record.points_delta > 0 ? '+' : '' }}{{ record.points_delta }}
            </span>
            <span v-else class="text-xs text-slate-400">—</span>
          </template>
          <template v-else-if="column.key === 'ip'">
            <!-- 等宽 + 不折行：地址是一整个标识，折成「127.0.0 / .1」就不再是
                 一个能扫读、能比对的值了 -->
            <span class="num text-xs whitespace-nowrap">{{ record.ip || '—' }}</span>
          </template>
        </template>
      </a-table>
    </a-card>

    <!-- 按会话分组（2026-12-16）：一行 = 一条会话的全部轮次。
         排的是「这条会话跑了几轮、中途换过几次号、哪轮换的」——
         逐条日志只能前后对比账号列，看不出是不是同一个会话。
         覆盖率必须显式：session_key 是这次才补齐到搭子路径的，历史行没有键、
         不参与分组。不写清楚的话「3 个会话」会被读成「你只用了 3 次对话」。 -->
    <a-card v-if="tab === 'sessions'" :bordered="false">
      <ErrorBanner :message="sessionsError" cls="mb-3" />
      <a-spin v-if="sessionsLoading && !sessions" size="small" />
      <a-empty
        v-else-if="!sessions || !sessions.sessions.length"
        :description="sessionsEmpty"
      />
      <template v-else>
        <div class="text-xs text-slate-500 mb-2">
          窗口内 {{ fmtNum(sessions.coverage.total_rows) }} 条请求，其中
          <b class="num">{{ fmtNum(sessions.coverage.keyed_rows) }}</b> 条带会话键（
          <span class="num">{{ sessions.coverage.share }}%</span>）参与分组，共
          <b class="num">{{ sessions.total }}</b> 条会话——没有键的历史行不分组，
          所以这里的条数不等于「用过的会话总数」。
        </div>
        <!-- 键是内容指纹不是会话 id：同一开场白隔几天再出现会并成一行，
             「跨 19 天」因此是真实读数，但不等于一次聊了 19 天。这句必须显式，
             否则读者会拿它当「会话时长」去判断异常 -->
        <div v-if="sessions.note" class="text-xs text-slate-400 mb-2">
          {{ sessions.note }}
        </div>
        <a-table
          :size="tableSize()"
          :data-source="sessions.sessions"
          :columns="sessionColumns"
          row-key="session_key"
          :scroll="{ x: 900 }"
          :sticky="{ offsetHeader: 58 }"
          :pagination="{ pageSize: 20, size: 'small', showSizeChanger: false }"
          :custom-row="sessionRow"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'session_key'">
              <a-tooltip title="点击只看这一条会话的逐轮请求">
                <span class="font-mono text-xs">{{ record.session_key }}</span>
              </a-tooltip>
            </template>
            <template v-else-if="column.key === 'turns'">
              <span class="num">{{ record.turns }}</span>
              <a-tag v-if="record.failed" color="red" class="ml-1">{{ record.failed }}</a-tag>
            </template>
            <template v-else-if="column.key === 'tokens'">
              <span class="num">{{ compact(record.tokens) }}</span>
            </template>
            <template v-else-if="column.key === 'switches'">
              <!-- 三态：换过号（橙，列出是哪些）/ 确定没换（绿）/ 不知道（—）。
                   没有账号信息时绝不能显示「未换号」——那是把「查不到」
                   说成一个肯定结论（null≠0 同一条纪律） -->
              <a-tooltip v-if="record.switches" :title="`用到 ${record.account_count} 个账号：${record.accounts.join(' / ')}`">
                <a-tag color="orange" class="num">{{ record.switches }} 次</a-tag>
              </a-tooltip>
              <a-tag v-else-if="record.switches === 0" color="green">未换号</a-tag>
              <a-tooltip v-else title="这些轮次没有记录实际使用的账号，无法判断有没有换号">
                <span class="text-xs text-slate-400">—</span>
              </a-tooltip>
            </template>
            <template v-else-if="column.key === 'models'">
              <span class="text-xs truncate block">{{ record.models.join(' / ') || '—' }}</span>
            </template>
            <template v-else-if="column.key === 'span'">
              <span class="text-xs">{{ fmtTime(record.first_ts) }}</span>
              <div class="text-xs text-slate-500 num">
                跨 {{ fmtDur(record.duration_ms) }} · 末轮 {{ fmtTimeShort(record.last_ts) }}
              </div>
            </template>
            <template v-else-if="column.key === 'avg_ms'">
              <span class="num text-xs">{{ record.avg_ms != null ? fmtMs(record.avg_ms) : '—' }}</span>
            </template>
          </template>
        </a-table>
      </template>
    </a-card>

    <!-- 上游积分消费明细：网页端同一份数据，一次转发可能拆成多笔扣费 -->
    <a-card v-if="tab === 'points'" :bordered="false">
      <a-alert
        type="info"
        show-icon
        class="mb-3"
        message="这是上游的计费记录，不是网关的转发记录"
        :description="points?.note || '两者不是一一对应：一次转发可能拆成多笔扣费。'"
      />
      <div v-if="points?.accounts?.length" class="mb-3 flex flex-wrap gap-2">
        <!-- 小计签可点击：只看该账号（再点一次取消）。此前是纯文本，
             要按账号过滤得先回到顶部下拉——两个入口做同一件事 -->
        <a-tag
          v-for="a in points.accounts"
          :key="a.id"
          class="cursor-pointer select-none"
          :color="a.ok ? (filterAccount === a.id ? 'geekblue' : 'blue') : 'red'"
          :role="a.ok ? 'button' : undefined"
          :tabindex="a.ok ? 0 : undefined"
          :title="a.ok ? (filterAccount === a.id ? '点击取消过滤' : '点击只看该账号') : undefined"
          @click="a.ok && togglePointsAccount(a.id)"
          @keydown.enter.prevent="a.ok && togglePointsAccount(a.id)"
          @keydown.space.prevent="a.ok && togglePointsAccount(a.id)"
        >
          {{ a.name }}
          <!-- 账单取不到时是 null：显示「—」而不是 0 积分 / 0 笔（0 会被读成
               「确实没消耗」，而实际是上游没给账） -->
          <template v-if="a.ok">：{{ fmtNum(a.consumed_points) }} 积分 / {{ fmtNum(a.total_count) }} 笔</template>
          <template v-else>：<LongErrorCell :message="a.error || '账单读取失败'" :limit="60" cls="text-xs text-red-600" /></template>
        </a-tag>
      </div>
      <div v-if="filterAccount === null" class="text-xs text-slate-500 mb-3">
        全部账号时每个账号各显示最新 {{ pointsPageSize }} 条（合计 {{ points?.total ?? 0 }} 笔）；
        要看更早的记录请选定某个账号再翻页。
      </div>
      <ErrorBanner :message="pointsError" cls="mb-3" />
      <a-table
        :size="tableSize()"
        :data-source="points?.rows ?? []"
        :columns="pointsColumns"
        row-key="rowKey"
        :scroll="{ x: 640 }"
        :sticky="{ offsetHeader: 58 }"
        :pagination="pointsPagination"
        :loading="pointsLoading"
        :locale="{ emptyText: filterAccount ? '该账号在所选天数内没有消费记录——换账号或加大天数再看' : '所选天数内没有消费记录' }"
        @change="onPointsTableChange"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'ts'">
            <span class="text-xs">{{ fmtTime(record.ts) }}</span>
          </template>
          <template v-else-if="column.key === 'account'">
            <span class="text-xs">{{ record.account }}</span>
          </template>
          <template v-else-if="column.key === 'points'">
            <span class="num text-xs text-red-600">{{ record.points }}</span>
          </template>
          <template v-else-if="column.key === 'package_id'">
            <span class="font-mono text-xs">{{ record.package_id || '—' }}</span>
          </template>
        </template>
      </a-table>
    </a-card>

    <!-- 请求详情：抽屉。字段对齐桌面客户端的「请求详情」面板 -->
    <a-drawer v-model:open="detailOpen" title="请求详情" :width="drawerWidth" placement="right">
      <template v-if="detail">
        <div class="mb-4">
          <div class="text-base font-medium">请求详情</div>
          <div class="text-xs text-slate-500 mt-1">{{ fmtTime(detail.ts) }}</div>
        </div>

        <!-- 尝试链（2026-11-16 P1-5）：把「为什么是这个号 / 为什么跳过 / 为什么失败」
             按时间摊开。这是 P0-3 那批判据的**验收面**——不然只能靠翻代码猜。 -->
        <div v-if="detail.attempts && detail.attempts.length" class="mb-4">
          <div class="text-xs text-slate-400 mb-1">
            尝试链
            <span v-if="detail.attempts_truncated" class="text-amber-600">（超过 8 条，已截断）</span>
          </div>
          <div class="space-y-1">
            <div
              v-for="(a, i) in detail.attempts"
              :key="i"
              class="flex flex-wrap items-baseline gap-x-2 text-xs"
            >
              <a-tag :color="attemptColor(a.outcome)" class="shrink-0">{{ attemptLabel(a.outcome) }}</a-tag>
              <span class="font-mono text-slate-500">+{{ a.at }}ms</span>
              <span class="text-slate-500">{{ a.account || '—' }}</span>
              <span class="text-slate-400 break-all">{{ a.reason || '' }}</span>
              <!-- P1-3：失败阶段（我们判定的「错在哪一步」）与上游码分开显示。
                   阶段先看，再看码——码是上游给的，阶段是我们定的。 -->
              <a-tag v-if="a.stage" color="red" class="shrink-0">{{ stageLabel(a.stage) }}</a-tag>
              <span v-if="a.upstreamCode" class="text-slate-500">码 {{ a.upstreamCode }}</span>
              <span v-if="a.upstreamRequestId" class="text-slate-500 font-mono">req {{ a.upstreamRequestId }}</span>
              <span v-if="a.ms != null" class="text-slate-500">耗时 {{ a.ms }}ms</span>
            </div>
          </div>
        </div>

        <!-- 内联图片体量（2026-11-16 P1-6）：压缩还没做，先把「这次带了多大」摊开。
             没有这个数，讨论「要不要压、压到多少」只能靠猜；外链图单独计——
             大小在上游手里，我们不假装量得出来。 -->
        <div v-if="detail.image_count" class="mb-4">
          <div class="text-xs text-slate-400 mb-1">内联图片</div>
          <div class="text-xs text-slate-500">
            共 {{ detail.image_count }} 张 · 内联 {{ detail.image_inline || 0 }} 张
            <span class="font-mono">（{{ fmtBytes(detail.image_bytes) }}）</span>
            · 单张最大 <span class="font-mono">{{ fmtBytes(detail.image_max_bytes) }}</span>
            <span v-if="detail.image_format" class="text-slate-500"> · {{ detail.image_format }}</span>
            <span v-if="(detail.image_count || 0) > (detail.image_inline || 0)" class="text-slate-500">
              · 外链 {{ (detail.image_count || 0) - (detail.image_inline || 0) }} 张（大小未知，不计预算）
            </span>
          </div>
        </div>

        <div class="detail-grid">
          <div class="detail-label">来源 IP</div>
          <div class="detail-value">{{ detail.ip || '—' }}</div>

          <div class="detail-label">密钥</div>
          <div class="detail-value">{{ detail.key || (detail.key_id ? `key-${detail.key_id}` : '未使用') }}</div>

          <div class="detail-label">模型</div>
          <div class="detail-value font-mono text-xs">{{ detail.model || '—' }}</div>

          <div class="detail-label">映射模型</div>
          <div class="detail-value font-mono text-xs">{{ detail.mapped_model || '—' }}</div>

          <!-- 上游真实模型：云端网关回传 X-Dumate-Gw-Realmodel，上游静默改路由
               时只有它能揭开；桌面链路拿不到该头，如实显示「—」 -->
          <template v-if="detail.real_model">
            <div class="detail-label">真实后端</div>
            <div class="detail-value font-mono text-xs">{{ detail.real_model }}</div>
          </template>

          <!-- 上游限流余量（P33）：搭子**流式**响应头 x-ratelimit-* 的原值。
               有则显示、无则整块不出现（老记录与上游没带头的请求都没有这些字段）。
               它是**上游节点/共享桶**的读数（P31 实测：8s 掉 347 次请求，而我们
               两发最多 ~32 token），不是单账号配额——只展示，不做任何判断。 -->
          <template v-if="detail.up_ratelimit_limit_requests != null || detail.up_ratelimit_remaining_requests != null">
            <div class="detail-label">上游限流 · 请求</div>
            <div class="detail-value font-mono text-xs" title="上游节点/共享桶读数，不是单账号配额">
              remaining {{ detail.up_ratelimit_remaining_requests ?? '—' }}
              <span class="text-slate-500"> / </span>
              limit {{ detail.up_ratelimit_limit_requests ?? '—' }}
            </div>
          </template>

          <template v-if="detail.up_ratelimit_limit_tokens != null || detail.up_ratelimit_remaining_tokens != null">
            <div class="detail-label">上游限流 · Token</div>
            <div class="detail-value font-mono text-xs" title="上游节点/共享桶读数，不是单账号配额">
              remaining {{ detail.up_ratelimit_remaining_tokens ?? '—' }}
              <span class="text-slate-500"> / </span>
              limit {{ detail.up_ratelimit_limit_tokens ?? '—' }}
            </div>
          </template>

          <!-- 上游指纹（P1-3）：Qoder 的响应 model 恒为 auto，只有
               system_fingerprint 能区分真实后端。它是哈希不是名字，如实标「指纹」。 -->
          <template v-if="detail.upstream_fingerprint">
            <div class="detail-label">上游指纹</div>
            <div class="detail-value font-mono text-xs">{{ detail.upstream_fingerprint }}</div>
          </template>

          <!-- 会话粘性键（P2-11）：回答「这条会话是不是一直用同一个号」。
               放在通道/账号上方——它解释的是账号那一列为什么会变。 -->
          <template v-if="detail.session_key">
            <div class="detail-label">会话键</div>
            <div class="detail-value font-mono text-xs">{{ detail.session_key }}</div>
          </template>

          <template v-if="detail.route_group">
            <div class="detail-label">路由组</div>
            <div class="detail-value font-mono text-xs">{{ detail.route_group }}</div>
          </template>

          <div class="detail-label">通道</div>
          <div class="detail-value">
            <a-tag v-if="detail.channel === 'qwenwork'" color="cyan">千问办公</a-tag>
            <a-tag v-else-if="detail.channel === 'traework'" color="purple">TRAE Work</a-tag>
            <a-tag v-else-if="detail.channel === 'qoder'" color="orange">Qoder</a-tag>
            <a-tag v-else-if="detail.channel === 'workbuddy'" color="geekblue">WorkBuddy</a-tag>
            <a-tag v-else-if="detail.channel === 'dumate'" color="blue">百度搭子</a-tag>
            <span v-else class="text-slate-400">百度搭子（分通道前的记录）</span>
          </div>

          <div class="detail-label">账号</div>
          <div class="detail-value">
            <!-- 埋点里的 account 是 provider 上报的「实际使用账号」。
                 TRAE 的归因记录里还有一份，两者应当一致；不一致时以埋点为准
                 并如实标出来（说明归因记录来自另一次账号选择） -->
            <template v-if="detail.account">
              {{ detail.account }}
              <span
                v-if="detail.tw_account && detail.tw_account !== detail.account"
                class="text-xs text-orange-700"
              >
                （归因记录为 {{ detail.tw_account }}）
              </span>
            </template>
            <span v-else class="text-slate-400">—</span>
          </div>

          <div class="detail-label">状态码</div>
          <div class="detail-value">
            <a-tag :color="statusColor(detail.status)">{{ detail.status || '中断' }}</a-tag>
          </div>

          <div class="detail-label">首字延迟</div>
          <div class="detail-value">{{ fmtMs(detail.first_token_ms) }}</div>

          <div class="detail-label">总耗时</div>
          <div class="detail-value">{{ fmtMs(detail.ms) }}</div>

          <div class="detail-label">Prompt Token</div>
          <div class="detail-value">{{ fmtNum(detail.input_tokens) }}</div>

          <div class="detail-label">Completion Token</div>
          <div class="detail-value">{{ fmtNum(detail.output_tokens) }}</div>

          <!-- Qoder 行的三段拆分（hub v1.7.22 融合）：成本落在哪一段一眼可见。
               缓存段「?」= 上游没回报缓存字段（cached_reported=false），不是零命中；
               sum 少一段不能假装完整，缺缓存段时不显示合计。 -->
          <template v-if="detail.channel === 'qoder' && detail.credit_split">
            <div class="detail-label">积分三段拆分</div>
            <div class="detail-value">
              <span class="num">输入 {{ detail.credit_split.input }}</span>
              <span class="text-slate-400"> / </span>
              <template v-if="detail.credit_split.cached !== null">
                <span class="num">缓存 {{ detail.credit_split.cached }}</span>
              </template>
              <template v-else>
                <span class="num text-slate-400">缓存 ?</span>
              </template>
              <span class="text-slate-400"> / </span>
              <span class="num">输出 {{ detail.credit_split.output }}</span>
              <template v-if="detail.credit_split.sum !== null">
                <span class="text-slate-400"> ≈ </span>
                <span class="num">{{ detail.credit_split.sum }} 积分</span>
              </template>
              <div class="text-xs text-slate-400 mt-1">
                按 token 折算（非缓存输入/缓存/输出，系数可配）；缓存「?」= 上游没回报缓存字段
              </div>
            </div>
          </template>

          <div class="detail-label">实际扣费</div>
          <div class="detail-value">
            <!-- 千问：扣的是千问自己的付费池，与搭子的余额游标是两套账，
                 必须分开显示 -->
            <template v-if="detail.channel === 'qwenwork'">
              <template v-if="detail.qw_total !== undefined">
                {{ fmtQw(detail.qw_total) }} 积分
                <a-tag color="blue" class="ml-1">付费池</a-tag>
                <!-- 千问是单账号直连，但显示出来便于核对「这条是不是我的号」 -->
                <div v-if="detail.qw_account" class="text-xs text-slate-500 mt-1">
                  账号：{{ detail.qw_account.name || '—' }}
                  <span v-if="detail.qw_account.tier">（{{ detail.qw_account.tier }}）</span>
                </div>
                <div v-if="detail.qw_balance" class="text-xs text-slate-500">
                  请求后余额：月度 {{ fmtQw(detail.qw_balance.monthly) }} ·
                  长期 {{ fmtQw(detail.qw_balance.longterm) }}
                </div>
                <div v-if="detail.qw_concurrent" class="text-xs text-orange-700">
                  与相邻请求并发，差值可能含其它请求的消耗
                </div>
              </template>
              <template v-else>
                —
                <span class="text-xs text-slate-400">
                  （归因要等结算，稍后刷新；或该请求未产生扣费）
                </span>
              </template>
            </template>
            <!-- TRAE Work：消耗来自按 req_id 配对的归因（账号见上方「账号」行） -->
            <template v-else-if="detail.channel === 'traework'">
              <template v-if="detail.tw_cost !== undefined">
                {{ fmtQw(detail.tw_cost) }} 额度
                <div v-if="detail.tw_source === 'session_usage'" class="text-xs text-emerald-700 mt-1">
                  上游逐轮账单（单请求精确扣费）
                </div>
                <div v-if="detail.tw_consumed != null" class="text-xs text-slate-500 mt-1">
                  请求后累计已消耗 {{ fmtQw(detail.tw_consumed) }}
                  <template v-if="detail.tw_limit != null">
                    / 上限 {{ fmtQw(detail.tw_limit) }}
                  </template>
                </div>
                <div v-if="detail.tw_remain != null" class="text-xs text-slate-500">
                  剩余 {{ fmtQw(detail.tw_remain) }}
                </div>
                <div v-if="detail.tw_source !== 'session_usage' && detail.tw_exact === false" class="text-xs text-orange-700">
                  与同账号相邻请求并发，差值可能含对方的消耗
                </div>
              </template>
              <template v-else-if="detail.tw_account">
                —
                <span class="text-xs text-slate-400">
                  （差值要等同账号的下一条请求才有参照点）
                </span>
              </template>
              <template v-else>
                —
                <span class="text-xs text-slate-400">（归因记录未落盘，稍后刷新）</span>
              </template>
            </template>
            <!-- Qoder：上游直给本条 credits，不需要差值参照点 -->
            <template v-else-if="detail.channel === 'qoder'">
              <template v-if="detail.qoder_cost !== undefined">
                {{ fmtQw(detail.qoder_cost) }} 积分
                <div v-if="detail.qoder_account" class="text-xs text-slate-500 mt-1">
                  账号：{{ detail.qoder_account }}
                </div>
                <div class="text-xs text-slate-400">上游按本条请求的倍率 × tokens 直给，无需差值</div>
              </template>
              <template v-else>
                —
                <span class="text-xs text-slate-400">（上游未返回 credits）</span>
              </template>
            </template>
            <template v-else-if="detail.points_delta !== undefined">
              {{ detail.points_delta > 0 ? '+' : '' }}{{ detail.points_delta }}
              <span v-if="detail.points_exact === false" class="text-xs text-orange-700">
                （与相邻请求并发，差值可能含其它请求的消耗）
              </span>
            </template>
            <template v-else>
              —
              <span class="text-xs text-slate-400">（无余额参照点，实测不到）</span>
            </template>
          </div>

          <div class="detail-label">链路</div>
          <div class="detail-value">
            <template v-if="detail.upstream === 'web'">
              <a-tag color="geekblue">网页凭证</a-tag>
              <span class="text-xs text-slate-400 ml-1">（主网关按池轮询）</span>
            </template>
            <template v-else-if="detail.upstream">
              <a-tag>{{ detail.upstream }}</a-tag>
            </template>
            <span v-else class="text-slate-400">桌面后端（旧日志未记录链路来源）</span>
          </div>

          <div class="detail-label">流式</div>
          <div class="detail-value">{{ detail.stream ? '是' : '否' }}</div>

          <div class="detail-label">User-Agent</div>
          <div class="detail-value break-all text-xs">{{ detail.ua || '—' }}</div>

          <div class="detail-label">错误</div>
          <div class="detail-value">{{ detail.error || '—' }}</div>
        </div>
      </template>
    </a-drawer>
  </div>
</template>

<script setup lang="ts">
import { errText } from '@/utils/errText'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import PageHeader from '@/components/PageHeader.vue'
import ErrorBanner from '@/components/ErrorBanner.vue'
import LongErrorCell from '@/components/LongErrorCell.vue'
import client from '@/api/client'
import { channelStore, CHANNELS, isDirectChannel, channelParam } from '@/stores/channel'
import { regionParam, regionStore } from '@/stores/region'
import type { ReqLogRow, ReqLogsData, PointsRecord, PointsRecordsData, SessionGroup, SessionsData } from '@/api/reqlogs'
import { useAutoRefresh } from '@/stores/ui'
import { App } from '@/components/antd'
import { useTabQuery } from '@/utils/useTabQuery'
import LabSelect from '@/components/LabSelect.vue'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import { quietError, clearQuietError } from '@/utils/quietToast'
import { fmtInt } from '@/utils/format'
import { fmtTime, fmtMs, fmtQw, fmtDur, fmtTimeShort } from '@/utils/format'
import { tableSize } from '@/stores/table'
import { exportRowsCsv } from '@/utils/exportCsv'

const { message } = App.useApp()

const data = ref<ReqLogsData | null>(null)
const loading = ref(false)
/** load() 原来没有 catch：失败变成游离 rejection 只留 console，表格停在旧数据。
    现在顶横幅明示失败原因，自动刷新连续失败时 toast 只弹第一次 */
const loadError = ref('')
const days = ref(7)
const filterStatus = ref('all')
const page = ref(1)
const pageSize = 50

// 内层 tab 也进 URL（参数 sub）：原来只是本地 ref，刷新回到「网关请求」、
// 无法深链。键名与外层的 tab 不同，两个 tab 组才不会互相覆盖。
const tab = useTabQuery(['gateway', 'sessions', 'points'], 'sub')
const points = ref<PointsRecordsData | null>(null)
const pointsLoading = ref(false)
// 会话分组（2026-12-16）与逐条日志是两个视图、同一批行：
// 分组页点一行 → 回到「网关请求」并带上 session 筛选，看这条会话的逐轮
const sessions = ref<SessionsData | null>(null)
const sessionsLoading = ref(false)
const sessionsError = ref('')
const filterSession = ref('')
const pointsError = ref('')
const pointsPage = ref(1)
const pointsPageSize = 50
const filterAccount = ref<number | null>(null)
/** 小计签点击：只看该账号 / 再点取消（watch(days, filterAccount) 会自动重拉） */
function togglePointsAccount(id: number) {
  filterAccount.value = filterAccount.value === id ? null : id
}

const detail = ref<ReqLogRow | null>(null)

/** 尝试链的颜色/标签（与后端 outcome 词汇表一一对应，新增词汇记得同步） */
function attemptColor(outcome: string) {
  if (outcome === 'ok') return 'green'
  if (outcome === 'error') return 'red'
  if (outcome === 'skip') return 'orange'
  if (outcome === 'failover') return 'geekblue'
  return 'default'
}
/** 字节 → 人眼可读（与后端 image-budget.human 同口径：MB 一位小数 / KB 取整） */
function fmtBytes(n?: number | null) {
  const v = Number(n || 0)
  if (!v) return '0'
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.round(v / 1024)} KB`
}

function attemptLabel(outcome: string) {
  return ({
    picked: '选中', ok: '成功', error: '失败', skip: '跳过', failover: '跨区',
  } as Record<string, string>)[outcome] || outcome
}
/** 失败阶段（P1-3）：我们判定的「错在哪一步」，与上游给的码分开展示 */
function stageLabel(stage: string) {
  return ({
    auth: '凭证', throttle: '限流', quota: '额度', network: '网络', model: '模型', http: '上游',
  } as Record<string, string>)[stage] || stage
}
const detailOpen = ref(false)

// 当前通道。网关请求按通道在**服务端**过滤；「积分消费明细」是搭子上游的
// 账单，三条直连通道都没有那份数据，所以该页签在直连通道下隐藏。
const isDirect = computed(() => isDirectChannel())
const chLabel = computed(() => CHANNELS.find((c) => c.id === channelStore.current)?.label || channelStore.current)

const statusOptions = [
  { label: '全部状态', value: 'all' },
  { label: '仅成功', value: 'ok' },
  { label: '仅失败', value: 'err' },
]
/** 空态区分「筛选太窄」和「真没日志」——两种情况用户该做的动作不同 */
// 只描述**本页签真正生效**的筛选：账号筛选只属于积分消费明细页，
// 挂在网关请求的空态上会让人以为是它把日志筛没了。
const reqlogsEmpty = computed(() => {
  if (filterSession.value) {
    return `会话「${filterSession.value}」在所选天数内没有请求日志——可点上方标记取消会话筛选或加大天数`
  }
  if (filterStatus.value !== 'all') {
    return `状态筛选「${filterStatus.value === 'ok' ? '仅成功' : '仅失败'}」下没有日志——切回「全部状态」或加大天数再看`
  }
  return '所选天数内没有请求日志（记录按天滚动保留）'
})
const dayOptions = [
  { label: '近 24 小时', value: 1 },
  { label: '近 7 天', value: 7 },
  { label: '近 30 天', value: 30 },
  { label: '近 90 天', value: 90 },
]

const sessionColumns = [
  { title: '会话键', key: 'session_key', width: '16%' },
  { title: '轮次', key: 'turns', width: '10%', sorter: (a: any, b: any) => a.turns - b.turns },
  { title: 'Token', key: 'tokens', width: '10%', sorter: (a: any, b: any) => a.tokens - b.tokens },
  // switches 可空（不知道换没换）：null 参与减法会得 NaN，排序结果不确定，
  // 所以按 0 参与比较、空值本身交给位置稳定的次级排序
  { title: '换号', key: 'switches', width: '12%', sorter: (a: any, b: any) => (a.switches || 0) - (b.switches || 0) },
  { title: '模型', key: 'models', width: '16%' },
  { title: '首轮 / 跨度', key: 'span', width: '20%' },
  { title: '平均耗时', key: 'avg_ms', width: '12%', sorter: (a: any, b: any) => (a.avg_ms || 0) - (b.avg_ms || 0) },
]

/** 分组行可点：跳去「网关请求」看这条会话的逐轮 */
function sessionRow(record: SessionGroup) {
  return {
    onClick: () => pickSession(record),
    style: { cursor: 'pointer' },
  }
}

function pickSession(record: SessionGroup) {
  filterSession.value = record.session_key
  // tab 的 watch（下方）会负责重拉目标页签，这里不再手动 load，避免双发
  tab.value = 'gateway'
  page.value = 1
}

function clearSession() {
  if (!filterSession.value) return
  filterSession.value = ''
  page.value = 1
  load()
}

const sessionsEmpty = computed(() => {
  if (sessionsError.value) return sessionsError.value
  const c = sessions.value?.coverage
  // 一条键都没有 ≠ 「没有会话」：搭子路径的键是 2026-12-16 才补齐的，
  // 窗口里全是历史行时会说成「没用过对话」，那是假结论
  if (c && c.keyed_rows === 0) {
    return `窗口内 ${c.total_rows} 条请求都没有会话键——该字段自 2026-12-16 起四条通道才都落，把时间范围放大或发一条新请求再看`
  }
  return '窗口内没有带会话键的请求'
})

const columns = [
  // 列宽合计 100%。表格是固定布局（设了 scroll.x），百分比直接换算成像素：
  // 最小表宽 1180 下 IP 列原先只分到 5%（59px），「127.0.0.1」被折成
  // 「127.0.0 / .1」；调用方 7%（83px）里密钥名折成多行、把整行撑高
  // （1440 视口实测）。这两列给到 8% / 10%，从时间、路径、模型、Token、
  // 扣费各让 1%（都是本来就单行省略或内容很短的列）。
  // 服务端排序（sorter: true）：数据是服务端分页的，前端局部排序只能排当前
  // 页，会把「最慢的一条」说成「本页最慢」。字段名走 dataIndex 传给后端。
  { title: '时间', key: 'ts', dataIndex: 'ts', width: '11%', sorter: true, defaultSortOrder: 'descend' },
  { title: '路径', key: 'path', width: '13%' },
  { title: '通道', key: 'channel', width: '6%' },
  { title: '模型', key: 'model', width: '10%' },
  // 这条请求实际用了哪个上游账号。搭子/千问是当前登录的那个，
  // TRAE 是多账号池里轮询选中的那个——由 provider 上报，不是猜的
  { title: '账号', key: 'account', width: '9%' },
  // 状态列带「流式」标记（从路径列挪来），宽度给足
  { title: '状态', key: 'status', width: '10%' },
  { title: '耗时', key: 'ms', dataIndex: 'ms', width: '8%', sorter: true },
  { title: 'Token（总/入/出）', key: 'tokens', dataIndex: 'total_tokens', width: '9%', sorter: true },
  { title: '扣费', key: 'points', width: '6%' },
  { title: '调用方', key: 'client', width: '10%' },
  { title: 'IP', key: 'ip', width: '8%' },
]

// 上游消费明细的列。上游只给「时间 + 金额 + 包 ID」，
// 没有模型/token，所以列就这几项，不凭空补字段
const pointsColumns = [
  { title: '消费时间', key: 'ts', width: '30%' },
  { title: '账号', key: 'account', width: '25%' },
  { title: '消耗积分', key: 'points', width: '20%' },
  { title: '额度包', key: 'package_id', width: '25%' },
]

const accountFilterOptions = computed(() => {
  const opts = [{ label: '全部账号', value: null as number | null }]
  for (const a of points.value?.accounts ?? []) {
    opts.push({ label: a.name, value: a.id })
  }
  return opts
})

const pointsPagination = computed(() => {
  // 上游按账号分页。合并视图下「每账号各取 N 条」的行数是 N×账号数，
  // 与按 pageSize 算出的页码对不上，翻页会错位。所以全部账号时不分页，
  // 只给每个账号的最新一批；选具体账号后才是真正按上游页码翻页。
  if (filterAccount.value === null) return false as const
  return {
    current: pointsPage.value,
    pageSize: pointsPageSize,
    total: points.value?.total ?? 0,
    size: 'small',
    showSizeChanger: false,
    showTotal: (t: number) => `共 ${t} 条`,
  }
})

const pagination = computed(() => ({
  current: page.value,
  pageSize,
  total: data.value?.total ?? 0,
  size: 'small',
  showSizeChanger: false,
  showTotal: (t: number) => `共 ${t} 条`,
}))

const fmtNum = (n: number | null | undefined) => fmtInt(n)
// 千问不再区分扣费池：上游停发每日免费额度后只剩付费池一个来源，
// 「每日免费 / 付费」两栏恒为 0 与全额。
const compact = (n: number) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : String(n ?? 0))

function uaShort(ua?: string) {
  if (!ua) return ''
  // 取最有辨识度的一段：claude-cli/2.1.270 (external, cli) → claude-cli/2.1.270
  const m = ua.match(/([\w.-]+\/[\d.]+)/)
  return m ? m[1] : ua.slice(0, 40)
}

function statusColor(s: number) {
  if (s >= 200 && s < 400) return 'green'
  if (s >= 400 && s < 500) return 'orange'
  if (s >= 500) return 'red'
  return 'default'
}

// 导出当前页的网关请求 / 积分明细为 CSV。导出的是**当前页**已拉到的行，
// 不改动数据获取逻辑；模型名、状态这类界面做了富渲染的列，导出取原始值，
// 不重新格式化——否则导出值与界面对不上，用户无从判断哪个对。
function exportLogsCsv() {
  if (tab.value === 'points') {
    if (!points.value?.rows?.length) { message.warning('积分明细当前没有可导出的行'); return }
    exportRowsCsv(
      `dumate2api-points-${days.value}d.csv`,
      ['消费时间', '账号', '消耗积分', '额度包'],
      points.value.rows,
      (r: any) => [fmtTime(r.ts), r.account, r.points, r.package_id],
    )
    message.success(`已导出积分明细 ${points.value.rows.length} 行`)
    return
  }
  if (tab.value === 'sessions') {
    if (!sessions.value?.sessions?.length) { message.warning('会话分组当前没有可导出的行'); return }
    exportRowsCsv(
      `dumate2api-sessions-${days.value}d.csv`,
      ['会话键', '轮次', '失败数', '总Token', '账号数', '换号次数', '账号', '模型', '通道', '首轮', '末轮', '跨度ms', '平均耗时ms'],
      sessions.value.sessions,
      (r: any) => [
        r.session_key, r.turns, r.failed, r.tokens, r.account_count, r.switches ?? '',
        r.accounts.join(' / '), r.models.join(' / '), r.channels.join(' / '),
        new Date(r.first_ts).toISOString(), new Date(r.last_ts).toISOString(),
        r.duration_ms, r.avg_ms ?? '',
      ],
    )
    message.success(`已导出会话分组 ${sessions.value.sessions.length} 行`)
    return
  }
  if (!data.value?.rows?.length) { message.warning('网关请求当前没有可导出的行'); return }
  exportRowsCsv(
    `dumate2api-reqlogs-${days.value}d.csv`,
    ['时间', '路径', '通道', '模型', '账号', '状态', '耗时ms', '总Token', '输入Token', '输出Token', '扣费', '调用方', 'IP', '会话键'],
    data.value.rows,
    (r: any) => [
      fmtTime(r.ts), r.path, r.channel ?? '', r.model ?? '', r.account ?? '', r.status ?? '',
      r.ms ?? '', r.total_tokens ?? '', r.input_tokens ?? '', r.output_tokens ?? '',
      r.points_delta ?? (r.qw_total ?? r.tw_cost ?? r.qoder_cost ?? '') ?? '', r.key ?? '', r.ip ?? '',
      // 会话键导出才留得住「这几行属于同一条会话」——分组页的结论要能在表格里复核
      r.session_key ?? '',
    ],
  )
  message.success(`已导出网关请求 ${data.value.rows.length} 行`)
}

function customRow(record: ReqLogRow) {
  // cursor: pointer 是「这一行可以点开详情」的唯一视觉线索——
  // 表格行默认没有可点击的暗示，不加用户不知道能点。
  return {
    onClick: () => openDetail(record),
    style: { cursor: 'pointer' },
  }
}

function openDetail(record: ReqLogRow) {
  detail.value = record
  detailOpen.value = true
}

// 服务端排序状态：默认时间倒序（日志最新在前）。排序在服务端作用于全窗口，
// 翻页后仍是同一个全局顺序——「找最慢的一条」才真的找得到。
const sortBy = ref('ts')
const sortDir = ref<'asc' | 'desc'>('desc')

function onTableChange(p: any, _filters: any, sorter: any) {
  const s = Array.isArray(sorter) ? sorter[0] : sorter
  if (s && s.order && s.field) {
    sortBy.value = String(s.field)
    sortDir.value = s.order === 'ascend' ? 'asc' : 'desc'
  } else {
    // 第三次点击取消排序：回到默认的时间倒序
    sortBy.value = 'ts'
    sortDir.value = 'desc'
  }
  page.value = p?.current ?? 1
  load()
}

// 竞态守卫：筛选/通道/区域/翻页/自动刷新五处触发，慢响应晚到会覆盖新条件。
// 消费明细是独立接口，与主列表各领各的序号（共用一个会互相取消）。
let reqlogSeq = 0
let pointsSeq = 0
let sessionsSeq = 0

function refresh() {
  clearQuietError('reqlogs')
  clearQuietError('reqlogs-points')
  return load()
}

async function load() {
  const seq = ++reqlogSeq
  if (tab.value === 'points') return loadPoints()
  // 自动刷新与「刷新」按钮都打到这里：停在会话分组页时必须重算分组，
  // 让它继续打逐条日志接口会把 sessions 的数据结构写进 data，两表一起崩
  if (tab.value === 'sessions') return loadSessions()
  loading.value = true
  try {
    const params = new URLSearchParams({
      days: String(days.value),
      status: filterStatus.value,
      // 通道在服务端过滤：日志是滚动的，前端筛只能筛掉当前页的行，
      // 分页总数仍是全通道的，两者会对不上。
      // 用 channelParam() 而不是逐个比对——加第四条通道时不该再来改这里
      channel: channelParam(),
      limit: String(pageSize),
      offset: String((page.value - 1) * pageSize),
      sort: sortBy.value,
      order: sortDir.value,
    })
    // 区域视图（顶栏切换）：TRAE/Qoder 的日志按当前区域过滤
    const r = regionParam()
    if (r) params.set('region', r)
    // 会话筛选走服务端：分页是服务端切的，前端筛只会筛掉当前页的行，
    // 「共 N 轮」与页面上的行数就会对不上
    if (filterSession.value) params.set('session', filterSession.value)
    const { data: d } = await client.get('/reqlogs?' + params.toString())
    if (seq !== reqlogSeq) return // 旧条件的慢响应，作废
    // 滚动窗口缩小时当前页码可能已越界（自动刷新尤甚）：服务端回空页，
    // 页面却停在「共 N 条」的空表上。夹到最后一页再请求一次。
    const totalPages = Math.max(1, Math.ceil((Number(d.total) || 0) / pageSize))
    if (page.value > totalPages) {
      page.value = totalPages
      load()
      return
    }
    // ts 只到毫秒，并发请求（尤其同一批工具调用）会撞行键。加序号拼一个
    // 列表内唯一的 key——详情抽屉仍按 ts 取记录，只影响表格渲染身份。
    data.value = {
      ...d,
      rows: (d.rows || []).map((r: ReqLogRow, i: number) => ({ ...r, rowKey: `${r.ts}-${i}` })),
    }
    clearQuietError('reqlogs')
    loadError.value = ''
  } catch (e: any) {
    if (seq !== reqlogSeq) return // 旧条件的慢失败不能盖到新结果的横幅
    // load() 挂在 useAutoRefresh 上：连续失败只弹第一次 + 顶横幅明示
    // （原实现没有 catch，失败变成游离 rejection 只留 console）
    loadError.value = errText(e, '读取请求日志失败')
    quietError(message.error, 'reqlogs', loadError.value)
  } finally {
    // 序号守卫：旧条件的慢响应已在上面 return，不能顺带把新请求的 spinner 关掉
    if (seq === reqlogSeq) loading.value = false
  }
}

async function loadPoints() {
  const seq = ++pointsSeq
  pointsLoading.value = true
  try {
    const params = new URLSearchParams({
      days: String(days.value),
      page: String(pointsPage.value),
      limit: String(pointsPageSize),
    })
    if (filterAccount.value) params.set('account_id', String(filterAccount.value))
    const { data: d } = await client.get('/reqlogs/points-records?' + params.toString())
    // 上游不返回唯一 id，用「账号+时间+金额+序号」拼一个稳定 key：
    // 同一秒可能有多笔同额扣费，只靠时间会撞 key 导致表格渲染错乱
    const rows: PointsRecord[] = (d.rows ?? []).map((r: PointsRecord, i: number) => ({
      ...r,
      rowKey: `${r.account_id}-${r.ts}-${r.points}-${i}`,
    }))
    if (seq !== pointsSeq) return // 旧条件的慢响应，作废
    points.value = { ...d, rows }
    clearQuietError('reqlogs-points')
    pointsError.value = ''
  } catch (e: any) {
    if (seq !== pointsSeq) return
    pointsError.value = errText(e, '读取积分消费明细失败')
    quietError(message.error, 'reqlogs-points', pointsError.value)
  } finally {
    // 序号守卫：旧条件的慢响应已在上面 return，不能顺带把新请求的 spinner 关掉
    if (seq === pointsSeq) pointsLoading.value = false
  }
}

async function loadSessions() {
  const seq = ++sessionsSeq
  sessionsLoading.value = true
  try {
    const params = new URLSearchParams({ days: String(days.value) })
    const ch = channelParam()
    if (ch) params.set('channel', ch)
    // 区域视图与「网关请求」同口径（后端按账号库纠偏后过滤）
    const r = regionParam()
    if (r) params.set('region', r)
    const { data: d } = await client.get('/reqlogs/sessions?' + params.toString())
    if (seq !== sessionsSeq) return // 旧条件的慢响应，作废
    sessions.value = d
    clearQuietError('reqlogs-sessions')
    sessionsError.value = ''
  } catch (e: any) {
    if (seq !== sessionsSeq) return
    sessionsError.value = errText(e, '读取会话分组失败')
    quietError(message.error, 'reqlogs-sessions', sessionsError.value)
  } finally {
    if (seq === sessionsSeq) sessionsLoading.value = false
  }
}

// 用 watch 而不是 Tabs 的 @change：后者只在**用户点击**时触发，浏览器
// 前进/后退把 URL 的 ?sub= 改掉时不会调——目标页签会停在上一次的空表上。
watch(tab, (t) => { onTabChange(t) })

function onTabChange(key: string | number) {
  // 切页签时必须**重拉目标页签**，不只是「没数据才拉」：天数/通道/区域是
  // 三个页签共享的筛选，在别的页签改过之后切回来，旧数据会和页头筛选
  // 对不上（例如显示 7 天的行、页头写着 30 天）。三个接口各打各的数据源，
  // 一次只拉当前页签，不会多打。
  if (key === 'points') {
    pointsPage.value = 1
    loadPoints()
  } else if (key === 'sessions') {
    loadSessions()
  } else {
    page.value = 1
    load()
  }
}

function onPointsTableChange(p: { current: number }) {
  pointsPage.value = p.current
  loadPoints()
}

// 天数/状态筛选变了要重新拉；页码回到第一页，否则会停在越界的空页上。
// 账号筛选只用于积分明细页；会话分组没有账号筛选控件。
// 天数/状态变化都要重拉（2026-11-30 修：原来 days 只在 points
// tab 生效、filterStatus 完全没接 watch——网关日志 tab 改「近 24 小时」
// 或「仅失败」都停留在上一次查询的旧行，实测 29.5h 前的行顶在「近 24
// 小时」筛选下不动）。days 三个 tab 共用一份 ref，各自重拉
watch([days, filterStatus], () => {
  if (tab.value === 'points') {
    pointsPage.value = 1
    loadPoints()
  } else if (tab.value === 'sessions') {
    // 会话分组没有分页概念（一次给全量），但窗口变了必须重算
    loadSessions()
  } else {
    page.value = 1
    load()
  }
})
watch(filterAccount, () => {
  if (tab.value === 'points') {
    pointsPage.value = 1
    loadPoints()
  }
})

// 切通道：日志要按新通道重拉，并回到第一页——新通道的总条数不同，
// 停在原来的页码会看到空白页
watch(() => channelStore.current, () => {
  page.value = 1
  // 直连通道没有「积分消费明细」页签，若正停在那页则切回
  if (isDirect.value && tab.value === 'points') {
    tab.value = 'gateway'
    load()
    return
  }
  // 会话分组按通道在服务端过滤，切通道必须重算，否则看到的是上一个通道的会话
  if (tab.value === 'sessions') {
    loadSessions()
    return
  }
  load()
})

// 切区域重拉（顶栏统一切换）：qoder/workbuddy/traework 的日志按区域过滤；
// 区域变更同样会改总条数，一并回第一页
watch(() => regionStore.current, () => {
  page.value = 1
  // 只重拉当前页签：停在会话分组/积分明细时，原来这里仍去打网关日志，
  // 目标页签反而是旧区域的数据
  if (tab.value === 'points') {
    pointsPage.value = 1
    loadPoints()
  } else if (tab.value === 'sessions') {
    loadSessions()
  } else {
    load()
  }
})


// 自动刷新（P2-12）：注册后由顶栏的间隔开关驱动，卸载时自动注销
useAutoRefresh(load)
onMounted(() => load())

// 详情抽屉在窄屏下必须占满视口：固定 480px 在 390px 手机上会把整页
// 撑出横向滚动条，且右侧内容被裁。按视口宽度现算，resize 时同步更新。
const drawerNarrow = ref(typeof window !== 'undefined' && window.innerWidth <= 768)
const drawerWidth = computed(() => drawerNarrow.value ? '100%' : 480)
function onDrawerResize() { drawerNarrow.value = window.innerWidth <= 768 }
onMounted(() => window.addEventListener('resize', onDrawerResize))
onUnmounted(() => window.removeEventListener('resize', onDrawerResize))
</script>

<style scoped>
/* 详情抽屉里的「标签 / 值」网格。
   标签列固定 130px 让所有值左对齐成一列——比例字体的值长短不一，
   不对齐会让整列看起来在抖。 */
.detail-grid {
  display: grid;
  grid-template-columns: 130px 1fr;
  row-gap: 13px;
  column-gap: 16px;
  font-size: 13px;
}
.detail-label {
  color: var(--lab-text-mute);
  font-size: 11.5px;
  font-weight: 500;
  letter-spacing: 0.4px;
  /* 与右侧值基线对齐（值是 13px，标签 11.5px，不补会视觉上偏低） */
  padding-top: 1px;
}
.detail-value {
  color: var(--lab-text);
  font-family: var(--lab-mono);
  font-variant-numeric: tabular-nums;
  word-break: break-all;
  /* 长 ID / UA / 请求体可能超过抽屉宽度，给 flex/grid 项显式 min-width:0，
     否则 ellipsis / wrap 不生效，会把抽屉横向撑破 */
  min-width: 0;
}

/* ≤768px：标签列从固定 130px 改成整行块布局——抽屉压到 100% 视口后
   130+16+值仍可能在 390px 下把值挤成单字竖排。 */
@media (max-width: 768px) {
  .detail-grid {
    grid-template-columns: minmax(0, 1fr);
    row-gap: 10px;
  }
  .detail-label,
  .detail-value {
    width: 100%;
  }
}
/* 详情里的长文本（如 request body）单独放宽，等宽字体下会很长 */
.detail-value.pre {
  white-space: pre-wrap;
  line-height: 1.7;
  max-height: 320px;
  overflow-y: auto;
  background: var(--lab-surface-2);
  border: 1px solid var(--lab-border);
  border-radius: var(--lab-radius-8);
  padding: 10px 12px;
}
</style>
