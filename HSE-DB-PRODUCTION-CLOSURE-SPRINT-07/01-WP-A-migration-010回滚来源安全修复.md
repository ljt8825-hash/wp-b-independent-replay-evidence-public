# 01 · WP-A：migration 010 回滚来源安全修复

**工作线状态：`PASS`（本地代码修复 + 11/11 专项场景 + T3 审计通过）；生产 010/回滚执行：`EXTERNAL_APPROVAL_REQUIRED`（本轮未执行任何生产 DDL）**

## 1. 问题根因

Sprint-06 的 010 使用 `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`，若某表/列/索引在 010 执行前已由历史库或其他运行期代码创建，010 会跳过创建；旧回滚脚本仅凭“对象为空/无业务数据”判断并删除，可能误删执行前已存在的历史空列、历史同名索引或历史约束，破坏历史数据库结构。**不能只靠“当前有没有数据”判断对象归属。**

## 2. 修复设计（对象来源账本 + 账本驱动回滚）

### 2.1 010 正向迁移（来源登记式，不再使用可选创建语义）
- 新增来源账本表：`public.migration_010_created_objects(object_type varchar(16) CHECK IN ('column','index','table'), object_name varchar(160), created_at timestamptz DEFAULT now(), PRIMARY KEY(object_type, object_name))`。
- 3 个 `DO` 块先探测对象是否存在，仅当不存在时才创建并**同步登记来源**：
  - 表（3 个）：`hazards`、`grid_inspection_records`、`mobile_dispatch_tasks`（仅当 `to_regclass` 为 NULL 才建表并登记 `table`）；
  - 列（31 列）：`hazards` 20 列 + `grid_inspection_records` 11 列（按 `information_schema.columns` 判断，不存在才 `ADD COLUMN` 并登记 `public.<table>.<column>`）；
  - 索引（11 个）：按 `pg_class.relkind='i'` 名称判断，不存在才 `CREATE [UNIQUE] INDEX` 并登记 `public.<index_name>`。
- 已存在的表/列/索引（无论是否有数据）一律跳过且**不登记来源**，回滚脚本永不触碰。
- 010 不向历史表添加任何约束（CHECK 仅随新表 `mobile_dispatch_tasks` 创建）；保持 001-010 幂等重放（已在已应用库重复 `--up` 返回空列表，见 T11）。
- 来源账本表本身为审计用途，回滚时永久保留。

### 2.2 回滚脚本（账本驱动、单 DO 块原子、fail-closed）
`server/db/migrations/rollback/010_r04_mobile_v1_operations_down.sql`：
1. 若来源账本表缺失或结构不完整 → `RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] ...'`，**零 DDL** 拒绝破坏性回滚；
2. 账本为空（无 010 新建对象）→ `RAISE NOTICE '[010 rollback][NOOP]'` 直接返回（幂等）；
3. 遍历账本逐对象校验业务数据：
   - 列：用 `pg_attrdef` 取默认表达式，以 `col IS DISTINCT FROM default_expr`（无默认则 `IS NOT NULL`）判断是否有业务数据；
   - 表：`hazards` / `grid_inspection_records` **永不 DROP**（跳过删除分支，即使 010 新建且为空也保留表本体）；`mobile_dispatch_tasks` 校验行数；
   - 索引/表/列名不规范或 `object_type` 未知 → 按 `UNKNOWN_ORIGIN` 拒绝；
4. 任一登记对象存在业务数据 → `RAISE EXCEPTION '[010 rollback][COMPENSATION_MODE] ...'`，进入**保表保列补偿模式**（保留增量 Schema，应用代码回退/前滚修复；runner 事务回滚并保留 ledger 与 schema_migrations 记录）；
5. 校验全部通过才执行：`DROP INDEX`（先）→ `DROP COLUMN` → `DROP TABLE`（仅 `mobile_dispatch_tasks`；`hazards`/`grid_inspection_records` 表账本行保留），每个对象缺失则跳过（容忍中断后重复执行），并从账本删除已撤销行的登记；
6. 整个回滚在 `runner.applyDown` 单事务中执行（脚本内无 BEGIN/COMMIT）：抛异常则整体 ROLLBACK，ledger 与 `schema_migrations` 保留；重复执行安全（回滚中断后部分对象已删/账本部分清理仍能继续或幂等完成）。

## 3. 变更文件

| 文件 | 变更 |
| --- | --- |
| `server/db/migrations/010_r04_mobile_v1_operations.sql` | 重写为来源账本登记式（+ 约 200 行有效逻辑，+ 详细注释） |
| `server/db/migrations/rollback/010_r04_mobile_v1_operations_down.sql` | 重写为单 DO 块账本驱动、fail-closed、补偿模式 |
| `server/db/audit/t3-schema-compat-audit.json` | 集成阶段随新增脚本重生成（scannedJsFiles 1082→1084、scannedSqlSourceFiles 188→189；occurrences 3417 不变；非 WP-A SQL 语义漂移） |

## 4. 专项测试（11/11 通过）

测试脚本：`evidence/scripts/wp-a-rollback-tests.cjs`；运行环境：F 盘隔离 PostgreSQL 17 集群 `127.0.0.1:5433`（测试库 `test_sprint07_wpa_01..11`，先建 stub `public.users`/`public.employee` 满足 001 外键，再经 `runner.applyUp(onlyVersions:['001','005','006','007','008','009'])`）；原始输出：`evidence/wp-a/rollback-provenance-tests.json`、`rollback-provenance-tests.log`。

| 用例 | 场景 | 结果 |
| --- | --- | --- |
| T01 | 010 执行前已存在同名空列 + 同名普通索引 | PASS：跳过且不登记，回滚保留历史列/索引 |
| T02 | 010 执行前已存在同名非空列 + 同名约束 | PASS：跳过且不登记，回滚保留列/数据/约束 |
| T03 | 010 执行前已存在同名唯一索引 | PASS：不登记、不删除 |
| T04 | 010 新增列已经写入业务数据 | PASS：拒绝破坏性回滚，进入保表保列补偿模式（无 DDL 生效） |
| T05 | 010 新增表 `mobile_dispatch_tasks` 已有数据 | PASS：进入补偿模式，不删表 |
| T06 | 旧 `hazards` 缺少 `township` | PASS：010 原子失败回滚，无部分对象/无账本/无来源残留（说明旧库缺 township 时 010 应阻断，不产生半成品） |
| T07 | 空壳结构正常回滚并重新应用 | PASS：仅撤销 010 新建对象；保留 `hazards`/`grid_inspection_records` 表本体与来源账本；重放后结构一致；重复 down 为 NOOP |
| T08 | 回滚中断后的重复执行 | PASS：模拟部分对象已移除/账本部分清理后，仍可安全完成且重复执行幂等 |
| T09 | 无法确认对象来源（来源账本被删除） | PASS：`UNKNOWN_ORIGIN` 拒绝，零列 DDL/零索引 DDL/零表 DDL |
| T10 | 010 执行前同名索引建在其它表上 | PASS：按索引名判定已存在→跳过不登记→回滚保留 |
| T11 | 010 在已应用库重复 `--up` | PASS：返回空列表，账本幂等 |

补充回归：在 `wt-wpa` 定向运行 `__tests__/wps-reverse-write-hard-ban.unit.test.js` + `__tests__/r04-t3-schema-compat-audit.unit.test.js`：**2 suites / 67 tests 通过**；最终候选全量 Jest 亦包含这两套件并通过。

## 5. 约束核对

- 未因历史既有列为空而删除：T01/T02/T10、账本仅登记 010 新建对象；
- 无法确认来源拒绝破坏性回滚：T04/T05 补偿模式、T09 账本缺失 UNKNOWN_ORIGIN；
- 保留 `hazards`、`grid_inspection_records` 表本体：回滚逻辑永不 DROP 两表；T07 验证保留；
- 010 正常幂等重应用：T07/T11；
- 回滚重复执行不二次破坏：T07/T08 幂等；
- 未执行任何生产 DDL/迁移；生产执行仍需审批与只读核验（WP-C）/备份。

## 6. 结论

WP-A 修复满足任务书“任何不确定情况都不会误删历史结构”的要求；代码与隔离库专项测试均通过。生产环境是否可安全执行 010/回滚仍依赖 WP-C 生产只读核验结果与生产变更审批（`EXTERNAL_APPROVAL_REQUIRED`）。