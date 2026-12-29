# WP-D 专项报告：本机环境只读检查与 FIX08 本机隔离测试准备（FIXUP01）

## 1. 结论

- 本机环境只读检查：**PASS（本机真实执行）**，未安装任何软件、未修改系统配置。
- FIX08 本机隔离测试方案/脚本：**PASS（离线准备）**
- 隔离 PostgreSQL 17.10 迁移/回滚/备份恢复演练：**PASS（本机隔离实测）**
- Docker 容器运行：**EXTERNAL_BLOCKED**（本机无 Docker/Podman/nerdctl，WSL 无发行版；未擅自安装）
- 生产 PG / 飞书测试租户 / COS 测试桶 / 微信测试 AppID+真机：**EXTERNAL_BLOCKED**
- 生产审批：**EXTERNAL_APPROVAL_REQUIRED**；生产状态保持 **NOT_READY**

## 2. 本机环境只读检查结果（`evidence/wp-d/local-env-check.json`）

| 项目 | 实测结果 |
| --- | --- |
| Windows | Microsoft Windows 11 专业版，10.0.26300，64 位，主机 DESKTOP-FOO62V3 |
| CPU / 内存 | 12th Gen Intel Core i5-12400，6 核 12 线程；31.72 GB |
| 磁盘可用 | C: 0.01 GB（严重不足，FIX08 需先释放 ≥20 GB 或全部落地 F 盘）；D: 3.91 GB；E: 14.83 GB；F: 61.24 GB；G: 2.14 GB；Y: 155.95 GB；Z: 208.03 GB |
| Docker 生态 | `docker` / `docker-compose` / `podman` / `nerdctl` 均 NOT_FOUND；`wsl` 存在但无已安装发行版（`wsl -l -v` 报未安装分发） |
| Node / npm | Node v22.23.2；npm 10.9.8 |
| Git | git 2.54.0.windows.1 |
| PostgreSQL | `D:\PostgreSQL\17\bin`，PostgreSQL 17.10；`pg_isready 127.0.0.1:5433` → accepting connections；本机 postgres 进程运行中 |
| 微信开发者工具 | `C:\Program Files (x86)\Tencent\微信web开发者工具\微信开发者工具.exe` 已安装；相关进程 WeChatAppEx 运行中；未登录/未做真机验证 |
| 现有 HSE 目录 | `F:\hse-production-readiness-fix07-fixup01\worktrees\integration`（候选 worktree）、`F:\hse-production-readiness-fix07\worktrees\integration`（FIX07）、`F:\hse-production-readiness-fix07-fixup01\miniprogram-independent-copy`（160 文件，仅 4 个 WP-A 文件较 FIX07 副本变化）、G/F `hse-dashboard` 存在 |
| 环境变量 | 检查时无生产 DB/飞书/COS/微信凭据变量；本机命令临时使用的 `PGPASSWORD` 已在检查后清理；报告仅记录变量名不记录值 |
| D 盘原始小程序 | `D:\WeChatProjects\miniprogram-1`：157 文件 / 1,329,792 bytes，未修改；`evidence/wp-c/D-original-sha256.txt` 与 FIX07 基线 diff=0 |

## 3. Docker 缺失处理

- 未安装 Docker Desktop / WSL 发行版 / Podman。
- 方案 A（需用户确认后执行，管理员权限 + 重启）：安装 WSL2 + Docker Desktop，C 盘当前仅 0.01 GB 可用，需先清理 ≥20 GB 或迁移镜像/数据到 F 盘；安装后使用 FIX07 已交付 `reference/WP-D-DOCKER-VALIDATION.sh` 与 compose 静态检查脚本复测 API/Worker 容器、健康检查、Worker 重启、Outbox 重试/死信、缺密钥 fail-closed。
- 方案 B（无需 Docker，立即推进 FIX08 功能联调）：本机 Node v22.23.2 + 隔离 PostgreSQL 127.0.0.1:5433 + Mock 飞书/COS/微信 + 本机 Express API（127.0.0.1:3000）+ Outbox Worker（Node 进程）；容器级测试留待具备 Docker 的机器补做，状态仍为 EXTERNAL_BLOCKED。

## 4. FIX08 本机隔离架构与启动方案（详见 `reference/WP-D-FIX08-LOCAL-ISOLATION-PLAN.md`）

- 隔离守卫：`reference/tools-fixup01/wp-d-fix08-env-guard.cjs`，已自测：
  - 安全测试 env → `ok=true`、0 违规（`evidence/wp-d/wp-d-env-guard-test.log`）
  - 含生产 DB/飞书同步/COS 凭据/生产微信 AppID/生产 API 域名等 bad env → `ok=false`、12 条违规全部识别
- 组件：HSE Express API（127.0.0.1:3000）、Outbox Worker（Mock 飞书适配器、FEISHU_SYNC_ENABLED=false）、隔离 PostgreSQL 17.10（127.0.0.1:5433，仅 `test_fixup01_*` 库）、Mock COS（本机回环对象存储/本地适配器，不配置真实 COS 密钥）、小程序测试客户端（候选配置默认 `local`，API 基址 `http://127.0.0.1:3000`）。
- 严禁默认连接生产 DB/飞书/COS/API 域名：守卫在缺少显式测试 DB 配置或出现任何生产配置时 exit=1；候选小程序默认 local 且对生产域名 fail-closed。
- 启动顺序：先 `wp-d-fix08-env-guard.cjs` → 创建/初始化 `test_fixup01_fix08` 隔离库 → 启动本机 API/Worker → 微信开发者工具加载 `F:\hse-production-readiness-fix07-fixup01\miniprogram-independent-copy`（默认 local，局域网真机需改私网 IP）→ 导入 FIX08 测试用例。

## 5. PostgreSQL 隔离实测（本机真实运行，非生产）

- 工具：`reference/tools-fixup01/wp-d-pg-backup-restore-drill-fixup01.cjs`（仅操作 `test_fixup01_*` 库，127.0.0.1:5433）
- 证据：`evidence/wp-d/wp-d-pg-drill.log`、`evidence/wp-d/pg/wp-d-pg-backup-restore-migration-drill.json`、`.../backup-restore-migration-drill.log`、`fixup01-backup-source.dump`
- 结果（exit=0）：
  - 源库基线 16 表，历史数据 hazards=3、grid_inspection_records=2、biz_attachments=2、pg_sync_outbox=2、wechat_user_bindings=1、employee=1、users=1
  - `pg_dump` 备份：`74,234 bytes`，SHA256 `6db9f75890861664767f2f635e53293472e5290f2b074e53ecdb9139879b8efc`
  - 恢复：`RESTORE matched=true`（Schema/索引/约束/行数/关键摘要一致）
  - 迁移 010：`MIGRATE 010 ok ledger=43 idx=11`
  - 正常回滚：`ROLLBACK normal ok`
  - 篡改已登记索引后回滚：`ROLLBACK modified refused ok: [010 rollback][UNKNOWN_ORIGIN] ...`，零 DDL 拒绝并保留历史数据
- 补充观察（如实记录）：另尝试在空隔离库 `test_fixup01_fix08` 直接运行 `run-migrations.cjs --up` 失败（`relation "public.users" does not exist`，001 迁移前置基线表缺失）；已删除该测试库。FIX08 初始化隔离库须按 FIX07 演练脚本方式先建基线表（users/employee 等）或执行完整基线初始化，不能把空库直接跑 001 当作通过。

## 6. 状态表

| 项 | 状态 |
| --- | --- |
| 本机环境只读检查 | PASS |
| FIX08 隔离启动方案与 env 守卫脚本 | PASS |
| 隔离 PG 17.10 备份/恢复/迁移/回滚演练 | PASS（本机隔离真实运行） |
| Docker Desktop / WSL2 / Compose | EXTERNAL_BLOCKED（缺失，未安装，需用户确认） |
| 真实飞书测试租户 / COS 测试桶 / 微信测试 AppID+真机 | EXTERNAL_BLOCKED |
| 生产 PG / 生产环境 | EXTERNAL_APPROVAL_REQUIRED，NOT_READY |