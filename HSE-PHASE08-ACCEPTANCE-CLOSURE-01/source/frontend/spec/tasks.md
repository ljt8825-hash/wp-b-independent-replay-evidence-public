# 任务清单 · H5 → 微信小程序全功能对齐

> 对应 `spec.md`。每批完成后必须：① 开发者工具编译 0 error；② 模拟器跑通该批主链路；③ 更新本文件勾选。

## 里程碑 M1 · 公共基建与首页
- [x] T1.1 新增 `miniprogram/utils/api.ts`（`apiGet` / `apiPost`，统一错误文案与 401 处理复用 `utils/request.ts`）
- [x] T1.2 新增 `miniprogram/components/photo-grid/`（拍照/相册、上传、删除、预览，`photos` + `change`）
- [x] T1.3 新增 `pages/home/home`：身份卡 + GPS 逆地理 + 4 统计卡 + 待办提醒 + 隐患/培训入口 + 测试账号提示
- [x] T1.4 新增 `pages/stat/stat`：按 `drill` 渲染明细（同源于 `/summary` 的 `scopes`）
- [x] T1.5 `app.json`：注册 home/stat，tabBar 改为 首页/巡查/台账/我的
- 验证：登录后进入首页，4 卡数字与 `/summary` 一致；点「待整改」下钻列表非空且条数一致。✅（home 实测：刘金涛/公司管理/GPS「宁津县宁城街道」；summary month_post=3；stat 下钻可加载）

## 里程碑 M2 · 巡查全流程
- [x] T2.1 重写 `pages/check/check`：拍照（可跳过）→ 不是三违/是三违
- [x] T2.2 新增 `pages/vio/vio`：渲染 `violation_types` 宫格
- [x] T2.3 新增 `pages/person/person`：`mode=crew|admin|co|search`，接 `org/subordinates|towns|teams|roster`
- [x] T2.4 新增 `pages/confirm/confirm`：只读信息 + 拨号 + 现在/稍后整改
- [x] T2.5 新增 `pages/rectify/rectify`：整改后照片 + 提交 + 经理转派
- [x] T2.6 新增 `pages/done/done`：结果卡片
- 验证：刘金涛账号分别提交 1 条「不是三违（带照片）」与 1 条「是三违（选人）」，台账均出现且详情照片可加载。✅
  - 不是三违：`reczz28YCu4UUlTZ`（巡查已提交）
  - 是三违 + 现在整改：`reczz28YD5N9FqGZ`（闯红灯 / 回伦山 / 整改已完成，详情现场照 1 + 整改后照 1）

## 里程碑 M3 · 台账与详情增强
- [x] T3.1 `pages/records/records` 扩展为五段：我的检查 / 派发 / 我的整改 / 我的复查 / 下属检查（按角色显示）
- [x] T3.2 `pages/detail/detail`：照片 token → `downloadPhoto` → `previewImage`；补拍 `patrol/attach`
- [x] T3.3 `pages/me/me`：待我复查、下属检查、派给我的隐患入口；移除「添加到桌面」
- 验证：三类列表均可下拉刷新/触底加载；详情照片可点开预览。✅（台账 5 段渲染正常；详情 `photoPaths=1 / afterPaths=1`；照片下载带 Authorization 实测成功）

## 里程碑 M4 · 隐患模块（安环管理部）
- [x] T4.1 `pages/hazard/list/list`
- [x] T4.2 `pages/hazard/form/form`（三阶段 + AI 识图 + 位置 + 双照片区）
- [x] T4.3 `pages/hazard/detail/detail`
- [x] T4.4 `pages/hazard/assign/assign`
- [x] T4.5 `pages/hazard/todos/todos`
- [x] T4.6 `pages/hazard/rectify/rectify`
- [x] T4.7 `pages/hazard/review/review`
- 验证：安环账号 登记 → 指派 → 待办 → 整改 → 验收通过，状态链完整。✅
  - 测试记录 `reczz28YCzppUInb`：登记 → 指派给刘金涛 → 整改（1 张整改后照片）→ 验收通过 → 已闭环

## 里程碑 M5 · 培训模块
- [x] T5.1 `pages/training/home/home`
- [x] T5.2 `pages/training/form/form`
- [x] T5.3 `pages/training/onboard/onboard`
- [x] T5.4 `pages/training/towns/towns` + `pages/training/admins/admins`
- [x] T5.5 `pages/training/list/list` + `pages/training/detail/detail`
- [x] T5.6 `pages/training/todos/todos`
- [x] T5.7 `pages/training/inspect/inspect`
- 验证：上报 → 审核通过 / 退回 → 重提，两条路径均通。⚠️ 只读链路已实测（首页 audit 模式、4 个乡镇汇总、15 组记录、培训详情 `待审核`）；**写路径未实测**：上报/三检表要求「乡镇经理」角色，审核会改动真实待审记录，当前账号（公司管理/安环管理部）不具备该角色，留待乡镇经理账号真机验证。

## 里程碑 M6 · 收尾
- [x] T6.1 `pages/noperm/noperm`
- [x] T6.2 全量回归：登录 / 改密 / 首页 / 巡查 / 台账 / 详情 / 隐患 / 培训 / 我的
- [x] T6.3 交付报告写入 `g:\hse-dashboard\docs\191副\②交付报告\`

## 执行顺序与依赖
- M1 → M2 → M3 为串行（共用选人与提交链路）。
- M4、M5 可在 M3 之后并行（互不依赖），但共用 `photo-grid` 与 `utils/api.ts`。
- 每批结束跑一次自动化：`cli.bat auto --project D:\WeChatProjects\miniprogram-1 --auto-port 9420` + `C:\Users\honey\AppData\Local\Temp\mp-auto\run.js`。

## 验收口径（不可降低）
1. TS 严格模式 0 error。
2. 每批主链路模拟器实测通过（截图/页面 data 为准）。
3. 不触碰 5876 生产后端、生产 PG 表、WPS 写接口。
