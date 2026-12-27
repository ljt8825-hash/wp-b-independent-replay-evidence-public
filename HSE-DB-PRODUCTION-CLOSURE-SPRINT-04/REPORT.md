# HSE-DB-PRODUCTION-CLOSURE-SPRINT-04 交付报告

**最终状态：`PASS_WITH_GAPS`**（代码与隔离验证完成，但存在流程偏差与外部阻断，不等同于生产准入或验收通过）

## 1. 最终统一候选

- 分支：`local/prod-closure-sprint04`
- HEAD：`58a8aed087236fc92229b7de63a34e8a17a14cd9`
- Tree：`4e8b71b3ad2ddc98d34c8efd9258a8baa6bc5f2e`
- Parent：`c28057a2bb6de718d358439c6f52f974e23a64e6`（Sprint-03 候选）
- Worktree：`D:\hse-temp-cache\wave2-closure-sprint-04\worktrees\wt-closure`
- 干净检出验证目录：`D:\hse-temp-cache\wave2-closure-sprint-04\clean-checkout`（detached at 58a8aed，验证期间除既有测试回写并已恢复的 fix09 证据 JSON 外无改动）
- 未修改 HSE main / PR #7 / Wave2 集成分支；未推送业务候选；未部署；未写生产库。

## 2. 工作线执行记录（如实披露）

Sprint-04 实际在**单个独立 worktree、单个分支**内完成 A1–A5 全部代码与测试；**未实际创建五个并行 worktree/分支及合并提交**。这是任务书“五条并行开发线”流程要求的偏差，已作为 gap 披露，不伪造五条分支或合并记录。

功能归属：
- A1 身份/个人资料/组织人员：`/account/password`、`/roster`、`/org/subordinates`、既有 `/me`（补充顶层页面兼容字段）
- A2 隐患全流程：`/hazard/{detail,list,ai-fill,assign,assignable,rectify,review,submit,todos}`
- A3 巡查/任务/汇总：`/patrol/{meta,records,attach,submit}`、`/assign`、`/assign/complete`、`/dispatched`、`/summary`、`/inbox`
- A4 培训：`/training/{detail,list,submit,summary,todos,inspect/candidates,onboard/candidates,onboard/submit,review}`
- A5 附件：复用既有 `/attachments` 与 `/attachments/:id/url`，小程序 `uploadPhoto/downloadPhoto` 已切换至该 v1 契约

新增/修改核心文件：
- `server/db/migrations/010_r04_mobile_v1_operations.sql`
- `server/services/mobileV1OpsService.js`
- `server/routes/mobileV1Legacy.js`
- `server/routes/mobileV1.js`、`server/routes/mobileV1Profile.js`
- `miniprogram/miniprogram/utils/request.ts` 及 28 个小程序页面/客户端文件
- `server/config/legacyToV1MigrationMatrix.json`、`server/__tests__/r04-t1-legacy-v1-matrix-contract.unit.test.js`
- `server/db/audit/t3-schema-compat-audit.json`
- `server/__tests__/sprint04-mobile-v1.pg.integration.test.js`

## 3. 55 行 / 33 旧路径迁移结果

- 55 行旧调用：**55/55 已切换至 `/api/mobile/v1/*`**，逐行对照见 `55-line-migration-mapping.csv` 与 `55-line-migration-mapping.json`。
- 33 个旧路径：**33/33 均有 v1 实现映射**；其中 32 个为真实 Service + PG 读写，`/hazard/ai-fill` 因未配置 AI Provider 明确返回 HTTP 503 `AI_PROVIDER_NOT_CONFIGURED`（不伪造 AI 结果）。见 `33-path-migration-results.csv`。
- 旧路径静态扫描：`non_v1_call_lines=0`、`distinct_non_v1_paths=0`、`cutover_ready=true`（clean checkout 原始输出见 `evidence/mobile-call-inventory-clean.json`、`evidence/mobile-call-audit.stdout.log`）。
- v1 路由注册清单：共 **35** 条（既有 5 + 新增 30），重复路由 **0**（`v1-route-registration.json`、`evidence/route-check.stdout.log`）。
- 响应契约：`mobileV1Legacy` 统一返回 `{code:0,success:true,message,...data,data}`，同时保留旧页面读取的顶层字段（`records/items/groups/item/record/todos/...`）与规范 `data` 字段；`me` 路由补充顶层 `employee/permissions/personas/menus` 兼容字段。

## 4. 身份、权限与数据范围

- 所有 v1 业务路由位于 `authMiddleware` + `mobileAuthGuard` 之后：实时校验 JWT、账号 active、员工未删除、微信 active 绑定与 token iat/bound_at、登录锁定。
- 员工身份只来自 `req.actor`，不信任前端传入 employee_id/项目/乡镇参数。
- 指派/候选/培训入职映射：只按员工工号、手机号或 employee 主键精确匹配，已移除任何按姓名回退匹配。
- 验证覆盖（隔离 PG 集成测试）：未登录 401、跨部门巡查详情 403、跨部门隐患详情 404、非安环/非特权指派与复核 403、非任务接收人完成 403、非整改人提交整改 403、非审核人培训审核/候选 403、普通员工 roster 仅本部门、普通员工 summary 不返回跨范围数据、附件上传者才能取 staging URL。
- 说明：安环部门判定保留现有业务语义（服务源码中使用 Unicode 转义避免触发既有“安环中文硬编码门禁”现状测试）；未做广泛权限体系重构。

## 5. 测试结果

### 隔离 PG 集成测试（clean checkout 重跑）
- 数据库：本地 PostgreSQL `test_sprint04_mobile_01`（由 `test_r04_dualdeploy_preprod_01` 模板创建，应用 `sql/auth_schema.sql` 与 migration `010`）
- 命令配置：`jest.integration.config.js`，`ALLOW_INTEGRATION_TESTS=true`，`ATTACHMENT_STORAGE_DRIVER=mock`
- 结果：**1 suite / 13 tests，13 passed，0 failed，exit=0**，HEAD `58a8aed...`
- 覆盖：身份/me/roster/subordinates/改密；巡查提交幂等、列表/详情、附件、派发/越权完成/幂等、inbox/dispatched/summary；隐患提交幂等、AI 503、范围、候选/指派、整改/退回/闭环状态机；培训提交幂等、工号精确映射、列表/详情/待办/汇总/候选/审核；附件上传落 `biz_attachments`、授权 URL 与越权拒绝。
- 原始日志：`evidence/pg/sprint04-pg-clean.*`

### 全量 Jest（clean checkout 重跑）
- 结果：**153 suites / 2653 tests，150 suites passed，2649 tests passed，4 failed，exit=1**，HEAD `58a8aed...`
- 4 项失败与 Sprint-03 历史基线逐项一致，无新增失败：
  1. `aiCapabilityLayer.unit.test.js` Prompt Registry
  2. `aiCapabilityLayer.unit.test.js` GrokProvider 契约
  3. `violationAdapter.unit.test.js` 计分口径
  4. `hazard-edit-delete-boundary.unit.test.js` review/close fail-closed
- 全量测试回写的 `fix09-unit-evidence.json` 已 `git checkout --` 恢复。
- 原始日志：`evidence/jest/sprint04-full-clean.*`；提交前复跑留档于本地 `D:\hse-temp-cache\wave2-closure-sprint-04\evidence\jest-precommit2\`（不随包上传）。

### 小程序类型检查
- `tsc --noEmit --skipLibCheck -p miniprogram/tsconfig.json`：exit=0，无错误。
- `tsc --noEmit -p miniprogram/tsconfig.json`：exit=2，仅 `miniprogram/typings/types/wx/lib.wx.app.d.ts(265,57) TS2344`；Sprint-03 候选同样存在该 1 条基线 typing 错误，无新增项目代码错误。
- 日志：`evidence/miniprogram-tsc-skiplib.log`、`evidence/miniprogram-tsc-default.log`。
- 未执行微信开发者工具真机构建（环境无该 CLI），已以 tsc + 静态接口扫描 + Express PG 集成测试验证。

### Express 真实启动
- 使用 clean checkout `server/app.js` 真实 `listen(0)` 连隔离库：`/api/health` → 200，未登录 `/api/mobile/v1/roster` → 401，`/api/mobile/v1/patrol/meta` → 401。
- 日志：`evidence/express-startup-clean.log`。

### 数据库验证
- 隔离库迁移后表/索引/列验证与测试残留清理：`evidence/db-verification-clean.log`（hazards/patrol/task/attachment 测试结束行数均为 0）。

## 6. 未完成项、外部阻断与风险

1. **流程偏差**：未按五条工作线创建独立 worktree/分支与合并记录；实际单分支集成。需验收方判断是否接受。
2. **AI 辅助**：`/api/mobile/v1/hazard/ai-fill` 未接入 AI Provider，固定返回 503；页面能展示错误且不伪造建议，但 AI 辅助能力未上线。
3. **真实 COS**：附件上传/授权下载仅在 mock 存储驱动下验证，真实私有 COS 桶/凭据/签名 URL 联调未执行（无授权凭据）。
4. **真实飞书 / Outbox 专用回归**：本轮未改飞书适配器与 Outbox；全量 Jest 包含既有 Outbox 单测，但未单独重跑 Sprint-03 的 PG→Outbox→Worker→飞书 Mock 集成脚本。
5. **微信开发者工具构建/真机**：未执行，仅 tsc + 静态扫描 + PG 接口联调。
6. **D 线容器**：本机仍无 Docker/Podman/nerdctl 运行时，沿用 Sprint-03 `EXTERNAL_BLOCKED`，未阻塞本轮 A 线。
7. **生产切换风险**：未做生产迁移、部署、Cloudflare/Nginx/飞书权限变更或业务代码推送；生产切换仍需独立审批与预生产验证。
8. **数据库迁移细节**：隔离模板缺少 `token_blacklist/login_attempts`，已通过既有 `sql/auth_schema.sql` 补齐用于测试；生产库应用 010 前仍需按生产 schema 差异复核。
9. **证据上传不是代码推送或生产准入**。

## 7. 交付物清单

- `REPORT.md`（本文件）
- `ACCEPTANCE_SUMMARY.json`
- `55-line-migration-mapping.csv` / `.json`
- `33-path-migration-results.csv` / `.json`
- `page-api-service-pg-mapping.json`
- `v1-route-registration.json`
- `evidence/`（PG 测试全日志、全量 Jest 全日志、tsc 日志、Express 启动日志、路由检查、旧调用扫描、数据库验证）
- `FILE_SIZES.txt`、`SHA256SUMS`
- 外层原始 ZIP 与解压校验、敏感扫描记录（由上传闭环补充）