# WP-C 数据库门控与 Schema 初始化独立审计报告

结论：**PASS_WITH_GAPS**。对上一轮新增代码完成源码级审计，发现并修复两项门控薄弱点；直接连接入口、迁移基线与生产差异仍需持续治理。

## 1. 审计对象与结论
| 文件 | 审计结论 |
|---|---|
| `server/scripts/integration-gate.js` | 强制显式 `DB_HOST`/`DB_PORT`/`DB_NAME`；仅回环地址与 55432；连接后校验 `current_database()`、`host(inet_server_addr())`、`inet_server_port()`、`data_directory`；错误不拼接密码。修复：移除 `HSE_TEST_DB_ALLOWED_DATA_DIR` 环境变量覆盖白名单，改固定批准目录，防止环境变量绕过实例身份约束。 |
| `server/config/db.js` | `ALLOW_INTEGRATION_TESTS=true` 时加载期门控失败 `exit(1)`；包装 `pool.connect` 对每条物理连接在 Promise 与回调路径都核验一次；未观察到失败后回退默认连接配置。 |
| `server/r04-modules/isolated-test-db.cjs` | **修复前**只验证 create 时第一条连接，后续新物理连接未校验；**已修复**：WeakSet 记录已核验 client，包装 `pool.connect` 对 Promise/回调两条路径每条新连接核验一次，失败释放并拒绝。 |
| `server/test/r03PgSetup.js` | 要求显式 R03 host/port/dbname，无 5432 默认；校验 `test_` 前缀；仅测试进程绑定测试映射视图。 |
| `server/db/bootstrap-test-schema.cjs` | 支持空库初始化、账本记录、重复执行 `already_applied`、`--verify`；失败时单文件事务回滚，已提交前序步骤可重入；SHA256 写入账本并能发现 SQL 文件变更；`--verify` 查询系统目录核对实际表/列/索引而非仅信账本。 |
| `server/sql/test_baseline_compat.sql` | 仅测试库使用；兼容 `employee.department`/`roster_department`/`users.employee_id` 及测试专用映射视图，不进入生产迁移。 |
| `server/db/migrations/run-migrations.cjs` | 复用共享门控、显式 host/port、连接后核验实例身份；未默认回落 5432。 |

## 2. 直接 `new Pool/new Client` 盘点（共 35 处）
- 已受保护：`config/db.js`、`run-migrations.cjs`、`bootstrap-test-schema.cjs`、`r04-modules/isolated-test-db.cjs`、`scripts/worker-e2e-isolated.cjs`（FIX09 改为复用 `createIsolatedTestPool`）。
- 本轮新加固：`server/test/fix07-statistics-scope-e2e.js` 原硬编码 `127.0.0.1:5432` + `safety_dashboard_dev`，属测试入口绕过；已接入共享门控，默认配置下 `exit 3 BLOCKED_BY_FIXTURE`（日志 `logs/legacy-statistics-e2e-negative.log`），必须显式提供隔离测试端点才可继续。
- 非当前测试基线入口（生产/运维/历史归档脚本）：`scripts/ai05_*`、`backfillEmployeeId.cjs`、`import-employment-relation.cjs`、`migrate_employee_v2.js`、`objectives_enable_01_browser_e2e.cjs`、`objresp_*`、`p2b1e0804_dev_migration.cjs`、`verify-inspection-hazard-*`、`verify-w5-runtime.js`、`workers/feishuOutboxWorker.js` 默认 pool、`scripts/_archive/*`。其中部分带硬编码 5432/默认开发库，**不属于本轮已执行的隔离测试入口**，但作为技术债列入风险清单，后续不得在测试或生产切换中直接复用；生产运行主入口仍为 `config/db.js`。
- 结论：当前实际用于 FIX09 数据库测试的路径（r03-pg、六个 r04、Worker E2E、bootstrap、migrations）均经过共享门控；历史/运维脚本仍存在直接连接，不宣称全仓所有脚本已统一门控。

## 3. 门户测试
`__tests__/db-security-gate.unit.test.js`：**12/12 PASS**（`logs/jest-wpa-gate.log`）。新增负向用例证明环境变量 `HSE_TEST_DB_ALLOWED_DATA_DIR` 不能把 `D:/PostgreSQL/17/data` 加入白名单。

## 4. Schema 基线边界（严禁混淆）
| 分类 | 内容 | 状态 |
|---|---|---|
| 测试 Schema 基线 | `bootstrap-test-schema.cjs` B001-B005 + migration 001 + 测试专用兼容列/映射视图；18 表/15 列/4 索引 | 可空库重复初始化，仅用于隔离测试 |
| 当前运行时代码依赖 Schema | auth/users、file_records、hse_employee_org、employee master v59、training/induction、biz_attachments、pg_sync_outbox、external_record_map 等（由启动/路由/迁移代码引用） | 已由测试基线与单测/集成覆盖一部分，未等于生产完整迁移 |
| 正式生产迁移基线 | 现有生产迁移链与统一发布基线 | 本轮未修改、未连接生产、未验证生产切换 |
| 历史 `unified_schema.sql` | `sys_operation_log` 为旧字段模型（与现行 `server/sql/sys_operation_log.sql`/运行时 `user_id/description` 冲突），且缺前置 `file_records` | 不作为测试基线步骤；仅作历史资产，需单独治理 |

### 迁移顺序建议（不擅自修改生产迁移）
1. 先建立权威迁移台账与基线快照；
2. 将 `file_records` 基础 DDL 提升为正式前置迁移；
3. 以现行 `sys_operation_log` 定义替换/修正 `unified_schema.sql` 历史段落，或正式废止该文件并在迁移说明中标注；
4. 按依赖顺序执行 auth -> sys_operation_log -> employee v59 -> 其余核心表 -> r04 DRAFT 表转正式迁移；
5. 生产权威组织映射表与批准数据单独迁移，不得使用测试视图替代。