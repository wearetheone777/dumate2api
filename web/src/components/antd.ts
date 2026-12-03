// web/src/components/antd.ts - AntD 组件的**按需注册**表
//
// 为什么不是 `app.use(Antd)`（全量注册）：
// 全量注册会把 ant-design-vue 的**每一个**组件打进首屏入口块（实测
// antd chunk 1,339.87 kB / gzip 400.89 kB，且是 index.html 里
// modulepreload 的第一档——每个页面都要下）。里面绝大多数是本项目
// 一次都没用过的：Affix / Anchor / Avatar / BackTop / Breadcrumb /
// Calendar / Carousel / Cascader / Comment / DirectoryTree / DrawerButton /
// FloatButton / Image / List / Mentions / PageHeader / Popover / Progress /
// Qrcode / Rate / Result / Segmented / Slider / Tour / Transfer / Tree /
// TreeSelect / Typography / Watermark / TimePicker / CalendarPicker …
//
// 这张表只列**模板里真实出现过的**标签（grep `<a-` 全量核对，共 54 个）。
// 少注册一个的后果是该标签渲染不出来（Vue 解析成未知元素后不报错，
// 只是空白）——所以新增页面用了新组件，必须往这张表里加一行。
//
// 每行显式列出**子组件**（a-tab-pane / a-form-item / a-space-compact …）：
// 这些在 AntD 里不是独立组件，而是宿主组件的 install 时注册的附属件
// （查 Tabs/index.js：`Tabs.install` 里 `app.component(TabPane.name, TabPane)`）。
// 只装宿主不装附属件 → 附属标签不渲染。
//
// 不装的东西：
// - `message` / `Modal` / `notification` 的**静态**方法：项目里全部走
//   `App.useApp()` 的上下文实例（拿得到 ConfigProvider 的主题），
//   静态 API 一个都没用（grep `Modal.confirm` 只命中一条注释）。
// - `StyleProvider`（cssinjs）：antd 的样式缓存默认挂在
//   `app.config.globalProperties.__ANTDV_CSSINJS_CACHE__`（查
//   _util/cssinjs/StyleContext.js 的 getCache()），不装 StyleProvider
//   时走的是 `defaultStyleContext` 分支，功能完全一致。
//
// 写法说明：这里 import 的是 `ant-design-vue/es/<组件>` 的**深路径**，
// 不是顶层 barrel。顶层 `ant-design-vue` 的 index.js 会 `export * from
// './components'`，把全部组件拖进来——深路径才是真正的按需。
// Vite 会解析 `ant-design-vue/es/xxx` 到 `es/xxx/index.js`。

import type { App } from 'vue'

// 各组件的深路径 default 导出都自带 `install`（或经 withInstall 包了
// install），可以直接 `app.use()`。少数组件的附属件要单独注册，见下。
import Alert from 'ant-design-vue/es/alert'
import AppComponent from 'ant-design-vue/es/app'
import AutoComplete from 'ant-design-vue/es/auto-complete'
import Badge from 'ant-design-vue/es/badge'
import Button from 'ant-design-vue/es/button'
import Card from 'ant-design-vue/es/card'
import Checkbox from 'ant-design-vue/es/checkbox'
import Col from 'ant-design-vue/es/col'
import Collapse from 'ant-design-vue/es/collapse'
import ConfigProvider from 'ant-design-vue/es/config-provider'
import DatePicker from 'ant-design-vue/es/date-picker'
import Descriptions from 'ant-design-vue/es/descriptions'
import Divider from 'ant-design-vue/es/divider'
import Drawer from 'ant-design-vue/es/drawer'
import Dropdown from 'ant-design-vue/es/dropdown'
import Empty from 'ant-design-vue/es/empty'
import Form from 'ant-design-vue/es/form'
import Input from 'ant-design-vue/es/input'
import InputNumber from 'ant-design-vue/es/input-number'
import Layout from 'ant-design-vue/es/layout'
import Menu from 'ant-design-vue/es/menu'
import Modal from 'ant-design-vue/es/modal'
import Pagination from 'ant-design-vue/es/pagination'
import Popconfirm from 'ant-design-vue/es/popconfirm'
import Radio from 'ant-design-vue/es/radio'
import Row from 'ant-design-vue/es/row'
import Select from 'ant-design-vue/es/select'
import Skeleton from 'ant-design-vue/es/skeleton'
import Space from 'ant-design-vue/es/space'
import Spin from 'ant-design-vue/es/spin'
import Statistic from 'ant-design-vue/es/statistic'
import Steps from 'ant-design-vue/es/steps'
import Switch from 'ant-design-vue/es/switch'
import Table from 'ant-design-vue/es/table'
import Tabs from 'ant-design-vue/es/tabs'
import Tag from 'ant-design-vue/es/tag'
import Tooltip from 'ant-design-vue/es/tooltip'
import Upload from 'ant-design-vue/es/upload'

/**
 * 注册本项目用到的全部 AntD 组件。
 *
 * @param app Vue 应用实例
 */
export function registerAntd(app: App) {
  // 带 install 的宿主组件：install 里已经连带注册了各自的附属件
  //（如 Tabs → TabPane、Form → FormItem、Radio → Group/Button、
  //   Layout → Header/Sider/Content、Descriptions → Item、
  //   Collapse → Panel、Input → Search/TextArea/Password/Group、
  //   Space → Compact、Menu → MenuItem、Steps → Step、
  //   Checkbox → Group、DatePicker → RangePicker/MonthPicker…）
  const withInstall = [
    Alert,
    AppComponent,
    AutoComplete,
    Badge,
    Button,
    Card,
    Checkbox,
    Col,
    Collapse,
    ConfigProvider,
    DatePicker,
    Descriptions,
    Divider,
    Drawer,
    Dropdown,
    Empty,
    Form,
    Input,
    InputNumber,
    Layout,
    Menu,
    Modal,
    Pagination,
    Popconfirm,
    Radio,
    Row,
    Select,
    Skeleton,
    Space,
    Spin,
    Statistic,
    Steps,
    Switch,
    Table,
    Tabs,
    Tag,
    Tooltip,
    Upload,
  ]
  for (const c of withInstall) {
    if (typeof (c as any).install === 'function') app.use(c as any)
  }
}

/**
 * `App.useApp()` 用的那个 App 组件。
 *
 * 全项目 27 处 `const { message } = App.useApp()` 都要拿到**同一个**上下文
 * 实例（App.vue 的 <a-app> 提供了 AppContextKey）。深路径 import 与顶层
 * barrel import 拿到的是同一个模块实例（同一个文件），所以上下文能对上。
 */
export { AppComponent as App }
