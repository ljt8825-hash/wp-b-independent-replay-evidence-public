# T10 修正前后证据对照（WP-A）

## Sprint-07 原验收口径（错误，仅作历史对照）

来源：`before-T10-old-evidence.json` / `before-T10-old-evidence.log`（Sprint-07 证据原样复制，未修改）。

- 原 T10 标题：`010执行前已存在同名索引但建在其它表：按名判定已存在→跳过不登记→回滚保留`
- 原行为/断言：`legacy_other` 表上存在同名索引 `idx_hazards_submitter` 时，010 **静默跳过目标表 `public.hazards` 上的预期索引创建**，且该用例被判定 `PASS`。
- 问题定性：010 仅按 `public` schema 的索引名判断存在，没有核对索引归属表、唯一性、字段顺序与部分索引谓词；导致目标索引缺失但迁移成功，属于错误验收口径。

## Sprint-07-FIX01 修正后的验收口径

来源：`index-provenance-tests.json` / `index-provenance-tests.log`（最终候选 clean-checkout 上重跑 19/19 通过）。

- 新 T10 标题：`T10修正：010执行前同名索引位于其它表→明确报错并整笔迁移回滚（不再“跳过创建”判通过）`
- 新行为/断言：
  1. `apply010` 抛出 `[010][INDEX_NAME_CONFLICT_OTHER_TABLE]`，错误信息包含同名索引所属表 `legacy_other` 与预期目标表 `public.hazards`；
  2. 迁移整笔事务回滚：`migration_010_created_objects` 不存在、`schema_migrations` 无 `010`、`hazards` 无任何新增列、`mobile_dispatch_tasks` 不存在；
  3. 历史索引 `idx_hazards_submitter` 仍归属 `legacy_other` 且未被删除/修改。
- 结论：新 T10 不再以“跳过创建”为通过；同名索引属于其他表时 fail-closed 报错并回滚。

## 相关补充用例（同一 harness 19 项）

- T12 目标表同名索引字段不同 → `INDEX_DEFINITION_MISMATCH` 整笔回滚；
- T13 唯一性不一致 → `INDEX_DEFINITION_MISMATCH` 整笔回滚；
- T14 部分索引谓词不一致 → `INDEX_DEFINITION_MISMATCH` 整笔回滚；
- T15/T16/T17 回滚时索引被替换/账本未知索引/索引迁移到其它表 → `UNKNOWN_ORIGIN` 拒绝删除且零 DDL；
- T19 正常创建账本精确登记 11 个索引；T01/T03 目标表已有完全相同索引时不登记且回滚保留；T18 循环末尾冲突也整笔回滚。