# WP-B：010 索引完整定义专项测试报告

## 1. 测试对象与环境

- 被测最终候选：`local/prod-closure-sprint07-fix02` @ `c8fe0ff0ff51714cebcc47a1645905d41df88678`（Tree `4cd31d86b6bfd2abaff4cfcf6b3faf7798e26bf8`）
- 干净检出：`F:\hse-sprint07-fix02\clean-checkout`（detached HEAD，测试前后与恢复后工作区均干净）
- 对照基线：`F:\hse-sprint07\clean-checkout`（FIX01 `b1335100b3c7e3fff584018d2abd7086ef5149c0`）
- 测试工具：`evidence/scripts/wp-a-b-index-tests.cjs`（独立 harness，不写入仓库）
- Node.js：v22.23.2
- 隔离 PostgreSQL：PostgreSQL 17，`127.0.0.1:5433`，本地 trust；测试库 `test_sprint07_fix02_*`，每个用例独立数据库/隔离 schema 对象，运行真实迁移 `010_r04_mobile_v1_operations.sql` 与真实回滚 `rollback/010_r04_mobile_v1_operations_down.sql`。
- 不使用 Mock 或仅静态字符串断言替代真实迁移执行；对“锁泄漏/是否执行 DDL”等通过 PostgreSQL 系统目录对象计数和表数据直接核验。
- 原始结果：
  - 最终候选 JSON：`evidence/wp-b/index-definition-tests.json`
  - 最终候选日志：`evidence/wp-b/index-definition-tests-final-candidate.log`
  - 基线 JSON：`evidence/wp-a/before-fix01/index-definition-tests.json`
  - 基线日志：`evidence/wp-a/before-fix01-harness.log`

## 2. 结果总览

| 运行 | Total | Passed | Failed | Exit | 结论 |
| --- | --- | --- | --- | --- | --- |
| FIX02 最终候选 | 38 | 38 | 0 | 0 | 全部通过 |
| FIX01 基线（同套 38 项） | 38 | 26 | 12 | 1 | 12 项暴露 FIX01 定义核验/回滚保护遗漏 |

FIX01 基线失败用例：`T20, T21, T22, T23, T24, T25, T26, T27, T34, T35, T37, T38`。

## 3. 最终候选逐项结果（38/38 PASS）

### 3.1 FIX01 继承用例 T01–T19（全部通过）

| ID | 用例 | 最终候选 |
| --- | --- | --- |
| T01 | 010 执行前已存在同名空列 + 同名索引：不登记来源，回滚不删除历史结构 | PASS |
| T02 | 010 执行前已存在同名非空列 + 同名约束：保留列与数据与约束 | PASS |
| T03 | 010 执行前已存在同名索引（含唯一索引）：不登记、不删除 | PASS |
| T04 | 010 新增列已写入业务数据：拒绝破坏性回滚并进入保表保列补偿模式 | PASS |
| T05 | 010 新增表 `mobile_dispatch_tasks` 已有数据：进入保表保列补偿模式不删表 | PASS |
| T06 | 旧 `hazards` 缺少 `township`：010 失败且整事务原子回滚（无部分对象/无账本残留） | PASS |
| T07 | 空壳结构正常回滚并重新应用（结构一致、幂等） | PASS |
| T08 | 回滚中断后的重复执行：部分对象已移除/账本部分清理时仍可安全完成，且重复执行幂等 | PASS |
| T09 | 无法确认对象来源（来源账本缺失）时拒绝破坏性回滚，零 DDL | PASS |
| T10 | 修正验收口径：010 执行前同名索引位于其它表 → 明确报错并整笔迁移回滚（不再“跳过创建”判通过） | PASS |
| T11 | 010 在已应用库重复 `--up`：返回空列表（账本幂等） | PASS |
| T12 | 目标表存在同名索引但字段不同：明确报错并整笔迁移回滚 | PASS |
| T13 | 目标表同名索引唯一性不一致：明确报错并整笔迁移回滚 | PASS |
| T14 | 目标表同名部分索引谓词不一致：明确报错并整笔迁移回滚 | PASS |
| T15 | 010 创建索引后被人为替换为同名不同定义：回滚拒绝删除且零 DDL（所有对象/账本保留） | PASS |
| T16 | 来源账本含 010 预期清单外的索引名：无法确认来源，回滚拒绝删除且零 DDL | PASS |
| T17 | 010 创建索引后同名索引被迁移到其它表：归属变化，回滚拒绝删除且零 DDL | PASS |
| T18 | 索引冲突发生在循环末尾（此前已创建表/列/前序索引）：整笔事务回滚，无任何部分残留 | PASS |
| T19 | 正常创建：来源账本精确登记 11 个 010 索引，目标表/定义全部正确 | PASS |

### 3.2 本轮新增用例 T20–T38（全部通过）

| ID | 用例 | 关键断言/结果 | 最终候选 |
| --- | --- | --- | --- |
| T20 | 同名同字段但操作符类不同（`text_pattern_ops`） | 迁移报 `INDEX_DEFINITION_MISMATCH`，整笔回滚无残留 | PASS |
| T21 | 同名同字段但排序规则不同（`COLLATE "C"`） | 迁移报 `INDEX_DEFINITION_MISMATCH`，整笔回滚 | PASS |
| T22 | 同名同字段但 `DESC`（`indoption` 非 0） | 迁移报 `INDEX_DEFINITION_MISMATCH`，整笔回滚 | PASS |
| T23 | 同名同字段但 `ASC NULLS FIRST`（`indoption=2`） | 迁移明确报错，整笔回滚 | PASS |
| T24 | 回滚时 010 索引被替换为同字段但 opclass 不同 | `UNKNOWN_ORIGIN`，零 DDL，账本/对象保留 | PASS |
| T25 | 回滚时 010 索引 collation 被人工改变 | `UNKNOWN_ORIGIN`，零 DDL | PASS |
| T26 | 回滚时 010 索引被人工改为 `DESC`（`indoption=3`） | `UNKNOWN_ORIGIN`，零 DDL | PASS |
| T27 | 回滚时 010 索引被人工改为 `NULLS FIRST`（`indoption=2`） | `UNKNOWN_ORIGIN`，零 DDL | PASS |
| T28 | 预存同名表达式索引 `(lower(township))` | 表达式索引不能绕过：`INDEX_DEFINITION_MISMATCH`，整笔回滚 | PASS |
| T29 | 预存同名带 `INCLUDE (category)` 索引 | INCLUDE 不能绕过：`INDEX_DEFINITION_MISMATCH`，整笔回滚 | PASS |
| T30 | 回滚时 010 索引被替换为表达式索引 | `UNKNOWN_ORIGIN`，零 DDL | PASS |
| T31 | 回滚时 010 索引被替换为带 INCLUDE 列索引 | `UNKNOWN_ORIGIN`，零 DDL | PASS |
| T32 | 正常创建全部 11 索引完整定义核验 | `varchar → pg_catalog.text_ops`、`bigint → pg_catalog.int8_ops`，collation/indoption/状态/无表达式/无 INCLUDE/归属均符合预期 | PASS |
| T33 | 目标表同名同字段索引 `indisvalid=false` | 不得视为一致：`INDEX_DEFINITION_MISMATCH`，整笔回滚 | PASS |
| T34 | 目标表同名同字段索引 `indisready=false` | `INDEX_DEFINITION_MISMATCH`，整笔回滚 | PASS |
| T35 | 目标表同名同字段索引 `indislive=false` | `INDEX_DEFINITION_MISMATCH`，整笔回滚 | PASS |
| T36 | 回滚安全：010 索引被改为 `indisvalid=false` | 完整定义不一致：`UNKNOWN_ORIGIN` 拒绝删除且零 DDL | PASS |
| T37 | 回滚安全：010 索引被改为 `indisready=false` | `UNKNOWN_ORIGIN` 拒绝删除且零 DDL | PASS |
| T38 | 回滚安全：010 索引被改为 `indislive=false` | `UNKNOWN_ORIGIN` 拒绝删除且零 DDL | PASS |

## 4. 对任务测试清单的覆盖映射

| 要求 | 覆盖用例 |
| --- | --- |
| 同名、同字段但操作符类不同 | T20、T24（回滚拒删） |
| 同名、同字段但排序规则不同 | T21、T25（回滚拒删） |
| 同名、同字段但 DESC 或 NULLS FIRST 不同 | T22/T23、T26/T27（回滚拒删） |
| 索引被人工替换后，回滚必须拒绝删除 | T24–T27、T30、T31、T36–T38 |
| 定义完全一致的历史索引仍不登记来源 | T01–T03 |
| 正常创建的 11 个索引精确登记来源 | T19、T32、T11（重复 up 幂等） |
| 冲突发生在索引循环末尾时整笔回滚无残留 | T18 |
| 重复迁移和重复回滚仍幂等 | T07、T08、T11 |
| 表达式索引、INCLUDE 列不能绕过核验 | T28–T31 |
| 不适用字段类型/索引属性的说明与处理 | T32 验证不同列类型默认 opclass；表达式/INCLUDE 显式检测而非跳过（见 WP-A 报告 4.3） |
| 目标表同名索引状态 `indisvalid/indisready/indislive=false` | T33–T38 |

## 5. 结论

WP-B 完成：在 FIX01 19 项专项测试基础上扩展至 38 项，全部使用隔离 PostgreSQL 真实迁移/回滚执行。最终候选 38/38 PASS，exit 0；同一套用例在 FIX01 基线为 26/38 PASS、12 FAIL，明确证明本轮修复有效且未删除/弱化既有断言。