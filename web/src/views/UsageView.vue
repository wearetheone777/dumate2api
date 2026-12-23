<template>
  <div class="page">
    <PageHeader title="用量统计">
      <template #sub>
        按时间、模型与密钥维度统计 Token 消耗与请求量
        <template v-if="lastRefresh"> · 更新于 {{ lastRefresh }}</template>
      </template>
      <template #actions>
        <!-- 通道跟随顶栏的全局切换，不在这里另设选择器——两处各有一个
             开关必然出现互相矛盾的状态。这里只显示当前在看哪条通道 -->
        <a-tag :color="isQw ? 'cyan' : 'blue'" class="mr-1">{{ chLabel }}</a-tag>
        <LabSelect label="统计窗口" v-model:value="days" size="small" style="width: 110px" :options="dayOptions" />
        <!-- 月度账单 CSV（P2-18）：按当前页面选的月份导出，BOM + 公式注入防护在服务端 -->
        <LabSelect label="账单月份" v-model:value="billMonth" size="small" style="width: 130px" :options="billMonthOptions" />
        <a-button size="small" class="ghost-btn" :loading="exporting" @click="exportMonthly">导出账单</a-button>
        <!-- 用量聚合表 CSV（批次二十）：客户端生成（BOM + 公式注入防护与月度账单同款） -->
        <a-dropdown>
          <a-button size="small" class="ghost-btn">导出 CSV</a-button>
          <template #overlay>
            <a-menu @click="exportCsvMenu">
              <a-menu-item key="daily">按天聚合</a-menu-item>
              <a-menu-item key="model">按模型</a-menu-item>
              <a-menu-item key="account">按账号</a-menu-item>
              <a-menu-item key="key">按密钥</a-menu-item>
            </a-menu>
          </template>
        </a-dropdown>
        <a-button size="small" class="ghost-btn" :loading="loading" @click="refresh">刷新</a-button>
        <TableDensitySwitch />
</template>
    </PageHeader>

    <!-- 读取失败横幅：失败后页面保留旧数据（或显示 —），没有它会读成「窗口内没有请求」 -->
    <ErrorBanner :message="loadErr">
      <template #description>统计数据来自网关埋点；可点右上角「刷新」重试。</template>
    </ErrorBanner>

    <!-- 顶部卡片 -->
    <a-row :gutter="[16, 16]">
      <a-col :xs="24" :sm="12" :xl="6">
        <StatCard title="今日请求" :value="data?.cards.today.requests ?? '—'"
          :value-style="{ color: 'var(--lab-primary)' }" :loading="loading && !data">
          {{ data ? compact(data.cards.today.tokens) : '—' }} Token
        </StatCard>
      </a-col>

      <a-col :xs="24" :sm="12" :xl="6">
        <StatCard title="本周请求" :value="data?.cards.week.requests ?? '—'"
          :value-style="{ color: 'var(--lab-warn)' }" :loading="loading && !data">
          {{ data ? compact(data.cards.week.tokens) : '—' }} Token
        </StatCard>
      </a-col>

      <a-col :xs="24" :sm="12" :xl="6">
        <a-card :bordered="false" class="h-full">
          <!-- 四条通道四种账：搭子是上游账单（今日实付）、千问是剩余积分、
               TRAE 是按账号独立的剩余额度、WorkBuddy 是套餐包合计（国际版订阅制无口径）。
               同一张卡按通道换语义，但都要标出数字来源，否则额度政策一变没人知道数字错在哪 -->
          <a-spin v-if="(isQw && loading && !qw) || (isTw && loading && !twLoaded) || (isWb && loading && !wbLoaded) || (isQd && loading && !qdLoaded) || (!isQw && !isTw && !isWb && !isQd && loading && !data)" size="small" />
          <template v-else>
            <a-statistic
              :title="isTw ? '剩余额度' : isQw ? '剩余积分' : isWb ? '剩余积分' : isQd ? '剩余积分' : '今日实付'"
              :value="isTw
                ? (twTotals.remain ?? '—')
                : isQw
                  ? (qw?.ok ? fmtQw(qw.total) : '—')
                  : isWb
                    ? (wbTotals.remain ?? '—')
                    : isQd
                      ? (qdTotal ?? '—')
                      : (data?.cards.today.consumed_points ?? '—')"
              :precision="isTw
                ? smartPrecision(twTotals.remain)
                : isQw
                  ? undefined
                  : isWb
                    ? smartPrecision(wbTotals.remain)
                    : isQd
                      ? smartPrecision(qdTotal)
                      : smartPrecision(data?.cards.today.consumed_points)"
              :value-style="isQw || isTw || isWb || isQd ? { color: 'var(--lab-primary)' } : undefined"
            />
            <div class="text-xs text-slate-500 mt-2">
              <template v-if="isTw">
                <!-- 国际版是订阅制（按请求数计）：没有积分口径，remain 恒 null。
                     「取不到」与「这个口径不适用」是两回事——国际视图里写
                     「取不到 TRAE 额度」会让人以为上游坏了（bsk 真机点击抓到） -->
                <template v-if="twIntlPlanName">
                  <a-tag color="purple" class="mr-1">{{ twIntlPlanName }}</a-tag>
                  订阅制·按请求数计，无积分口径
                </template>
                <template v-else-if="twTotals.remain != null">
                  按账号独立计算<template v-if="twTotals.limit">
                    · 上限合计 <span class="num">{{ fmtInt(twTotals.limit) }}</span>
                  </template>
                </template>
                <span v-else>取不到 TRAE 额度</span>
              </template>
              <template v-else-if="isQw">
                <template v-if="qw?.ok">
                  <!-- 2026-11-01 起上游不再发放每日免费额度（daily 池恒 0），
                       所以这里不再有「每日上限」的分母可标——只剩付费余额与刷新时刻 -->
                  <a-tag color="blue" class="qw-mini">付费</a-tag>
                  月度 + 长期
                  <template v-if="qw.resetAt"> · {{ fmtReset(qw.resetAt) }} 刷新</template>
                </template>
                <span v-else>{{ qw?.error || '取不到千问积分' }}</span>
              </template>
              <template v-else-if="isWb">
                <!-- 国际版是订阅制（按请求数计）：没有套餐包，与「取不到」是两回事 -->
                <template v-if="isIntlRegion() && wbLoaded && !wbRows.some((r) => r.total != null)">
                  <a-tag color="purple" class="mr-1">订阅制</a-tag>
                  按请求数计，无积分口径
                </template>
                <template v-else-if="wbTotals.remain != null">
                  billing 套餐包按账号独立
                  <template v-if="wbExpiring > 0">
                    · <span class="text-orange-700">7 天内到期 <span class="num">{{ wbExpiring }}</span></span>
                  </template>
                </template>
                <span v-else>取不到 WorkBuddy 额度</span>
              </template>
              <template v-else-if="isQd">
                <span v-if="qdCreditErr">取不到 Qoder 额度：{{ qdCreditErr }}</span>
                <template v-else-if="qdTotal != null">
                  签到/赠送 + 套餐额度（按当前区域账号合计）
                </template>
                <span v-else>取不到 Qoder 额度</span>
              </template>
              <template v-else-if="data">{{ data.cards.today.point_records }} 条计费记录</template>
              <span v-else>—</span>
            </div>
          </template>
        </a-card>
      </a-col>

      <a-col :xs="24" :sm="12" :xl="6">
        <StatCard title="活跃密钥" :value="data?.cards.active_keys ?? '—'"
          :value-style="{ color: 'var(--lab-ok)' }" :loading="loading && !data">
          主力模型 {{ data?.cards.top_model || '—' }}
        </StatCard>
      </a-col>
    </a-row>

    <!-- 首字延迟与缓存命中（P2-13）：数据源是分桶账本，明细滚走后趋势仍在。
         两个口径都刻意与「老日志现扫」不同：
           - TTFB 的分母只数**报了首字的请求**（老日志没这个字段），无样本显示「—」
           - 命中率的分母剔掉**缓存写入**（写入这轮没被读过，算进分母等于把预热轮
             当成没命中）；分母为 0 时显示「—」而不是 0% -->
    <a-card title="首字延迟与缓存命中" :bordered="false">
      <template #extra>
        <span v-if="days > 60" class="text-xs text-amber-600">
          {{ days }} 天窗口 · 此卡只覆盖最近 60 天（聚合账本上限）
        </span>
        <span v-else class="text-xs text-slate-400">分桶账本 · 含已折叠的历史</span>
      </template>
      <a-spin v-if="loading && !agg" size="small" />
      <template v-else-if="agg?.totals">
        <!-- 全部样本挤在同一桶时（低流量窗口常态），p50/p90/p95 三个 tile
             全等（≈250ms ×3），读起来像显示坏了。收成一行说明——数据信息
             一点不少（桶区间 + 样本数），只是不再重复三遍 -->
        <template v-if="ttfbSameBucket">
          <div class="text-sm mb-1">
            首字 p50 / p90 / p95 全部落在
            <b class="num">{{ ttfbRange(agg.totals.ttfb_p50) }}</b>
            桶（样本 <span class="num">{{ fmt(agg.totals.ttfb_samples || 0) }}</span>）
          </div>
        </template>
        <div v-else class="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div>
            <div class="block-label">首字 p50</div>
            <div class="num text-lg">{{ ttfbText(agg.totals.ttfb_p50) }}</div>
            <div class="text-xs text-slate-400">{{ ttfbRange(agg.totals.ttfb_p50) }}</div>
          </div>
          <div>
            <div class="block-label">首字 p90</div>
            <div class="num text-lg">{{ ttfbText(agg.totals.ttfb_p90) }}</div>
            <div class="text-xs text-slate-400">{{ ttfbRange(agg.totals.ttfb_p90) }}</div>
          </div>
          <div>
            <div class="block-label">首字 p95</div>
            <div class="num text-lg">{{ ttfbText(agg.totals.ttfb_p95) }}</div>
            <div class="text-xs text-slate-400">{{ ttfbRange(agg.totals.ttfb_p95) }}</div>
          </div>
        </div>
        <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mt-3">
          <div>
            <div class="block-label">首字均值 / 最慢</div>
            <div class="num text-lg">{{ ttfbText(agg.totals.ttfb_avg_ms) }}</div>
            <div class="text-xs text-slate-400">
              {{ agg.totals.ttfb_samples ? `最慢 ${fmtMs(agg.totals.ttfb_max_ms)}` : '没有首字样本' }}
            </div>
          </div>
          <div>
            <div class="block-label">首字 &gt; 3s 占比</div>
            <div class="num text-lg">{{ slowShare(agg.totals) }}</div>
            <div class="text-xs text-slate-400">
              样本 {{ fmt(agg.totals.ttfb_samples || 0) }} / 请求 {{ fmt(agg.totals.requests || 0) }}
            </div>
          </div>
        </div>
        <div class="mt-3 grid grid-cols-2 md:grid-cols-3 gap-3">
          <div>
            <div class="block-label">缓存命中率</div>
            <div class="num text-lg">{{ rateText(agg.totals.cache_hit) }}</div>
            <div class="text-xs text-slate-400">
              {{ agg.totals.cache_hit && agg.totals.cache_hit.reported === 0
                ? '窗口内没有通道上报缓存字段（不可知，不是 0%）'
                : '分母已排除缓存写入' }}
            </div>
          </div>
          <div>
            <div class="block-label">命中 / 分母</div>
            <div class="num text-sm">
              {{ compact(agg.totals.cache_hit?.numerator ?? 0) }} /
              <!-- 分母 0 = 一个样本都没有（后端 hitRateOf 在 denom 为 0 时把
                   rate 置 null）。显示「0」会被读成「0% 命中」——那是
                   「查了，全没命中」；此处是「压根没查」。两者不是一回事 -->
              {{ agg.totals.cache_hit?.denominator ? compact(agg.totals.cache_hit.denominator) : '—' }}
            </div>
          </div>
          <div>
            <div class="block-label">缓存写入</div>
            <div class="num text-sm">
              {{ compact(agg.totals.cache_creation_tokens ?? 0) }}
              <span class="text-xs text-slate-400">（{{ fmt(agg.totals.cache_creation_reported || 0) }} 条上报）</span>
            </div>
          </div>
        </div>
        <div class="text-xs text-slate-400 mt-2">
          首字延迟用 8 段直方图（250/500/1s/2s/5s/10s/30s），p50/p90/p95 是<b>段上界的近似值</b>，
          括号里给出真实区间；无样本时显示「—」，不按 0ms 报。
        </div>
      </template>
      <a-empty v-else :description="aggErr || '窗口内还没有分桶数据'" />
    </a-card>

    <!-- 今日概览：只有请求数与 token 说不清「今天跑得怎么样」，
         补上成功率、快慢与今日在用的模型 -->
    <a-card title="今日概览" :bordered="false">
      <a-spin v-if="loading && !data" size="small" />
      <a-empty v-else-if="!data || !data.cards.today.requests" :description="loadErr || '今天还没有请求'" />
      <template v-else>
        <a-descriptions :column="{ xs: 1, sm: 2, xl: 4 }" size="small" bordered>
          <a-descriptions-item label="请求数">
            <span class="num">{{ fmt(data.cards.today.requests) }}</span>
            <a-tag v-if="data.cards.today.failed" color="red" class="ml-1">
              失败 <span class="num">{{ data.cards.today.failed }}</span>
            </a-tag>
          </a-descriptions-item>
          <a-descriptions-item label="成功率">
            <span class="num" :class="successRateColor">{{ successRateText }}</span>
          </a-descriptions-item>
          <a-descriptions-item label="Token">
            <span class="num">{{ compact(data.cards.today.tokens) }}</span>
          </a-descriptions-item>
          <a-descriptions-item label="实付积分">
            <template v-if="data.cards.today.consumed_points !== null">
              <span class="num">{{ fmt(data.cards.today.consumed_points) }}</span>
              <span class="text-xs text-slate-400 ml-1">
                （<span class="num">{{ data.cards.today.point_records }}</span> 条）
              </span>
            </template>
            <!-- 千问的积分不进搭子上游账单：如实显示 —，不补 0
                 （会被读成「今天没花钱」），具体数字在下方「千问办公积分」卡 -->
            <span v-else class="text-slate-400">—</span>
          </a-descriptions-item>
          <a-descriptions-item label="平均耗时">
            <span class="num">{{ fmtMs(data.cards.today.avg_ms) }}</span>
          </a-descriptions-item>
          <a-descriptions-item label="平均首字">
            <template v-if="data.cards.today.avg_first_token_ms !== null">
              <span class="num">{{ fmtMs(data.cards.today.avg_first_token_ms) }}</span>
              <span class="text-xs text-slate-400 ml-1">
                （<span class="num">{{ data.cards.today.first_token_samples }}</span> 条样本）
              </span>
            </template>
            <span v-else class="text-slate-400">—</span>
          </a-descriptions-item>
          <a-descriptions-item label="输入 / 输出">
            <span class="num">{{ compact(data.cards.today.input_tokens) }}</span> /
            <span class="num">{{ compact(data.cards.today.output_tokens) }}</span>
          </a-descriptions-item>
          <a-descriptions-item label="流式请求">
            <span class="num">{{ fmt(data.cards.today.stream_count) }}</span>
          </a-descriptions-item>
        </a-descriptions>

        <div v-if="data.cards.today.models.length" class="mt-3">
          <div class="block-label">今日用量按模型</div>
          <div class="chip-list">
            <span v-for="m in data.cards.today.models" :key="m.model" class="usage-chip">
              <span class="usage-chip-name">{{ m.model }}</span>
              <span class="usage-chip-sep" />
              <span class="usage-chip-val num">{{ compact(m.tokens) }}</span>
            </span>
          </div>
        </div>

        <!-- 按通道：千问首帧实测 6.7s，与搭子混在同一均值里会让
             「平均首字延迟」既偏高又无法归因，所以分开列 -->
        <div v-if="data.by_channel?.length" class="mt-3">
          <div class="block-label">按通道</div>
          <div class="chip-list">
            <span
              v-for="c in data.by_channel"
              :key="c.id"
              class="usage-chip"
              :class="c.id === 'qwenwork' ? 'chip-cyan' : c.id === 'dumate' ? 'chip-blue' : ''"
            >
              <span class="usage-chip-name">{{ c.label }}</span>
              <span class="usage-chip-sep" />
              <span class="usage-chip-val num">{{ compact(c.total_tokens) }}</span>
              <span class="usage-chip-val num">{{ c.requests }} 次</span>
              <span v-if="c.avg_first_token_ms != null" class="usage-chip-dim">
                首字 {{ fmtMs(c.avg_first_token_ms) }}
              </span>
              <span v-if="c.failed" class="usage-chip-bad">失败 {{ c.failed }}</span>
            </span>
          </div>
          <div v-if="hasUntagged" class="text-xs text-slate-400 mt-1">
            「未标注」是分通道埋点上线前的历史记录，不并入任一通道。
          </div>
        </div>
      </template>
    </a-card>

    <!-- 全价请求洞察（hub v1.7.21 融合）：prompt ≥ 阈值且确认零缓存的请求——
         换前缀 / 新开会话 / 压缩后首轮的高成本形态，单行日志看不出来。 -->
    <a-card title="全价请求洞察" :bordered="false">
      <template #extra>
        <span class="text-xs text-slate-400">阈值 ≥ {{ compact(agg?.full_price?.threshold ?? 100000) }} prompt token 且确认零缓存</span>
      </template>
      <a-spin v-if="loading && !agg" size="small" />
      <template v-else-if="agg?.full_price && agg.full_price.requests > 0">
        <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div>
            <div class="block-label">请求次数</div>
            <div class="num text-lg">{{ fmt(agg.full_price.requests) }}</div>
          </div>
          <div>
            <div class="block-label">Prompt Token</div>
            <div class="num text-lg">{{ compact(agg.full_price.prompt_tokens) }}</div>
          </div>
          <div>
            <div class="block-label">占窗口 prompt 比例</div>
            <div class="num text-lg">{{ (agg.full_price.prompt_share * 100).toFixed(1) }}%</div>
          </div>
          <div>
            <div class="block-label">窗口内三段 Token</div>
            <div class="num text-sm">
              非缓存输入 {{ compact(agg.totals?.input_noncached_tokens ?? 0) }} /
              缓存命中 {{ compact(agg.totals?.cached_tokens ?? 0) }}
            </div>
          </div>
        </div>
        <div class="text-xs text-slate-400 mt-2">
          降本做法：保持会话前缀稳定（Qoder 已做前缀缓存亲和）、走压缩而不是重开会话；
          「确认零缓存」只统计上游回报了缓存字段且为 0 的成功请求——没回报的算未知，不虚增占比。
          积分占比不做：各通道积分口径不同且埋点无统一 credits 字段，不编数。
        </div>
      </template>
      <a-empty v-else :description="aggErr ? `读取失败，不能判断前缀复用情况：${aggErr}` : '窗口内没有全价请求——前缀复用良好'" />
    </a-card>

    <a-alert
      v-if="data"
      type="info"
      show-icon
      :message="data.note"
    />

    <!-- Token 消耗趋势 -->
    <a-card title="Token 消耗趋势" :bordered="false">
      <template #extra><span class="text-xs text-slate-400">按天聚合</span></template>
      <a-spin v-if="loading && !data" size="small" />
      <a-empty v-else-if="!data || !data.daily.length" :description="loadErr || '还没有请求记录'" />
      <div v-else ref="chartEl" class="usage-chart" role="img" aria-label="Token 每日消耗趋势图"></div>
    </a-card>

    <!-- 模型 Top 10（批次二十）：窗口内 Token 消耗前十，横向条形——
         按模型表是全量明细，这张图回答「大头在哪」 -->
    <a-card title="模型 Top 10" :bordered="false">
      <template #extra><span class="text-xs text-slate-400">窗口内 Token 消耗</span></template>
      <a-spin v-if="loading && !data" size="small" />
      <a-empty v-else-if="!data || !data.by_model.length" :description="loadErr || '窗口内没有请求'" />
      <div v-else ref="topChartEl" class="usage-chart usage-top-chart" role="img" aria-label="模型 Token 消耗 Top 10 条形图"></div>
    </a-card>

    <!-- 按模型 / 按密钥 -->
    <a-row :gutter="[16, 16]">
      <a-col :xs="24" :md="12">
        <a-card title="按模型" :bordered="false">
          <a-spin v-if="loading && !data" size="small" />
          <a-empty v-else-if="!data || !data.by_model.length" :description="loadErr || '窗口内没有请求'" />
          <a-table
            v-else
            :size="tableSize()"
            :pagination="{ pageSize: 10, size: 'small', showSizeChanger: false }"
            :data-source="data.by_model"
            :columns="modelColumns"
            row-key="model"
            :sticky="{ offsetHeader: 58 }"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'name'">
                <span class="font-mono text-xs">{{ record.model }}</span>
              </template>
              <template v-else-if="column.key === 'tokens'">
                <span class="num">{{ compact(record.total_tokens) }}</span>
              </template>
              <template v-else-if="column.key === 'requests'">
                <span class="num">{{ fmt(record.requests) }}</span>
                <a-tag v-if="record.failed" color="red" class="ml-1">{{ record.failed }}</a-tag>
              </template>
              <template v-else-if="column.key === 'ttfb'">
                <a-tooltip v-if="ttfbCell(record)" :title="ttfbCell(record)!.tip">
                  <span class="num text-xs">{{ ttfbCell(record)!.p50 }} / {{ ttfbCell(record)!.p90 }}</span>
                </a-tooltip>
                <span v-else class="text-xs text-slate-400">—</span>
              </template>
              <template v-else-if="column.key === 'images'">
                <a-tooltip v-if="imageCell(record)" :title="imageCell(record)!.tip">
                  <span class="num text-xs">{{ imageCell(record)!.n }} 请求</span>
                  <span v-if="imageCell(record)!.comp" class="num text-xs text-emerald-600 ml-1">压 {{ imageCell(record)!.comp }}</span>
                  <span v-if="imageCell(record)!.cache" class="num text-xs text-sky-600 ml-1">存 {{ imageCell(record)!.cache }}</span>
                </a-tooltip>
                <span v-else class="text-xs text-slate-400">—</span>
              </template>
            </template>
          </a-table>
        </a-card>
      </a-col>

      <a-col :xs="24" :md="12">
        <a-card title="按密钥" :bordered="false">
          <a-spin v-if="loading && !data" size="small" />
          <a-empty v-else-if="!data || !data.by_key.length" :description="loadErr || '窗口内没有请求'" />
          <a-table
            v-else
            :size="tableSize()"
            :pagination="false"
            :data-source="data.by_key"
            :columns="keyColumns"
            row-key="name"
          >
            <template #bodyCell="{ column, record }">
              <template v-if="column.key === 'name'">
                {{ record.name }}
              </template>
              <template v-else-if="column.key === 'tokens'">
                <span class="num">{{ compact(record.total_tokens) }}</span>
              </template>
              <template v-else-if="column.key === 'requests'">
                <span class="num">{{ fmt(record.requests) }}</span>
                <a-tag v-if="record.failed" color="red" class="ml-1">{{ record.failed }}</a-tag>
              </template>
            </template>
          </a-table>
          <div v-if="data && !data.cards.active_keys" class="text-xs text-slate-400 mt-2">
            窗口内没有登记密钥发起的请求（活跃密钥为 0）；若这期间跑过「聊天测试台」，
            它走管理端会话、不计 API Key。
          </div>
        </a-card>
      </a-col>
    </a-row>

    <!-- 按账号（请求日志口径，2026-12-16）：与下方搭子的「按账号积分消耗」
         （上游账单口径）是两回事——这里回答「哪个号跑的量、首字快不快」，
         那里回答「哪个号扣了多少积分」。两表并存、各标口径，不互相替代 -->
    <a-card title="按账号" :bordered="false">
      <template #extra><span class="text-xs text-slate-400">请求日志口径 · 非积分账单</span></template>
      <a-spin v-if="loading && !data" size="small" />
      <a-empty v-else-if="!data || !(data.by_account || []).length" :description="loadErr || '窗口内没有请求'" />
      <a-table
        v-else
        :size="tableSize()"
        :pagination="{ pageSize: 10, size: 'small', showSizeChanger: false }"
        :data-source="data.by_account"
        :columns="reqAccountColumns"
        row-key="name"
        :sticky="{ offsetHeader: 58 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'name'">
            <span class="text-xs">{{ record.name }}</span>
          </template>
          <template v-else-if="column.key === 'tokens'">
            <span class="num">{{ compact(record.total_tokens) }}</span>
          </template>
          <template v-else-if="column.key === 'requests'">
            <span class="num">{{ fmt(record.requests) }}</span>
            <a-tag v-if="record.failed" color="red" class="ml-1">{{ record.failed }}</a-tag>
          </template>
          <template v-else-if="column.key === 'ttfb'">
            <a-tooltip v-if="ttfbCell(record)" :title="ttfbCell(record)!.tip">
              <span class="num text-xs">{{ ttfbCell(record)!.p50 }} / {{ ttfbCell(record)!.p90 }}</span>
            </a-tooltip>
            <span v-else class="text-xs text-slate-400">—</span>
          </template>
          <template v-else-if="column.key === 'images'">
            <a-tooltip v-if="imageCell(record)" :title="imageCell(record)!.tip">
              <span class="num text-xs">{{ imageCell(record)!.n }} 请求</span>
              <span v-if="imageCell(record)!.comp" class="num text-xs text-emerald-600 ml-1">压 {{ imageCell(record)!.comp }}</span>
              <span v-if="imageCell(record)!.cache" class="num text-xs text-sky-600 ml-1">存 {{ imageCell(record)!.cache }}</span>
            </a-tooltip>
            <span v-else class="text-xs text-slate-400">—</span>
          </template>
        </template>
      </a-table>
    </a-card>

    <!-- 千问办公的积分池。与搭子的「按账号积分消耗」是两套账：
         千问的积分在 qwenwork.cn 的付费池里（每日免费额度上游已停发） -->
    <a-card v-if="isQw" title="千问办公积分" :bordered="false">
      <a-spin v-if="loading && !qw" size="small" />
      <a-empty v-else-if="!qw || !qw.ok" :description="withActionHint(qw?.error) || '取不到千问积分——先确认「账号管理」里有可用的千问办公账号'" />
      <template v-else>
        <a-row :gutter="[16, 16]">
          <a-col v-for="w in qw.wallets" :key="w.id" :xs="24" :sm="8" :span="6">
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
                  按有效期<template v-if="w.resetAt"> · {{ fmtReset(w.resetAt) }} 刷新</template>
                </template>
                <template v-else>充值 / 赠送</template>
              </div>
            </div>
          </a-col>
          <a-col :xs="24" :sm="8" :span="6">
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

        <!-- 消耗口径：只有「经本网关」这一套是实测的。
             「今日全部消耗（含客户端内对话）」需要「每日上限 − 余额」，
             而上游已不再发放每日额度（2026-11-01 起 daily 恒 0），推不出来。 -->
        <a-alert type="info" show-icon class="mt-3">
          <template #message>消耗口径</template>
          <template #description>
            <div>
              「今日消耗」= {{ fmtQw(qw.today.total) }} —— 只统计经过本网关转发的请求，
              按 req_id 逐条实测（前后余额差值）。
            </div>
            <div class="text-slate-400">
              在客户端 / 网页里直接对话的消耗不经过本网关，这里看不到；
              上游已停止发放每日免费额度，也无法再用「上限 − 余额」推算全天消耗。
            </div>
          </template>
        </a-alert>
      </template>
    </a-card>

    <!-- TRAE Work 的额度。与千问的三个池子、搭子的上游账单是三套账，
         不合并成一个「积分」区块——合并出来的数字没有任何一处对得上 -->
    <a-card v-if="isTw" title="TRAE Work 额度" :bordered="false">
      <a-spin v-if="loading && !twLoaded" size="small" />
      <!-- 三态：读取中 / 读取失败（twLoaded 还是 false） / 真没账号——
           网络故障被读成「没有账号」正是 TRAE 段踩过的坑 -->
      <a-empty v-else-if="!twRows.length" :description="twLoaded ? '还没有 TRAE Work 账号——到「账号管理」添加后这里会显示额度' : `读取 TRAE 额度失败：${withActionHint(twCreditErr) || '未知原因'}，可点右上角「刷新」重试`" />
      <template v-else>
        <a-table
          :size="tableSize()"
          :pagination="false"
          :data-source="twRows"
          :columns="twColumns"
          row-key="id"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'name'">
              {{ record.nickname || record.uid || '未命名' }}
              <div v-if="record.error" class="text-xs text-red-600">{{ record.error }}</div>
            </template>
            <template v-else-if="column.key === 'remain'">
              <!-- 国际版订阅制：积分口径恒 null，显示套餐名而不是 0 -->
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
            <template v-else-if="column.key === 'checkin'">
              <a-tag v-if="record.checkedIn == null" color="default">—</a-tag>
              <a-tag v-else :color="record.checkedIn ? 'green' : 'orange'">
                {{ record.checkedIn ? '已签到' : '未签到' }}
              </a-tag>
            </template>
          </template>
        </a-table>
        <div class="text-xs text-slate-400 mt-2">
          额度按账号独立，不共享；取不到时显示 —，不补 0。
          签到每日一次且幂等，重复执行不会多领。
        </div>
      </template>
    </a-card>

    <!-- WorkBuddy 的额度。与千问的三个池子、TRAE 的单一 credits 都是不同的账：
         国内是套餐包（各包独立到期），国际是订阅制（无积分口径） -->
    <a-card v-if="isWb" title="WorkBuddy 额度" :bordered="false">
      <a-spin v-if="loading && !wbLoaded" size="small" />
      <a-empty
        v-else-if="!wbRows.length"
        :description="wbLoaded ? `还没有${isIntlRegion() ? '国际' : '国内'}版账号——到「账号管理」添加后这里会显示额度` : `读取 WorkBuddy 额度失败：${withActionHint(wbCreditErr) || '未知原因'}，可点右上角「刷新」重试`"
      />
      <template v-else>
        <a-table
          :size="tableSize()"
          :pagination="false"
          :data-source="wbRows"
          :columns="wbColumns"
          row-key="id"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'name'">
              {{ record.nickname || record.uid || '未命名' }}
              <div v-if="record.error" class="text-xs text-red-600">{{ record.error }}</div>
            </template>
            <template v-else-if="column.key === 'region'">
              <a-tag :color="record.region === 'global' ? 'purple' : 'blue'" class="mr-0">
                {{ record.region === 'global' ? '国际' : '国内' }}
              </a-tag>
            </template>
            <template v-else-if="column.key === 'remain'">
              <!-- 国际版订阅制：没有套餐包，显示口径说明而不是 0 -->
              <span v-if="record.total == null" class="text-slate-400">—</span>
              <span v-else class="font-medium num">
                {{ record.totalPrecise != null ? record.totalPrecise : record.total }}
              </span>
            </template>
            <template v-else-if="column.key === 'expiring'">
              <span v-if="wbRowExpiring(record) > 0" class="num text-orange-700">
                {{ wbRowExpiring(record) }}
              </span>
              <span v-else class="text-slate-400">—</span>
            </template>
            <template v-else-if="column.key === 'checkin'">
              <a-tag v-if="record.unsupportedCheckin || record.region === 'global'" color="default">不支持</a-tag>
              <a-tag v-else-if="record.checkedIn == null" color="default">—</a-tag>
              <a-tag v-else :color="record.checkedIn ? 'green' : 'orange'">
                {{ record.checkedIn ? '已签到' : '未签到' }}
              </a-tag>
            </template>
          </template>
        </a-table>
        <div class="text-xs text-slate-400 mt-2">
          套餐包按账号独立，不共享；到期即作废，已用完的包不计入临期。
          取不到时显示 —，不补 0。
        </div>
      </template>
    </a-card>

    <!-- 按账号积分消耗：只有搭子有上游计费账单。直连通道的账在各自的
         池子里，挂一张空表出来只会让人以为「这条通道没消耗」 -->
    <a-card v-if="!isQw && !isTw && !isWb && !isQd" title="按账号积分消耗" :bordered="false">
      <div class="text-xs text-slate-500 mb-2">
        来自上游计费记录（{{ (data?.days ?? days) === 1 ? '今天' : `近 ${data?.days ?? days} 天` }}）——本地日志算不出扣费，单价在上游。
        <!-- 批次二十：命中预热缓存时必须标时间——缓存与实时混着看却不标，
             读的人无从判断数字新旧（keepalive 空闲时段与页面加载后台预热） -->
        <template v-if="data?.points_cache?.cached">
          · 数字缓存于 <span class="num">{{ data.points_cache.cached_at ? fmtTime(data.points_cache.cached_at) : '时间未知' }}</span>（后台自动预热）
        </template>
      </div>
      <a-spin v-if="loading && !data" size="small" />
      <template v-else-if="data && data.points_by_account?.length">
        <!-- 部分失败：账号行里的 error 已逐条标出，这里再给一条汇总——
             否则「合计」只算成功的账号，读者会把它当成全量，而失败账号
             的那一行被翻页藏起来时完全看不见 -->
        <a-alert
          v-if="data.points_by_account.some((r: any) => !r.ok)"
          type="warning" show-icon class="mb-2"
          :message="`${data.points_by_account.filter((r: any) => !r.ok).length} 个账号的积分账单读取失败——下方逐行标出，合计只覆盖成功账号`"
        />
        <a-table
          :size="tableSize()"
          :pagination="false"
          :data-source="data.points_by_account"
          :columns="accountColumns"
          row-key="id"
        >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'name'">
            {{ record.name }}
            <div v-if="!record.ok" class="text-xs text-red-600">{{ record.error }}</div>
          </template>
          <template v-else-if="column.key === 'consumed'">
            <span v-if="record.ok" class="num">{{ fmt(record.consumed_points) }}</span>
            <span v-else class="text-slate-400">—</span>
          </template>
          <template v-else-if="column.key === 'count'">
            <span v-if="record.ok" class="num">{{ fmt(record.count) }}</span>
            <span v-else class="text-slate-400">—</span>
          </template>
        </template>
      </a-table>
      </template>
      <a-empty v-else-if="data && !data.points_by_account?.length" description="上游没有返回按账号的积分账单" />
    </a-card>
  </div>
</template>

<script setup lang="ts">
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import LabSelect from '@/components/LabSelect.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PageHeader from '@/components/PageHeader.vue'
import StatCard from '@/components/StatCard.vue'
import ErrorBanner from '@/components/ErrorBanner.vue'
import { errText, withActionHint } from '@/utils/errText'
import client from '@/api/client'
import { smartPrecision } from '@/utils/statPrecision'
import { channelStore, CHANNELS, isTraework, isQwenwork, isWorkBuddy, isQoder, channelParam } from '@/stores/channel'
import { qoderApi } from '@/api/qoder'
import type { QoderCreditRow } from '@/api/qoder'
import { regionParam, regionStore, isIntlRegion } from '@/stores/region'
import { qwenworkApi } from '@/api/qwenwork'
import { traeworkApi } from '@/api/traework'
import { workbuddyApi } from '@/api/workbuddy'
import type { TraeworkCreditRow } from '@/api/traework'
import type { WorkBuddyCreditRow } from '@/api/workbuddy'
import type { QwCredits } from '@/api/qwenwork'
import type { UsageOverview } from '@/api/usage'
import { monthlyBillingApi } from '@/api/traeruntime'
import { App } from '@/components/antd'

const { message } = App.useApp()

// ECharts 按需引入：只加载柱状图需要的模块。
// 模块注册与实例创建统一在 utils/chartInit.ts（四页共用一份），
// 这里只 import 需要的函数——echarts 的运行时 import 因此留在**本页面**
// （路由级懒加载），不进首屏关键路径。
import type { ECharts } from '@/utils/chartInit'
import { ensureChart } from '@/utils/chartInit'
import { SERIES, INK, TOOLTIP_BASE, axisStyle, countAxis, exactNum, barSeries } from '@/utils/chartTheme'
import { quietError, clearQuietError } from '@/utils/quietToast'
import { useAutoRefresh } from '@/stores/ui'
import { fmtMs, compact, fmtQw, fmtInt, fmtTime, fmtTimeShort, fmtClock, fmtBytes } from '@/utils/format'
import { throttle } from '@/utils/debounce'
import { exportRowsCsv } from '@/utils/exportCsv'

const data = ref<UsageOverview | null>(null)
const loading = ref(false)
// 读取失败横幅：失败后页面保留旧数据（或显示 —），没有横幅会把「读取失败」
// 读成「窗口内没有请求」。auto-refresh 挂着 load()，报错走 quietError 去重
const loadErr = ref('')
const lastRefresh = ref('')
const days = ref(30)
// 月度账单：月份列表来自服务端账本（只列真有数据的月份），空 = 全量
const billMonth = ref('')
const billMonths = ref<string[]>([])
const exporting = ref(false)
const billMonthOptions = computed(() => [
  { label: '全部月份', value: '' },
  ...billMonths.value.map((m) => ({ label: m, value: m })),
])

async function loadBillMonths() {
  try {
    const { data } = await monthlyBillingApi.list()
    billMonths.value = data.months || []
  } catch { /* 账单入口故障不影响主视图 */ }
}

async function exportMonthly() {
  if (exporting.value) return
  exporting.value = true
  try {
    // 走 axios 拿 blob：浏览器直接打开 URL 会丢掉管理端会话错误语义
    const res = await client.get(monthlyBillingApi.exportUrl(billMonth.value, channelParam()), { responseType: 'blob' })
    const url = URL.createObjectURL(res.data)
    const a = document.createElement('a')
    a.href = url
    a.download = `dumate2api-billing-${billMonth.value || 'all'}.csv`
    a.click()
    URL.revokeObjectURL(url)
    message.success(`账单已导出：${billMonth.value || '全部月份'}（UTF-8 BOM）`)
  } catch (e: any) {
    message.error(errText(e, '导出失败'))
  } finally {
    exporting.value = false
  }
}

// ---- 用量聚合表 CSV（批次二十，客户端生成）----
// 公式注入防护 / BOM / 下载逻辑统一走 utils/exportCsv（轮次 13 建的共享设施，
// 本页是最后一份本地实现——两套拷贝迟早漂移）
function exportCsvMenu({ key }: { key: string | number }) {
  const d = data.value as any
  if (!d) { message.warning('还没有数据，先刷新一次'); return }
  const label = key === 'daily' ? '按天聚合' : key === 'model' ? '按模型' : key === 'account' ? '按账号' : '按密钥'
  let head: string[]
  let rows: (string | number)[][]
  if (key === 'daily') {
    head = ['日期', '请求数', 'Token', '失败数']
    rows = (d.daily || []).map((r: any) => [r.day, r.requests, r.total_tokens, r.failed])
  } else if (key === 'model' || key === 'account') {
    // 首字/图片列与表格同源（窗口现算的精确分位）。无样本导出空串而不是 0——
    // 一片 0 会被读成「首字 0ms」，与界面「—」同一纪律
    const idKey = key === 'model' ? '模型' : '账号'
    head = [idKey, '请求数', '输入 Token', '输出 Token', '总 Token', '失败数', '平均耗时ms',
      '首字样本', '首字均值ms', '首字p50', '首字p90',
      '图片请求', '压缩张数', '缓存命中张数', '图片字节', '压缩前字节']
    const src = key === 'model' ? (d.by_model || []) : (d.by_account || [])
    rows = src.map((r: any) => [
      key === 'model' ? r.model : r.name, r.requests, r.input_tokens, r.output_tokens,
      r.total_tokens, r.failed, r.avg_ms,
      r.ttfb_samples || 0, r.ttfb_samples ? r.avg_first_token_ms : '',
      r.ttfb_samples ? r.ttfb_p50 : '', r.ttfb_samples ? r.ttfb_p90 : '',
      r.image_requests || 0, r.image_compressed || 0, r.image_cached || 0,
      r.image_bytes || 0, r.image_bytes_before || 0,
    ])
  } else {
    head = ['密钥', '请求数', '输入 Token', '输出 Token', '总 Token', '失败数', '平均耗时ms']
    rows = (d.by_key || []).map((r: any) => [r.name, r.requests, r.input_tokens, r.output_tokens, r.total_tokens, r.failed, r.avg_ms])
  }
  // 空表只导出一行表头会被读成「导出坏了」；如实说这一维度没有行
  if (!rows.length) { message.warning(`「${label}」当前窗口没有可导出的行`); return }
  exportRowsCsv(
    `dumate2api-usage-${key}-${d.days ?? days.value}d.csv`,
    head,
    rows,
    (r) => r,
  )
  message.success(`已导出「${label}」${rows.length} 行（UTF-8 BOM）`)
}

// 全价请求洞察（/usage/agg 的 full_price 段）：与 overview 同窗口（days 天）。
// 聚合失败不挡用量主视图——静默给空，卡片回落到「没有全价请求」的空态。
interface FullPrice {
  threshold: number
  requests: number
  prompt_tokens: number
  prompt_share: number
}
/** TTFB 分位数：值是**段上界的近似**（直方图 8 段），lo/hi 是真实区间 */
interface TtfbPoint { ms: number; lo: number; hi: number | null }
interface AggTotals {
  requests?: number
  input_noncached_tokens?: number
  cached_tokens?: number
  /** 缓存写入（Anthropic 系才报）：命中率分母已剔掉它 */
  cache_creation_tokens?: number
  cache_creation_reported?: number
  // TTFB（P2-13）：无样本时是 null，**不是 0**
  ttfb_avg_ms?: number | null
  ttfb_samples?: number
  ttfb_min_ms?: number | null
  ttfb_max_ms?: number | null
  ttfb_slow?: number
  ttfb_p50?: TtfbPoint | null
  ttfb_p90?: TtfbPoint | null
  ttfb_p95?: TtfbPoint | null
  /** 命中率：分子分母都摊出来，页面直显、复核也直显 */
  cache_hit?: {
    numerator: number
    denominator: number
    fresh_tokens: number
    cache_write_tokens: number
    /** 这一行里有多少条请求的上游真的报了缓存字段：0 = 命中率不可知 */
    reported: number
    rate: number | null
  }
}
interface AggSnapshot {
  full_price?: FullPrice
  totals?: AggTotals
}
const agg = ref<AggSnapshot | null>(null)
// /usage/agg 失败时 agg 为 null，与「窗口内真的没有数据」同形——分开记账，
// 空态文案不能把一次读取失败断言成「前缀复用良好」这种正面结论。
const aggErr = ref('')

/** 首字分位数的显示：无样本是「—」（不是 0ms） */
function ttfbText(p?: TtfbPoint | number | null) {
  if (p == null) return '—'
  const ms = typeof p === 'number' ? p : p.ms
  return `≈ ${fmtMs(ms)}`
}
/** 分位数落在哪一段（直方图粒度），让「≈」有据可查 */
function ttfbRange(p?: TtfbPoint | null) {
  if (!p) return ''
  return p.hi == null ? `${fmtMs(p.lo)} 以上` : `${fmtMs(p.lo)}–${fmtMs(p.hi)}`
}
/** 三个分位数是否落在同一桶（低流量窗口常态，三 tile 全等无信息量） */
const ttfbSameBucket = computed(() => {
  const t = agg.value?.totals
  if (!t?.ttfb_p50 || !t?.ttfb_p90 || !t?.ttfb_p95) return false
  const same = (a: TtfbPoint, b: TtfbPoint) => a.lo === b.lo && a.hi === b.hi
  return same(t.ttfb_p50, t.ttfb_p90) && same(t.ttfb_p90, t.ttfb_p95)
})
/** 首字 > 3s 的占比：分母是**有首字样本**的请求，不是全部请求 */
function slowShare(t?: AggTotals | null) {
  const n = Number(t?.ttfb_samples || 0)
  // 没有首字样本时分母是 0：返回「—」而不是 `${0/n}%`——后者拼出来是光秃秃
  // 一个「%」，比「—」更难懂（第 6 轮只修了同文件缓存命中率的分母）
  if (!n || t?.ttfb_slow == null) return '—'
  return `${(((Number(t.ttfb_slow) || 0) / n) * 100).toFixed(1)}%`
}
/** 命中率：分母 0 时是 null → 显示「—」，不显示 0% */
function rateText(h?: AggTotals['cache_hit']) {
  if (!h || h.rate == null) return '—'
  return `${(h.rate * 100).toFixed(1)}%`
}

// 当前通道。**服务端按通道过滤**而不是前端筛已聚合的数字——
// 卡片、折线、按模型表都建立在同一批行上，前端筛只能筛掉表里的行，
// 顶部卡片的数字仍是全通道的，两者会对不上。
// 三条通道：搭子的扣费在上游账单里（pointsUsage）；千问的在 qwenwork.cn
// 的三个池子里；TRAE 的是每个账号独立的 credits。三套账互不相干，
// 不能合并显示——合并出来的数字没有任何一处对得上。
const isTw = computed(() => isTraework())
const isQw = computed(() => isQwenwork())
const isWb = computed(() => isWorkBuddy())
const isQd = computed(() => isQoder())
const chLabel = computed(() => CHANNELS.find((c) => c.id === channelStore.current)?.label || channelStore.current)

// 千问积分。它是**另一套账**：搭子的扣费在上游账单里（pointsUsage），
// 千问的在 qwenwork.cn 的三个池子里，两边互不相干，不能合并显示。
// 拉取在 load() 里与用量并行做。
const qw = ref<QwCredits | null>(null)

// TRAE 的额度：按账号独立。与千问的三个池子不同，这里只看「剩余多少」。
const twRows = ref<TraeworkCreditRow[]>([])
// 首次拉取完成前 twRows 为空不代表「没有账号」——空态要等 loaded 才能下结论
const twLoaded = ref(false)
/** TRAE / WorkBuddy 额度查询失败的原因（catch 吞成空数组，错误只在 data.error 里）。
    没有它，失败会被渲染成「还没有账号」 */
const twCreditErr = ref('')
const wbCreditErr = ref('')
const twTotals = computed(() => {
  let remain: number | null = null
  let limit: number | null = null
  for (const r of twRows.value) {
    if (r.remain != null) remain = (remain ?? 0) + r.remain
    if (r.limit != null) limit = (limit ?? 0) + r.limit
  }
  return { remain, limit }
})
// 国际版订阅制（按请求数计）没有积分口径：行里有 intlPlan 就说明这是订阅账号，
// 额度卡要显示套餐名而不是「取不到 TRAE 额度」（两回事）
const twIntlPlanName = computed(() => {
  const hit = twRows.value.find((r) => r.intlPlan)
  return hit ? hit.intlPlan!.name : ''
})

// WorkBuddy 的额度：按账号独立的套餐包（国内）或订阅制（国际）。
// 与 TRAE 同构但口径不同：没有 limit 分母，临期合计按包的 expireAt 算。
const wbRows = ref<WorkBuddyCreditRow[]>([])
// 首次拉取完成前 wbRows 为空不代表「没有账号」——空态要等 loaded 才能下结论
const wbLoaded = ref(false)
// Qoder 的积分卡（与 TREE/WB 同构：签到/赠送额度 + 套餐额度分池相加）
const qdCreditRows = ref<QoderCreditRow[]>([])
const qdLoaded = ref(false)
const qdCreditErr = ref('')
const qdTotal = computed(() => {
  let sum = 0
  let known = 0
  for (const r of qdCreditRows.value) {
    if (r.addOnQuota && r.addOnQuota.remaining != null) { sum += r.addOnQuota.remaining; known++ }
    if (r.userQuota && r.userQuota.remaining != null) { sum += r.userQuota.remaining; known++ }
  }
  return known ? Math.round(sum * 10000) / 10000 : null
})
const wbTotals = computed(() => {
  let remain: number | null = null
  let checked = 0
  for (const r of wbRows.value) {
    if (r.total != null) remain = (remain ?? 0) + (r.totalPrecise != null ? r.totalPrecise : r.total)
    if (r.checkedIn === true) checked++
  }
  return { remain, checked }
})
// 7 天内到期合计（已用完的包不计入——到期不构成损失）
const wbExpiring = computed(() => {
  const now = Date.now()
  let amount = 0
  for (const r of wbRows.value) {
    for (const p of r.packages || []) {
      if (p.expireAt && p.expireAt > now && p.expireAt <= now + 7 * 86400000 && p.remain > 0) {
        amount += p.remainPrecise != null ? p.remainPrecise : p.remain
      }
    }
  }
  return amount
})
const wbRowExpiring = (r: WorkBuddyCreditRow) => {
  const now = Date.now()
  let sum = 0
  for (const p of r.packages || []) {
    if (p.expireAt && p.expireAt > now && p.expireAt <= now + 7 * 86400000 && p.remain > 0) {
      sum += p.remainPrecise != null ? p.remainPrecise : p.remain
    }
  }
  return sum
}

const wbColumns = [
  { title: '账号', key: 'name', width: '28%' },
  { title: '区域', key: 'region', width: '10%' },
  { title: '套餐剩余', key: 'remain', width: '16%' },
  { title: '7 天内到期', key: 'expiring', width: '15%' },
  { title: '今日签到', key: 'checkin' },
]


// 额度刷新时刻（上游 active_wallet 的 valid_to = 月度额度刷新点）
const fmtReset = (s: string) => {
  const d = new Date(s)
  return Number.isFinite(d.getTime()) ? fmtTimeShort(d.getTime()) : s
}

// 「未标注」= channel 字段上线前的历史记录。不并入任一通道——那会让
// 搭子的历史数字凭空变大，而用户无从察觉。

// 已按单通道过滤时服务端不返回 by_channel（只会得到一行自己的数据），
// 此时不再显示「按通道」区块
const hasUntagged = computed(() => (data.value?.by_channel || []).some((c) => c.id === 'untagged'))

const dayOptions = [
  // 今天 = days=1（最近 24 小时滚动窗口，与请求日志页「近 24 小时」同口径；
  // 后端 clampInt 下限本来就是 1，无需后端改动）
  { label: '今天', value: 1 },
  { label: '近 3 天', value: 3 },
  { label: '近 7 天', value: 7 },
  { label: '近 30 天', value: 30 },
  { label: '近 90 天', value: 90 },
]

// 数值列可排序：窗口内模型/密钥按请求数或 Token 倒序看「大头在哪」，
// 不必在几十行里肉眼找最大值
const numSorter = (key: string) => (a: any, b: any) => (a[key] || 0) - (b[key] || 0)
// 首字/图片列（2026-12-16）：数据早就在请求行上，这里第一次按维度开列。
// 分位数是窗口现算的精确值（最近秩），与上方分桶卡的直方图近似值口径不同，
//  tooltip 里写明，免得两个 p50 被当成同一个数对不上。
const modelColumns = [
  { title: '模型', key: 'name' },
  { title: '请求', key: 'requests', width: '16%', sorter: numSorter('requests') },
  // 行字段是 total_tokens（后端 bucket 的口径）；写 'tokens' 会让比较恒为
  // 0-0，列上明明有排序箭头却永远不动
  { title: 'Token', key: 'tokens', width: '16%', sorter: numSorter('total_tokens') },
  { title: '首字 p50/p90', key: 'ttfb', width: '22%', sorter: numSorter('ttfb_p90') },
  { title: '图片', key: 'images', width: '14%', sorter: numSorter('image_requests') },
]
const keyColumns = [
  { title: '密钥', key: 'name' },
  { title: '请求', key: 'requests', width: '26%', sorter: numSorter('requests') },
  { title: 'Token', key: 'tokens', width: '26%', sorter: numSorter('total_tokens') },
]
// 按账号（请求日志口径）：哪个号跑了多少、首字快不快、图片压在哪个号上
const reqAccountColumns = [
  { title: '账号', key: 'name' },
  { title: '请求', key: 'requests', width: '16%', sorter: numSorter('requests') },
  { title: 'Token', key: 'tokens', width: '16%', sorter: numSorter('total_tokens') },
  { title: '首字 p50/p90', key: 'ttfb', width: '22%', sorter: numSorter('ttfb_p90') },
  { title: '图片', key: 'images', width: '14%', sorter: numSorter('image_requests') },
]
/** 首字单元格：无样本「—」（不是 0ms）；有样本带区间 tooltip 说明样本数 */
function ttfbCell(r: any) {
  if (!r.ttfb_samples) return null
  return { p50: fmtMs(r.ttfb_p50), p90: fmtMs(r.ttfb_p90), tip: `窗口内精确分位（最近秩），样本 ${r.ttfb_samples} 条；均值 ${fmtMs(r.avg_first_token_ms)}` }
}
/** 图片单元格：请求数 + 压缩/缓存分列；全零返回 null 显示「—」 */
function imageCell(r: any) {
  if (!r.image_requests) return null
  return { n: r.image_requests, comp: r.image_compressed, cache: r.image_cached, tip: `内联 ${fmtBytes(r.image_bytes)} / 压缩前 ${fmtBytes(r.image_bytes_before)}；压缩 ${r.image_compressed} 张、缓存命中 ${r.image_cached} 张` }
}
const accountColumns = [
  { title: '账号', key: 'name' },
  { title: '消耗积分', key: 'consumed', width: '24%' },
  { title: '计费记录', key: 'count', width: '20%' },
]
// TRAE 的额度表：剩余 / 上限 / 签到。没有「消耗积分」列——上游不给
// 逐笔账单，只有存量快照
const twColumns = [
  { title: '账号', key: 'name' },
  { title: '剩余额度', key: 'remain', width: '24%' },
  { title: '额度上限', key: 'limit', width: '24%' },
  { title: '今日签到', key: 'checkin', width: '20%' },
]

const fmt = (n: number) => fmtInt(n)

const successRateText = computed(() => {
  const r = data.value?.cards.today.success_rate
  return r === null || r === undefined ? '—' : r + '%'
})
const successRateColor = computed(() => {
  const r = data.value?.cards.today.success_rate ?? 0
  return r >= 99 ? 'text-green-700' : r >= 95 ? 'text-orange-700' : 'text-red-600'
})

const chartEl = ref<HTMLElement | null>(null)
let chartInst: ECharts | null = null
const topChartEl = ref<HTMLElement | null>(null)
let topChartInst: ECharts | null = null

// 模型 Top 10（批次二十）：横向条形，窗口内 Token 消耗前十——
// 按模型表是全量明细，这张图回答「大头在哪」。y 类目轴反转传值使
// 消耗最大的停在顶部（类目轴自下而上排）。
function renderTopChart() {
  if (!topChartEl.value || !data.value) return
  // 隐藏 tab（display:none）里宽高为 0，先 ensureChart 会触发 ECharts 零宽告警
  if (!topChartEl.value.clientWidth || !topChartEl.value.clientHeight) return
  topChartInst = ensureChart(topChartInst, topChartEl.value!)
  const rows = (data.value.by_model || []).slice(0, 10).slice().reverse()
  const labelWidth = (topChartEl.value?.clientWidth || 320) < 420 ? 72 : 150
  topChartInst.setOption({
    grid: { left: 8, right: 48, top: 8, bottom: 8, containLabel: true },
    tooltip: {
      ...TOOLTIP_BASE,
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: any[]) => {
        const p = params[0]
        const row = rows[p.dataIndex]
        if (!row) return ''
        return `<div style="color:${INK.muted};font-size:11px">${row.model}</div>`
          + `<div style="margin-top:2px">Token <b>${exactNum(row.total_tokens)}</b></div>`
          + `<div>请求 <b>${exactNum(row.requests)}</b>${row.failed ? ` · <span style="color:var(--lab-danger)">失败 ${exactNum(row.failed)}</span>` : ''}</div>`
      },
    },
    xAxis: countAxis(),
    yAxis: {
      type: 'category',
      data: rows.map((r) => r.model),
      ...axisStyle({ showGrid: false }),
      // axisLabel 是整体替换：只给 width/overflow 会丢掉 axisStyle 里的
      // 主题色与字号，深色下模型名变成 ECharts 默认灰、看不清
      axisLabel: { color: INK.muted, fontSize: 11, width: labelWidth, overflow: 'truncate' },
    },
    series: [barSeries({ data: rows.map((r) => r.total_tokens), color: SERIES[1] })],
  }, { notMerge: true })
}

function renderChart() {
  if (!chartEl.value || !data.value) return
  // 隐藏 tab（display:none）里宽高为 0，先 ensureChart 会触发 ECharts 零宽告警
  if (!chartEl.value.clientWidth || !chartEl.value.clientHeight) return
  chartInst = ensureChart(chartInst, chartEl.value!)

  const rows = data.value.daily
  chartInst.setOption({
    grid: { left: 60, right: 16, top: 12, bottom: 26 },
    tooltip: {
      ...TOOLTIP_BASE,
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: any[]) => {
        const row = rows[params[0].dataIndex]
        // 数值为主、名称次之：读者已经知道看的是哪一天，要的是数字
        return `<div style="color:${INK.muted};font-size:11px">${row.day}</div>`
          + `<div style="margin-top:2px">Token <b>${exactNum(row.total_tokens)}</b></div>`
          + `<div>请求 <b>${exactNum(row.requests)}</b></div>`
          + (row.failed ? `<div style="color:var(--lab-danger)">失败 <b>${exactNum(row.failed)}</b></div>` : '')
      },
    },
    xAxis: {
      type: 'category',
      data: rows.map((r) => r.day.slice(5)),
      ...axisStyle({ showGrid: false }),
    },
    yAxis: countAxis(),
    // 单序列用槽位 1 一种颜色即可，不做「越大越深」的值映射——
    // 那会把长度已经表达过的信息再用色相编码一遍，白白占掉唯一的颜色通道
    series: [barSeries({ data: rows.map((r) => r.total_tokens), color: SERIES[0] })],
  })
}

// 手动刷新走 loud 路径：quietError 会把连续失败去重吞掉，手动动作每次都要有反馈
function refresh() {
  clearQuietError('usage-overview')
  load()
}

// 竞态守卫：days/通道/区域/自动刷新四处都能并发触发，慢的旧响应晚到
// 会把 data/credits 覆盖成旧筛选条件的结果
let usageSeq = 0

async function load() {
  const seq = ++usageSeq
  loading.value = true
  // 每次加载都重置直连通道的「已取到」标志：切通道时旧值 true 会先闪一次空态
  twLoaded.value = false
  wbLoaded.value = false
  qdLoaded.value = false
  try {
    // 服务端按通道过滤。TRAE 走 channelParam() 而不是硬编码——
    // 加第四条通道时不该再来改这里。区域视图（顶栏切换）也一并传给后端
    const ch = channelParam()
    const r = regionParam()
    const rQ = r ? `&region=${r}` : ''
    // 额度与用量并行拉：两者互不依赖，串行只会白等一个来回
    const [usage, credits, aggRes] = await Promise.all([
      client.get(`/usage/overview?days=${days.value}&channel=${ch}${rQ}`),
      // 额度查询失败要把原因留下：catch 吞成空数组会让「查询失败」与
      // 「没有账号」长得一模一样（两者都是 0 行）
      isTw.value ? traeworkApi.credits(r as 'cn' | 'intl').catch((e: any) => ({ data: { count: 0, rows: [], error: errText(e, '查询失败') } }))
        : isQw.value ? qwenworkApi.credits().catch((e: any) => ({ data: { ok: false, error: errText(e, '取不到千问积分') } }))
        : isWb.value ? workbuddyApi.credits(r as 'cn' | 'intl').catch((e: any) => ({ data: { count: 0, rows: [], error: errText(e, '查询失败') } }))
        : isQd.value ? qoderApi.credits(r).catch((e: any) => ({ data: { count: 0, rows: [], error: errText(e, '查询失败'), summary: null } }))
        : Promise.resolve(null),
      // 全价窗口与 overview 对齐（hours=days*24）；失败不影响主视图
      // 聚合接口失败原因要留下：原来的 catch(() => null) 让「接口挂了」与
      // 「没有全价请求」长得一样，空态甚至会说「前缀复用良好」（假成功）
      // 区域视图同样传给聚合接口：TTFB/缓存/全价卡必须与 overview 同区域，
// 否则国际视图里会混进国内账号的样本
      client.get(`/usage/agg?hours=${days.value * 24}${ch ? `&channel=${ch}` : ''}${rQ}`).catch((e: any) => ({ errorText: errText(e) })),
    ])
    if (seq !== usageSeq) return // 旧条件的慢响应，作废
    data.value = usage.data
    aggErr.value = (aggRes as any)?.errorText || ''
    agg.value = (aggRes as any)?.data || null
    if (isTw.value) {
      twRows.value = (credits as any)?.data?.rows || []
      // credits 的 catch 吞成空数组：不区分就会把「查询失败」显示成
      // 「还没有 TRAE Work 账号」。错误行由后端塞在 data.error 里
      twCreditErr.value = (credits as any)?.data?.error || ''
      twLoaded.value = !twCreditErr.value
    } else if (isQw.value) qw.value = (credits as any).data
    else if (isWb.value) {
      wbRows.value = (credits as any)?.data?.rows || []
      wbCreditErr.value = (credits as any)?.data?.error || ''
      wbLoaded.value = !wbCreditErr.value
    } else if (isQd.value) {
      qdCreditRows.value = ((credits as any)?.data?.rows || []) as QoderCreditRow[]
      qdCreditErr.value = (credits as any)?.data?.error || ''
      qdLoaded.value = true
    }
    lastRefresh.value = fmtClock(Date.now())
    loadErr.value = ''
    clearQuietError('usage-overview')
    await nextTick()
    renderChart()
    renderTopChart()
  } catch (e: any) {
    // 旧窗口的慢失败不能盖到新窗口的横幅上（成功路径已有同款判废）
    if (seq !== usageSeq) return
    // 失败保留上一份数据（或显示 —），不把错误态伪装成加载态。
    // 横幅给一次性结论；toast 走 quietError 去重（auto-refresh 每 10s 重拉，
    // 不去重 = 接口一坏每分钟弹 6 条同样的 toast）。
    loadErr.value = withActionHint(errText(e, '读取用量统计失败'))
    quietError(message.error, 'usage-overview', loadErr.value)
    // 千问卡的错误说明由 qw.error 自带；这里不再重复弹。
  } finally {
    // 序号守卫：旧条件的慢响应已在上面 return，不能顺带把新请求的 spinner 关掉
    if (seq === usageSeq) loading.value = false
  }
}

const onResize = throttle(() => {
  chartInst?.resize()
  topChartInst?.resize()
}, 120)

watch(days, load)
// 切通道要重新拉数据（服务端过滤），不能只改前端显示
watch(() => channelStore.current, load)
// 切区域重拉（顶栏统一切换）：qoder/workbuddy/traework 的用量与额度按区域过滤；
// 搭子/千问没有国际版（regionParam 为空），不用重拉
watch(() => regionStore.current, () => { if (regionParam()) load() })

// 主题切换（夜间模式）重绘：canvas 读不到 CSS 变量，按新主题常量重建 option
function onThemePaint() {
  renderChart()
  renderTopChart()
}


// 自动刷新（P2-12）：注册后由顶栏的间隔开关驱动，卸载时自动注销
useAutoRefresh(load)
onMounted(() => {
  window.addEventListener('resize', onResize)
  window.addEventListener('lab:theme', onThemePaint)
  load()
  loadBillMonths()
})

onBeforeUnmount(() => {
  onResize.cancel()
  window.removeEventListener('resize', onResize)
  window.removeEventListener('lab:theme', onThemePaint)
  chartInst?.dispose()
  chartInst = null
  topChartInst?.dispose()
  topChartInst = null
})
</script>

<style scoped>
/* 裸图表容器改为 class：高度写进 CSS 后可按断点收缩，canvas 宽度仍 100%，
   ≤768px 下不会把卡片顶宽（原内联 style 无法被媒体查询覆盖）。 */
.usage-chart {
  height: 280px;
  width: 100%;
  min-width: 0;
}
.usage-top-chart {
  height: 300px;
}
@media (max-width: 768px) {
  .usage-chart {
    height: 200px;
  }
  .usage-top-chart {
    height: 240px;
  }
}

/* 小节标题：卡片内的分组标签 */
.block-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--lab-text-mute);
  letter-spacing: 0.6px;
  text-transform: uppercase;
  margin-bottom: 8px;
}

/* ---------- 用量 chip 列表：替代 AntD tag 的 flex-wrap 堆叠。
   名称与数值分区、等宽数字、悬停上浮——比一排色块更能读出「谁的用量大」 ---------- */
.chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.usage-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-radius: var(--lab-radius-sm);
  background: var(--lab-surface-2);
  border: 1px solid var(--lab-border);
  font-size: 12px;
  color: var(--lab-text-sub);
  transition: all 0.18s cubic-bezier(0.22, 1, 0.36, 1);
}
.usage-chip:hover {
  background: var(--lab-surface);
  border-color: var(--lab-border-strong);
  box-shadow: var(--lab-shadow-card);
  transform: translateY(-1px);
}
.usage-chip-name {
  font-weight: 500;
  color: var(--lab-text);
}
.usage-chip-sep {
  width: 1px;
  height: 12px;
  background: var(--lab-border-strong);
}
.usage-chip-val {
  font-size: 12px;
  color: var(--lab-text-sub);
}
.usage-chip-dim {
  font-size: 11px;
  color: var(--lab-text-mute);
}
.usage-chip-bad {
  font-size: 11px;
  color: var(--lab-danger);
  font-weight: 500;
}
/* 通道着色：淡底 + 同色边框，不再是实心色块 */
.usage-chip.chip-cyan {
  background: var(--lab-primary-dim);
  border-color: var(--lab-primary-line);
}
.usage-chip.chip-cyan .usage-chip-name {
  color: var(--lab-primary);
}
.usage-chip.chip-blue {
  background: var(--lab-info-dim);
  border-color: var(--lab-info-line);
}
.usage-chip.chip-blue .usage-chip-name {
  color: var(--lab-info);
}

/* 千问积分池 .qw-pool 系列已收敛到全局 style.css（三个页面共用），
   此处不再重复定义 */
</style>
