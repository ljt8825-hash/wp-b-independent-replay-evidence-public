# WP-C 010 正式迁移上线包（FIX05，8 步）

> 所有正式写操作必须等待单独明确授权；本包只定义可直接执行材料，不代表已授权或已执行。账号分工：`<backup_user>` 仅备份；`<ddl_change_user>` 仅正式变更窗口执行迁移/回滚；`<app_user>` 仅应用读写；`<readonly_user>` 只读预检。

| 步骤 | 执行命令 | 执行账号 | 预期结果 | 失败条件 | 停止条件 |
| --- | --- | --- | --- | --- | --- |
| 1 预检 | `psql ... -f WP-C-PRODUCTION-PG-PRECHECK.sql > precheck.out`；`psql ... -f server/db/migrations/005?...` 不需执行，仅只读 | `<readonly_user>` | exit=0；`transaction_read_only=on`；无 `CONFLICT`；11 索引/关键列差异清单明确 | 非 0、不可连接、出现写权限、同名冲突或类型冲突 | 任一项即 STOP，输出差异报告，不进入备份/迁移 |
| 2 备份 | `pg_dump -Fc` + schema + 行数基线；`sha256sum`；`pg_restore --list` | `<backup_user>` | dump/list/SHA256 完整且可读；行数基线归档 | dump 失败、list 报错、空间不足、校验失败 | 禁止进入迁移；修复备份后重做第 2 步 |
| 3 迁移 | 正式变更窗口：先 `010` 前置检查（脚本内置迁移前索引定义检查）→ `psql -v ON_ERROR_STOP=1 -1 -f server/db/migrations/010_r04_mobile_v1_operations.sql`；使用独立变更账号；记录日志/耗时 | `<ddl_change_user>` | exit=0；事务提交；`migration_010_created_objects` 仅登记本次新创建对象及非空 `definition_fingerprint`；无 `INDEX_DEFAULT_OPCLASS_*` 报错 | 非 0、事务回滚、`INDEX_DEFINITION_MISMATCH`、`UNKNOWN_ORIGIN`、歧义/不可解析 opclass、后置核验失败 | 任一失败：保持只读/停止应用新版本，保留日志；确认已整笔回滚后按回滚决策；不得跳过失败强行重跑 |
| 4 迁移后目录核验 | 重新运行只读预检 SQL（重点 `11_expected_010_indexes`、`12_named_index_conflicts`、`07_indexes`）；核对 `migration_010_created_objects` 每行非空指纹与新索引完整定义 | `<readonly_user>` | 11 个索引存在，定义与预期一致；无同名冲突；账本仅含本次创建对象且指纹非空 | 索引缺失/定义不一致/账本指纹为空/冲突 | STOP：不切换应用；按 rollback 脚本评估回滚，禁止手改目录 |
| 5 数据核验 | 只读对比第 2 步行数基线及关键抽样；检查 `pg_sync_outbox` 无异常死信；检查历史表无数据丢失 | `<readonly_user>` | 行数与基线一致（除窗口内正常业务写入外无异常）；抽样可读；无重复唯一键 | 行数异常、抽样失败、唯一约束异常、死信突增 | STOP：禁止切流；定位原因，必要时进入回滚 |
| 6 应用切换 | 按发布 runbook 切换 Express/API 新版本；确认 `DB_*` 指向生产；保持 `FEISHU_SYNC_ENABLED=false`（直到飞书收口验收）；移动端入口灰度/切流按飞书切流清单 | 发布执行人 `<app_user>` 配置 | API 启动、`/api/health` 成功；`/api/mobile/v1/*` 鉴权正常；关键接口冒烟通过；Worker 单实例按计划启动 | 启动失败、健康检查失败、401/403 异常、越权或接口契约回归 | 立即停止切流，回滚应用到前一版本；保留日志与数据库现场 |
| 7 监控 | 观察 15~30 分钟：错误率、5xx、DB 连接/慢查询、Outbox 积压/死信、Worker 租约与重试、关键业务指标 | 运维值守 | 无新增 P0、无持续 5xx、Outbox 收敛、Worker 正常 | 15 分钟内新增 P0、越权/串数据、死信持续增长、健康检查失败 | STOP 并回滚应用；保留日志，进入第 8 步 |
| 8 回滚 | 应用切回旧版本；数据库如需回滚：经审批执行 `psql -v ON_ERROR_STOP=1 -1 -f server/db/migrations/rollback/010_r04_mobile_v1_operations_down.sql`；若拒绝 `UNKNOWN_ORIGIN`/指纹不匹配则零 DDL 停止并升级 DBA；最坏走独立备份恢复 | `<ddl_change_user>` + 发布执行人 | 应用恢复旧行为；回滚脚本仅删除已证明来源且指纹匹配的 010 对象；拒绝时对象/账本原样保留 | 回滚脚本报错且对象部分变化、应用仍不可用、数据不一致 | 停止操作，DBA 介入；不得手工强删；按备份恢复决策执行 |

## 迁移前必须人工确认
- 生产差异报告无 `CONFLICT`；同名索引若存在且定义一致，010 会按“已存在同名同定义不重复创建/不登记”逻辑处理，需确认生产上确实有前置合法来源。
- 迁移窗口内无其他 DDL 并发；`migration_010_created_objects` 若已有旧记录需确认历史策略（旧版本/缺指纹记录将触发 `UNKNOWN_ORIGIN` fail-closed，不得盲目运行 rollback）。
- 应用配置 `NODE_ENV=production`，禁止内存降级；备份可恢复演练已完成。
