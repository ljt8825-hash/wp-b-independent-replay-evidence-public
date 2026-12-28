# WP-A 报告：PostgreSQL 默认 opclass、完整索引指纹与安全回滚（FIX05）

状态：**PASS（隔离 PostgreSQL 17.10 真实执行 63/63）**；生产迁移执行=`EXTERNAL_APPROVAL_REQUIRED`（本轮未连接/未写入生产库）。

## 1. 代码修改
- `server/db/migrations/010_r04_mobile_v1_operations.sql`
- `server/db/migrations/rollback/010_r04_mobile_v1_operations_down.sql`
- 提交：`fix05/wp-a` @ `f5c3250848b45f3ab263a242448f13b81bec436e`（基于 FIX04 `8a0eb4d9b5c658284887e6963a211b64e4b73c54`）。

## 2. 修复内容
### A1 伪类型识别严格限定 pg_catalog
- `any / anyelement / anyarray / anycompatible / anycompatiblearray / anynonarray / anyenum / anyrange / anymultirange / record / _record` 等伪类型识别全部附加 `pt.typnamespace = 'pg_catalog'::regnamespace` 限定，不再仅凭 `typname` 判断。
- 010 与 rollback 使用一致的识别规则；自定义 schema 的同名类型不会被误排除，会继续参与 opclass 候选解析/歧义判定。
- 默认 opclass 解析保留：domain 基础类型递归解析、精确类型匹配优先、仅接受 `pg_cast` 隐式二进制兼容上下文候选（assignment-only/explicit 拒绝）、preferred type 优先、多候选无法唯一确定报 `INDEX_DEFAULT_OPCLASS_UNRESOLVED`（不按 OID 任意挑）、保留 opclass 所属 namespace。

### A2 完整索引定义指纹 v2
指纹规范为 canonical JSONB（`fingerprint_version=2`），从 PostgreSQL 系统目录实时读取，覆盖：
- `index_schema / index_name / table_schema / table_name / index_owner`
- `unique / primary / exclusion / clustered / replident / nulls_not_distinct / immediate / indisvalid / indisready / indislive / am`
- `nkeyattrs / natts / indkey / key_attnums / include_attnums / include_attnames`
- 键列 `key_atttypid / atttypmod / attcollation`、`indcollation_oid / collation_names`、`indoption`
- opclass OID/命名空间/名称多 schema 表示、opclass options 存在位
- `has_expr / expr_text`、`pred`（部分索引谓词）、`reloptions`

### A3 指纹一致性
- 迁移前同名索引冲突检查、`CREATE INDEX` 后重新读取系统目录复核、来源账本登记、rollback 执行前复核均使用同一规范化定义结构。
- 创建后目录核验不通过 → `INDEX_POST_CREATE_MISMATCH`，不写来源账本且整笔事务回滚。
- rollback 仅删除来源账本明确且完整指纹完全匹配的索引；缺失/旧版（非 v2）/不匹配/归属异常/状态异常一律 `UNKNOWN_ORIGIN` 零 DDL 拒绝，保留对象和账本并输出明确错误。

## 3. 隔离 PG 专项测试（真实 PG17，非 Mock）
- 环境：本机隔离 PostgreSQL 17.10，`127.0.0.1:5433`，用户 `postgres`；harness `F:\hse-production-readiness-fix05\tools\wp-a-opclass-index-tests.cjs`（每项独立隔离库 `test_sprint07_fix05_t51..t63`，旧 T01–T50 沿用 FIX04 隔离库名）。
- 最终命令：`node .\wp-a-opclass-index-tests.cjs`（原始日志/JSON/退出码见下）。
- 最终结果：**total=63 passed=63 failed=0，exit=0**；JSON `executedAt=2026-12-28T13:03:48Z`。
- 原始证据：
  - `evidence/wp-a/index-definition-tests.log`
  - `evidence/wp-a/index-definition-tests.json`
  - `evidence/wp-a/index-definition-tests.exit.txt`（0）
- 失败历史保留：第 1 次运行 62 passed / 1 failed（仅 T55 测试自身断言查询 `indclass[0]::regclass::text` 返回 OID 而非 opclass 名；已改为 JOIN `pg_opclass` 取 `opcname` 并保留 `atttypmod=132` 断言），原始记录 `evidence/wp-a/index-definition-tests.run1-failed.log/.json/.exit.txt`。
- 覆盖：T01–T50 原有（精确匹配、隐式二进制兼容、assignment-only 拒绝、domain 基础类型、preferred type、候选歧义、多 schema 同名 opclass、同表同名不同定义、迁移失败整笔回滚、重复迁移/回滚幂等等）+ T51–T63 新反例（自定义 schema 同名伪类型不得被排除、pg_catalog 原生伪类型识别、多 schema 同名类型/多候选 opclass 歧义、reloptions 变化、列类型变化但 opclass 相同、atttypmod 变化、collation 变化、opclass 变化、表达式变化、INCLUDE 变化、部分索引谓词变化、人工替换/迁移归属、账本旧指纹、创建后目录被篡改不登记来源）。

## 4. 门禁映射与剩余
| 门禁项 | 状态 | 说明 |
| --- | --- | --- |
| PostgreSQL 默认 opclass 解析 | PASS | 隔离 PG17 专项 63/63 |
| 010 迁移安全（隔离） | PASS | 正常/重复迁移、失败整笔回滚通过 |
| rollback 安全性 | PASS | 指纹缺失/不匹配/人工改动均零 DDL 拒删 |
| 索引完整定义指纹 v2 | PASS | 创建后目录复核+来源账本一致 |
| 010 正式迁移执行 | EXTERNAL_APPROVAL_REQUIRED | 需生产只读预检/备份/变更窗口单独授权 |
