# 四类样板回归记录（FIX01-P1）

回归对象：`pages/home/home`（A 首页）、`pages/records/records`（B 列表）、`pages/detail/detail`（C 详情）、`pages/training/form/form`（D 表单）。

## 1. 本轮与四类样板的关系
本轮仅改动 5 个文件：`components/photo-grid/{ts,wxml,less}`、`pages/detail/{wxml,less}`。
- `home`、`records`、`training/form`：源码本轮零改动（沿用 `8a58be0`）。
- `detail`：仅 WXML 根节点追加 `ui-page-has-bar` 类 + LESS 局部布局；`detail.ts` 零改动。
- `photo-grid` 为共用组件：`detail`（补拍整改照片）与 `training/form`（签到表/现场照片）直接使用；`home`、`records` 不使用该组件。

## 2. 重新执行的测试（不引用上轮结果）

| 测试 | 命令/脚本 | 结果 | 日志 |
|---|---|---|---|
| 49 项静态不变量 | `tools/verify-invariants.cjs <baseline> <feature> <out.md>` | **PASS=49 FAIL=0** | `02-tests/INVARIANTS-FIX01.md`、`.log` |
| TypeScript | `npx -y -p typescript@5.4.5 tsc --noEmit --skipLibCheck -p tsconfig.json` | 退出码 0 | `03-verification/logs/TYPECHECK-FIX01-*.log` |
| 开发者工具编译 | `cli.bat auto --project <feature> --auto-port 9420` | 成功，Using AppID `wx95fb0d2562b4e5a3` | `03-verification/logs/DEVTOOLS-COMPILE-AUTO-FIX01.log` |
| 四类样板渲染回归 | `tools/shot.cjs feature <after-fix-regression>` | 11 张截图全部生成 | `03-verification/logs/REGRESSION-4PAGES-FIX01.log` |
| photo-grid 真实组件回归 | `tools/fix01-verify.cjs` | 27/27 PASS（含 D-04/D-11/D-13） | `02-tests/SIMULATOR-VERIFY.json` |

## 3. 逐项确认

| 确认项 | 结果 | 依据（不变量/实测） |
|---|---|---|
| 业务接口与请求参数不变 | PASS | 全项目 `/api/mobile/*` 路径集合一致；`records.ts`、`detail.ts`、`photo-grid` 的 `request<...>` 调用未变；模拟器 D-13 实际上传 URL 仍为 `/api/mobile/upload`、`name=file`；`pages/records` 查询参数 `offset/limit/mine/month` 未在 diff 中 |
| 页面角色权限判断不变 | PASS | `detail.ts` 本轮零改；`canContinue` 条件实测 C-11（非接收人不显示）、C-12（已完成不显示）；`home/records/training-form` 源码零改 |
| 路由和 tabBar 不变 | PASS | `app.json` 逐字节一致；pages 30 条与 tabBar 4 项一致；`D-00`/`C-00` reLaunch 到目标页成功 |
| 表单字段、校验及提交参数不变 | PASS | `training/form/form.ts` 零改、`form.wxml` 本轮零改；不变量“WXML 字段均可在 TS 中找到”“事件处理函数全部保留”PASS |
| 照片上传成功后父页面数据不变 | PASS | D-04 父页面 `items[0].signPhotos=[{path,token},…]`；D-07 删除失败项后父页面深比较一致；D-11 重试成功后追加 1 张 |
| 新增删除、重试行为不引入回归 | PASS | 单元测试 14/14 + 模拟器 D-01–D-13 全 PASS；`change` 事件结构与触发时机（有成功项时批末一次）与基线一致 |
| 第三方 UI 库 / npm 依赖 | PASS | `package.json` dependencies 为空、项目内无 `node_modules`、无 tdesign/vant/uview/weui |
| 路由/事件/字段 | PASS | 新增的 `onRemovePending`、`remainCount` 仅存在于共用组件内部，WXML 绑定在 TS 中均有定义 |

## 4. 回归截图（`04-screenshots/after-fix-regression/`，11 张）
`feature-A-home.png`、`feature-A-home-error.png`、`feature-B-records.png`、`feature-B-records-error.png`、`feature-C-detail.png`、`feature-C-detail-photos.png`、`feature-C-detail-bottom.png`、`feature-C-detail-error.png`、`feature-D-training-form.png`、`feature-D-training-form-filled.png`、`feature-D-training-weekly.png`

截图使用与上轮相同的 mock 脚本（会话/接口/下载合成占位图），用于确认本轮修改未破坏四类样板的正常态与失败态渲染；不改变业务数据。
