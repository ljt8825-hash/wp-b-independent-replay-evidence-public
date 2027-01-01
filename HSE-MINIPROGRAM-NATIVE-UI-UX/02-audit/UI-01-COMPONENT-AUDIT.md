# UI-01 原生组件与样式使用盘点（COMPONENT AUDIT）

- 范围：`D:\WeChatProjects\miniprogram-1\miniprogram`（只读扫描）
- 数据来源：`05-verification/PAGE-SCAN.json`（脚本 `05-verification/tools/scan-pages.cjs`）+ 人工通读 30 页 WXML/Less/TS/JSON、2 个自定义组件、8 个 utils、`app.less` / `app.json` / `app.ts`

## 1. 结论摘要

1. 项目是**纯原生小程序**：页面 WXML 仅出现 `view / text / button / block / textarea / input / picker / image / scroll-view` 9 种原生标签，加上自定义组件 `photo-grid`；**无 TDesign / Vant / uView 等第三方 UI 库，无 npm 运行时依赖**（`package.json` dependencies 为空，devDependencies 仅 `miniprogram-api-typings`）。
2. 自定义组件 2 个：`photo-grid`（被 8 个页面引用，12 处使用，**有效复用**）；`navigation-bar`（WeUI 风格自定义导航栏，**0 页面引用，未使用**）。
3. 样式：`app.less` 定义了 18 个设计令牌（颜色 15 + 圆角 + 阴影 + 字体），但 **30 个页面中有 28 个在各自 less 中硬编码 hex 色值，全项目页面 less 去重后共 48 个不同 hex**，与令牌体系严重脱节；全局公共类（`.card` `.btn` `.input` `.tag` 等）实际只有部分页面使用，大量页面重复手写同名样式。
4. 交互反馈：全项目 WXML 中 **`hover-class` 出现 0 次**；页面里 53 个 `<button>` 中 `loading="{{...}}"` 11 处、`disabled="{{...}}"` 15 处（其中多页仅有 loading 没有 disabled，依赖 TS 里 `if (this.data.submitting) return` 守卫）；非 button 的可点击区域（`bindtap` 区，共 200+ 处）全部依赖默认态，无按压态。
5. 布局与安全区：**未发现任何 `position: fixed` 底部操作栏**（页面均采用文档流内按钮）；**0 处使用 `env(safe-area-inset-bottom)` / `safe-area-inset-top`**；**0 个页面使用 `wx.getWindowInfo / wx.getSystemInfo / getMenuButtonBoundingClientRect`**（只有未启用的 navigation-bar 组件使用 `wx.getSystemInfo` + `wx.getMenuButtonBoundingClientRect`）。
6. 弹窗：`wx.showModal` 仅 3 处（me 关于/退出、training/detail 通过确认、training/inspect 批量提交确认）；`wx.showToast` 16 处、`wx.showLoading/hideLoading` 各 11 处；**未使用 `wx.showActionSheet` 以外的任何自定义弹层**（`wx.showActionSheet` 在 photo-grid 内使用）。

## 2. 原生组件使用盘点（按标签）

| 原生标签 | 页面中出现次数 | 使用页面数 | 典型用法 | 备注 |
|---|---|---|---|---|
| `view` | 760 | 30 | 布局容器、卡片、点击区 | 绝大多数点击区是 `view` 而非 `button` |
| `text` | 286 | 30 | 文本 | 长文本未用 `user-select` / `decode` |
| `button` | 53 | 17 | 主/次操作、提交 | 通过 `.btn/.btn-primary/.btn-ghost` 或页内自定义类覆盖原生样式，均 `::after{border:none}` |
| `block` | 43 | 15 | 条件渲染分组 | — |
| `textarea` | 13 | 11 | 描述/原因/备注 | 无 `auto-height`，固定 `min-height:160rpx` |
| `input` | 12 | 9 | 手机号/密码/搜索/位置/数量 | 登录页用 `type="number"`、`password`、`confirm-type`；其余搜索框缺 `confirm-type="search"` |
| `picker` | 11 | 9 | 月份 selector(6)、日期 date(2)、周次 selector(1)、巡查结果 selector(1)、整改期限 date(1) | 选择器样式直接用 `.pick` 伪元素 `›`，无统一 picker 行组件封装 |
| `image` | 7 | 6 | 照片预览/缩略图 | `mode="aspectFill"`，详情/培训详情可点击 `wx.previewImage`；confirm 页现场照**不可点击预览** |
| `scroll-view` | 3 | 2 | records 横向分段 tabs、training/list 两行 chips | `scroll-x` + 行内块实现，未用 `enable-flex` 统一 |
| `photo-grid`（自定义） | 12 | 8 | 照片选择/上传/删除/预览 | 见 §3.1 |

### 允许但当前项目**未使用**的原生组件（可作为后续批次的候选，不强制新增）

`form`、`label`、`picker-view`、`swiper`、`swiper-item`、`movable-view`、`checkbox`、`radio`、`switch`、`slider`、`progress`、`icon`、`rich-text`、`video`、`map`、`camera`、`canvas`。

> 说明：当前所有“单选/分段/勾选”均为 `view` + 自定义 `.opt/.seg/.chip` 模拟，视觉可用但无原生无障碍语义（`aria-role` 缺失）。本轮样板优先保持原有交互语义与既有行为，不强行替换成 `radio/checkbox`（避免改变既有事件流与提交数据），仅在样式层统一。

## 3. 自定义组件盘点

### 3.1 `components/photo-grid`（已复用，8 页 12 处）

| 项 | 现状 |
|---|---|
| 引用页面 | check、detail、rectify、hazard/form、hazard/rectify、training/form(×4)、training/onboard、training/inspect(×2) |
| properties | `photos[{path,token}]`、`max=3`、`tips=''`、`disabled=false` |
| events | `change {photos}` |
| 原生能力 | `wx.showActionSheet(['拍照','从相册选择'])` → `wx.chooseMedia({count,mediaType:['image'],sourceType,sizeType:['compressed']})` → `uploadPhoto()`（`wx.uploadFile`）→ `wx.showLoading/hideLoading` → `wx.showToast` 失败提示 → `wx.previewImage` |
| 样式 | `pg-item/pg-add` 184rpx×184rpx、圆角 16rpx、删除钮 40rpx×40rpx、虚线边框 `#cbd5e1`、底色 `#f8fafc`（**硬编码色值，未用 app.less 令牌**） |
| 可用性问题 | ① 上传中只有一个“…”+“上传中”文字占位，不显示每张图的进度；② 上传失败仅 toast，不保留失败项也不提供单张“重试”；③ 删除钮 40rpx 小于 44px 触控建议、无 `hover-class`；④ 添加区是 `view` 无按压反馈；⑤ `uploadAll` 顺序 await 上传，多张时耗时线性叠加（不改为并发以避免行为变化，仅补足状态可见性）。 |

### 3.2 `components/navigation-bar`（未使用，保持不动）

- WeUI 风格自定义导航栏（`weui-navigation-bar`），内部使用 `wx.getMenuButtonBoundingClientRect()`、`wx.getSystemInfo()`、内联 SVG data-uri 图标、`opacity` 过渡动画。
- **全项目 `usingComponents` 无任何页面引用**；`app.json` 使用系统原生导航栏（`navigationBarBackgroundColor:#1D4ED8`、`navigationBarTextStyle:white`）。
- 按任务书“不修改微信原生导航栏和胶囊区域的系统行为”“不复制第三方组件库源码再包装”，本轮**不启用、不改造该组件**，仅记录为遗留项（建议后续单独决策删除或保留）。

## 4. 全局样式体系盘点（`app.less`）

### 4.1 已有设计令牌（app.less 顶部）

| 令牌 | 值 | 语义 |
|---|---|---|
| `@primary` | `#1D4ED8` | 企业蓝主色（与 `app.json` 导航栏、tabBar selectedColor 一致） |
| `@primary-deep` | `#1E40AF` | 主色深 |
| `@primary-soft` | `#E8EEFF` | 主色浅底 |
| `@bg` | `#F5F7FA` | 页面背景 |
| `@card-bg` | `#FFFFFF` | 卡片 |
| `@text` / `@text-sub` / `@muted` | `#1F2D3D` / `#5B667A` / `#8A94A6` | 正文 / 次正文 / 辅助 |
| `@border` | `#E6EAF2` | 边框 |
| `@danger` / `@danger-soft` | `#E5484D` / `#FEECEC` | 异常、逾期、失败 |
| `@success` / `@success-soft` | `#16A34A` / `#E9F7EF` | 正常、完成 |
| `@warn` / `@warn-soft` | `#D97706` / `#FFF6E5` | 待处理、提醒 |
| `@radius` | `24rpx` | 圆角 |
| `@shadow` | `0 6rpx 24rpx rgba(29,78,216,.07)` | 卡片阴影 |

### 4.2 已有全局公共类（可复用，无需新增大量样式）

`.page-body`（padding 24/28/60）、`.card`、`.card-head`、`.card-hint`、`.sub-label`、`.input`（高 88rpx）、`.pick`、`.textarea`、`.btn`（高 92rpx）、`.btn-primary`、`.btn-primary[disabled]`、`.btn-ghost`、`.tag`、`.tag-danger/.tag-ok/.tag-warn`、`.kv/.k/.v/.strong`、`.empty/.empty-title/.empty-sub`、`.loading-tip`、`.foot-tip`、`.danger-text`。

### 4.3 样式漂移（关键发现）

| 问题 | 证据 |
|---|---|
| **两套并行样式** | `app.less` 全局类 vs 页面各自 less：如 `pages/home/home.less` 自建 `.card/.card-head/.gcard`，`pages/check/check.less` 自建 `.card/.label/.picker/.textarea/.btn-primary`，与全局类同名但属性值不同（例：全局 `.card` padding 28/r=24rpx；check 页 `.card` padding 26/r=20rpx；全局 `.btn` 92rpx；check `.btn-primary` 92rpx 但 font-size 30rpx 不同） |
| **硬编码色值** | 28/30 页面 less 含 hex，去重 48 种。典型：`#0f172a`(标题) `#64748b`(次文) `#94a3b8`(辅助) `#e2e8f0`(边框) `#f8fafc`(底) `#cbd5e1`(箭头) 等 Tailwind slate 系，与 `@text #1F2D3D / @text-sub #5B667A / @muted #8A94A6 / @border #E6EAF2` 并不一致 |
| **状态色不统一** | 列表标签 4 套色系并存：`chip-danger #fee2e2/#b91c1c`、`chip-warn #fef3c7/#b45309`、`chip-done #dcfce7/#15803d`、`chip-normal #e0f2fe/#0369a1`（records/stat 各定义一次）；全局 tag 为 `@danger-soft/@danger`、`@warn-soft/@warn`、`@success-soft/@success`；home 统计数字 `#b45309/#15803d`；hazard 页另用 `@primary-soft/@primary` 作为 `.tag-normal` |
| **语义错配** | 待处理（待整改）在 records/hazard 列表一律用 `danger` 红（`statusMeta()` 待整改→danger，即使未逾期），与任务书“待处理橙 / 异常逾期红”不符；需在样板 B 中把“待处理=橙、逾期=红”拆开（仅改展示色，不改数据与状态判断） |
| **颜色未用 token 的页面** | 30 页仅 login/password/me/detail/hazard(list/detail/assign/todos/rectify/review)/training(towns/admins/list/detail/todos/inspect/home) 等 20 页部分引用 `@xxx`；home/check/records/vio/person/confirm/rectify/done/noperm/stat/hazard/form 等 11 页完全用硬编码色 |

### 4.4 尺寸与排版盘点

| 维度 | 现状抽样 | 与任务书建议的差距 |
|---|---|---|
| 页面主标题 | 34–38rpx（stat/vio/person/me/title/detail-title 等） | 建议 36rpx 左右，基本达标但不统一（34/36/38/40） |
| 卡片标题 | 28–30rpx（.card-head 30rpx、home .card-head 28rpx、check .label 28rpx、detail .label 28rpx、hazard brief-title 30rpx） | 建议 30rpx：存在 28 与 30 混用 |
| 正文 | 26–30rpx 混用（全局 28；check/picker 28、textarea 26、person row-name 30、hazard desc 29、training 28） | 建议 28rpx：26/27/29/30 混用 |
| 辅助文字 | 20–26rpx（tag 22、hint 22–24、state 24、time 22、check .step 24、home .hero-meta 24） | 建议 24rpx：20/22 偏小 |
| 左右边距 | 24rpx（home/check/records/vio/person/rectify/stat 等）或 28rpx（app.less .page-body、hazard 页）或 40rpx（login/done） | 建议 28–32rpx：24 偏窄、40 偏宽，需统一为 28rpx |
| 按钮高度 | `.btn` 92rpx、check 92、home cta 96、hazard entry-half 80、hazard next-btn 84、training todos .todo-btn 72rpx、hairline 小按钮（confirm 拨号 ≈52rpx、person 搜索 80rpx、login pwd-eye 行高 88rpx 文本宽≈52rpx） | 建议 88–96rpx：80/84 偏小，72rpx 与 confirm 拨号显著偏小 |
| 卡片圆角 | 16/18/20/24/28rpx 混用（`@radius=24rpx`；home gcard 20/hero 24；check card 20；records item 20；hazard @radius 24；person row 18；login card 28） | 建议 12–20rpx：24/28 偏大、16/18/20/24 共存 |
| 卡片间距 | 14/16/20/24rpx 混用（records gap 14；home card margin-top 20；check margin-bottom 20；app.less .card margin-bottom 24） | 需统一 |

### 4.5 屏幕适配现状

| 检查项 | 结果 |
|---|---|
| 不同宽度手机（320–430pt） | 全部使用 rpx 弹性布局，flex 换行；无固定 px 宽度；但 `training/home` 4 列统计、`hazard/form` `.opt-grid cols-4` 在 320pt 窄屏时文字约 20rpx 高密度；`records` 横向 scroll-view 无 `enable-flex` 在部分基础库下有换行风险（已使用 `display:inline-block` 规避） |
| 全面屏 / 底部安全区 | **0 处** `env(safe-area-inset-bottom)`；`.page-body` 底部 padding 60rpx；tabBar 页面由原生 tabBar 适配，非 tab 页（hazard/detail、training/detail、rectify、hazard/form、training/form、onboard、inspect 等）的底部按钮在文档流末尾，iPhone 底部黑条可覆盖最后 ~34pt — **需在样板与批量阶段补 `padding-bottom: calc(60rpx + env(safe-area-inset-bottom))`** |
| 微信顶部胶囊区域 | 全部使用系统原生导航栏（`navigationStyle` 默认），无页面自定义导航；未调用 `getMenuButtonBoundingClientRect` 的页面无遮挡风险；未启用 `navigation-bar` 组件 |
| 键盘弹起 | 未使用 `adjust-position`/`cursor-spacing` 配置（使用默认 `adjust-position=true`），textarea `fixed` 未设置（默认 false）；底部长表单（hazard/form、training/form）提交按钮在表单最末，键盘弹起时依赖默认推挤，未见 `cursor-spacing` 设置 |
| 长页面滚动 | 依赖页面级滚动（无 `scroll-view` 整页包裹），正常 |
| 图片预览 | detail/hazard/detail/training/detail/photo-grid 可 `wx.previewImage`；confirm 页现场照不可预览；hazard/form preview 阶段可预览 |
| `page.onReachBottom` 分页 | records / stat 使用 `onReachBottom`（`records.json` `onReachBottomDistance:80`） |
| 系统字体 | `page` 设置 PingFang SC / Microsoft YaHei，未开启 `font-size` 动态（未用 `rem`） |

## 5. 原生 API 使用盘点

| API | 使用次数（页面+组件） | 备注 |
|---|---|---|
| `wx.showToast` | 16（另有组件/工具内 2） | 绝大多数为 `icon:'none'` duration 2200–2600 |
| `wx.showLoading` / `wx.hideLoading` | 各 11 | 成功/失败路径均 `hideLoading()` |
| `wx.navigateTo` | 20 | — |
| `wx.switchTab` | 7 | — |
| `wx.redirectTo` | 6 | — |
| `wx.navigateBack` | 3 | — |
| `wx.reLaunch` | 1 | 401 统一跳转（request.ts） |
| `wx.previewImage` | 4（+photo-grid 1） | — |
| `wx.showModal` | 3 | — |
| `wx.showActionSheet` | photo-grid 1 | 拍照/相册选择 |
| `wx.chooseMedia` | photo-grid 1 | `sourceType:[source]` 单选来源 |
| `wx.uploadFile` / `wx.downloadFile` | request.ts 各 1 | 带 Authorization 头 |
| `wx.request` | request.ts 1 | 统一封装，timeout 25s（AI 识图 60s） |
| `wx.makePhoneCall` | confirm 1 | 拨号 |
| `wx.setNavigationBarTitle` | training/list、stat 各 1 | 动态标题 |
| `wx.getFileSystemManager` | hazard/form 1 | 读 base64 供 AI 识图 |
| `wx.getStorageSync/setStorageSync/removeStorageSync` | 页面 4+（utils 内多） | 草稿、待整改队列、台账 tab 跳转 |
| **未使用** | `wx.chooseImage`（被 `chooseMedia` 替代，符合基础库 2.32.3 推荐）、`wx.getSystemInfo`（仅未启用组件用）、`wx.getWindowInfo`、`wx.getMenuButtonBoundingClientRect`、`wx.startPullDownRefresh`、`wx.stopPullDownRefresh`（6 页使用） | 未使用 `getWindowInfo` 不构成问题（原生导航栏已适配胶囊）；样板将按需用 `wx.stopPullDownRefresh` 保持既有刷新行为 |

## 6. 公共方法（utils）盘点

| 模块 | 暴露 | 说明 |
|---|---|---|
| `utils/config.ts` | `API_BASE='https://njbkxxhpt.cn'`、`APP_VERSION`、`MAX_PHOTOS=3` | 未改 |
| `utils/request.ts` | `request<T>()`、`uploadPhoto()`、`downloadPhoto()`、`handleUnauthorized()` | 统一带 token、401 reLaunch 登录、上传/下载带 Authorization |
| `utils/api.ts` | `apiGet`、`apiPost`、`toastError`、`ApiResult` | `ok = status===200 && body.success`，网络异常固定文案 |
| `utils/session.ts` | `getSession/saveSession/patchToken/clearSession/goLogin/requireSession/maskPhone`、`Employee`、`Session` | 本地 `hse_mp_session` |
| `utils/format.ts` | `nowDate/nowTime/nowInspectionTime/currentMonth/newClientRequestId/scopeLabel` | — |
| `utils/checkDraft.ts` | `loadCheckDraft/saveCheckDraft/clearCheckDraft/newClientRequestId/nowLocalInspectTime` | 巡查跨页草稿（含照片 token、person） |
| `utils/pendingRectify.ts` | `listPending/addPending/removePending/findPending` | 本机“已提交待整改”队列（≤50） |
| `utils/util.ts` | `formatTime` | 未被页面引用（死代码） |
| `pages/training/training-util.ts` | `isAuditor/isSubmitter/isManager/roleText/townOf/monthOptions/weeksOfMonth/recordTitle/statusClass/...` | 培训角色与月份口径纯函数 |

## 7. 组件/样式复用结论（供第二阶段设计规范使用）

- **可复用底座**（保留、扩展而非重写）：`app.less` 令牌 + `.page-body/.card/.btn/.btn-primary/.btn-ghost/.input/.textarea/.pick/.tag-*/.kv/.empty/.loading-tip/.foot-tip`；`components/photo-grid`；`utils/*`。
- **应统一**：把页面内散落的 `.card/.label/.btn-primary/.tag/.chip/.state` 等逐步回收到 `app.less` 新增的少量通用类（`ui-*` 前缀不新增组件，仅公共 WXSS 类）；统一状态色（正常绿 / 待处理橙 / 处理中蓝 / 异常逾期红 / 禁用灰）。
- **不引入**：第三方组件库、npm UI 依赖、自研基础组件系统、复杂 JS 动画；不触碰原生导航栏/胶囊。
