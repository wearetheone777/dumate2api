# 前端页面结构与交互优化记录（2026-12-01）

本次只改 `web/src/`，未动后端/测试/配置。未提交（按项目惯例等用户明说）。

## 已完成的改动

### 结构 / 样式
- **清理 119 处死间距类**：`.page > *` 的 `margin-top/margin-bottom: 0 !important` 早已使直接子元素上的 `mt-4`/`mb-4` 等失效。删除 25 个 `.vue` 文件里 119 处死类，间距仍由 `.page { gap: 16px }` 统一负责。
- **表格列宽归一到 100%**：`ReqLogsView` 的 11 列合计 110%（真实横向溢出），另修正 `PointsView`/`DashboardView`/`ModelsView` 5 张表。验证脚本确认所有「全列设百分比宽」的表现在合计 100。
- **长表补粘性表头**：`ServerLogsView` / `UsersView` / `DashboardView`×2 / `PointsView`×3 的分页长表补 `:sticky="{ offsetHeader: 58 }"`，窄屏由 style.css 的统一断点自动禁用。
- **深色模式补齐 7 个 Tailwind 槽位**：`orange-500`/`red-500`/`amber-500`/`cyan-400`/`rose-500`/`purple-500` 等此前未映射，近黑底上对比不足。现在 `grep` 所有在用的 `text-*` 槽位都有 `html.dark` 映射。
- **响应式栅格**：三个 LoginState 的 9 处 `:span="8"`、`BalanceTrendView` 的 4 处 `:span="6"`、`PointsView` 的 15 处统计卡改成 `:xs/:sm/:md`，窄屏不再挤成窄列。
- **CSS 变量名笔误**：`ModelsView` 的 `--lab-text-muted`（不存在，回退硬编码 `#94a3b8`，深色下对比不足）→ `--lab-text-mute`；两个 fallback 字面色一并清掉。

### 加载 / 空态（「加载失败伪装成空数据」）
- `DashboardView` 12 处 `a-empty` 全部加 `!loading` 守卫；搭子账号卡补 `a-spin`。
- `TraeRuntimeView` / `ChannelPolicyView` 读取失败从一闪即逝的 `message.error` toast 改为持久 `a-alert` 横幅，明示「当前显示的是内置默认值，不是已保存的配置」。
- `QoderRuntimeView` 锁池读取失败统一进现有 `err` 横幅（原来只弹 toast）。
- 三个 LoginState 组件（TRAE/Qoder/WorkBuddy）的账号列表失败从「还没有账号」改为独立的 `a-alert` 错误态。
- `ModelsView` 4 处「加载中显示取不到」改为按 `loading` 分支显示「正在读取…」或加 `!loading` 守卫。

### 竞态（切通道 / 切区域后旧响应覆盖新状态）
- `PointsView.loadWb()` 的序号守卫原来只覆盖「点名补刷」分支，全量分支可被旧区域响应整表覆盖 → 守卫提到所有写库分支之前，catch/finally 同样判废。
- `ModelsView.load()` 的搭子/千问分支原来没领 `modelsSeq`，快速切通道会写旧状态 → 领号 + 两个分支落库前判废 + finally 只关当前请求的 loading。
- `PointsView` 的 5 个区域相关子卡（Qoder 用量、WorkBuddy 官方用量/成长/繁忙/窗口）各自加独立序号守卫。
- `AccountView` / `WebAccountsView` / 三个账号组件（Qoder/千问/TRAE）的 `load()` 加序号守卫。
- `ChatLabView`：切通道时 abort 在途 SSE；`AbortError` 不写「请求失败」；用控制器实例判废避免旧流 finally 关掉新流的 sending。
- `MediaView`：生图/TTS/视频三个长任务的 axios 调用支持 `AbortSignal`，卸载时 abort；取消不算错误。
- `TraeRuntimeView`：切区域清掉上一区域的 max_mode 探测结果（探测本身不自动重跑）。

### 危险操作与键盘可达性
- `AccountTransferCard` 导入（尤其「覆盖凭证」模式）加 `modal.confirm`，摊开模式/通道/区域/条数；覆盖用 danger 按钮。
- `ChannelPolicyView`「恢复本通道」、`DashboardView`「立即解除 WorkBuddy 暂停」、`ModelRulesView`「从勾选账号摘除」、`ChatLabView`「清空对话」加 popconfirm。
- ChatLab/KeysView 的裸 `<a @click>` 改成 `a-button type="link"`；两个可点击 `a-tag`（WorkBuddy 分组、ReqLogs 账号小计）补 `role/tabindex` + Enter/Space；PageNav、ChannelBalanceCard、BalanceTrendView 的 role=button 补 Space。
- 筛选/表单控件补 `aria-label`：ReqLogs/ServerLogs/Usage/Points 的筛选 select，MediaView 生图参数，CheckinDetailCard 年月。
- `UsageView` 按模型/按密钥表的请求/Token 列、`ReqLogsView` 的时间/耗时/Token 列补 `sorter`（此前全仓库 71 张表零排序入口）。

## 关键决策与理由
- **死间距类直接删而不是调整 CSS**：构建产物里确认 `.page>*{margin-top:0!important;margin-bottom:0!important}`，这些类从未生效；删除它们不改变任何视觉。
- **失败态用持久横幅而非 toast**：审计发现多个页面加载失败后停留在默认值/空数组，toast 几秒后消失，用户分不清「正常」和「读取失败」。按项目既有范式（ReqLogsView/UsageView）改为持久横幅。
- **竞态用序号判废而非 AbortController（配置读取类）**：这些 load 是 axios GET，序号模式与仓库既有 `dashSeq`/`modelsSeq` 一致，改动面最小；流式/长任务才用 AbortController。
- **危险操作确认只加在真正有副作用的按钮**：ModelsView 的三处「删除」只删本地草稿行、未落盘，不加确认（与审计结论一致）。
- **百分比列宽按比例归一**：110% 的表按各列原比例缩到 100，最大列吸收舍入余数，保持原本的相对权重。

## 验证结果
- `npx vue-tsc --noEmit`：通过（EXIT=0）。
- `npm run build`：通过，产物完整；仅有既存的 antd/echarts chunk >500kB 警告（非本次引入）。
- 构建产物用 `tools/ui-shot.js` 经 Windows Edge 实拍：登录页正常渲染，无 JS 崩溃。
- 列宽审计脚本：所有「全列设百分比宽」的表合计 100%，无横向溢出。
- 深色槽位审计：在用的 `text-*` 槽位 100% 有 `html.dark` 映射。
- 生命周期审计：ECharts 实例、事件监听、定时器全部有对应的清理路径（改动前后均核对）。

## 未完成 / 风险
- **未在真实服务上做多通道逐页截图回归**：本轮没有启动 9080/9081（起对外服务需用户决定），静态产物只验证了登录页。主界面的完整视觉回归（尤其 WorkBuddy/千问/TRAE/Qoder 各切换一遍）尚未执行。
- **全仓库仍有约 30 处表单控件只有视觉标签没有 `aria-label`**（如 ChannelPolicyView 表格单元格内的 input-number、DashboardView 的排程表单 span 标签）。本轮只补了筛选器与生图参数；其余需逐页按 `<label>` 包裹或补属性，影响面较大、收益递减，留待下轮。
- **`PointsView` 5 个子卡的序号守卫未做端到端验证**：切区域快速刷新的竞态需要真实区域数据才能复现，离线只做了类型检查。
- **`AccountTransferCard` 确认弹窗里的 `count` 推断**：按 `payload.accounts` 数组长度或顶层键数估算条数；若导入文件格式不同，显示的数字可能不准（仅提示用，不影响导入结果）。
- **构建产物的 `antd` chunk 1.3MB / `echarts` 573KB**：既存问题，首屏加载偏重；若要优化需做路由级代码分割，超出本次「保持功能稳定」的范围。
