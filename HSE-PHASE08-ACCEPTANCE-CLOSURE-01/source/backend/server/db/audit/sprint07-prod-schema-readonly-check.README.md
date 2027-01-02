# Sprint-07 WP-C：生产 PG Schema 只读核验包（使用说明）

> 状态：`EXTERNAL_BLOCKED` / `NOT_VERIFIED`（无生产只读账号，Sprint-07 未连接生产库、未执行任何生产语句）
> 本包只提供**可直接执行的只读核验 SQL 与解读规则**；不含任何迁移、DDL、DML 或配置修改。

## 1. 文件清单

| 文件 | 说明 |
| --- | --- |
| `server/db/audit/sprint07-prod-schema-readonly-check.sql` | 唯一只读核验 SQL（Sprint-07 WP-C 正式版），仅含 `BEGIN TRANSACTION READ ONLY;` + `SELECT/WITH` + `ROLLBACK;` |
| `server/db/audit/sprint07-prod-schema-readonly-check.README.md` | 本说明 |
| `server/db/audit/t3-prod-readonly-check-draft.sql` | Sprint-06 T3 草案（保留未改动，T3 审计测试依赖其头部声明） |

## 2. 执行前提与命令（需生产只读账号 + 运维授权）

1. 由运维在生产数据库创建**只读账号**（仅 `SELECT`；不得授予 `INSERT/UPDATE/DELETE/DDL` 权限）。
2. 推荐使用 psql，整个文件在单个 `READ ONLY` 事务内执行，末尾 `ROLLBACK`，任何写操作会被 PostgreSQL 服务端直接拒绝：

```bash
psql "host=<PROD_HOST> port=5432 dbname=<PROD_DB> user=<READONLY_USER> sslmode=require" \
     -X -v ON_ERROR_STOP=1 -P pager=off \
     -f server/db/audit/sprint07-prod-schema-readonly-check.sql \
     > sprint07-prod-schema-readonly-result-$(date +%Y%m%d%H%M%S).log 2>&1
```

3. 执行结果（整份 log）作为生产 Schema 现场证据回传；未拿到只读账号前，本项保持 `NOT_VERIFIED`。
4. 文件内第 11 段之后的可选区块（O1-O3）默认全部被 `--` 注释，仅在 1-10 段确认对应表/列存在并经授权后才可单独取消注释执行；O1（schema_migrations 行）默认不执行以避免表缺失时报错。

## 3. 检查范围（对应 SQL 段落）

| SQL 段 | 检查内容 |
| --- | --- |
| 0 | 会话/数据库/只读状态确认（`transaction_read_only` 必须为 `on`） |
| 1 | 001-010 迁移涉及 14 张表的存在性与分类 |
| 2 | `public` 全部表列：类型、长度、精度、可空性、默认值 |
| 3 | 主键 / 外键 / 唯一约束 / CHECK 约束及验证状态 |
| 4 | 全部普通索引 / 唯一索引 / 部分索引定义 |
| 5 | 010 期望 31 列逐列比对（类型/长度/可空性/默认值） |
| 6 | 010 期望 11 个索引的存在性及归属表 |
| 7 | 关键字段：`township` / `location` / `review_result` / `category` / `status` / 员工、培训、微信绑定、附件、Outbox、审计、账本等 |
| 8 | `hazardService.ensureTables()` 运行期新增列（14 列）及运行期建表（`hazard_attachments` / `hazard_versions`）与 001-010 正式迁移的差异 |
| 9 | `schema_migrations` 存在性与列结构（仅目录查询，不直接读表） |
| 10 | 010 来源账本 `migration_010_created_objects` 存在性（Sprint-07 WP-A 新增） |
| 12 | 生产只读核验状态占位（固定 `NOT_VERIFIED`） |
| O1-O3（默认注释） | 账本版本行、hazards 关键列空值计数、010 来源账本对象清单 |

## 4. 差异分类与处置口径

| 分类 | 含义 | 处置 |
| --- | --- | --- |
| `COMPATIBLE` | 对象/列/类型/可空性与正式迁移 SQL 一致 | 无需动作，归档证据 |
| `NEEDS_MIGRATION` | 正式迁移（001-010）已定义但生产库缺失 | 生成单独迁移方案 + 审批 + 备份 + 演练后由授权窗口执行；本轮不执行 |
| `BUSINESS_CONFIRMATION_REQUIRED` | 与正式迁移定义不一致：历史列类型/长度不同、运行期 `ensureTables()` 漂移、旧版 010 已执行等 | 业务 + 研发确认以哪套为准；确认前不得自动改列/改类型 |
| `BLOCKED` | 会阻断迁移 010 或回滚安全（典型：旧 `hazards` 缺少 `township`，`idx_hazards_township` 创建失败；或无法确认 010 来源账本） | 停止对生产执行 010；先补齐历史结构或走补偿方案，重新评审 |
| `NOT_VERIFIED` | 尚未在生产库实际核验（无只读账号） | 获取只读账号后执行本 SQL 并回填本分类 |

### 关键已知差异（需生产核验确认）

1. **`hazards.location`**：010 定义 `varchar(128)`，`hazardService.ensureTables()` 运行期 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS location VARCHAR(255)`。生产实际长度按 SQL 第 5/7 段结果判定：128 → `COMPATIBLE`；255 或其它 → `BUSINESS_CONFIRMATION_REQUIRED`；缺失 → `NEEDS_MIGRATION`。
2. **`hazards.review_result`**：010 为 `varchar(24)`，`ensureTables()` 为 `varchar(32)`；处置同上。
3. **`hazards.township` 缺失**：直接 `BLOCKED`（010 索引依赖）；需先确认历史补齐方案。
4. **`ensureTables()` 新增但 001-010 未定义**：`related_risk_id`、`risk_level`、`finder_id`、`responsible_id`、`corrector_id`、`hazard_type`、`grid_id`、`rectification`、`reviewer_id`、`rectify_date`、`review_date`、`deadline_days`，以及表 `hazard_attachments`、`hazard_versions`。生产若缺失，分类 `NEEDS_MIGRATION`，但本轮不自动迁移。
5. **旧版 010 已执行但无来源账本**：第 10 段 `provenance_table_exists = false` 且 `schema_migrations` 含 010 → `BUSINESS_CONFIRMATION_REQUIRED`；此时不得按 WP-A 回滚脚本回滚（回滚脚本会 fail-closed 拒绝）。
6. **旧 `sql/unified_schema.sql` 口径**：`hazards.township` 32 / `category` 32 / `status` 16 与 010 的 64 / 64 / 24 不同；生产实际长度按第 2/5/7 段核验，不一致记 `BUSINESS_CONFIRMATION_REQUIRED`。

## 5. 本地验证证据（非生产）

- `evidence/wp-c/readonly-sql-dryrun-isolated-db.log`：在隔离 PG 17（F 盘，`127.0.0.1:5433`，库 `test_sprint07_wpc_01`，已应用 001-010）只读 dry-run，exit=0，588 行输出。
- `evidence/wp-c/readonly-sql-static-check.json/.log`：静态安全审计 8/8 通过（仅 BEGIN/ROLLBACK/SELECT/WITH，无 DDL/DML/临时表/配置修改）。
- 以上均为**隔离库 dry-run 与静态校验**，不代表生产真实验证；生产结果状态保持 `NOT_VERIFIED` / `EXTERNAL_BLOCKED`。