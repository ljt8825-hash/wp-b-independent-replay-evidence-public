# HSE-PRODUCTION-READINESS-FIX08 最终报告

- 生成时间：2026-12-29（Asia/Shanghai）
- 最终状态：**COMPLETED — WAITING FOR CHATGPT INDEPENDENT ACCEPTANCE**
- 生产准入状态：**NOT_READY**
- 代码候选分支：`local/hse-production-readiness-fix08`
- 基线（FIXUP01）：`69d1bfc10a0234c0df5f4021c9e970f543839fd4`
- FIX08 最终 HEAD：`cff96eaf72c390ea54f54c3c5724a1e19482e7c5`
- 最终 Tree：`8823df2a0dac22434f75b9ac02fe4e73bfb9c798`
- Parent：`69d1bfc10a0234c0df5f4021c9e970f543839fd4`

## 1. 范围与边界执行情况

本机隔离测试目录：`F:\HSE-FIX08-LOCAL-TEST`（执行前不存在并新建）；独立 worktree：`F:\HSE-FIX08-LOCAL-TEST\worktrees\fix08`；隔离数据库：本机 PostgreSQL 17.10 `127.0.0.1:5433/hse_fix08_test`（执行前不存在，未覆盖任何已有库）。全部测试数据、日志、备份与交付物均落在 F 盘。

已遵守：未连接腾讯云生产 PG、未连接/读取生产飞书凭据、未连接生产 COS、未使用生产微信 AppID 做第三方登录、未修改线上 H5/Worker/Nginx/systemd/生产配置、未修改 GitHub main 或 PR #7、未覆盖 `D:\WeChatProjects\miniprogram-1`、未安装 Docker/WSL/其他软件、未执行生产数据库迁移/清理/回填、未新增 npm 依赖（复用候选 worktree 未跟踪 junction `server\node_modules` 指向既有 FIX07/FIXUP01 依赖）、未降低断言或删除测试。

## 2. 分项状态

| 工作线 | 状态 | 依据 |
| --- | --- | --- |
| 本机测试环境（WP-A） | **PASS** | 环境基线、hse_fix08_test 新建、迁移 001–010 全 applied、env 守卫 14 项 0 违规、基线 users/employee 等最小表先行创建 |
| Express + 真实 PG（WP-B） | **PASS** | Express 3000 真实启动/健康 200/停止；真实登录、/api/mobile/v1/me、绑定校验、RBAC、事务提交与回滚、并发幂等、DB 不可达安全失败 |
| 事务与数据一致性 | **PASS** | 业务+Outbox 同事务；附件不存在回滚无残留；同 clientRequestId 并发仅 1 行 1 Outbox；不同 key 并发 record_no 不冲突 |
| Outbox 与 Worker（WP-C） | **PASS（仅本机 Mock 飞书）** | Worker 真实扫描真实 PG Outbox；500/超时/非法响应/重复行/最大次数/死信/审计/恢复/重复事件 Search-Before-Create/对账；真实飞书租户 EXTERNAL_BLOCKED |
| 培训作废（WP-D） | **PASS（后端接口 + 真实 PG）** | POST /api/mobile/v1/activities/:id/void：401/403/404/400/200/409；并发仅一方成功；FOR UPDATE 行锁阻塞证明；sync_revision+1；Outbox 同事务；Outbox 失败注入完整回滚；重复请求无重复事件 |
| 小程序本机联调（WP-E） | **PASS_WITH_GAPS** | 配置模块真实求值 local=127.0.0.1:3000、生产域名 local/test 拒绝、fail-closed 矩阵、上传/下载/登录/刷新统一 buildApiUrl、本地 Express API 真实连通；缺口：培训作废在小程序端无 API 封装/页面入口；真实微信开发者工具/真机/测试 AppID/微信登录 EXTERNAL_BLOCKED |
| 附件（WP-F，Mock 存储） | **PASS（Mock 对象存储）** | 上传元数据入 PG、重复上传独立对象、损坏图片拒绝、staging/绑定后下载鉴权 401/403/404、绑定业务记录、重复绑定拒绝、签名 URL 过期 403；真实 COS EXTERNAL_BLOCKED |
| 历史迁移（WP-F，合成数据） | **PASS** | 16 行合成 JSONL：10 唯一记录，重复 1，staged 9（mapped 6 + staged 3）、orphan 1、失败 8；中断 checkpoint 4 后 resume 完成；同批次重复执行幂等；新批次重复执行不增业务行；历史 voided/已作废保留；未知 recordStatus fail-closed；未读取生产数据 |
| 证据交付（WP-H） | **PASS** | 本地交付目录、原始 ZIP、SHA256SUMS、FILE_SIZES、公开仓库上传与逐文件回读核验结果见最终回复与 `remote-verification` 本地目录 |

## 3. 本轮实际发现的缺陷与修复（WP-G）

### 缺陷 1：Mock 附件存储忽略本机地址配置，导致 local 小程序拒绝下载 URL

- 复现证据：`evidence/wp-g/repro-mock-storage-public-url.log`（设置 `COS_MOCK_BASE_URL=http://127.0.0.1:9000`，实际仍返回 `https://mock-cos.local/...`，FIXUP01 小程序 local 下载校验仅允许回环/RFC1918，将拒绝该地址）。
- 影响：本机 Mock 对象存储联调时下载授权 URL 与 local 环境隔离策略不一致，无法完成本机端到端下载验证。
- 根因：`createStorageFromEnv` 的 mock 分支只传 bucket，未透传可配置 baseUrl。
- 修复：`server/services/attachmentStorage.js` 支持可选 `COS_MOCK_BASE_URL` 透传给 `MockAttachmentStorage`；默认仍为 `https://mock-cos.local`；生产仍禁止 mock。
- 验证：WP-F 附件 10/10 PASS；Jest 专项 `fix08-wp-g-fixes.unit.test.js` 等 4 suites/59 tests PASS。

### 缺陷 2：历史迁移把显式作废记录静默迁移为 active

- 复现证据：`evidence/wp-g/repro-legacy-voided-migrated-active.log`（输入 `recordStatus:"voided"`，修复前迁移结果 `record_status=active`）。
- 影响：历史作废培训记录被改写为有效，违反历史状态保留，影响统计与追溯。
- 根因：`r04-legacy-migration.cjs` 的 `applyFormalActivity` 固定写入 `record_status='active'`，未读取历史状态字段。
- 修复：识别 `recordStatus / record_status / legacyStatus / status`；`voided`/`已作废` 保留为 `voided`；`active/valid/有效` 为 `active`；缺省保持 `active`；其他未知值返回 `INVALID_RECORD_STATUS` fail-closed，不写业务行；ON CONFLICT 同步 `record_status`。
- 验证：WP-F 14/14 PASS（含 2 条历史作废保留、未知状态进入失败隔离）；Jest 专项 PASS。

### 未实施修复的已确认产品缺口

- FIXUP01 的培训作废仅新增后端接口与权限校验；当前小程序候选副本未发现调用 `POST /api/mobile/v1/activities/:id/void` 的 API 封装或页面入口。该缺口已在 WP-E 报告中标记 `MP_ACTIVITY_VOID_UI_ENTRY_ABSENT`（P2 产品缺口），本轮未为通过检查而伪造 UI 入口。后端能力已由 WP-D 真实 PG E2E 验证通过。

## 4. 测试执行记录（原始日志均在 evidence 下）

| 测试 | 命令/脚本 | 结果 | 原始产物 |
| --- | --- | --- | --- |
| 本机基线/迁移 | run-migrations.cjs --up/--status | exit 0；迁移 001–010 applied | evidence/wp-a/migration-up.log、migration-status.log |
| 环境隔离守卫 | wp-d-fix08-env-guard.cjs --root worktree | exit 0；ok=true；14 checks；0 violations | evidence/wp-a/env-isolation-guard.json |
| Express+真实PG | tools/wp-b-express-pg-e2e.cjs | exit 0；23/23 PASS | evidence/wp-b/wp-b-express-pg-e2e.json、run.log、express-startup.log、express-db-down.log |
| Outbox+Worker+Mock飞书 | tools/wp-cd-outbox-void-e2e.cjs | exit 0；WP-C 12/12 PASS；WP-D 11/11 PASS | evidence/wp-c/wp-c-outbox-worker-mock-feishu-e2e.json、run.log；evidence/wp-d/wp-d-activity-void-pg-e2e.json、express-void-e2e.log |
| 小程序环境+附件 Mock | tools/wp-ef-miniprogram-attachment.cjs | exit 0；WP-E 15/15 PASS；WP-F 附件 10/10 PASS | evidence/wp-e/miniprogram-local-api-e2e.json、run.log；evidence/wp-f/attachment-mock-storage-e2e.json |
| 历史迁移合成数据 | tools/wp-f-migration-e2e.cjs | exit 0；14/14 PASS | evidence/wp-f/wp-f-migration-e2e.json、migration-*.log、migration-reconcile-full.json |
| 小程序契约审计 | audit-miniprogram-mobile-calls.cjs | exit 0；cutover_ready=true；36 v1 路由；56 v1 调用行/33 distinct；non_v1=0；unmatched=0；矩阵 24/24；gaps=0 | evidence/wp-h/audit-miniprogram-mobile-calls.json |
| 修复专项回归 | Jest 4 suites | exit 0；4 suites/59 tests PASS（首次测试断言文案错误保留在 evidence/wp-g/jest-wp-g-targeted-run1.*） | evidence/wp-g/jest-wp-g-targeted.json、log |
| D 盘原项目只读 | 哈希遍历 | 157 文件/1,329,792 bytes 与 FIX07/FIXUP01 基线一致；未写入 | evidence/wp-e/miniprogram-local-api-e2e.json |

未重复执行 FIX07 全量 159 suites / 2720 tests；本轮代码只影响附件存储 mock 配置与历史迁移脚本，已执行对应专项与相关回归。

## 5. 外部阻断与未完成事项

| 编号 | 事项 | 状态 | 说明 |
| --- | --- | --- | --- |
| EXT-01 | 真实飞书租户同步 | EXTERNAL_BLOCKED | 无授权与测试凭据；WP-C 仅为本机 Mock 飞书，不代表真实租户通过 |
| EXT-02 | 真实 COS 桶上传/签名/下载/生命周期 | EXTERNAL_BLOCKED | 无独立测试桶与凭据；WP-F 仅为 MockAttachmentStorage + 本机 HTTP 过期模拟 |
| EXT-03 | 真实微信开发者工具导入/微信登录/真机/体验版 | EXTERNAL_BLOCKED | 无测试 AppID/测试账号；未使用生产 AppID；本机以 Node 对 config.ts 真实求值 + mock wx 运行时 + 本机 HTTP API 验证 |
| EXT-04 | 小程序培训作废 UI 入口 | PRODUCT_GAP（P2） | 后端接口完整并通过真实 PG E2E；小程序端无对应 API 封装/页面入口，需产品确认后实现 |
| EXT-05 | 真实生产数据历史迁移 | 未执行（禁止） | 仅合成数据；严禁读取迁移生产数据 |
| EXT-06 | Docker/WSL 隔离 | 不适用 | 本机无 Docker Desktop；WSL 无发行版；本轮使用本机 PostgreSQL 17.10 + Node 进程隔离，未安装任何软件 |

## 6. 测试数据库清理方案（未自动删除）

测试数据库 `hse_fix08_test` 保留供 ChatGPT 复现；不自动删除。清理须人工确认后单独执行（只允许本机 5433 实例）：

```powershell
$env:PGPASSWORD='<本机测试口令>'
D:\PostgreSQL\17\bin\pg_ctl.exe -D <本机PG数据目录> status
# 确认无活动连接且库名精确为 hse_fix08_test 后：
D:\PostgreSQL\17\bin\dropdb.exe -h 127.0.0.1 -p 5433 -U postgres hse_fix08_test
```

或保留数据库，仅由 DBA 在后续 FIX08 复现结束后按变更单清理。不得影响实例内其他历史测试库。

## 7. 下一阶段生产准入所需条件（全部满足前不得 READY）

1. ChatGPT 对 FIX08 候选 HEAD `cff96eaf72c390ea54f54c3c5724a1e19482e7c5` 与完整证据独立复现/验收通过，确认本轮专项修复与未修复 UI 缺口处置决策。
2. 真实飞书**测试租户**凭据与目标表白名单批准，完成真实飞书同步/重试/死信/对账验证；禁止使用生产租户。
3. 独立测试 COS 桶与只读/最小权限凭据，完成真实对象上传、签名下载、过期、越权与生命周期验证。
4. 提供非生产微信测试 AppID/测试账号，完成微信开发者工具、体验版/真机登录、员工绑定、上传下载与培训作废入口端到端验证；确认培训作废 UI 需求并实现回归。
5. 业务方确认培训作废业务语义（当前服务保留 record_status=voided、sync_revision+1、原因进入 Outbox payload；业务表无独立 void_reason/voided_by 列的历史语义）及历史迁移作废状态映射。
6. 生产备份恢复演练、生产变更单/窗口审批、生产数据库迁移回填审批、用户明确生产上线授权；生产配置复查与回滚方案批准。
7. 真实生产数据迁移只允许在审批后用隔离副本/只读基线按 runbook 执行，并完成迁移前后对账；严禁本轮测试脚本直连生产。

**代码通过、Mock 测试通过或报告完成，均不等于生产 READY。**