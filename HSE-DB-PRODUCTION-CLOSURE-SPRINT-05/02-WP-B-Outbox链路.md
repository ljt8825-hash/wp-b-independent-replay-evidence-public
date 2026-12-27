# WP-B：PostgreSQL → Outbox → Worker → 飞书 Mock 完整链路

- 状态：`PASS`
- 测试库（独立隔离）：`test_sprint05_outbox_01`（Express 链路）、`test_hse_t0b_pkg2_01`（Outbox runtime 可靠性）

## 本轮修复

Sprint-04 新迁移的 `/api/mobile/v1/training/submit`、`/training/onboard/submit`、`/training/review` 原先直接写 `training_activity_records` 而未入 Outbox，违反“PG 正式记录与 Outbox 事务一致”红线。Sprint-05 候选提交已修复：

- `server/services/mobileV1OpsService.js`
  - 新增 `withPgTransaction`，提交/入职/审核均在单事务内执行。
  - `submitTraining`、`submitOnboard` 每条新记录插入后同事务 `enqueueTrainingOutbox`（aggregate_type=`activity`，event_type=`upsert`，sync_revision 递增）。
  - `reviewTraining` 状态/审核人/sync_revision 更新后同事务入队新版本。
  - 入职提交出现无效工号时通过事务内抛错回滚，避免部分插入。
- 新增 `server/__tests__/sprint05-pg-outbox-chain.test.js`，并在 Sprint-04 PG 测试清理时同步清理 `pg_sync_outbox` 与 `external_record_map`。

## 链路追踪结果（3/3）

1. **正常链路与幂等**：`Express API /api/mobile/v1/training/submit → PostgreSQL training_activity_records + pg_sync_outbox 同事务 → Worker 领取 → Mock 飞书创建 → external_record_map 对账`；重复请求不产生重复远端副本，同事务 Outbox 数量正确。
2. **失败→重试→恢复**：Mock 飞书首次返回 503 时，PG 正式业务记录保持不变，Outbox 进入 `retry_wait`，后续重试成功同步；业务记录不丢失。
3. **审核更新版本**：`training/review` 更新后产生新 Outbox 版本，Worker 同步更新同一条 Mock 飞书记录（update=1，不新增 create 副本）。

## Outbox runtime 可靠性（13/13）

基于真实 PostgreSQL + Mock 飞书运行 `r04-t0b-pkg2-outbox-runtime.test.js`：

- 并发 claim 互斥、同事件只同步一次；
- HTTP 在途时租约过期接管、僵尸迟到写被 CAS 拒绝、不覆盖已完成 map/outbox；
- 心跳续租避免长请求误回收；
- 5xx/超时有限重试、达到 maxAttempts 落 dead 并写审计；
- 不可重试 4xx 首次落 dead，不盲目重试；
- advisory lock try 忙时退回 retry_wait 不消耗 attempts；
- dead/manual-review/replay/relink_remote 重放；
- 真实子进程 `run-outbox-worker.cjs --once`、JWT admin/viewer/匿名权限、stop 租约归还。

## 单向写入静态审计

- 对 `server/routes`、`server/services`、`server/workers`、`server/controllers` 执行飞书回调/回流关键词扫描（`feishu.*webhook|callback|inbound|reverse`、`feishu.*INSERT/UPDATE/DELETE public.` 等）：无命中。
- 结论：当前运行路径未发现飞书业务数据反向写 PG 路径；飞书仅作为 Outbox 单向消费的展示副本。该结论为静态+运行测试结论，不代表对历史归档脚本或未纳入运行路径的离线工具的完整性证明。

## 证据

- `evidence/wp-b/s05chain.summary.json`、`s05chain.stdout.log`、`s05chain.stderr.log`
- `evidence/wp-b/outboxrt.summary.json`、`outboxrt.stdout.log`、`outboxrt.stderr.log`
- 最终候选干净检出复跑结果见 `00-总执行报告.md`