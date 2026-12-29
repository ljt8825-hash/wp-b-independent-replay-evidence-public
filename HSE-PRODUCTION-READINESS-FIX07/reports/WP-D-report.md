# WP-D 专项报告：测试环境接通（离线代码/脚本准备与隔离实测）

## 1. 总览

| 子项 | 本轮完成内容 | 状态 |
| --- | --- | --- |
| A. Docker（API/Worker/Compose/健康检查/重启/Outbox 重试死信/缺密钥 fail-closed） | 静态配置检查脚本+JSON 证据；复用并补充 Docker 验证脚本/手册；本机与腾讯云均无 Docker Engine，真实容器测试未执行 | 材料/静态 PASS；真实运行 **EXTERNAL_BLOCKED** |
| B. PostgreSQL（版本兼容/Schema/迁移/回滚/备份恢复/数据完整性） | 隔离 PostgreSQL 17.10 重新执行备份→恢复→迁移 010→正常回滚→篡改后回滚拒绝演练，exit=0 | 隔离实测 PASS；生产 PG 预检/备份恢复 **EXTERNAL_BLOCKED / EXTERNAL_APPROVAL_REQUIRED** |
| C. 飞书（测试租户/单向同步/重复/失败重试/对账） | Outbox Mock/单测 PASS + 接入清单/用例矩阵与切换回滚手册就绪；无测试租户 | 离线准备 PASS；真实联调 **EXTERNAL_BLOCKED** |
| D. COS（私有桶/上传下载/短时 URL/越权防护/附件元数据） | 接入检查清单/验证脚本就绪（复用 FIX06 `verify-cos-real-test-bucket.cjs`）；无测试桶/CAM 凭据 | 离线准备 PASS；真实联调 **EXTERNAL_BLOCKED** |
| E. 微信（测试 AppID/账号/OpenID 绑定/角色权限/真机） | 小程序独立副本+Mock/静态契约 PASS + 验证清单就绪；无测试 AppID/Secret/账号/真机 | 离线准备 PASS；真实联调 **EXTERNAL_BLOCKED** |

所有 PASS 均为执行方离线/隔离/Mock 自检，不代表生产真实环境通过；无外部条件时不虚构测试通过。

## 2. A. Docker 测试环境

### 2.1 环境只读检查（沿用 FIX06，FIX07 复核同类条件）

- 本机 Windows：`docker` / `podman` / `nerdctl` NOT_FOUND，WSL 无发行版；无生产 DB/COS/微信环境变量（FIX06 `evidence/wp-d` 与 `local-runtime-check.ps1`）。
- 腾讯云 `82.156.23.157`：`docker/containerd` inactive，无 docker/podman/nerdctl/psql/postgres/pg_dump/pg_restore；未获授权不改线上。证据 `reference/tools-fix06/tencent-readonly-check.sh` 与 FIX06 `tencent-readonly-check.log`。

### 2.2 FIX07 静态检查结果

命令：`powershell -File reference/tools-fix07/docker-static-check-fix07.ps1`（针对 FIX07 候选 worktree），exit=0；证据 `evidence/wp-d/docker-static-check.json`、`docker-static-check.log`。关键结果：

- `hasApiService=True`（`hse-backend`）、`hasWorkerService=True`（`hse-outbox-worker`）
- `workerUsesSameImage=True`（共享 `hse-backend:prod`）、`workerCommandRunsOutbox=True`（`node scripts/run-outbox-worker.cjs`）
- `workerSingleReplica=True`、`workerReadOnlyRootfs=True`、`workerHealthcheckDisabled=True`（Worker 不监听 HTTP，避免伪造 healthy）
- `apiHealthcheckNodeFetch=True`（`/api/health`）、`apiBindsLoopback=True`（`127.0.0.1:3000:3000`）
- `apiDependsOnDbHealthy=True`、`workerDependsOnDbHealthy=True`（`hse-db: service_healthy`）
- `composePostgresFailClosed=True`（`${POSTGRES_PASSWORD:?...}`）、`dbPasswordSingleSource=True`
- `envFileReferenced=True`（API/Worker 均 `../.env.production`）
- `envGuardRejectsMissingPlaceholderMismatch=True`（`productionEnvGuard.js` 校验 `JWT_SECRET`、`JWT_REFRESH_SECRET`、`DB_PASSWORD`、`__REQUIRED_`、`PASSWORD_MISMATCH`）
- `dockerfileBase=node:24-slim`、`dockerfileNonRootUser=True`（USER nodejs）、`dockerfileHealthcheckFetch=True`、`dockerfileRunsApi=True`
- `hasDockerEngine=False`

### 2.3 已交付 Docker 运行材料（交具备 Docker 的隔离测试机执行）

- `reference/WP-D-DOCKER-VALIDATION.sh`（FIX06 验证脚本，覆盖：缺 `POSTGRES_PASSWORD/JWT_SECRET/JWT_REFRESH_SECRET` 时 `docker compose config` 必须失败；构建 API/Worker 镜像；启动 `hse-db`/`hse-backend`/`hse-outbox-worker`；等待 API healthy 并请求 `/api/health`；比较 API/Worker DB 配置哈希一致（不打印密钥）；重启 API/Worker；Worker 租约/重试/失败任务验证指引）。
- `reference/WP-D-DOCKER-VALIDATION.README.md`：隔离主机准备、测试 env 规范、端口冲突说明、第 5 节真实 PG 容器 Worker 租约恢复/任务重试/失败任务处理步骤、报告模板。
- 复用的代码侧测试：`production-env-guard`、`outbox-worker`、旧飞书守卫等在 FIX06 静态相关测试 3 suites/35 tests PASS；FIX07 的 WP-B 4 suites/62 tests 及全量 Jest 159 suites/2720 tests 再次通过（Mock/隔离）。

### 2.4 需要在 Docker 测试机实测的验收用例

1. 缺密钥/占位符/弱默认密码/DB 与 POSTGRES 密码不一致 → compose 启动或 API 进程 fail-closed，保存退出码与日志。
2. API/Worker 独立容器启动，API `/api/health` 通过；Worker 进程活跃、单副本、重启策略与只读根文件系统生效。
3. `docker compose restart hse-outbox-worker`/停止/kill 后重启：租约 `locked_at/locked_by` 到期回收，无重复业务副作用。
4. 测试库制造飞书失败（可恢复/不可恢复）：Outbox 进入 `retry_wait`→重试成功 `done`，或达最大重试进入 `dead`，错误摘要保留且不含密钥；人工重放留痕。
5. 容器日志/`pg_stat_activity`/Outbox 积压 SQL 可观测；缺密钥日志无误报成功。

## 3. B. PostgreSQL 隔离演练（本轮真实执行，仍非生产）

### 3.1 环境与版本

- 本机隔离 PostgreSQL `17.10`，监听 `127.0.0.1:5433`（`pg_isready` accepting connections；`select version()` 返回 PostgreSQL 17.10 on x86_64-windows）。
- 仅使用隔离测试库 `test_fix07_backup_src`、`test_fix07_restore_migrate`、`test_fix07_restore_modified`；未连接生产 PG，不使用生产备份。
- 演练脚本：`reference/tools-fix07/wp-d-pg-backup-restore-drill-fix07.cjs`（由 FIX06 隔离演练脚本适配 FIX07 路径/库名，仅操作 `test_fix07_*`）。
- 结果证据：`evidence/wp-d/wp-d-pg-drill.log`、`evidence/wp-d/pg/wp-d-pg-backup-restore-migration-drill.json`、`backup-restore-migration-drill.log`、`wp-d-pg-backup-source.dump`（FIX07 运行生成 74,225 bytes）。

### 3.2 演练结果（exit=0）

| 步骤 | 结果 |
| --- | --- |
| 源库基线（迁移 001/005/006/007/008/009 + 历史业务数据） | 16 表；关键行数：hazards=3、grid_inspection_records=2、biz_attachments=2、pg_sync_outbox=2、wechat_user_bindings=1、employee=1、users=1 |
| `pg_dump` 备份 | BACKUP size=74,225 bytes；sha=`4dfd67fab531382dd4daef2fb83884f1046f81fd87bc637f04b102b93c80f50c` |
| 恢复后数据一致性（Schema/索引/约束/行数/关键摘要 md5） | `RESTORE matched=true`（完整一致） |
| 应用迁移 010（mobile v1 operations） | `MIGRATE 010 ok ledger=43 idx=11` |
| 010 正常回滚 | `ROLLBACK normal ok` |
| 篡改已登记索引定义后再次回滚 | 被来源账本校验拒绝（`UNKNOWN_ORIGIN: 来源账本登记的索引 public.idx_hazards_township 当前完整定义或归属已与 010 预期不一致`），未破坏库结构 |
| 确认范围 | **仅隔离 PostgreSQL 17.10 本机演练**；生产 PG 版本/Schema 差异/生产备份恢复仍未执行 |

### 3.3 与正式目标版本兼容性/生产预检

- 隔离版本 PG 17.10；正式腾讯云 PG 版本与 Schema 无法在本轮独立读取（无生产只读账号/授权），**NOT_VERIFIED / EXTERNAL_BLOCKED**。
- 生产只读预检、迁移前备份、生产恢复演练须使用获批只读账号/维护窗口执行；参考 `reference/WP-B-PRODUCTION-PG-READONLY-PRECHECK.md`、`reference/WP-C-PRODUCTION-PG-PRECHECK.README.md`、`reference/WP-C-BACKUP-RESTORE-RUNBOOK.md`、`reference/WP-C-MIGRATION-RELEASE-PACKAGE.md` 及 FIX06 `tools/audit-readonly-sql.cjs`。

## 4. C. 飞书测试环境接入清单与用例矩阵

### 4.1 接入清单（当前全部缺失 → EXTERNAL_BLOCKED）

- [ ] 飞书测试租户/测试企业（非生产）与应用（测试 AppID/AppSecret，不写入仓库/日志/ZIP）。
- [ ] 测试多维表格：应用权限（bitable 读写）、测试表/字段与生产同构的 schema、测试记录可清理。
- [ ] Worker/Express 环境变量（仅测试环境注入）：`FEISHU_SYNC_ENABLED`、`FEISHU_SYNC_ALLOWED_TARGETS`（白名单仅测试目标）、`FEISHU_OUTBOX_TARGET_MAP`、`FEISHU_CLIENT_MODULE`、`FEISHU_APP_TOKEN` 等。
- [ ] 测试账号与人工验收记录；Outbox 对账基线（`check-outbox-reconciliation.cjs` 结果、`external_record_map` 初始为空）。
- [ ] 网络出口允许访问 `open.feishu.cn`，时间同步正常。

### 4.2 用例矩阵（待真实测试租户执行）

| 用例 | 步骤 | 通过标准 | 当前状态 |
| --- | --- | --- | --- |
| 单向同步 | 测试 API 写隐患/巡查→PG+Outbox→Worker | PG 提交成功；Outbox `done`；测试飞书出现唯一记录；`external_record_map` 映射正确；不反向改 PG | EXTERNAL_BLOCKED（Mock 回归 PASS） |
| 重复同步/幂等 | 重复提交同业务键/同 revision、重放 Outbox | 不产生重复飞书记录；外键映射唯一；`ux_pg_sync_outbox_active_dedup` 生效 | EXTERNAL_BLOCKED |
| 失败重试 | 撤测试应用权限/断网/错误 target | Outbox 进入 `retry_wait`、attempts 增加，恢复后重试成功；PG 业务数据保留 | EXTERNAL_BLOCKED |
| 死信/人工补偿 | 制造不可恢复错误达最大重试 | 进入 `dead` 且保留错误摘要（脱敏）；人工重放有审批与核对记录；无静默丢失 | EXTERNAL_BLOCKED |
| 全量对账 | 执行 `check-outbox-reconciliation.cjs --db test_...` 与 `wp-e-reconcile-fix07.cjs --db test_...` | 差异 0 或差异均有解释/工单；死信/未映射/附件异常清单完整 | EXTERNAL_BLOCKED（脚本合成自检 PASS） |
| 旧写入口关闭验证 | 部署候选 Worker 守卫至隔离测试环境 | 旧写返回 410 且飞书零请求；只读白名单正常；显式 true 仅隔离验证放行 | EXTERNAL_BLOCKED（代码单测 PASS） |

参考切换/回滚手册：`reference/WP-D-FEISHU-CUTOVER-AND-ROLLBACK.md`。

## 5. D. COS 私有桶测试环境接入清单与用例

### 5.1 接入清单（当前 EXTERNAL_BLOCKED）

- [ ] 腾讯云测试私有 COS 桶（非生产桶，禁止公共读），测试 CAM 子账号仅授予该测试桶最小权限（Put/Get/Head/Delete 限于前缀）。
- [ ] 测试环境变量：`COS_SECRET_ID`、`COS_SECRET_KEY`、`COS_BUCKET`、`COS_REGION`、`COS_APP_ID`（仅测试环境注入，不写入日志/报告/仓库）。
- [ ] 测试 PG 中 `biz_attachments` 表可用；附件上传/下载路由与 Express 测试环境已部署。
- [ ] 验证脚本：`reference/tools-fix07`（可复制 FIX06 `verify-cos-real-test-bucket.cjs`）在测试桶执行；报告不包含 Secret。

### 5.2 用例矩阵

| 用例 | 通过标准 | 当前状态 |
| --- | --- | --- |
| 私有桶属性 | `ACL` 非 public-read，匿名 URL 访问被拒 403 | EXTERNAL_BLOCKED（无测试桶） |
| 上传/下载 | 经 Express `/api/mobile/v1/attachments` 上传成功；PG 元数据（bucket/object_key/sha256/size）一致；经授权下载内容 SHA256 一致 | EXTERNAL_BLOCKED（Mock/代码路径 PASS） |
| 短时授权 URL | `GET /api/mobile/v1/attachments/:id/url` 返回带签名的短时 URL，过期后失效 | EXTERNAL_BLOCKED |
| 越权访问防护 | 跨乡镇/跨员工/无权限用户访问返回 403 且不签发 COS URL；篡改 object_key/附件 id 被拒 | 单测类覆盖（T2-4 `getAttachmentDownloadUrl`）PASS；真实桶 EXTERNAL_BLOCKED |
| 附件元数据一致性 | `biz_attachments` 记录、业务关联（biz_type/id）、对象存储对象、下载 SHA256 一致；无孤儿/重复；GC 任务清单符合 | EXTERNAL_BLOCKED（脚本/方案就绪） |

参考检查清单：`reference/WP-D-COS-VALIDATION-CHECKLIST.md`、FIX06 `verify-cos-real-test-bucket.cjs`。

## 6. E. 微信测试环境接入清单与用例

### 6.1 接入清单（当前全部 EXTERNAL_BLOCKED）

- [ ] 微信公众平台测试 AppID/AppSecret（或测试号），合法 HTTPS 业务域名与上传/下载域名（测试域名/候选测试环境，不改生产配置）。
- [ ] 测试员工账号（PG `users`/`employee` 中 active 且未绑定/可绑定）、测试微信账号、可清除的测试 `wechat_user_bindings`。
- [ ] 测试环境 HSE Express（HTTPS）与测试 PG；`WECHAT_APPID`/`WECHAT_SECRET` 等仅测试环境注入。
- [ ] 微信开发者工具/真机（iOS/Android 各一）与测试网络。
- [ ] 候选小程序独立副本按测试 AppID/域名配置构建（不覆盖 D 盘原项目，不改生产配置）。

### 6.2 用例矩阵

| 用例 | 通过标准 | 当前状态 |
| --- | --- | --- |
| 微信登录未绑定 | `wx.login`→`/api/wechat-auth/login` 返回绑定票据，不授予业务 token 权限 | Mock/单测 PASS；真实 EXTERNAL_BLOCKED |
| OpenID 绑定员工 | 票据+员工账密校验通过→active 绑定→JWT；仅 OpenID 无 active 绑定拒绝 | 单测 PASS；EXTERNAL_BLOCKED |
| 员工角色权限 | 不同角色/乡镇仅见授权数据；跨乡镇 403；管理端操作权限正确 | 单测/权限矩阵 PASS；EXTERNAL_BLOCKED |
| 禁用/离职/解绑/会话失效 | 停用员工/软删/绑定 revoked 返回明确错误；401 清会话跳登录 | 单测 PASS；EXTERNAL_BLOCKED |
| 附件上传下载 | 真机上传成功、短时 URL 下载图片/文件，跨权限拒绝 | EXTERNAL_BLOCKED |
| 真机页面回归 | 登录/首页/巡查/隐患/培训/我的全链路无白屏/无旧 `/api/mobile/*` 请求 | EXTERNAL_BLOCKED |

参考清单：`reference/WP-D-WECHAT-MINIPROGRAM-VALIDATION.md`；代码/契约结果见 WP-C 报告。

## 7. 结论

- 离线/隔离可执行部分已全部形成代码、脚本、检查清单和可复查结果：Docker 静态 PASS、PostgreSQL 隔离演练 PASS、飞书/COS/微信离线准备 PASS。
- 所有需要真实外部资源的部分（Docker 引擎、生产 PG、飞书测试租户、COS 测试桶、微信测试 AppID/账号/真机）均明确标记 **EXTERNAL_BLOCKED**，未伪造通过；生产状态仍 **NOT_READY**。

