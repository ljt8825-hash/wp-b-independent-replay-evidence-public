# WP-C Worker 端到端验证报告

结论：**PASS（8/8 场景全部通过；本地隔离 PostgreSQL 55432 + 本地 Mock 飞书客户端，无网络、无真实飞书凭据/目标表）**。

## 1. 真实入口与隔离
- 真实 Worker 入口：`server/workers/feishuOutboxWorker.js` 的 `createFeishuOutboxWorker`。
- 验证脚本：`server/scripts/worker-e2e-isolated.cjs`。
- 目标：独立数据库 `test_hse_wpc`（由 `server/db/bootstrap-test-schema.cjs` 从空库初始化）。
- Mock 目标映射：`activity -> app_test_placeholder:tbl_test_placeholder`；允许列表仅 `app_test_placeholder:tbl_test_placeholder`。
- 测试记录使用 `client_request_id LIKE 'wpc-e2e-%'`，结束时清理；远端记录 ID 使用进程内全局递增序号，避免唯一约束 `ux_external_record_map_feishu_rec` 冲突。

## 2. 执行结果
命令：`node scripts/worker-e2e-isolated.cjs`
结果：exit 0，`SUMMARY total=8 pass=8 fail=0`，日志 `logs/worker-e2e.log`，结构化结果 `evidence/worker-e2e-result.json`。

| 编号 | 场景 | 结果 |
|---|---|---|
| C-01 | 有效业务事件成功同步，Outbox done + map synced + 远端仅 1 条 | PASS |
| C-02 | 重复投递同版本事件，幂等短路 `skipped_duplicate`，不重复 create/update | PASS |
| C-03 | 远端已建但本地未提交（崩溃），重试 Search-Before-Create 更新，不产生重复记录 | PASS |
| C-04 | 双 Worker 并发（batchSize=1）不重复领取，均完成同步 | PASS |
| C-05 | 异常终止遗留 processing 且租约过期，新 Worker 重新领取并完成 | PASS |
| C-06 | 可重试错误达到 maxAttempts=2 → dead，锁释放并记录 last_error | PASS |
| C-07 | 高版本已同步后低版本事件不降级 `last_synced_sync_revision`，不重复写远端 | PASS |
| C-08 | 结束后无 processing/锁残留，map 与 outbox 状态一致 | PASS |

## 3. 修复的验证脚本缺陷（非生产业务代码）
- Mock 的远端记录序号原为每个 Mock 实例单独从 1 开始，多个场景复用 `rec_wpc_1` 触发 `external_record_map` 唯一索引冲突，导致 C-03 及后续串行场景连锁失败；改为模块级全局递增序号后 8/8 通过。
- 该修复仅影响测试 Mock 数据，不修改 Worker 业务实现、Outbox 架构、重试/租约/幂等规则。

## 4. 边界声明
- 本结果证明原生进程 + 隔离 PG 的 Worker 端到端行为，**不等同于 Docker Compose 验收通过**。
- 未连接真实飞书、未使用真实凭据、未操作生产表。