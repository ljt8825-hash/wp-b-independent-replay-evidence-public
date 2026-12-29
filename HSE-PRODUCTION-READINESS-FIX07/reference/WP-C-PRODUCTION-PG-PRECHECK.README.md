# WP-C 生产 PostgreSQL 只读预检说明（FIX05）

## 当前状态
- 生产只读账号/连接串未提供，**未连接生产 PG**，生产库结论为 `EXTERNAL_BLOCKED`（缺只读账号与授权）。
- 已在本机隔离 PostgreSQL 17.10 以只读事务完成 SQL 语法干跑（仅目录查询，无业务数据）：`evidence/wp-c/prod-readonly-precheck-isolated-dryrun.log`，exit=0。
- 本 SQL 不创建临时表/函数/视图，仅 `SET`/`SELECT`，全程强制 `default_transaction_read_only=on`。

## 需要的账号与权限（最小权限）
- 角色：独立只读账号（例如 `hse_readonly_precheck`），**禁止 superuser / pg_write_all_data / 写权限**。
- 数据库：`CONNECT`；schema `public`：`USAGE`；业务表：`SELECT`；序列：不需要 `USAGE`/`USAGE` 可不授；`pg_catalog` 默认可读。
- 不授予 `CREATE`、`TEMP`、`INSERT`、`UPDATE`、`DELETE`、`TRUNCATE`、`TRIGGER`、`REFERENCES`；执行前由 DBA 确认 `default_transaction_read_only=on`。
- 连接要求：仅从受控运维出口登录，`sslmode=require`，如需 IP 白名单请加入执行机出口 IP。

## 执行方式
```bash
export PGPASSWORD='<只读账号密码，不落盘>'
psql "host=<生产只读地址> port=5432 dbname=<生产库> user=hse_readonly_precheck sslmode=require" \
  -v ON_ERROR_STOP=1 -P pager=off \
  -f WP-C-PRODUCTION-PG-PRECHECK.sql > prod-readonly-precheck-$(date +%Y%m%d%H%M%S).out 2>&1
```
执行后保留 `.out` 原文、退出码、执行人/时间/只读账号名（**不得记录密码**）。

## 输出段落与判定要点
- `00_environment`：PG 版本、只读事务开关（必须为 on）、时间。
- `01_settings`：关键参数（max_connections/shared_buffers/wal_level/archive_mode/TimeZone 等）。
- `02_roles_privileges`：当前角色权限自查（应仅 CONNECT/USAGE/SELECT；`is_superuser` 应为 off）。
- `03_extensions`：所需扩展及版本（如 pgcrypto 等按候选依赖核对）。
- `04_schemas` / `05_tables` / `06_columns` / `07_indexes` / `08_constraints` / `09_triggers`：生产 Schema 基线快照。
- `10_migration_history_objects`：迁移历史表/对象清单。
- `11_expected_010_indexes`：010 预期 11 个索引（含 3 个唯一部分索引）在生产是否存在及实际定义。
- `12_named_index_conflicts`：同名索引跨表/schema 冲突清单；`name_count>1` 必须视为阻断，需人工确认归属。
- `13_expected_010_columns`：010 涉及基础表关键列及 `mobile_dispatch_tasks` 新表列存在性/类型。
- `14_table_privileges_for_current_role`：确认只读账号无写权限（can_insert/update/delete/truncate 应全 false）。
- `15_sequences` / `16_functions_triggers_required`：识别 010 可能依赖的迁移/指纹函数（若存在需核对函数体来源）。

## 差异报告生成规则
将 `05/06/07/08` 与候选 010 在隔离库执行后的快照（`evidence/wp-a` 隔离库）做 diff：
1. 生产独有表/列/索引/约束记为 `PROD_ONLY`；
2. 候选 010 新增对象且生产中不存在记为 `MIGRATION_WILL_CREATE`；
3. 同名但定义不同/类型不同/索引不同记为 `CONFLICT`，必须阻断正式迁移；
4. 无差异对象记为 `MATCH`。
本文件只提供 SQL 与规则，**生产差异报告需在获得只读账号后执行并归档**，当前不得伪造生产结论。
