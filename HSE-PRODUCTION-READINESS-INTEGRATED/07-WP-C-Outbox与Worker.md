# WP-C：Outbox 与 Worker 报告

## 一、验证范围与结果

本轮在干净检出候选 `f369629...` 上，以真实隔离 PostgreSQL + 进程内 Mock 飞书验证完整链路：**PG 事务提交 → 业务表与 Outbox 同事务 → Worker 领取 → 飞书写入（Mock）→ 状态确认**。

| 测试组 | 结果 | 覆盖要点 | 证据 |
|---|---|---|---|
| `sprint05-pg-outbox-chain.test.js` @ `test_sprint06_chain_01`(5433) | **3/3 PASS，exit 0** | 正常链路幂等（v1 training/submit 同事务写 PG+Outbox，Worker 同步 Mock 飞书，重复请求不产生重复远端副本）；首轮飞书 503 不破坏 PG 正式记录，Outbox 进入 retry_wait 后重试成功；审核更新产生新 Outbox 版本并更新同一条远端记录不新建副本 | `evidence/pg/pg-outbox-chain.*` |
| `r04-t0b-pkg2-outbox-runtime.test.js` @ `test_sprint06_outboxrt_01`(5432) | **13/13 PASS，exit 0** | 外键拒绝非法 outbox；Search-Before-Create 幂等；`searchRecords`/`updateRecord` 挂起期间第二连接 FOR UPDATE 不阻塞；双实例 SKIP LOCKED 并发领取互斥且只同步一次；租约过期接管、僵尸迟到 CAS 拒绝；心跳续租防误回收；5xx/超时有限重试至 dead 并审计；不可重试 4xx 首次 dead；advisoryLock try 非阻塞退回 retry_wait；人工重放权限/dryRun/旧指针清理；Runtime 嵌入式循环；`run-outbox-worker.cjs --once` 独立子进程加载独立 .env 并 exit 0；独立入口 fail-closed 参数校验与优雅 stop | `evidence/pg/pg-outbox-runtime.*` |
| `r04-t0b-pkg4-attachment-gc.test.js` @ `test_sprint06_gc_01`(5433) | **6/6 PASS，exit 0** | 并发两阶段孤儿清理与业务绑定竞态不误删已绑定对象；GC 先认领后业务绑定失败；上传 DB 失败/COS put 成功后补偿任务落库并清理残留；补偿指数退避重试至 dead；正常两阶段清理只删无绑定超期孤儿；hazardService 真实 PG 附件元数据事务提交 | `evidence/pg/pg-attachment-gc.*` |

## 二、能力结论（代码/隔离）

- 事务一致性：PG 正式业务保存不因飞书同步失败而回滚；Outbox 与业务写入同事务，Outbox 失败独立重试。
- 幂等消费与多 Worker 并发：SKIP LOCKED 领取互斥、同事件只同步一次、CAS 防止迟到覆盖。
- 租约及超时恢复：租约过期可被第二实例接管；心跳续租避免慢请求被误回收；优雅 stop 归还未处理租约。
- 失败重试与死信：有限重试退避、达到 maxAttempts 落 dead 并写审计，不写非法 CHECK 状态；不可重试 4xx 直接 dead。
- 人工重放与对账：重放支持权限校验/dryRun/旧指针清理；对账脚本与 Mock 链路随全量 Jest 通过。
- 任务积压监控：现有 Worker 健康/运维脚本与审计日志能力存在，但真实生产监控告警未验证。
- Worker 异常退出和重启恢复：PG Runtime 测试覆盖租约接管与独立子进程 `--once`；**真实 Docker 容器 kill/restart 未验证**（无 Docker，见 WP-G）。

## 三、外部阻断与生产边界

- 真实飞书测试租户未授权：`scripts/verify-feishu-test-tenant.cjs` 在未设置 `ALLOW_REAL_FEISHU_TEST=1` 时 0 次网络调用，输出 `status: EXTERNAL_BLOCKED`（`evidence/wp-d/feishu-test-tenant-live.json`）。真实 429 限流、网络超时、权限失效、token 过期等矩阵为 `EXTERNAL_BLOCKED`/`NOT_VERIFIED`。
- 未连接生产 PG、未连接生产飞书、未部署 Worker 容器。

## 四、结论

- 本地/隔离：`CODE_COMPLETE` + `ISOLATED_VALIDATION_PASS`。
- 真实外部：`EXTERNAL_BLOCKED`。
- 生产门禁：`PRODUCTION_NOT_READY`。