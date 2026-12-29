# WP-E 专项报告：历史数据、上线准备、对账与监控方案

## 1. 结论

本轮在**不连接生产库、不执行生产迁移**的边界下完成：

1. 历史数据来源清单与正式 PG 承载表/主键口径；
2. 历史 ID 映射、去重/冲突处理、失败补偿与附件迁移规则；
3. 可执行的全量对账脚本、迁移前后记录数核对 SQL、异常记录报告（含离线合成夹具自检）；
4. Outbox 积压/Worker 心跳/飞书失败/PG 连接池/附件失败/权限异常监控 SQL 与告警阈值建议；
5. 正式迁移、灰度切流、回滚操作手册（草案，待审批与测试环境演练）。

**生产历史真实数量、字段完整率、真实重复率未读取生产数据，状态为 `NOT_VERIFIED` / `EXTERNAL_BLOCKED`；本报告中的合成夹具自检不是生产对账结果。**

## 2. 历史数据来源清单

| 来源 | 数据类别 | 当前可见性 | 正式 PG 目标表/承载 |
| --- | --- | --- | --- |
| 飞书多维表格（旧 H5/Worker 直写） | 巡查台账（grid inspection）、H5 隐患排查台账、培训活动台账、入职培训台账、身份/账号/密码哈希、微信绑定、照片/附件 | 仅 FIX06 只读主机检查确认线上旧适配器存在；生产表实际行数/字段结构未读取 → NOT_VERIFIED | `hazards`、`grid_inspection_records`、`training_activity_records`、`employee_induction_records`、`users`、`employee`、`wechat_user_bindings`、`biz_attachments`、`external_record_map` |
| 旧 H5 / 旧 Worker 请求与直写记录 | 通过 `/api/mobile/*`、`/wps/*` 写飞书的业务记录；历史请求日志（若存在） | 未读取生产日志/飞书表 → NOT_VERIFIED | 对应业务表 + `legacy_migration_batches/records/failures` 账本；`external_record_map` 保存来源映射 |
| 旧 D 盘小程序 | 页面/交互客户端，不保存服务端权威业务数据；历史本地缓存非权威 | D 盘只读 157 文件已盘点；无服务端数据 | 不作为迁移数据源；客户端切换见 WP-C |
| 新架构运行产生数据 | PG 业务表 + `pg_sync_outbox` + `external_record_map` + 附件元数据 | 隔离 PG 演练已覆盖表结构；生产数量未读取 → NOT_VERIFIED | 正式 PG 唯一权威源；飞书仅为只读展示副本 |
| 附件/照片 | 飞书素材或旧 COS/服务器照片路径、业务图片字段（`rectified_photo`/`image_content` 等） | 旧记录引用存在（飞书/旧 H5），生产对象数量未读取 → NOT_VERIFIED | COS 私有桶对象 + `biz_attachments` 元数据（biz_type/biz_id/slot/bucket/object_key/sha256/size） |

**真实数量口径**：迁移前必须由获批只读账号执行 `wp-e-pre-post-count.sql` 获取每张表精确 count，并对飞书各测试/生产源表导出清单与 `legacy_migration_records` 对账；未取得该证据前不得填写“已核对 N 条/全部迁移完成”。

## 3. 正式 PG 主键与历史 ID 映射

1. **正式主键**：各业务表 `id bigserial` 为 PG 内部主键（以候选迁移 `001_r03_core_tables.sql` 等为准）；`legacy_migration_records.target_pg_id` 记录历史记录到 PG id 的映射，`external_record_map` 记录 PG 业务 → 飞书 `app_token/table_id/record_id` 映射。
2. **历史自然键/幂等键**：`hazards` 采用业务编号/客户端 `client_request_id`（进入工作流字段/独立列前须以实际 Schema 为准）；`grid_inspection_records` 以旧记录唯一键/业务日期+人员+点位+`client_request_id`（若旧表提供）；培训类以旧台账记录 ID/业务唯一键；所有历史记录以 `(source, entity, legacy_id)` 唯一约束写入 `legacy_migration_records`，禁止重复插入同一历史 ID。
3. **映射流程**：
   - 读取飞书/H5 源数据 → 规范化（字段名、枚举、时间、部门/乡镇、手机号脱敏策略）→ 计算 `payload_sha256`；
   - 写入/更新 `legacy_migration_records`（`status=staged`），按业务规则匹配已有 PG 记录或新建业务记录后置 `mapped` 并回填 `target_pg_id`；无法匹配且不满足自动建单条件的置 `orphan` 并进入异常清单；
   - 同步生成/更新 `external_record_map`（含 `migration_batch_id`、`feishu_record_id`、`last_synced_sync_revision`、`sync_status`）；
   - 批次控制表 `legacy_migration_batches` 记录 `source_file/sha256/total_lines/processed_lines/checkpoint_line/staged_count/orphan_count/failed_count`，支持断点续跑。
4. **ID 冲突规则**：如果历史 ID 与 PG 已有业务记录冲突，禁止直接覆盖或改主键；按“业务自然键匹配 → 人工确认合并 → 保留冲突双方并标记 `manual_review`/失败账本”的顺序处理；所有覆盖/合并必须有审批记录与前后 SHA256。

## 4. 去重、冲突处理与失败补偿

| 场景 | 规则 | 输出/记录 |
| --- | --- | --- |
| 同一历史 `(source, entity, legacy_id)` 重复导入 | 唯一约束去重；重复行不新增业务表记录，记录命中已有映射 | `legacy_migration_records` 唯一键；对账报告 `LEGACY_DUPLICATE_KEY`（若原始文件重复则先入 failures/异常清单） |
| 同一业务多来源（旧飞书、旧 H5、人工补录） | 以业务自然键 + 内容摘要比对；完全一致合并映射；字段不一致不自动覆盖，进入 `legacy_migration_failures`/异常报告人工裁决 | 差异字段快照、来源、行号、SHA256 |
| 目标 PG 业务记录已存在 | 不新建重复记录；补写/核对 `external_record_map` 与 `legacy_migration_records` 映射；任何业务更新须遵守主数据审批 | 映射记录、对账零差异 |
| 飞书同步失败 | 业务 PG/Outbox 同事务已提交；Worker 重试（`attempts/next_retry_at`）；达上限进 `dead` 并保留脱敏错误摘要；修复后人工重放 | `pg_sync_outbox`、`external_record_map.sync_status/manual_review`、对账报告 |
| 历史源记录缺失/孤立 | 置 `orphan` 或 `LEGACY_TARGET_MISSING`，不伪造目标记录；人工确认/补证后再迁移 | `legacy_migration_records.status=orphan`、`legacy_migration_failures` |
| 附件缺失/无法读取 | 不阻塞业务记录迁移但记录 `attachment_sync_state`/失败清单；缺失对象明确标记，禁止伪造占位对象冒充实物 | `biz_attachments`/附件异常清单 |
| 回滚/失败批次 | 批次标记 `failed` 保留 checkpoint 与失败行；修复后按 `batch_id` 幂等重跑；禁止清空失败账本掩盖问题 | `legacy_migration_batches`、`legacy_migration_failures` |

## 5. 附件迁移

1. 源：旧飞书素材/照片字段、旧 H5 文件路径/旧 COS 对象、历史台账中的图片引用；目标：COS 测试/生产私有桶（按环境隔离，禁止公共读）。
2. 迁移键：以 `(source, entity, legacy_id, slot)` 关联附件；目标 `biz_attachments` 保存 `biz_type/biz_id/slot/bucket/object_key/original_name/mime_type/size_bytes/sha256/status`。
3. 完整性校验：下载源对象计算 SHA256 与大小；上传目标 COS 后回读 Head/下载比对 SHA256；对账脚本核对元数据完整性与业务关联（oracle：`bucket/object_key/sha256/size_bytes` 非空、状态非 error）。
4. 越权与隐私：附件对象仅私有桶；下载仅由 Express 经 `mobileAuthGuard`+业务权限签发短时授权 URL；照片 URL 不长期公开；迁移日志不打印原图 base64/敏感凭据。
5. 当前状态：代码/单测/元数据模型与清单就绪；真实源对象数量和真实 COS 迁移 **EXTERNAL_BLOCKED / NOT_VERIFIED**。

## 6. 对账脚本与记录数核对

### 6.1 脚本清单

| 脚本/文件 | 用途 | 本轮实测 |
| --- | --- | --- |
| `reference/tools-fix07/wp-e-reconcile-fix07.cjs` | 全量只读对账/异常报告：表计数、legacy 重复/未映射/目标缺失、Outbox dead/超限、附件元数据/失败、微信绑定指向停用员工、active 用户无员工；支持 `--fixture` 离线自检与 `--db test_*` 只读事务（拒绝非 test_ 库/`safety_dashboard`） | 离线合成夹具自检 exit=0：`evidence/wp-e/wp-e-reconcile-self-test.log/.json`，检出 8 类异常（LEGACY_NOT_MAPPED、LEGACY_TARGET_MISSING、LEGACY_DUPLICATE_KEY、OUTBOX_DEAD、ATTACHMENT_METADATA_INCOMPLETE、ATTACHMENT_FAILED、WECHAT_BINDING_TO_INACTIVE_EMPLOYEE、ACTIVE_USER_WITHOUT_EMPLOYEE）；**合成数据，不是生产数据** |
| `reference/tools-fix07/wp-e-pre-post-count.sql` | 迁移前/后 16 张表精确行数 + legacy 账本状态/批次 checkpoint；`BEGIN TRANSACTION READ ONLY` | 未对生产执行（无授权/无只读账号）；需在隔离测试库或获批只读窗口执行并保存前后 stdout |
| `reference/tools-fix07/wp-e-synthetic-fixture.json` | 对账脚本离线自检夹具（明确 synthetic，不是生产） | 已用于自检 |
| 候选自带 `server/scripts/check-outbox-reconciliation.cjs` | Outbox/外部映射只读对账 CLI（强校验 `test_*`，单行 JSON，支持差异明细） | 既有测试/回归通过；真实测试库待执行 |
| 候选自带 `server/scripts/audit-feishu-write-paths.cjs` | 飞书写路径审计（防新增旧直写） | FIX07 exit=0，unclassified=0（见 WP-B） |

### 6.2 异常记录报告结构

`wp-e-reconcile-fix07.cjs` 输出 JSON：`schema=hse.fix07.reconcile-report.v1`、`generated_at`、`mode`、`target_counts`/`expected_counts`、`anomaly_count`、`anomaly_by_code`、`anomalies[]`（含 code/table/legacy key/outbox aggregate/attachment id/binding id 等上下文）、`has_diffs`；`note` 明确只读，不自动修复。异常处置必须进入人工工单/审批，脚本不执行写操作。

## 7. 监控告警方案

SQL 口径基线：`reference/tools-fix07/wp-e-monitoring-queries.sql`（只读事务，供 Postgres Exporter/运维巡检接入）；阈值可按上线窗口调整，但指标口径固定。

| 监控项 | 指标/查询（M 编号） | 建议告警阈值（初稿，需测试环境校准） | 处置 |
| --- | --- | --- | --- |
| Outbox 积压 | M1 按状态数量 + 最老等待秒数；M2 due_now | `pending+retry_wait > 100` 或 oldest_age_seconds > 300s；due_now > 50 | 检查 Worker 进程/日志/飞书连通性，必要时限流入口或扩容单副本 Worker（需变更审批） |
| Worker 心跳/租约 | M4 最近 `processed_at`、active processing leases、最新 `locked_at`；进程层面 Docker restart/health | seconds_since_last_done > 300s（有积压时）或 stale_processing > 0（`locked_at` 超 10 分钟） | 重启 Worker、观察租约回收、核对幂等 |
| 飞书失败 | M2 dead_letters、M3 last_error 按 aggregate/status、external_record_map sync_status<>synced | dead_letters > 0 立即告警；non-synced 持续增长或 > 50 | 读脱敏 last_error，修复测试/生产目标权限后按 runbook 人工重放；不反向改 PG |
| PG 连接池 | M5 按 application_name/state 连接数、total/max_connections | total > 80% max_connections 或应用池等待超时/错误率升高 | 排查连接泄漏/慢查询；禁止盲目重启生产 DB |
| 附件失败 | M6 attachment_storage_gc_tasks 积压/dead、biz_attachments 元数据不全/error | dead>0 或 error 增长或 oldest_age_seconds > 600s | 检查 COS 权限/桶/网络与元数据；异常附件清单人工补偿 |
| 权限异常 | M7 active 绑定指向缺失/已删除员工、active 用户无 employee、失败登录锁定（若审计） | 任一 >0 告警；登录失败/锁定激增告警 | 停用/解绑异常绑定，审计账号/员工数据；不凭 OpenID 放行业务 |

接入建议：Postgres Exporter → Prometheus/告警平台（或云监控）按上述 SQL 做自定义采集；Docker 侧采集容器 running/restart count/healthcheck 与脱敏日志；飞书 API 失败率与 Worker 日志关联 Outbox `dead`。本轮未部署真实监控，生产接入 **EXTERNAL_BLOCKED / EXTERNAL_APPROVAL_REQUIRED**。

## 8. 正式迁移、灰度切流和回滚操作手册（草案，不执行生产）

### 8.1 前置审批与冻结

- 变更窗口、业务负责人、安环/运维审批；生产 DB 只读预检与备份完成且校验可恢复；冻结旧 H5/Worker 写入口（先执行 WP-B 关闭方案，禁止双写）。
- 确认正式 PG 为唯一权威源；飞书仅只读副本；所有写请求 API 走 HSE Express HTTPS。

### 8.2 迁移步骤（拟）

1. 只读采集：执行 `wp-e-pre-post-count.sql` 得迁移前基线计数；导出飞书/旧源清单并计算 SHA256；记录 `legacy_migration_batches` 初始状态。
2. Dry-run：在隔离/测试库用相同输入运行迁移工具（dry-run batch），核对 `staged/mapped/orphan/failed` 与异常报告；确认冲突/escalation 清单。
3. 正式迁移：按来源/实体分批（先基础账号/员工映射，再隐患、巡查、培训、附件；每批更新 checkpoint），业务 PG 与 Outbox 同事务写入，附件先上传 COS 并校验 SHA256。
4. 批后核对：执行 `wp-e-pre-post-count.sql` 迁移后计数、`check-outbox-reconciliation.cjs`、`wp-e-reconcile-fix07.cjs`（生产只读如工具限制需由获批只读脚本等价执行，不绕过审批）；核对每批记录数 = 源总数、成功+失败+例外解释守恒。
5. 飞书同步：Worker 处理 Outbox，按 WP-D 飞书用例验证；对账差异清零或全部有工单；监控观察 24h。

### 8.3 灰度切流

- 按白名单账号/乡镇/业务域逐步接入；每批验证 API 权限、PG 落库、Outbox 成功/失败、飞书只读展示一致；禁止旧 Worker 同时写同一业务。
- 切流前确认旧写守卫已生效（旧写 410），旧只读入口仅作过渡并逐步下线。

### 8.4 回滚

1. 触发条件：迁移批次出现不可接受数据偏差/重复、Outbox 大量死信且不可恢复、权限越权、生产 API 严重错误。
2. 应用回滚：停止新流量/关闭新写入入口（或切回上一稳定候选，需发布审批）；保留 PG 数据、Outbox、迁移账本与日志，不删除。
3. 数据回滚：仅在确认影响范围后按审批使用迁移前备份/隔离演练过的恢复流程；禁止未审批直接覆盖生产；恢复后重新执行只读计数/对账并记录。
4. 旧 H5/飞书直写默认不自动恢复，避免与新 PG 数据分叉；若业务确需临时恢复，必须经安全/业务审批并先评估双重写入冲突。

## 9. 状态清单

| 检查项 | 状态 |
| --- | --- |
| 历史数据来源清单 | PASS（来源与目标表口径） |
| 真实历史数据数量/字段完整率 | NOT_VERIFIED / EXTERNAL_BLOCKED（未读取生产） |
| PG 主键/历史 ID 映射、去重冲突失败补偿、附件迁移规则 | PASS（设计/脚本就绪） |
| 全量对账脚本、记录数核对脚本、异常记录报告 | PASS（离线合成夹具自检）；真实只读执行 EXTERNAL_BLOCKED |
| 监控方案 | PASS（SQL/阈值/接入设计）；生产部署 EXTERNAL_BLOCKED |
| 正式迁移/灰度切流/回滚手册 | PASS（草案）；执行需 EXTERNAL_APPROVAL_REQUIRED |

