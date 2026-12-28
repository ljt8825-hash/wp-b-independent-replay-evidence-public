# WP-A：PostgreSQL 默认 opclass 解析、索引完整定义核验与安全回滚（FIX04）

## 结论

- 状态：`PASS`（隔离 PostgreSQL 17 专项 50/50；仅代表本地隔离验证，不代表生产已执行迁移）。
- 修复文件（仅 2 个，无其他重构）：
  - `server/db/migrations/010_r04_mobile_v1_operations.sql`
  - `server/db/migrations/rollback/010_r04_mobile_v1_operations_down.sql`
- 基线：`f36962902c336a5821af90995058b80a94b1e6a0`（Tree `005cb7b13980cd870dc00ffe8cbd286bbbddc445`）。
- WP-A 提交：`d92c6f547864731f7f2c12047e7ff5ba74ed892d`（Tree `d3fdbbf1b26cd2b1bb4466aeec90af192a266001`，Parent `f36962902c336a5821af90995058b80a94b1e6a0`）。

## 实现要点

1. **默认 btree opclass 解析（010 L290-L392）**
   - 递归解析 domain 到基础类型；伪类型按 PostgreSQL 隐式二进制兼容语义处理。
   - 精确类型匹配优先（`opcintype = 基础类型` 且 `opcdefault`）。
   - 其次只接受 `pg_cast.castmethod = 'b' AND castcontext = 'i'` 的隐式二进制兼容，以及受控伪类型；**assignment-only（`castcontext = 'a'`）不计入**。
   - 隐式兼容候选中按 `opcpreferred` 优先；多候选或无法唯一确定时抛 `INDEX_DEFAULT_OPCLASS_AMBIGUOUS`，无候选抛 `INDEX_DEFAULT_OPCLASS_UNRESOLVED`，绝不按 OID 任意选。
   - 返回 opclass 所属命名空间（`opcnamespace`），不跨 schema 混用同名 opclass。
2. **索引完整定义核验（010 L405-L520）**
   - 核验项：归属表、唯一性、主键/排除/聚簇/replident、字段顺序 key_attnums/nkeys/natts、INCLUDE、opclass 及所属命名空间、collation、indoption（ASC/DESC、NULLS FIRST/LAST）、表达式、谓词、访问方法、reloptions、valid/ready/live。
   - 既有同名索引仅当完整定义一致才视为已存在；否则 `INDEX_DEFINITION_MISMATCH` 并整笔回滚；同表同名异定义、异表同名、唯一性/字段/排序选项/opclass/collation/表达式/INCLUDE/valid/ready/live 不一致均拒绝。
   - 修复了循环内 `v_created`/`v_oid`/`v_relkind` 未按迭代重置的缺陷，避免后续同名索引误判为 `INDEX_POST_CREATE_MISMATCH`。
3. **创建后目录复核与来源账本（010 L20-L23、L420-L520）**
   - `migration_010_created_objects` 增加 `definition_fingerprint`（对已有旧账本执行 `ADD COLUMN IF NOT EXISTS`）。
   - `CREATE INDEX` 后重新读取 `pg_index`/`pg_class`/`pg_am`/`pg_opclass`/`pg_collation` 完整定义，只有复核一致才登记来源账本及非空指纹；否则 `INDEX_POST_CREATE_MISMATCH` 并整笔回滚，不登记来源。
4. **安全回滚（down L98-L470）**
   - 采用与 010 相同的 domain/隐式二进制兼容/preferred/歧义解析规则重新计算预期定义。
   - 对每个索引比对完整定义及 `definition_fingerprint`；账本缺失、结构不完整（含缺少 fingerprint 列的旧账本）、指纹为空/不一致、索引被人工替换/修改 opclass/collation/indoption/表达式/INCLUDE/valid/ready/live 或目标列类型变化时，一律 `UNKNOWN_ORIGIN` **零 DDL** 拒绝删除。
   - 重复迁移/重复回滚幂等。

## 兼容性说明（必须知悉）

- FIX02 旧候选创建的来源账本不含 `definition_fingerprint`；新的 down 脚本遇到这种旧账本会 fail-closed 抛 `UNKNOWN_ORIGIN` 并拒绝任何破坏性回滚（零 DDL）。这是有意的安全策略，不是静默兼容；如需回滚旧版已建对象，须先人工只读核验并评审补偿方案（或先按新版 010 幂等路径补齐指纹）。

## 测试证据

- Harness：`tools/wp-a-opclass-index-tests.cjs`，隔离 PostgreSQL 17 `127.0.0.1:5433`。
- 最终结果：`evidence/wp-a/index-definition-tests.log` / `.json` / `.exit.txt`：**total=50 passed=50 failed=0 exit=0**。
- 覆盖 T01–T50：精确匹配、隐式二进制兼容（含非字符串 cidr→inet_ops）、assignment-only 拒绝（xml）、domain 基础类型、preferred type、多候选歧义（inet 双默认 opclass→`INDEX_DEFAULT_OPCLASS_AMBIGUOUS`）、不同 schema 同名 opclass、同名索引异表冲突、同表同名异定义、唯一性/字段/opclass/collation/indoption/DESC/NULLS FIRST/表达式/INCLUDE/valid/ready/live 不一致、创建后目录复核篡改、人工修改后回滚拒删、类型/collation 变化后安全处理、迁移失败整事务回滚、重复迁移及回滚幂等。
- 失败与修复对照（历史日志全部保留，未删除）：
  - `index-definition-tests.run1-failed.log`：首轮暴露 010 循环变量未重置的真实缺陷（后续同名索引误报 `INDEX_POST_CREATE_MISMATCH` 并可能误登记），已修复；同时旧测试预期与新版行为不一致。
  - `index-definition-tests.run2-47of50-failed.{log,json}`：T39/T40 测试错误把 opclass oid 直接强转 `regclass`；T43 用 `text_pattern_ops` 默认导致 PostgreSQL 原生 text 排序歧义先失败；均为测试断言/构造问题，未降低实现要求。
  - `index-definition-tests.run3-49of50-failed.{log,json}`：T43 构造仍触发原生歧义；改为 `hazards.township TYPE inet` 并将 `pg_catalog.cidr_ops(btree)` 设为 default，从而精确触发 010 自身歧义分支。
  - 第 4 次：**50/50 PASS，exit=0**。
- 另：`test_fix04_readonly_precheck` 隔离库已成功应用 001/005/006/007/008/009/010（见 WP-D 只读 dry-run 日志）；手工隔离 probe 验证 up/down exit=0。

## 未覆盖 / 风险

- 未在生产 PostgreSQL 执行任何 DDL/DML；生产迁移可用性仍待授权后按只读预检和变更窗口执行。
- 本轮只做 010 及对应 rollback；其他迁移不在 WP-A 范围。