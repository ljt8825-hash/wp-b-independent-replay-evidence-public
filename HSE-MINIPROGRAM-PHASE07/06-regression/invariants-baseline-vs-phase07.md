# 不变量核验（基线 vs 特性分支）

- baseline: G:\hse-dashboard\.worktrees\miniprogram-1-native-uiux
- feature : G:\hse-dashboard\.worktrees\miniprogram-1-phase07

## 1. 文件集合
- [FAIL] 无新增文件 — miniprogram/utils/contracts.ts
- [PASS] 无删除文件
- 修改文件数: 2
  - `miniprogram/pages/hazard/form/form.ts`
  - `miniprogram/utils/request.ts`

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
- [FAIL] 未改动 miniprogram/utils/request.ts
- [PASS] 未改动 miniprogram/utils/session.ts
- [PASS] 未改动 miniprogram/utils/util.ts
- [PASS] 其余 26 个页面文件全部未改动（120 个文件逐字节一致）
- [PASS] navigation-bar 组件未改动

## 4. 接口调用（/api/mobile/*）
- [FAIL] 全项目接口路径集合完全一致
- [PASS] 接口路径未变: miniprogram/pages/hazard/form/form.ts — base=["/api/mobile/hazard/ai-fill","/api/mobile/hazard/submit"] feat=["/api/mobile/hazard/ai-fill","/api/mobile/hazard/submit"]
- [PASS] request 调用未变: miniprogram/pages/hazard/form/form.ts
- [FAIL] 接口路径未变: miniprogram/utils/request.ts — base=["/api/mobile/photo","/api/mobile/upload"] feat=["/api/mobile/photo","/api/mobile/v1/attachments","/api/mobile/v1/attachments/"]
- [FAIL] request 调用未变: miniprogram/utils/request.ts

## 5. 事件绑定（WXML）

## 6. 数据字段（WXML 引用 vs TS data）

## 7. 第三方 UI 依赖 / npm
- [PASS] package.json dependencies 仍为空
- [PASS] 未出现 node_modules（项目内）
- [PASS] usingComponents 仍仅 photo-grid

## 8. TS 改动文件
- `miniprogram/pages/hazard/form/form.ts`（仅新增 UI 状态字段/重试入口，见 SAMPLE-REDESIGN 说明）
- `miniprogram/utils/request.ts`（仅新增 UI 状态字段/重试入口，见 SAMPLE-REDESIGN 说明）

## 结果
- PASS: 27
- FAIL: 5
  - FAIL: 无新增文件
  - FAIL: 未改动 miniprogram/utils/request.ts
  - FAIL: 全项目接口路径集合完全一致
  - FAIL: 接口路径未变: miniprogram/utils/request.ts
  - FAIL: request 调用未变: miniprogram/utils/request.ts
