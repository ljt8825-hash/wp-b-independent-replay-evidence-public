# WP-D 证据索引

- `recovery-drill-result.json`：本机隔离恢复演练结果（source `hse_fixup02_test` → restore `hse_fixup03_restore_drill`）
- `pg-dump.log`、`pg-restore-list.log`、`createdb-restore.log`、`pg-restore.log`
- `compare-*-source.txt` / `compare-*-restore.txt`：表、索引、约束、序列、迁移账本、关键表行数、Outbox 与语义对象对比
- 注意：本机演练不等于生产备份恢复演练；原始 dump 文件不放入公开证据仓库。
