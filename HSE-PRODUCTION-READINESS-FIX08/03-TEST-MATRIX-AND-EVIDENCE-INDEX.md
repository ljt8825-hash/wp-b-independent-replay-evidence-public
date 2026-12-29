# 03 测试矩阵、日志索引与原始退出码

所有测试均围绕隔离库 `127.0.0.1:5433/hse_fix08_test` 与候选 worktree；未访问任何生产第三方服务。原始日志和 JSON 在 `evidence/` 对应 WP 目录中。

## 退出码与摘要

| 项目 | 退出码 | 摘要 | 关键产物 |
| --- | --- | --- | --- |
| 创建测试库 createdb | 0 | hse_fix08_test 新建成功 | evidence/wp-a/createdb.log |
| 基线表 bootstrap | 0 | 4 张最小基础表创建 | evidence/wp-a/bootstrap-base-schema.sql/.log |
| 迁移 --up | 0 | 001–010 全 applied | evidence/wp-a/migration-up.log |
| 迁移 --status | 0 | applied 全 true；ledgerCount 7（历史版本账本） | evidence/wp-a/migration-status.log |
| 环境隔离守卫 | 0 | ok=true；14 checks；0 violations | evidence/wp-a/env-isolation-guard.json |
| WP-B Express+PG | 0 | 23/23 PASS | evidence/wp-b/wp-b-express-pg-e2e.json、run.log、express-startup.log、express-db-down.log |
| WP-C Outbox+Worker+Mock飞书 | 0 | 12/12 PASS | evidence/wp-c/wp-c-outbox-worker-mock-feishu-e2e.json、run.log |
| WP-D 培训作废真实PG E2E | 0 | 11/11 PASS | evidence/wp-d/wp-d-activity-void-pg-e2e.json、express-void-e2e.log |
| WP-E 小程序环境/API | 0 | 15/15 PASS；1 个产品缺口：培训作废 UI 入口缺失 | evidence/wp-e/miniprogram-local-api-e2e.json、run.log、express-local-api-e2e.log |
| WP-F 附件 Mock 存储 | 0 | 10/10 PASS | evidence/wp-f/attachment-mock-storage-e2e.json |
| WP-F 历史迁移合成数据 | 0 | 14/14 PASS | evidence/wp-f/wp-f-migration-e2e.json、migration-*.log、migration-reconcile-full.json |
| WP-G 专项回归 Jest | 0 | 4 suites / 59 tests PASS；首次自写断言文案错误保留 run1 日志 | evidence/wp-g/jest-wp-g-targeted.json/.log、run1.* |
| 小程序契约审计 | 0 | cutover_ready=true；36 v1 路由；56 v1 调用行/33 distinct；non_v1=0；unmatched=0；矩阵 24/24；gaps=0 | evidence/wp-h/audit-miniprogram-mobile-calls.json |

## 关键断言明细（由脚本 JSON 逐项可查）

### WP-B（真实 Express + 真实 PG）
- health 200；登录 fix08_mgr(hse_manager) 200、fix08_prod(production) 200。
- `/api/mobile/v1/me`：无 token 401；非法 token 401；过期 token 401；未绑定微信 401 `WECHAT_BINDING_REQUIRED`；users.employee_id 为空 403 `EMPLOYEE_NOT_BOUND`；已绑定 hse_manager 200。
- RBAC：production 提交活动 403 `FORBIDDEN`；production 作废活动 403 `FORBIDDEN`（后端真实校验）。
- 业务+Outbox：创建活动 201，training_activity_records 行 active、sync_revision=1；同事务 Outbox 1 条 activity/upsert/pending。
- 幂等：同 clientRequestId 重放 201 + idempotentReplay=true，业务 1 行、Outbox 1 条；同 key 并发两请求同 id、1 业务行 1 Outbox；不同 key 并发 2 行、record_no distinct。
- 回滚：携带不存在附件 999999999 → 404 `ATTACHMENT_NOT_FOUND`，业务行 0、Outbox 无残留。
- 伪造提交人：body submitterUserId=999999 → 403 `FORGED_SUBMITTER_IDENTITY`。
- DB 不可达实例（DB_PORT=59999，端口 3081）登录安全失败，不泄露 host/port/db/密码/ECONNREFUSED。

### WP-C（Outbox + Worker + 本机 Mock 飞书）
- 业务成功先于飞书：Mock 飞书 500 时业务记录仍 active，Outbox retry_wait attempts=1 且有 last_error。
- 连续 500 / ETIMEDOUT 后 retry_wait，恢复后 Worker 扫描并 create 成功 → Outbox done、external_record_map synced、last_synced_sync_revision=1。
- done 事件再跑 claimed=0 不重复处理；模拟 map 丢失后重放同事件，Search-Before-Create 找到既有远端行，仅 update 不 create，feishu_record_id 不变。
- search 返回结构异常 → retry_wait，拒绝盲目 create。
- 最大重试 3 次 → dead，attempts=3，processed_at 非空，sys_operation_log 有 outbox_dead 审计。
- search 返回 2 条重复行 → manual_review，Outbox done，map manual_review，不新建远端记录。
- 对账：篡改 Mock 展示副本「记录编号」后，PG record_no 不变，按幂等键可发现不一致；同步链静态扫描 3 文件无 `INSERT/UPDATE/DELETE training_activity_records` 反向写 PG 路径。
- 限制：全部为进程内 MockFeishu；真实飞书租户未测试（EXTERNAL_BLOCKED）。

### WP-D（培训作废真实 PG E2E）
- 未登录 401；无权限 production 403；不存在 404；非法 ID 400。
- 正常作废 200：record_status voided，sync_revision 1→2；Outbox void 事件 1 条且 payload 含 recordStatus=voided、voidReason。
- 重复作废 409 `ACTIVITY_ALREADY_VOIDED`，无新 Outbox，revision 不变。
- 并发两请求：状态 [200,409]，void Outbox 1 条，revision=2。
- FOR UPDATE 行锁：外部事务先 `SELECT ... FOR UPDATE` 持锁，HTTP 作废 450ms 未返回（blocked=true），COMMIT 后 200。
- Outbox 插入失败注入：临时 PG 触发器仅对目标活动的 void Outbox RAISE EXCEPTION，HTTP 返回 500 `ACTIVITY_VOID_FAILED`，业务行仍 active、sync_revision=1、void Outbox 0 条；移除触发器后重试 200 成功。

### WP-E（小程序环境隔离）
- `config.ts` 真实 transpile + mock wx 运行时求值：默认 local、productionEnabled=false、API_BASE=`http://127.0.0.1:3000`。
- buildApiUrl 拒绝绝对生产 URL、协议相对 URL、非 `/api/` 路径、路径穿越（均 `MP_API_PATH_INVALID`）。
- local/test 拒绝生产域名/子域名/公网 IP；缺基址/未知 env/运行时缺失/环境不匹配/production 未显式开启/非 HTTPS 均 fail-closed。
- API_BASE/TEST/PRODUCTION 三环境独立；production 仅显式 productionEnabled=true 且 runtime=release 才返回生产基址。
- 生产域名只出现在 `utils/config.ts`；request.ts/client.ts 中 request/refresh/upload/download 信息接口均使用 buildApiUrl，无直接硬编码 URL，下载 URL 经过 `assertDownloadUrlAllowed`。
- 通过本地 API_BASE 与真实 Express 完成登录、/api/mobile/v1/me、无 token/非法 token 401；旧 `/api/mobile/upload` 404。
- 缺口：静态扫描 `/void|voidActivity` 无命中，小程序端无培训作废入口（`MP_ACTIVITY_VOID_UI_ENTRY_ABSENT`）。

### WP-F（附件 Mock 存储 + 历史迁移）
- 附件：上传 201，PG staging 元数据 sha256/size/bucket/object_key 正确；预览 URL 为 127.0.0.1:9000；同文件重复上传得到 2 个不同 object_key 且无冲突；非法图片 400 且不落库；他人 staging 下载 403、无 token 401；上传者签名 URL 下载 200 且字节一致；活动创建携带 attachmentId 后状态 bound 且 biz_id 正确；绑定后 mgr 下载 200、不同乡镇 production 403、不存在 404；重复绑定 400 ATTACHMENT_INVALID_STATE；1 秒 TTL 签名 URL 过期前后 200→403。
- 历史迁移（合成 JSONL，16 行）：中断 `--fail-after 4` exit1，batch failed、checkpoint_line=4、processed_lines=3、业务行 2；`--resume` exit0，completed_with_errors，reconciled=true，checkpoint=16，totals staged=9/orphan=1/failed=8。重复执行同完成批次返回 alreadyCompleted=true 且行数不变；新 batch_id 重跑不增加业务/附件行（4 活动、2 附件、10 账本、8 失败）。全量 dry 数据：4 活动（2 active + 2 voided，包括 recordStatus=voided 与 已作废），2 个附件 staging，1 orphan，3 条正式失败隔离（EMPLOYEE_MAP_NOT_FOUND、INVALID_RECORD_STATUS、ATTACHMENT_UPLOADER_REQUIRED），5 条格式/缺字段失败（MISSING_LEGACY_ID、INVALID_JSON、MISSING_REQUIRED_FIELD、INVALID_MONTH、INVALID_ATTACHMENT_SIZE）。主键映射与附件 biz_id 关联全部核对通过。
- 限制：历史迁移只验证合成数据；附件迁移写入 `biz_attachments(staging, bucket='legacy-pending-cos')`，未伪造 COS 上传，真实对象迁移需测试桶与凭据（EXTERNAL_BLOCKED）。

## 失败与修正记录

- WP-F 迁移脚本第一版对测试期望计数有误（把正式失败行误认为无账本记录、附件父 source 不一致），首轮失败日志未单独另存（`evidence/wp-f/run.log` 为最终通过输出）；首轮失败原因与修正已在本文件如实说明，最终 `wp-f-migration-e2e.json` 为通过版本，不伪造首轮日志。
- Jest 首次运行 `jest-wp-g-targeted-run1.log/json` 因自写断言异常文案不一致失败（1 failed/58 passed），修正测试后 59/59 PASS。该失败为测试代码自身文案错误，不涉及产品代码缺陷。
- Express 首次启动尝试因 `NODE_ENV=test` 时候选 `app.js` 不自动 listen 导致端口等待超时；改为 `NODE_ENV=development` 后通过。该行为已记录，未修改产品代码。