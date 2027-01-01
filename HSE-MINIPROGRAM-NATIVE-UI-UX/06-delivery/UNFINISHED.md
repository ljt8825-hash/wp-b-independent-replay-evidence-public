# 未完成事项（UNFINISHED / NEXT PHASES）

- 本轮范围：任务书第一~第三阶段（只读盘点 → 原生 UI 规范 → 四类样板改造 + 截图 + 改造说明），并完成静态不变量核验与保护核验。
- 第五阶段（批量改造剩余 26 页）与第六阶段（真机/多机型测试）**按任务书规定须等 ChatGPT 审核四类样板通过后再执行**，当前未开始。

## 1. 待审核通过后执行的批量改造（第五阶段）

| 优先级 | 页面 | 计划复用的规范/类 |
|---|---|---|
| P1 高频流程 | `check`、`vio`、`person`、`confirm`、`rectify`、`done`、`stat`、`me`、`login`、`password` | `.ui-page/.ui-card/.ui-btn*/.ui-tag*/.ui-state/.ui-pick/.ui-textarea/.ui-field` + `hover-class` + 提交按钮 `loading+disabled` |
| P1 隐患模块 | `hazard/list`、`hazard/form`、`hazard/detail`、`hazard/todos`、`hazard/rectify`、`hazard/review`、`hazard/assign` | 同上；另需按逾期字段区分“待整改橙 / 逾期红”（当前 hazard 列表非逾期待整改也用红） |
| P1 培训模块 | `training/home`、`onboard`、`todos`、`towns`、`admins`、`list`、`detail`、`inspect` | 同上；4 列统计窄屏改 2×2；`training/detail` 与 `hazard/detail` 验收按钮吸底 |
| P2 降级/结果 | `noperm` | `.ui-state` 统一空/降级态 |
| P2 全局收敛 | 旧 `.card/.btn/.input/.tag-*` 与新 `.ui-*` 并存策略、`@radius` 24rpx→20rpx 是否统一、`.page-body` 28rpx 边距统一 | 待审核方确认后执行，保留回滚点 |

## 2. 本轮明确 NOT_RUN（真机与真实环境）

| 项 | 状态 |
|---|---|
| Android / iOS 真机测试（键盘、图片上传、滚动、安全区、胶囊区） | NOT_RUN（`05-verification/DEVICE-TEST-RECORD.md`） |
| 微信开发者工具“真机调试 / 预览” | NOT_RUN |
| 真实后端账号登录与全流程回归 | NOT_RUN（截图为运行时 mock） |
| 320pt 窄屏、键盘弹起遮挡实测 | NOT_RUN |
| `photo-grid` 真实文件上传与失败重试实测 | NOT_RUN（仅静态/代码路径核验） |

## 3. 已登记但不属于本轮 UI 专项（未做，需业务确认）

| 编号 | 事项 | 原因 |
|---|---|---|
| NOTE-01 | `components/navigation-bar` 为未启用的 WeUI 风格组件（含 `wx.getSystemInfo` 已废弃 API） | 任务书禁止修改原生导航栏/胶囊行为；是否删除待架构决策 |
| NOTE-02 | 首页 GPS 定位展示未接线（H5 有、小程序 TS 未调用 `wx.getLocation/regeo`） | 属业务功能缺口，UI 专项不新增功能 |
| NOTE-04 | `hazard/form` 的“定位”按钮 `onGeo()` 仅 toast 占位 | 同上 |
| NOTE-03 | `utils/util.ts` 的 `formatTime` 未被引用 | 死代码，未删 |
| UX-27 | `records.onSwitchTab` 在 loading 中切 tab 请求被 `if (loading) return` 拦截 | 原项目既有加载逻辑，未改，建议业务确认后专项修复 |
| 待确认 | 列表筛选 chip 高度 64rpx（<88rpx 建议值）、`training/form` 卡片内 `seg` 84rpx | 可在批量阶段按真机手感统一调整 |

## 4. 交付侧未完成

- 代码分支仅存在于本地独立 Git 仓库（`G:\hse-dashboard\.worktrees\miniprogram-1-native-uiux`，分支 `feature/hse-miniprogram-native-ui-ux`）；原始目录不是 Git 仓库，未配置远端，**未推送代码**（避免向 `HSE` 等无关仓库写入，且未获推送授权）。
- 证据目录已上传至 GitHub 公开仓库并在上传后逐文件回读核验，结果见根目录 `REMOTE_VERIFY.json`。
- 生产环境：**未部署、未修改生产数据库、未修改后端、未改 AppID/认证逻辑**。
