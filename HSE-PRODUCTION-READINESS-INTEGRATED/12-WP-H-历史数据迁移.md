# WP-H：历史数据迁移报告

## 一、工具与覆盖能力

- 迁移账本工具：`server/scripts/r04-legacy-migration.cjs`（仅允许 `test_*` 或 `*_test` 隔离库；连接后核对 `current_database()`；不读取 `.env` 默认生产库）。
- 实体校验/映射：支持 employee / org / activity / training / patrol / hazard / attachment；必填字段、月份格式、`stateCode`、附件大小/SHA256/父实体校验；员工身份按 `employeeCode` 精确解析，缺失/已删除写入失败隔离清单，不按姓名猜测；附件父记录不在输入集内标记 orphan。
- 批次/断点/审计：`legacy_migration_batches`、`legacy_migration_records`、`legacy_migration_failures` 账本；支持 `--dry-run`、`--resume`、`--fail-after N`、`--reconcile`、来源文件 SHA256、checkpoint、失败码统计。
- 正式写入：`--formal` 仅支持 activity/training → `training_activity_records`（`ON CONFLICT (client_request_id)` 幂等）及部分附件正式映射；其他实体仍为控制面 staging，未伪装全部正式映射完成。
- 现有矩阵/契约单测（T1/T2 等）随全量 Jest 155 suites/2666 tests 通过。

## 二、隔离 PostgreSQL 合成演练（明确非真实数据）

隔离库：`test_prod_readiness_legacy_drill` @ 127.0.0.1:5433（全新迁移 001–010 + 预置基表 + 1 条合成员工 `SYN-EMP-001`）。

输入：`evidence/wp-h/synthetic-legacy.jsonl`，2 条**合成** activity 记录，source=`synthetic_h5`，明确标注“合成演练/非真实历史数据”。

| 步骤 | 结果 | 证据 |
|---|---|---|
| 首次 staging（非 dry-run） | exit 0；batch `syn-drill-20261228c` status=`completed`；total/processed/checkpoint=2/2/2；staged=2，orphan=0，failed=0，duplicateLines=0；source_sha256 已记录；reconciled=true | `evidence/wp-h/migration-stage-report.json`、`.log` |
| `--resume` 重跑 | exit 0，幂等；2 条记录保持 staged=2，未重复写入，failed=0 | `migration-resume-report.json`、`.log` |
| `--reconcile` | exit 0；返回与 staging 一致：staged=2，orphan=0，failed=0，reconciled=true | `migration-reconcile-report.json`、`.log` |

> dry-run 不持久化批次（首次 `--dry-run` 后 `--reconcile` 提示批次不存在），符合工具语义；已改用实际 staging 批次完成端到端核对。

## 三、真实历史数据迁移（未执行，EXTERNAL_BLOCKED）

- 未获得飞书历史记录与旧 H5 历史数据只读导出/测试副本，未进行：
  - 真实数据源盘点、字段映射确认、主键/重复/缺失/冲突识别；
  - 分批真实迁移、断点续传、迁移前后数量核对；
  - 关键字段和附件关联核对、orphan 处理；
  - 正式切换前增量追平与来源/批次/审计留存。
- 上述真实迁移与对账全部为 `EXTERNAL_BLOCKED`；**合成演练结果不得冒充真实历史迁移通过**。
- 未修改/丢失/覆盖任何生产历史数据，未连接生产数据库。

## 四、结论

- 工具链/合成演练：`CODE_COMPLETE`，合成演练 PASS（仅隔离环境能力验证）。
- 真实历史迁移与对账：`EXTERNAL_BLOCKED`。
- 生产门禁：`PRODUCTION_NOT_READY`。