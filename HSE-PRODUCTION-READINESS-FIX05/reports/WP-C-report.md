# WP-C 报告：生产 PG 只读预检、备份恢复与正式迁移上线准备（FIX05）

状态：**材料已准备并隔离干跑通过；生产连接/执行 = `EXTERNAL_BLOCKED` / `EXTERNAL_APPROVAL_REQUIRED`**（无生产只读账号，本轮禁止生产写入/DDL/DML/正式迁移）。

## 1. 已交付材料
| 文件 | 说明 |
| --- | --- |
| `reference/WP-C-PRODUCTION-PG-PRECHECK.sql` | 只读预检 SQL（仅 `SET default_transaction_read_only=on` 与 `SELECT`），16 个 section：版本/角色/参数/权限/扩展/schema/表/列/索引/约束/触发器/迁移历史/010 预期 11 索引/同名冲突/预期列/表权限/序列/迁移函数 |
| `reference/WP-C-PRODUCTION-PG-PRECHECK.README.md` | 只读账号最小权限、执行命令、各 section 判定与差异分类规则（`PROD_ONLY`/`MIGRATION_WILL_CREATE`/`CONFLICT`/`MATCH`） |
| `reference/WP-C-BACKUP-RESTORE-RUNBOOK.md` | 生产备份（custom+schema）、SHA256、`pg_restore --list`、行数基线、独立恢复库演练、恢复失败处理、应用/数据库回滚；禁止在生产库做恢复试验 |
| `reference/WP-C-MIGRATION-RELEASE-PACKAGE.md` | 8 步正式上线包：预检→备份→迁移→迁移后目录核验→数据核验→应用切换→监控→回滚；每步含命令、账号、预期结果、失败条件、停止条件；所有正式写操作必须等待单独授权 |

## 2. 已做验证（隔离 PG17，不是生产）
- 环境：本机隔离 PostgreSQL 17.10，`127.0.0.1:5433`，用户 `postgres`，库 `postgres`。
- 命令（只读）：`psql -h 127.0.0.1 -p 5433 -U postgres -d postgres -v ON_ERROR_STOP=1 -f reference/WP-C-PRODUCTION-PG-PRECHECK.sql`
- 结果：exit=0，`transaction_read_only=on`，无任何写操作，16 个 section 全部正常返回（空库基线：对象不存在属预期）。
- 原始日志：`evidence/wp-c/prod-readonly-precheck-isolated-dryrun.log`。
- 注：隔离干跑只证明 SQL 语法/只读事务/查询可执行，不代表生产 PG 已连接或预检通过。

## 3. 生产阻塞与待提供材料
- 缺生产只读账号（账号/密码或连接串、VPN/白名单访问）。账号需：`CONNECT`、`pg_catalog` 读取、`USAGE` on `public` schema；严禁 DDL/DML/建临时表/函数/视图权限。
- 本轮不创建生产只读账号、不连接生产库、不执行 `pg_dump`/`pg_restore`/迁移。
- 需要执行时请提供：生产 PG 只读连接信息（受控渠道）、独立恢复演练库、正式变更窗口与单独书面授权。

## 4. 当前未执行清单（真实状态）
| 项 | 状态 |
| --- | --- |
| 生产 PG 只读预检 SQL 准备 | 已完成并在隔离 PG17 干跑通过 |
| 连接生产 PG 执行只读预检 | `EXTERNAL_BLOCKED`（无生产只读账号） |
| 生产 Schema 与候选迁移差异报告 | `NOT_VERIFIED`（依赖生产只读预检结果） |
| 生产备份/恢复演练 | `EXTERNAL_APPROVAL_REQUIRED`（命令已准备，未执行） |
| 010 正式迁移执行 | `EXTERNAL_APPROVAL_REQUIRED`（本轮禁止） |
