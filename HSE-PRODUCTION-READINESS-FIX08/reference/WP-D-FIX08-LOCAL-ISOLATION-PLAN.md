# FIX08 本机隔离测试启动方案（WP-D）

> 仅限本机隔离测试：禁止连接生产 PostgreSQL、生产飞书、生产 COS、生产 API 域名；不安装 Docker（除非用户另行确认）。

## 1. 当前本机条件摘要

- Windows 11 专业版 10.0.26300 / i5-12400 6C12T / 31.72 GB；C 盘仅 0.01 GB 可用，F 盘 61.24 GB 可用（所有工作目录和临时文件建议放 F 盘）。
- Node v22.23.2、npm 10.9.8、Git 2.54.0；`D:\PostgreSQL\17\bin` 的 PostgreSQL 17.10 已在本机 `127.0.0.1:5433` 运行；微信开发者工具已安装；无 Docker/Podman/nerdctl，WSL 无发行版。
- 候选代码：`F:\hse-production-readiness-fix07-fixup01\worktrees\integration`（分支 `local/hse-production-readiness-fix07-fixup01`，HEAD `69d1bfc10a0234c0df5f4021c9e970f543839fd4`）。
- 小程序独立副本：`F:\hse-production-readiness-fix07-fixup01\miniprogram-independent-copy`；D 盘原始项目 `D:\WeChatProjects\miniprogram-1` 保持只读未改。

## 2. 架构（全隔离）

| 组件 | FIX08 本机配置 | 说明 |
| --- | --- | --- |
| HSE Express API | `http://127.0.0.1:3000`，`NODE_ENV=test` | 仅监听回环；测试用临时 JWT secret（非生产） |
| Outbox Worker | Node 进程 `server/scripts/run-outbox-worker.cjs` | `FEISHU_CLIENT_MODULE` 指向 Mock 客户端；`FEISHU_SYNC_ENABLED=false` |
| PostgreSQL | `127.0.0.1:5433`，仅 `test_fixup01_*` 库 | 本机 PostgreSQL 17.10；pg 驱动/迁移脚本均限 `test_` 前缀或 `_test` 后缀 |
| Mock 飞书 | Mock 适配器，无真实飞书 App/租户 | Outbox 只写测试库并进入 Mock 处理；禁止真实 `FEISHU_APP_SECRET` |
| Mock COS | 回环/本地 Mock 存储（如 `http://127.0.0.1:9000` 或本地适配器） | `ATTACHMENT_STORAGE_DRIVER=mock`；禁止真实 `COS_SECRET_ID/COS_SECRET_KEY` |
| 小程序测试客户端 | 微信开发者工具加载独立副本 | 候选 `MP_BUILD_CONFIG.env='local'`，API 基址 `http://127.0.0.1:3000`；真实设备用局域网私网 IP |

## 3. 启动前守卫（必须 exit=0）

参考本机 PowerShell（示例值均为测试占位，不含生产凭据；`PGPASSWORD` 仅本机 PostgreSQL 口令）：

```powershell
$env:NODE_ENV='test'
$env:DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:5433/test_fixup01_fix08'
$env:PGDATABASE='test_fixup01_fix08'
$env:FEISHU_SYNC_ENABLED='false'
$env:FEISHU_CLIENT_MODULE='mock-feishu'
$env:ATTACHMENT_STORAGE_DRIVER='mock'
$env:COS_BUCKET='test-fixup01-mock'
$env:WECHAT_APPID='wx_test_fixup01'
$env:WECHAT_MOCK_LOGIN='true'
$env:HSE_API_BASE='http://127.0.0.1:3000'

node F:\hse-production-readiness-fix07-fixup01\delivery\HSE-PRODUCTION-READINESS-FIX07-FIXUP01\reference\tools-fixup01\wp-d-fix08-env-guard.cjs `
  --root F:\hse-production-readiness-fix07-fixup01\worktrees\integration
# 必须 exit=0 且 ok=true；任一生产 DB/飞书/COS/微信/API 域名配置或缺失显式测试 DB => exit=1
```

## 4. 隔离数据库初始化（仅本机 5433，绝不操作生产）

```powershell
$bin='D:\PostgreSQL\17\bin'
$env:PGPASSWORD='postgres'  # 仅本机隔离实例口令，结束后 Remove-Item Env:PGPASSWORD
& "$bin\createdb.exe" -h 127.0.0.1 -p 5433 -U postgres test_fixup01_fix08
& "$bin\psql.exe" -h 127.0.0.1 -p 5433 -U postgres -d test_fixup01_fix08 -c "CREATE TABLE public.users (id serial PRIMARY KEY, username varchar(64)); CREATE TABLE public.employee (id bigserial PRIMARY KEY);"

Set-Location F:\hse-production-readiness-fix07-fixup01\worktrees\integration
$env:DB_HOST='127.0.0.1'; $env:DB_PORT='5433'; $env:DB_USER='postgres'; $env:DB_PASSWORD='postgres'
$env:DB_NAME='test_fixup01_fix08'; $env:MIGRATION_DB_NAME='test_fixup01_fix08'
node server/db/migrations/run-migrations.cjs --up
node server/db/migrations/run-migrations.cjs --status
Remove-Item Env:PGPASSWORD,Env:DB_PASSWORD
```

> 重要：FIXUP01 实测空库直接运行 `run-migrations.cjs --up` 会因缺少基线表 `public.users` 失败；必须先按上面建立基线表（或复用 FIX07 备份基线）。迁移/回滚/恢复演练已由 `wp-d-pg-backup-restore-drill-fixup01.cjs` 在本机隔离实例验证通过（exit=0）。

## 5. 启动服务（本机 Node，不依赖 Docker）

```powershell
Set-Location F:\hse-production-readiness-fix07-fixup01\worktrees\integration\server
# 终端 A：HSE Express API（只绑 127.0.0.1；测试 JWT secret 仅本机临时生成，不使用生产值）
$env:NODE_ENV='test'; $env:PORT='3000'; $env:HOST='127.0.0.1'
$env:DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:5433/test_fixup01_fix08'
$env:JWT_SECRET='fixup01-local-test-jwt-secret-not-for-production-0001'
$env:JWT_REFRESH_SECRET='fixup01-local-test-refresh-secret-not-for-production-0002'
$env:FEISHU_SYNC_ENABLED='false'; $env:ATTACHMENT_STORAGE_DRIVER='mock'
node app.js
# 验证：Invoke-RestMethod http://127.0.0.1:3000/api/health

# 终端 B：Outbox Worker（Mock 飞书适配器，避免任何真实飞书出站）
$env:NODE_ENV='test'
$env:DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:5433/test_fixup01_fix08'
$env:FEISHU_SYNC_ENABLED='false'
$env:FEISHU_CLIENT_MODULE='mock-feishu'
node scripts/run-outbox-worker.cjs
```

> FIX08 启动前需核对 `server/services/feishuSyncClient.js` 的 Mock 客户端注入名称/导出接口与 `run-outbox-worker.cjs` 一致；若仓库没有现成 Mock 模块，先新增本地 mock（不接入真实飞书 SDK），再启动 Worker。

## 6. 小程序测试客户端

1. 微信开发者工具 → 导入项目 → 选择 `F:\hse-production-readiness-fix07-fixup01\miniprogram-independent-copy`（不要打开/修改 D 盘原项目）。
2. 默认构建配置为 `local`，`API_BASE=http://127.0.0.1:3000`；详情 → 本地设置勾选“不校验合法域名、web-view（业务域名）、TLS 版本以及 HTTPS 证书”。
3. 真机调试：将 `miniprogram/miniprogram/utils/config.ts` 中 `localApiBase` 临时改为电脑局域网私网 IP（`http://192.168.x.x:3000`，仅允许 RFC1918），手机与电脑同局域网。
4. 运行时必须为 `develop`（微信开发者工具/真机调试默认）；`release` 运行时加载 local 配置会 fail-closed 抛错，这是预期。
5. 真实微信测试 AppID/测试账号/真机登录需外部资源接入后执行，当前 EXTERNAL_BLOCKED；本地可用 Mock 登录/测试数据先验证页面与 v1 接口调用。

## 7. FIX08 必测用例（建议）

| 用例 | 通过标准 |
| --- | --- |
| 环境守卫 | 安全配置 exit=0；生产域名/DB/飞书/COS/微信配置 exit=1 |
| 小程序本地请求 | 所有请求 URL 为 `http://127.0.0.1:3000/api/...`；无 `njbkxxhpt.cn`、无旧 `/api/mobile/*` |
| 活动作废 | 管理员 `POST /api/mobile/v1/activities/:id/void`：PG `record_status=voided`、`sync_revision+1`、Outbox 新增 `void` 事件；重复作废 409；普通员工 403 |
| 飞书失败隔离 | Mock 飞书抛错时 PG 业务提交保持成功，Outbox 进入 retry/dead，不丢业务数据 |
| Worker 重启恢复 | 模拟中断后租约过期回收、无重复副作用 |
| PG 迁移/回滚 | 仅 `test_fixup01_fix08` 上 `--up/--status` 成功，回滚脚本幂等 |
| 附件 Mock | 上传/短时下载 URL 仅回环 Mock COS；越权返回 403 |

## 8. Docker 选项（未安装，需用户确认）

如果后续要在本机补容器级测试：先清理 C 盘 ≥20 GB 或把 Docker 数据目录迁至 F 盘，安装 WSL2 + Docker Desktop（管理员权限、需重启），然后使用 FIX07 `reference/WP-D-DOCKER-VALIDATION.sh` 与 compose 材料验证 API/Worker 容器、健康检查、Worker 重启、Outbox 重试死信、缺密钥 fail-closed。在用户确认前不安装任何软件。