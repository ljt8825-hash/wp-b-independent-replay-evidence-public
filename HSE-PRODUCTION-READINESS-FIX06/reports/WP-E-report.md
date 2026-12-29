# WP-E：飞书单向副本与旧直写入口收口报告

## 1. 目标架构

正式写路径唯一目标：**PG 正式保存 → 同事务 pg_sync_outbox → Express/Worker 租约消费 → Worker 调飞书 API → 飞书只读展示副本**；Outbox 幂等键与状态机保障失败重试/死信；飞书不得回流覆盖 PG，小程序不得直接写飞书。

## 2. 本轮只读核验（2026-12-29）

### 2.1 腾讯云旧路径重新核验

- 主机：`VM-0-17-ubuntu`（82.156.23.157），仅执行只读命令，未修改远端文件/权限/服务/配置。
- `/opt/h5-mobile/worker/storage/feishuAdapter.js`：存在，17,390 bytes，mtime `2026-12-23 08:59:34 +0800`，SHA256 `11b9a734b457079b388ab6fb2361b9040d0c002684d43283bbc85dbb301f8e78`。
- 命中：`open.feishu.cn`=1、`bitable/v1`=9、`createRecord`=3、`LEGACY_FEISHU_WRITE_ENABLED`=0。
- 该文件直接定义并导出 `createRecords`、`updateRecord`、`batchDelete`、`ensureField`、`uploadMedia`，均直接向 `open.feishu.cn/open-apis/bitable/v1/...` 发起写请求。
- `/opt/h5-mobile/worker/index.js` 与 `deploy.js`、`training.js` 中存在大量直接调用：hazard/patrol/todo/identity/password/training/assign/rectify/photo upload 等 `createRecords`/`updateRecord`/`batchDelete`/`uploadMedia`/`ensureField` 调用点（见 `evidence/wp-e/tencent-worker-feishu-write-refs.log`、`tencent-feishuAdapter-write-paths.log`）。
- 线上 `h5-mobile` 服务 active；腾讯云未发现 docker，旧 Worker/服务仍运行。
- 重要发现：线上 `feishuAdapter.js` 中 `LEGACY_FEISHU_WRITE_ENABLED` 命中 0，未部署“默认停用旧直写”的 guard；FIX05 候选仓库中的 `r04-legacy-feishu-write-guard.unit.test.js` 仅证明仓库代码层面的 guard 单测通过，不能证明线上旧 Worker 已受保护。

### 2.2 当前线上飞书写入入口清单（只读盘点）

| 入口 | 位置 | 数据来源/调用链 | 性质/状态 |
|---|---|---|---|
| E1 旧 Worker 飞书适配器 | `/opt/h5-mobile/worker/storage/feishuAdapter.js` | 上游 `worker/index.js`/`deploy.js`/`training.js` 调用适配器写飞书，数据来自旧 H5 请求及旧 Worker 逻辑 | 旧直写，active，未授权停用 |
| E2 旧 Worker 业务写调用点 | `/opt/h5-mobile/worker/index.js`（hazard/patrol/assign/training/identity/password/photo 等） | HTTP 路由/定时任务 → adapter.createRecords/updateRecord/batchDelete/uploadMedia/ensureField | 旧直写，存在大量调用 |
| E3 旧 Worker 工具脚本 | `worker/tools/reset-password.mjs`、`backfill-patrol-meta.mjs` 等 | 运维脚本直接 `fsAdapter.updateRecord/ensureField` | 人工直写，需纳入权限收口 |
| E4 FIX06 新架构 | Express API → PG + Outbox → `hse-outbox-worker` | PG 业务数据/附件绑定 → Outbox → Worker → 飞书展示副本 | 代码/配置就绪（静态），未部署、未真实容器验证 |
| E5 小程序 | D 盘 157 文件项目 | 调 `https://njbkxxhpt.cn/api/mobile/*`（旧接口），上传返回 legacy `file_token` | 不直接调飞书 API，但走旧服务端接口，可能间接进入 E1/E2；需切到 `/api/mobile/v1/*` |

结论：**唯一正式写入口尚未收口成功**；线上旧直写仍存在，`LEGACY_FEISHU_WRITE_ENABLED` guard 未部署，飞书权限仍允许旧 Worker 写入。

## 3. 收口方案（待授权后在测试租户演练，未执行）

1. 新架构：候选部署包按 `deploy/docker-compose.production.yml` 启动 API 与独立 Worker；Worker 是唯一可持有飞书写凭据与调用写 API 的进程；API 仅写 PG 与同事务 Outbox，不持有飞书写入开关。
2. 飞书权限收口：为正式 Worker 单独建飞书自建应用/机器人，仅授予目标多维表格所需读写范围；收回旧 H5 Worker 的写权限/令牌；将旧 H5 改用只读/停用直写，凭据轮换。
3. 旧 H5 入口停用：先在测试租户验证新 Worker 幂等重放、补齐差异；再在低峰窗口以特性开关/路由重接切断旧 Worker 写路径，保留只读展示；停止旧 Worker 写任务并撤销写凭据；不得在窗口前停用线上服务。
4. 同步可靠性：Outbox 状态 pending/processing/retry_wait/dead_letter；Worker 租约领取与幂等键去重；指数退避重试，超过阈值进入死信并告警；人工补偿须经审批后按 Outbox 记录重放，不直接改飞书或反向写 PG。
5. 对账：以 PG 正式表为基准，定时按业务表/记录 ID 对齐飞书记录（external_record_map 映射、关键字段、更新时间、附件）；输出差异集，差异只进入人工补偿队列；允许固定窗口迟到，禁止飞书反向覆盖 PG。
6. 灰度与回滚：影子/只读对比 → 小范围乡镇或业务表灰度 → 监控错误率/延迟/死信/重复率 → 扩大流量；回滚时停用灰度路由、恢复旧只读展示，保留 PG 与 Outbox，不删除已同步记录；任何生产切换需单独审批。

## 4. 阻断

- 无飞书测试租户/测试多维表格/测试应用凭据，未执行真实同步、失败重试、死信、对账与切流演练。
- 未获授权修改生产飞书权限、停用线上旧 Worker、关闭旧 H5 直写入口或轮换生产凭据。

## 5. 状态

- 只读盘点与收口方案：完成
- 飞书单向副本（门禁9）：`EXTERNAL_BLOCKED`（无测试租户；线上仍存在直写）
- 旧直写入口收口（门禁10）：`EXTERNAL_APPROVAL_REQUIRED`（发现线上 guard 未部署，需变更授权）
- 切流/回滚方案：`PASS_WITH_GAPS`（文档方案与参考脚本已具备，未在测试环境实测）
