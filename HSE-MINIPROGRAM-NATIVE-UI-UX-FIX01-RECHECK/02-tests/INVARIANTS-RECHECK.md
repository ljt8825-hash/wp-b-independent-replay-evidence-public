# 不变量核验（基线 vs 特性分支）

- baseline: G:\hse-dashboard\.worktrees\miniprogram-1-baseline
- feature : G:\hse-dashboard\.worktrees\miniprogram-1-native-uiux

## 1. 文件集合
- [PASS] 无新增文件
- [PASS] 无删除文件
- 修改文件数: 14
  - `miniprogram/app.less`
  - `miniprogram/components/photo-grid/photo-grid.less`
  - `miniprogram/components/photo-grid/photo-grid.ts`
  - `miniprogram/components/photo-grid/photo-grid.wxml`
  - `miniprogram/pages/detail/detail.less`
  - `miniprogram/pages/detail/detail.ts`
  - `miniprogram/pages/detail/detail.wxml`
  - `miniprogram/pages/home/home.less`
  - `miniprogram/pages/home/home.wxml`
  - `miniprogram/pages/records/records.less`
  - `miniprogram/pages/records/records.ts`
  - `miniprogram/pages/records/records.wxml`
  - `miniprogram/pages/training/form/form.less`
  - `miniprogram/pages/training/form/form.wxml`

## 2. 配置与路由
- [PASS] 未改动 miniprogram/app.json
- [PASS] 未改动 miniprogram/app.ts
- [PASS] 未改动 project.config.json
- [PASS] 未改动 project.private.config.json
- [PASS] 未改动 miniprogram/sitemap.json
- [PASS] 未改动 tsconfig.json
- [PASS] 未改动 package.json
- [PASS] app.json pages 路由数量一致 (30)
- [PASS] tabBar 配置一致
- [PASS] window 配置一致
- [PASS] AppID 未替换 (wx95fb0d2562b4e5a3)

## 3. 业务与工具模块
- [PASS] 未改动 miniprogram/pages/training/training-util.ts
- [PASS] 未改动 miniprogram/utils/api.ts
- [PASS] 未改动 miniprogram/utils/checkDraft.ts
- [PASS] 未改动 miniprogram/utils/config.ts
- [PASS] 未改动 miniprogram/utils/format.ts
- [PASS] 未改动 miniprogram/utils/pendingRectify.ts
- [PASS] 未改动 miniprogram/utils/request.ts
- [PASS] 未改动 miniprogram/utils/session.ts
- [PASS] 未改动 miniprogram/utils/util.ts
- [PASS] 其余 26 个页面文件全部未改动（111 个文件逐字节一致）
- [PASS] navigation-bar 组件未改动

## 4. 接口调用（/api/mobile/*）
- [PASS] 全项目接口路径集合完全一致
- [PASS] 接口路径未变: miniprogram/components/photo-grid/photo-grid.ts — base=[] feat=[]
- [PASS] request 调用未变: miniprogram/components/photo-grid/photo-grid.ts
- [PASS] 接口路径未变: miniprogram/pages/detail/detail.ts — base=["/api/mobile/patrol/attach","/api/mobile/patrol/records"] feat=["/api/mobile/patrol/attach","/api/mobile/patrol/records"]
- [PASS] request 调用未变: miniprogram/pages/detail/detail.ts
- [PASS] 接口路径未变: miniprogram/pages/records/records.ts — base=["/api/mobile/dispatched","/api/mobile/inbox","/api/mobile/patrol/records"] feat=["/api/mobile/dispatched","/api/mobile/inbox","/api/mobile/patrol/records"]
- [PASS] request 调用未变: miniprogram/pages/records/records.ts

## 5. 事件绑定（WXML）
- [PASS] 事件处理函数全部保留: miniprogram/components/photo-grid/photo-grid.wxml — 新增=onRemovePending,retryItem
- [PASS] 事件处理函数全部保留: miniprogram/pages/detail/detail.wxml — 新增=onRetry,retryAfter,retryScene
- [PASS] 事件处理函数全部保留: miniprogram/pages/home/home.wxml — 新增=无
- [PASS] 事件处理函数全部保留: miniprogram/pages/records/records.wxml — 新增=onRetry
- [PASS] 事件处理函数全部保留: miniprogram/pages/training/form/form.wxml — 新增=无
- [PASS] 事件处理函数在 TS 均有定义: miniprogram/components/photo-grid/photo-grid.wxml
- [PASS] 事件处理函数在 TS 均有定义: miniprogram/pages/detail/detail.wxml
- [PASS] 事件处理函数在 TS 均有定义: miniprogram/pages/home/home.wxml
- [PASS] 事件处理函数在 TS 均有定义: miniprogram/pages/records/records.wxml
- [PASS] 事件处理函数在 TS 均有定义: miniprogram/pages/training/form/form.wxml

## 6. 数据字段（WXML 引用 vs TS data）
- [PASS] WXML 字段均可在 TS 中找到: miniprogram/components/photo-grid/photo-grid.wxml
- [PASS] WXML 字段均可在 TS 中找到: miniprogram/pages/detail/detail.wxml
- [PASS] WXML 字段均可在 TS 中找到: miniprogram/pages/home/home.wxml
- [PASS] WXML 字段均可在 TS 中找到: miniprogram/pages/records/records.wxml
- [PASS] WXML 字段均可在 TS 中找到: miniprogram/pages/training/form/form.wxml

## 7. 第三方 UI 依赖 / npm
- [PASS] package.json dependencies 仍为空
- [PASS] 未出现 node_modules（项目内）
- [PASS] usingComponents 仍仅 photo-grid

## 8. TS 改动文件
- `miniprogram/components/photo-grid/photo-grid.ts`（仅新增 UI 状态字段/重试入口，见 SAMPLE-REDESIGN 说明）
- `miniprogram/pages/detail/detail.ts`（仅新增 UI 状态字段/重试入口，见 SAMPLE-REDESIGN 说明）
- `miniprogram/pages/records/records.ts`（仅新增 UI 状态字段/重试入口，见 SAMPLE-REDESIGN 说明）

## 结果
- PASS: 49
- FAIL: 0
