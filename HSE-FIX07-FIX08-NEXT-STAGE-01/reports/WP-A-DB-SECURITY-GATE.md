# WP-A 数据库安全门控加固报告

结论：**PASS（代码与 11 项负向/正向自动化测试通过；六个硬编码 5432 脚本已全部移除硬编码并接入共享门控）**。

## 1. 基线与安全边界
- 独立 worktree：`F:\hse-fix07-test\worktrees\fix07`
- 基线：`e8c9e01c390248666f98b08cabb4f9106ec3f00d`
- 候选分支：`fix/fix07-fix08-next-stage`
- 候选提交：`79bbfd77aeb70b1f60b1d41be84007f88efac3d0`
- 独立 PostgreSQL：`F:\hse-fix08-preview\pgdata`，`127.0.0.1:55432`，PostgreSQL 17.10
- 未连接腾讯云正式 PG；未读取真实 `.env`；未修改 G 盘、D 盘、5432 实例、主分支或 PR #7。

## 2. 实现内容
- `server/scripts/integration-gate.js`
  - 要求显式 `DB_HOST`、`DB_PORT`、`DB_NAME`；缺省即拒绝。
  - 仅允许 `127.0.0.1` / `::1` / `localhost`；测试库仅允许 `test_*` 或 `*_test`；拒绝 `safety_dashboard`。
  - 仅允许批准测试端口 `55432`，显式拒绝 5432 及其他端口。
  - 连接后核验 `current_database()`、`host(inet_server_addr())`、`inet_server_port()`、`data_directory`；身份不一致立即终止，审计错误不包含密码。
  - 支持 `HSE_TEST_DB_ALLOWED_DATA_DIR` 显式指定批准实例数据目录。
- `server/config/db.js`
  - `ALLOW_INTEGRATION_TESTS=true` 时加载阶段执行门控，失败 `process.exit(1)`。
  - 包装 `pool.connect`，对每条物理连接执行一次连接后身份核验（兼容 Promise 与回调获取 client）。
- `server/db/migrations/run-migrations.cjs`
  - 复用共享门控；使用显式 `DB_HOST` / `DB_PORT`，不再默认 `127.0.0.1:5432`；连接后核验实例身份。
- `server/test/r03PgSetup.js`
  - 要求显式 `R03_TEST_PG_HOST/PORT/DBNAME`（或 `DB_HOST/PORT/NAME`），校验 `test_` 前缀；无默认 5432。
- 新增 `server/r04-modules/isolated-test-db.cjs`：`createIsolatedTestPool(dbName)` 统一走共享门控与连接后身份核验，缺失/非法配置拒绝。
- 六个 r04 硬编码脚本全部替换：
  - `repository/test-p03-wpa-realdatabase.cjs`
  - `t1-patrol/test-p03-wpb-realdatabase.cjs`
  - `t2-hazard/test-p03-wpc-realdatabase.cjs`
  - `t3-training/test-p03-wpd-realdatabase.cjs`
  - `t4-induction/test-p03-wpe-realdatabase.cjs`
  - `t5-home/test-p03-wpf-realdatabase.cjs`
  - 结果：以上文件 `port: 5432` / `new Pool(` 硬编码匹配为 0，统一调用 `createIsolatedTestPool`。
- 新增 `server/__tests__/db-security-gate.unit.test.js`（11 项）。

## 3. 自动化测试结果
命令：`npx jest __tests__/db-security-gate.unit.test.js --runInBand`
结果：`1 passed / 11 tests passed`，日志 `logs/jest-wpa-gate.log`。

覆盖：远程 DB_HOST 拒绝、缺少 DB_HOST 拒绝、缺少 DB_PORT 拒绝、5432 拒绝、非批准端口拒绝、非 test_ 库拒绝、未授权运行拒绝、连接后数据库/主机/端口/数据目录身份不一致拒绝、错误信息不泄露密码、合法隔离实例放行。

## 4. 遗留说明
六个 r04 脚本本轮完成静态去除硬编码与门控接入，**未逐一执行**（超出本轮实际执行范围，且其所需模型/夹具未包含在 r03-pg 46 项测试内）；不得据此宣称六个脚本已通过运行测试。