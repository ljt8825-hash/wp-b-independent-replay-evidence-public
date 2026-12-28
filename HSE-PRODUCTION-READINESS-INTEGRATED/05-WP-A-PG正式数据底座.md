# WP-A：PostgreSQL 正式数据底座报告

## 一、本轮状态

- 010 迁移及回滚 SQL 定义（FIX02 已完成的完整索引核验）本轮**未改动**，在干净检出候选 `f369629...` 上重新执行隔离验证全部通过。
- 状态：`ISOLATED_VALIDATION_PASS`（隔离 PG）；生产状态 `NOT_VERIFIED`。

## 二、010 完整索引定义核验（已具备并复验）

FIX02 基线中的 `010_r04_mobile_v1_operations.sql` 与 `rollback/010_r04_mobile_v1_operations_down.sql` 使用 PostgreSQL 系统目录（`pg_class`/`pg_index`/`pg_opclass`/`pg_opfamily`/`pg_namespace`/`pg_collation`/`pg_attribute`/`pg_am` 等）对以下属性做结构化比较，而非仅比较索引名或 `pg_get_indexdef` 文本：

1. 所属表、唯一性、是否有效索引、btree 访问方法；
2. 键字段名称及顺序、INCLUDE 列数量与顺序；
3. 部分索引谓词；
4. 键字段操作符类（`indclass`）及命名空间、默认 opclass 按字段数据类型解析（如 varchar→text_ops、bigint→int8_ops）；
5. 排序规则（`indcollation`）及预期默认排序规则；
6. 排序选项 `indoption`（ASC/DESC、NULLS FIRST/LAST）；
7. 索引状态 `indisvalid`、`indisready`、`indislive`；
8. 表达式索引识别（拒绝非预期表达式定义）。

迁移规则（源码与测试覆盖）：
- 目标表同名索引定义完全一致：保留，不登记来源；
- 同名索引属于其他表、关键属性任意不一致、同名对象不是索引、来源不确定：明确报错并整笔事务回滚（fail-closed）；
- 正常创建的索引精确登记到 `public.migration_010_created_objects` 来源账本。

回滚规则（源码与测试覆盖）：
- 只有来源账本确认由 010 创建且当前完整定义仍与 010 预期一致，才允许删除；
- opclass、collation、DESC/NULLS、valid/ready/live、归属表、表达式/INCLUDE 等任一改变：拒绝删除，零 DDL，保留账本与对象；
- 账本缺失或含账本外索引名：无法确认来源，拒绝删除；
- 不将 FIX01 已建立的历史既有索引误判为 010 创建。

## 三、隔离 PostgreSQL 验证结果

### 1. 010 索引完整定义与回滚安全专项（38 项）

- 干净检出：`evidence/wp-b/clean-final/wp-a-b-index-tests.log` 与 `.json`：**38/38 PASS，exit 0**。
- 集成 worktree：`evidence/wp-b/wp-a-b-index-tests.log` 与 `.json`：**38/38 PASS，exit 0**。
- 覆盖重点：T01–T38 包括 opclass 不同、collation 不同、DESC/NULLS 不同、表达式索引、INCLUDE 列、valid/ready/live、被人工替换后拒绝回滚、循环末尾冲突整事务回滚、账本外对象、归属变化、重复迁移/重复回滚幂等、11 个索引精确登记来源等；全部基于真实隔离 PostgreSQL 执行，不以静态字符串断言替代。

### 2. 全链 001→010 迁移、010 回滚与重新应用

隔离库：本地 PostgreSQL 17 端口 5433（非生产），新建 `test_prod_readiness_integration_20261228`；预置 `public.users`/`public.employee` 基表以匹配迁移依赖。

| 阶段 | 结果 | Schema 指纹 | 对象计数（表/列/索引/约束/外键） |
|---|---|---|---|
| 001→010 全部应用 | exit 0，`schema_migrations` 记录 001/005–010 | `700ea20d226d920e6b50b29b6dce3b14f27f3aa6f40b59c6704985feccd7a3d3` | 18 / 293 / 70 / 75 / 15 |
| 执行 `--down 010` | exit 0，返回 `{"version":"010","status":"rolled_back"}` | `a2baf0cf99a2812489057c59bb798f1e3d30d98b3f5f6ca97543769ad075202a` | 17 / 244 / 58 / 72 / 15 |
| 重新 `--up` 010 | exit 0，仅应用 010（幂等） | `700ea20d226d920e6b50b29b6dce3b14f27f3aa6f40b59c6704985feccd7a3d3` | 18 / 293 / 70 / 75 / 15 |

原始日志：`evidence/wp-a/migrate-up-001-010.log`、`rollback-010.log`、`migrate-reapply-010.log`、`migration-status-final.log`、对应 schema inventory JSON。

### 3. 生产只读预检 SQL

- 已存在：`server/db/audit/sprint07-prod-schema-readonly-check.sql`（只读事务；覆盖 001–010 表/列/约束/索引、010 预期 11 索引、来源账本等）与 README（参考副本在 `reference/`）。
- 在隔离库 dry-run 通过：`evidence/wp-a/readonly-precheck-sql-dryrun-on-isolated.log`；输出状态 `NOT_VERIFIED`（明确因无生产只读账号/未连接生产库）。
- 已知需生产执行时核对的差异（来自 README）：生产 `hazards.location`、`hazards.review_result` 与 010 定义长度差异；`hazards.township` 缺失会阻断 010；`ensureTables()` 运行期新增列/表与 001–010 漂移；旧 010 已执行但无来源账本时不得按 WP-A 回滚脚本回滚。

## 四、业务/事务/连接池检查结果

- 业务数据与 Outbox 同事务：由 `sprint05-pg-outbox-chain.test.js` 在隔离 PG 上验证 3/3 通过（详见 WP-C）。
- 重复提交/并发写入/幂等/事务回滚：移动端 v1 测试 13/13、Outbox Runtime 13/13、附件 GC 并发两阶段测试 6/6 覆盖。
- 连接池/断线恢复/超时：Outbox Runtime 架构支持外部 Pool 与独立子进程，租约/重试/超时由 13 项 PG 运行时测试覆盖；生产连接池参数与生产网络环境未验证。
- 未连接或修改生产 PG，未执行任何生产 DDL/DML、迁移或回滚。

## 五、结论

- 本地隔离能力：`ISOLATED_VALIDATION_PASS`。
- 生产门禁：`NOT_VERIFIED` / `EXTERNAL_APPROVAL_REQUIRED`（需只读账号与授权后执行生产只读预检 SQL）。
- 不满足生产上线条件，不得将隔离结果表述为生产已验证。