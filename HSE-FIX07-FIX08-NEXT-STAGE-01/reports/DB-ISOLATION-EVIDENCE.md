# 数据库隔离证据

## 隔离实例身份（只读查询）
- 数据目录：`F:/hse-fix08-preview/pgdata`
- 监听：`127.0.0.1:55432`
- 版本：PostgreSQL 17.10（`D:\PostgreSQL\17\bin`）
- 证据文件：`evidence/pg-isolation-identity.txt`
- 隔离数据库：`test_hse_baseline`、`test_hse_wpc`、`test_hse_fix07`、`test_hse_fix08`

## 门控与环境
- 测试进程显式设置：`ALLOW_INTEGRATION_TESTS=true`、`NODE_ENV=test`、`DB_HOST=127.0.0.1`、`DB_PORT=55432`、`DB_USER=postgres`、`DB_NAME=DB_DATABASE=R03_TEST_PG_DBNAME=test_hse_baseline`（或 `test_hse_wpc`）；无真实 `DB_PASSWORD`，未读取 `.env`。
- 每次连接经 WP-A 门控与连接后身份核验（数据库名、回环地址、端口、数据目录）。
- 未使用 `safety_dashboard`；未连接或写入腾讯云正式 PostgreSQL；未触碰本机 5432 实例（`F:/hse-sprint07/pgdata`）。

## 数据库初始化证据
- `test_hse_baseline` 从空库 bootstrap：`verify.ok=true`，18/18 表、15/15 列、4/4 索引，日志 `logs/bootstrap-baseline-fresh.log`。
- 重复 bootstrap：五步 `already_applied`，日志 `logs/bootstrap-baseline-repeat.log`。
- `test_hse_wpc` 从空库 bootstrap 后执行 WP-C，8/8 场景通过，日志 `logs/bootstrap-wpc.log`、`logs/worker-e2e.log`。

## 限制
- 所有数据均为本地测试夹具或 Mock，不含生产数据或生产密钥。
- `test_employee_township_mapping` 是测试专用视图，不是生产权威映射表。