# FRONTEND_STATE.md — 前端自驱改进状态

> 唯一持久记忆。每轮进度只认这个文件。

## 调度者
- 启动时间：2026-12-02 20:19 CST
- 终止时间：2026-12-03 16:00 CST（约 19.7h）
- 调度方式：当前会话调度，每轮通过 `claude -p "<子会话提示词>"` 拉起全新子会话执行实际改动

## 当前进度
- 已完成轮次：18（初始 12 轮 + 续轮 13 表格与数据展示体验 + 续轮 14 浅色主题完整走查 + 续轮 15 移动端真实交互走查 + 续轮 16 引导与提示体验 + 续轮 17 图标与视觉一致性 + 续轮 18 最终回归与总结）
- 提交状态：13 轮改动已提交至 develop（commit 8c7dea9，68 文件）；续轮 14、15、16、17、18 改动留在工作区（未提交，待用户授权）
- 状态：**全部 18 轮已完成，无待办**
- 当前轮次：18（最终回归与总结，已完成）

## 续轮规划（13+，新方向，不重复前 12 轮）
1. **表格与数据展示体验**：✅ 已完成（续轮 13）
2. **浅色主题完整走查**：✅ 已完成（续轮 14）
3. **移动端真实交互走查**：✅ 已完成（续轮 15）
4. **引导与提示体验**：✅ 已完成（续轮 16）
5. **图标与视觉一致性**：✅ 已完成（续轮 17）
6. **续轮最终回归与总结**：✅ 已完成（续轮 18）

## 待办清单（按顺序执行）

1. ✅ **移动端真实交互走查**（续轮 15，已完成）
2. ✅ **引导与提示体验**（续轮 16，已完成）
3. ✅ **图标与视觉一致性**（续轮 17，已完成）
4. ✅ **续轮最终回归与总结**（续轮 18，已完成）

## 下一步
无——全部 18 轮已完成。续轮 14~18 的改动留在工作区，等待用户授权后再提交。

> 前 12 轮的最终报告与成效见文末「最终报告（12 轮汇总）」节，交付基线：构建全绿、六条线无已知回归。续轮在此基础上继续发掘。

### 轮次 18 — 最终回归与总结（2026-12-03）

**复核方法**：纯静态交叉审计（playwriter MCP 连接超时不可用，按要求不启动/重启任何后端服务，不做真流量验证）。先读 `FRONTEND_STATE.md` 续轮规划与轮次 13~17 记录、`git diff --stat` / `git diff`、`web/src/stores/table.ts`、`utils/exportCsv.ts`、`utils/errText.ts`、`EmptyState` / `ErrorBanner`，再按四条指定交叉线逐条核对：①表格密度切换 × 窄屏布局；②浅色主题 × 新增图标/提示；③引导文案 × 空态容器；④CSV 导出 × 表格列类型/排序。另把 `a-table` 全量（71 处）与 `:size="tableSize()"`、`tableSize` 的 store 接线逐一比对，并核对新增状态色在 `html.dark` 的重映射清单。

**发现并修复（5 个 web/src 文件）**：

1. **表格密度切换被全站基线的 `!important` 行内边距压平（轮次 13 功能回归）**
   - `web/src/style.css`：`.ant-table-thead > tr > th` 与 `.ant-table-tbody > tr > td` 都把 padding 钉成 `10px 12px !important`，而 AntD `size="small"` 的紧凑档只有 `8px 8px`——`!important` 让它永远赢不了，`TableDensitySwitch` 的「紧凑/默认」实际只剩字号差（12 vs 13px），行高几乎不变，密度开关等于半失效。
   - 修法：保留默认档现有 10/12 基线不变，只给 `.ant-table-small` 的 th/td 补回 `8px 8px !important`。默认档外观不漂移，紧凑档真正变密；全站 71 个 `a-table` 的 `:size="tableSize()"` 接线已核对无漏。
2. **WorkBuddy 成长任务补领：全部账号失败时逐账号明细被抹成一句「补领失败」（轮次 16 反馈回归）**
   - `web/src/components/workbuddy/WorkBuddyAccounts.vue`：后端 `/workbuddy/tasks/sweep` 的 `ok` 是聚合值（`results.some(r => r.ok)`）；当所有账号都失败时顶层 `ok=false` 但没有 `data.error`，每个失败原因都在 `results[]` 里。轮次 16 把任何 `ok===false` 都当整体失败并提前 return，恰好把最需要展示的逐条原因丢掉。
   - 修法：只有 `ok===false && data.error`（没有可跑账号/整批被拒）才按整体失败处理；`results` 存在时照常汇总，且全部账号失败时用 error 色/`message.error`，不再用 warning 淡化。同文件「未验证」展示原把空数组当 truthy、每条成功记录都追加空的「，未验证」，改按长度渲染；对应 `web/src/api/workbuddy.ts` 的 `unverified` 类型由 `number` 校正为后端实际的 `string[]`。
3. **UsageView 仍保留第二份 CSV 实现（轮次 13 共享设施未彻底收敛）**
   - `web/src/views/UsageView.vue`：本地 `csvCellOf` + 手写 Blob/BOM/下载与 `utils/exportCsv` 重复；已改为 `exportRowsCsv`。导出的表头/行仍取原始值（不做富渲染），与表列的 `string|number` 类型逐列核对一致；`exportMonthly` 仍走服务端 Blob（服务端自带 BOM，不是客户端 CSV），保留。
4. **PointsView 残留本地日期格式化（轮次 13 `fmtDate` 未彻底迁移）**
   - `web/src/views/PointsView.vue`：`dateText` 仍是 `new Date(ts).toLocaleDateString('zh-CN')` 的本地拷贝；改为共享 `fmtDate`（空值/非法值统一显示 `—`，与轮次 13 的口径一致）。

**交叉复核明确无冲突的部分**：
- **表格密度 × 窄屏**：18 个数据页均挂了 `TableDensitySwitch`，71 个 `a-table` 均走 `tableSize()`；轮次 15 的 44px 触控基线覆盖 `.page-head .actions` 内的密度选择器，无尺寸打架；本轮只修掉 padding 压平。
- **浅色主题 × 新图标/提示**：轮次 17 新增的 `CheckCircleOutlined` / `ClockCircleOutlined` / `FolderOutlined` / `FileTextOutlined` / `GlobalOutlined` / `TagsOutlined` / `MonitorOutlined` 全部本地 import 无缺失；新增状态色 `text-green-700` / `text-amber-600` / `text-emerald-600` / `text-red-500` / `text-red-600` 在 `html.dark` 均有映射；全站已无 `text-slate-300`，两处 `border-slate-700` 均为 `border-slate-200 dark:border-slate-700` 配对。
- **引导文案 × 空态容器**：`EmptyState` 的 error > loading > narrow > 空数据优先级正确；轮次 16 新增的长引导文案均放在 description/error 位，不与 `a-empty` 自带「暂无数据」叠加；「还没有账号」类提示只出现在非账号管理页。
- **CSV × 列类型**：`ReqLogsView` / `PointsView` / `KeysView` / `UsageView` 的 `rowOf` 均取原始类型（数字/字符串/null 兜底空串），无对象/富 DOM 值混入；`exportRowsCsv` 泛型保留行类型，公式注入防护与 BOM 单一来源。

**续轮 13~18 每轮成果与涉及文件数**：
- 续轮 13（表格与数据展示体验）：表格行密度、CSV 导出、数值列排序、长文本截断、分页统计与 `fmtDate` 落地；约 **31 个文件**（24 个表格接线 + 3 个新增共享设施 + 4 个格式化/类型迁移）。
- 续轮 14（浅色主题完整走查）：修复 solid radio 选中文字同色、深色专属边框、`text-slate-300` 占位符、`ChannelBalanceCard` 焦点环；**8 个文件**。
- 续轮 15（移动端真实交互走查）：移动端导航浮层、44px 触控命中区、软键盘弹窗、窄屏行内控件与长表横滚；**13 个文件**。
- 续轮 16（引导与提示体验）：首次使用引导、操作后持久反馈、错误行动提示 `withActionHint`、危险操作确认与表单约束；**22 个文件**。
- 续轮 17（图标与视觉一致性）：补齐缺失图标、emoji/文本符号换 AntD 图标、同图标语义拆分与状态色统一；**9 个文件**。
- 续轮 18（最终回归与总结）：四条交叉线复核；修复密度切换 padding、WorkBuddy 补领明细与 `unverified` 类型、CSV/日期共享设施残留；**5 个 web/src 文件**（另更新本状态文档）。

**验证**：`cd web && npm run build`（`vue-tsc --noEmit && vite build`）最终通过，无类型错误；仅既存的大 chunk 体积告警（antd 989.03 kB / echarts 572.62 kB 等，与本轮无关）。`git diff --check` 退出码 0（无空白错误）。`web/package.json` 无 test 脚本；补跑唯一读 `web/dist` 的离线套件 `node --test test/unit/admin-security-headers.test.js`，11/11 通过（含 dist/index.html 的 CSP 内联脚本 hash 与「前端无 v-html」断言）。按要求未启动/重启任何后端服务、未提交代码，轮次 14~17 的未提交改动全部保留，未回退、未覆盖。

**未修问题清单**：无。所有本轮发现的真实回归均已修复；`UsageView` 的月度账单导出仍走服务端 Blob 属既定口径（服务端自带 BOM，不适用客户端 `exportRowsCsv`），不是遗留缺陷。

### 轮次 17 — 图标与视觉一致性（2026-12-03）

**走查方法**：纯静态审计（playwriter MCP 连接超时不可用，按要求不启动/重启任何后端服务，只做源码审计 + `npm run build` 验证）。先读轮次 8/11/12/13/14/15/16 摘要、`components/antd.ts`、`style.css` 的 `--lab-*` 状态色与 `StatusTag.vue`，再全量 grep `@ant-design/icons-vue`、`<XxxOutlined/Filled>`、`<template #icon>`、emoji/符号字符、inline SVG 与 `aria-label`/`title`，只查图标/符号/状态标记的视觉一致性问题，不重复样式 token 迁移。

**发现并修复（9 个文件，按五类）**：

1. **运行时空白图标（1 处，高危）**
   - `views/ChatLabView.vue`：消息元信息里的消耗 chip 用了 `<ThunderboltOutlined />`，但 `@ant-design/icons-vue` 的 import 清单没有它——Vue 把未知组件静默渲染成空标签，每条回答的「积分」前都没有闪电图标（不报错、不提示）。补上 import。**全项目图标是各 SFC 本地 import，不走 `antd.ts` 全局注册表**；逐个核对全部图标标签与 import 清单后，这是唯一漏项。

2. **emoji/文本符号与 AntD 图标混用（2 个文件）**
   - `components/SessionBrowser.vue`：工作目录列表用 📁 / 📄 emoji 当文件类型图标，跨平台（Windows 彩色 emoji / Linux 字体缺失）字形不一致且不跟随深浅主题颜色；改为 `FolderOutlined` / `FileTextOutlined`（`mr-1` 统一间距），「← 上级目录」的文本箭头改为 `ArrowLeftOutlined`。
   - `views/WebAccountsView.vue`：任务清单用 `✓` / `○` 文本符号表示完成/未完成；改为 `CheckCircleOutlined` / `ClockCircleOutlined`（绿色/灰色继承既有状态色）。「代理✓」这种半符号按钮改为「代理（已配置）」并补 title，未配置时也有明确可点文案。

3. **同图标表达不同含义（1 个文件）**
   - `components/workbuddy/WorkBuddyAccounts.vue`：同一张账号卡上「改名」「配置代理」「配置分组」三个按钮都用 `EditOutlined` 铅笔图标，只能靠旁边小字区分。改为「改名=EditOutlined / 配置代理=GlobalOutlined / 配置分组=TagsOutlined」，aria-label 与 title 保持原样。

4. **图标与文字语义冲突（1 个文件）**
   - `layouts/MainLayout.vue`：侧栏「运维」页（运行日志 + 告警与指标）用 `CodeOutlined`（`</>`），会被读成「代码」而非运维监控；改为 `MonitorOutlined`。

5. **同一状态不同颜色语义（5 个文件）**
   - `views/DashboardView.vue`：三个通道状态卡里的 `refreshExpired`「已过期」标签原为橙色——与紧邻的「临期」同色，且与 `TokenExpiryTag` / `ModelsView` 登录态表的「已过期=红」相反；统一改红（橙色只留「临期」）。
   - `views/QoderRuntimeView.vue`：自动签到结果表把「已领取」标 cyan、「今日已签」标 default，与账号卡/批量签到结果的「成功=绿」不一致；统一改绿。
   - `views/WebAccountsView.vue`：`checkinColor` 把「未签到」落成 default 灰，而 Qoder/TRAE/WorkBuddy 账号卡与积分明细的「未签到」都是橙色（待办提醒）；改橙。
   - `components/qoder/QoderAccounts.vue`、`components/traework/TraeworkAccounts.vue`、`components/workbuddy/WorkBuddyAccounts.vue`：签到状态查询失败时标签落 `default` 灰（Qoder 文案还是「状态未查询」），与页面里橙色的「查询失败」警告横幅语义不一致；统一为橙色「查询失败」标签（灰色只留给真正未知/不适用）。

6. **状态标签的 null 语义（1 处，归入图标/状态标记一致性）**
   - `components/SessionBrowser.vue`：MCP connector 的 `enabled` 类型是 `boolean | null`，手写 `record.enabled ? 'green' : 'default'` 把上游没给的 null 说成「停用」；改用共享 `StatusTag`（null 如实显示「—」），同时消掉一份手写启停标签。

**复核明确未改**：AntD 内置图标（`a-alert show-icon`、`a-steps`、Select 箭头等）由组件自身提供，不纳入本地图标清单；`ModelsView` 的「已过期」自学习条目用灰色正文（是数据单元格里的陈旧注记，不是操作状态 badge，保留弱化）；`AgentSetupView` 的 `+/−` diff 前缀是刻意的主判据（颜色辅助，色觉差异可用）；登录链接「点此打开登录页 →」等文案箭头属于正文排版，不改；`AccountTransferCard` 导入结果里的橙色「N 个凭证已过期」是成功导入内的部分警告，不是状态列；通道标签颜色（Qoder orange / WorkBuddy geekblue 等）是实体标识不是状态语义，本轮不改。

**验证**：`cd web && npm run build`（`vue-tsc --noEmit && vite build`）改动过程中多次执行、最终通过，无类型错误；仅既存的大 chunk 体积告警。按要求未启动/重启任何服务、未提交代码；轮次 14、15、16 的未提交改动全部保留，未回退、未覆盖。

### 轮次 16 — 引导与提示体验（2026-12-03）

**走查方法**：纯静态审计（playwriter MCP 本会话连接超时不可用，按要求不启动/重启任何后端服务，只做源码审计 + `npm run build` 验证）。先读 `ErrorBanner` / `EmptyState` / `utils/errText.ts` / `utils/quietToast.ts` 与轮次 3、6、8、10、13、14、15 摘要，避开已完成的空态容器、状态色与响应式设施；本轮只查「第一次进来不知道下一步、操作后不知道为什么、失败后不知道怎么恢复」的引导与提示文案/位置问题。

**发现并修复（22 个文件，按五类）**：

1. **首次使用引导（8 处）**
   - `views/LoginView.vue`：登录页只提示「初始密码见启动日志」，日志丢失后没有出口。页脚补「首次使用」说明与唯一本地自救命令 `node src/admin/server.js --reset-admin --password=新密码`（会强制该账户重新登录）。
   - `views/KeysView.vue`：网关离线提示补启动命令 `npm start` / `start.bat`；无 Key 空态补「新建 Key → 用配置示例接入客户端 → cc-switch 用配置到 cc-switch」的顺序。
   - `views/ModelsView.vue`：TRAE / Qoder / WorkBuddy 额度空态补「到账号管理添加」；千问模型空态补「先确认账号管理里有可用千问账号再刷新」；搭子积分/路由组空态补数据缺口与 `data/route-groups.json` 的下一步；千问余额空态补账号管理指引。
   - `views/PointsView.vue`、`views/UsageView.vue`、`views/DashboardView.vue`、`components/CheckinDetailCard.vue`：所有「还没有 X 账号」空态补「到『账号管理』添加」；Dashboard 上游状态在网关未启动时补启动命令与刷新提示。
   - `views/AgentSetupView.vue`：Key 下拉为空时明确「可能是还没有 Key 或旧 Key 明文未存」，并给出先到 API Key 页新建或手填 token 的下一步（带 `keysLoaded`，加载中不误报）。
   - `views/AccountView.vue`：千问登录态页说明补「到账号管理走设备授权」；修正 refresh token 过期时仍提示「重开千问办公客户端」的过时文案（改为账号管理删除后重新登录，无需开客户端）。

2. **操作后反馈（7 处）**
   - `components/workbuddy/WorkBuddyAccounts.vue`：成长任务补领原来无论结果如何都 `message.success`，失败行也被绿色成功遮住。改为按失败/未完成数用 warning，并把逐账号「领 N / 未验证 / 跳过企业号 / 失败原因」持久展示在页面（不进 toast 即消失）；补领确认框带当前分组下可用账号数。签到单号误把 `{ok,results}` 信封当一条结果（会显示「undefined：失败」）修正；批量签到补 `ok:false` 与空结果守卫。
   - `components/CheckinDetailCard.vue`：签到补签原来只有逐账号明细、没有结论。补「检查完成：待补 X（已签 Y、停用 Z）」与「补签完成：尝试 X · 到账 Y · 今日已签 Z · 失败 W」；修正后端 `summary.ok` 已包含 `already` 导致重复计数。
   - `components/qoder/QoderAccounts.vue`：批量签到新增逐账号持久明细（到账/已签/响应成功但到账 0/同人已领/拦截/失败），不再只报第一行；`ok:false` 与空结果不再被当成成功。
   - `components/traework/TraeworkAccounts.vue`：批量运维新增持久结果条，列出全部失败账号与原因（原来 toast 只列前 2 个）；签到结果补 `ok:false`/空列表守卫，避免「全部完成」假成功。
   - `views/WebAccountsView.vue`：单账号签到/抽奖/刷新补 catch 与错误 toast（原来网络失败只剩按钮转圈）；一键抽奖失败账号逐条写进结果条；批量签到 0 个账号时不再播报「全部签到成功（0 个账号）」。
   - `views/StorageView.vue`：清理的部分失败原本只有一条成功 toast + 多条瞬时错误，补页面常驻「删除 N / 释放 X / 失败 M（逐条原因）」结论。
   - `views/UsageView.vue`：用量聚合的三个 CSV 导出原来完全无反馈，补成功 toast（含行数）与空维度 warning；月度账单 toast 补当前月份。

3. **错误提示可行动性（共享设施 + 5 个页面）**
   - `utils/errText.ts`：新增 `withActionHint()`，只把语义明确的高频失败翻译成下一步：没有可用账号 → 去「账号管理」添加/启用；refresh/access token 过期 → 重新登录；额度/积分不足 → 去「积分明细」核对并签到；限流/排队 → 稍后重试或看「通道风控」。已自带指引的文案不重复追加；`errText` 的 502/503 从「服务内部错误」改成「服务暂不可用——确认网关进程在运行后重试」。
   - `views/ModelsView.vue`：模型表/额度/计费自检/输出上限探测的错误统一过 `withActionHint`；`views/ChatLabView.vue`：流式与非流式错误都走 `errText + withActionHint`（非流式不再只显示 `Request failed with status code 503`）；`views/MediaView.vue`：生图/TTS/视频/搜索的接口错误统一加下一步；`views/PointsView.vue`、`views/UsageView.vue` 的额度空态同步接入。
   - `components/traework|workbuddy|qoder|qwenwork/*Accounts.vue`：通道不可用/读取失败横幅补「先看账号卡：启用/删除后重新登录/refresh token 过期处理」的可行动说明。
   - 三通道登录弹窗（Traework / Qwenwork / Qoder）：生成登录链接失败时 `loginError` 原来只在最后一步渲染，用户停在第一步点按钮没有任何反馈；第一步补错误框（TRAE 另补回环降级原因在第二步可见）。
   - `components/qwenwork/QwenworkAccounts.vue`：`count=0` 时原代码把正常空列表写成 `err='没有千问账号'`，页面同时显示「读取千问办公账号失败」横幅与空态，首次进入会被误读为故障；改为只有后端明确 `error` 才算失败。

4. **危险操作确认（5 处）**
   - `components/TrashDrawer.vue`：清空回收站确认补「共 N 条连同凭据立即销毁」。
   - `components/AccountTransferCard.vue`：导入确认的「记录数」原按顶层键数算（标准信封会显示 4 条），改为按 `channels[].accounts` 实际条数；通道列也改为文件内实际通道（导出全部通道时不再写当前通道）；文件选择提示补「本工具导出的账号 JSON」。
   - `views/WebAccountsView.vue`：一键抽奖确认补「N 个有次数账号（共 M 个）」与无可抽时禁用。
   - `components/workbuddy/WorkBuddyAccounts.vue`：成长任务补领确认补当前分组可用账号数。
   - `views/UsersView.vue`：恢复配置备份确认补备份内配置文件数量与文件名清单；`views/BackupView.vue` 冲突策略改动后立即作废旧预览并提示重新预览（原来会按旧策略计数去执行新策略导入）。

5. **表单约束提示（2 处）**
   - `views/MediaView.vue`：生图数量补「张（1–4）」、图搜结果数补「个（1–10）」。
   - `components/workbuddy/WorkBuddyAccounts.vue`：手动 token 导入补「accessToken/refreshToken 必填，uid/昵称可选」的输入前说明。

**复核明确未改**：`ErrorBanner` / `EmptyState` / `quietToast` 的既有四态语义和状态色不改；`LoginView` 移动端 `100dvh` 与 `CheckinDetailCard` 浅色边框属于轮次 14/15 工作区改动，原样保留；所有空态容器与已有成功 toast 均不重写；未改后端、接口、构建配置、`package.json`。

**验证**：`cd web && npm run build`（`vue-tsc --noEmit && vite build`）在改动过程中多次执行，最终通过，无类型错误；仅既存的大 chunk 体积告警。按要求未启动/重启任何服务、未浏览器实测（playwriter 连接超时），只做静态审计 + 构建验证；轮次 14、15 的未提交改动全部保留，未回退、未提交。

### 轮次 15 — 移动端真实交互走查（2026-12-03）

**走查方法**：纯静态审计（playwriter MCP 本会话连接超时不可用，按要求不启动/重启任何后端服务，只做源码审计 + `npm run build` 验证）。先读轮次 1/7/8/12/13/14 的响应式与交互改动面避免重复，再通读 `MainLayout.vue`、`style.css` 的 ≤1366/≤1024/≤768 断点块、`PageHeader.vue`、`TableDensitySwitch.vue` 与全部 `a-modal`/`a-drawer`、长表、工具条。重点只查「窄屏下操作能不能完成」，不改桌面断点与既有 token 体系。

**发现并修复（13 个文件）**：

1. **手机端导航完全不可达（高危）** — `MainLayout.vue` 的侧栏在 ≤768px 被 `left:-216px` 整个移出视口，且顶栏没有任何菜单入口：手机用户只能停留在落地页，账户管理/模型/积分等所有其它页面都进不去。新增顶栏「菜单」按钮（≤768px 显示，44×44）+ 半透明遮罩，复用同一份侧栏作为浮层拉回；打开时强制展开（避免 `breakpoint="md"` 把侧栏压成 80px 图标条）、清掉 `position:fixed` 下的负 margin、隐藏无意义的折叠触发器；关闭态 `visibility:hidden` 防 Tab 进入屏幕外菜单；支持遮罩/Esc/路由变化关闭、背景滚动锁定、焦点移入与归还。同步把侧栏菜单项高度在手机档补到 44px、右上用户标签限宽省略。
2. **触屏命中区不足（中危）** — 轮次 13 新增的 `TableDensitySwitch`（AntD small Select 仅 24px 高）与各页「导出 CSV / 导出明细」等 small 按钮，在手机上很难点中。`style.css` 新增 `(max-width:768px), (pointer:coarse)` 基线：页头操作区、卡片头/extra、卡片工具条、弹窗底部/确认框/气泡确认、顶栏的按钮与下拉统一 44px；下拉选项与菜单项 40px；开关用透明伪元素把命中区扩到 44×44（不改变视觉）；弹窗/抽屉关闭键 44px。
3. **长弹窗 + 软键盘够不到「确定」（中危）** — `style.css` 给手机弹窗加 `max-height: calc(100dvh - 32px)` 的纵向 flex：header/footer 固定、body 独立滚动，弹窗底部按钮换行不溢出；`LoginView.vue` 改为 `100dvh` + 可纵向滚动（原 `overflow:hidden` 会把键盘弹起后的登录按钮裁掉）、手机收窄卡片内边距、装饰辉光改 fixed 不参与滚动高度；`ChatLabView.vue` 对话区高度从 `100vh` 升级为 `100dvh`，输入区与发送键不再被软键盘顶出屏幕；输入区的通道/模型/模式三个 small 下拉在触屏下补到 44px。
4. **窄屏行内控件溢出（中危）** — `MediaView.vue` 图搜行（输入框+数字+搜索键）补 `flex-wrap` 与输入 `min-w-0 flex-1`；`QoderRuntimeView.vue` 两处「保存签到配置 / 保存配置」操作行补 `flex-wrap`；`ModelsView.vue` 路由组名称+长状态标签行补 `flex-wrap`；`StorageView.vue` 页头与「条目明细」工具条改用 `a-space wrap` / `flex-wrap`；`TraeworkAccounts.vue` 登录三步弹窗的「关闭 / 取消这次登录 / 手动粘贴」三键行补 `flex-wrap`（390px 下原本溢出弹窗）。
5. **长表在窄屏没有横向滚动（中危）** — 给缺少 `:scroll` 的多列表补最小宽度：`PointsView.vue` 12 张表（TRAE 按账号额度 8 列 900px、TRAE 逐笔 760、千问逐笔 640、Qoder 账号/用量/逐笔、WorkBuddy、配额账号、来源、逐笔发放、操作流水等）；`ModelsView.vue` 4 张表（千问模型、WorkBuddy 模型、别名映射、max_tokens 自学习）；`QoderRuntimeView.vue` 3 张表（自动签到结果、凭证健康、模型锁池）；`OpsAlertsView.vue` 活跃告警表；`SessionBrowser.vue` 会话表；`TrashDrawer.vue` 回收站表。`style.css` 另补手机分页条 `flex-wrap` 与卡片头 `flex-wrap`（长 extra 文案不再挤掉标题）。**粘性表头复核**：全站均沿用现有 `≤1366px` 全局关闭规则，无本地覆盖，不改。

**复核明确未改**：全部 `a-modal`/`a-drawer` 宽度均已为 `min(Npx, calc(100vw - 32px))`（ReqLogs 详情抽屉按视口 100%），无新增固定宽；顶部通道切换器 ≤768px 的横向滚动是既有正确实现（本轮只补按钮高度）；`PageNav` 在 ≤1100px 已隐藏 chip 仅留返回顶部，无遮挡；4~5 列的短表保留自适应布局，不为了统一强行加横向滚动。

**验证**：`cd web && npm run build`（`vue-tsc --noEmit && vite build`）改动过程中多次执行、最终通过，无类型错误；仅既有的大 chunk 体积告警。**未做真机/浏览器断言**：playwriter MCP 连接超时（`CONNECT_TIMEOUT`）不可用，按要求不启动/重启服务，只完成静态审计与构建验证；轮次 14 的未提交改动全部保留，未回退、未提交。

### 轮次 14 — 浅色主题完整走查（2026-12-03，续轮第二轮）

**走查方法**：本轮只查浅色主题（`themeMode='light'` / `html` 无 `.dark`）独有问题，不复用前 13 轮的响应式/空态/表格设施；先做全量静态扫描，再对可静态判定的改动跑构建；浏览器用 `vite preview`（静态前端）+ 路由 mock 抽查，不启动/重启后端。

- **`--lab-*` 变量对照**：`grep var(--lab-` 得到 83 个实际引用，与 `style.css` `:root` 的 83 个声明逐一比对——无未声明、无拼写差异；`html.dark` 覆盖的 42 个变量在 `:root` 全部有浅色基线，不存在「只在深色定义、浅色无值」的变量。
- **白/黑硬编码**：扫描 `web/src` 全部 `.vue`/`.ts`/`.css` 的 `#fff`/`#000`/`rgba(255,…)`/`rgba(0,…)` 与 `white`/`black` 关键字——除主题 token 本身（`App.vue` 浅色 seed、`chartTheme` 浅色面、`LoginView` 的 mask `#000`、`logo.svg` 白描边）外，无页面级白底/黑底专用硬编码。
- **`dark:` 配对**：全站仅 4 处 `dark:` 工具类（`McpAccessCard`/`SessionBrowser` 的 pre、`ModelInfoTable`/`ServerLogsView` 的跟随态），均有浅色兜底类，`darkMode:'class'` 与 `html.dark` 一致。
- **AntD 浅色 token**：`LIGHT_THEME` 与 `DARK_THEME` 的 `components` 键集合一致（Table/Menu/Tabs/Dropdown）；`colorPrimary` 浅色 `#0891b2`，Select/Modal/Message/Tooltip 等浮层由 token + `style.css` 统一承接，未发现「只覆盖深色、浅色回默认蓝/反色」的浮层。
- **图表**：`chartTheme.ts` 浅色色板对白底对比为 SERIES `#0284c7/#d97706/#059669/#db2777` = 4.1/3.19/3.77/4.6:1（满足图形 3:1），INK.primary 14.6:1、secondary 5.4:1、muted 2.89:1；四个图表页均有 `lab:theme` 监听并重绘全部实例（Dashboard 10、Usage 2、Points 1、BalanceTrend 1），无漏网。
- **`index.html`**：`theme-color` 默认 `#f2f4f8` 与浅色 `--lab-bg` 一致，内联脚本按 localStorage/系统偏好改写深色 `#0b111c`；`color-scheme` 的根内联值与 `theme.ts`、`style.css` 三处一致，浅色下正确。

**发现并修复（4 项，8 个文件）**：

1. **solid radio 选中态文字与底色同色（不可见）** — `style.css` 全局 `.ant-radio-button-wrapper-checked:not(...) { color: var(--lab-primary) !important }` 原本只考虑 outline 选中态（白底 + 青字）；`CcSwitchDialog` 的通道/应用两组 `button-style="solid"` 切换器选中态底色本身就是 `--lab-primary`，被这条 `!important` 压成同色（浅色 `#0891b2` on `#0891b2`、深色 `#22d3ee` on `#22d3ee`，均为 1:1），选中标签完全看不见。拆成两条规则：outline 组保持 `--lab-primary`；solid 组改用 `--lab-on-primary-dark`（浅色 `#06232c` on `#0891b2` ≈4.44:1，深色 `#04222b` on `#22d3ee` ≈9.16:1）。`PointsView` 账号按钮原有同值 scoped 覆盖不受影响。
2. **深色专用边框在浅色下变成近黑线** — `CheckinDetailCard` 的 TRAE 今日补签块 `border-slate-700/60`、`ModelsView` 千问能力覆盖区 `border-t border-slate-700`：深色下是合理的浅灰分隔线，浅色白卡上则是 `#334155` 近黑描边，与全站 `--lab-border` 体系不一致。改为 `border-slate-200 dark:border-slate-700(/60)`（浅色 `#e2e8f0` ≈ `--lab-border`，深色保持原值）。
3. **`text-slate-300` 占位符/分隔符在浅色下近乎不可见** — 7 处（`ReconcileCard` 1、`SessionBrowser` 3、`QoderRuntimeView` 1、`PointsView` 1、`ModelsView` 1）渲染「—」「/」「#」：slate-300 `#cbd5e1` 在白底对比仅 1.48:1（约等于消失）。按既有约定（占位与装饰用 slate-400）统一升到 `text-slate-400`（`#94a3b8`，2.56:1；深色 remap `#93a6bf` 仍清晰）。
4. **`ChannelBalanceCard` 行焦点环在浅色下不可见** — `outline: 1px solid rgba(--lab-primary-bright-rgb, .5)` 的亮青 `#22d3ee` 在白底合成后对比约 1.3:1，键盘焦点几乎看不到。改为全站统一的 `2px solid var(--lab-primary)` + `outline-offset: 1px`（浅色 `#0891b2` 3.68:1，深色亮青 9.16:1）。

**复核明确未改**：`--lab-*` 变量无缺失；`App.vue` / `chartTheme.ts` / `LoginView` 的固定色均为 token 或遮罩/画布专用；4 处 `dark:` 均有浅色兜底；AntD 浮层 token 浅深两套键一致；四张图表的 `lab:theme` 重绘覆盖完整；`index.html` 的 `theme-color`/`color-scheme` 正确。`text-slate-400` 全站大量用于辅助文字属于既有浅色基线，不按 WCAG 逐条升级（避免为了统一而改语义等价写法）。

**验证**：`cd web && npm run build`（`vue-tsc --noEmit && vite build`）改动前后各跑一次、最终通过，无类型错误；仅既存的大 chunk 体积告警。浏览器用 `vite preview` 托管构建产物（静态前端，**未启动/重启后端**）+ Windows Edge：① `tools/ui-shot.js` 强制 `localStorage['dumate.admin.theme']='light'` 实测登录页（1600×1000），白底深字/输入框/主按钮/卡片描边正常；② 临时 Playwright 脚本路由拦截 `/api/admin/**`（空数据 mock）抽查 Models / Points / ChatLab 三页，浅色渲染无白底白字、无失效浮层；Keys 页点开「配置到 cc-switch」弹窗，用 `getComputedStyle` 断言 solid 选中 radio 为 `color rgb(6,35,44)` / `background rgb(8,145,178)`（#06232c on #0891b2，修复前同色不可见），页面无 pageerror。Dashboard 的 mock 数据形状不完整未作视觉结论（属 mock 限制，非主题）；真实数据页与后端按指令未启动、不做真机。按要求未提交，改动留在工作区。

### 轮次 13 — 表格与数据展示体验（2026-12-03，续轮第一轮）

**扫描方法**：三路独立审计（按文件分组全量读码，覆盖 26 个含 `a-table` 的视图/组件 + 共享 utils/store）+ 主代理逐条复核。
对照前 12 轮改动面，只改**表格与数据展示**这条线，不重复此前已做的响应式、空态、样式 token、性能。

**① 表格密度：全站长表接入可持久化的行密度切换（新增 2 个共享设施 + 24 个文件接线）**

此前全站 60 个 `a-table` 一律写死 `size="small"`，行高没有用户可控入口——想一屏多看行与想看清
单元格小字的人面对同一副密度，只能整体缩放页面（连带放大侧栏/卡片/图表）。本轮接入紧凑/默认两档切换：

- **新增 `stores/table.ts`** — `tableDensity` 响应式开关（`compact`/`default`，localStorage 持久化，
  键 `dumate.table.density`，隐私模式回落默认档）。`tableSize()` 直接给 `:size` 透传（`compact→'small'`、
  `default→''` 即 AntD 默认行高），映射只写一处。与 `stores/ui.ts` 的阅读模式分工明确：阅读模式改全站
  排版尺度，本开关只改 a-table 行高，互不干扰。
- **新增 `components/TableDensitySwitch.vue`** — 用既有 `LabSelect` 承载（复用它的视觉隐藏 label +
  信号色聚焦环，屏幕阅读器能读出「表格行密度切换」）。紧凑/默认两档各带 title 说明。
- **24 个文件接线**：所有 `a-table` 的写死 `size="small"` → `:size="tableSize()"`（含 5 处带 `v-else`
  的多行标签，逐处核过）。涉及 `views/` 下 16 个页面（PointsView 14 张表、DashboardView 9、UsageView 5、
  WebAccountsView 4、ModelsView 6、QoderRuntimeView 3、UsersView 2、StorageView 2、AccountView 2、
  BackupView 2、KeysView 1 等）+ `components/` 下 8 个（SessionBrowser 5、ReconcileCard、CcSwitchDialog、
  ModelInfoTable、TrashDrawer、三通道 LoginState）。
- **页头工具条挂切换器**：18 个数据页的 `PageHeader #actions` 末尾加 `<TableDensitySwitch />`（含
  KeysView/UsersView/ModelsView 三个原本 PageHeader 无 `#actions` 的页面，补开该插槽）。

**② 导出/复制：长表补 CSV 导出（新增共享工具 + 3 处接线）**

此前只有 UsageView 有客户端 CSV 生成，其余长表无导出。新增共享工具收敛公式注入防护与下载逻辑：

- **新增 `utils/exportCsv.ts`** — `csvCell`（公式注入防护：前导 `= + - @` 加单引号 + 引号转义，与后端
  月度账单 `csvCell` 同款口径）、`buildCsv`（BOM + CRLF）、`downloadCsv`、`exportRowsCsv`（泛型保留行
  类型，调用方传表头 + `rowOf`，不重新格式化界面富渲染列）。
- **`ReqLogsView`** — 工具条加「导出 CSV」，导出当前页网关请求 / 积分明细（含时间/路径/通道/模型/账号/
  状态/耗时/Token/扣费/调用方/IP，取原始值不重新格式化）。
- **`PointsView`** — 操作流水工具条加「导出明细 CSV」，导出当前已拉到的 `ops.rows`（自动发放行时间取
  `granted_at`，与界面显示一致）。
- **`KeysView`** — key 列表加「导出 CSV」，导出全部 key 的名称/前缀/通道/区域/状态/今日用量/有效期，
  **刻意不含明文**（明文仅管理端查看弹窗，导出落盘会泄露完整 key，与既有口径一致）。

**③ 列排序：高频数值列补 `sorter`（3 个文件）**

此前多数表数值列不可排序，「谁花得多/谁跑得最多/谁快过期」只能肉眼看。

- **`KeysView`** — 用量列按请求数、有效期列按到期时间排序（不过期 null 排最后）。
- **`PointsView`** — TRAE 按账号额度表的剩余/上限/已消耗/签到可得四列、按来源统计表的笔数/总额/已用/
  剩余四列加 `sorter`（复用既有 `numSorter`，**把 `numSorter` 定义上移到首个使用处之前**，修掉它被
  `twColumns` 引用却定义在后导致的 TDZ 隐患）。
- （UsageView、ReqLogsView、PointsView 三处量化表本就有 sorter，本轮复查确认仍生效，未重复加。）

**④ 长文本单元格：补齐截断与 tooltip（2 个文件）**

- **`UsersView`** — 审计详情列原 `ellipsis: true`（列）+ `break-all`（子 span）互相打架，长详情把行撑高、
  ellipsis 永不生效。改为单行截断 `truncate` + tooltip 看全文，与请求日志路径/模型列同口径。
- **`ReqLogsView`** — 网关请求账号列原只有 tooltip 无截断，长显示名折行把行高撑参差（路径/模型列本就
  `truncate`，口径不一致）。补 `truncate` 统一。

**⑤ 工具条一致性：分页统计条补齐（1 个文件）**

- **`StorageView`** — 条目明细表分页原 `{ pageSize: 20, showSizeChanger: false }` 无统计，补
  `showTotal: (t) => `共 ${t} 个条目``，与 ReqLogsView 等页的分页统计口径一致。（ServerLogsView 是
  SSE 实时缓冲，工具条已带实时行数，分页不套 showTotal——缓冲行数与页内总数是两回事，未改。）

**⑥ 格式化统一：新增共享日期函数，迁移散落的 `toLocaleDateString`（4 个文件）**

各页散落 `new Date(x).toLocaleDateString('zh-CN')`（到期日/发放日这类纯日期场景），格式与空值兜底各写一份。

- **`utils/format.ts`** — 新增 `fmtDate`（纯日期 `yyyy/M/d`、24h、空值 `—`，与 `fmtTime` 同口径）。
- **迁移到 `fmtDate`**：`DashboardView`（token 到期、最早到期）、`PointsView`（套餐包到期，顺带统一
  `dateText`）、`workbuddy/WorkBuddyAccounts`（套餐到期）、`qoder/QoderAccounts`（最早到期）。
- **`PointsView` `fmtTw`** — 原 `n.toFixed(2)` 无千分位，与全站数字列对不上，改为共享 `fmtNum(n, 2)`。
- **刻意保留**：`ReqLogsView` 的本地 `compact`（阈值 1e4、小写 k，对齐请求日志页刻意口径）、
  `ReqLogsView`/`ChannelPolicyView` 的本地字节格式（对齐后端 `image-budget.human` 逐字口径，前端单方面
  改会两处失配）——这三处按 CLAUDE.md 纪律**不迁移**，只补注释说明保留理由。

**⑦ 前端类型修正（1 个文件）**

- **`api/keys.ts`** — `ApiKey` 补 `region` 字段（模板与表单早已使用，仅类型声明遗漏，属客户端类型
  对齐后端既有字段，非后端改动）。

**验证**：`cd web && npm run build`（`vue-tsc --noEmit && vite build`）在改动过程中跑了 6 次，最终一次
通过，无类型错误（过程中修了 `ActivityRecord` 的 `detail` 字段不存在的类型错误——导出取原始字段而非
渲染后的 `detail`，及 `exportRowsCsv` 泛型化以保留行类型）。仅既存的大 chunk 体积告警，与本轮无关。
新增产物：`TableDensitySwitch`（0.85 kB）与 `exportCsv`（0.50 kB）各成一个独立小 chunk，随页面懒加载。
按要求未起后端服务，只做静态构建 + 产物分析。

### 轮次 12 — 布局与响应式最终回归 + 最终报告（2026-12-03，初始清单最后一轮）

**回归方法**：三路独立审计（布局/响应式、交互与状态、token 与性能）并行全量读码 + 主代理逐条复核 +
`npm run build` 硬验证。对照前 11 轮改动面逐页复查，确认「改出新问题」的每一处都直接修掉，全部限定在前端。

**① 回归验证：确认无问题的部分（三路审计 + 逐条核对一致）**
- **构建**：`npm run build`（`vue-tsc --noEmit && vite build`）通过，无类型错误（本轮共跑 4 次，均绿）。
- **弹窗/抽屉宽度**：全部显式宽度的弹窗/抽屉都用 `min(Npx, calc(100vw - 32px))`，无写死溢出；
  未给宽度的走 AntD 默认 520px 且 AntD 自身在 ≤575px 收敛到 `calc(100vw - 16px)`。
- **`--lab-header-h` 链路**：MainLayout ResizeObserver → style.css 兜底 58px → ChatLabView `calc(100vh - var(...) - 40px)`
  完整无断点；全站再无写死的 `100vh - 96px`。
- **sticky 表头**：16+ 处 `offsetHeader: 58` 全部被 `style.css` ≤1366px 的全局规则覆盖，无本地覆盖残留。
- **AntD 按需注册**：全站 58 个 `<a-*>` 标签在 `components/antd.ts` 全部登记（逐个查了各组件 install 的附属件）；
  无 `import { App } from 'ant-design-vue'` 残留，27 处 `App.useApp()` 全部拿到同一个 `AppContextKey` 实例。
- **echarts 首屏**：唯一运行时 import 在 `utils/chartInit.ts`；构建产物 `index.html` modulepreload 只有
  vue / vendor / antd 三项，**echarts 不进首屏**；`chartTheme.ts` 为零依赖纯模块。
- **路由懒加载**：18 个路由全为 `() => import()`，无非路由静态引入 `views/*`。
- **防抖/节流**：`debounce` 在 UsersView、五个 `throttle` 在图表页全部在卸载时 `cancel()`。
- **Map 缓存**：三通道账号卡的 `creditById` 均为 computed，credits 变化才重建。
- **SSE 快路径**：`ServerLogsView` 的 `seq > last` 追加分支与原 `filter+sort+slice` 语义逐条等价
  （升序数组下无重复可插），容量窗口 500 一致。
- **aria / 空态 / errText**：`aria-expanded` 三个绑定的文案与状态对应正确；`errText` 对 null/undefined 无崩溃；
  空态 v-if/v-else 互斥正确；`LongErrorCell` 各调用点都有兜底文案。
- `EmptyState` 的 `narrow` 属性当前无调用点（筛选太窄的态在四个页面用 `locale`/内联文案实现），
  保留为共享组件的既定四态 API，**不是缺陷**，不删。

**② 发现并修复的回归问题（11 个文件，全部前端）**

**A. 组件/交互回归（4 处）**
1. **`components/TokenExpiryTag.vue` — 标签恒显示「已过期」**。`expired` 写成了普通函数，模板里
   `:value="!expired"` 是「否定函数引用」恒为 `false` → 三份登录态页（Qoder/TRAE/WorkBuddy）的
   access/refresh 到期标签**不管是否到期都走 false 分支**。改为 `computed`；同时 `falseText` 默认值
   补成 `'已过期'`（`StatusTag` 默认是「停用」，面向启停场景，过期 token 会显示成「停用」）。
2. **`views/ChatLabView.vue` — 清空对话后发送键永久禁用**。流式在途时点「清空对话」只清了 `messages`，
   没 abort 流也没复位 `sending` → SSE 成为孤儿流继续写已清空的列表，发送键与输入框
   （`:disabled="sending"`）永久禁用，只能刷新页面。现在先 abort + 复位 `sending` 再清列表。
3. **`views/WebAccountsView.vue` — 轮询失败后按钮被锁死却提示「可重新点」**。连续 3 次轮询失败只
   `stopPoll()`，`loginSession` 仍停在 `waiting`，主按钮保持 disabled、文案仍是「等待登录中…」，
   与 toast「可重新点浏览器登录」自相矛盾。现在置为 `timed_out`（该分支本来就会把按钮文案
   切回「重新发起登录」）。
4. **`components/PageNav.vue` — 键盘展开的导航被鼠标移出无端收起**。悬停态与键盘态共用一个 `expanded`，
   键盘用户用 Enter 展开后任何鼠标移出都会把它收回，`aria-expanded` 跟着翻回 false。拆成
   `hovered`（悬停）与 `expanded`（键盘翻转，新增 `toggleNav()`，切换时清 hover 否则「收起」立刻被重新展开），
   显示判据为两者任一为真，`aria-expanded` 仍只认键盘态。

**B. 序号守卫的 `finally` 未守卫（7 个文件 14 处）**：此前只守卫了数据写入，`finally` 里的
loading 复位没有比序号，**旧请求的慢响应虽在成功分支 return 作废，却仍会把新请求的 spinner 提前关掉**
（正是序号守卫要防的竞态在 loading 维度上的漏网）。全部改为 `if (seq === X) loading.value = false`：
`DashboardView`（refreshQw/Qd/Tw/Wb 四个 + 搭子主 load，5 处）、`ReqLogsView`（reqlogs + points，2 处）、
`ServerLogsView`（1 处）、`PointsView`（loadTw / loadQd / loadQw / 搭子 load / loadOps，5 处）、
`UsageView`（1 处）。

**C. AntD 组件级 token 是死配置（`App.vue`，两处主题块）**：`components:` 里写的键名在
ant-design-vue 4.2.6 **不存在**（`headerBg` / `headerColor` / `rowHoverBg` / `borderColor` /
`itemBg` / `itemSelectedBg` / `itemSelectedColor` / `inkBarColor` / `buttonSolidCheckedBg` …），
AntD 样式钩子按固定键名取值、未知键静默丢弃——**这些配置从未生效**，第 11 轮把值换成 `var(--lab-*)`
也还是死配置（真正的表/菜单/页签样式来自 `style.css` 与 MainLayout 的全局/深选择器规则）。
已按 `node_modules/ant-design-vue/es/<组件>/style/index.d.ts` 的真实键名改名
（`tableHeaderBg` / `tableHeaderTextColor` / `tableRowHoverBg` / `tableBorderColor` /
`colorItemBg` / `colorSubItemBg` / `colorItemBgSelected` / `colorItemTextSelected` /
`colorItemText` / `colorItemBgHover` / `colorItemTextHover` / `tabsActiveColor` / `tabsHoverColor`），
删掉无 ComponentToken 的 `Card` / `Radio` 块（两者 `ComponentToken` 为空接口，Radio 选中底色直接取
`colorPrimary`，已在 token 层钉对），并把键名对照写进注释防再次漂移。

**D. 圆角迁移的值漂移（`style.css` + 9 处）**：第 4 轮把 8px/7px 就近并入
`--lab-radius-sm`(10px)/`-xs`(6px)，**实际圆角变了**（+2px / −1px），与「同值等价」的迁移约定不符。
新增精确档位 `--lab-radius-8: 8px` / `--lab-radius-7: 7px`，把 9 处还原到原值
（ChannelBalanceCard 行、PageNav 芯片/返回键、MediaView 图片占位 ×2、OpsAlertsView 规则行、
QoderRuntimeView 配置格、ReqLogsView 详情格、TraeRuntimeView 健康格）。

**E. 窄屏工具条与固定宽表格溢出（4 个文件）**
5. **`views/PointsView.vue`** 操作流水卡头 `a-space` 补 `wrap`（三个下拉 350px 在 ≤768px 顶出卡片）。
6. **`views/KeysView.vue`** 每日配额弹窗 `a-space` 补 `wrap`，两个数字输入补 `max-width: 100%`。
7. **`views/UsersView.vue`** 请求日志保留策略行补 `flex-wrap` + 两个输入 `max-width: 100%`；
   用户表补 `:scroll="{ x: 550 }"`、审计表补 `:scroll="{ x: 600 }"`（768~1024px 固定宽列出屏）。
8. **`views/ChannelPolicyView.vue`** 限流冷却上限行补 `flex-wrap` + 输入 `max-width: 100%`。
9. **`views/ModelRulesView.vue`** 规则表补 `:scroll="{ x: 680 }"`（四列固定宽 610px，轮次 7 漏掉的同型问题）。
10. **`views/StorageView.vue`** 存储条目表补 `:scroll="{ x: 560 }"`。
11. **`style.css`** `.ghost-btn:hover` 补 `:not(:disabled)` —— 原来的 `!important` 压过了 AntD 自身的
    禁用态复位，禁用按钮仍显示「可点」的青色悬浮态（三个页面的 `ghost-btn` 带 `:disabled` 在用）；
    `:loading` 期间 AntD 会置 `disabled`，一并覆盖。

**F. 注释与取值不符（`style.css`）**：深色块 `--lab-on-primary-dark` 的注释写「与浅色 #06232c 等价」，
实际值是 `#04222b`。值不同是有意的（深色下选中底是更亮的亮青，需要更深的压字），改注释如实说明。

**③ 验证**：`cd web && npm run build` 通过（`vue-tsc --noEmit && vite build`，无类型错误；仅既存的
大 chunk 体积告警，与本轮无关）。产物核对：`index.html` modulepreload 三项（vue/vendor/antd，无 echarts）、
antd chunk 979.73 kB / gzip 286.70 kB、echarts 572.62 kB 仅被四个懒加载图表页引用。按要求未起后端服务，
只做静态构建与产物分析；本轮另用三个独立审计对全量前端代码做交叉读码，修复项逐条复核后落盘。

### 轮次 11 — 样式一致性第二轮（2026-12-03）

**复查结论（全站 grep 十六进制色值 / rgba / 圆角 / 阴影，逐处核对）**：
- 第 4 轮迁移的页面（BackupView / PointsView / ChatLabView / LoginView / QoderRuntimeView / MediaView / OpsAlertsView / TraeRuntimeView / ReqLogsView / ChannelBalanceCard / PageNav / ModelsView / AgentSetupView / CheckinDetailCard / ModelInfoTable / DashboardView / CcSwitchDialog / QwenworkAccounts / MediaView / 其余 8px→-sm 类）复核全部仍生效，**本轮不重复迁移**。
- 本轮 grep 发现第 4 轮**遗漏的三个源文件**：`App.vue`（AntD 浅色 token 大量字面量）、`layouts/MainLayout.vue`（壳层样式 12 处字面量）、`style.css` 自身页面规则里残留的 6px/7px/8px/5px 与 `#0f172a`/`#0e7490`。这三个是第 4 轮"页面逐页扫"没覆盖到的全局/壳层文件。
- **刻意保留项逐一确认**：登录页遮罩 `#000`（非主题色是遮罩黑）、ChatLabView 空态图标 `20px` 圆角（第 4 轮已判定形状性）、进度条/光标/滚动条 `3px/4px/1px/50%`（形状性）、`utils/chartTheme.ts` 的 canvas 色板（单一来源）、全部 AntD `:color` 属性、Tailwind 语义类（`text-red-600` 等，`html.dark` 已重映射）。

**新增 token（`web/src/style.css`）**：
- 主题不变档：`--lab-warn-base: #d97706`（顶栏告警角标原写死 `#d97706`，深浅两态都保持这一档，不走会随主题提亮的 `--lab-warn`）。
- 国际版紫（原 MainLayout 写死）：`--lab-intl-base-rgb: 147,51,234` / `--lab-intl-on: #c084fc`。
- slate 底色（原 `.example-pre` 写死 `#0f172a0a` / `#0f172a14`）：`--lab-slate-base-rgb: 15,23,42`，用 `rgba(var(--lab-slate-base-rgb), 0.04/0.08)` 保持原透明度。
- 登录页大圆角档：`--lab-radius-xl: 20px` / `--lab-radius-brand: 15px` / `--lab-radius-md: 12px`。
- 青色浮起阴影多档（原 MainLayout/style.css 写死的 `rgba(8,145,178,…)` 0.20/0.28/0.40/0.50 四档，几何各异但色值同源）：`--lab-shadow-primary-btn`（`0 2px 8px/0.20`，按钮基态）/ `-btn-hover`（`0 4px 14px/0.28`，按钮悬浮）/ `-sm`（`0 2px 8px/0.28`，logo）/ `-md`（`0 4px 14px/0.4`，logo 悬浮）/ `-glow`（`0 0 8px/0.5`，信号条）/ `-title`（`0 0 8px/0.3`，页头标题信号条）。
- 状态点辉光（原 MainLayout 写死的绿/黄/红三档 `0 0 6px`）：`--lab-shadow-ok-glow`（`.5`）/ `-ok-glow-strong`（`.6`）/ `-warn-glow` / `-danger-glow`（均 `.5`）。

**`style.css` 页面规则内硬编码迁移到 token（12 处，全部同值等价）**：
- `.ant-btn-primary` `#ffffff` → `var(--lab-on-primary-light)`；`0 2px 8px rgba(8,145,178,0.20)` → `var(--lab-shadow-primary-btn)`；`:hover` `0 4px 14px rgba(8,145,178,0.28)` → `var(--lab-shadow-primary-btn-hover)`（几何与透明度逐字节等价）。
- `.ant-tag` `6px`、`.account-card-error` `6px`、`.ant-select-dropdown .ant-select-item` `7px`、`.ant-skeleton` `6px`、`code` `5px` → `var(--lab-radius-xs)`；`.ant-pagination .ant-pagination-item` `8px`、`.ant-tooltip .ant-tooltip-inner` `8px` → `var(--lab-radius-sm)`。
- `.example-pre` `#0f172a0a` / `#0f172a14` → `rgba(var(--lab-slate-base-rgb), 0.04/0.08)`。
- `.page-head h2::before` 渐变停 `#0e7490` → `var(--lab-primary-deep)`；`rgba(8,145,178,0.30)` → `var(--lab-shadow-primary-title)`。

**`App.vue`（浅色 components 块字面量 → token，与深色块写法对齐；seed 色 `colorPrimary` 等是算法派生输入、必须给可解析实色，不动）**：
- Card `colorBgContainer` `#ffffff` → `var(--lab-surface)`；Table `headerColor` `#4e5f75` → `var(--lab-text-sub)`、`borderColor` `#e2e7ee` → `var(--lab-border)`；Menu `itemSelectedColor` `#0891b2` → `var(--lab-primary)`、`itemColor` `#4e5f75` → `var(--lab-text-sub)`、`itemHoverBg` `rgba(15,23,42,0.04)` → `var(--lab-hover)`、`itemHoverColor` `#1a2332` → `var(--lab-text)`；Tabs 三处 `#0891b2` → `var(--lab-primary)`；Radio `buttonSolidCheckedBg` `#0891b2` → `var(--lab-primary)`、`buttonSolidCheckedHoverBg` `#0e7490` → `var(--lab-primary-deep)`。

**`layouts/MainLayout.vue`（壳层样式 12 处）**：
- `badgeStyle` `#d97706` → `var(--lab-warn-base)`。
- `.logo-mark` `9px` → `--lab-radius-sm`；`linear-gradient(135deg,#0891b2,#0e7490)` → `var(--lab-primary-base),var(--lab-primary-deep)`；`#ffffff` → `--lab-on-primary-light`；`0 2px 8px rgba(8,145,178,0.28)` → `--lab-shadow-primary-sm`；`:hover` `0 4px 14px rgba(8,145,178,0.4)` → `--lab-shadow-primary-md`。
- `.ant-menu-item` `9px` → `--lab-radius-sm`；`.ant-menu-item-selected::before` `0 0 8px rgba(8,145,178,0.5)` → `--lab-shadow-primary-glow`。
- `.lab-sider-foot .dot` `0 0 6px rgba(5,150,105,0.6)` → `--lab-shadow-ok-glow-strong`。
- `.ch-switch` `10px` → `--lab-radius-sm`；`.ch-btn` `7px` → `--lab-radius-xs`。
- `.region-btn.intl.on` `rgba(147,51,234,0.14)` → `rgba(var(--lab-intl-base-rgb),0.14)`、`#c084fc` → `var(--lab-intl-on)`。
- `.ch-dot.ok/warn/bad` 三处辉光 → `--lab-shadow-ok-glow` / `-warn-glow` / `-danger-glow`。
- `.user-tag` `999px` → `--lab-radius-pill`。

**`views/LoginView.vue`（4 处，均同值等价）**：`.login-card` `20px` → `--lab-radius-xl`；`.brand-mark` `15px` → `--lab-radius-brand`；`:deep(.ant-input-affix-wrapper)` `12px` 与 `.login-btn` `12px` → `--lab-radius-md`。

**验证**：`cd web && npm run build` 通过（`vue-tsc --noEmit && vite build`，无类型错误；仅既存的大 chunk 体积告警，与本轮无关）。构建过程跑了 4 次（含一次修正等价性错误：按钮基态/悬浮阴影最初都误用了 `0 2px 8px` 档，已改回各自原几何，与写死值逐字节一致）。按要求未起后端服务，只做静态构建验证。

### 轮次 10 — 空状态与边界第二轮（2026-12-03）

**复查结论（三路独立审计 + 主代理逐条读码核实，只改第 6 轮之外的深挖项）**：
- 第 6 轮已治理的账号/额度/积分/日志三态、部分失败横幅、null→0 修正、筛选空态等复核全部仍生效；本轮专注三类遗漏：①静默 catch / 假成功态 / 无全文的长错误；②长耗时操作「还在等 vs 超时失败」；③并发响应的旧数据覆盖与多源聚合的部分失败。
- 审计明确**未改**的正确实现：`LoginView` 的 429/401/网络断三态、`MediaView` 原 errMsg 取 `response.data.error`、`SessionBrowser` 的四接口失败拼名、`CheckinDetailCard` 补签逐账号结果、`QoderAccounts` 批量签到 outcome 分类、`StorageView` 逐文件失败、`AccountTransferCard` 逐通道 errors、`format.ts` 的空值守卫（无 toFixed 崩溃点）、四通道 *Accounts 的加载/失败/真空三态。
- 后端零改动、接口零改动、构建配置零改动；所有修复都在展示层（文案、判据、respond 序号守卫、模板）。

**新增共享设施**：
- `web/src/utils/errText.ts` — axios 失败到人话的统一文案（后端 error 原样优先；401 登录过期 / 403 无权限 / 408/504/ECONNABORTED 超时 / 5xx 服务内部错误 / 无 response 且 Network Error → 无法连接），不猜、不改请求。
- `web/src/components/LongErrorCell.vue` — 长错误文本单元格：单行截断 + tooltip 全文 + 点击复制（浏览器拒绝复制时提示悬浮查看），替代四页共 6 处「slice(N) 硬截且无全文入口」。

**错误态（不再吞成空 / 假成功）**：
- `views/StorageView.vue` — 扫描/预览/清理三处 catch 统一走 `errText`，扫描失败与清理失败各加持久横幅；清理失败明确「下方仍是清理前快照」，不再 toast 一消就当没发生。
- `views/UsageView.vue` — `/usage/agg` 失败原因原样带进 `aggErr`；第二张卡的空态不再在接口故障时说「窗口内没有全价请求——前缀复用良好」（假成功），改说「读取失败，不能判断复用情况」。同页修 `slowShare()` 无样本时拼出光秃秃一个 `%`，以及缓存时间缺失时 `?? 0` 渲染成 1970-01-01。
- `views/KeysView.vue` — 网关模型候选读取失败加 `gatewayErr` 与就地说明「下拉为空不代表没有模型」。
- `views/ModelRulesView.vue` — 目录请求并发加请求序号守卫，旧区域慢响应不再覆盖新区域的规则/账号数。
- `views/UsersView.vue` — 审计筛选的并发请求加 `auditSeq`，旧筛选慢响应不再覆盖新筛选的表与总数。
- `components/TrashDrawer.vue` — 抽屉切通道加序号 + 通道复核，旧通道回收站列表不再覆盖当前通道（恢复操作可能指错通道）。
- `views/AgentSetupView.vue` — 写入失败时给「最近一次写入」卡打过期标记，旧成功结果不再被当成刚才写入的结果。

**超时态 / 长任务（区分还在等、超时、成功）**：
- `views/WebAccountsView.vue` — 浏览器登录 device flow 补 5 分钟客户端总超时（后端一直回 waiting 也不会永久转圈）；警示条显示「已等待 Xs / 上限 5 分钟」，到点转 `timed_out` 并把按钮文案改成「重新发起登录」。
- `views/MediaView.vue` — 生图/视频加每秒推进的等待秒表（原来视频只显示「…」不随时间变）；超时错误明确「本次等待上限 Ns，上游任务可能仍在执行」；失败时清掉上次 taskId（不再冒充本次结果）；errMsg 走 `errText` 区分网络断/超时。
- `views/ModelsView.vue` — Qoder 输出上限探测（十几分钟任务）补 20 分钟展示层上限、连续 5 次进度查询失败明确报错、每轮清除上一轮 `probeStatus`（不再拿旧 model/elapsed 冒充本轮），进度文案给出上限与「上游任务不受影响」。
- `views/ChatLabView.vue` — SSE 主动中断的半截正文加 `interrupted` 标记与「已中断（只收到部分内容）」chip，不再以正常完成的短回答形态呈现。

**部分失败（成功行与失败行都如实留痕）**：
- `components/LongErrorCell.vue` 接入六处：`ReqLogsView` 按账号账单错误、`WebAccountsView` 批量任务失败、`PointsView` 账号额度错误 / WorkBuddy 逐账号探针错误、`WorkBuddyAccounts` 自动签到结果错误（原来 slice(0,40) 无全文）、`BackupView` 分区错误、`QwenworkAccounts` 补手机号错误。
- `views/WebAccountsView.vue` — 批量签到由「成功 X / 失败 Y」计数扩展为逐账号明细横幅（含「今日已签」与失败原因）。
- `views/PointsView.vue` — 6004 窗口探针按 `results` 拆出「成功钉住 / 限流重排 / 失败」并逐条展示（后端 `sent` 把限流与错误也计入，原来会播报假成功）；WorkBuddy 官方账本加拉取中 spinner、失败原因全文、逐账号错误不再只列前 3 条。
- `views/ModelsView.vue` — 模型探测 `probeAll` 不再无条件 success：区分全成功 / 部分失败 / `data.ok=false` / 无结果。
- `components/qwenwork/QwenworkAccounts.vue` — 补手机号区分「部分失败」「全部查询失败」「确实没有手机号」，逐账号结果常驻。
- `components/workbuddy/WorkBuddyAccounts.vue` — 自动化四路配置读取的「部分失败」也列出失败模块名（原来只有四路全挂才有提示）。
- `views/BalanceTrendView.vue` — 观测一轮的部分失败从 240 字截断 toast 改为页面内可展开清单（逐账号、可复制全文），toast 只给结论。
- `views/BackupView.vue` — 导入按分区 `error` 统计失败数，汇总行按成功/失败变色；冲突键前 6 个之外补「共 N 个 + tooltip 全文」。
- `views/DashboardView.vue` — 到期积分 `?? 0` 改为 null 直传 `fmtNum`（缺失显示「— / 未提供金额」）；`fmt` 参数类型扩为可空。
- `views/ReqLogsView.vue` — 账号账单 `consumed_points ?? 0` / `total_count ?? 0` 改为 null 直传，查不到显示「—」而不是 0 分 0 笔。

**验证**：`cd web && npm run build` 在改动过程中跑了 6 次，最终一次通过（`vue-tsc --noEmit && vite build`，无类型错误；仅既存的大 chunk 体积告警，与本轮无关）。过程中修了一处类型错误（UsageView 的 Promise.all 失败值与 AxiosResponse 联合类型，改 `as any` 读取 `errorText`）与一处未使用 import。按要求未起后端服务，只做静态构建验证。

### 轮次 9 — 性能第二轮（2026-12-03）

**复查结论（先做基线 build + 全量静态审计，只改有实测收益的项）**：
- 路由级懒加载与聚合壳页异步组件**全部仍然生效**：`router/index.ts` 19 个页面全是 `() => import()`，无静态 import 回退；5 个 `*TabsView` 的 `defineAsyncComponent` + `visited` Set 惰性挂载完好；`grep` 确认没有任何非路由文件静态 import `views/*`。本轮不动这两处。
- 长列表分页复查：`ReqLogsView` 两张表服务端分页（limit 50/页）、`WorkBuddyAccounts` 50/页客户端分页、`ModelInfoTable` >30 行分页、`WebAccountsView` 账号卡 >50 行分页、轮次 5 补的 `PointsView` 三张表条件分页，全部仍生效。逐个核对 49 处 `:pagination="false"` 的数据源：绝大多数是**结构上就有界**的（按账号额度/按来源统计/配置表/单条详情弹窗/10~50 条封顶的记录卡），`SessionBrowser` 会话表已 10/页、Connector 模板已 10/页；没有发现「拉取数千行全量再客户端过滤」的页面（`loadOps`/`ReqLogsView`/`UsersView` 的筛选参数都在服务端）。这部分不改。
- 资源体积发现了**两处真实且量级很大的问题**（见下），另有渲染开销三处小修。

**① AntD 全量注册 → 按需注册（最大收益）**：
- 新增 `web/src/components/antd.ts` — 显式深路径 import 37 个组件 + `app.use()` 注册，覆盖模板中全部 54 个 `<a-*>` 标签（含各 `install()` 连带注册的附属件：TabPane/FormItem/SpaceCompact/MenuItem/RadioGroup/InputSearch/InputPassword/Textarea/Step 等，逐项查过 `node_modules/ant-design-vue/es/*/index.js` 的 install 实现）。之前的 `app.use(Antd)` 把 ant-design-vue 的**每个**组件都打进首屏入口块：Affix/Anchor/Avatar/Breadcrumb/Calendar/Carousel/Cascader/Comment/Image/List/Mentions/PageHeader/Popover/Progress/Rate/Result/Slider/Tour/Transfer/Tree/Typography/Watermark 等几十个一次都没用过。
- `web/src/main.ts` — 改用 `registerAntd(app)`，`message` 也改深路径默认导出（`ant-design-vue/es/message` 无具名导出，首次构建报 TS2614 后修正）。
- `web/src/App.vue` + 27 个页面/组件 — `import { App } from 'ant-design-vue'` → `import { App } from '@/components/antd'`（项目里 27 处 `App.useApp()` 必须拿到同一个 `AppContextKey` 实例；深路径与顶层 barrel 指向同一模块文件，符号在产物里只出现一次，已验证）。`theme` 也改 `ant-design-vue/es/theme` 默认导出。
- 效果（构建产物实测）：**antd chunk 1,339.87 kB → 979.73 kB（gzip 400.89 → 286.70 kB），−360.14 kB / −114.19 kB gzip**。

**② ECharts 移出首屏关键路径（第二大收益）**：
- 发现 `main.ts → stores/theme.ts → utils/chartTheme.ts → echarts/core`：theme.ts 只需要 `applyChartDark`（改一批纯常量），却通过 chartTheme.ts 顶部一行 `import * as echarts` 把整个 echarts 拖进首屏。构建产物证实 `index.html` 的 `<link rel="modulepreload">` 里有 echarts——**每个页面首屏都要下 572.62 kB / gzip 194.44 kB**，包括登录页、密钥页、聊天测试台这些完全没有图表的页面。
- 新增 `web/src/utils/chartInit.ts` — echarts 的**唯一运行时入口**：集中 `echarts.use([LineChart, BarChart, Grid, Tooltip, Legend, DataZoom, Canvas])`（四页模块并集）与 `ensureChart()`。原来四个页各写一份 `echarts.use([...])`，漏注册一个就渲染不出对应图表。
- `web/src/utils/chartTheme.ts` — 删掉 `import * as echarts` 与 `ensureChart()`，变成零 echarts 依赖的纯模块（SERIES/INK/TOOLTIP_BASE/applyChartDark/axisStyle/compactNum/…）。
- `web/src/views/{DashboardView,UsageView,PointsView,BalanceTrendView}.vue` — `ensureChart` 改从 `@/utils/chartInit` 引入，删掉各自的 `echarts.use()`；四处 `echarts.ECharts` 类型改用 `import type { ECharts } from '@/utils/chartInit'`（连 `echarts/core` 的运行时 import 都不留）。
- 效果（构建产物实测）：`index.html` 的 modulepreload 从 **vue + vendor + antd + echarts** 变成 **vue + vendor + antd**；echarts 只被 `chartInit` chunk 引用，而 `chartInit` 只被四个图表页（全都是路由级懒加载）静态引入。**不进图表页就完全不下这 572 kB**。

**③ 渲染开销（小修，功能与视觉不变）**：
- `views/DashboardView.vue` — 模板里三处 `xxxAccounts.filter(a => a.enabled ...).length`（「在线 N」徽标）改成 computed `twOnlineCount` / `wbOnlineCount` / `qwOnlineCount`：这页有 10 张 ECharts，每次重渲染都重新建闭包并遍历账号全表，收敛后只在账号数组变化时重算。
- `views/PointsView.vue` — `wbWindows.windows.filter(w => w.due).length` 改 computed `wbDueCount`（自动刷新/主题切换/切页都会重渲染该页）。
- `views/ServerLogsView.vue` — SSE 每帧原来都 `filter + sort(500) + slice` 重建整表（日志高峰每秒几十帧时是纯 CPU 浪费）。改为常见路径（seq 递增、末尾追加）直接 `[...prev, e]` 并控容量 500，只有 seq 插队/重复时才退回原来的排序去重分支——逐条结果与旧实现一致。

**验证**：`cd web && npm run build` 在改动过程中跑了 5 次，最终一次通过（`vue-tsc --noEmit && vite build`，无类型错误；既有 500KB+ chunk 告警与本项目依赖体量相关，非本轮引入，且 echarts 已从首屏移走）。产物核对：`index.html` modulepreload 三项（vue/vendor/antd）、antd 979.73 kB、echarts 572.62 kB 仅由 chartInit→四图表页引用、`AppContextKey` 符号在产物中只出现一次（27 处 useApp 上下文不会断）。按要求未起后端服务，只做静态构建 + 产物分析。

**复查明确未改**：路由懒加载/异步 tab 壳、轮次 5 的全部防抖/节流/Map 缓存/条件分页、49 处有界 `:pagination="false"`、三处服务端筛选（无全量拉取再过滤）、图表按需 import 本身（已经是 `echarts/core` 按需）。

### 轮次 8 — 交互细节打磨（2026-12-03）

**扫描范围**：`web/src/views/` 全部页面 + `web/src/components/` 全部组件 + `web/src/layouts/MainLayout.vue` + `web/src/style.css`，按「hover/focus/active 反馈 / 过渡动画 / 键盘可达性 / 可访问性标签」四类逐项过。本轮分两段完成：第一段（上一轮子会话已落盘）为 WorkBuddyAccounts 两个图标按钮命中区放大 + QoderRuntimeView 多个开关/输入框补 aria-label；第二段（本次补完）为全站 aria-label / focus / 过渡系统补齐。

**已落盘部分（上一段）**：
- `components/workbuddy/WorkBuddyAccounts.vue` — 「配置代理」「配置分组」两个图标键从 `padding: 0 4px`（命中区 ~20px）改 `.wb-icon-btn`（桌面 32×32、触屏 ≤768px / pointer:coarse 44×44）。

**键盘可达性 / 可访问性标签（本次补完）**：

- `style.css` — 全局 `:focus-visible` 清单补 `.ant-checkbox-wrapper`；新增 Switch 专用圆角描环（`.ant-switch` 是 role="switch" 的真焦点控件，描环落在方角上会错位）；`.ant-btn:disabled` 去阴影 + `transform:none` + `not-allowed`，与可点态区分；可点击 `a-tag[role='button']` 补 hover 亮度 / active 缩放；禁用态不参与 hover 抬升。
- `components/LabSelect.vue` — label 包裹层补 `:focus-within` 信号色描环（AntD Select 默认只改边框，键盘用户看不清），并屏蔽内部 selector 的重复 box-shadow。
- `components/qwenwork/QwenworkAccounts.vue` — 账号启停开关补 `:aria-label`（含账号名/手机号/id）；只读登录链接 textarea 补 `aria-label="登录授权链接"`。
- `components/qoder/QoderAccounts.vue` — 同上（开关 + 登录链接）。
- `components/traework/TraeworkAccounts.vue` — 两个相邻开关分别补「总闸：启用账号 X」「允许账号 X 接模型请求」的 aria-label（外观相同、语义不同，必须各自可辨）；登录链接 textarea 补标签。
- `components/workbuddy/WorkBuddyAccounts.vue` — 「改名」图标键也命中区过小（与上一段的两个同类），并入 `.wb-icon-btn` 并补 `:active` 缩放。
- `components/ModelInfoTable.vue` — 「只看已启用模型」开关补 aria-label。
- `components/PageNav.vue` — 收纳态 ≡ 键补 `aria-expanded` + 显式 aria-label（展开/收起文案随状态变），返回顶部键补 `aria-label="返回顶部"`；三个自定义键补 `:active` 缩放反馈。
- `components/ChannelBalanceCard.vue` — 可点击行补 `:aria-label="查看X通道的积分明细"`（role/tabindex 已有，缺可访问名称）。
- `components/CcSwitchDialog.vue` — API Key 输入框与只读配置 textarea 补 aria-label；高级设置 `<summary>` 补 `transition` + `:focus-visible` 描环（`outline-offset:-2px` 让描环落在展开区内）。
- `views/TraeRuntimeView.vue` — 跨区容灾 / 全站暂停两个开关补 aria-label（上一段已为其余 5 个开关与 5 个数字输入补齐）。
- `views/ServerLogsView.vue` — 日志关键字输入框补 aria-label（跟随开关已有外部文字标签，本次补 aria-label 双重保险）。
- `views/UsersView.vue` — 审计操作人输入框补 aria-label。
- `views/MediaView.vue` — 联网搜索 / 图搜两个输入框补 aria-label。
- `views/DashboardView.vue` — 保活排程弹窗内 3 个开关、4 个数字输入、2 个输入框、1 个下拉补 aria-label；两处「展开全部 N 行」按钮补 `:aria-expanded`。
- `views/ModelsView.vue` — 千问模型表启停开关与「图片输入」覆盖开关补 aria-label（含模型名）。
- `views/ChannelPolicyView.vue` — 表格内 3 个无外部标签的数字输入（inflightMax / minIntervalMs / retryMax）补按通道名生成的 aria-label。
- `views/OpsAlertsView.vue` — 规则字段与调节项数字输入补 `:aria-label`（从 `f.label` / `t.label` 取，避免只有 placeholder）。
- `views/KeysView.vue` — 新建成功/查看明文两个只读输入框补 aria-label。
- `components/AccountTransferCard.vue` — 导入区域下拉补 aria-label。
- `views/ChatLabView.vue` — 「思维链」展开按钮补 `:aria-expanded` + 动态 aria-label；reason-toggle / chip 补 `:active` 缩放。
- `components/CheckinDetailCard.vue` — 12 个月份按钮补 `:focus-visible` 描环 + `:active` 缩放（原本只有 hover）。

**图表容器可访问性**：
- `views/DashboardView.vue` — 10 个 ECharts 容器（搭子/TRAE/Qoder/WorkBuddy/千问各请求数+Token）补 `role="img"` + 中文 `aria-label`，屏幕阅读器不再只读到空 div。
- `views/UsageView.vue` — Token 趋势图与 Top 10 条形图两个容器补 `role="img"` + aria-label。
- `views/BalanceTrendView.vue` — 余额折线图容器补 `role="img"` + aria-label。
- `views/PointsView.vue` — 每日发放/消耗对比图容器补 `role="img"` + aria-label。

**过渡动画（全部 150~250ms，`prefers-reduced-motion` 守卫）**：
- `style.css` — 全局新增：抽屉/弹窗内容 `transform+opacity 0.2s`；可点击行/卡片 `background/border-color/box-shadow/transform 0.18s`；Tab 内容淡入 `lab-fade-in 0.2s`（AntD 默认瞬间替换）；折叠面板展开/收起 `opacity 0.2s`。

**hover / active 反馈**：
- `style.css` — 可点击 a-tag 补 hover 亮度变化（暗色主题反向提亮）+ active 缩放；AntD 按钮禁用态去立体感。
- `views/ChatLabView.vue` — reason-toggle / chip 补 active 缩放（发送键原本已有 hover/active）。
- `components/CheckinDetailCard.vue` — 月份按钮补 active 缩放。
- `components/PageNav.vue` — 三个自定义键补 active 缩放。
- `components/workbuddy/WorkBuddyAccounts.vue` — `.wb-icon-btn` 补 transition + active 缩放。
- `components/CcSwitchDialog.vue` — `<summary>` 补 color 过渡。

**验证**：`cd web && npm run build` 通过（`vue-tsc --noEmit && vite build`，无类型错误；仅既存的大 chunk 体积告警，与本轮改动无关）。构建产物核对：`MainLayout` 13.03KB、`ChatLabView` 16.48KB、`DashboardView` 98.92KB、`PointsView` 88.50KB、`ModelsView` 78.05KB，与改动前同量级。按要求未起后端服务，只做静态构建验证。

### 轮次 7 — 响应式第二轮（2026-12-03）

**扫描范围**：按轮次 1「扫描遗留问题」清单逐条修（行号已随前几轮改动漂移，全部以代码内容重新定位），另补轮次 6 改动引入的新问题。清单里的 ①~⑨ 全部落地，另修了三处清单未列但同类的问题（WebAccountsView 工具条、WorkBuddyAccounts 卡头、CcSwitchDialog 操作区）。

**① 固定 `:span` 补响应式栅格**：
- `views/WebAccountsView.vue` — 账号卡 `<a-col :span="8">` → `:xs="24" :sm="12" :lg="8" :span="8"`。原先只有桌面三列，窄屏下每格只剩 ~120px，账号名/积分/操作按钮全被挤成竖排单字。
- `views/PointsView.vue` — 千问三个池子 `<a-col :span="6">` → `:xs="24" :sm="12" :md="6" :span="6"`。四个池子在窄屏挤一行各 ~90px，余额数字换行成竖排。

**② 三张固定宽表加 `:scroll`（≤1024px 操作列出屏）**：
- `views/BackupView.vue` — 「分区」表加 `:scroll="{ x: 700 }"`；预览/导入结果表加 `:scroll="{ x: 760 }"`（列宽合计 680 + 分区列不定宽）。
- `views/ChannelPolicyView.vue` — 通道风控表加 `:scroll="{ x: 930 }"`（五列固定宽合计 930，窄屏下「操作」列整列出屏）。
- `views/PointsView.vue` — WorkBuddy 6004 窗口明细表加 `:scroll="{ x: 680 }"`（六列固定宽合计 680）。

**③ ChatLabView 写死高度改走 `--lab-header-h`**：
- `layouts/MainLayout.vue` — 顶栏高度不是常量（桌面 58px；≤1366px 换行变两行；≤768px 右侧控件组再折行）。新增函数 ref `setHeaderEl`（a-layout-header 是组件，模板 ref 拿到的是实例，故取 `$el`）+ `ResizeObserver` 实测真实高度，写进 `document.documentElement` 的 `--lab-header-h`；卸载时 `disconnect()`。测量失败兜底 58px（变量必须有值，否则依赖它的 `calc()` 整条失效）。
- `src/style.css` — `:root` 增 `--lab-header-h: 58px` 兜底值。
- `views/ChatLabView.vue` — `.chatlab { height: calc(100vh - 96px) }` → `calc(100vh - var(--lab-header-h, 58px) - 40px)`，另补 `min-height: 480px`（超矮视口下输入区不塌）。

**④ WorkBuddyAccounts 风控配置两列改单列**：
- `components/workbuddy/WorkBuddyAccounts.vue` — 风控连坐参数 `grid grid-cols-2` → `grid grid-cols-1 sm:grid-cols-2`；四个 `w-20` 标签补 `shrink-0`（flex 子项不收缩，标签与数字输入框挤成两行错位）。

**⑤ 批量写死宽度的弹窗/抽屉改响应式**（统一 `width="min(Npx, calc(100vw - 32px))"`，抄 `CcSwitchDialog` 的既有正确写法；AntD Modal/Drawer 的 width 是字符串时直接落到 CSS，`min()` 生效）：
- `views/WebAccountsView.vue` — 添加账号 560 → `min(560px, …)`；账号详情抽屉 640 → `min(640px, …)`。
- `views/StorageView.vue` — 清理预览 `width="640px"` → `min(640px, …)`。
- `views/KeysView.vue` — 查看 API Key `:width="560"` → `:width="'min(560px, …)'"`。
- `views/AccountView.vue` — 导入千问办公登录态 520 → `min(520px, …)`。
- `components/SessionBrowser.vue` — 工作目录抽屉 640 → `min(640px, …)`。
- `components/TrashDrawer.vue` — 回收站抽屉 620 → `min(620px, …)`。
- `components/AccountTransferCard.vue` — 导入/导出账号 720 → `min(720px, …)`。
- `components/qoder/QoderAccounts.vue` — 添加 Qoder 账号 640 → `min(640px, …)`。
- `components/qwenwork/QwenworkAccounts.vue` — 添加千问办公账号 640 → `min(640px, …)`。
- `components/workbuddy/WorkBuddyAccounts.vue` — 导入账号 560 / 账号详情 560 → `min(560px, …)`。
- `components/traework/TraeworkAccounts.vue` — 添加 TRAE Work 账号 620 → `min(620px, …)`。

**⑥ 批量操作工具条 `a-space` 加 `wrap`**：
- `components/traework/TraeworkAccounts.vue` — 批量运维工具条（已选/批量签到/探活/暂停/恢复/导出/取消，六个按钮）加 `wrap`。原先 900px 下「导出」被卡片右缘裁一半。
- **清单里写的 `WorkBuddyAccounts.vue:71` 已不存在**：该页的批量工具条在轮次 3/4 的重构里就没有 `a-space`（只剩分组筛选 + 排序两个 `LabSelect` 与一组按钮，`.page-head .actions` 本来就有 `flex-wrap: wrap`）。改为给该页卡头两个固定宽 `LabSelect`（132px/128px）补 `max-width: 100%`，并把账号列表卡头行补 `flex-wrap gap-2`（额度新鲜度那一列原先会撞上标题）。

**⑦ `AgentSetupView` 省略号补 `min-width: 0`**：
- `views/AgentSetupView.vue` — `.diff-txt` 补 `min-width: 0`。flex 子项默认 `min-width:auto`，不写就不肯收缩到容器宽度以下，`text-overflow:ellipsis` 直接失效（长行不截断而是把盒子撑宽）。

**⑧ 放大小于 44px 的触屏图标按钮**：
- `views/ChatLabView.vue` — 发送键桌面保持 36×36，`(max-width: 768px), (pointer: coarse)` 下放大到 44×44（字号 15→17px）。断点跟 pointer 而不是只看宽度——触屏笔记本（宽屏 + coarse pointer）也该放大，纯桌面窄窗口保持紧凑外观。
- `components/PageNav.vue` — 返回顶部键 34×34 与收纳态 ≡ 键 30×30，在 `(max-width: 768px), (pointer: coarse)` 下放大到 44×44。断点用 `pointer: coarse` 而不是只看宽度——触屏笔记本宽屏也该放大。
- `components/workbuddy/WorkBuddyAccounts.vue` — 「配置代理」「配置分组」两个图标键原先 `padding: 0 4px`（实际命中区 ~20px），改用 `.wb-icon-btn` 类：桌面 `min 32×32`、触屏 `min 44×44`。

**⑨ 轮次 1 记录的其余低危项**：
- `views/TraeRuntimeView.vue` — 「自动降级」行 `grid-template-columns: 1fr 180px` 改为 `repeat(auto-fit, minmax(220px, 1fr))`（<640px 不再把第二列压成 180px）；八处固定宽输入（130/140/150/180px）补 `max-width: 100%`；六处 `justify-between` 行补 `flex-wrap gap-2` + 首列补 `min-w-0`（标签与控件原先在窄屏撞在一起）；思考档行的 `LabSelect` 与跨区容灾的 `a-space` 同处理。
- `views/ModelsView.vue` — `.qw-channel-row` 三列 `repeat(3, 1fr)` → `repeat(auto-fit, minmax(220px, 1fr))`（641~900px 中间档自己收敛成两列，≤640px 仍单列）；千问覆盖表内两个固定宽 select（130px/120px）补 `max-width: 100%`。
- `components/ModelInfoTable.vue` — 排序 `LabSelect` 所在 `a-space` 加 `wrap`；select 补 `max-width: 100%`。
- `views/BalanceTrendView.vue` — 账号筛选 `min-width: 260px` → `min-width: 200px; flex: 1 1 200px; max-width: 100%`（260px 硬下限在窄屏吃掉大半宽度）。
- `views/UsersView.vue` — 审计日志卡 extra 的 `a-space` 加 `wrap`；两个固定宽控件（180px/120px）补 `max-width: 100%`。
- `views/ChatLabView.vue` — `.model-select` 的收缩断点从 768px 提到 1024px（768~1024px 那一档 240px 硬下限会把右侧「流式模式」挤走、整行错位）。
- `views/PointsView.vue` — `.acct-btn` 补 `max-width: 100%`，≤768px 降 `min-width` 96→88px（账号按钮多时一行放不下两个）；`.wb-win-detail` 的 JSON 单行截断（`max-width: 210px` + ellipsis + title tooltip）复核**正确、不改**——原先它撑宽表是因为那张表没 `:scroll`，② 已修。
- `components/ChannelBalanceCard.vue` — 四列网格 `1.1fr 1fr 0.7fr 1.8fr` 补 `minmax(0, …)`（列可以收缩，否则内容宽把列顶开、比例失效），并新增 ≤1024px 收敛成两列两行、≤768px 单列。
- `components/CheckinDetailCard.vue` — 年历 12 列补 `minmax(0, 1fr)`（原先 12 个月横向溢出卡片，「12 月」被裁一半），并新增 ≤1200px 六列、≤900px 四列（原先只有 ≤900px 兜底，900~1200px 偏挤）。

**清单未列、同类补修**：
- `views/WebAccountsView.vue` — 三处工具条 `a-space` 加 `wrap`（账号列表卡头、任务与抽奖、后台自动轮询排程），三处所在行补 `flex-wrap gap-2`，排程的 `LabSelect` 补 `max-width: 100%`。
- `components/CcSwitchDialog.vue` — `.cc-action-hint` 的 `min-width: 260px` 降到 200px（窄弹窗下它会把按钮组挤出可视区）。

**已复核无需改**：`OpsAlertsView` 的固定宽输入（`.rule-row`/`.rule-fields` 已有 `flex-wrap: wrap`）、`LoginView` 的装饰光晕（父级 `overflow:hidden`，仅视觉不产生滚动）、四个通道 `*Accounts.vue` 的 `:xs/:sm` 栅格（已有）、`KeysView:90` 与 `ReqLogsView` 的既有 `:scroll`、`ServerLogsView`/`UsageView`/`QoderRuntimeView` 的网格。

**验证**：`cd web && npm run build` 通过（`vue-tsc --noEmit && vite build`，无类型错误；仅既存的大 chunk 体积告警，与本轮改动无关）。构建产物核对：`MainLayout` 12.87KB、`ChatLabView` 16.33KB、`PointsView` 88.44KB、`ModelsView` 77.89KB、`WebAccountsView` 168.46KB，与改动前同量级。按要求未起后端服务，只做静态构建验证。

### 轮次 6 — 边界与空状态（2026-12-02）

**扫描范围**：`web/src/views/` 全部页面与 `web/src/components/` 全部组件的空状态、边界数值展示与错误/部分失败展示。全量 grep 了 63 处 `a-empty`、`|| 0` / `?? 0` 的 null 兜底、`toFixed` 直接调用、`a-table` 的 `locale`。逐处与后端返回形状核对（`image_count` / `pool.health.accounts_ready` / `cache_hit` / `points_by_account` / credits 接口），确认哪些是「已三态」无需改，哪些存在 null→0 或加载/失败与真空混同的缺口。

**扩展共享组件**：

- `components/EmptyState.vue` — 由三态扩为**四态**：新增 `narrow` 属性（「当前筛选太窄」文案，优先于真没数据）。判据由调用方给，组件不猜——数据层两者都是 0 条，只有调用方知道有没有生效的筛选。新增 `narrow` 专属插槽。

**空态三态补齐（加载中 / 读取失败 / 真空，不再混同）**：

- `views/AccountView.vue` — 搭子分支加 `loading` ref；「登录态」与「账号列表」两处空态从单一 `!ok`/`!accounts.length` 扩为 loading → error（`accErr`）→ 真空三态，加载窗口不再报「没有已登录的账号」。
- `views/WebAccountsView.vue` — 账号卡片网格空态加 loading 与 `loadError` 分支。
- `views/ModelsView.vue` — 三张额度卡（TRAE / Qoder / WorkBuddy）加 `twCreditsLoaded` / `qdCreditsLoaded` / `wbCreditsLoaded` 三个「查过没有」标志：加载中显示 spinner、失败显示错误、只有成功且为空才说「还没有账号」；此前加载窗口里的「还没有账号」会被读成「确认没有账号」。WorkBuddy 模型表空态加 loading。
- `views/UsageView.vue` — TRAE / WorkBuddy 额度卡补 `twCreditErr` / `wbCreditErr`（catch 原本吞成空数组，导致失败被渲染成「还没有账号」）。
- `views/PointsView.vue` — TRAE / Qoder / 千问三处逐笔消耗表空态补 loading 与错误分支（`twCreditErr` 为新引入的额度失败原因）。
- `components/CheckinDetailCard.vue` — 「还没有账号」加 loading spinner 与 `error` 分支。
- `components/TrashDrawer.vue` — 新增 `loadErr`；空态从单一「回收站是空的」扩为加载中 / 读取失败 / 损坏 / 真空四态（此前 catch 只弹 toast，toast 一消空态就说谎）。
- `components/CredentialSummary.vue` — 「账号凭证」卡在首次加载时给 spinner，不再报「还没有账号」。
- `components/SessionBrowser.vue` — 新增 `loaded` 标志；项目 / Connector 两处空态加加载中分支。四接口失败原因按名称分别拼出（`会话：X；项目：Y；…`），不再只留一条合并错误。会话表补 `locale`，失败时与空列表说不同的话。
- `components/qoder/QoderAccounts.vue` / `qwenwork/QwenworkAccounts.vue` / `traework/TraeworkAccounts.vue` / `workbuddy/WorkBuddyAccounts.vue` — 四份账号列表空态补读取失败分支：失败时如实报「读取失败」，不再报「还没有账号」。WorkBuddy 还区分了**分组筛选无结果**（放宽分组）与**真空**（去登录）。
- `views/DashboardView.vue` — 全部通道共用的「部分数据获取失败」横幅原先只在搭子分支末尾，切到 TRAE / Qoder / 千问 / WorkBuddy 时接口失败只剩空数据无任何提示，现移到 PageHeader 下方对所有通道生效。六处「还没有 TRAE/Qoder/千问/WorkBuddy 请求记录 / 账号 / 积分记录」空态在 `error` 非空时改报「读取失败：X」。
- `views/QoderRuntimeView.vue` — 模型锁池新增 `locksLoaded` / `locksErr`：读取失败时显示「读取模型锁池失败」，不再显示绿色的「所有模型均可选」假结论。
- `views/UsersView.vue` — 审计日志新增 `auditError` 与 `auditEmpty`：403（viewer 无权）与网络失败都如实报出，空表不再被读成「没有审计记录」；筛选后无结果说「放宽动作 / 操作人筛选」。
- `views/OpsAlertsView.vue` / `views/BalanceTrendView.vue` / `views/ReqLogsView.vue` / `views/StorageView.vue` / `views/ChatLabView.vue` / `views/MediaView.vue` / `views/CcSwitchDialog.vue` / `views/KeysView.vue` / `views/BackupView.vue` / `views/ChannelPolicyView.vue` / `views/TraeRuntimeView.vue` / `views/AgentSetupView.vue` — 已复核三态正确、有独立错误横幅或 `locale`，本轮未改。

**null 与 0 的区分（不再把「查不到」渲染成 0）**：

- `views/WebAccountsView.vue` — `pool.health.accounts_ready/accounts_total` 用 `?? 0` 兜底，网关在线但 health 缺失时会报出一个不存在的「0 / 0」；改为缺失即显示「—」。
- `views/StorageView.vue` — `snap.totals.bytes/files` 用 `?? 0` 兜底，尚未扫描时画成「0 B / 0 个文件」；改为 `snap` 为 null 时显示「—」。
- `views/UsageView.vue` — 缓存命中率的「命中 / 分母」分母用 `?? 0`，后端在无样本时返回 null（`hitRateOf` 的 denom=0 时 rate 为 null），会被读成「0% 命中」；改为显示「—」。
- `views/PointsView.vue` — Qoder「上游累积已消耗」用 `(qdUsed.addOn ?? 0) + (qdUsed.user ?? 0)` 把「两池都取不到」画成 0，与上方卡片的「—」当页打架；改为全取不到显示「—」，部分取不到显示「≥」并标注是下界。
- `views/ModelsView.vue` — Qoder 额度合计 `qdTotals` 在「有账号行但两池 remaining 全取不到」时返回 0；改为返回 null，与 DashboardView 的 `qdTotals` 同口径（那边已判 `known==0 → null`）。
- `views/ReqLogsView.vue` / `components/ModelInfoTable.vue` / `views/QoderRuntimeView.vue` / `views/PointsView.vue` 其余 `?? 0` 处 — 逐一核对后端形状，确认这些是**真实数值字段**（计数、请求数、信号计数），null→0 是正确兜底，不改。

**筛选太窄与真空的区分（长列表/分页边界）**：

- `views/ReqLogsView.vue` — 网关请求表 `reqlogsEmpty` 原只区分状态筛选；现补账号筛选分支，只按某账号过滤时说「账号 X 在所选天数内没有请求日志——切回全部账号或加大天数」，不与「所选天数内没有日志」混同。
- `views/StorageView.vue` — 条目明细表加 `locale`：分类筛选下说「当前分类下没有条目——换个分类或选全部」，无筛选时说「data/ 目录里没有可列出的条目」。
- `views/PointsView.vue` — 操作流水空态区分「筛选太窄」（放宽类型/账号/天数）与「真空」（还没有操作记录）。
- `views/BalanceTrendView.vue` — 余额曲线空态区分「有筛选条件没观测」（放宽筛选）与「窗口内本来就没有观测」（点观测一轮）。

**部分失败如实报出（不能整体显示为失败或整体为空）**：

- `views/ModelsView.vue` — Qoder / WorkBuddy 额度卡在「有账号行但额度查询失败」时，原来的 `a-alert v-else-if` 分支只会走「整体失败」，成功行的额度被一起藏掉；改为：整体失败（无行）与全成功之间加「部分失败」分支，有行时显示 warning 横幅说明「下方只显示取到额度的账号，失败账号额度为 — 不是 0」。
- `views/UsageView.vue` — 按账号积分消耗表在部分账号失败时只逐行标 error，翻页后完全看不见；加汇总横幅说明合计只覆盖成功账号。
- `views/DashboardView.vue` — 千问/TRAE/Qoder 分支的 `Promise.all` 里部分 `.catch(() => null)` 会把失败静默成空数据，现由共用的「部分数据获取失败」横幅统一说明，并补「— 表示未取到，不是 0」的口径说明。

**已复核无需改的边界项**：

- `ChatLabView` 的「(空回答)」占位（与 `m.error` 互斥，有错时不编空正文）；`MediaView` 搜索的加载/错误/无结果三态；`ReqLogsView` 图片 `image_inline || 0`（后端恒给数字，非 null）；`ModelInfoTable` 的 `record.rate.toFixed(2)`（已用 `v-if="record.rate != null"` 守卫）；`QoderRuntimeView` 的 `fmtQ`（已判 null/非有限数返回「—」）；`PointsView` 的 `wbUsageOfficial.*.toFixed(2)`（后端恒返回数字，类型表已声明）。

**验证**：`cd web && npm run build` 通过（`vue-tsc --noEmit && vite build`，无类型错误；仅既存的大 chunk 体积告警，与本轮改动无关）。按要求未起后端服务，只做静态构建验证。

### 轮次 5 — 加载与运行性能（2026-12-02）

**扫描范围**：`web/src/` 下全部 `.vue` / `.ts`——71 处 `a-table` 逐个数分页策略、全部 `addEventListener` / `removeEventListener` 与 `setInterval` / `setTimeout` / `EventSource` 配对、52 处 `watch` 依赖、5 个聚合 tab 壳的挂载策略、`utils/paging.ts` 与 `stores/ui.ts` 既有基础设施。先做基线 `npm run build`（4007 模块，10.74s，通过），再动手。

**已确认无需改（避免为了改而改）**：
- 路由级懒加载：router 里 19 个页面全是 `() => import(...)`，无静态引入。
- 生命周期清理：6 处 `addEventListener`（scroll/resize/lab:theme/visibilitychange）全部有对应 `removeEventListener`；8 处 `setInterval`、7 处 `setTimeout` 全部有 clear 与卸载钩子；SSE `EventSource` 有 `close()`。
- 已有的防抖：`ServerLogsView` 的 keyword 400ms 防抖（每敲一键会断 SSE 的地方）已正确实现。
- 大列表已有分页：`ReqLogsView` 两张表都是服务端分页（limit 50 / 每账号 50），`WorkBuddyAccounts` 客户端 50/页，`ModelInfoTable` >30 行分页，`StorageView`/`ServerLogsView`/`UsersView` 等 20 处已有合理分页。
- `useAutoRefresh` 共享单定时器 + 页面不可见不刷 + 单飞 + 卸载注销，无需改动。

**实际改动（14 个文件）**：

- `web/src/utils/debounce.ts`（新增）— 导出 `debounce` / `throttle`，都返回带 `cancel()` 的句柄，由调用方在卸载时清理（不在工具里自动绑生命周期）；节流带尾调用，保证最后一帧尺寸正确。
- `web/src/views/UsersView.vue` — 审计操作人输入框从逐字打 500 行查询改为 400ms 防抖；离散下拉仍立即查询；卸载时 `cancel()`。
- `web/src/views/{UsageTabsView,PointsTabsView,KeysTabsView,OpsTabsView,DataTabsView}.vue` — 五个聚合壳把子页面改为 `defineAsyncComponent` + `visited` Set 惰性挂载：首屏只加载/挂载当前 tab，另一个首次点到才下载并挂载，之后保留本地状态（不做 destroy-on-switch，避免丢筛选/滚动位置）。修了 query 深链/后退不经 `@change` 的竞态（补 `watch(tab)`）。效果：`/usage` 首屏不再顺带下载 26KB 的 ReqLogsView 代码；`/ops` 默认不再为 viewer 建无用的 SSE 连接；`/points` 首屏少挂一张 87KB 的重页。
- `web/src/views/{DashboardView,UsageView,PointsView,BalanceTrendView}.vue` — 四处 ECharts `window.resize` 处理改为 120ms 节流并在卸载时 `cancel()`：拖窗口时从每帧重算多张图表降到每 120ms 一次，尾调用保证最终尺寸正确。
- `web/src/components/{qoder/QoderAccounts,traework/TraeworkAccounts,workbuddy/WorkBuddyAccounts}.vue` — 账号卡的 `creditOf(id)` 从每次 `Array.find` 全表线性扫描改为按 id 建 `Map` 的 computed（credits 变化才重建）；一张卡模板里 `creditOf` 出现 10~20 次，几十个账号时是 O(行×卡) 的重复开销；WorkBuddy 的排序回调也走同一 Map。
- `web/src/views/PointsView.vue` — 三张无分页长表（全部积分账号 / Qoder 按账号 / 操作流水按天）加条件分页：>20 行才显示 20 行/页分页条，短列表行为与视觉完全不变。
- `web/src/views/WebAccountsView.vue` — 搭子账号卡片网格（原全量渲染所有 `a-card`）加入 `utils/paging` 的标准分页：>50 行才显示分页条（50/100/200 可选、快跳），全量→排序→切页顺序不变，列表条数变化自动回第一页。

**验证**：`cd web && npm run build` 在改动过程中跑了 4 次，最终一次通过（`vue-tsc --noEmit && vite build`，无类型错误；既有 500KB+ chunk 告警与本项目依赖体量相关，非本轮引入）。构建产物证实分包生效：`UsageView` 33.76KB / `ReqLogsView` 26.00KB 从原合并的 `UsageTabsView` 59.37KB 拆开；`PointsView` 87.54KB / `BalanceTrendView` 14.19KB 从原 `PointsTabsView` 101.40KB 拆开；`ServerLogsView` 6.31KB 独立成块。按要求未起后端服务，只做静态构建验证。

### 轮次 1 — 响应式布局体检（2026-12-02）

**扫描范围**：`web/src/views/` 下全部 27 个页面（含聚合壳页 UsageTabsView 实际承载的 UsageView + ReqLogsView），以及 `web/src/components/` 的共享组件（PageHeader / TodayUsageCard / LabSelect / PageNav / ChannelBalanceCard 等），按 ≤1366 / ≤1024 / ≤768 三档比对。

**全局基线确认**：`MainLayout.vue` 已有 ≤1366px 顶栏换行、≤768px 侧栏移出视口；`style.css` 已有 ≤1366px 关闭 sticky 表头、≤768px `.ant-table-wrapper` 横滚、`.page > *` 的 `min-width:0`。各页 `:sticky="{ offsetHeader: 58 }"` 共 10 处（DashboardView 8 / UsageView 1 / ReqLogsView 2）在 ≤1366px 已被全局规则覆盖，无需逐页改。

**实际修复（4 个文件）**：

- `web/src/style.css` — ≤768px 媒体查询内补三条全局兜底：带内联 `height` 的裸 ECharts 容器 `max-width:100%; min-width:0; overflow:hidden`（原先 canvas 容器会把卡片顶宽）；`a-descriptions` 表格在窄屏改块布局（标签+值整行 wrap，原先平分列宽把值挤成竖排单字）。
- `web/src/views/DashboardView.vue` — `<style scoped>` 新增 ≤768px 规则：统计卡标题/数值 `overflow-wrap:anywhere`（长副标题在 12 栅格约 170px 格子里撑破卡片）；`.trend-chart` 112px→90px、`.qw-chart` 260px→200px（两张趋势叠加时省出首屏空间，canvas 宽仍 100%）。涉及全部五通道分支（搭子/TRAE/Qoder/千问/WorkBuddy）。
- `web/src/views/UsageView.vue`（UsageTabsView 的“聚合统计” tab）— 两处裸图表 div 的内联 `height` 改为 `.usage-chart` / `.usage-top-chart` 类，使 ≤768px 可降为 200/240px 且 `min-width:0`；Top 10 横向条形图的 y 轴 `axisLabel.width` 从固定 150px 改为按容器实测宽度取 72/150px（390px 下原先标签吃掉大半画布）。
- `web/src/views/ReqLogsView.vue`（UsageTabsView 的“请求明细” tab）— 详情抽屉 `:width` 从固定 480 改为响应式 `drawerWidth`（≤768px 用 `100%`，避免 390px 手机整页横向溢出），新增 resize 监听并在卸载时清理；`.detail-grid` ≤768px 改单列块布局、`.detail-value` 补 `min-width:0`（长 ID / UA / 请求体原先会把抽屉撑破）。

**验证**：`cd web && npm run build` 通过（`vue-tsc --noEmit && vite build`，3995 模块，10.74s，无类型错误；仅有既存的大 chunk 体积告警，与本轮改动无关）。未起后端服务，按要求只做静态构建验证。

**扫描遗留问题（**轮次 7 已全部处理**，逐条对应见已完成清单的轮次 7 节；均为实读代码得出，不是推测）**：

- 高危 — `WebAccountsView.vue:61` `:span="8"` 账号卡无 `:xs/:sm`；`PointsView.vue:253` 千问池 `:span="6"` 同类问题。
- 高危 — 三张固定宽表无 `:scroll`，≤1024px 操作列出屏：`BackupView.vue:103`（约 1040px）、`ChannelPolicyView.vue:24`（930px）、`PointsView.vue:841`（6004 明细约 680px）。
- 高危 — `ChatLabView.vue:730` `.chatlab { height: calc(100vh - 96px) }` 写死旧顶栏高度；≤1366px 顶栏换行后被顶栏遮挡或强制页滚。修法：MainLayout 实测 header 高度写 `--lab-header-h`，页面改用该变量。
- 高危 — `components/workbuddy/WorkBuddyAccounts.vue:509` 风控配置 `grid-cols-2` + `w-20` 标签在 ≤768px 挤成两行错位。
- 中危 — 一批弹窗/抽屉写死宽度（640/620/560/520/720px），≤768px 超出视口：`WebAccountsView:328/448/461`、`StorageView:109`、`KeysView:310`、`AccountView:51`、`SessionBrowser:156`、`TrashDrawer:2`、`AccountTransferCard:22`、`QoderAccounts:246`、`QwenworkAccounts:190`、`WorkBuddyAccounts:250/285`、`TraeworkAccounts:256`。统一改 `width="min(Npx, calc(100vw - 32px))"`（CcSwitchDialog 已有正确写法可抄）。
- 中危 — 批量操作工具条不换行：`WorkBuddyAccounts.vue:71`、`TraeworkAccounts.vue:71`，`a-space` 加 `wrap`。
- 中危 — `AgentSetupView.vue:347` `.diff-txt` 省略号缺 `min-width:0`（flex 子项省略号不生效）。
- 低危 — 触屏图标按钮小于 44px：`ChatLabView:1127` 36×36、`PageNav:223` 34×34、`WorkBuddyAccounts:207` padding 4px。
- 低危 — `CcSwitchDialog.vue:593` `.cc-action-hint` `min-width:260px` 在窄弹窗挤压；`LoginView:139` 装饰光晕固定尺寸但父级已 `overflow:hidden`（仅视觉，不产生滚动）。

**第二份独立审计补充（与上面同一批文件，补的是 768–1024px 中间档与组件内部）**：
- 低中危 — `TraeRuntimeView.vue:41` `grid-template-columns: 1fr 180px` 在 <640px 不堆叠；同页 8 处固定宽 `width:130~180px` 输入在 `justify-between` 行里不收缩。
- 低危 — `ModelsView.vue:2081` 三列 `.qw-channel-row` 在 641–900px 偏挤（建议 `auto-fit,minmax(220px,1fr)`）；`ModelsView:377/401` 固定 130/120px 表格内 select；`ModelInfoTable.vue:56` 130px 排序 select 所在 `a-space` 缺 `wrap`。
- 低危 — `BalanceTrendView.vue:37` 账号筛选 `min-width:260px`（建议 180px 或 `flex:1 1 200px`）；`UsersView.vue:74/77` 卡片 extra 两个固定宽输入 + `a-space` 不换行；`ChatLabView.vue:1113` `.model-select min-width:240px` 在 768–1024px 仍会挤（≤1024px 也需放宽）。
- 低危 — `PointsView.vue:2545` `.acct-btn min-width:96px`、`2576` `.wb-win-detail max-width:210px + nowrap` JSON 截断；`OpsAlertsView.vue:143/164` 固定宽输入（已有 flex-wrap，仅视觉）；`ChannelBalanceCard.vue:138` 四列网格 0.7fr 单位列在 768–1024px 偏挤；`CheckinDetailCard.vue:349` 12 列在 900–1200px 偏挤（已有 ≤900 → 4 列兜底）；`WorkBuddyAccounts.vue:11/22` 卡头两个固定宽 select + `a-space` 不换行。
- 已复核正确、无需改：`ServerLogsView:21`、`BalanceTrendView:34`、`UsageView` 各网格、`QoderRuntimeView`、`KeysView:90` 的 `:scroll={x:900}`、`ReqLogsView:59/237` 的两处 `:scroll`、四个通道 `*Accounts.vue` 的 `:xs/:sm` 栅格、`CcSwitchDialog:236` 的响应式弹窗宽。

**全局 sticky 复核**：全部 16 处 `offsetHeader: 58`（PointsView 6 / ModelsView 3 / WebAccountsView 2 / 其余各 1）均无本地 `.ant-table-sticky-holder` 覆盖，被 `style.css` 的 ≤1366px 全局规则正确关掉，无需逐页改。

### 轮次 2 — 组件复用与结构清理（2026-12-02）

**扫描范围**：`web/src/views/` 与 `web/src/components/` 全量模板片段比对（含按规范化标签/绑定后的 6 行连续块跨文件扫描），重点覆盖统计卡、三态空态、错误横幅、状态标签、token 到期标签、最近错误单元格、通道元信息行/登录态外壳。

**新增共享组件（`web/src/components/`）**：

- `CredentialSummary.vue` — TRAE / Qoder / WorkBuddy 三份登录态页共用的页头 + 说明横幅 + 三张统计卡 + refresh 过期告警 + 「账号凭证」卡外壳；通道差异通过具名插槽与 props 保留。
- `StatCard.vue` — 卡片 + `a-statistic` + 灰色说明行 + 可选 loading 占位；统一 precision/suffix/formatter 透传与「加载中不出 0」口径。
- `EmptyState.vue` — 三态（正在读取 / 读取失败 / 真没数据）统一容器，错误优先于 loading、loading 优先于空数据。
- `StatusTag.vue` — 布尔/未知三态状态标签（启用/停用、有效/过期等）。
- `TokenExpiryTag.vue` — token 有效期标签 + 时间戳，保留 WorkBuddy「缺失」绿底口径。
- `LastErrorCell.vue` — `lastError` 单行截断 + 悬浮看全文 + 新鲜度变色（收敛 `utils/lastError` 判据）。
- `ErrorBanner.vue` — 统一「读取/操作失败」横幅（type / class / description 插槽）。

**实际替换（11 个页面/组件）**：

- `components/qoder/QoderLoginState.vue` / `components/traework/TraeworkLoginState.vue` / `components/workbuddy/WorkBuddyLoginState.vue` — 三份约 245 行的逐字复制页改为 `CredentialSummary` 外壳，表格内重复的状态/到期/错误单元格改走 `StatusTag` / `TokenExpiryTag` / `LastErrorCell`；各通道专有说明文字与表格列保持不变。
- `views/PointsView.vue` — 13 处统计卡改 `StatCard`，TRAE / Qoder / WorkBuddy 三处空态改 `EmptyState`（读取中/失败不再说成「还没有」），积分读取失败横幅改 `ErrorBanner`。
- `views/UsageView.vue` — 3 处统计卡改 `StatCard`，读取失败横幅改 `ErrorBanner`。
- `views/AccountView.vue` — 6 处统计卡改 `StatCard`，搭子读取失败横幅改 `ErrorBanner`。
- `views/ModelsView.vue` — 3 处空态改 `EmptyState`（模型列表 / 千问积分 / 搭子积分）。
- `views/ReqLogsView.vue` — 2 处失败横幅改 `ErrorBanner`。
- `views/KeysView.vue` — key 列表读取失败横幅改 `ErrorBanner`。
- `components/qoder/QoderAccounts.vue` / `components/traework/TraeworkAccounts.vue` / `components/workbuddy/WorkBuddyAccounts.vue` / `components/qwenwork/QwenworkAccounts.vue` — 四个账号卡的 `lastError` 警告横幅改 `ErrorBanner`（保留原紧凑 padding 与 error/warning 判据）。

**组件使用面（每个组件都至少 2 个文件在用，不做「为了抽而抽」）**：
`CredentialSummary` 3 处（三份登录态页）｜`StatCard` 4 文件 20 处 ｜`EmptyState` 2 文件 6 处 ｜`StatusTag` 4 文件 3 处 ｜`TokenExpiryTag` 3 文件 6 处 ｜`LastErrorCell` 3 文件 3 处 ｜`ErrorBanner` 9 文件 10 处。

**行为保持**：所有替换只动 UI 结构与复用点，未改接口、状态判据、文案与计时/交互；`ErrorBanner` 的默认 `type="error"` 与页面原写法一致，部分失败仍由调用方显式传 `warning`；账号卡的紧凑横幅用 `alert-style="padding: 4px 8px"` 保留原内联 padding。`EmptyState` 在 `ModelsView`/`PointsView` 均带 `v-if` 守卫，与原有 `v-else` 分支互斥。

**验证**：`cd web && npm run build` 通过（`vue-tsc --noEmit && vite build`，4007 模块，无类型错误；仅有既存的大 chunk 体积告警，与本轮改动无关）。未起后端服务，按要求只做静态构建验证。

### 轮次 3 — 交互与状态反馈（2026-12-02）

**扫描范围**：`web/src/views/` 28 个页面 + `web/src/components/` 22 个组件全量交互排查（三组独立审计 + 主代理交叉复核），按「按钮防重 / 表单校验 / 操作后反馈 / 状态切换旧数据」四类逐项过。

**异步按钮防重复点击（加 loading + disabled + 在途守卫）**：
- `views/AccountView.vue` — 千问换指纹加 `qwRotating` 锁。
- `views/UsersView.vue` — 管理员改角色/删除加行级 `opBusy` 整表锁（防并发写覆盖），新建账户/改密码弹窗加 `saving.value` 入口守卫。
- `views/KeysView.vue` — 保存的 `saving` 提前到 IP 白名单校验往返之前；key 启停/删除加 `keyBusy` 按 id 在途锁。
- `views/StorageView.vue` — 「预览清理」加 `previewing` 锁。
- `views/AgentSetupView.vue` — 「还原」加 `restoringId` 按客户端锁。
- `views/WebAccountsView.vue` — 账号启停开关加 `toggling` 按 id 锁 + 失败回弹；浏览器登录「取消」加 `canceling` 锁。
- `components/TrashDrawer.vue` — 恢复/永久删除/清空回收站三个破坏性操作统一 `acting` 锁。
- `views/QoderRuntimeView.vue` — 回落 env 默认复用 `saving` 锁；自动签到两个开关加 `togglingAuto` 锁。
- `components/qoder/QoderAccounts.vue` — 启停/设主/删除加 `busy` 按 id 锁（与签到 `checkinBusy` 分开）。
- `components/qwenwork/QwenworkAccounts.vue` — 启停开关加 `busy` 锁 + 失败回弹。
- `components/workbuddy/WorkBuddyAccounts.vue` — 启停开关加 `busy` 锁 + 失败回弹。
- `components/traework/TraeworkAccounts.vue` — 删除按钮补 `busy` 锁（该页两个开关原已正确）。
- `components/ModelInfoTable.vue` + `views/ModelsView.vue` — TRAE「清缓存重取」按钮接父组件 `twCacheClearing`，失败也回读模型表。

**表单校验反馈**：
- `views/UsersView.vue` — 新建账户（用户名 2-32 位格式、密码 ≥8、角色必填）与改密码（≥8）改用 `a-form` `:model` + `:rules` + `validate()`，提交前就地给字段级错误。
- `views/KeysView.vue` — 新建/编辑 Key 的名称改 `a-form-item name` + 必填规则 + `keyFormRef.validate()`，不再只靠 `message.error('名称不能为空')`。

**操作后即时反馈**：
- `views/DashboardView.vue` — WorkBuddy 解除暂停失败从 `console.warn` 改 `message.error`；推送配置读取失败时禁用「发送测试」（避免用默认配置误发）。
- `views/PointsView.vue` — 接 `App.useApp()` 的 `message`；6004 窗口探针（真实计费）成功/失败都弹 toast；「只补刷缺失账号」失败补 toast（此前 `wbError` 只在空列表时渲染）。
- `views/TraeRuntimeView.vue` — Max 模式检测成功后补 toast。
- `views/WebAccountsView.vue` — 账号启停与取消浏览器登录补成功/失败 toast。
- `views/QoderRuntimeView.vue` — 关闭自动签到补成功 toast。
- `components/qoder/QoderAccounts.vue` — 设主账号/启停补 toast；Pro 资格查询失败显示明确告警（此前静默吞掉导致领取入口消失被读成「没这个福利」）。
- `components/qwenwork/QwenworkAccounts.vue` / `components/workbuddy/WorkBuddyAccounts.vue` — 启停补成功 toast。
- `views/ModelsView.vue` — 清 TRAE 缓存成功后补 toast。

**状态切换与旧数据残留**：
- `views/MediaView.vue` — 联网搜索/图搜加 `searchDone` / `imgSearchDone` 完成标志，重搜前复位；图搜补「没有结果」空态（与联网搜索同口径）。TTS 重合成前旧音频已清空，复核无需改。
- `views/QoderRuntimeView.vue` — 凭证健康表加 `credentialsLoading`，切区域清旧行 + 复用 `regionSeq` 防乱序；空态在加载中不误报「没有账号」。
- `components/CheckinDetailCard.vue` — 补签检查前清上次结果；通道/区域切换同步清补签名单（watch 里清，避免误伤 `runMakeup()` 内 `load()`）。
- `components/CcSwitchDialog.vue` — 通道/应用切换触发 `load()` 时先清 `data`，Spin 期间不再显示可交互的旧配置。
- `components/qoder/QoderAccounts.vue` / `components/qwenwork/QwenworkAccounts.vue` — 登录轮询的瞬时网络错误不再 `stopTimer()` 终止整个 device flow，改为累计失败继续轮询（终态仍由后端 `status=error` 给出，5 分钟超时不变）。
- `components/workbuddy/WorkBuddyAccounts.vue` — `window.open` 被弹窗拦截器挡回 `null` 时不再假提示「已打开」并显示手动打开链接作为退路。

**已复核正确、未改的项**：LoginView 空表单本地拦截 + 失败计数保护；BackupView 导出/预览/导入三套锁；ModelRulesView/ChannelPolicyView/OpsAlertsView/ServerLogsView/BalanceTrendView 的 loading + toast + quietError 已齐；三个 LoginState 页共用 `CredentialSummary` 的加载/错误态正确。

**验证**：`cd web && npm run build` 两次通过（`vue-tsc --noEmit && vite build`，无类型错误；仅既存大 chunk 体积告警）。按要求未起后端服务，只做静态构建验证。

### 轮次 4 — 样式一致性（2026-12-02）

**扫描范围**：`web/src/views/` 与 `web/src/components/` 下全部 `.vue`（含 scoped style、模板内联 style、脚本颜色字面量），对照 `web/src/style.css` 的 `--lab-*` 体系与 `html.dark` 状态色重映射、`tailwind.config.js` 的 dark 配置。共 20 个文件有本轮改动。

**新增 token（`web/src/style.css`）**：
- 固定色阶：`--lab-primary-base` / `-deep` / `-darker`、`--lab-on-primary-light` / `-soft`、`--lab-glow-cyan` / `-soft`——值与原页面写死的十六进制逐字节相同；`--lab-on-primary-dark`（浅 `#06232c` / 深 `#04222b`）专供青底压深字。
- 装饰色 RGB 分量：`--lab-primary-base-rgb` / `-deep-rgb` / `-bright-rgb`、`--lab-ok-base-rgb` / `--lab-warn-base-rgb` / `--lab-danger-base-rgb` / `--lab-ink-base-rgb` / `--lab-white-rgb` / `--lab-black-rgb`——`rgba(var(--lab-*-rgb), a)` 保持原色值与透明度完全不变。
- 圆角档位：`--lab-radius-xs: 6px` / `--lab-radius-pill: 999px`（与 `--lab-radius:14px` / `--lab-radius-sm:10px` 并存）。

**迁移对照（原写死 → 现 token）**：
- `views/BackupView.vue` — 错误文案 `var(--ant-color-error, #ef4444)` → `text-red-600`；成功文案 `var(--ant-color-success, #34d399)` → `text-emerald-600`（深色重映射后仍是 `--lab-ok` 的 `#34d399`，视觉等价）。
- `views/PointsView.vue` — `#06232c` → `--lab-on-primary-dark`（浅色同值、深色沿用原设计意图的更暗深字）；1027 `.acct-banner` 的 `10px` → `--lab-radius-sm`；进度条 `3px` 保留（条形半高，不是卡片圆角）。
- `views/ChatLabView.vue` — 渐变 `#0891b2→#0e7490` → `--lab-primary-base→-deep`；`#0e7490→#155e75` → `-deep→-darker`；文字 `#ffffff` → `--lab-on-primary-light`、`#e8faff` → `-soft`；六处青/深青阴影与 `rgba(220,38,38,.35)`、`rgba(5,150,105,.25)` → 对应 RGB 分量 token；`14px`/`10px`/`6px`/`999px` → `--lab-radius` / `-sm` / `-xs` / `-pill`（逐值等长）；`3px` 光标、`1px`  caret、`20px` 空态图标保留（形状需要）。
- `views/LoginView.vue` — 辉光 `#67e8f9`/`#a5f3fc` → `--lab-glow-cyan` / `-soft`；品牌渐变与 `#ffffff` 同上 token；六处粒子透明度、卡片/按钮/品牌阴影的 `rgba(8,145,178,…)` / `rgba(16,24,40,.12)` / `rgba(255,255,255,.15)` / `rgba(34,211,238,…)` / `rgba(0,0,0,.55)` → RGB 分量 token；`mask-image` 的 `#000` 保留（不是主题色，是遮罩黑）。
- `views/QoderRuntimeView.vue` — `.cfg-cell` 边框 `rgba(148,163,184,.18)` → `--lab-border`、`8px` → `--lab-radius-sm`（与同页其他卡壳一致）。
- `views/MediaView.vue` / `views/OpsAlertsView.vue` / `views/TraeRuntimeView.vue` / `views/ReqLogsView.vue` / `components/ChannelBalanceCard.vue` / `components/PageNav.vue` — `8px` → `--lab-radius-sm`（1~2 处/文件，尺寸完全相同）。
- `views/ModelsView.vue` / `views/AgentSetupView.vue` / `components/CheckinDetailCard.vue` / `components/qwenwork/QwenworkAccounts.vue` — `6px` → `--lab-radius-xs`；`views/UsageView.vue` 的 chip `9px` 与 `PageNav` 的 top 按钮 `9px` → `--lab-radius-sm`（档位归一，差异 <1px 且更贴近小卡基线）。
- `components/ModelInfoTable.vue` / `components/CcSwitchDialog.vue` — 徽标/来源标签 `5px` → `--lab-radius-xs`；`ModelInfoTable` 的 `7px` rank-badge → `--lab-radius-xs`。
- `components/CcSwitchDialog.vue` — 告警底色 `rgba(217,119,6,.14)` → `rgba(var(--lab-warn-base-rgb), .14)`。
- `components/ChannelBalanceCard.vue` — hover 底 `rgba(34,211,238,.06)` 与 focus 环 `rgba(34,211,238,.5)` → `--lab-primary-bright-rgb` 分量。
- `views/DashboardView.vue` — WorkBuddy 待办胶囊 `999px` → `--lab-radius-pill`。

**刻意保留**：AntD 组件语义色属性（`color="green"|"red"|"orange"` 等）未改；Tailwind 语义类（`text-red-600` 等）保持原样，深色重映射已在 `html.dark` 块；`utils/chartTheme.ts` 的 ECharts 色板是 canvas 专用单一来源，不动；`border-radius: 3px/4px/1px/50%/20px` 等形状性圆角（进度条半高、小方块、光标、圆形头像/装饰）不属于卡片体系，保留。

**验证**：`cd web && npm run build` 两次通过（`vue-tsc --noEmit && vite build`，4007 模块，无类型错误；仅既存大 chunk 体积告警）。按要求未起后端服务，只做静态构建验证。

## 最终报告（12 轮汇总）

### 改动面

| 项 | 数字 |
|---|---|
| 改动文件（`web/`，含新增） | **61 个**（49 个修改 + 12 个新增） |
| 已跟踪文件增删 | +2393 / −1428 行 |
| 新增文件合计 | **672 行**（8 个组件 + 3 个工具 + antd 注册表） |
| 覆盖页面 | `views/` 下 27 个页面（含 5 个聚合 tab 壳） |
| 覆盖组件 | `components/` 下 31 个（含 qoder/qwenwork/traework/workbuddy 四通道子目录） |
| 代码规模 | `.vue` 28853 行 / `.ts` 6225 行 |
| 构建产物 | 81 个 chunk，构建 14~18s 通过，无类型错误 |

### 新增共享组件（8 个，均 ≥2 处使用，不做「为了抽而抽」）

`CredentialSummary`（三通道登录态页共用外壳）｜`StatCard`（4 文件 20 处统计卡）｜`EmptyState`（四态空态容器）｜
`StatusTag`（布尔/未知三态标签）｜`TokenExpiryTag`（到期标签）｜`LastErrorCell`（最近错误单元格）｜
`ErrorBanner`（9 文件 10 处失败横幅）｜`LongErrorCell`（长错误单元格，轮次 10）

### 新增工具（4 个）

`utils/debounce.ts`（debounce/throttle，带 cancel）｜`utils/errText.ts`（axios 失败到人话的统一文案）｜
`utils/chartInit.ts`（ECharts 唯一运行时入口）｜`components/antd.ts`（AntD 按需注册表）

### token 体系

`web/src/style.css` 的 `--lab-*` 体系覆盖色阶 / 装饰色 RGB 分量 / 圆角档位 / 阴影多档 / 主题不变档，
浅色与 `html.dark` 深色两套。11 轮累计迁移**数十个**页面/组件里的字面量到 token（十六进制色值、
`rgba(...)`、圆角、阴影、渐变停点），全部同值等价——其中第 12 轮复核发现 8px/7px 圆角因档位就近归并
发生了值漂移，已新增精确档位 `--lab-radius-8` / `-7` 还原，并修正了深色块一处注释与取值不符。
`App.vue` 的 AntD 组件级 token 键名已按 ant-design-vue 真实 ComponentToken 校正（此前为静默丢弃的死配置）。

### 性能收益（构建产物实测）

| 项 | 改动前 | 改动后 |
|---|---|---|
| AntD chunk | 1339.87 kB / gzip 400.89 kB（全量注册） | **979.73 kB / gzip 286.70 kB**（−360.14 / −114.19 kB） |
| 首屏 modulepreload | vue + vendor + antd + **echarts** | vue + vendor + antd（**echarts 移出首屏**） |
| ECharts | 每个页面首屏都下 572.62 kB / gzip 194.44 kB | 仅 4 个图表页（路由懒加载）按需加载 |

其他收益：聚合 tab 壳 `defineAsyncComponent` 惰性挂载（首屏少下/少挂重页）、`ReqLogsView`/`PointsView`
等长表条件分页、`DashboardView` 三处账号遍历收敛为 computed、`ServerLogsView` SSE 每帧排序改快路径、
五处 `window.resize` 改 120ms 节流、三通道账号卡 `creditOf` 改 Map 缓存。

### 各轮验证情况

每轮均以 `cd web && npm run build`（`vue-tsc --noEmit && vite build`）为硬验证，**12 轮全部通过**，
无类型错误；仅存在与项目依赖体量相关的既有 500KB+ chunk 告警，非前端改造引入。

| 轮次 | 主题 | 验证结果 |
|---|---|---|
| 1 | 响应式布局体检 | 通过。修复裸图表容器/描述列表窄屏问题，留下 9 项遗留清单 |
| 2 | 组件复用与结构清理 | 通过。8 个共享组件落地，11 个页面替换 |
| 3 | 交互与状态反馈 | 通过。15 个文件加在途锁/校验/toast/旧数据清理 |
| 4 | 样式一致性 | 通过。20 个文件字面量 → token（第 12 轮发现其中 8px/7px 圆角存在值漂移并已还原） |
| 5 | 加载与运行性能 | 通过。14 个文件；分包与节流收益经产物核对 |
| 6 | 边界与空状态 | 通过。空态三态→四态、null≠0、筛选太窄与真空区分 |
| 7 | 响应式第二轮 | 通过。轮次 1 清单 ①~⑨ 全部落地（第 12 轮补上清单外的同型问题：ModelRulesView/UsersView/StorageView 三张表） |
| 8 | 交互细节打磨 | 通过。aria-label / focus-visible / 过渡动画 / 命中区 ≥44px |
| 9 | 性能第二轮 | 通过。AntD 按需注册、ECharts 移出首屏，两项实测收益见上表 |
| 10 | 空状态与边界第二轮 | 通过。6 个文件错误态/超时态/部分失败修复 |
| 11 | 样式一致性第二轮 | 通过。`App.vue` / `MainLayout` / `style.css` / `LoginView` 字面量 → token（第 12 轮发现 `App.vue` 组件 token 键名全为死配置并已校正） |
| 12 | 布局与响应式最终回归 + 最终报告 | 通过。三路审计 + 逐条复核，发现并修复 11 个文件的 15 处回归（见已完成清单轮次 12），构建全绿 |

### 12 轮总成效

1. **布局与响应式**：三档断点（≤1366 / ≤1024 / ≤768）全站扫完，弹窗/抽屉响应式化、栅格补
   `:xs/:sm/:md`、固定宽表补 `:scroll`、工具条补 `wrap`、顶栏高度实测化。
2. **交互与反馈**：异步按钮全量在途锁、表单校验就地反馈、操作后即时 toast、长任务超时态区分
   「还在等 / 超时 / 成功」、竞态序号守卫覆盖 28 处加载路径（第 12 轮补齐了其中 14 处 `finally` 漏网）。
3. **空状态与边界**：统一四态容器，全站空态区分「加载中 / 读取失败 / 筛选太窄 / 真空」，
   null 与 0 严格区分，部分失败如实留痕。
4. **样式一致性**：`--lab-*` token 体系统一色值/圆角/阴影/渐变，深浅双主题；AntD 组件级 token
   键名对齐官方定义。
5. **性能**：AntD 按需注册（首屏 −360 kB）、ECharts 移出首屏（−572 kB 首屏下载）、
   tab 壳惰性挂载、长表分页、渲染开销收敛。
6. **无障碍**：117 处 `aria-label`、4 处 `aria-expanded`、图表容器 `role="img"`、焦点描环、
   触屏命中区 ≥44px。

**交付状态**：前端 12 轮自驱改进全部完成，`npm run build` 全绿，无已知回归，无待办项。
后端、接口、构建配置全程零改动。
