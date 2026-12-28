# WP-D 飞书单向副本收口、切流、追平、对账与回滚清单（FIX05）

> 状态：`EXTERNAL_APPROVAL_REQUIRED` / `EXTERNAL_BLOCKED`（无飞书测试租户凭据，未修改生产权限，未停用线上 Worker，未执行切流）。
> 目标架构保持不变：腾讯云 PG 为唯一正式数据底座；Express 统一业务 API（`/api/mobile/v1/*`）；PG 事务写业务数据 + Outbox；独立 Worker 异步同步飞书展示副本；**飞书绝不反向写入 PG**。

## 1. 全量写入入口清单（核查基线 + FIX05 只读复查）
| 入口 | 分类 | 写入能力/证据 | 处置（待授权后才执行） |
| --- | --- | --- | --- |
| `server/services/feishuBitableClient.js` ← `feishuSyncClient.js` ← `server/scripts/run-outbox-worker.cjs` / `server/workers/outboxWorkerRuntime.js` / `server/services/outboxWorker.js` | 唯一正式写入入口 | 经 Outbox Worker 调用 Bitable OpenAPI，PG 事务内入队 `pg_sync_outbox` | 保留，生产单副本独立 Worker 容器运行 |
| `grid-mobile-cloudflare/worker/storage/feishuAdapter.js` | 历史兼容入口（旧 CF Worker 直写） | 仓库代码含 `open.feishu.cn`、`bitable/v1`、`createRecord`；FIX05 只读复查腾讯云 `/opt/h5-mobile/worker/storage/feishuAdapter.js` 命中：`open.feishu.cn=1`、`bitable/v1=9`、`createRecord=3`（`evidence/wp-d/tencent-readonly-check.log`） | 切流窗口确认 `LEGACY_FEISHU_WRITE_ENABLED` 非 true / 下线旧 Worker / 解绑 `FEISHU_APP_SECRET`；**本轮未动生产** |
| `grid-mobile-cloudflare/_feishu_probe/functions/fsprobe.js`、`worker/_probe-accts.mjs`、`worker/_probe-ledger.mjs` | 已废弃探针 | 旧字段/表读取探针 | 禁止部署，随旧 Worker 下线 |
| 旧 H5 `/api/mobile/*`（非 v1）旧写代理 | 待关闭入口 | 旧 Cloudflare Worker 移动端代理（旧 H5 侧） | 网关/Nginx 收口：仅放行 `/api/mobile/v1/*`、`/api/mobile/auth/*`（登录兼容）、`/api/wechat-auth/*`；其余旧 `/api/mobile/*` 返回 404；旧 H5 静态站点下线 |
| 浏览器/H5 直调飞书 OpenAPI | 核查结论：不应存在 | 旧 H5 37 文件引用飞书均在旧 CF Worker 侧；上线前抓包/静态扫描复核 app_secret 不落前端 | 切流前复核一次，发现即阻断 |
| `server/scripts/_archive/*` dev/legacy 脚本 | 非生产运行路径 | 归档/测试脚本只读或手工执行 | 不进入生产镜像运行路径 |

## 2. 权限收口清单（仅申请/审核材料，当前未修改生产飞书权限）
1. 飞书应用：生产应用仅授予目标展示多维表格的最小读写范围；撤销旧 Cloudflare Worker 专用 API Key/App Secret 绑定或轮换使旧绑定失效（需变更窗口授权）。
2. 表格权限：生产 Bitable 表仅允许正式飞书应用/服务主体写入；关闭“任何人可编辑/匿名分享”；旧 H5 用户不给直接表写权限。
3. 数据方向：只允许 PG→飞书单向；飞书自动化/机器人不得回调 PG 写入；如存在飞书→PG 集成立即停用并记录。
4. 监控与审计：开启飞书开放平台审计日志/权限变更记录；Worker 只使用测试/生产互斥的目标表白名单（`FEISHU_OUTBOX_TARGET_MAP`）。
5. 收口后验证：旧 Worker 写入入口应返回 404/403/只读，不能再产生新记录；正式 Worker 同步仍正常。

## 3. 切流顺序（获得授权后按序执行）
1. 生产 PG 只读预检与差异报告通过；备份已完成并校验；010 迁移演练/正式窗口准备就绪。
2. 导出/核对切换前 PG 与飞书展示副本差集（只读对账脚本 `check-outbox-reconciliation.cjs` 输出差集清单）；保存基线。
3. 打开 Express 新 API 与前端/移动端切流准备；确保所有真实业务入口只走 `/api/mobile/v1/*` 或正式入口；旧 H5 残留调用清单为 0（FIX05 WP-B 审计 `cutover_ready=true` 基于真实代码；发版前再跑一次）。
4. 启动独立 Outbox Worker（单副本；`FEISHU_SYNC_ENABLED=true` 且目标白名单仅测试/生产对应表）。
5. 在变更窗口按顺序关闭旧直写入口：先网关禁止旧 `/api/mobile/*` 非白名单路径，再停用旧 Cloudflare Worker 路由/解绑旧密钥（每一步记录时间、操作人、回滚开关）。
6. 灰度/切流新 API 流量；观察 Outbox 积压收敛、无死信突增、飞书无重复记录。

## 4. 切换前数据追平方案（只读/受控）
- 以 PG 权威表（employee、hazards、grid_inspection_records、training_activity_records、mobile_dispatch_tasks 等）为基准，导出 keyset（业务主键/业务单号/更新时间）。
- 以只读方式拉取飞书目标表 `record_id` + 业务键 + 关键字段摘要；运行 `server/scripts/check-outbox-reconciliation.cjs`（只读模式）生成差集。
- 差集处理：
  - PG 有、飞书无：通过 Outbox 事件重放（受控脚本/运维命令）生成补齐任务，Worker 同步；
  - 飞书有、PG 无：标记为旧直写遗留/脏数据，保留清单，不直接删除，需业务确认后人工清理或归档；
  - 同业务键字段不一致：以 PG 为准生成 upsert 事件，记录差异原因；不得从飞书回写 PG。
- 追平验收：差集=0 或遗留项逐条有业务确认；Outbox 无长期 pending/retry 积压；抽样 10~20 条与 PG 一致。

## 5. 切换后对账方案
- 每 5~15 分钟（观察期）运行只读对账：对比 PG 关键表计数与飞书目标表记录数、业务键集合差、抽样字段；输出 `reconciliation-<ts>.json`。
- 检查 `pg_sync_outbox`：`pending/retry_wait` 积压趋势、`processing` 租约超时、`dead` 数量及错误摘要（脱敏）；`outbox_record_map` 无同一业务键重复映射。
- 指标告警阈值：积压持续增长超过 10 分钟、`dead>0`、对账差集连续 2 次 >0、旧入口仍出现写入日志 → 触发暂停切流/回滚评估。

## 6. 失败补偿方案
- 可重试失败（429/网络超时/5xx）：Worker 退避 `next_retry_at`，`attempts++`；保持 pending/retry_wait，不丢事件。
- 不可重试（403/表不存在/字段删除）：标记 dead/人工介入，保留脱敏错误摘要，不静默成功；修复权限/目标后按重放脚本重放。
- PG 事务失败：业务写入与 Outbox 同事务回滚，不产生半条业务数据或孤立事件。
- 飞书失败不影响 PG 正式业务成功（最终一致，非强一致）；监控与人工对账兜底。

## 7. 回滚方案
- 触发：切换后新 API 核心接口失败、权限越权、飞书写入不可控重复/错误、对账差集无法收敛、Outbox 死信持续增长。
- 动作：
  1. 暂停新流量/灰度，保留 PG、Outbox、Worker、网关日志现场；
  2. 恢复旧 Cloudflare Worker/旧 H5 入口（仅恢复已审批的旧路径，重新启用旧绑定需按变更审批）；
  3. 应用切回旧版本；数据库已提交迁移不自动 DROP，按 WP-C rollback 规则处理；
  4. 对已同步到飞书的增量做对账，必要时按业务键人工修正展示副本（不得反向写 PG）；
  5. 记录时间线与数据影响，保留原始日志，重新评估上线。

## 8. 测试租户验证矩阵（FIX05 状态）
| 场景 | 期望 | 当前状态/理由 |
| --- | --- | --- |
| 真实测试租户正常同步 | 同事务入队→Worker→飞书 done/回填 | `EXTERNAL_BLOCKED`（无测试租户凭据/授权） |
| 幂等去重 | 重复事件不重复建记录 | `NOT_VERIFIED`（仅现有自动/Mock证据，不冒充真实租户） |
| 429/超时/403/Token过期 | 退避/重试/死信符合契约 | `EXTERNAL_BLOCKED` |
| Worker 中断租约 reclaim / 恢复 | 无重复消费、最终 done | `NOT_VERIFIED`（需真实测试租户 + Docker/PG 环境） |
| 对账脚本真实租户 | 差集输出准确、只读 | `EXTERNAL_BLOCKED` |
| 旧 H5/CF Worker 收口 | 旧写入口 404/只读 | `EXTERNAL_APPROVAL_REQUIRED`（本轮禁止修改生产） |
