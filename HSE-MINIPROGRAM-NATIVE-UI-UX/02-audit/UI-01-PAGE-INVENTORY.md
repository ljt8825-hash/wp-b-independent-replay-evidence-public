# UI-01 页面盘点清单（PAGE INVENTORY）

- 项目：昼巡日课本 微信小程序（原生 TS + Less + WXML）
- 原始目录：`D:\WeChatProjects\miniprogram-1`（只读；本轮未做任何修改）
- 扫描时间：2027-01-01
- 扫描口径：`app.json` pages 注册表 + 全量文件扫描（157 个文件 / 1,329,792 字节）+ `05-verification/tools/scan-pages.cjs` 结构化统计（见 `05-verification/PAGE-SCAN.json`）
- 基础库：`2.32.3`；AppID：`wx95fb0d2562b4e5a3`（未改动）；编译插件：`typescript` + `less`（`lessSetting.commonUseFilePath = app.less`）

## 0. 总览

| 指标 | 数值 |
|---|---|
| `app.json` 注册页面数 | **30**（与任务书“约 30 个页面”一致） |
| 页面四件套文件（.ts/.wxml/.less/.json） | 30 × 4 = 120 |
| 自定义组件 | 2 个（`components/photo-grid`，`components/navigation-bar`） |
| 工具模块（utils） | 8 个（api / request / session / config / format / checkDraft / pendingRectify / util） |
| 页面内共享模块 | `pages/training/training-util.ts` |
| WXML 总行数 | 1,872 |
| Less 总行数 | 3,154 |
| TS 总行数（页面） | 4,664 |
| tabBar | 4 项：首页 / 巡查 / 台账 / 我的（仅文字，无 iconPath） |
| 页面 WXML 使用到的原生标签 | view(760) / text(286) / button(53) / block(43) / textarea(13) / input(12) / picker(11) / image(7) / scroll-view(3) / photo-grid(12，自定义) |
| 页面调用的后端接口 | 33 个 `/api/mobile/*` 路径（见 §3） |

> 说明：`components/navigation-bar`（WeUI 风格自定义导航栏）**未被任何页面引用**（`usingComponents` 扫描结果为空），属于历史遗留未启用组件。

## 1. 页面总表

角色口径：
- **员工**：`role` 非 公司管理/经理/管理员 的普通账号（crew）；
- **经理**：`role = 经理`（乡镇作业中心主管）；
- **管理员**：`role = 管理员`（乡镇作业中心，可上报）；
- **公司管理**：`role = 公司管理`（公司管理级，可派发/转派）；
- **安环**：`department = 安环管理部`（隐患排查入口、隐患全流程、培训审核门：安环 + 管理员/公司管理）。

| # | 路由 | 标题 | 类型 | 入口 | 角色可见范围 | 主要功能 | 关键元素（按钮/表单/列表/图片/弹窗） | 主要接口 |
|---|---|---|---|---|---|---|---|---|
| 1 | `pages/home/home` | 昼巡日课本 | 首页（tab，可下拉刷新） | tabBar / 登录后 `switchTab` | 全部登录用户 | 身份卡、4 统计卡下钻、待办提醒、隐患入口、培训入口、测试账号提示 | 1 button（开始网格巡查）、9 bindtap 区、2 组列表（待办/入口卡）、4 统计卡、无弹窗 | `/summary`、`/inbox` |
| 2 | `pages/check/check` | 巡查上报 | 流程入口（tab） | tabBar | 全部登录用户（meta 决定能否巡查）；经理/公司管理多“派发记录”入口 | 两步巡查：现场拍照（可跳过）→ 三违判定（是三违进选人 / 不是三违填结果） | 2 button（下一步、提交巡查）、1 picker（巡查结果）、1 textarea、photo-grid、1 弹窗式选择卡 | `/patrol/meta`、`/summary`、`/patrol/submit` |
| 3 | `pages/records/records` | 巡查台账 | 列表页（tab，可下拉刷新+触底） | tabBar / 首页待办 / 我的 / 完成页 | 全部；分段按角色：我的检查(全) / 派发(经理、公司管理) / 我的整改(全) / 我的复查(全) / 下属检查(经理、公司管理) | 五段台账、本月/全部筛选、分页 20、本机待整改队列 | scroll-view 分段、2 filter chip、列表卡、无 button（整卡点击） | `/patrol/records`、`/dispatched`、`/inbox` |
| 4 | `pages/me/me` | 我的 | 个人中心（tab） | tabBar | 全部登录用户 | 身份信息、我的整改/我的复查/下属检查/派给我的隐患入口、改密、关于、退出 | 7 bindtap、2 组 menu 列表、showModal（关于/退出） | `/me`、`/inbox` |
| 5 | `pages/login/login` | 登录 | 表单页 | 冷启动 / 401 `reLaunch` / 退出 | 未登录 | 手机号+密码登录、显示/隐藏密码、错误提示、初始密码说明 | 1 button（登录，loading+disabled）、2 input、1 toggle | `/auth/login` |
| 6 | `pages/password/password` | 修改密码 | 表单页 | 我的→修改密码；首登 `force=1` | 全部登录用户 | 原密码/新密码/确认新密码、强制改密提示 | 1 button（确认修改，loading+disabled）、3 input | `/auth/password` |
| 7 | `pages/detail/detail` | 记录详情 | 详情页 | 台账/统计下钻列表项 | 有权限查看该记录者（后端控制） | 状态标签+时间、基本信息、三违信息、问题描述、现场照片（下载后预览）、整改待办、整改后照片、补拍整改照片、继续整改 | 2 button（上传整改照片 loading、继续整改）、photo-grid、图片预览 | `/patrol/records?id=`、`/patrol/attach` |
| 8 | `pages/stat/stat` | 明细 | 列表页（可下拉刷新+触底） | 首页 4 统计卡 | 全部登录用户 | 按 `drill`（month_post/month_dispatch/pending/rectified/closed）渲染明细 | 列表行、5 种状态文案、无 button | `/patrol/records`、`/dispatched`、`/inbox` |
| 9 | `pages/vio/vio` | 选择三违行为 | 选择页 | 巡查第 2 步“是三违” | 巡查流程内用户 | 渲染服务端 `violation_types` 宫格，选中后按角色进 person（crew/admin/co） | 宫格 item（min-height 108rpx）、loading/error(点击重试) | `/patrol/meta` |
| 10 | `pages/person/person` | 选择人员 | 选择页 | vio 页选中后 | 巡查流程内用户；mode=crew/admin/co | 人员搜索（姓名/工号）、责任单位→人员、逐级下级、选中回填草稿 | 1 input + 搜索、多组列表行、下级/选择双热区、返回链接 | `/org/subordinates`、`/roster?q=&limit=50` |
| 11 | `pages/confirm/confirm` | 确认人员 | 确认页 | person 选中后 | 巡查流程内用户 | 三违行为+人员信息确认、拨号、现场照片回显、现在整改/稍后整改 | 2 button（primary/ghost，均 loading）、1 小按钮（拨号）、1 image | `/patrol/submit` |
| 12 | `pages/rectify/rectify` | 整改 | 表单页 | confirm“现在整改” / 台账“我的整改” / 详情“继续整改” | 整改责任人；经理/公司管理多“转派”区 | 整改后照片(必填 ≤3)、整改说明、转派给本作业中心人员、提交整改 | 1 button（提交整改 loading）、photo-grid、textarea、可折叠转派列表 | `/patrol/attach` 或 `/assign/complete`、`/org/subordinates`、`/assign` |
| 13 | `pages/done/done` | 完成 | 结果页 | 各提交成功后 redirectTo/navigateTo | 流程内用户 | 成功徽标、标题、记录号、稍后整改提示、返回首页/查看台账 | 2 button（primary/ghost） | 无 |
| 14 | `pages/noperm/noperm` | 无权限 | 降级页 | 业务页降级（预留，未见 `navigateTo` 调用） | 被降级用户 | 无权限说明、返回首页、退出登录 | 2 button | 无 |
| 15 | `pages/hazard/list/list` | 隐患排查 | 列表页（可下拉刷新） | 首页“隐患排查”（仅安环） | 安环管理部（接口 403 兜底） | 登记入口、待验收/派给我的入口、我登记的/全部隐患分段、隐患卡片列表 | 3 button、2 seg（内联样式）、列表卡、行内 tag | `/hazard/list`、`/hazard/list?scope=all` |
| 16 | `pages/hazard/form/form` | 登记隐患 | 多步表单页 | 隐患列表“登记隐患” | 安环管理部 | ①拍照(≤3) ②核对照片+AI 识图回填 ③表单：类别/级别/描述/依据/建议/三违/重大/风险/位置+定位/现场照片/完成登记 | 8 button、15 bindtap、3 textarea、1 input、photo-grid、opt-grid 选择组、字数 counter | `/hazard/ai-fill`、`/hazard/submit` |
| 17 | `pages/hazard/detail/detail` | 隐患详情 | 详情页 | 隐患列表/待办/验收列表 | 安环管理部（接口 403 兜底） | 状态链（待整改→待验收→已闭环）、基本信息 kv、描述、AI 识别结果、现场照片、整改进展（含整改后照片）、指派/去整改/验收通过/打回 | 5 button、3 disabled、textarea（打回原因）、图片预览、内联展开“打回”卡 | `/hazard/detail`、`/hazard/review` |
| 18 | `pages/hazard/assign/assign` | 指派整改 | 表单页 | 隐患详情“指派整改” | 安环管理部 | 待指派隐患摘要、整改人搜索选择（300ms 防抖）、整改期限（picker date，默认+7天）、备注、确认指派 | 1 button（确认指派 loading+disabled）、1 input、1 picker、1 textarea、候选列表 | `/hazard/detail`、`/hazard/assignable`、`/hazard/assign` |
| 19 | `pages/hazard/todos/todos` | 派给我的隐患 | 列表页（可下拉刷新） | 隐患列表“派给我的” / 我的“派给我的隐患” | 安环管理部 | 待整改(n)/已提交待验收(n) 分段、卡片列表、点击进整改或详情 | 2 seg、列表卡、无 button | `/hazard/todos` |
| 20 | `pages/hazard/rectify/rectify` | 提交整改 | 表单页 | 待办列表“去提交整改” | 安环管理部 | 隐患摘要、整改后照片(必填≤3)、整改说明、提交整改 | 1 button（loading+disabled）、photo-grid、textarea | `/hazard/detail`、`/hazard/rectify` |
| 21 | `pages/hazard/review/review` | 隐患验收 | 列表页（可下拉刷新） | 隐患列表“待验收” | 安环管理部 | 待验收(n)/已闭环(n) 分段、卡片列表、进详情验收 | 2 seg、列表卡 | `/hazard/list?scope=all` |
| 22 | `pages/training/home/home` | 安全培训 | 角色首页 | 首页培训入口 | 审核门=安环+管理员/公司管理；提交门=经理/管理员且部门可解析乡镇/作业中心；其余 forbidden | 月份切换、审核态（待审/已通过/未通过统计+5 入口+审核口径）/提交态（4 统计+入口+进度+未完成提醒） | 1 button（重试）、20 bindtap、1 picker（月份） | `/training/summary`、`/training/todos` |
| 23 | `pages/training/form/form` | 日常培训上报 | 表单页 | 培训首页“日常培训上报” / 退回待办重传 | 提交门用户（经理/管理员，非审核员） | 月份切换（重传锁定）、日常培训/周例会两类、状态 seg（已上传/本月无此类培训/本周未开例会）、日期 picker、周次 picker、多组 photo-grid、补充信息 | 3 button、9 bindtap、3 picker、3 textarea、3 input、4 photo-grid、3 disabled | `/training/detail`（重传）、`/training/submit` |
| 24 | `pages/training/onboard/onboard` | 新员工入职培训 | 列表+表单页 | 培训首页“新员工入职培训” / 退回待办重传 | 提交门用户 | 本月新员工名单（已提交态）、员工信息卡、6 个固定拍照位（各 1 张）、提交入职培训 | 2 button、4 bindtap、1 picker、6 photo-grid、2 disabled | `/training/onboard/candidates`、`/training/detail`、`/training/onboard/submit` |
| 25 | `pages/training/towns/towns` | 待审核乡镇 | 列表页 | 培训首页“待审核乡镇” | 仅审核门 | 月份切换、3 汇总卡、查看全部待审核、乡镇待审列表 | 1 button（重试）、1 picker、列表卡 | `/training/summary` |
| 26 | `pages/training/admins/admins` | 待审核管理员 | 列表页 | 培训首页“待审核管理员” | 仅审核门 | 按提交人分组的待审核记录列表 | 1 button（重试）、1 picker、分组列表 | `/training/list?status=待审核` |
| 27 | `pages/training/list/list` | 培训记录 | 列表页 | 培训首页各入口/统计卡/乡镇/管理员 | 审核门与提交门均可 | 月份切换、单位筛选（audit）、状态 chips、类别 chips、分组记录列表 | 1 button（重试）、1 picker、1 input、2 scroll-view chips、分组列表 | `/training/list` |
| 28 | `pages/training/detail/detail` | 培训详情 | 详情页 | 培训列表/待办/管理员列表 | 审核门与提交门均可（动作按钮由接口返回 canReview/canReapprove/canResubmit 控制） | 记录信息 kv、退回原因、照片分区预览、版本记录、退回面板、审核/重传动作 | 7 button、3 disabled、1 textarea、多图预览、showModal | `/training/detail`、`/training/review` |
| 29 | `pages/training/todos/todos` | 退回待办 | 列表页 | 培训首页“退回待办” | 提交门（审核门进入为空态提示） | 日常培训/入职培训退回卡片、重新提交 | 3 button、2 列表分组 | `/training/todos` |
| 30 | `pages/training/inspect/inspect` | 三检表上报 | 列表+表单页 | 培训首页“三检表上报” / 退回待办重传 | 仅经理（isManager） | 月份切换、驾驶员名单概览、逐人状态卡（已通过/待审核锁定、未通过/未上报可填）、状态 seg、两组 photo-grid、批量提交 | 2 button、4 bindtap、1 picker、多 photo-grid、textarea | `/training/inspect/candidates`、`/training/submit`（逐人循环） |

## 2. 页面分组与业务流程归属

| 流程 | 页面 |
|---|---|
| 登录与会话 | login → password(force=1) → home；401 由 `utils/request.ts` 统一 `reLaunch` 到 login |
| 首页统计 | home → stat（4 卡下钻）→ detail |
| 巡查上报（非三违） | check(step1 拍照) → check(step2 不是三违) → patrol/submit → done |
| 巡查上报（三违） | check → vio → person → confirm →（现在整改）rectify → done ／（稍后整改）done＋本机待整改队列 → records(我的整改) → rectify |
| 台账与详情 | records（5 段）→ detail（图片预览、补拍、继续整改） |
| 隐患排查（安环） | hazard/list → hazard/form → hazard/detail → hazard/assign → hazard/todos → hazard/rectify → hazard/detail(验收通过/打回) → hazard/review |
| 安全培训（提交门） | training/home → training/form ／ onboard ／ inspect ／ todos → training/detail(重传) |
| 安全培训（审核门） | training/home → training/towns ／ admins ／ todos ／ inspect(列表) ／ list → training/detail(通过/退回/改为通过) |
| 个人与降级 | me（改密/关于/退出）、noperm |

## 3. 页面引用的后端接口（只读复用，本轮不改）

`/api/mobile/auth/login`、`/api/mobile/auth/password`、`/api/mobile/me`、`/api/mobile/summary`、`/api/mobile/inbox`、`/api/mobile/dispatched`、`/api/mobile/org/subordinates`、`/api/mobile/roster`、`/api/mobile/patrol/meta`、`/api/mobile/patrol/submit`、`/api/mobile/patrol/records`、`/api/mobile/patrol/attach`、`/api/mobile/assign`、`/api/mobile/assign/complete`、`/api/mobile/upload`、`/api/mobile/photo`（+ 上传/下载由 `utils/request.ts` 统一；`/api/mobile/geo/regeo`、`/api/mobile/org/towns`、`/api/mobile/org/teams` 仅在 spec 中出现，当前页面未调用）、`/api/mobile/hazard/list`、`/api/mobile/hazard/detail`、`/api/mobile/hazard/assignable`、`/api/mobile/hazard/assign`、`/api/mobile/hazard/todos`、`/api/mobile/hazard/rectify`、`/api/mobile/hazard/review`、`/api/mobile/hazard/submit`、`/api/mobile/hazard/ai-fill`、`/api/mobile/training/summary`、`/api/mobile/training/todos`、`/api/mobile/training/list`、`/api/mobile/training/detail`、`/api/mobile/training/submit`、`/api/mobile/training/review`、`/api/mobile/training/onboard/candidates`、`/api/mobile/training/onboard/submit`、`/api/mobile/training/inspect/candidates`。

## 4. 页面级导航关系（`url:` 字面量扫描）

- home → `/pages/stat/stat?drill=`、`/pages/check/check`（switchTab）、`/pages/hazard/list/list`、`/pages/training/home/home`、`/pages/records/records`（switchTab）
- check → `/pages/vio/vio`、`/pages/done/done`、`/pages/records/records`（switchTab）
- vio → `/pages/person/person?mode=`
- person → `/pages/confirm/confirm`
- confirm → `/pages/done/done`、`/pages/rectify/rectify`
- rectify → `/pages/done/done`
- records → `/pages/rectify/rectify`、`/pages/detail/detail?id=`
- detail → `/pages/rectify/rectify`
- stat → `/pages/detail/detail?id=`
- done → `/pages/home/home`、`/pages/records/records`（switchTab）
- me → `/pages/password/password`、`/pages/hazard/todos/todos`、`/pages/records/records`（switchTab）
- hazard/list → `/pages/hazard/form/form`、`/pages/hazard/review/review`、`/pages/hazard/todos/todos`、`/pages/hazard/detail/detail?id=`
- hazard/detail → `/pages/hazard/assign/assign`、`/pages/hazard/rectify/rectify`、`/pages/hazard/detail/detail`（redirectTo 兜底）
- hazard/todos → `/pages/hazard/rectify/rectify`、`/pages/hazard/detail/detail`
- hazard/review → `/pages/hazard/detail/detail`
- hazard/form、hazard/rectify → `/pages/done/done`
- training/home → `/pages/training/form/form`、`onboard/onboard`、`todos/todos`、`towns/towns`、`admins/admins`、`inspect/inspect`、`list/list`
- training/list → `/pages/training/detail/detail`
- training/detail → `/pages/training/onboard/onboard`、`inspect/inspect`、`form/form`
- training/todos → `/pages/training/detail/detail`、`onboard/onboard`、`inspect/inspect`、`form/form`
- training/towns、training/admins → `/pages/training/list/list`、`/pages/training/detail/detail`
- password → `/pages/home/home`（switchTab）
- noperm → `/pages/home/home`（switchTab）、`/pages/login/login`（reLaunch）

## 5. 页面文件规模（行数，来自 PAGE-SCAN.json）

| 页面 | wxml | less | ts | 页面 | wxml | less | ts |
|---|---|---|---|---|---|---|---|
| home/home | 70 | 214 | 158 | hazard/todos/todos | 38 | 71 | 122 |
| check/check | 65 | 192 | 167 | hazard/rectify/rectify | 39 | 27 | 91 |
| records/records | 40 | 119 | 223 | hazard/review/review | 33 | 77 | 111 |
| me/me | 60 | 92 | 128 | training/home/home | 177 | 210 | 240 |
| login/login | 45 | 99 | 85 | training/form/form | 115 | 110 | 406 |
| password/password | 23 | 34 | 79 | training/onboard/onboard | 89 | 111 | 238 |
| detail/detail | 76 | 54 | 154 | training/towns/towns | 63 | 126 | 126 |
| stat/stat | 24 | 93 | 160 | training/admins/admins | 55 | 101 | 142 |
| vio/vio | 20 | 58 | 44 | training/list/list | 63 | 171 | 211 |
| person/person | 67 | 125 | 213 | training/detail/detail | 135 | 126 | 255 |
| confirm/confirm | 29 | 111 | 114 | training/todos/todos | 49 | 68 | 113 |
| rectify/rectify | 38 | 106 | 148 | training/inspect/inspect | 86 | 148 | 237 |
| done/done | 10 | 70 | 25 | hazard/list/list | 41 | 93 | 125 |
| noperm/noperm | 8 | 60 | 23 | hazard/form/form | 160 | 101 | 207 |
| hazard/detail/detail | 102 | 118 | 169 | hazard/assign/assign | 52 | 69 | 150 |

## 6. 页面状态与刷新能力

| 能力 | 页面 |
|---|---|
| `enablePullDownRefresh` | home、records、stat、hazard/list、hazard/todos、hazard/review（6 页） |
| `onReachBottom` 分页 | records、stat（2 页） |
| 无任何加载/失败/空态分支 | login、password、done、noperm、confirm（业务上可接受）；其余 25 页均有 `loading/error/empty` 文案分支（多为纯文本 `.state`/`.empty`） |

## 7. 只读盘点结论

1. 实际注册页面 **30 个**，页面路由、tabBar、导航方式、接口调用、角色判断逻辑均已记录，**盘点阶段未修改任何原始文件**（原始目录 SHA256 见 `01-baseline/`）。
2. 项目为纯原生实现：WXML 仅使用 9 种原生标签 + 2 个自定义组件，无第三方 UI 库、无 npm 运行时依赖（`package.json` 仅 devDependencies `miniprogram-api-typings`）。
3. `components/navigation-bar` 为历史遗留未使用组件，本轮不启用、不修改其行为（不触碰微信原生导航栏与胶囊区域）。
4. 页面存在大量“每页各自一套 less”的重复样式（`.card`/`.label`/`.btn-primary`/`.chip`/`.tag-*` 等重复定义 20+ 处），是第四阶段统一视觉需要收敛的主要对象。
