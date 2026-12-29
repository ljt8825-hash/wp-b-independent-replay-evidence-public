# 03 腾讯云生产环境只读盘点（WP-C）

> 状态：**PROD_ENV_READONLY_NOT_EXECUTED / NOT_VERIFIED**。本轮执行环境没有生产服务器访问授权或生产只读凭据，未连接生产服务器、生产 PostgreSQL、生产 Nginx/PM2/systemd，未读取生产环境变量。本节仅交付最小只读核查命令包，等待运维人工执行后回填脱敏结果。

## 1. 禁止事项与判定口径

- 不得把 `/opt/hse-readonly` 的只读 Git 镜像当作生产运行代码；实际运行代码以生产 systemd/PM2 进程 cwd、`WorkingDirectory`、executable 及 Nginx 实际 root 为准。
- 不得把 `/opt/h5-mobile` 默认当作已接入 Express/PG 的新架构；须按 Nginx 实际 root 与页面请求路径核实。
- 不修改 Nginx、systemd、PM2、生产文件和环境变量；不输出任何数据库密码、Token、私钥、完整敏感连接串。
- 只读 SQL 使用 `BEGIN READ ONLY ... COMMIT`；不执行迁移、导入、删除、切流。

## 2. 执行方式

将 `reference/prod-readonly-inventory.sh` 上传到生产服务器（仅用于人工阅读/执行，不作为生产变更），由运维在已配置只读 `psql` 凭据（`.pgpass`/`PGSERVICE`，不把密码写进命令）的会话中执行：

```bash
bash prod-readonly-inventory.sh > /tmp/hse-wp-c-readonly.txt 2>&1
```

执行前人工检查脚本；输出仅用于内部核查，回传前必须脱敏（尤其是进程参数、git remote、路径中的用户名）。脚本只读，不写任何服务/配置/数据库。

## 3. 必须回填的项目

| # | 核查项 | 期望的可核验输出 | 当前状态 |
| --- | --- | --- | --- |
| 1 | Ubuntu、CPU、内存、磁盘 | `lsb_release -a` / `lscpu` / `free -h` / `df -hT`，含可用磁盘余量 | NOT_EXECUTED |
| 2 | Node、npm、Git、PostgreSQL 客户端版本 | `node -v`、`npm -v`、`git --version`、`psql --version` | NOT_EXECUTED |
| 3 | 实际运行服务、systemd/PM2、启动参数 | `systemctl show` 选中属性（WorkingDirectory/ExecStart，凭据字段已脱敏）；`pm2 list`；监听端口 | NOT_EXECUTED |
| 4 | Nginx 配置、反代、端口、HTTPS 证书状态 | `nginx -t`；筛选后的 server_name/listen/proxy_pass/ssl_certificate/root/location；证书 subject/issuer/dates | NOT_EXECUTED |
| 5 | HSE Express 实际部署目录及代码版本 | 非 `/opt/hse-readonly` 的实际 cwd/WorkingDirectory 的 `git rev-parse HEAD` 与 dirty 状态；server package version/engines | NOT_EXECUTED |
| 6 | H5 实际运行目录、版本、飞书直写情况 | Nginx 实际 root 的版本；搜索 `/open-apis/bitable`、`/api/mobile/v1` 的文件数量（不输出内容） | NOT_EXECUTED |
| 7 | PG 连接配置来源、连接池、迁移版本 | EnvironmentFiles 路径；进程环境变量名（仅名称）；`schema_migrations` 已应用版本与 sha256 前缀；`max_connections`；DB 大小与连接数 | NOT_EXECUTED |
| 8 | 环境变量名称、缺失与配置来源（严禁密钥值） | 仅环境变量名称清单与配置文件路径；不输出、不保存值 | NOT_EXECUTED |
| 9 | 生产实际代码与候选代码差异 | 生产 cwd HEAD 与 FIXUP02 `33374a5...` / FIXUP03 `f2d731e...` 的 `git rev-list --left-right --count` 及 `git diff --stat`（在服务器上只读） | NOT_EXECUTED |
| 10 | Node 版本与 package.json/Dockerfile 兼容性 | 生产 Node 主版本 vs 候选 Dockerfile `node:24-*` / `ecosystem.config.js >=22`；若不一致则需上线前补测原生依赖/构建/冒烟 | NOT_EXECUTED |

## 4. 候选已知要求（供运维对照）

- 候选 `deploy/Dockerfile.backend`、`Dockerfile.frontend.vben` 等使用 `node:24-*`；`ecosystem.config.js` 注释要求 Node `>=22.0.0`。
- 本机测试环境 Node `v22.23.2`，PostgreSQL `17.10`（隔离库 `127.0.0.1:5433`），仅代表本机验证。
- API 健康检查：`GET /api/health`；若 `data.database.status != connected` 或返回 503/degraded 禁止放量。
- 数据库连接池 `server/config/db.js`：`max=30`，`idleTimeoutMillis=30000`，`connectionTimeoutMillis=5000`；需按生产 `max_connections`、API 2 实例 + 单 Worker 核算连接预算。

## 5. 回填后判定

- 全部 10 项有脱敏实读证据且无版本/配置冲突 → 才可将“生产环境只读核查”标记 PASS。
- 本项清零是 `PRODUCTION_READY_PENDING_USER_APPROVAL` 的前置门禁之一；未执行前生产准入保持 `NOT_READY`。
- 另需在生产环境执行备份恢复/迁移演练并取得用户生产发布授权；只读盘点本身不授权任何生产变更。