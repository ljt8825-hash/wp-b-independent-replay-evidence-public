# 业务流程、权限与状态流转未改变核验（BUSINESS FLOW UNCHANGED VERIFY）

- 核验方式：`verify-invariants.cjs`（`05-verification/INVARIANTS-VERIFY.md`，49 PASS / 0 FAIL）+ `git diff main..HEAD` 人工复核（`logs/GIT-DIFF-TS.patch`、`logs/GIT-DIFF-WXML.patch`）。
- 结论：**PASS — 页面路由、跳转参数、角色权限判断、业务状态流转、提交顺序全部保持原样。**

## 1. 路由与页面注册

| 项 | 结果 |
|---|---|
| `app.json` pages 30 条路由 | 未改（逐字节一致） |
| `app.json` tabBar（首页/巡查/台账/我的）、window（导航栏蓝色/白字） | 未改 |
| `app.ts` 全局逻辑 | 未改 |
| 所有 `wx.navigateTo / switchTab / redirectTo / reLaunch` 调用与 `url` 参数（含 `rid/src/from/role/mode/tab/id` 等 query） | 未改（TS 方法体未触碰） |
| 页面 `json`（标题、`enablePullDownRefresh`、`usingComponents`） | 未改 |

## 2. 角色权限（全部判定代码未改）

| 判定 | 位置 | 状态 |
|---|---|---|
| 登录态 / 401 重定向 | `utils/session.ts`、`utils/request.ts` | 未改 |
| 首页 `isHazard`（安环管理部）、`trainingEnabled`、`trainingTitle`、`showRectified` | `pages/home/home.ts`（未改）；WXML 中 `wx:if` 绑定名与原来一致 | 未改 |
| 培训审核门/提交门 `isAuditor / isSubmitter / isManager / townOf` | `pages/training/training-util.ts`（未改）；`form.ts` 未改 | 未改 |
| 培训表单无权限展示 | 仍 `wx:elif="{{forbidden}}"`，文案未改 | 未改 |
| 记录详情 `canContinue`（接收人=本人且未完成）、`canAttach`（三违且无整改后照片） | `detail.ts` 计算逻辑未改；WXML 条件 `record && canContinue`、`canAttach` 保留 | 未改 |
| 台账 tab 按角色生成（经理/公司管理多“派发/下属检查”） | `records.ts onShow` 未改 | 未改 |
| 隐患/培训/其他 26 页权限 | 页面文件逐字节一致 | 未改 |

## 3. 业务状态与流转

- 状态文案与状态值（待整改/已完成、待审核/已通过/未通过、已上传/本月无此类培训/本周未开例会）均未改；仅**展示色**统一（三违红、现场正常绿、待整改橙、普通巡查蓝）。
- 状态变更全部由服务端接口驱动（`/patrol/attach`、`/training/submit`、`/hazard/*` 等），本轮未新增/修改任何提交调用。
- 提交顺序与防重守卫：`submitting/attaching/uploading` 守卫逻辑保留；按钮新增 `loading` 仅与既有布尔同步，不改变调用次数与顺序。
- 跳转链路：`home → check/records/stat/hazard/training`、`detail → rectify`、`records → detail|rectify`、`training/form` 等均未变（见 `UI-01-PAGE-INVENTORY.md` §4 与基线 diff 对比）。

## 4. 数据范围与排序

- `records`：当前 tab 决定 loader（`/patrol/records`、`/dispatched`、`/inbox`+本机待整改队列）、`monthMode` 过滤参数、`offset=items.length`、`limit=20`、`hasMore` 赋值全部未改。
- `stat`、`check`、`vio`、`person`、`hazard/*` 等其他页面未改。

## 5. 未改变但已登记的原项目既有问题（未擅自修复）

| 编号 | 说明 |
|---|---|
| UX-27 | `records.onSwitchTab` 在 `loading=true` 时的请求会被原 `if (loading) return` 拦下，属既有逻辑，本轮未改；新 UI 下表现为短暂空态后恢复，不涉及数据错误 |
| NOTE-02 | 首页 `gpsText/gpsState` 字段与样式为遗留未接线（TS 从未调用定位），属业务功能缺口，未在 UI 专项中新增 |
| NOTE-04 | `hazard/form` 的 `onGeo()` 仅 toast 提示手动填写，为原占位实现，未改 |
