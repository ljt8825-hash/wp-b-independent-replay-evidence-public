# HSE-PRODUCTION-FIX04 · WP-D 外部生产上线准备报告

- 执行日期：2026-12-28（本地隔离/只读核验；未连接生产 PG，未修改生产配置/飞书/COS/微信/Cloudflare/systemd/Nginx）
- 总体状态：`EXTERNAL_BLOCKED`（D1/D2/D4/D5）/ `EXTERNAL_APPROVAL_REQUIRED`（D3 飞书切换审批）
- 说明：以下未执行的真实联调均未用 Mock、合成数据或静态检查冒充通过。

## D1 Docker：EXTERNAL_BLOCKED

| 检查项 | 实际结果 | 证据 |
|---|---|---|
| 本机 Windows 容器运行时 | `docker` / `podman` / `nerdctl` 均 NOT_FOUND；WSL 无已安装发行版 | 命令原始输出（本报告生成时检查） |
| 腾讯云生产主机 `82.156.23.157` | `docker` / `podman` / `nerdctl`/ `psql` 均 NOT_FOUND；`systemctl is-active docker podman` → `inactive`/`inactive`；生产主机不得安装/直接运行容器 | `evidence/wp-d/tencent-readonly-fix04.log` |
| 代码/配置静态准备 | 复用已有 `deploy/docker-compose.production.yml`（SHA256 `fb4ebed4c9b792c1166f012f7dd197a9c62672cd71f2685de6dcc128e53fd8f7`）、`deploy/Dockerfile.backend`（SHA256 `e4f9ede177e10ccde676e4ef4f0965e38fb6c9f5b98722ebaca1c7ca7543020c`）；FIX04 未改动 Docker 配置 | 候选仓库 + 上一轮静态 38/38 证据 |
| 真实构建/启动/健康检查/重启/Worker 异常退出恢复 | **未执行**（无隔离 Docker Engine） | — |
| 可直接执行的验证包 | `reference/docker-isolated-validation.sh` + `reference/docker-isolated-validation.README.md`：在隔离 Docker 主机真实 build、启 API/Worker、健康检查、重启、比对 API/Worker DB 环境一致性、kill Worker 验证重启策略，要求原始日志回传；脚本本身不是 PASS 证据 | 交付 `reference/` |

阻断解除条件：提供独立隔离 Docker Engine（非生产腾讯云主机）或授权专用测试主机；按 README 执行并回传原始日志与 Worker 租约/重试/死信 SQL 证据，才可改判真实 Docker 门禁。

## D2 生产 PostgreSQL 只读预检：EXTERNAL_BLOCKED

| 检查项 | 实际结果 | 证据 |
|---|---|---|
| 本地只读凭据探测 | 本机环境变量名中无 `PG*/POSTGRES*/READONLY*` 只读账号注入（仅检查变量名，不读取/不打印值） | 终端复核 |
| 腾讯云生产主机 | 无 `psql`/`postgres` 客户端命令；`/etc/h5-mobile/h5-mobile.env` 读取为 `Permission denied`（未尝试绕过，未读取任何值/变量名）；未连接生产 PG 5432、未执行任何生产查询 | `evidence/wp-d/tencent-readonly-fix04.log`、`tencent-readonly-exposure-names.log` |
| 只读预检 SQL（FIX04） | `reference/fix04-prod-readonly-precheck.sql`：仅含 `BEGIN TRANSACTION READ ONLY` + 11 条 `SELECT/WITH` + `ROLLBACK`，静态安全扫描 `static_safety_pass=true`、0 禁用关键字 | `evidence/wp-d/prod-readonly-precheck-static.json` |
| 隔离本地 PG 17 dry-run（非生产） | 新建隔离库 `test_fix04_readonly_precheck`，应用候选 001/005/006/007/008/009/010 成功；执行只读 SQL exit=0，输出包含版本/只读事务状态、账本列 `definition_fingerprint` 存在、11 个期望索引目录属性、`pg_opclass` 默认项与约束摘要 | `evidence/wp-d/readonly-sql-isolated-dryrun.log`、`.exit.txt` |
| 生产版本/参数/表结构/索引/迁移状态/冲突差异报告 | **未获取**（无生产只读账号）→ 生产 Schema 状态 `NOT_VERIFIED` / `EXTERNAL_BLOCKED`；不伪造差异结论 | — |
| 复用材料 | `reference/sprint07-prod-schema-readonly-check.sql`（FIX02/FIX03 全量只读预检）+ `reference/fix04-prod-readonly-precheck.sql`（FIX04 增量） | 交付 `reference/` |

差异报告口径（拿到生产只读结果后按此回填）：
- `COMPATIBLE`：生产对象/列/索引与候选 001-010 一致。
- `NEEDS_MIGRATION`：候选 001-010 已定义但生产缺失（需单独审批/备份/演练，本轮不执行）。
- `BUSINESS_CONFIRMATION_REQUIRED`：生产存在旧版/运行期 `ensureTables()` 漂移、或旧 010 已执行但无 FIX04 `definition_fingerprint` 账本列（新回滚脚本会 fail-closed 拒绝删除，需先确认来源）。
- `BLOCKED`：生产冲突会阻断 010（例如旧 `hazards` 缺 `township`、同名索引定义冲突/异表冲突、默认 opclass 多候选或无法解析）。

阻断解除条件：由运维注入生产只读账号（仅 SELECT、一次性授权窗口），在生产执行上述只读 SQL 保存原始 log，并确认使用 `BEGIN TRANSACTION READ ONLY`；不得由本轮执行任何生产 DDL/DML/迁移/回滚。

## D3 飞书单向副本切换准备：EXTERNAL_APPROVAL_REQUIRED

只读复核结果：
- 生产 `/opt/h5-mobile/worker/storage/feishuAdapter.js` 仍包含 `open.feishu.cn`（1 行）与 `open-apis/bitable/v1` 路径（9 行）、`createRecord`（3 行）；文件 SHA256 `11b9a734b457079b388ab6fb2361b9040d0c002684d43283bbc85dbb301f8e78`（仅统计标记，不读取密钥）。
- `/opt/h5-mobile/worker/deploy.js` 文件 SHA256 `bfa0a52b3f2d704af7bf71c0e21f3e0c9f4baf2631e6b370abdd3a35548cacee`，其本身不含上述字面标记，但 `worker/` 目录仍保留 `storage/feishuAdapter.js` 等旧直写模块；上一轮只读已确认 `/opt/h5-mobile/node/server.mjs` 将 `/api/*` 转发到旧 worker，生产 H5 流量尚未切到 Express/PG/Outbox v1。
- 未修改生产飞书权限、未停用/切换 Cloudflare Worker、未改 Nginx/systemd。

已准备切换/回滚清单：
1. **切换前锁定入口**：盘点旧 H5 `/api/mobile/*` 全部写入方法/路径（由 `audit-feishu-write-paths.cjs` 与 WP-C 小程序审计覆盖），确认 Express v1 只读入口可用后，由授权窗口关闭旧 Worker 写入开关/路由。
2. **切换前追平**：导出飞书历史记录与旧 H5 数据，按 WP-H 字段/主键映射回填 PG，记录来源、批次、数量/关键字段/附件对账；未对账不得切换。
3. **切换动作**：Cloudflare Worker/H5 旧 `/api/*` 切到新 Express 入口或下线旧写入；飞书切换为只读展示副本；所有正式写入必须经 Express + PG 事务 + Outbox。
4. **切换后对账**：运行反向写入检测（飞书 API 审计/变更监控，任何飞书直写告警）；定时对比 PG 与飞书展示副本数量/关键字段/Outbox 积压/死信。
5. **回滚清单**：保留旧 Worker/旧 H5 部署包与只读备份；切换异常时先停止新入口写入、恢复旧路由（仅在授权回滚窗口）、以 PG 为准保留已提交 Outbox/来源账本；回滚前后做数据差异清单，禁止反向用飞书覆盖 PG。

审批要求：生产飞书权限变更、Worker 停用/切流、H5 切换、任何生产写入/迁移均需单独明确授权；本轮不执行。

## D4 COS 附件真实联调：EXTERNAL_BLOCKED

- 本机环境变量名无 `COS_*` 凭据注入；无测试桶真实凭据；未执行真实上传/下载/权限/元数据/GC/失败补偿。
- 未用 Mock 冒充真实联调。
- 已准备验收矩阵（需提供测试桶 + 测试凭据 + 测试租户后执行）：
  1. 私有桶 PutObject 上传成功，PG 附件元数据（bucket/key/owner/size/sha256/sha256）与业务记录同事务/补偿一致；
  2. 服务端上传授权：未认证/越权角色/跨部门附件上传被拒；
  3. 短时下载 URL：有效期内可下载，过期/越权被拒；禁止前端直连长期密钥；
  4. 附件归属与权限：仅归属人/授权角色可读，审计日志落库；
  5. 文件删除与 GC 安全检查：仅删除无业务引用的孤儿附件，失败可重试；
  6. 上传失败补偿与审计：模拟 COS 超时/失败，业务可感知且不留悬空元数据。

## D5 微信小程序真实登录/真机：EXTERNAL_BLOCKED

- D 盘原始项目只读复核：`D:\WeChatProjects\miniprogram-1` 存在，共 157 个文件、1,329,792 字节；仅统计元数据，未修改、未覆盖、未复制到交付目录。
- 未提供真实微信测试 AppID/Secret/测试员工账号/开发者工具或真机登录态；未修改生产微信配置。
- 已准备验证清单：
  1. 微信登录 code → 后端 `wx.login` 换 openid/session 并绑定 `employee` 账号；
  2. 未绑定/停用/跨部门账号拒绝；员工、网格长、项目管理人员权限矩阵验证；
  3. 所有 v1 调用经 Express（本交付 WP-C 审计 35 条路由、56 个调用、0 方法/路径/挂载/业务处理/参数位置违规，9 条客户端未消费字段告警需业务确认）；
  4. 表单、附件上传/短时下载、查询在真机与开发者工具分别验证并留存原始日志；
  5. 仅公司内部员工使用，不开放外部注册。

## WP-D 结论

| 项 | 真实状态 |
|---|---|
| D1 Docker 真实运行 | `EXTERNAL_BLOCKED` |
| D2 生产 PG 只读预检 | `EXTERNAL_BLOCKED`（生产 `NOT_VERIFIED`；本地隔离 dry-run 仅验证 SQL 可执行） |
| D3 飞书单向切换 | `EXTERNAL_APPROVAL_REQUIRED`（门禁未通过；旧 Worker/直写仍存在） |
| D4 COS 真实联调 | `EXTERNAL_BLOCKED` |
| D5 微信真实登录/真机 | `EXTERNAL_BLOCKED` |