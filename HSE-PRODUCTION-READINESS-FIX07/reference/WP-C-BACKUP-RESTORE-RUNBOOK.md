# WP-C 正式备份、恢复与回滚 Runbook（FIX05）

> 状态：`EXTERNAL_APPROVAL_REQUIRED` / `NOT_VERIFIED`。未获生产 DBA 与正式变更窗口授权前，不连接生产库、不执行备份/恢复/迁移。备份恢复演练必须在**独立恢复环境**执行，严禁在生产库做恢复试验。

## 1. 执行前确认
- 已获得生产只读预检输出与差异报告（`WP-C-PRODUCTION-PG-PRECHECK.sql`），无 `CONFLICT`。
- 确认生产 PG 版本、扩展、磁盘剩余空间（备份至少预留数据库大小 2 倍）、备份目录权限与保留策略。
- 确认执行账号：备份使用只读/备份专用账号（或 DBA 操作）；迁移使用独立 DDL 变更账号并走正式审批；应用账号不得用于迁移。
- 记录迁移前候选代码坐标、生产当前应用版本、当前时间点；清点迁移窗口内禁止业务写入/维护公告。

## 2. 生产备份（只读导出）
```bash
# 账号：backup_readonly（需 SELECT 业务表 + LOCK TABLE 的仅备份锁，或由 DBA 执行）
mkdir -p /secure/backups/hse-fix05-$(date +%Y%m%d%H%M%S)
export PGPASSWORD='<从受控凭据读取，不落盘>'
pg_dump --format=custom --compress=6 --no-owner --no-privileges \
  --host=<prod-host> --port=5432 --username=<backup_user> --dbname=<prod-db> \
  --file=/secure/backups/hse-fix05-<ts>/prod.dump
pg_dump --schema-only --host=<prod-host> --port=5432 --username=<backup_user> --dbname=<prod-db> \
  --file=/secure/backups/hse-fix05-<ts>/prod.schema.sql
```
同时记录关键表行数基线（只读 SQL，输出到 `rowcounts-before.txt`）：
```sql
SELECT 'employee' AS t, count(*) FROM public.employee
UNION ALL SELECT 'hazards', count(*) FROM public.hazards
UNION ALL SELECT 'grid_inspection_records', count(*) FROM public.grid_inspection_records
UNION ALL SELECT 'mobile_dispatch_tasks', count(*) FROM public.mobile_dispatch_tasks
UNION ALL SELECT 'training_activity_records', count(*) FROM public.training_activity_records
UNION ALL SELECT 'pg_sync_outbox', count(*) FROM public.pg_sync_outbox;
```
若某表不存在，迁移前记录 `TABLE_ABSENT`（不要为跑计数而建表）。

## 3. 备份完整性校验
```bash
sha256sum prod.dump prod.schema.sql > SHA256SUMS.backup
pg_restore --list prod.dump > prod.dump.list
# 校验：list 非空、退出码 0；archive 损坏会报错
test -s prod.dump && test -s prod.schema.sql
```
校验项：退出码=0、SHA256 已记录、`pg_restore --list` 可读、dump 大小符合预期、备份文件存放在独立加密卷并限制权限 `chmod 600`。

## 4. 独立恢复环境恢复演练（禁止生产库）
准备独立 PG 实例/容器（隔离网络，库名 `hse_restore_rehearsal_<ts>`，严禁指向生产）。
```bash
createdb -h <restore-host> -p <restore-port> -U <admin_user> hse_restore_rehearsal_<ts>
pg_restore --exit-on-error --no-owner --no-privileges -h <restore-host> -p <restore-port> \
  -U <admin_user> -d hse_restore_rehearsal_<ts> prod.dump
```
恢复后核验（只读）：
1. `\dt public.*` 与 `prod.schema.sql` 对比表数量；
2. 对比第 2 步关键表行数（允许 `count(*)` 一致；定时任务若跨窗口写入，记录差异并说明）；
3. 关键业务抽样（按业务键查询 10~20 条，如 hazards 最近记录、employee 绑定、outbox 状态分布），确认主键/数据可读；
4. 执行 `WP-C-PRODUCTION-PG-PRECHECK.sql` 于恢复库，对比 schema 与生产基线一致。

## 5. 恢复失败处理
- 任一 `pg_restore` 非 0 或对象缺失：停止后续步骤，保留 dump、日志、错误输出；
- 重建隔离库重试前记录首次失败日志（不得覆盖）；连续两次失败升级 DBA 检查 dump/版本/扩展；
- 恢复库只用于演练，不得切流；演练结束后经审批清理恢复库。

## 6. 回滚方案
- 应用回滚：切回发布前镜像/进程版本，旧版本仍兼容新增列（010 为增量对象，不删旧列）。
- 数据库回滚：优先使用 010 的 `rollback/010_r04_mobile_v1_operations_down.sql`（仅删除可证明来源且完整指纹匹配的 010 对象；人工/来源不明对象 fail-closed 零 DDL）。
- 若回滚脚本拒绝（UNKNOWN_ORIGIN/指纹不匹配）：**不得手工强删**；保留现场，走 DBA 人工评审与备份恢复决策。
- 最坏情况整库恢复：仅经变更委员会批准并接受备份时间点之后数据丢失窗口，使用第 2 步 `prod.dump` 恢复到新库并核对后切流，禁止直接覆盖生产库。
