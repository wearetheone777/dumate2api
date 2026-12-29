<template>
  <div class="page">
    <!-- ============ TRAE Work：凭证自持，多账号可增删 ============ -->
    <TraeworkAccounts v-if="isTw" />

    <!-- ============ 千问办公：多账号池，凭证自持（可增删、可设主账号） ============ -->
    <QwenworkAccounts v-else-if="isQw" />

    <!-- ============ Qoder：多账号池，凭证自持（device flow，不需要客户端） ============ -->
    <QoderAccounts v-else-if="isQd" />

    <!-- ============ WorkBuddy：第五通道，双区域，登录流程后置期用导入 ============ -->
    <WorkBuddyAccounts v-else-if="isWb" />

    <!-- ============ 百度搭子：原有页面 ============ -->
    <template v-else>
    <PageHeader title="账号管理" sub="网页凭证账号池：签到、抽奖、积分与模型轮询">
      <template #actions>
        <TrashButton channel="dumate" @restored="load" />
        <TableDensitySwitch />
</template>
    </PageHeader>

    <a-alert type="info" show-icon>
      <template #message>百度搭子账号管理</template>
      <template #description>
        <div>签到、抽奖、积分都属于网页端（dumate.baidu.com），与本地代理网关是两套东西。</div>
        <div class="mt-1">
          登录态位于百度域（<code>baidu.com</code>），网页无法直接读取浏览器 cookie，
          所以添加账号时需要你手动复制一次。
        </div>
      </template>
    </a-alert>

    <a-card :bordered="false">
      <a-alert v-if="loadError" type="error" show-icon :message="loadError" class="mb-3" />
      <div class="card-head-row">
        <div>
          <span class="section-title">账号列表</span>
          <span class="hint-text ml-2">
            共 {{ accounts.length }} 个 · 启用 {{ enabledCount }} 个
          </span>
        </div>
        <a-space wrap>
          <a-tag v-if="readonly" color="default">viewer 只读</a-tag>
          <!-- load() 只在挂载/切通道/操作后触发：列表本身没有手动刷新入口，
               别处改了状态（如另一台设备登录）这里看不到。补一个与任务卡同款 -->
          <a-button size="small" class="ghost-btn" :loading="loading" @click="refresh">刷 新</a-button>
          <a-button v-if="!readonly" :loading="checkingAll" :disabled="!enabledCount" @click="checkinAll">
            一键签到
          </a-button>
          <!-- 每日奖励（2026-12-29 P47）：分享广场可自动领；新手引导只领
               「已就绪」的奖励，偏好选择仍需用户在客户端完成 -->
          <a-button v-if="!readonly" :loading="rewardingAll" :disabled="!enabledCount" @click="rewardAll">
            一键领每日奖励
          </a-button>
          <AccountTransferCard v-if="!readonly" @imported="load" />
          <a-button v-if="!readonly" type="primary" size="small" @click="openAdd">添加账号</a-button>
        </a-space>
      </div>

      <!-- 三态：首次加载中 / 读取失败（loadError，见页头横幅）/ 真没账号。
           原先「还没有添加账号」在加载与失败窗口都会出现，把「还不知道」
           和「确实没有」混成一件事 -->
      <a-spin v-if="loading && !accounts.length" size="small" />
      <a-empty v-else-if="loadError" :description="`读取账号失败：${loadError}`" />
      <a-empty v-else-if="!accounts.length" :description="readonly ? '还没有添加账号（viewer 无添加权限）' : '还没有添加账号'">
        <a-button v-if="!readonly" type="primary" @click="openAdd">添加第一个账号</a-button>
      </a-empty>

      <a-row v-else :gutter="[16, 16]">
        <!-- 响应式栅格：桌面三列（span 8），≤992px 两列，≤576px 单列。
             原先只写 :span="8"，窄屏下三列各只剩 ~120px，
             账号名/积分/操作按钮全被挤成竖排单字。 -->
        <a-col v-for="a in pageAccounts" :key="a.id" :xs="24" :sm="12" :lg="8" :span="8">
          <a-card size="small" :bordered="true" class="h-full">
            <div class="flex items-start justify-between">
              <div>
                <div class="font-medium">
                  {{ a.name }}
                  <a-tag v-if="!a.enabled" color="default" class="ml-1">已停用</a-tag>
                </div>
                <div class="text-xs text-slate-400 font-mono mt-1">
                  BDUSS …{{ a.cookie_summary.bduss_tail }}
                </div>
              </div>
              <a-switch
                :aria-label="`启用 ${a.name}`"
                size="small"
                :checked="a.enabled"
                :loading="toggling[a.id]"
                :disabled="readonly || toggling[a.id]"
                @change="(v: boolean) => toggle(a, v)"
              />
            </div>

            <a-alert
              v-if="a.last_error"
              type="error"
              :message="a.last_error"
              show-icon
              class="mt-2"
              style="padding: 4px 8px"
            />

            <!-- 临期角标（批次二十一）：expiring-snapshot 透出；搭子窗口 30 天 -->
            <div v-if="entryOf(a.id)" class="mt-2">
              <ExpiringTag :entry="entryOf(a.id)" :fresh="expFresh" :preferred="preferredOf(a.id)" :window-days="expWindow" />
            </div>

            <div class="mt-3 grid grid-cols-2 gap-2 text-sm">
              <div>
                <div class="text-xs text-slate-400">今日签到</div>
                <div class="flex flex-col gap-1">
                  <!-- 双端签到（2026-12-29 P45）：网页端与 PC 端各一行，各自独立 -->
                  <a-tag v-if="a.checkin.ends" :color="checkinColor(a.checkin.ends.web.last_result)">
                    网页端 · {{ checkinText(a.checkin.ends.web.last_result) }}
                  </a-tag>
                  <a-tag v-if="a.checkin.ends" :color="checkinColor(a.checkin.ends.pc.last_result)">
                    PC 端 · {{ checkinText(a.checkin.ends.pc.last_result) }}
                  </a-tag>
                  <a-tag v-else :color="checkinColor(a.checkin.last_result)">
                    {{ checkinText(a.checkin.last_result) }}
                  </a-tag>
                </div>
              </div>
              <div>
                <div class="text-xs text-slate-400">积分余额</div>
                <div class="num">{{ a.points ? fmt(a.points.left) : '—' }}</div>
              </div>
              <div>
                <div class="text-xs text-slate-400">本月已签</div>
                <div class="num">{{ a.checkin.sign_in_days?.length ?? '—' }} 天</div>
              </div>
              <div>
                <div class="text-xs text-slate-400">抽奖次数</div>
                <div class="num">{{ a.lottery.remaining ?? '—' }}</div>
              </div>
              <div>
                <div class="text-xs text-slate-400">每日奖励</div>
                <div class="text-xs leading-5">
                  <a-tag v-if="a.rewards?.share" size="small" :color="rewardColor(a.rewards.share)">
                    分享 {{ rewardShort(a.rewards.share) }}
                  </a-tag>
                  <a-tag v-if="a.rewards?.newbie" size="small" :color="rewardColor(a.rewards.newbie)">
                    引导 {{ rewardShort(a.rewards.newbie) }}
                  </a-tag>
                  <span v-if="!a.rewards" class="text-slate-400">—</span>
                </div>
              </div>
            </div>

            <div class="mt-3 flex flex-wrap gap-1">
              <a-button size="small" :loading="busy[a.id]" @click="refreshStatus(a)">刷新</a-button>
              <a-button v-if="!readonly" size="small" :loading="busy[a.id]" @click="checkin(a)">签到</a-button>
              <a-button v-if="!readonly" size="small" :loading="busy[a.id]" @click="reward(a)">领奖励</a-button>
              <a-popconfirm v-if="!readonly" title="确定用掉一次抽奖机会？" @confirm="draw(a)">
                <a-button size="small" :loading="busy[a.id]" :disabled="!a.lottery.remaining">抽奖</a-button>
              </a-popconfirm>
              <a-button
                v-if="!readonly"
                size="small"
                type="link"
                :title="a.proxy ? '已配置出站代理，点击修改' : '未配置出站代理，点击设置'"
                @click="openProxy(a)"
              >代理{{ a.proxy ? '（已配置）' : '' }}</a-button>
              <a-button size="small" type="link" @click="openDetail(a)">详情</a-button>
              <a-popconfirm v-if="!readonly" title="删除并移入回收站（30 天内可恢复）？" @confirm="remove(a)">
                <a-button size="small" type="link" danger>删除</a-button>
              </a-popconfirm>
            </div>
          </a-card>
        </a-col>
      </a-row>
      <div v-if="sortedAccounts.length > DEFAULT_PAGE_SIZE" class="mt-3 flex items-center justify-between">
        <span class="text-xs text-slate-400">
          第 {{ safeAccountPage }} / {{ accountPageCount }} 页，共 {{ sortedAccounts.length }} 个账号
        </span>
        <a-pagination
          size="small"
          :current="safeAccountPage"
          :page-size="accountPageSize"
          :page-size-options="PAGE_SIZE_TEXT"
          :total="sortedAccounts.length"
          show-size-changer
          show-quick-jumper
          @change="onAccountPageChange"
        />
      </div>
    </a-card>

    <!-- 任务执行历史不在这里。它和签到/抽奖记录是同一份数据（task-runner
         同时写 task-runs.jsonl 与统一记录流），已并入「积分明细 → 操作流水」。
         本页保留的是**操作台**：账号增删、跑任务、开轮询；记录是结果，
         放在操作台上会让「同一件事」在三个页面各有一个视图。
         跑完的即时反馈由上面的 lastRun 提示条给，历史去积分明细查。 -->

    <a-card title="任务与抽奖" :bordered="false">
      <div class="flex items-center justify-between mb-3 flex-wrap gap-2">
        <span class="text-xs text-slate-500">
          可自动完成：发提示词给模型（QUERY_INPUT）、体验技能（USE_SKILL）。
          其余任务网页端无法自动做。
        </span>
        <a-space wrap>
          <a-button size="small" :loading="loadingTasks" @click="refreshTasks">刷新</a-button>
          <a-button v-if="!readonly" size="small" :loading="runningTasks" @click="runTasks">跑任务</a-button>
          <a-popconfirm
            v-if="!readonly"
            :title="drawableCount ? `用掉 ${drawableCount} 个账号的抽奖次数？抽奖不可撤回。` : '当前没有可用的抽奖次数'"
            :description="drawableCount ? `只影响有剩余次数的 ${drawableCount} 个账号（共 ${accounts.length} 个），抽完即扣。` : '先跑任务赚次数，或检查账号抽奖状态是否已刷新。'"
            @confirm="drawAll"
          >
            <a-button type="primary" size="small" :loading="drawing" :disabled="!drawableCount">一键抽奖</a-button>
          </a-popconfirm>
        </a-space>
      </div>

      <a-alert v-if="tasksErr" type="error" show-icon class="mb-3"
        :message="`任务状态读取失败：${tasksErr}——下方表格是上次成功读取的数据`" />

      <a-alert
        v-if="lastRun"
        :type="lastRun.includes('异常') || lastRun.includes('失败') ? 'warning' : 'success'"
        show-icon
        class="mb-3"
        :message="lastRun"
      >
        <template v-if="taskRunDetail.length" #description>
          <ul class="pl-4 mb-0 text-xs">
            <li v-for="(l, i) in taskRunDetail" :key="i">{{ l }}</li>
          </ul>
        </template>
      </a-alert>

      <a-alert
        v-if="checkinDetail.length"
        :type="checkinDetail.some((l) => l.includes('失败')) ? 'warning' : 'success'"
        show-icon
        class="mb-3"
        message="最近一次批量签到（逐账号）"
      >
        <template #description>
          <ul class="pl-4 mb-0 text-xs">
            <li v-for="(l, i) in checkinDetail" :key="i">{{ l }}</li>
          </ul>
        </template>
      </a-alert>

      <a-alert
        v-if="rewardDetail.length"
        :type="rewardDetail.some((l) => l.includes('失败')) ? 'warning' : 'success'"
        show-icon
        class="mb-3"
        message="最近一次批量领取每日奖励（逐账号）"
      >
        <template #description>
          <ul class="pl-4 mb-0 text-xs">
            <li v-for="(l, i) in rewardDetail" :key="i">{{ l }}</li>
          </ul>
        </template>
      </a-alert>

      <div class="poll-bar flex items-center justify-between mb-3 p-3 rounded flex-wrap gap-2">
        <div>
          <div class="text-sm">
            <span class="font-medium">后台自动轮询</span>
            <a-tag :color="sched?.enabled ? 'green' : 'default'" class="ml-2">
              {{ sched?.enabled ? '已开启' : '已关闭' }}
            </a-tag>
          </div>
          <div class="text-xs text-slate-500 mt-1">
            <template v-if="sched?.enabled && sched.next_run_at">
              下次检查 {{ fmtTime(sched.next_run_at) }} ·
              间隔 {{ sched.minutes }} 分钟（±{{ (sched.jitter_ratio * 100) }}% 抖动）
            </template>
            <template v-else>
              开启后每隔一段时间检查有无可完成任务，自动完成并领取抽奖次数
            </template>
          </div>
        </div>
        <a-space wrap>
          <LabSelect
            label="签到时刻（分）"
            v-model:value="schedMinutes"
            size="small"
            style="width: 110px; max-width: 100%"
            :options="minuteOptions"
            :disabled="readonly"
          />
          <a-switch
            aria-label="启用自动签到排程"
            :checked="sched?.enabled"
            :loading="schedSaving"
            :disabled="readonly"
            @change="toggleSchedule"
          />
        </a-space>
      </div>

      <a-alert
        v-if="sched"
        type="info"
        show-icon
        class="mb-3"
        message="间隔是怎么定的"
      >
        <template #description>
          <ul class="pl-4 mb-0 text-xs">
            <li v-for="(r, i) in sched.rationale" :key="i">{{ r }}</li>
          </ul>
        </template>
      </a-alert>

      <a-table
        :size="tableSize()"
        :loading="loading"
        :pagination="false"
        :data-source="taskAccounts"
        :columns="accountTaskColumns"
        row-key="account_id"
        :sticky="{ offsetHeader: 58 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'name'">
            <div>{{ record.name }}</div>
            <div v-if="!record.ok" class="text-xs text-red-600">
              <LongErrorCell :message="record.error || '任务执行失败'" :limit="90" />
            </div>
          </template>
          <template v-else-if="column.key === 'tasks'">
            <div v-for="t in record.tasks" :key="t.task_id" class="text-xs leading-5">
              <!-- 用 AntD 图标而不是 ✓/○ 文本符号：符号字形随平台字体漂移，
                   emoji/符号在 Windows 与 Linux 上观感不一致 -->
              <span :class="t.done ? 'text-green-700' : 'text-slate-400'" class="inline-flex items-center">
                <CheckCircleOutlined v-if="t.done" />
                <ClockCircleOutlined v-else />
              </span>
              <span class="ml-1">{{ t.title }}</span>
              <span
                v-if="!t.done"
                class="ml-1 inline-block max-w-full truncate align-middle"
                :title="canAuto(t) ? '可自动' : notAutoReason(t)"
              >
                <a-tag :color="canAuto(t) ? 'blue' : 'default'" class="max-w-full">
                  {{ canAuto(t) ? '可自动' : notAutoReason(t) }}
                </a-tag>
              </span>
            </div>
          </template>
          <template v-else-if="column.key === 'draw'">
            <div class="num">{{ record.draw_remaining ?? '—' }} 次</div>
            <div class="text-xs text-slate-400 num">奖品 {{ record.my_prizes ?? '—' }} 个</div>
          </template>
        </template>
      </a-table>
    </a-card>

    <a-card title="模型网关" :bordered="false">
      <a-alert
        :type="poolErr ? 'error' : pool?.gateway_online ? 'success' : 'warning'"
        show-icon
        class="mb-3"
      >
        <template #message>
          <span v-if="poolErr">读取网关池状态失败：{{ poolErr }}——这不等于网关没启动</span>
          <span v-else-if="pool?.gateway_online">
            网关运行中 · 端口 {{ pool.gateway_port }} · 可用账号
            <!-- 网关在线但 health 缺失时如实显示「—」：后端在探测超时等
                 情况下给 null，补 0 会报出一个不存在的「0 / 0」 -->
            <template v-if="pool.health?.accounts_ready != null && pool.health?.accounts_total != null">
              {{ pool.health.accounts_ready }} / {{ pool.health.accounts_total }}
            </template>
            <template v-else>—</template>
          </span>
          <span v-else>
            网关未启动（端口 {{ pool?.gateway_port ?? 9080 }}）
          </span>
        </template>
        <template #description>
          <div v-if="poolErr">点「刷新」重试；下方账号表可能是上次成功读取的数据。</div>
          <div v-else-if="!pool?.gateway_online">
            启动方式：<code>pnpm start</code>（或 <code>start.bat</code> / <code>start-dev.bat</code>）。
            主网关默认就用这份网页凭证池跑模型，不需要额外的 9084 进程。
          </div>
          <div v-else>
            用下面的账号跑模型，多账号自动轮询。客户端把 Base URL 指向
            <code>http://127.0.0.1:{{ pool.gateway_port }}</code> 即可。
          </div>
        </template>
      </a-alert>

      <a-table
        :size="tableSize()"
        :pagination="false"
        :data-source="pool?.accounts ?? []"
        :columns="poolColumns"
        row-key="id"
        :sticky="{ offsetHeader: 58 }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'name'">
            <div>{{ record.name }}</div>
            <div v-if="record.last_error" class="text-xs text-red-600">
              {{ record.last_error }}
            </div>
          </template>
          <template v-else-if="column.key === 'enabled'">
            <a-tag :color="record.enabled ? 'green' : 'default'">
              {{ record.enabled ? '参与轮询' : '已排除' }}
            </a-tag>
          </template>
          <template v-else-if="column.key === 'points'">
            <span class="num">{{ record.points !== null ? fmt(record.points) : '—' }}</span>
          </template>
          <template v-else-if="column.key === 'action'">
            <!-- 测试会真实打一次模型（消耗积分），viewer 不给入口 -->
            <a-button
              v-if="!readonly"
              type="link"
              size="small"
              :loading="probing[record.id]"
              @click="probeModel(record)"
            >
              测试
            </a-button>
            <a-button
              v-if="!readonly"
              type="link"
              size="small"
              :loading="rateChecking[record.id]"
              @click="checkRateLimit(record)"
            >
              限流诊断
            </a-button>
          </template>
        </template>
      </a-table>
    </a-card>

    <!-- 添加账号 -->
    <a-modal
      v-model:open="addOpen"
      title="添加账号"
      :footer="null"
      width="min(560px, calc(100vw - 32px))"
      @cancel="onAddClose"
    >
      <a-tabs v-model:activeKey="addMode">
        <a-tab-pane key="browser" tab="浏览器登录（推荐）">
          <a-alert type="info" show-icon class="mb-3">
            <template #message>点下面的按钮会打开一个浏览器窗口</template>
            <template #description>
              在那个窗口里登录百度账号，程序检测到登录成功后会自动获取凭证并关闭窗口。
              无需手动复制任何东西。
            </template>
          </a-alert>

          <a-form layout="vertical">
            <a-form-item label="备注名称（可选）">
              <a-input v-model:value="form.name" aria-label="备注名称" placeholder="留空则用账号昵称" />
            </a-form-item>
          </a-form>

          <div v-if="loginSession && loginSession.status !== 'idle'" class="mb-3">
            <a-alert
              :type="loginAlertType"
              show-icon
              :message="loginAlertText"
            />
          </div>

          <a-space>
            <a-button
              type="primary"
              :loading="loginSession?.status === 'waiting'"
              :disabled="loginSession?.status === 'waiting'"
              @click="startBrowserLogin"
            >
              {{ loginSession?.status === 'waiting' ? '等待登录中…' : loginSession?.status === 'timed_out' ? '重新发起登录' : '打开登录窗口' }}
            </a-button>
            <a-button
              v-if="loginSession?.status === 'waiting'"
              :loading="canceling"
              :disabled="canceling"
              @click="cancelBrowserLogin"
            >
              取消
            </a-button>
          </a-space>

          <div v-if="loginInfoErr" class="text-xs text-red-600 mt-2">
            登录器状态读取失败：{{ loginInfoErr }}——浏览器登录不可用，请改用「手动粘贴」
          </div>
          <div v-else-if="!browserAvailable" class="text-xs text-red-600 mt-2">
            未检测到可用浏览器，请改用右侧的「手动粘贴」
          </div>
        </a-tab-pane>

        <a-tab-pane key="manual" tab="手动粘贴">
          <a-alert v-if="loginInfoErr" type="warning" show-icon class="mb-3"
            :message="`登录页信息读取失败：${loginInfoErr}`"
            description="仍可手动在浏览器打开目标站点登录后复制 Cookie；自动登录步骤不可用。" />
          <a-alert v-else type="warning" show-icon class="mb-3">
            <template #message>
              <a :href="loginUrl" target="_blank" rel="noopener">① 点此打开登录页 →</a>
            </template>
            <template #description>
              <ol class="pl-4 mb-0 mt-1 text-xs">
                <li v-for="(s, i) in loginSteps" :key="i">{{ s }}</li>
              </ol>
            </template>
          </a-alert>

          <a-form layout="vertical">
            <a-form-item label="备注名称">
              <a-input v-model:value="form.name" aria-label="备注名称" placeholder="留空则用账号昵称" />
            </a-form-item>
            <a-form-item label="Cookie" required>
              <a-textarea
                v-model:value="form.cookie"
                aria-label="Cookie"
                :rows="5"
                placeholder="粘贴完整 Cookie，必须包含 BDUSS=..."
              />
            </a-form-item>
            <a-form-item v-if="verifyResult">
              <a-alert
                :type="verifyResult.ok ? 'success' : 'error'"
                :message="verifyResult.ok
                  ? `验证通过：${verifyResult.nickname || verifyResult.uid}`
                  : `验证失败：${verifyResult.error}`"
                show-icon
              />
            </a-form-item>
          </a-form>
          <a-button type="primary" :loading="saving" block @click="saveManual">
            验证并添加
          </a-button>
        </a-tab-pane>

        <a-tab-pane key="desktop" tab="桌面端直读（最简）">
          <a-alert type="info" show-icon class="mb-3">
            <template #message>读本机 DuMate 客户端的登录态，一键导入</template>
            <template #description>
              解密 <code>%APPDATA%\qianfan-desktop-app\auth.json</code>（排布实测见
              <code>src/auth-import.js</code>）——无需装客户端的机器用不了这个方式，
              改走「手动粘贴」。默认只导当前激活账号；可勾选导入全部已登录 profile。
              重复导入按 uid（bceAccountId）优先、BDUSS 尾兜底去重，不会串号覆盖。
            </template>
          </a-alert>

          <a-form layout="vertical">
            <a-form-item label="备注名称（可选）">
              <a-input v-model:value="form.name" aria-label="备注名称" placeholder="留空则用账号昵称" />
            </a-form-item>
            <a-form-item>
              <a-checkbox v-model:checked="desktopImportAll">
                导入客户端已登录的全部账号（多 profile）
              </a-checkbox>
            </a-form-item>
          </a-form>

          <a-button type="primary" :loading="desktopImporting" block @click="importDesktop">
            一键导入桌面端登录态
          </a-button>
          <div v-if="desktopImportResult" class="text-xs mt-2" :class="desktopImportResult.ok ? 'text-emerald-600' : 'text-red-600'">
            {{ desktopImportResult.text }}
          </div>

          <a-divider class="my-4">Docker / 服务器部署：上传 auth.json</a-divider>
          <a-alert type="info" show-icon class="mb-3">
            <template #message>本机没有 DuMate 客户端时，上传客户端目录里的两个文件</template>
            <template #description>
              <div>
                选 <code>auth.json</code> 与同目录的隐藏文件 <code>.cookie-key</code>
                （Windows 里需先在资源管理器开启「显示隐藏的项目」）。
              </div>
              <div class="mt-1">
                后端用 <code>.cookie-key</code> 解密，<b>按 bceAccountId 更新已有账号</b>，不会重复新建；
                上传内容只在内存里处理、不落额外文件，响应与审计不回显 cookie。
              </div>
            </template>
          </a-alert>
          <div class="grid gap-3 md:grid-cols-2">
            <div>
              <div class="text-xs text-slate-400 mb-1">auth.json</div>
              <a-upload :show-upload-list="false" accept=".json,application/json" :before-upload="onAuthFile">
                <a-button size="small" :disabled="readonly">选择 auth.json</a-button>
              </a-upload>
              <div class="text-xs text-slate-400 mt-1">{{ authFileName || '未选择' }}</div>
            </div>
            <div>
              <div class="text-xs text-slate-400 mb-1">.cookie-key（二进制，按 base64 上传）</div>
              <a-upload :show-upload-list="false" accept="*" :before-upload="onCookieKeyFile">
                <a-button size="small" :disabled="readonly">选择 .cookie-key</a-button>
              </a-upload>
              <div class="text-xs text-slate-400 mt-1">{{ cookieKeyFileName || '未选择' }}</div>
            </div>
          </div>
          <a-button
            type="primary"
            class="mt-3"
            :loading="authUploading"
            :disabled="readonly || !authText || !cookieKeyB64"
            @click="uploadAuth"
          >
            上传并导入
          </a-button>
          <div v-if="authUploadResult" class="text-xs mt-2" :class="authUploadResult.ok ? 'text-emerald-600' : 'text-red-600'">
            {{ authUploadResult.text }}
          </div>

          <a-divider class="my-4">本机 auth.json 变化后自动续 cookie（默认关）</a-divider>
          <div class="flex flex-wrap items-center gap-2">
            <label class="flex items-center gap-2">
              <span class="text-xs">启用自动同步</span>
              <a-switch v-model:checked="syncEnabled" size="small" :disabled="readonly" />
            </label>
            <a-input
              v-model:value="syncDir"
              size="small"
              aria-label="auth.json 目录"
              placeholder="留空=默认 %APPDATA%\qianfan-desktop-app"
              style="max-width: 320px"
              :disabled="readonly"
            />
            <a-button size="small" :loading="syncSaving" :disabled="readonly" @click="saveSync">保存</a-button>
            <a-button size="small" :loading="syncRunning" :disabled="readonly" @click="runSyncNow">立即同步</a-button>
          </div>
          <div class="text-xs text-slate-400 mt-1">{{ syncInfoText }}</div>
        </a-tab-pane>
      </a-tabs>
    </a-modal>

    <!-- 账号详情 -->
    <a-drawer
      v-model:open="detailOpen"
      :title="`账号详情 · ${detail?.name ?? ''}`"
      width="min(640px, calc(100vw - 32px))"
    >
      <a-spin :spinning="detailLoading">
        <a-alert v-if="detailError" type="error" show-icon class="mb-3" :message="detailError"
          description="详情读取失败；关闭抽屉重试，或先刷新账号状态。" />
        <template v-else-if="detail">
          <a-alert
            v-if="detail.expired"
            type="error"
            show-icon
            message="登录态已失效，请删除后重新添加"
            class="mb-3"
          />

          <!-- 三个上游查询各自可能失败且以 200 + {error} 返回。失败时不能继续
               渲染 has_issued/throttled/remaining_draws——那些字段缺省会被读成
               「未签到 / 正常 / 0 次」，把一次读取故障说成结论。 -->
          <a-alert v-if="detail.checkin?.error" type="warning" show-icon class="mb-4"
            :message="`签到数据读取失败：${detail.checkin.error}`" />
          <a-descriptions v-else title="签到（双端）" :column="2" size="small" bordered class="mb-4">
            <a-descriptions-item label="网页端">
              <a-tag :color="detail.checkin.has_issued ? 'green' : 'orange'">
                {{ detail.checkin.has_issued ? '已签到' : '未签到' }}
              </a-tag>
              <span class="ml-2 text-xs text-slate-400">
                累计 {{ detail.checkin.total_times ?? '—' }} 次 ·
                本月 {{ detail.checkin.sign_in_days?.length ?? 0 }} 天 ·
                {{ detail.checkin.month_points ?? '—' }} 积分
              </span>
            </a-descriptions-item>
            <a-descriptions-item label="PC 端">
              <template v-if="detail.checkin.pc && !detail.checkin.pc.error">
                <a-tag :color="detail.checkin.pc.has_issued ? 'green' : 'orange'">
                  {{ detail.checkin.pc.has_issued ? '已签到' : '未签到' }}
                </a-tag>
                <span class="ml-2 text-xs text-slate-400">
                  累计 {{ detail.checkin.pc.total_times ?? '—' }} 次 ·
                  本月 {{ detail.checkin.pc.sign_in_days?.length ?? 0 }} 天 ·
                  {{ detail.checkin.pc.month_points ?? '—' }} 积分
                </span>
              </template>
              <span v-else class="text-xs text-slate-400">
                {{ detail.checkin.pc?.error || '未查询' }}
              </span>
            </a-descriptions-item>
          </a-descriptions>

          <!-- 每日奖励（2026-12-29 P47）：本地账本只覆盖「本系统领到的」；
               在客户端里直接领过的不在这里，必须如实说明 -->
          <a-descriptions title="每日奖励（分享广场 / 新手引导）" :column="2" size="small" bordered class="mb-4">
            <a-descriptions-item label="今天已入账">
              <template v-if="detail.rewards?.today?.length">
                <a-tag v-for="(r, i) in detail.rewards.today" :key="i" :color="r.kind === 'share' ? 'green' : 'purple'">
                  {{ r.kind === 'share' ? '分享广场' : '新手引导' }}
                  {{ r.points == null ? '积分未知' : `+${r.points}` }}
                </a-tag>
              </template>
              <span v-else class="text-xs text-slate-400">
                没有记录（本系统今日未领；在客户端里领的看不到）
              </span>
            </a-descriptions-item>
            <a-descriptions-item label="最近一次结果">
              <template v-if="detail.rewards?.last?.last_at">
                <div class="text-xs">
                  {{ fmtTime(detail.rewards.last.last_at) }}
                </div>
                <div v-if="detail.rewards.last.share" class="text-xs">
                  分享广场：{{ rewardShort(detail.rewards.last.share) }}
                  <span v-if="detail.rewards.last.share.error" class="text-slate-400">
                    · {{ detail.rewards.last.share.error }}
                  </span>
                </div>
                <div v-if="detail.rewards.last.newbie" class="text-xs">
                  新手引导：{{ rewardShort(detail.rewards.last.newbie) }}
                  <span v-if="detail.rewards.last.newbie.error" class="text-slate-400">
                    · {{ detail.rewards.last.newbie.error }}
                  </span>
                </div>
              </template>
              <span v-else class="text-xs text-slate-400">—</span>
            </a-descriptions-item>
          </a-descriptions>

          <div v-if="!detail.checkin?.error" class="mb-4">
            <div class="text-sm font-medium mb-2">本月签到日历</div>
            <div class="flex flex-wrap gap-1">
              <a-tag
                v-for="d in monthDays"
                :key="d.day"
                :color="d.signed ? 'green' : 'default'"
                :title="d.day"
              >
                {{ d.label }}
              </a-tag>
            </div>
          </div>

          <a-alert v-if="detail.points?.error" type="warning" show-icon class="mb-4"
            :message="`积分数据读取失败：${detail.points.error}`" />
          <a-descriptions v-else title="积分" :column="2" size="small" bordered class="mb-4">
            <a-descriptions-item label="可用余额">
              <span class="num">{{ detail.points.left ?? '—' }}</span>
            </a-descriptions-item>
            <a-descriptions-item label="累计总量">
              {{ detail.points.total ?? '—' }}
            </a-descriptions-item>
            <a-descriptions-item label="已用">
              {{ detail.points.used ?? '—' }}
            </a-descriptions-item>
            <a-descriptions-item label="限流">
              <a-tag :color="detail.points.throttled ? 'red' : 'green'">
                {{ detail.points.throttled ? '受限' : '正常' }}
              </a-tag>
            </a-descriptions-item>
          </a-descriptions>

          <a-alert v-if="detail.lottery?.error" type="warning" show-icon class="mb-4"
            :message="`抽奖数据读取失败：${detail.lottery.error}`" />
          <a-descriptions v-else title="抽奖" :column="2" size="small" bordered class="mb-4">
            <a-descriptions-item label="剩余次数">
              {{ detail.lottery.remaining_draws ?? 0 }}
            </a-descriptions-item>
            <a-descriptions-item label="我的奖品">
              {{ detail.lottery.my_prizes?.length ?? 0 }} 个
            </a-descriptions-item>
          </a-descriptions>

          <div v-if="!detail.lottery?.error && detail.lottery.prizes?.length" class="mb-4">
            <div class="text-sm font-medium mb-2">奖品池</div>
            <a-table
              :size="tableSize()"
              :pagination="false"
              :data-source="detail.lottery.prizes"
              :columns="prizeColumns"
              row-key="id"
            />
          </div>

          <div v-if="Array.isArray(detail.tasks) && detail.tasks.length" class="mb-4">
            <div class="text-sm font-medium mb-2">任务</div>
            <a-table
              :size="tableSize()"
              :pagination="false"
              :data-source="detail.tasks"
              :columns="taskColumns"
              row-key="task_id"
            >
              <template #bodyCell="{ column, record }">
                <template v-if="column.key === 'done'">
                  <a-tag :color="record.done ? 'green' : 'default'">{{ record.done ? '已完成' : '未完成' }}</a-tag>
                </template>
              </template>
            </a-table>
          </div>
        </template>
      </a-spin>
    </a-drawer>

    <!-- 出站代理编辑（per-account）：留空 = 走全局默认（无全局则直连）。
         后端 normalizeProxyField 归一化，非法 URL 会 400；显示的是脱敏形态
         （带 user:pass 的代理不出明文），重新输入完整地址即可覆盖。 -->
    <a-modal v-model:open="proxyOpen" :title="`出站代理：${proxyTarget?.name || ''}`" :confirm-loading="proxySaving" @ok="saveProxy">
      <a-form layout="vertical">
        <a-form-item
          label="代理地址"
          extra="支持 http/https/socks5，可带 user:pass；留空清除，走全局默认。当前显示为脱敏形态，覆盖请输入完整地址。"
        >
          <a-input
            v-model:value="proxyForm.proxy"
            aria-label="代理地址"
            placeholder="如 http://user:pass@127.0.0.1:7890 或 socks5://127.0.0.1:1080"
          />
        </a-form-item>
      </a-form>
      <div class="text-xs text-slate-400">
        该代理只影响这个账号的出站请求（签到/查余额/模型调用），用于多账号出口 IP 隔离；
        配置非法会在保存时报错，绝不静默回退直连。
      </div>
    </a-modal>

    <!-- 会话浏览器：网页端只读查询（会话/项目/connector），与账号管理同源凭证 -->
    <SessionBrowser />

    </template>
  </div>
</template>

<script setup lang="ts">
import { errText } from '@/utils/errText'
import { tableSize } from '@/stores/table'
import TableDensitySwitch from '@/components/TableDensitySwitch.vue'
import { CheckCircleOutlined, ClockCircleOutlined } from '@ant-design/icons-vue'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import LabSelect from '@/components/LabSelect.vue'
import PageHeader from '@/components/PageHeader.vue'
import TrashButton from '@/components/TrashButton.vue'
import ExpiringTag from '@/components/ExpiringTag.vue'
import LongErrorCell from '@/components/LongErrorCell.vue'
import { useExpiring } from '@/utils/expiringBadge'
import { App } from '@/components/antd'
import { quietError, clearQuietError } from '@/utils/quietToast'
import client from '@/api/client'
import { channelStore, isTraework, isQwenwork, isQoder, isWorkBuddy } from '@/stores/channel'
import TraeworkAccounts from '@/components/traework/TraeworkAccounts.vue'
import QwenworkAccounts from '@/components/qwenwork/QwenworkAccounts.vue'
import QoderAccounts from '@/components/qoder/QoderAccounts.vue'
import WorkBuddyAccounts from '@/components/workbuddy/WorkBuddyAccounts.vue'
import SessionBrowser from '@/components/SessionBrowser.vue'
import AccountTransferCard from '@/components/AccountTransferCard.vue'
import type {
  WebAccount, AccountStatus, PoolData, PoolAccount, CheckinEndResult,
  AuthUploadResult, DesktopSyncInfo, DesktopSyncState,
} from '@/api/webaccounts'
import { rewardShort, rewardColor, rewardLine } from '@/utils/dailyRewards'
import { isAdmin } from '@/stores/auth'
import { fmtNum, fmtTime } from '@/utils/format'
import { DEFAULT_PAGE_SIZE, PAGE_SIZE_OPTIONS, pageCount, clampPage, pageSlice } from '@/utils/paging'

// message 走 App.useApp() 的实例（App.vue 已包 <a-app>），静态 import 拿不到上下文
const { message } = App.useApp()

// viewer 是只读角色：服务端对所有写操作一律 403。这里把写按钮藏掉——
// 满屏可点、点了才报错是误导（实测 viewer 视角整页全是可点写按钮）。
// 读操作（刷新/详情/回收站查看）保留。
const readonly = computed(() => !isAdmin.value)

// 三条通道三种账号形态：搭子是网页凭证池、千问与 TRAE 都是凭证自持可增删。
// 后两者的数据由各自的子组件自己拉（字段与搭子不同），这里只做分支。
const isTw = computed(() => isTraework())
const isQw = computed(() => isQwenwork())
const isQd = computed(() => isQoder())
const isWb = computed(() => isWorkBuddy())

const accounts = ref<WebAccount[]>([])
/** load() 原来主请求无 catch：失败只剩 console，页面呈「静默空列表」——
    账号管理是主操作台，横幅明示失败原因 */
const loadError = ref('')
const loading = ref(false)

// 临期角标（批次二十一）：快照通道之一，窗口 30 天（签到积分包天然落在
// 25~30 天区间，窗口必须 ≥30 天才不会恒空）；按紧迫度把临期账号排前面
const { entryOf, preferredOf, loadExpiring, reorder, expFresh, expWindow } = useExpiring('dumate')
const sortedAccounts = computed(() => reorder(accounts.value, (x) => x.id))

// 账号卡片网格分页：几十个账号时一页渲染几百个 a-card + 多个按钮/弹窗，
// 首次加载和切换到本页都会明显卡顿。沿用 utils/paging 的口径
// （全量 → 筛选 → 排序 → 切页），只对超过默认页大小的列表显示分页条。
const accountPageSize = ref<number>(DEFAULT_PAGE_SIZE)
const accountPage = ref(1)
const accountPageCount = computed(() => pageCount(sortedAccounts.value.length, accountPageSize.value))
const safeAccountPage = computed(() => clampPage(accountPage.value, sortedAccounts.value.length, accountPageSize.value))
const pageAccounts = computed(() => pageSlice(sortedAccounts.value, safeAccountPage.value, accountPageSize.value))
const PAGE_SIZE_TEXT = PAGE_SIZE_OPTIONS.map((n) => String(n))
function onAccountPageChange(p: number, size?: number) {
  if (size != null) { accountPageSize.value = size; accountPage.value = 1; return }
  accountPage.value = clampPage(p, sortedAccounts.value.length, accountPageSize.value)
}
// 删除/新增账号或切通道后列表条数变化，回第一页避免停在越界空页
watch(() => accounts.value.length, () => { accountPage.value = 1 })

const loginUrl = ref('')
const loginSteps = ref<string[]>([])
// 登录器状态读取失败原因（空 = 正常）：读不到时切手动粘贴并说明原因
const loginInfoErr = ref('')
const addOpen = ref(false)
const detailOpen = ref(false)
const saving = ref(false)
const checkingAll = ref(false)
const detailLoading = ref(false)
// 详情读取失败：失败时抽屉不能停在永久空白（原实现无 catch）
const detailError = ref('')
const detail = ref<AccountStatus | null>(null)
const busy = reactive<Record<number, boolean>>({})
// 启停开关的在途标记：与 busy 分开——busy 覆盖签到/抽奖/刷新，
// 混用会让开关操作时把签到按钮也转圈
const toggling = reactive<Record<number, boolean>>({})
const probing = reactive<Record<number, boolean>>({})
const pool = ref<PoolData | null>(null)
const taskAccounts = ref<any[]>([])
const autoTypes = ref<string[]>([])
const notAutoMap = ref<Record<string, string>>({})
const runningTasks = ref(false)
const loadingTasks = ref(false)
// 任务表/池状态读取失败：空表或「网关未启动」不能替一次失败的读取下结论
const tasksErr = ref('')
const poolErr = ref('')
const drawing = ref(false)
const lastRun = ref('')
// 最近一次跑任务的逐条明细（任务名 / 耗时 / 真实积分）
const taskRunDetail = ref<string[]>([])
// 最近一次批量签到的逐条明细：失败原因与「今日已签」不能只停在 toast 里
const checkinDetail = ref<string[]>([])
// 每日奖励（2026-12-29 P47）：批量领取的逐账号明细 + 在途标记
const rewardingAll = ref(false)
const rewardDetail = ref<string[]>([])

// 任务执行历史列表已移走（并入「积分明细 → 操作流水」），这里只保留
// 本次跑完的即时反馈。用户切到积分明细时会重新拉取，本页不再持有那份列表。

const sched = ref<any>(null)
const schedMinutes = ref(30)
const schedSaving = ref(false)
// 只给不低于下限的选项——低于 5 分钟对封号只有风险没有收益
const minuteOptions = [
  { label: '15 分钟', value: 15 },
  { label: '30 分钟', value: 30 },
  { label: '1 小时', value: 60 },
  { label: '2 小时', value: 120 },
  { label: '6 小时', value: 360 },
]
const verifyResult = ref<{ ok: boolean; nickname?: string; uid?: string; error?: string } | null>(null)

const form = reactive({ name: '', cookie: '' })
const addMode = ref<'browser' | 'manual'>('browser')
const browserAvailable = ref(true)
const loginSession = ref<any>(null)
// 浏览器登录的本地总超时：后端在授权页过期后可能一直回 waiting，
// 没有客户端截止时间弹窗会永久转圈（Qoder / TRAE 都有 5 分钟超时，这里补上）
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000
const loginWaited = ref('')
let loginStartedAt = 0
// 取消浏览器登录的在途标记：取消是一次 POST，期间再点会重复发请求
const canceling = ref(false)
let pollTimer: any = null
// 卸载后仍在 await 的那一次轮询不能再弹 toast / 写状态；stopPoll 只清未来 tick
let alive = true
// 连续失败计数：后端重启期间恒定 1.5s 重打是风暴，指数退避封顶 15s
let pollFails = 0
// 「保存成功 → 1.2s 后关弹窗」的定时器句柄（卸载时清）
let addCloseTimer: ReturnType<typeof setTimeout> | null = null

const loginAlertType = computed(() => {
  const s = loginSession.value?.status
  if (s === 'waiting') return 'info'
  if (s === 'timed_out') return 'error'
  if (s === 'success' || s === 'saved') return 'success'
  if (s === 'failed') return 'error'
  return 'warning'
})
const loginAlertText = computed(() => {
  const s = loginSession.value
  if (!s) return ''
  if (s.status === 'waiting') return `已打开登录窗口，请在其中完成登录…（${loginWaited.value}）`
  if (s.status === 'timed_out') return `登录等待超时（5 分钟）：${s.message || '请重新发起'}`
  if (s.status === 'saved') return `已添加账号：${s.account?.name ?? ''}`
  if (s.status === 'success') return '登录成功，正在保存…'
  if (s.status === 'cancelled') return '已取消'
  return s.message || '登录失败'
})

const prizeColumns = [
  { title: '奖品', key: 'name', dataIndex: 'name' },
  { title: '类型', key: 'type', dataIndex: 'type' },
]
// 详情里的任务来自 dumate-web.tasks() 的扁平行：字段是 task_id/title/done，
// 没有 id/status。原来 row-key="id"（全是 undefined）且状态列取一个不存在
// 的 status 字段，整列恒空。
const taskColumns = [
  { title: '任务', key: 'title', dataIndex: 'title' },
  { title: '状态', key: 'done' },
]
const accountTaskColumns = [
  { title: '账号', key: 'name', width: '22%' },
  { title: '任务', key: 'tasks' },
  { title: '抽奖', key: 'draw', width: '18%' },
]
const poolColumns = [
  { title: '账号', key: 'name' },
  { title: '轮询', key: 'enabled', width: '18%' },
  { title: '积分', key: 'points', width: '20%' },
  { title: '操作', key: 'action', width: '14%' },
]

const enabledCount = computed(() => accounts.value.filter((a) => a.enabled).length)
// 「一键抽奖」的实际影响范围：只有剩余次数 > 0 的账号会被扣次数
const drawableCount = computed(() => accounts.value.filter((a) => (a.lottery.remaining ?? 0) > 0).length)

// 本月日历：把 sign_in_days 里的日期映射到 1..今天
const monthDays = computed(() => {
  const signed = new Set(detail.value?.checkin.sign_in_days ?? [])
  const now = new Date()
  const today = now.getDate()
  const out = []
  for (let d = 1; d <= today; d++) {
    const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    out.push({ day: key, label: String(d), signed: signed.has(key) })
  }
  return out
})

const fmt = (n: number) => fmtNum(n)

function checkinText(r: string) {
  return r === 'claimed' ? '已签到' : r === 'already' ? '今日已签' : r === 'failed' ? '签到失败' : '未签到'
}
function checkinColor(r: string) {
  // 「未签到」与 Qoder/TRAE/WorkBuddy 账号卡同用橙色（待办提醒），
  // 不要落成灰色——灰色在本站表示「未知/不适用」。
  return r === 'claimed' || r === 'already' ? 'green' : r === 'failed' ? 'red' : 'orange'
}

// 自动刷新挂的 load() 走 quietError 去重；手动点刷新必须先清键，否则连续失败
// 时静默（去重吞掉全部提示），用户点了没反馈。与 UsageView 的 refresh 同构。
function refresh() {
  clearQuietError('web-accounts')
  clearQuietError('web-accounts-pool')
  return load()
}

let loadSeq = 0
// 任务状态单独一个序号：load / refreshTasks / runTasks / drawAll 都会调
// loadTasks，并发时旧响应不能覆盖新数据
let tasksSeq = 0
async function load() {
  const seq = ++loadSeq
  loadExpiring() // 独立数据源（临期快照），不阻塞账号列表
  loading.value = true
  try {
    const { data } = await client.get('/web-accounts')
    if (seq !== loadSeq) return
    accounts.value = data.accounts
    loginUrl.value = data.login_url
    clearQuietError('web-accounts')
    loadError.value = ''
  } catch (e: any) {
    if (seq !== loadSeq) return
    loadError.value = errText(e, '读取账号列表失败——点「刷新」重试')
    quietError(message.error, 'web-accounts', loadError.value)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
  if (seq !== loadSeq) return
  // 池状态单独取：它依赖网关进程，网关没起时其余信息仍要能显示
  try {
    const { data: p } = await client.get('/web-accounts/pool')
    if (seq === loadSeq) {
      pool.value = p
      poolErr.value = ''
    }
  } catch (e: any) {
    // 不能把「读不到」渲染成「网关未启动」——那是凭空断言一个运行状态
    if (seq === loadSeq) poolErr.value = errText(e, '读取失败')
  }
  if (seq === loadSeq) await loadTasks()
}

async function loadTasks() {
  const seq = ++tasksSeq
  try {
    const { data } = await client.get('/web-accounts/tasks')
    // 序号守卫：load / refreshTasks / runTasks / drawAll 都可能并发调这里，
    // 后落地的旧响应会把新状态覆盖回去
    if (seq !== tasksSeq) return
    taskAccounts.value = data.accounts
    autoTypes.value = data.auto_types || []
    notAutoMap.value = data.not_automatable || {}
    tasksErr.value = ''
  } catch (e: any) {
    if (seq !== tasksSeq) return
    // 失败必须留痕：刷新按钮的成功提示不能盖过一次真实失败
    tasksErr.value = errText(e, '读取任务状态失败')
  }
  try {
    const { data: sc } = await client.get('/web-accounts/tasks/schedule')
    if (seq !== tasksSeq) return
    sched.value = sc
    if (sc.minutes) schedMinutes.value = sc.minutes
  } catch (e) { /* 忽略 */ }
}

async function toggleSchedule(v: boolean) {
  if (readonly.value) return
  if (schedSaving.value) return
  schedSaving.value = true
  try {
    const { data } = await client.post('/web-accounts/tasks/schedule', {
      enabled: v,
      minutes: schedMinutes.value,
    })
    sched.value = data
    message.success(v ? `已开启，间隔 ${data.minutes} 分钟` : '已关闭')
  } catch (e: any) {
    message.error(errText(e, '设置失败'))
  } finally {
    schedSaving.value = false
  }
}

// 任务类型是否可自动完成
function canAuto(t: any) {
  return autoTypes.value.includes(t.task_type)
}
// 不可自动的原因（后端给出，避免界面自己编）
function notAutoReason(t: any) {
  return notAutoMap.value[t.task_type] || '需手动'
}

// 只重新拉取任务状态，不执行任何动作。
// 与「跑任务」区分开：想看最新状态时不该被迫触发一次任务执行。
async function refreshTasks() {
  if (loadingTasks.value) return
  loadingTasks.value = true
  try {
    await loadTasks()
    if (tasksErr.value) message.error(`刷新失败：${tasksErr.value}`)
    else message.success('任务状态已刷新')
  } finally {
    loadingTasks.value = false
  }
}

async function runTasks() {
  if (readonly.value) return
  if (runningTasks.value) return
  runningTasks.value = true
  lastRun.value = ''
  try {
    const { data } = await client.post('/web-accounts/tasks/run', {})
    const parts = []
    if (data.done_count) parts.push(`完成 ${data.done_count} 个`)
    if (data.fail_count) parts.push(`失败 ${data.fail_count} 个`)
    // 没有可做任务时要说清原因，否则「什么都没发生」看起来像坏了
    const skipped = data.results.reduce((s: number, r: any) => s + (r.not_automatable?.length || 0), 0)
    if (!parts.length) {
      lastRun.value = skipped
        ? `没有可自动完成的任务（${skipped} 个任务需手动或前往客户端）`
        : '没有可自动完成的任务'
    } else {
      lastRun.value = parts.join('，') + (skipped ? `；${skipped} 个需手动` : '')
    }
    // 账号级异常透传：不显示的话代码炸了也只会看到「没有可自动完成的任务」
    if (data.errors?.length) {
      lastRun.value += `；异常：${data.errors.join('；')}`
    }
    // 每个任务的明细：跑了什么、耗时、真实积分
    const lines: string[] = []
    for (const r of data.results) {
      for (const t of r.results ?? []) {
        const ms = t.ms != null ? `，耗时 ${(t.ms / 1000).toFixed(1)}s` : ''
        const pd = typeof t.delta === 'number'
          ? (t.delta > 0 ? `，+${t.delta} 积分` : t.delta < 0 ? `，${t.delta} 积分（发消息消耗）` : '')
          : ''
        lines.push(`${r.name || r.account_id} · ${t.title}${ms}${pd}${t.error ? '，失败：' + t.error : ''}`)
      }
    }
    if (lines.length) taskRunDetail.value = lines
    // 跑完刷新任务状态表。历史记录不在这里——它已并入「积分明细 → 操作流水」，
    // 用户切过去时会重新拉取，不必在本页维护第二份。
    await loadTasks()
  } catch (e: any) {
    message.error(errText(e, '跑任务失败'))
  } finally {
    runningTasks.value = false
  }
}

async function drawAll() {
  if (readonly.value) return
  if (drawing.value) return
  drawing.value = true
  lastRun.value = ''
  try {
    const { data } = await client.post('/web-accounts/draw-all', {})
    if (!data.drawn_count) {
      lastRun.value = '没有可用的抽奖次数——先跑任务赚次数'
    } else {
      const won: string[] = []
      data.results.forEach((r: any) => (r.won || []).forEach((w: any) => won.push(w.name)))
      // 逐账号失败必须留在结果里：只报总次数会把失败账号藏进「抽了 N 次」
      const failed = (data.results || []).filter((r: any) => r.ok === false)
      lastRun.value = `抽了 ${data.drawn_count} 次` + (won.length ? `，抽到：${won.join('、')}` : '')
        + (failed.length
          ? `；${failed.length} 个账号失败：${failed.slice(0, 3).map((r: any) => `${r.name || '#' + r.id}（${r.error || '未说明'}）`).join('、')}${failed.length > 3 ? ' 等' : ''}`
          : '')
    }
    await loadTasks()
  } catch (e: any) {
    message.error(errText(e, '抽奖失败'))
  } finally {
    drawing.value = false
  }
}

// 探测账号能否真的跑模型（走一次真实的 1-token 调用）
// 只读限流诊断（P2-4）：调上游 rate_limit/check，结果用 toast + 消息提示。
// 语义边界：上游只答模型降级（modelThrottleInfo），用户级限流看本仓池软冷却。
const rateChecking = reactive<Record<number, boolean>>({})
async function checkRateLimit(a: PoolAccount) {
  if (rateChecking[a.id]) return
  rateChecking[a.id] = true
  try {
    const { data } = await client.get(`/web-accounts/${a.id}/rate-limit`)
    if (data?.throttled) {
      message.warning(`「${a.name ?? a.id}」上游模型降级中（modelThrottleInfo.throttled=true）；本仓池${data.cooling ? '也在软冷却' : '未冷却'}`)
    } else {
      message.success(`「${a.name ?? a.id}」上游未报告模型降级；本仓池${data.cooling ? '软冷却中' : '正常'}`)
    }
  } catch (e: any) {
    message.error(errText(e, '限流诊断失败'))
  } finally {
    rateChecking[a.id] = false
  }
}

async function probeModel(a: PoolAccount) {
  if (readonly.value) return
  if (probing[a.id]) return
  probing[a.id] = true
  try {
    const { data } = await client.post(`/web-accounts/${a.id}/probe-model`)
    if (data.ok) message.success(`${a.name} 可以跑模型（${data.model}）`)
    else message.error(`${a.name} 调用失败：${data.error}`)
  } catch (e: any) {
    message.error(errText(e, '探测失败'))
  } finally {
    probing[a.id] = false
  }
}

async function loadLoginInfo() {
  try {
    const { data } = await client.get('/web-accounts/login-url')
    loginUrl.value = data.url
    loginSteps.value = data.steps
    browserAvailable.value = data.browser_available !== false
    loginInfoErr.value = '' // 重试成功要清掉上一次的失败说明
    // 没有可用浏览器时默认切到手动粘贴，否则用户会对着一个点不动的按钮
    if (!browserAvailable.value) addMode.value = 'manual'
  } catch (e: any) {
    // onMounted 里与 load() 一起 await：这里抛错会变成游离 rejection
    // （控制台一条 [vue:mounted hook] AxiosError，页面却看不出原因）。
    // 读不到登录器状态就退手动粘贴，并在弹窗里说明。
    browserAvailable.value = false
    addMode.value = 'manual'
    loginUrl.value = ''
    loginSteps.value = []
    loginInfoErr.value = errText(e, '浏览器登录器状态读取失败')
  }
}

function openAdd() {
  form.name = ''
  form.cookie = ''
  verifyResult.value = null
  loginSession.value = null
  authText.value = ''
  authFileName.value = ''
  cookieKeyB64.value = ''
  cookieKeyFileName.value = ''
  authUploadResult.value = null
  addOpen.value = true
  stopPoll()
  // 自动同步配置是管理员面：viewer 读不到，也不该在弹窗里冒错
  if (!readonly.value) void loadSync()
}

// 轮询登录状态。后端在检测到 cookie 时会直接落库，前端只需展示结果。
function stopPoll() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
}

/**
 * 取消服务端登录会话。超时、轮询失败、关弹窗、卸载都必须调：后端有一个
 * 「已有会话」闸门，不取消就再次 start 会被拒（表现为「无法打开登录窗口」），
 * 而 timed_out 状态又没有取消按钮，用户只能等浏览器窗口自己关掉。
 */
function cancelServerLogin() {
  return client.post('/web-accounts/login/cancel').catch(() => { /* 取消失败不值得打扰 */ })
}

/** 用户点 X / ESC / 遮罩关闭添加弹窗：必须停轮询，正在等待的浏览器登录顺手取消 */
function onAddClose() {
  stopPoll()
  if (addCloseTimer) { clearTimeout(addCloseTimer); addCloseTimer = null }
  if (loginSession.value?.status === 'waiting') cancelServerLogin()
  loginSession.value = null
}

async function startBrowserLogin() {
  if (readonly.value) return
  if (loginSession.value?.status === 'waiting') return
  try {
    const { data } = await client.post('/web-accounts/login/start', { name: form.name })
    loginSession.value = data
    message.info('已打开登录窗口，请在其中登录')
    loginStartedAt = Date.now()
    loginWaited.value = '已等待 0s / 上限 5 分钟'
    stopPoll()
    pollTimer = setInterval(pollLogin, 1500)
  } catch (e: any) {
    message.error(errText(e, '无法打开登录窗口'))
  }
}

async function pollLogin() {
  // 本地截止时间：后端仍报 waiting 也不能让用户永久看着转圈
  const waited = Date.now() - loginStartedAt
  loginWaited.value = `已等待 ${Math.round(waited / 1000)}s / 上限 5 分钟`
  if (waited > LOGIN_TIMEOUT_MS) {
    stopPoll()
    // 撤销后端会话：否则「重新发起登录」会被后端的「已有会话」闸门拒绝
    await cancelServerLogin()
    loginSession.value = { status: 'timed_out', message: '登录等待超时（5 分钟），请重新打开登录窗口' }
    return
  }
  const q = form.name ? `?name=${encodeURIComponent(form.name)}` : ''
  try {
    const { data } = await client.get(`/web-accounts/login/poll${q}`)
    if (!alive) return
    loginSession.value = data
    if (data.status === 'saved') {
      stopPoll()
      pollFails = 0
      message.success(`已添加账号：${data.account?.name ?? ''}`)
      await load()
      if (addCloseTimer) clearTimeout(addCloseTimer)
      addCloseTimer = setTimeout(() => { addOpen.value = false }, 1200)
    } else if (data.status === 'failed' || data.status === 'cancelled') {
      stopPoll()
      if (data.status === 'failed') message.error(data.message || '登录失败')
    } else {
      pollFails = 0
    }
  } catch (e: any) {
    // 原实现无 catch：一次网络错误 = 游离 rejection，且 interval 不停、每 tick 再抛
    pollFails += 1
    if (pollFails >= 3) {
      stopPoll()
      // 同样要撤销后端会话，否则重试入口点下去还是「无法打开登录窗口」
      await cancelServerLogin()
      // 复位状态：loginSession 还停在 waiting 会让主按钮保持 disabled、文案仍是
      // 「等待登录中…」，与 toast 里「可重新点登录」矛盾——用户点不了。
      loginSession.value = { status: 'timed_out', message: '轮询登录状态失败，请重新发起登录' }
      message.error(errText(e, '轮询登录状态失败，已停止（可重新点「浏览器登录」）'))
    }
  }
}

async function cancelBrowserLogin() {
  if (readonly.value) return
  if (canceling.value) return
  canceling.value = true
  try {
    stopPoll()
    await client.post('/web-accounts/login/cancel')
    loginSession.value = null
    message.success('已取消浏览器登录')
  } catch (e: any) {
    // 取消失败时把轮询接回来并保留会话：否则弹窗卡在「等待登录中」，
    // 唯一出路是关掉重开
    message.error(errText(e, '取消失败'))
    if (loginSession.value?.status === 'waiting') {
      stopPoll()
      pollTimer = setInterval(pollLogin, 1500)
    }
  } finally {
    canceling.value = false
  }
}

async function saveManual() {
  if (readonly.value) return
  if (saving.value) return
  if (!form.cookie.trim()) {
    message.error('请粘贴 Cookie')
    return
  }
  saving.value = true
  try {
    // 先验证再保存：避免存下一份不可用的 cookie 之后才在调用时发现
    const { data: v } = await client.post('/web-accounts/verify', { cookie: form.cookie })
    verifyResult.value = v
    if (!v.ok) {
      message.error('验证失败，未添加')
      return
    }
    await client.post('/web-accounts', {
      name: form.name || v.nickname || '',
      cookie: form.cookie,
    })
    message.success('已添加')
    addOpen.value = false
    await load()
  } catch (e: any) {
    const err = e?.response?.data
    const msg = err?.error || errText(e, '添加失败')
    verifyResult.value = { ok: false, error: msg }
    message.error(msg)
  } finally {
    saving.value = false
  }
}

// ── 出站代理编辑（per-account）──
// 展示的是脱敏形态（redactProxyUrl），覆盖时输入完整地址；空串 = 清除走全局默认。
const proxyOpen = ref(false)
const proxySaving = ref(false)
const proxyTarget = ref<WebAccount | null>(null)
const proxyForm = reactive({ proxy: '' })

function openProxy(a: WebAccount) {
  proxyTarget.value = a
  proxyForm.proxy = a.proxy || ''
  proxyOpen.value = true
}

async function saveProxy() {
  if (readonly.value) return
  if (proxySaving.value) return
  if (!proxyTarget.value) return
  proxySaving.value = true
  try {
    const { data } = await client.patch(`/web-accounts/${proxyTarget.value.id}`, {
      proxy: proxyForm.proxy.trim(),
    })
    message.success(data?.proxy ? `代理已设置：${data.proxy}` : '代理已清除，走全局默认')
    proxyOpen.value = false
    await load()
  } catch (e: any) {
    message.error(errText(e, '保存失败'))
  } finally {
    proxySaving.value = false
  }
}

// ── 桌面端直读导入（清单项 6 尾巴 + 2026-12-17 P1-2 多 profile）──
// 解密在后端 src/auth-import.js（排布实测）；前端只触发并展示结果。
const desktopImporting = ref(false)
const desktopImportAll = ref(false)
const desktopImportResult = ref<{ ok: boolean; text: string } | null>(null)

async function importDesktop() {
  if (readonly.value) return
  if (desktopImporting.value) return
  desktopImporting.value = true
  desktopImportResult.value = null
  try {
    const { data: r } = await client.post('/web-accounts/import-desktop', {
      name: form.name,
      ...(desktopImportAll.value ? { all: true } : {}),
    })
    if (r?.all) {
      const errs = (r.results || []).filter((x: any) => !x.ok && x.status !== 'exists')
      desktopImportResult.value = {
        ok: r.failed_count === 0,
        text: `共 ${r.total} 个账号：新增 ${r.created_count}，已存在跳过 ${r.exists_count}，失败 ${r.failed_count}`
          + (errs.length ? `（${errs.map((x: any) => `${x.name || x.profile_id}: ${x.error}`).join('；')}）` : ''),
      }
      if (r.created_count > 0) message.success(`已导入 ${r.created_count} 个账号`)
      else if (r.failed_count > 0) message.warning('没有新账号导入')
      else message.info('账号都已存在，无需重复导入')
    } else {
      desktopImportResult.value = {
        ok: true,
        text: `已导入 ${r.cookie_count} 条 cookie（跳过无关域 ${r.skipped_domains} 条）→ 账号「${r.account?.name}」`,
      }
      message.success('导入成功')
    }
    await load()
  } catch (e: any) {
    const msg = errText(e, '导入失败')
    desktopImportResult.value = { ok: false, text: msg }
    message.error(msg)
  } finally {
    desktopImporting.value = false
  }
}

// ── 上传 auth.json（Docker / 服务器，P48）──
// 文件只在浏览器里读成文本 / base64，随 JSON 发给后端；后端不落额外文件，
// 响应里也只有计数与账号对外形状（cookie 已被 toPublic 抹掉）。
const authText = ref('')
const authFileName = ref('')
const cookieKeyB64 = ref('')
const cookieKeyFileName = ref('')
const authUploading = ref(false)
const authUploadResult = ref<{ ok: boolean; text: string } | null>(null)

function fileToText(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result || ''))
    r.onerror = () => reject(r.error)
    r.readAsText(f)
  })
}

function fileToBase64(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => {
      const bytes = new Uint8Array(r.result as ArrayBuffer)
      let bin = ''
      // .cookie-key 只有 32 字节；分块只是防将来误选大文件时爆栈
      for (let i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 8192))
      }
      resolve(btoa(bin))
    }
    r.onerror = () => reject(r.error)
    r.readAsArrayBuffer(f)
  })
}

async function onAuthFile(f: File) {
  try {
    authText.value = await fileToText(f)
    authFileName.value = f.name
    authUploadResult.value = null
  } catch (e: any) {
    message.error(errText(e, '读取 auth.json 失败'))
  }
  return false
}

async function onCookieKeyFile(f: File) {
  try {
    cookieKeyB64.value = await fileToBase64(f)
    cookieKeyFileName.value = f.name
    authUploadResult.value = null
  } catch (e: any) {
    message.error(errText(e, '读取 .cookie-key 失败'))
  }
  return false
}

async function uploadAuth() {
  if (readonly.value) return
  if (authUploading.value) return
  if (!authText.value || !cookieKeyB64.value) return
  authUploading.value = true
  authUploadResult.value = null
  try {
    const { data: r } = await client.post<AuthUploadResult>('/accounts/import-auth', {
      auth: authText.value,
      cookieKey: cookieKeyB64.value,
      all: desktopImportAll.value,
      ...(form.name ? { name: form.name } : {}),
    })
    const errs = (r.profiles || []).filter((x) => x.status === 'failed')
    authUploadResult.value = {
      ok: (r.failed || 0) === 0,
      text: `共 ${r.total} 个 profile：新增 ${r.created}，更新 ${r.updated}，未变 ${r.unchanged}，失败 ${r.failed}`
        + (errs.length ? `（${errs.map((x) => `${x.name || x.profile_id}: ${x.error}`).join('；')}）` : ''),
    }
    if (r.created || r.updated) message.success(`已导入：新增 ${r.created} / 更新 ${r.updated}`)
    else if (r.failed) message.warning('没有账号被导入，见下方原因')
    else message.info('账号 cookie 与上传内容一致，无需更新')
    await load()
  } catch (e: any) {
    const msg = errText(e, '上传导入失败')
    authUploadResult.value = { ok: false, text: msg }
    message.error(msg)
  } finally {
    authUploading.value = false
  }
}

// ── 桌面 auth.json 自动同步（P48，默认关）──
const syncEnabled = ref(false)
const syncDir = ref('')
const syncLast = ref<DesktopSyncState | null>(null)
const syncSaving = ref(false)
const syncRunning = ref(false)
// 读取失败时盖住默认文案（computed 不能赋值，单独留一格）
const syncInfoTextOverride = ref('')
const syncInfoText = computed(() => {
  if (syncInfoTextOverride.value) return syncInfoTextOverride.value
  if (!syncLast.value) return '还没有同步过（开启后每 5 分钟检查一次 auth.json 的修改时间）'
  const l = syncLast.value
  return `上次检查 ${fmtTime(l.at)}：更新 ${l.updated} / 未变 ${l.unchanged} / 未导入 ${l.not_imported} / 失败 ${l.failed}`
})

async function loadSync() {
  try {
    const { data } = await client.get<DesktopSyncInfo>('/accounts/desktop-sync')
    syncEnabled.value = !!data.enabled
    syncDir.value = data.dir || ''
    syncLast.value = data.last || null
    syncInfoTextOverride.value = ''
  } catch (e: any) {
    syncInfoTextOverride.value = errText(e, '自动同步配置读取失败')
  }
}

async function saveSync() {
  if (readonly.value) return
  if (syncSaving.value) return
  syncSaving.value = true
  try {
    const { data } = await client.post<DesktopSyncInfo>('/accounts/desktop-sync', {
      enabled: syncEnabled.value,
      dir: syncDir.value.trim(),
    })
    syncEnabled.value = !!data.enabled
    syncDir.value = data.dir || ''
    syncLast.value = data.last || null
    syncInfoTextOverride.value = ''
    message.success(data.enabled ? '自动同步已开启' : '自动同步已关闭')
  } catch (e: any) {
    // 保存失败把开关退回原状态：停在用户点的位置会被读成「已生效」
    syncEnabled.value = !syncEnabled.value
    message.error(errText(e, '保存失败'))
  } finally {
    syncSaving.value = false
  }
}

async function runSyncNow() {
  if (readonly.value) return
  if (syncRunning.value) return
  syncRunning.value = true
  try {
    const { data } = await client.post<any>('/accounts/desktop-sync/run', {})
    syncLast.value = { at: data.at, mtimeMs: data.mtimeMs, dir: data.dir, updated: data.updated, unchanged: data.unchanged, not_imported: data.not_imported, failed: data.failed }
    syncInfoTextOverride.value = ''
    message.success(`同步完成：更新 ${data.updated} / 未变 ${data.unchanged} / 未导入 ${data.not_imported} / 失败 ${data.failed}`)
    if (data.updated) await load()
  } catch (e: any) {
    message.error(errText(e, '立即同步失败（先确认开关旁目录下确有 auth.json 与 .cookie-key）'))
  } finally {
    syncRunning.value = false
  }
}

async function toggle(a: WebAccount, v: boolean) {
  if (readonly.value) return
  if (toggling[a.id]) return
  toggling[a.id] = true
  try {
    await client.patch(`/web-accounts/${a.id}`, { enabled: v })
    message.success(v ? '已启用' : '已停用')
    await load()
  } catch (e: any) {
    // 失败必须回滚开关：它停在用户点的位置就与服务端不一致了，
    // 而界面毫无提示会被读成「已经生效」
    message.error(errText(e, '切换失败'))
    await load()
  } finally {
    toggling[a.id] = false
  }
}

async function remove(a: WebAccount) {
  if (readonly.value) return
  if (busy[a.id]) return
  busy[a.id] = true
  try {
    await client.delete(`/web-accounts/${a.id}`)
    message.success('已移入回收站（30 天内可恢复）')
    await load()
  } catch (e: any) {
    message.error(errText(e, '删除失败'))
  } finally {
    busy[a.id] = false
  }
}

async function checkin(a: WebAccount) {
  if (readonly.value) return
  if (busy[a.id]) return
  busy[a.id] = true
  try {
    const { data } = await client.post(`/web-accounts/${a.id}/checkin`)
    // 双端签到（2026-12-29 P45）：结果按端分列，一端失败也能看到另一端的结果
    const parts = [
      data.web ? `网页端${endWord(data.web)}` : null,
      data.pc ? `PC 端${endWord(data.pc)}` : null,
    ].filter(Boolean)
    if (data.ok) message.success(`${a.name} 签到成功（${parts.join('、')}）`)
    else message.error(`${a.name} 签到：${parts.join('、') || data.error || '失败'}`)
    await load()
  } catch (e: any) {
    // 网络断/接口 500 也要有回执，不能只在按钮转圈结束后什么都没发生
    message.error(`${a.name} 签到失败：${errText(e, '请求失败')}`)
  } finally {
    busy[a.id] = false
  }
}

/** 单端结果的一句话形态（claimed 带积分差额、done 为已签、failed 带原因） */
function endWord(e: CheckinEndResult) {
  if (e.state === 'claimed') return ` +${e.points ?? 0} 分`
  if (e.state === 'done') return ' 已签'
  return ` 失败：${e.error || '未说明原因'}`
}

async function checkinAll() {
  if (readonly.value) return
  if (checkingAll.value) return
  checkingAll.value = true
  try {
    const { data } = await client.post('/web-accounts/checkin-all')
    const { ok_count, fail_count } = data
    // 0 个账号不是「全部签到成功（0 个账号）」——先说清没得签，再谈成败
    if (!(data.results || []).length) {
      checkinDetail.value = []
      message.info('没有可签到的账号（可能全部停用，或还没添加账号）')
      return
    }
    // 原来的 toast 只给 ok/fail 计数：失败账号名、错误原因、「今日已签」
    // 全部丢失。逐条结果写进批量卡的可展开明细，与 runTasks 同口径。
    // 双端签到（2026-12-29 P45）：逐端列结果，一端失败不影响看到另一端
    checkinDetail.value = (data.results || []).map((r: any) => {
      const parts = [
        r.web ? `网页端${endWord(r.web)}` : null,
        r.pc ? `PC 端${endWord(r.pc)}` : null,
      ].filter(Boolean)
      return `${r.name || r.account || '账号'}：${parts.join('、') || (r.already ? '今日已签' : r.ok ? '签到成功' : `失败——${r.error || '未说明原因'}`)}`
    })
    if (fail_count) message.warning(`签到完成：成功 ${ok_count}，失败 ${fail_count}（失败明细见下方）`)
    else message.success(`全部签到成功（${ok_count} 个账号）`)
    await load()
  } catch (e: any) {
    // 原来只有 try/finally：批量签到 500/断网时静默失败，按钮不转了、
    // 页面也没有任何反馈（axios 拦截器不会替业务错误弹 toast）
    message.error(errText(e, '批量签到失败'))
  } finally {
    checkingAll.value = false
  }
}

async function reward(a: WebAccount) {
  if (readonly.value) return
  if (busy[a.id]) return
  busy[a.id] = true
  try {
    const { data } = await client.post(`/web-accounts/${a.id}/rewards`)
    const lines = [rewardLine('分享广场', data.share), rewardLine('新手引导', data.newbie)]
    const failed = [data.share, data.newbie].some((r) => r && r.state === 'failed')
    if (failed) message.error(`${a.name}：${lines.join('；')}`)
    else message.success(`${a.name}：${lines.join('；')}`)
    await load()
  } catch (e: any) {
    message.error(`${a.name} 领取每日奖励失败：${errText(e, '请求失败')}`)
  } finally {
    busy[a.id] = false
  }
}

async function rewardAll() {
  if (readonly.value) return
  if (rewardingAll.value) return
  rewardingAll.value = true
  try {
    const { data } = await client.post('/web-accounts/rewards-all')
    if (!(data.results || []).length) {
      rewardDetail.value = []
      message.info('没有可领取的账号（可能全部停用，或还没添加账号）')
      return
    }
    rewardDetail.value = (data.results || []).map((r: any) => {
      const parts = [rewardLine('分享广场', r.share), rewardLine('新手引导', r.newbie)]
      return `${r.name || '账号'}：${parts.join('；')}`
    })
    if (data.fail_count) {
      message.warning(`每日奖励完成：成功 ${data.ok_count}，失败 ${data.fail_count}`
        + `${data.manual_count ? `，${data.manual_count} 个新手引导需手动` : ''}（明细见下方）`)
    } else {
      message.success(`每日奖励完成：${data.ok_count} 个账号`
        + `${data.manual_count ? `，${data.manual_count} 个新手引导需手动` : ''}`)
    }
    await load()
  } catch (e: any) {
    message.error(errText(e, '批量领取每日奖励失败'))
  } finally {
    rewardingAll.value = false
  }
}

async function draw(a: WebAccount) {
  if (readonly.value) return
  if (busy[a.id]) return
  busy[a.id] = true
  try {
    const { data } = await client.post(`/web-accounts/${a.id}/draw`, { times: 1 })
    const r = data.results?.[0]
    if (r?.ok) message.success('抽奖完成，详情里可看结果')
    else message.error(r?.error || '抽奖失败')
    await load()
  } catch (e: any) {
    message.error(`抽奖失败：${errText(e, '请求失败')}`)
  } finally {
    busy[a.id] = false
  }
}

async function refreshStatus(a: WebAccount) {
  if (busy[a.id]) return
  busy[a.id] = true
  try {
    await client.get(`/web-accounts/${a.id}/status`)
    message.success('已刷新')
    await load()
  } catch (e: any) {
    message.error(`刷新失败：${errText(e, '请求失败')}`)
  } finally {
    busy[a.id] = false
  }
}

// 抽屉详情也有竞态：先开 A 再开 B 时，A 的慢响应晚到会把 B 的抽屉
// 写成 A 的签到/抽奖数据。与列表 load() 同款领号判废。
let detailSeq = 0
async function openDetail(a: WebAccount) {
  const seq = ++detailSeq
  detailOpen.value = true
  detailLoading.value = true
  detail.value = null
  detailError.value = ''
  try {
    const { data } = await client.get(`/web-accounts/${a.id}/status`)
    if (seq !== detailSeq) return
    detail.value = data
    detailError.value = ''
  } catch (e: any) {
    if (seq !== detailSeq) return
    detailError.value = errText(e, '读取详情失败')
  } finally {
    if (seq === detailSeq) detailLoading.value = false
  }
}

// 非搭子通道（四条直连通道）的数据由各自子组件自己拉，走自己的接口；
// 这里只负责搭子的网页账号池。**四个都要列**——早先只判了 TRAE/千问，
// 在 Qoder / WorkBuddy 通道下打开本页会去打搭子的 /web-accounts 与
// /login-url（无账号时 502/空数据），纯属多余请求。
const isDirectView = () => isTw.value || isQw.value || isQd.value || isWb.value

// 浏览器登录等待中切走页面：不清理的话轮询与关弹窗定时器在卸载后继续跑
onBeforeUnmount(() => {
  alive = false
  stopPoll()
  // 卸载也要撤销后端会话（不能 await）：否则监听留在后端，用户下次进页面
  // 再点「浏览器登录」会被「已有会话」拒绝
  if (loginSession.value?.status === 'waiting') cancelServerLogin()
  if (addCloseTimer) { clearTimeout(addCloseTimer); addCloseTimer = null }
})

onMounted(async () => {
  if (isDirectView()) return
  await Promise.all([load(), loadLoginInfo()])
})

// 切通道重拉
watch(() => channelStore.current, async () => {
  if (isDirectView()) return
  await Promise.all([load(), loadLoginInfo()])
})
</script>

<style scoped>
/* 千问账号卡里的积分池小卡 .qw-pool 已收敛到全局 style.css */
.poll-bar {
  background: var(--lab-surface-2);
  border: 1px solid var(--lab-border);
  border-radius: var(--lab-radius-sm);
}
</style>
