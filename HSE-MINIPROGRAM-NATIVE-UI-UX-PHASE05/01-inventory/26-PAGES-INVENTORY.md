# PHASE05 26 页盘点清单（WP01）

- 盘点范围：`app.json` 注册 30 页中的 26 个非样板页（4 个已验收样板 `pages/home/home`、`pages/records/records`、`pages/detail/detail`、`pages/training/form/form` 不在改造范围，且全程未触碰）。
- 基线：`feature/hse-miniprogram-native-ui-ux` @ `d9fa33683c79cb12107918f2866720ee27499a28`（FIX01-RECHECK）。
- 改造范围：仅每页 WXML + Less 与全局 `app.less` 公共样式层；全部 TS/JSON/配置零改动。
- 完成率：**26 / 26 页已完成**，未完成 0 页。

| # | 批次 | 页面路径 | 页面名称 | 用途 | WXML/Less/TS | 引用组件 | 主要接口（TS 静态提取） | 复杂度 | 业务风险 | 截图编号 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | WP02 | pages/check/check | 巡查上报 | 巡查上报 Tab，汇总入口与隐患/三违/培训上报 | 3 文件齐全，改 WXML+Less | photo-grid | /api/mobile/patrol/meta、/api/mobile/patrol/submit、/api/mobile/summary | 高 | 中（上传/提交） | 01-check |
| 2 | WP02 | pages/me/me | 我的 | 个人中心 Tab，信息与功能入口 | 改 WXML+Less | - | /api/mobile/inbox、/api/mobile/me | 低 | 低 | 02-me |
| 3 | WP02 | pages/login/login | 登录 | 账号密码登录 | 改 WXML+Less | - | /api/mobile/auth/login | 低 | 低（认证逻辑未改） | 03-login |
| 4 | WP02 | pages/password/password | 修改密码 | 首次/强制修改密码 | 改 WXML+Less | - | /api/mobile/auth/password | 低 | 低 | 04-password |
| 5 | WP02 | pages/done/done | 完成 | 提交结果页与后续跳转 | 改 WXML+Less | - | 无（结果页） | 低 | 低 | 10-done |
| 6 | WP02 | pages/noperm/noperm | 无权限 | 无权限/不可访问提示 | 改 WXML+Less | - | 无 | 低 | 低 | 11-noperm |
| 7 | WP03 | pages/stat/stat | 明细 | 统计下钻明细（按 drill 参数） | 改 WXML+Less | - | /api/mobile/dispatched、/api/mobile/inbox、/api/mobile/patrol/records?offset= | 中 | 低 | 05-stat |
| 8 | WP03 | pages/vio/vio | 选择三违行为 | 巡查三违行为选择（网格选项） | 改 WXML+Less | - | /api/mobile/patrol/meta | 低 | 低 | 06-vio |
| 9 | WP03 | pages/person/person | 选择人员 | 责任人/责任单位选择（下钻、搜索） | 改 WXML+Less | - | /api/mobile/org/subordinates(?under=)、/api/mobile/roster?q= | 中 | 中（组织数据范围逻辑未改） | 07-person |
| 10 | WP03 | pages/confirm/confirm | 确认人员 | 三违人员确认与巡查提交 | 改 WXML+Less | - | /api/mobile/patrol/submit | 中 | 中 | 08-confirm |
| 11 | WP03 | pages/rectify/rectify | 整改 | 三违整改上传与提交 | 改 WXML+Less | photo-grid | /api/mobile/assign、/api/mobile/assign/complete、/api/mobile/org/subordinates、/api/mobile/patrol/attach | 高 | 中（上传、整改提交） | 09-rectify |
| 12 | WP04 | pages/hazard/list/list | 隐患排查 | 隐患列表/筛选/分页 | 改 WXML+Less | - | /api/mobile/hazard/list | 中 | 中 | 12-hazard-list |
| 13 | WP04 | pages/hazard/form/form | 登记隐患 | 隐患登记、照片、AI 识别填充、提交 | 改 WXML+Less | photo-grid | /api/mobile/hazard/ai-fill、/api/mobile/hazard/submit | 高 | 高（表单/上传） | 13-hazard-form |
| 14 | WP04 | pages/hazard/detail/detail | 隐患详情 | 隐患详情与审核入口 | 改 WXML+Less | - | /api/mobile/hazard/detail?id=、/api/mobile/hazard/review | 中 | 中（审核动作） | 14-hazard-detail |
| 15 | WP04 | pages/hazard/assign/assign | 指派整改 | 选择整改责任人并指派 | 改 WXML+Less | - | /api/mobile/hazard/assign、/api/mobile/hazard/assignable、/api/mobile/hazard/detail?id= | 中 | 高（指派动作） | 15-hazard-assign |
| 16 | WP04 | pages/hazard/todos/todos | 派给我的隐患 | 我的整改待办列表 | 改 WXML+Less | - | /api/mobile/hazard/todos | 低 | 低 | 16-hazard-todos |
| 17 | WP04 | pages/hazard/rectify/rectify | 提交整改 | 隐患整改照片与说明提交 | 改 WXML+Less | photo-grid | /api/mobile/hazard/detail?id=、/api/mobile/hazard/rectify | 高 | 高（上传/提交） | 17-hazard-rectify |
| 18 | WP04 | pages/hazard/review/review | 隐患验收 | 待验收隐患列表与进入详情 | 改 WXML+Less | - | /api/mobile/hazard/list?scope=all | 低 | 中（验收入口） | 18-hazard-review |
| 19 | WP05 | pages/training/home/home | 安全培训 | 培训首页角色概览与入口 | 改 WXML+Less | - | /api/mobile/training/summary、/api/mobile/training/todos | 中 | 中 | 19-training-home |
| 20 | WP05 | pages/training/onboard/onboard | 新员工入职培训 | 候选人员、签到与现场照片、提交 | 改 WXML+Less | photo-grid | /api/mobile/training/detail、/api/mobile/training/onboard/candidates、/api/mobile/training/onboard/submit | 高 | 高（上传/提交） | 20-training-onboard |
| 21 | WP05 | pages/training/towns/towns | 待审核乡镇 | 乡镇培训记录待审核分组 | 改 WXML+Less | - | /api/mobile/training/summary | 中 | 中 | 21-training-towns |
| 22 | WP05 | pages/training/admins/admins | 待审核管理员 | 管理员培训记录待审核分组 | 改 WXML+Less | - | /api/mobile/training/list | 中 | 中 | 22-training-admins |
| 23 | WP05 | pages/training/list/list | 培训记录 | 培训记录列表/分组/筛选/分页 | 改 WXML+Less | - | /api/mobile/training/list | 中 | 中 | 23-training-list |
| 24 | WP05 | pages/training/detail/detail | 培训详情 | 单条培训记录详情、审核 | 改 WXML+Less | - | /api/mobile/training/detail、/api/mobile/training/review | 中 | 中（审核动作） | 24-training-detail |
| 25 | WP05 | pages/training/todos/todos | 退回待办 | 被退回培训记录待办 | 改 WXML+Less | - | /api/mobile/training/todos | 低 | 低 | 25-training-todos |
| 26 | WP05 | pages/training/inspect/inspect | 三检表上报 | 三检候选、照片采集、提交 | 改 WXML+Less | photo-grid | /api/mobile/training/inspect/candidates、/api/mobile/training/submit | 高 | 高（上传/提交） | 26-training-inspect |

## 页面分类

- 入口/结果 6 页（WP02）：check、me、login、password、done、noperm。
- 人员/统计/巡查 5 页（WP03）：stat、vio、person、confirm、rectify。
- 隐患治理 7 页（WP04）：hazard/list、form、detail、assign、todos、rectify、review。
- 培训管理 8 页（WP05）：training/home、onboard、towns、admins、list、detail、todos、inspect。

## 复用组件（未改动）

- `photo-grid` 被 6 页引用：check、rectify、hazard/form、hazard/rectify、training/onboard、training/inspect。其 TS/WXML/WXSS/JSON 全程零改动，FIX01-RECHECK 的 S15 保护保持有效。
- 4 个已验收样板页未列入本清单、未修改：home、records、detail、training/form。
