# WP-B：腾讯云 PostgreSQL 只读预检报告

## 1. 本轮工作

- 基于 FIX05 的 16 节只读预检 SQL 生成 FIX06 强化版：`reference/WP-B-PRODUCTION-PG-READONLY-PRECHECK.sql`。
- 强化项：`ON_ERROR_STOP=1`；`SET statement_timeout='10s'`；`SET lock_timeout='3s'`；`SET idle_in_transaction_session_timeout='120s'`；显式 `BEGIN TRANSACTION READ ONLY;`；末尾 `ROLLBACK;` 并执行 `17_readonly_session_end` 校验 `transaction_read_only=on`。
- 连接超时由 psql 连接串 `connect_timeout=5` / `PGCONNECT_TIMEOUT=5` 控制；Windows 隔离 PG 不支持 `client_connection_check_interval`，已移除以避免兼容问题。
- 静态审计：`evidence/wp-b/readonly-sql-static-audit.json`。识别 24 条语句，首关键字仅 SELECT/WITH/SET/BEGIN/ROLLBACK；临时表/DDL/DML/写变量/违规 psql 元命令 findings=0；只读事务、ON_ERROR_STOP、三类 timeout 保护均为 true。
- 隔离干跑：本机隔离 PostgreSQL 17.10 `127.0.0.1:5433`（测试库，非生产）执行退出码 0，完成 17 节并验证回滚后 `transaction_read_only=on`，日志见 `evidence/wp-b/readonly-precheck-isolated-dryrun.log`。

## 2. 生产预检能力与阻断

- 本地环境变量 `DB_HOST / DB_PASSWORD / PGPASSWORD / PROD_PG_URL` 均为 False。
- 腾讯云只读盘点 `prod_readonly_env_present=0`，无可用生产 PG 只读凭据。
- 未尝试绕过权限、未连接生产 PG、未执行任何生产 SQL；生产数据库版本、Schema、表、索引、约束、扩展、角色与权限差异尚未取得真实结果。
- 因此生产只读预检状态：**`EXTERNAL_BLOCKED`**；生产 Schema 与 FIX05 迁移脚本差异核对：**`EXTERNAL_BLOCKED`**。
- 隔离干跑仅证明 SQL 语法/只读事务/执行路径可用，**不能**计为生产只读预检 PASS。

## 3. 执行手册要点

使用只读账号（建议独立 role，默认只读事务，无 DDL/DML 权限）：

```bash
export PGCONNECT_TIMEOUT=5
export PGOPTIONS='-c statement_timeout=10s -c lock_timeout=3s -c default_transaction_read_only=on'
psql "host=<host> port=5432 dbname=<db> user=<readonly_user> connect_timeout=5 sslmode=require" \
  -v ON_ERROR_STOP=1 -f WP-B-PRODUCTION-PG-READONLY-PRECHECK.sql
```

- 凭据仅通过安全渠道/环境变量提供，禁止写入报告、日志、ZIP 或 GitHub。
- 执行后保存脱敏输出、退出码、连接参数模板（不含密码）、数据库版本与查询时间戳。
- 若返回权限拒绝或只读事务错误，停止并记录，不改为写操作，不改用高权限账号。

## 4. 状态

- 只读 SQL 强化与静态审计：PASS（静态/隔离范围）
- 隔离干跑：PASS（仅隔离 PG17，合成/空测试库）
- 生产只读预检：`EXTERNAL_BLOCKED`
- 生产 Schema 差异报告：`EXTERNAL_BLOCKED`
