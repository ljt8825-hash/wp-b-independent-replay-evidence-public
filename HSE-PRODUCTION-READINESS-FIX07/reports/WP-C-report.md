# WP-C 专项报告：D 盘小程序独立副本改造结果

## 1. 结论与安全边界

- D 盘原始项目 `D:\WeChatProjects\miniprogram-1` 经只读盘点仍为 **157 文件 / 1,329,792 bytes**；原始全文件 SHA256 清单 `evidence/wp-c/D-original-sha256.txt` 已生成；本轮未覆盖、未移动、未修改原始文件。
- 改造验证在独立副本 `F:\hse-production-readiness-fix07\miniprogram-independent-copy`（160 文件）与独立候选 worktree（`miniprogram/`）中进行；未推送、未发布、未上传原始项目到公开证据库。
- 候选小程序已切换为**只用 HSE Express HTTPS API `/api/mobile/v1/*` 与 `/api/wechat-auth/*`**，拒绝旧 `/api/mobile/*`、绝对 URL 与路径穿越，不允许直连 PG 或直写飞书。
- 微信登录/OpenID 绑定代码与 Mock/静态单测通过；真实微信测试 AppID/Secret、测试账号与真机登录因缺测试资源为 **EXTERNAL_BLOCKED**。

## 2. D 盘原始项目 vs 独立副本差异盘点

比较方法：对 D 盘 157 文件逐文件 SHA256，与独立副本逐文件比较内容；完整清单 `evidence/wp-c/D-original-sha256.txt`、`evidence/wp-c/D-vs-independent-copy-diff.txt`。

| 指标 | 数值 |
| --- | --- |
| D 盘原始文件数 / 字节 | 157 / 1,329,792 |
| FIX07 独立副本文件数 | 160 |
| ADDED | 3：`miniprogram/api/client.ts`、`miniprogram/api/mobileV1.ts`、`miniprogram/utils/idempotency.ts` |
| MODIFIED | 35：app.ts、login/login.wxml、login/login.ts、request.ts、session.ts、api.ts、home、check、confirm、detail、records、stat、vio、rectify、person、password、me、noperm 及 hazard/*、training/* 等页面 |
| REMOVED | 0（未删除现有小程序成果） |

> 候选 worktree 内小程序目录已是 Sprint-04/后续修复后的新架构版本；独立副本用于验证内容，不覆盖 D 盘原项目。ADDED/MODIFIED 是相对 D 盘原项目的静态差异，不表示本轮重新编写了全部 35 个文件（其中多数为候选基线已有改造）。

## 3. 页面与业务功能复用盘点

- 保留 D 盘原始页面目录结构（`pages/login`、`home`、`check`、`confirm`、`detail`、`records`、`stat`、`vio`、`rectify`、`hazard/{list,form,detail,assign,rectify,review,todos}`、`training/{home,list,detail,form,onboard,inspect,admins,towns,todos}`、`me`、`person`、`password`、`noperm`），共 35 个页面文件内容被改造以切换请求层；未删除页面/路由/业务表单。
- 公共层复用：`utils/request.ts`（统一 wx.request 封装、Bearer、统一错误与 401 刷新）、`utils/session.ts`（登录态/员工信息）、`utils/config.ts`（`API_BASE='https://njbkxxhpt.cn'`）、`api/mobileV1.ts`（v1 路径映射）、`api/client.ts`（硬约束仅 `/api/mobile/v1/*`）、`utils/idempotency.ts`（提交幂等键）。
- 业务能力保留：登录/微信绑定、首页待办汇总、巡查提交与自查附件、隐患登记/分派/整改/审核/详情/待办、培训列表/详情/提交/审核/入职培训/检查员/管理员/乡镇/待办、个人中心、改密、记录查询、统计、无权限提示。

## 4. 旧 `/api/mobile` 调用清单与新 v1 映射

### 4.1 旧 D 盘项目（基线盘点）

FIX06 只读盘点记录：D 盘原始小程序大量调用旧 `/api/mobile/*`，登录页为手机号+密码直调 `/api/mobile/auth/login`，无微信 OpenID 绑定；旧路径清单见 `evidence/wp-c/wp-c-contract-audit-worktree.json` 与 FIX06 `reference/Miniprogram-Express-Interface-Mapping.md`。

### 4.2 候选新架构契约审计（FIX07 实测）

执行：`node server/scripts/audit-miniprogram-mobile-calls.cjs --root <worktree> --out evidence/wp-c/wp-c-contract-audit-worktree.json`，exit=0，输出 `schema: hse.miniprogram-mobile-contract-audit.v4`：

- `express_v1_route_count = 35`
- `non_v1_call_lines = 0`、`blocked_lines = 0`（旧 `/api/mobile/*` 调用为 0）
- `v1_call_lines = 56`、`distinct_v1_paths = 33`
- `unmatched_calls = 0`、`contract_violations = 0`、`parameter_warnings = 0`、`unresolved_business_issues = 0`
- `cutover_ready = true`（仅静态契约审计口径，不代表真实微信环境通过）

核心映射（与 WP-B 映射表一致，页面调用点详见审计 JSON 的 `call_mappings`）：

| 旧调用（D 盘原始） | 新调用（候选） |
| --- | --- |
| POST `/api/mobile/auth/login`（手机号密码） | POST `/api/mobile/auth/login`（兼容员工账号登录，HTTPS Express）+ 微信登录走 `/api/wechat-auth/login` |
| POST `/api/mobile/wx/bind` | POST `/api/wechat-auth/bind`（需绑定票据+员工账密校验） |
| 各类旧 `/api/mobile/patrol/*`、`/api/mobile/hazard/*`、`/api/mobile/assign/*`、`/api/mobile/training/*`、`/api/mobile/upload`、`/api/mobile/photo`、`/api/mobile/auth/password` | 对应 `/api/mobile/v1/*`（见 WP-B 24 条矩阵；35 条 v1 路由已挂载） |
| 直传附件/照片 | POST `/api/mobile/v1/attachments`；下载 GET `/api/mobile/v1/attachments/:id/url`（短时授权 URL） |

契约审计记录 `non_v1_call_lines=0`、`unmatched=0`、`parameter_warnings=0`，候选 `api/client.ts` 从客户端代码层禁止非 `/api/mobile/v1/*` 路径、绝对 URL 与 `..`，上传使用 `wx.uploadFile` 到 `API_BASE + '/api/mobile/v1/attachments'`（`utils/request.ts`）。

## 5. 登录与微信身份绑定兼容迁移方案

### 5.1 迁移策略（兼容过渡，不直接删除旧密码登录）

1. **阶段 A（当前候选已实现）**：员工可使用账号密码通过 HSE Express `/api/mobile/auth/login` 登录（兼容旧用户习惯），获得 HSE JWT；同时支持微信登录 `/api/wechat-auth/login`：小程序 `wx.login` 拿 code → 服务端换取 OpenID → 查 `wechat_user_bindings` active 绑定 → 返回 JWT 或 `bindTicket`（未绑定）。
2. **未绑定**：客户端跳转绑定页，员工输入账号+密码，调用 `/api/wechat-auth/bind`，提交 `bindTicket + 账号密码`；后端校验员工账密、active 状态、角色与绑定冲突后建立 OpenID ↔ HSE 用户/员工绑定，保存 HSE JWT，再 `fetchMe` 校验员工身份。
3. **阶段 B（后续）**：绑定率达标后停用免绑定密码直登为可选，不通过删除页面/数据实现；所有业务接口统一要求有效 HSE JWT + active 微信绑定（`mobileAuthGuard`）。

### 5.2 关键安全规则

- **不得仅凭 OpenID 授权业务身份**：OpenID 只用于定位绑定记录；必须存在 active `wechat_user_bindings` 且关联 active 员工，业务请求由 `mobileAuthGuard` 校验 `req.user.id → users.employee_id → employee.id`、员工未软删/未停用、绑定 active，并绑定实时 employeeId。
- **员工身份与角色权限**：后端按 `users.role`/部门/乡镇数据范围控制（admin/hse_manager/system_admin 通配；township_manager、production 等按权限矩阵）；跨乡镇/跨部门访问返回 403，不依赖前端隐藏。
- **禁用/离职/会话失效**：用户 `is_active=false`、员工软删/缺失、绑定 revoked 或二次复核不存在、token `iat` 早于绑定时间、绑定员工快照与实时 employeeId 不一致、连续失败锁定等情况，后端返回 401/403/409/423 等明确错误并 fail-closed；客户端 `request.ts` 对 401 做单飞 refresh 重试，刷新失败且 sessionId/token 未变时清理失效会话并跳登录，避免旧 token 继续调用。
- **统一错误处理**：`request.ts` 统一解析 HTTP/business 错误、401 决策（sessionId + 起始 token 双重判定）、并发刷新单飞、超时/网络错误提示与登录页防抖；绑定/密码校验接口支持 `skipAuthRetry` 避免密码错误触发误登出。
- **附件**：上传/下载只经 Express HTTPS；下载为短时授权 URL，后端校验业务归属/乡镇权限后签发（`getAttachmentDownloadUrl`），不接受客户端直连 COS/PG。
- **数据访问边界**：小程序不直连 PG、不调用飞书 API、不拼接绝对 URL；全部业务数据经 `https://njbkxxhpt.cn` 的 Express API。

## 6. 后端与契约测试证据

| 检查项 | 证据 | 结果 |
| --- | --- | --- |
| 小程序/微信/契约相关 Jest | `evidence/wp-c/wp-c-miniprogram-jest.log` | 5 suites / 71 tests PASS（`r04-t4-miniprogram-mock-wx.unit.test.js`、`sprint07-fix05-miniprogram-contract-audit.unit.test.js`、`sprint07-fix04-miniprogram-contract-audit.unit.test.js`、`r03-closure-wechat-auth.unit.test.js`、`r03-wechat-binding.unit.test.js`） |
| 移动端契约审计 | `evidence/wp-c/wp-c-contract-audit-worktree.json` | exit=0，`cutover_ready=true`，non_v1=0，unmatched=0，parameter_warnings=0 |
| TypeScript 编译 | `evidence/wp-c/wp-c-tsc.log`、`wp-c-tsc-skipLibCheck.log` | `tsc -p tsconfig.json --noEmit` exit=2，仅 `typings/types/wx/lib.wx.app.d.ts(265,57)` 库定义错误（非业务代码）；`--skipLibCheck` exit=0 |
| 全量 Jest 回归 | `evidence/wp-f/full-jest.run2.log/.json/.exit.txt` | 159 suites / 2720 tests PASS，exit=0（含微信认证/小程序契约历史测试；Mock 口径） |
| 原始 D 盘未修改证明 | `evidence/wp-c/D-original-sha256.txt`、`D-vs-independent-copy-diff.txt` | 157 文件/1,329,792 bytes，未修改 |

## 7. 真实微信环境接入前置（当前 EXTERNAL_BLOCKED）

- 微信测试 AppID / AppSecret（或测试号）与合法域名（HTTPS 备案，`njbkxxhpt.cn` 测试环境）；
- 微信测试账号 + 测试员工账号（员工表 active）+ 微信开发者工具/真机；
- 测试环境 PG 与 HSE Express、测试 `wechat_user_bindings` 清理/重置流程；
- 按 `reference/WP-D-WECHAT-MINIPROGRAM-VALIDATION.md` 执行登录、绑定、解绑/换绑、停用员工拒绝、401 会话失效、附件上传下载、角色权限（不同乡镇/角色）与真机页面回归。

## 8. 状态清单

| 检查项 | 状态 |
| --- | --- |
| D 盘原始 157 文件只读盘点/未修改证明 | PASS |
| 页面/功能复用盘点 | PASS |
| 旧 `/mobile` → 新 `/api/mobile/v1` 契约映射与审计 | PASS（静态/Mock，`cutover_ready=true`） |
| 微信 OpenID 绑定、员工身份/角色权限/禁用离职/会话失效设计与后端测试 | PASS（Mock/隔离单测） |
| 独立副本构建（`--skipLibCheck`）与 TypeScript 业务代码检查 | PASS（wx 类型声明库错误 1 处，非业务代码；完整 `tsc` exit=2 如实记录） |
| 真实微信测试 AppID/Secret、测试账号、真机登录与页面回归 | EXTERNAL_BLOCKED |

## 9. 交付位置

- 独立副本：`F:\hse-production-readiness-fix07\miniprogram-independent-copy`（160 文件；不覆盖 D 盘）。
- 报告与证据随本交付目录 `reports/WP-C-report.md`、`evidence/wp-c/*`。
- 候选代码位于 WP-A 所述 branch `local/hse-production-readiness-fix07`（worktree `miniprogram/`），未推送远端。

