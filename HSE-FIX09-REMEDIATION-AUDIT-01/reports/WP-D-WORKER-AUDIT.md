# WP-D Worker 同步链路源码审计报告

结论：**PASS_WITH_GAPS**。真实实现覆盖了幂等、Search-Before-Create、租约、限次死信、版本防倒退和目标白名单；WP-C Mock E2E 8/8 仍通过。发现的外部一致性/配置类残余风险列入风险清单，本轮未发现必须修改生产 Worker 代码的确定缺陷。

## 1. 关键机制核查
| 风险点 | 源码机制 | 审计结论 |
|---|---|---|
| 同一记录重复创建 | `external_record_map` 按 `biz_type+pg_table+pg_id+app_token+table_id` 查已有 `feishu_record_id` 直接 update；无映射时 Search-Before-Create；`sync_hash` 同版本短路；远端存在则 update | 已覆盖（C-01/C-02/C-03/C-07） |
| 低版本覆盖高版本 | `syncRevision` 取 PG 当前行 `sync_revision` 与事件版本较大者；map `last_synced_sync_revision` 单调不降 | E2E C-07 通过 |
| 远端成功本地提交丢失 | 崩溃后 map 未写入，下次 Search-Before-Create 找到远端记录并 update，再事务提交 outbox done/map synced | E2E C-03 通过 |
| 租约丢失旧 Worker 继续提交 | 状态提交 SQL 均带 `WHERE status='processing' AND locked_by=$workerId`；提交失败返回 `lease_lost` 并回滚 map/outbox | 逻辑存在；旧 Worker 在租约过期后若仍完成远端写入，新 Worker 会 Search 到并收敛，不重复建 |
| 无限重试 | 非可重试 4xx（429 除外）首次 dead；可重试达到 `maxAttempts`（默认20）dead；`attempts > maxAttempts` 回收兜底 dead；`next_retry_at` 指数退避有上限 | 已覆盖，但**缺目标映射配置错误**故意不计 attempts、按 `configRetryDelayMs` 永久 `retry_wait`（设计为避免配置问题误死信）；需运维告警闭环，否则事件可长期不前进 |
| 目标缺失写错表 | `defaultTargetResolver` 只按 aggregate 白名单查找，命中缺失抛 `FEISHU_TARGET_NOT_CONFIGURED`；`assertFeishuTargetAllowed` 校验 test/prod 环境互斥与 allowedTargets 显式白名单，不信任事件 payload 的 target/table | 已覆盖 |
| 飞书限流/超时/网络异常 | 429 与网络错误/超时判定可重试；其他 4xx 不可重试；退避上限 30min | 未专门解析 `Retry-After`，退避为本地指数+抖动；属可接受但可改进项 |
| 目标表变更 | map 查询键含新 appToken/tableId，新目标不会复用旧表 record_id；旧表历史记录不会自动删除/迁移 | 变更目标表会留下旧表远端数据，需运维迁移/清理 SOP；不会误写新表之外的未批准表 |

## 2. 多 Worker 并发与事务
- 领取 SQL 使用 `FOR UPDATE SKIP LOCKED` 子查询 + `UPDATE ... RETURNING`，双 Worker 并发不重复领取（E2E C-04 通过）。
- `processing` 租约过期条件包含 `locked_at IS NULL OR locked_at < now() - leaseMs`，可重领（E2E C-05 通过）。
- outbox done/retry/dead 与 map 写入在事务/带 workerId 条件更新下执行，锁释放后无 processing 残留（E2E C-08 通过）。

## 3. 残余风险
1. 飞书搜索接口最终一致性：若远端创建成功但搜索索引延迟，重试 Search-Before-Create 可能暂时查不到并再次 create；依赖搜索字段幂等键与飞书侧唯一性约束兜底，建议生产前用测试表验证延迟窗口。
2. 缺目标映射事件长期 `retry_wait`：需监控/告警与人工配置修复，不进入 dead；是否符合运维期望需确认。
3. 目标表切换无旧表清理/迁移自动化，需变更 SOP。
4. 429 未读取 `Retry-After`，高并发下可能加重限流。
5. 本轮验证仍为本地 Mock；真实飞书凭据/接口按安全边界未连接，真实网络行为未验证。