# WP-C：备份、恢复与 010 迁移/回滚隔离演练报告

> 本报告所有结果均来自**本机隔离 PostgreSQL 17.10** 与合成测试数据，不是生产备份恢复演练，不得表述为生产通过。

## 1. 演练环境

- 隔离实例：`127.0.0.1:5433`，PostgreSQL 17.10，独立测试库 `test_fix06_backup_src` / `test_fix06_restore_migrate` / `test_fix06_restore_modified`。
- 执行脚本：`reference/tools-fix06/wp-c-backup-restore-migration-drill.cjs`。
- 原始日志/JSON/备份：`evidence/wp-c/backup-restore-migration-drill.log/.json`、`fix06-backup-source.dump`、`fix06-backup-restore-list.txt`。
- 生成备份大小 74,220 bytes；SHA256 `4a0ec4ddd51cdc9c59825311163fe75fd716767199888cf38c562f043150327c`。
- 源库先建 users/employee 桩表，应用迁移 001/005/006/007/008/009，并构造旧版 hazards、grid_inspection_records、biz_attachments、pg_sync_outbox、wechat_user_bindings 等合成业务数据。

## 2. 实测步骤与结果

| 步骤 | 结果 |
|---|---|
| `pg_dump -Fc` 备份与 `pg_restore --list` 清单 | PASS（隔离库） |
| 空库恢复后核对表数量、记录数量、列、索引名、约束名、数据摘要 | PASS；16 张表计数一致；仅 `pg_dump` 归一化等价 WHERE 谓词文本差异（语义等价，已按对象名/表/列/约束类型核对） |
| 恢复库执行 010 迁移 | PASS；11 个预期索引全部存在；来源账本 `migration_010_created_objects` 43 条；所有索引 `definition_fingerprint` 非空；`schema_migrations` 含 010；核心表行数与摘要保持 |
| 执行正常 010 rollback | PASS；11 个索引及 `mobile_dispatch_tasks`/新增列移除；核心数据不变 |
| 另一份恢复库执行 010 后人工重建 `idx_hazards_township` 为 `township DESC` 再执行 rollback | PASS；rollback 拒绝并输出 `[010 rollback][UNKNOWN_ORIGIN] ... 当前完整定义或归属已与 010 预期不一致`；零 DDL，010 索引/表/列/来源账本均保留，核心数据不变 |
| 脚本整体退出码 | 0 |

## 3. 边界与阻断

- 期间未连接生产 PG，未操作生产备份或生产恢复库，未执行任何生产 DDL/DML。
- 无真实生产备份、生产时间点、隔离恢复库及备份恢复审批，因此真实生产备份恢复验证：`EXTERNAL_BLOCKED` / `EXTERNAL_APPROVAL_REQUIRED`。
- 010 迁移与 rollback 的真实生产预演：`EXTERNAL_APPROVAL_REQUIRED`（须在变更窗口与隔离恢复库进行）。
- 历史业务数据/附件元数据“不丢失”仅在合成样本范围成立；完整历史数据迁移见 WP-G。

## 4. 状态

- 隔离恢复库备份→恢复→010 迁移→正常回滚→人工篡改索引拒删演练：PASS（隔离环境）
- 生产备份恢复验证：`EXTERNAL_BLOCKED`
- 生产 010 迁移与 rollback 演练：`EXTERNAL_APPROVAL_REQUIRED`
