# UI-01 体验问题清单（UX ISSUES）

- 扫描对象：`D:\WeChatProjects\miniprogram-1`（30 页 / 2 组件 / app.less），只读盘点
- 分级：**P0** 阻断或明显误操作风险；**P1** 高频页面体验缺陷（本轮样板必须覆盖）；**P2** 一致性与打磨项（批量阶段收敛）
- 每条含：编号 / 页面 / 类别 / 现状与证据 / 影响 / 建议（仅 UI/交互，不改业务流程、API、权限、字段）

## A. 交互反馈与防重复提交

| 编号 | 页面 | 级别 | 现状与证据 | 影响 | 建议 |
|---|---|---|---|---|---|
| UX-01 | 全项目 | P1 | WXML 中 `hover-class` 出现 **0 次**；200+ 个 `bindtap` 区域（首页统计卡/待办、台账卡片、vio 宫格、person 行、me 菜单、hazard 卡片、training action 卡等全部是 `view`）无按压态 | 点击后无即时视觉反馈，现场弱网下用户反复点击 | 给可点击 `view` 统一加 `hover-class="ui-hover"`（`app.less` 定义 `.ui-hover{opacity:.72}` 或浅底），不给 `button` 叠动画 |
| UX-02 | 全项目 | P1 | 53 个 `<button>` 中 `loading="{{}}"` 仅 11 处、`disabled="{{}}"` 15 处；confirm/rectify/hazard/detail(打回)、training/form 等提交按钮只有 loading 或只有 disabled，部分两者都无（如 training/todos「重新提交」） | 提交中可重复点击（虽有 TS `submitting` 守卫，但按钮无可视禁用态，用户不知已点击） | 提交类按钮统一 `loading="{{submitting}}" disabled="{{submitting}}"`（保留原 TS 守卫与提交顺序，不改逻辑） |
| UX-03 | check、hazard/form、hazard/detail、confirm、rectify、training/form、onboard、inspect | P1 | 成功/失败反馈混用：多数提交中 `wx.showLoading({mask:true})`，提交完成 `hideLoading` 后立刻 `showToast` 或 `navigateTo(done)`；失败也用 `showToast icon:'none'` 2.6s 即消失，页面错误信息无持续展示 | 失败原因一闪而过；用户无法确认是网络失败还是业务失败 | 不改接口与提示时机；在失败时保留页面内错误区/在按钮上方用持续文字或重试入口（样板 B/D 落地，批量阶段推广） |
| UX-04 | hazard/form | P1 | 必填校验 `category/level/description` 用逐个 `wx.showToast` 提示（"请选择隐患类别"→"请选择隐患级别"→"请填写隐患描述"），字段旁无错误标记、页面不滚动定位到错误字段 | 长表单（3 屏）要滚回顶部逐字段找 | 在对应字段区加 `error` 行内提示（`required` 已有 `*`），校验顺序与规则不变（仍按原顺序返回第一个错误），保留 toast 作为补充或改为行内 + toast 兼顾 |
| UX-05 | rect/rectify、hazard/rectify、onboard、inspect | P1 | “必填照片”只有文案（“整改后照片（必填）”/“6 个拍照位缺一不可”），字段标题无统一 `*` 必填标识；onboard 6 个槽位缺一不可但无进度（已拍 n/6） | 用户不知道还差几张，提交时才被 toast 拦截 | 统一 `*` 必填标识；onboard 顶部补“已拍 n/6”计数（纯展示，数据来自已有 slots） |
| UX-06 | person、confirm、rectify、hazard/assign、training/inspect | P2 | 二次点击型按钮使用 `<text>`/`<view>` 小热区：confirm 拨号（padding 12/24 → 约 52rpx 高）、person「下级 ›」「选择」文字热区、hazard/todos `hz-action` 文字、me 菜单整行可点但无箭头热区 | 触控目标小于 44pt，现场戴手套或单手操作困难 | 统一最小触控高度 72–88rpx、可点区域扩到整行 |

## B. 表单体验

| 编号 | 页面 | 级别 | 现状与证据 | 影响 | 建议 |
|---|---|---|---|---|---|
| UX-07 | check、rectify、hazard/form、hazard/rectify、training/form、hazard/assign、password、login | P1 | 输入框样式不统一：`app.less .input`（高 88rpx、底 `#F7F9FC`、边框 `@border`）只被 password/hazard(form 的 loc-input/assign)/training/form 引用；check/rectify 的 picker 与 textarea 各自定义（高 88 vs 84、边框 `#e2e8f0` vs `@border`、圆角 14/16） | 同类表单在不同页观感不同 | 公共 `.input/.textarea/.pick` 提升为统一规范（高度 88rpx、圆角 16rpx、边框 `@border`、聚焦态），页面只保留差异部分 |
| UX-08 | check、rectify、hazard/form、hazard/assign、hazard/rectify、training/form、training/inspect | P2 | `textarea` 均无字数显示（hazard/form 描述有 `counter`，其余 12 处无）；无 `auto-height`，`min-height:160rpx` 固定 | 用户不知剩余字数，长文本滚动局促 | 可选加 counter（使用现有 `maxlength` 值，纯展示）；textarea 保持 `maxlength` 不变 |
| UX-09 | check（巡查结果 picker）、person（搜索框） | P2 | picker 触发区是 `.picker`（view 模拟），无右侧 `›` 视觉提示（check 的 picker 是纯文本块）；搜索框缺 `confirm-type="search"` | 用户识别不到可点选 | picker 触发区统一 `.pick` 样式带箭头；搜索框补 `confirm-type="search"`（不改变 `bindconfirm` 逻辑） |
| UX-10 | training/form、training/onboard、training/inspect、training/towns、training/admins、training/list | P2 | 月份切换栏为 `‹ [月份 picker] ›`，箭头为 `view` 72rpx 热区、无按压态；`pages/training/list` 的月份选择用 `.pick` 但无左右箭头（与其他页不一致） | 交互不一致 | 统一月份栏样式（保留原事件与 picker 行为） |
| UX-11 | 全项目 | P2 | 键盘处理：未设置 `cursor-spacing`、`adjust-position` 均用默认；底部固定栏不存在，所以无遮挡，但长表单页键盘弹起后提交按钮需滚到底 | 长表单滑到底提交略费劲 | 不新增固定底栏（避免改变既有文档流与遮挡风险）；为 textarea 增加 `cursor-spacing="20"`，页面底部安全区 padding |
| UX-12 | login、password | P2 | 密码输入错误提示为整段 `.err` 单行文本（在按钮上方），未指明哪个字段；password 页无“显示/隐藏密码”切换（login 有）；login 的“显示/隐藏”文字热区宽度仅约 52rpx | 输入错误时不易定位 | 错误信息靠近对应字段（login 手机号/密码分别提示；password 原密码/新密码/确认密码分字段提示，判断规则不变）；密码框统一 `showPwd` 切换并保证热区 ≥ 88rpx×88rpx |

## C. 图片体验

| 编号 | 页面 | 级别 | 现状与证据 | 影响 | 建议 |
|---|---|---|---|---|---|
| UX-13 | components/photo-grid（8 页 12 处） | P1 | 上传中只显示“…”+“上传中”，不显示“第 n/共 m 张”进度；失败仅 toast，不标示哪张失败、无重试入口；删除钮 40rpx 无按压态；添加区无按压态 | 弱网传 3 张要等很久且不知进度；失败只能整组重来 | 组件内补：上传进度文案（基于已有顺序上传循环计数）、失败缩略态 + “重试”按钮（重新调用同一 `uploadPhoto`）、删除/添加按压态；不改变 `change` 事件语义、照片数据结构（`{path,token}`）、最大张数与上传接口 |
| UX-14 | confirm | P2 | 现场照片只显示 `photos[0]`，且 `image` 无点击预览；与 `photo-grid`/详情页可预览不一致 | 现场照有多张时看不到其余；不能放大核对 | 展示全部照片缩略图（横向/网格）并支持 `wx.previewImage`（仅展示层，数据仍为 `photos`） |
| UX-15 | detail、hazard/detail、training/detail | P2 | 照片加载中是纯文案（“加载中…”/“照片加载中…”）；加载失败与“无照片”共用“照片暂不可用”，且无重试；`hazard/detail` 的 `photoLoading` 是两 scope 共用，一个完成即被置 false（另一区提前结束 loading 文案） | 弱网下误以为照片丢失；两区 loading 状态互相覆盖 | 分 scope 独立 loading 状态（只改 data 字段与展示，不改请求）；加载失败区提供“重新加载”按钮（重新调用既有 `loadPhotos`） |
| UX-16 | hazard/form、hazard/detail、training/detail | P2 | 图片区尺寸不一：detail 196rpx、hazard/detail 200rpx、training/detail 196rpx、hazard/form preview 208rpx、confirm 全宽 320rpx 高 | 视觉不统一 | 统一缩略图 204rpx 圆角 16rpx（或公共 `.ui-photo` 类） |

## D. 列表、状态与信息层次

| 编号 | 页面 | 级别 | 现状与证据 | 影响 | 建议 |
|---|---|---|---|---|---|
| UX-17 | records、stat、hazard/list、hazard/todos、hazard/review、training/list、training/towns、training/admins、vio、person、home、check、done、detail、hazard/detail、training/detail | P1 | 空态/失败态大多是纯文字 `.state`/`.empty`（例：records `state` 文案“本月暂无记录”“暂无记录”、失败“网络异常，请检查网络后重试”），**没有重试按钮/图标**；错误与空数据视觉同构（都是灰色 24rpx 文案） | 失败时用户不知道可重试，也不知道是没数据还是出错 | 统一三态：加载中（`loading-tip`）/失败（图标 + 原因 + “重试”按钮，调用原 `load`）/空（图标 + 空态标题 + 说明）；样板 B、C 迁移到公共类，批量复用 |
| UX-18 | records、stat、hazard/list、hazard/todos、hazard/review | P1 | 列表卡片里的 `.chip`/`.tag` 四套颜色（danger `#fee2e2/#b91c1c`、warn `#fef3c7/#b45309`、done `#dcfce7/#15803d`、normal `#e0f2fe/#0369a1`）与全局 `.tag-*` 不一致；**待处理（待整改）一律红色 danger**（`statusMeta()`/`tagType='warn'` 不统一：records 的待整改用 warn 橙，hazard/list 待整改用 danger 红且非逾期也用红） | 同一状态在不同页颜色不同；“待处理”红与“逾期/异常”红混淆 | 统一状态色映射：正常/完成=绿 `@success`、待处理=橙 `@warn`、处理中=蓝 `@primary`、异常/逾期=红 `@danger`、禁用=灰 `#94A3B8`；hazard 列表 `待整改` 改橙、`待整改 · 已逾期` 才红（仅展示类名变化，`statusMeta` 判断逻辑保持输出 text/type 的语义不变，只调整色值映射） |
| UX-19 | records、stat | P1 | 两个列表页样式各自复制一份（`.row/.item/.chip-*/.time/.title/.state`），且 records 的空/错误状态位于列表下方（`list` 始终渲染），表现为空白大块 + 底部小灰字；无“加载更多”的 loading 条（只有 `上拉加载更多`/`加载中…` 文案切换） | 观感割裂；加载更多不明确 | 样板 B 用公共列表类 + 明确的三态块 + 底部加载状态（“加载中…”/“上拉加载更多”/“没有更多了”）；不改任何查询参数与排序 |
| UX-20 | home | P1 | ① 首页 `home.ts` data 里有 `gpsText/gpsState/lat/lng`、`home.less` 有 `.gps/.dot/.gps-text` 样式，但 `home.wxml` **未渲染 GPS**（且 TS 未调用定位接口），为历史遗留未接线；② 4 张统计卡 `gcard` 宽度 `calc(50% - 8rpx)` 固定 2 列，经理/管理员角色 `showRectified` 为 true 时 3 张卡导致第 3 张独占一行留白；③ hero 渐变、gcard 阴影、`#b45309/#15803d/#0f172a` 均硬编码未用令牌；④ CTA 按钮 96rpx 尚可但无按压态；⑤ 无骨架/加载占位，首屏 `loaded=false` 时数字区显示 0，加载失败只显示底部一行灰字（`error` 点击整行重试，热区语义不明显） | 首页首屏信息层次弱、经理角色布局不齐、失败态不显眼 | 样板 A：① 保留现有统计卡数量与下钻逻辑（不改），改为 2×2 网格有 3 张时第 3 张跨列或保持 2 列右半留空统一（用 `ui-stat-grid` 规则处理 `showRectified` 组合）；② 加载用骨架样式（纯 CSS，不改数据）；③ 失败态卡片 + 明确“重新加载”按钮（调用既有 `refresh()`）；④ 待办列表层次、入口图标区（原生 `text` 字符/`icon` 不引入图片资源）、底部导航由原生 tabBar 控制不自定义；⑤ 不新增 GPS 功能（属业务功能，超出 UI/UX 专项，记录为遗留差异） |
| UX-21 | me | P2 | 顶部资料卡与首页 hero 风格接近但尺寸/圆角不同（me 36rpx padding、圆角 24；home 30rpx、24）；菜单行高 104rpx 行内无按压态；`profile-phone` 实为 `maskPhone(employee_code)`（若工号非 11 位手机号则原样显示工号） | 观感与首页不统一 | 批量阶段与首页 hero/token 对齐；菜单行加按压态 |
| UX-22 | training/home | P2 | 4 个统计卡（本月提交/待审核/已通过/未通过）在 320pt 窄屏极挤（44rpx 数字 + 22rpx 标签 4 列，每列约 70pt）；action 卡 30rpx 标题 + 24rpx 副标题信息密集但无分组标题；`unboardUntrained` 用红色 `-N人未培训` 拼在标题里 | 小屏可读性下降 | 批量阶段：4 卡改 2×2 或缩小数字 rpx（保持 4 项与点击行为不变）；不改文案与入口 |
| UX-23 | hazard/list、hazard/detail、hazard/todos、hazard/review、hazard/form、hazard/rectify、hazard/assign | P2 | 隐患模块整体用了 `@radius=24rpx`、`padding 26rpx`，与巡查链路（20rpx/24rpx）不一致；`hazard/todos` 的“待整改”卡片 statusType 始终 `danger`；`hazard/review` 待验收 `warn`、已闭环 `ok` | 模块间风格割裂 | 批量阶段统一 token 与状态色 |
| UX-24 | training/detail、hazard/detail | P1 | 详情页操作按钮位于文档流末尾（长页面需滚到底）：hazard/detail 的“验收通过/打回”在整页最底（前面 5 个卡片）；training/detail 的“通过/退回”在版本记录、照片、退回面板之后；无底部固定操作条 | 验收/审核人员要找按钮需长滚动 | 样板 C 与批量阶段：不改变按钮所在顺序与事件，仅增加“底部操作区”卡片化吸底样式（`position: sticky; bottom: calc(16rpx + env(safe-area-inset-bottom))` 的 `view` 包裹按钮，原生 CSS 无复杂 JS；不改变 DOM 中按钮逻辑归属与 `bindtap`） |
| UX-25 | stat、vio、person、hazard/list、training/towns 等 | P2 | 页面头（`.stat-head/.vio-head/.head/.list-head`）与卡片间距 16–24rpx 混用；`page` 背景同为 `#f5f7fa` 但 padding 偏 24rpx（< 建议 28rpx） | 留白不统一 | 统一 `page-body` 左右 28rpx |
| UX-26 | records、stat | P2 | `records` 分段 tab 高约 60rpx、`stat` 无分段；`filter-chip` 高约 52rpx 偏小；`training/list` chips 高约 58rpx；分段/chips 触控目标小于 72rpx | 戴手套/单手误触 | 统一分段/chips 最小高度 72rpx |

## E. 导航、弹窗与错误兜底

| 编号 | 页面 | 级别 | 现状与证据 | 影响 | 建议 |
|---|---|---|---|---|---|
| UX-27 | records、stat、home | P1 | `records.ts load()` 有 `if (this.data.loading) return`；`onShow` 每次触发 `load(true)`，若从详情返回时上一次请求未完成会被直接跳过；`onSwitchTab` 先 `setData({items:[]})` 再 `load(true)`，而 `load` 若被 guard 拦截则列表一直空 | 弱网快速切 tab 可能空白 | 不改请求顺序与参数；在 UI 层为“加载中”提供占位与状态，并在切 tab 时保持 `loading` 语义正确（仅在确实可优化且不改行为的范围内：样板 B 保持原逻辑，只增加视觉状态；风险项记录给审核） |
| UX-28 | detail、hazard/detail、training/detail | P1 | 加载失败态只有 `.empty` 文案（`err`），**无重试按钮**；detail 的 `load(id)` 可重入但无入口 | 网络抖动后只能返回重进 | 样板 C：错误态加“重试”按钮调用原 `load(id)`；批量复用 |
| UX-29 | 全项目 | P2 | 原生 `wx.showModal` 3 处（me 关于/退出、training/detail 通过、training/inspect 批量提交）文案/按钮颜色不统一（`confirmColor` 仅 me 退出用 `#E5484D`）；hazard/detail 打回、training 退回无二次确认（业务既有，不改） | 视觉不统一 | 保留原生 modal，统一 `confirmColor` 为品牌色（危险操作红） |
| UX-30 | 全局 | P2 | `app.json` `tabBar` 无 iconPath（仅文字），微信原生 tabBar 支持文字-only，但顶部图标缺失，视觉偏平；`borderStyle:'white'` 在浅灰背景上边界不可见 | 底部导航视觉层次弱 | 按任务书“底部导航视觉统一”：原生 tabBar 仅能通过 app.json 配置（不引入图片资源、不改图标），保留文字与已选色 `#1D4ED8`、未选 `#8A94A6`，把 `borderStyle` 保持 white；不改 AppID/路由/项数。**不改原生 tabBar 行为**，在规范文档说明理由 |
| UX-31 | 全项目 | P2 | `app.json` `window.backgroundColor:#F5F7FA` 与页面 `background:#f5f7fa` 一致（OK）；下拉刷新 `backgroundTextStyle:'dark'` 仅 home/stat 设置，records 未设（用全局 dark） | 一致 | 保持 |

## F. 屏幕适配与安全区

| 编号 | 页面 | 级别 | 现状与证据 | 影响 | 建议 |
|---|---|---|---|---|---|
| UX-32 | 全部非 tab 页（hazard/*、training/*、detail、rectify、confirm、done、noperm、vio、person、password 等） | P1 | **0 处**使用 `env(safe-area-inset-bottom)`；`.page-body` 底部 padding 固定 60rpx；底部提交/操作按钮（hazard/form、hazard/rectify、rectify、training/form、onboard、inspect、hazard/detail 等）贴近屏幕底部 | iPhone X 及以上机型底部 34pt 黑条区域遮挡/误触 | 在 `app.less` 的 `.page-body` 与批量页 `padding-bottom: calc(60rpx + env(safe-area-inset-bottom))`；样板页面（B/C/D）落地，并在 `env()` 外不写 `constant()`（基础库 2.32.3 / iOS 11.2+ 已支持 `env`，无需 `constant` 兼容） |
| UX-33 | 全部页面 | P2 | 页面均使用 rpx 弹性布局，无固定 px 宽度；未见横向溢出；但 `training/home` 4 列统计、`hazard/form` `cols-4` 选项在 320pt 宽度下可读性差 | 小屏拥挤 | 见 UX-22/UX-25 |
| UX-34 | 全部页面 | P2 | 没有任何页面读取 `wx.getWindowInfo()` / `getMenuButtonBoundingClientRect()`（只有未启用组件）；因全部使用系统原生导航栏，胶囊区不会遮挡页面内容 | 无阻断 | 无需新增；不建议为了“适配”而改为自定义导航栏 |
| UX-35 | login、password、hazard/form、training/form 等输入页 | P2 | 输入页未设置 `cursor-spacing`；长表单 textarea 位于卡片中部，键盘弹起默认 `adjust-position` 会推起页面，但底部按钮可能被遮住（hazard/form 位置卡片、training/form 补充信息） | 键盘遮挡提交按钮 | textarea 增加 `cursor-spacing="20"`；页面底部安全区 padding；不改 `adjust-position` 默认行为 |
| UX-36 | 图片预览（confirm、detail、photo-grid、hazard/detail、training/detail） | P2 | confirm 不能预览（见 UX-14）；`photo-grid.onPreview` 只传 `urls` 本地 path（已选中本地临时图），OK；详情页下载后 `previewImage` 正常 | 局部不一致 | 样板 C 与组件修复 |

## G. 其它记录（不属于本轮 UI 修改范围，仅登记）

| 编号 | 页面 | 现状 | 处理 |
|---|---|---|---|
| NOTE-01 | components/navigation-bar | 未使用组件（WeUI 风格），含 `wx.getSystemInfo`（已废弃 API）与内联 SVG | 本轮不启用、不修改、不删除；转交后续架构决策 |
| NOTE-02 | home | GPS 定位能力在 H5 有（`spec.md` 要求 home 调 `wx.getLocation`+regeo），小程序 TS 未实现，仅有余留字段与样式 | 属业务功能缺口，非 UI/UX 专项，**不在本轮新增**；仅登记 |
| NOTE-03 | utils/util.ts | `formatTime` 未被任何页面引用 | 死代码，不改动 |
| NOTE-04 | pages/hazard/form `onGeo()` | 仅 `wx.showToast('请手动填写位置')`，为原项目占位实现 | 属业务能力缺失，不新增定位能力；UI 上保持按钮与文案现状（可标注“手动填写”提示，不改逻辑） |
| NOTE-05 | records 本机待整改队列 | `pendingRectify` 存在本地存储，非服务端状态 | 本轮不改动存储口径与展示语义 |

## H. 样板覆盖矩阵（第二阶段要做的四类样板 → 解决的问题）

| 样板 | 页面 | 覆盖问题编号 |
|---|---|---|
| 样板 A 首页 | `pages/home/home` | UX-01、UX-02(CTA 保持)、UX-17、UX-20、UX-25、UX-32 |
| 样板 B 列表页 | `pages/records/records` | UX-01、UX-17、UX-18、UX-19、UX-25、UX-26、UX-32 |
| 样板 C 详情页 | `pages/detail/detail` | UX-01、UX-02、UX-15、UX-16、UX-17、UX-18、UX-24、UX-28、UX-32、UX-36 |
| 样板 D 表单页 | `pages/training/form/form` | UX-01、UX-02、UX-05、UX-07、UX-08、UX-10、UX-11、UX-13（photo-grid 组件）、UX-17、UX-26、UX-32、UX-35 |

> 批量阶段（第五阶段，待 ChatGPT 审核样板通过后）按同样模式覆盖剩余 26 页，并复用第二阶段规范与公共类。
