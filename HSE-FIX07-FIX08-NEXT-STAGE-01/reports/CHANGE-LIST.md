# 代码变更清单

- 仓库工作树：`F:\hse-fix07-test\worktrees\fix07`（G 盘原工作区未改动）
- 候选分支：`fix/fix07-fix08-next-stage`
- 基线：`e8c9e01c390248666f98b08cabb4f9106ec3f00d`
- 候选提交：`79bbfd77aeb70b1f60b1d41be84007f88efac3d0`
- 未修改 main、PR #7、G 盘原始工作区、D 盘小程序；未推送业务代码。

## 修改/新增文件（16 个）
- `server/scripts/integration-gate.js`（改）：fail-closed 显式端点、批准地址/端口、连接后身份核验、不泄露密码
- `server/config/db.js`（改）：测试模式门控 + pool.connect 物理连接身份核验（Promise/回调兼容）
- `server/db/migrations/run-migrations.cjs`（改）：显式主机/端口与身份核验
- `server/test/r03PgSetup.js`（改）：显式 R03 测试端点、校验 test_ 前缀、绑定测试映射视图
- `server/r04-modules/isolated-test-db.cjs`（新增）：统一隔离测试连接池
- `server/r04-modules/repository/test-p03-wpa-realdatabase.cjs`（改）
- `server/r04-modules/t1-patrol/test-p03-wpb-realdatabase.cjs`（改）
- `server/r04-modules/t2-hazard/test-p03-wpc-realdatabase.cjs`（改）
- `server/r04-modules/t3-training/test-p03-wpd-realdatabase.cjs`（改）
- `server/r04-modules/t4-induction/test-p03-wpe-realdatabase.cjs`（改）
- `server/r04-modules/t5-home/test-p03-wpf-realdatabase.cjs`（改）
- `server/__tests__/db-security-gate.unit.test.js`（新增）：11 项门控正负向测试
- `server/sql/file_records_base.sql`（新增）：file_records 基础表定义
- `server/sql/test_baseline_compat.sql`（新增）：测试库兼容列 + 测试专用权威映射视图
- `server/db/bootstrap-test-schema.cjs`（新增）：可重复 schema 初始化与核验
- `server/scripts/worker-e2e-isolated.cjs`（新增）：Worker 本地 Mock E2E 验证

## 未改动
- 未改业务评分实现、未改 `violationAdapter.unit.test.js` 期望；
- 未改 Worker 业务逻辑、Outbox 架构；
- 未新增依赖或安装软件。