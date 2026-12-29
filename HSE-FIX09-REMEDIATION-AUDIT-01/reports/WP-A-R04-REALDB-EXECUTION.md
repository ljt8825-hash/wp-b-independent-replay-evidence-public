# WP-A 六个 r04 数据库脚本逐一真实执行报告

结论：**6/6 PASS**（均为隔离 PostgreSQL 55432、独立数据库、显式环境变量、真实执行，不是语法检查或静态搜索）。

## 1. 隔离与执行方式
- 本机独立实例：`127.0.0.1:55432`，数据目录 `F:/hse-fix08-preview/pgdata`（PostgreSQL 17.10）。
- 统一环境：`ALLOW_INTEGRATION_TESTS=true`、`NODE_ENV=test`、`DB_HOST=127.0.0.1`、`DB_PORT=55432`、`DB_USER=postgres`、无真实 `DB_PASSWORD`；每个脚本显式 `DB_NAME=DB_DATABASE=R04_TEST_DB=<独立库>`。
- 每个库先由 `server/db/bootstrap-test-schema.cjs --verify` 从空库建立测试基线，再仅在该隔离库内应用 `server/r04-modules/repository/sql-drafts/*.sql` 测试夹具表（DRAFT 文件，不写入 `schema_migrations`，不进入生产迁移）。
- 连接统一经 `createIsolatedTestPool()` → 共享 integration gate → 连接后身份核验；FIX09 已增强为对连接池每条新物理连接（Promise 与回调路径）各核验一次。
- 未连接正式 PG、未读取真实 `.env`、未使用生产数据。

## 2. 六项逐项结果
| # | 脚本 | 独立数据库 | 用例结果 | 退出码 | 日志 |
|---|---|---|---|---|---|
| 1 | `server/r04-modules/repository/test-p03-wpa-realdatabase.cjs` | `test_hse_r04_wpa` | total=12 pass=12 fail=0 | 0 | `logs/r04-test_hse_r04_wpa.log` |
| 2 | `server/r04-modules/t1-patrol/test-p03-wpb-realdatabase.cjs` | `test_hse_r04_wpb` | total=8 pass=8 fail=0 | 0 | `logs/r04-test_hse_r04_wpb.log` |
| 3 | `server/r04-modules/t2-hazard/test-p03-wpc-realdatabase.cjs` | `test_hse_r04_wpc` | total=9 pass=9 fail=0 | 0 | `logs/r04-test_hse_r04_wpc.log` |
| 4 | `server/r04-modules/t3-training/test-p03-wpd-realdatabase.cjs` | `test_hse_r04_wpd` | total=10 pass=10 fail=0 | 0 | `logs/r04-test_hse_r04_wpd.log` |
| 5 | `server/r04-modules/t4-induction/test-p03-wpe-realdatabase.cjs` | `test_hse_r04_wpe` | total=8 pass=8 fail=0 | 0 | `logs/r04-test_hse_r04_wpe.log` |
| 6 | `server/r04-modules/t5-home/test-p03-wpf-realdatabase.cjs` | `test_hse_r04_wpf` | total=10 pass=10 fail=0 | 0 | `logs/r04-test_hse_r04_wpf.log` |

六项合计 57 项断言全部 PASS。无 `BLOCKED_BY_FIXTURE`、无 `FAIL`。初始库/夹具 bootstrap 日志见 `logs/bootstrap-test_hse_r04_wp*.log`、`logs/ddl-test_hse_r04_wp-*.log`。

## 3. 清理结果
每个脚本自带运行前清理；运行后执行统一测试库清理并核验：
- 清理后六个库：`employee=0`、非种子 `users=0`、`training_activity_records=0`、`r04_induction_records=0`、`r04_grid_inspection_records=0`、`r04_hazard_transition_audit=0`、`pg_sync_outbox=0`。
- 仅保留 migration 001 种子 `users.id=1 admin`。
- 记录：`logs/r04-cleanup.txt`。

## 4. 脚本缺陷与边界
- 六个脚本原先均偏向同一默认库名 `test_hse_r04_p03_01`，本轮通过显式 `DB_NAME/R04_TEST_DB` 做到“一脚本一独立库”，未改脚本默认值。
- 六个脚本自身运行后不清理测试数据（仅运行前清理），本轮由测试编排层统一清理并留证；建议后续在脚本 `finally` 中补充后置清理（本轮未改，避免扩大代码范围）。
- r04 表仍为 DRAFT 夹具，不代表生产正式迁移已完成。