# 代码变更清单（FIX09）

- 独立 worktree：`F:\hse-fix09\worktrees\fix09`（G 盘原工作区未改）
- 候选分支：`fix/fix09-remediation-audit`
- 基线 SHA：`79bbfd77aeb70b1f60b1d41be84007f88efac3d0`
- 候选提交 SHA：`59d3a6760c5503574116e5c122ac876e2f48672c`
- 变更文件数：11（+126 / -58），无新增依赖、未改 package-lock。
- 未修改 main、PR #7、G 盘、D 盘；未推送业务代码。

## 文件清单
1. `server/services/attachmentService.js`：`employee_induction` 附件授权先校验目标员工权威乡镇映射，缺失/异常一律拒绝，防止本人/全局角色在无映射时默认放行；未扩大角色权限。
2. `server/scripts/integration-gate.js`：移除 `HSE_TEST_DB_ALLOWED_DATA_DIR` 覆盖白名单，固定批准实例目录，封堵环境变量绕过。
3. `server/r04-modules/isolated-test-db.cjs`：连接池每条新物理连接（Promise/回调）均做一次连接后身份核验，失败释放并拒绝。
4. `server/scripts/worker-e2e-isolated.cjs`：移除自建 `new Pool`，统一复用 `createIsolatedTestPool`（共享门控 + 逐连接核验）。
5. `server/test/fix07-statistics-scope-e2e.js`：历史 dev E2E 接入共享门控，禁止硬编码 5432/`safety_dashboard_dev`；未显式提供隔离端点时 exit 3 拒绝。
6. `server/__tests__/db-security-gate.unit.test.js`：新增数据目录白名单不可被环境变量覆盖的负向用例（11→12）。
7. `server/__tests__/fix01-attachment-authz.unit.test.js`：为 VIEWER_QS 补员工 5030→青山镇映射夹具（未改断言）。
8. `server/__tests__/r03-attachments.unit.test.js`：FakeDb 支持真实映射查询并按员工夹具派生唯一映射；测试进程显式设置 `R04_ORG_MAPPING_TABLE`（未改断言）。
9. `server/__tests__/r03-pg/r03Closure.integration.test.js`：B1 管理员员工部门夹具改为 `测试镇片区`（未改断言）。
10. `server/__tests__/r03-pg/r03Core.integration.test.js`：B3 员工夹具改为 `测试镇片区`（未改断言）。
11. `server/__tests__/r03-pg/r03Fix02.integration.test.js`：B5 非全局审核者夹具绑定青山镇员工权威映射（未改断言）。

## 未改
- 未改评分实现、未改 `violationAdapter.unit.test.js` 期望（WP-E 待裁决）；
- 未改 Worker 生产业务逻辑；
- 未改生产迁移文件/生产 Schema；r04 DRAFT 表仅应用于隔离测试库；
- 未改 package.json/package-lock.json。