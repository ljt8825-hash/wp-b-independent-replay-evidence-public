# API 及业务不变量审计报告（PHASE05）

## 1. 变更边界（实测）

- 基线 `d9fa33683c79cb12107918f2866720ee27499a28` → 最终 `93c17cf3b4ba1840acc652300923ebd4462d6ae0` 共修改 **53 个唯一文件**：26 个 `miniprogram/pages/**/*.wxml`、26 个 `miniprogram/pages/**/*.less`、1 个 `miniprogram/app.less`。
- `git diff --name-only d9fa336..93c17cf` 中 **0 个 .ts、0 个 .json、0 个 .wxs、0 个 .wxss、0 个组件/工具/配置文件**。
- 因此 API 定义、请求封装、接口路径、方法、查询参数、请求体字段、响应字段解析、token/登录/认证、AppID、后端、数据库、权限与审批判定均**未发生变化**。
- 4 个已验收样板页（`pages/home/home`、`pages/records/records`、`pages/detail/detail`、`pages/training/form/form`）与 `components/photo-grid/*` **零改动**。

## 2. 页面事件绑定不变量（静态审计实测）

`tools` 中 `phase05-audit.cjs` 对 26 页逐一检查：

| 检查项 | 结果 |
|---|---|
| 每页 WXML 中所有 `bind*`/`catch*` 事件处理器均存在于对应 TS（共 10+7+4+4+1+2+7+3+5+2+2+5+11+7+5+2+3+2+6+6+4+3+8+7+3+6 个处理函数） | PASS（26/26 页） |
| 每页根容器使用 `ui-page` | PASS（26/26 页） |
| 每页使用统一 `ui-*` 组件类 | PASS（26/26 页） |
| 无遗留旧全局展示类名 | PASS（26/26 页） |
| 业务 TS/JSON/配置零改动 | PASS |
| 改动仅限 26 页 WXML/LESS + app.less | PASS |
| 样板页与 photo-grid 未改动 | PASS |
| 总计 | **107 PASS / 0 FAIL，退出码 0**（`03-audit/STATIC-AUDIT-FINAL.log`） |

说明：首轮审计因 login/done/noperm 仅使用按钮/输入/结果类，脚本对“使用 ui-* 组件类”的匹配集合过窄误报 6 条；扩充为包含 `ui-btn/ui-input/ui-notice/ui-back/ui-section-title` 后重跑 107/107（属审计脚本覆盖完善，未改页面、未放宽业务检查）。

## 3. 既有不变量回归（49 项及扩展）

工具：`tools/verify-invariants.cjs`（由 FIX01-RECHECK 的 `tools/verify-invariants.cjs` 复制到本轮后校准；原 RECHECK 工具文件未被修改）。

- 校准内容：原脚本启发式只把 `item/index` 当作循环变量保留字，本轮 26 页 WXML 均被改动后触发对自定义 `wx:for-item`/`wx:for-index` 别名（`training/admins — g,it`、`training/detail — p,pi,si`、`training/list — g,it,tab`、`training/todos — it`）的误报；本轮副本收集 WXML 中声明的 `wx:for-item`/`wx:for-index` 加入保留字，**未删减或弱化任何原有检查**。
- 结果：**PASS=127 / FAIL=0，退出码 0**（`05-tests/INVARIANTS-PHASE05.log`）；49 项既有不变量全部包含并通过，其余为因 26 个 WXML 变更而新增的逐文件检查项。
- 未修改原始 `HSE-MINIPROGRAM-NATIVE-UI-UX-FIX01-RECHECK/tools/*`。

## 4. 各页接口清单（TS 静态提取，仅审计，不表示通过真实网络联调）

| # | 页面 | 接口路径 | 本轮是否改动 |
|---|---|---|---|
| 1 | check/check | /api/mobile/patrol/meta、/api/mobile/patrol/submit、/api/mobile/summary | 否 |
| 2 | me/me | /api/mobile/inbox、/api/mobile/me | 否 |
| 3 | login/login | /api/mobile/auth/login | 否 |
| 4 | password/password | /api/mobile/auth/password | 否 |
| 5 | done/done | 无 | 否 |
| 6 | noperm/noperm | 无 | 否 |
| 7 | stat/stat | /api/mobile/dispatched、/api/mobile/inbox、/api/mobile/patrol/records?offset= | 否 |
| 8 | vio/vio | /api/mobile/patrol/meta | 否 |
| 9 | person/person | /api/mobile/org/subordinates、?under=、/api/mobile/roster?q= | 否 |
| 10 | confirm/confirm | /api/mobile/patrol/submit | 否 |
| 11 | rectify/rectify | /api/mobile/assign、/api/mobile/assign/complete、/api/mobile/org/subordinates、/api/mobile/patrol/attach | 否 |
| 12 | hazard/list/list | /api/mobile/hazard/list | 否 |
| 13 | hazard/form/form | /api/mobile/hazard/ai-fill、/api/mobile/hazard/submit | 否 |
| 14 | hazard/detail/detail | /api/mobile/hazard/detail?id=、/api/mobile/hazard/review | 否 |
| 15 | hazard/assign/assign | /api/mobile/hazard/assign、/api/mobile/hazard/assignable、/api/mobile/hazard/detail?id= | 否 |
| 16 | hazard/todos/todos | /api/mobile/hazard/todos | 否 |
| 17 | hazard/rectify/rectify | /api/mobile/hazard/detail?id=、/api/mobile/hazard/rectify | 否 |
| 18 | hazard/review/review | /api/mobile/hazard/list?scope=all | 否 |
| 19 | training/home/home | /api/mobile/training/summary、/api/mobile/training/todos | 否 |
| 20 | training/onboard/onboard | /api/mobile/training/detail、/api/mobile/training/onboard/candidates、/api/mobile/training/onboard/submit | 否 |
| 21 | training/towns/towns | /api/mobile/training/summary | 否 |
| 22 | training/admins/admins | /api/mobile/training/list | 否 |
| 23 | training/list/list | /api/mobile/training/list | 否 |
| 24 | training/detail/detail | /api/mobile/training/detail、/api/mobile/training/review | 否 |
| 25 | training/todos/todos | /api/mobile/training/todos | 否 |
| 26 | training/inspect/inspect | /api/mobile/training/inspect/candidates、/api/mobile/training/submit | 否 |

## 5. 上传组件与边界

- photo-grid：`components/photo-grid/photo-grid.ts/.wxml/.wxss/.json` 零改动；FIX01-RECHECK 的 `onRemovePending` 上传中保护与 S15 `15/15` 在本轮最终代码上重跑通过。
- 上传接口 `/api/mobile/upload`、`name=file`、失败重试、删除、父页面 `photos` 回传契约由 `fix01-verify.cjs` 模拟器集成回归覆盖并 **27/27 PASS**（`05-tests/SIMULATOR-FIX01-VERIFY.json`）。
- 表单页面（check、confirm、hazard/form、hazard/rectify、rectify、training/onboard、training/inspect）仅改 WXML 结构与 Less 样式，`bindinput/bindtap/bindchange` 等处理器名与 TS 一一对应；实际提交调用因模拟器使用运行时 mock，**未做真实后端 API E2E**。

## 6. 本报告的证据类型区分

- 实测：git diff 范围、事件绑定存在性、TS 编译、S15 单测、原始目录 SHA256。
- 模拟器实测（微信开发者工具 + miniprogram-automator）：26 页渲染截图、FIX01 27 项交互断言；数据为运行时 mock、图片为合成占位图。
- 静态/说明性：接口清单来自 TS 源码正则提取，不代表真实服务端联调；真实网络与真机联调为 `NOT_RUN`。
