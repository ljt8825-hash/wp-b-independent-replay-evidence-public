# 03 核心链路回归与培训作废入口评估（WP-C / WP-D）

## 1. WP-C 核心链路回归（不重复未受影响的全量 Jest）

本轮代码改动仅为：历史迁移脚本、迁移单测、PC 管理端作废路由与受控 CLI。身份绑定、后端权限、Express 写入 PG、业务与 Outbox 同事务、Worker 单向同步、飞书失败不影响 PG、附件角色/鉴权等核心链路在 FIX08 已通过真实 PG/Mock 飞书验收，本轮未改其实现，执行以下定向回归与契约审计：

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| 小程序契约审计 | exit 0；`cutover_ready=true`；Express v1 路由 36；非 v1 调用 0、未匹配 0、契约违规 0；迁移矩阵 24/24、缺口 0 | `evidence/wp-c/audit-miniprogram-mobile-calls.json` |
| 培训作废路由/审计/Outbox 单元测试 | PASS | `evidence/wp-c/jest-core-permission-targeted.json` |
| 角色权限矩阵契约 | PASS | 同上 |
| 小程序环境地址隔离（local/test 不访问生产域名、production 显式启用） | PASS | 同上 |
| 培训子路由/组织范围回归 | PASS | 同上 |
| 合计 | **5 suites / 118 tests PASS** | `jest-core-permission-targeted.log` |

核心架构事实（FIX08 已真实验证，本轮复核无变化）：PG 为唯一正式业务底座；Express `/api/mobile/v1/*` 为移动端统一入口；Outbox 与业务同事务；飞书仅异步展示副本；Worker 同步链无反向写 PG SQL；未绑定有效员工的微信用户不能取得业务权限；小程序请求不直连 PG。本轮未新增任何 npm 依赖。

## 2. WP-D 培训作废入口核对

### 2.1 后端 API、权限与真实 PG 事务

`POST /api/mobile/v1/activities/:id/void` 已在 FIXUP01/FIX08 验证：401/403/404/400/200/409、双请求并发仅一方成功、`SELECT ... FOR UPDATE` 行锁阻塞、`sync_revision` 递增、业务作废与 1 条 `void` Outbox 同事务、Outbox 失败注入完整回滚、不产生重复同步事件。可靠，无需改动。

### 2.2 PC 端与小程序入口核查

- 候选前端源码检索：`安全看板vben`、`miniprogram` 中均无 `mobile/v1/activities`、`voidActivity`、`/void` 调用或 UI 入口。原状态为：**后端有作废 API，但 PC 和小程序都没有可用操作入口**；仅靠未挂载 UI 的移动 API 不能满足“管理端可安全完成业务闭环”的要求。
- 因此本轮补齐**管理端最小可用入口**，没有绕过后端权限、事务和审计：
  1. `server/routes/training/main.js` 新增 `POST /api/training/activities/:id/void`（PC 管理端 Express 路由）：要求有效登录令牌 + `admin` 或 `hse_manager` 角色 + 账号绑定有效未删除员工 + 具有 `hse:mobile:activity:review` 权限；调用同一个 `voidActivityWithOutbox` 服务，沿用真实 PG 事务、行锁、`sync_revision`、Outbox 与错误语义（401/403/404/409）。
  2. `server/scripts/void-activity.cjs` 新增受控 CLI：必须显式设置 `HSE_ADMIN_API_BASE`、`HSE_ADMIN_USERNAME`、`HSE_ADMIN_PASSWORD`；先 `/api/auth/login` 再调用上述 PC 路由；非本机地址强制 HTTPS；不直连 PG、不打印密码/令牌。
- **小程序端培训作废页面**：不强制本轮开发，列入上线后迭代清单（`09-POST-LAUNCH-ITERATION-BACKLOG.md`）。前提是业务部门确认培训作废可由 PC 管理端受控 CLI/API 完成；若业务要求一线用户在微信小程序内自助作废，则该项升级为上线前必须实现的最小 UI 入口。

### 2.3 真实 Express + PG + CLI 验证（`evidence/wp-d/pc-void-cli-e2e.json`，8/8 PASS）

| 测试 | 结果 |
| --- | --- |
| Express 真实启动、`/api/health` 可探测 | PASS（端口 3102，测试后已关闭） |
| `hse_manager` / `production` 测试账号真实登录 | PASS（200） |
| 无令牌调用 PC 作废路由 | PASS（401） |
| `production` 角色调用 | PASS（403，正式记录仍 `active`） |
| `hse_manager` 调用 | PASS（200；PG `record_status=voided`、`sync_revision 1->2`、Outbox `void` 1 条） |
| 重复作废 | PASS（409 `ACTIVITY_ALREADY_VOIDED`，无重复 Outbox） |
| 受控 CLI 登录并调用 PC 路由作废 | PASS（exit 0；PG 已作废、Outbox 1 条；stdout 不含密码/令牌） |
| CLI 未设置 API base | PASS（拒绝执行，不默认连接任何环境） |

首次失败日志保留：`evidence/wp-d/pc-void-cli-run1-failed.log`（首版路由未查询 PC 账号员工身份导致 403；修正为按 `users.employee_id` 查有效员工后通过）。
