# LOCAL-SERVICE-STARTUP-PLAN — HSE-MINIPROGRAM-PHASE06

## 1. 本地隔离 Express 启动记录（实测）

| 项目 | 值 |
|---|---|
| 监听地址 | `127.0.0.1:5667` |
| 进程 PID（运行验证期间） | `50168` |
| Node.js | v22.23.2 |
| NODE_ENV | `development` |
| DB | `127.0.0.1:55439 / test_hse_phase06_mp_20270102` |
| 附件驱动 | `ATTACHMENT_STORAGE_DRIVER=mock`（仅本地测试进程） |
| 上传目录 | `G:/hse-dashboard/HSE-MINIPROGRAM-PHASE06/01-environment/local-runtime/uploads` |
| 附件本地目录 | `G:/hse-dashboard/HSE-MINIPROGRAM-PHASE06/01-environment/local-runtime/attachments` |
| 关闭的后台能力 | `SCHEDULER_ENABLED`、`HEALTH_CHECK_ENABLED`、`OUTBOX_IN_PROCESS_WORKER_ENABLED`、`FEISHU_SYNC_ENABLED`、`WPS_GRID_SYNC`、`SERVE_DIST` |
| 微信 AppID | `WX_MINIPROGRAM_APPID=wx95fb0d2562b4e5a3` |
| 健康检查 | `GET /api/health` 返回 HTTP 200，status ok |
| 后端来源 | 只读借用 `F:\hse-preproduction-fix06\worktrees\code-fix06\server`；未修改后端源码 |

启动日志：`01-environment/express-local.out.log`、`01-environment/express-local.err.log`；PID 文件：`01-environment/express-local.pid`。

首次启动失败记录已保留：`express-local-firstrun.out.log` / `.err.log`（原因：`DB_PASSWORD` 未设置；设置仅本地使用的专用口令并改用 `development` 后启动）。`ATTACHMENT_STORAGE_DRIVER=local` 不被后端支持，已改用 `mock` 并重启成功。

非阻断提示：启动日志中 `[FATAL] import.js: PYTHON_PATH 环境变量未设置` 表示智能导入不可用；早期 `[MaterialPrice]/[file-records]` 初始化超时后已就绪；不影响移动端路由。

## 2. 本地 API 测试入口

- 目标基地址：`http://127.0.0.1:5667`（脚本 `tools/phase06-api-integration.cjs`）。
- 前端 `miniprogram/utils/config.ts` 的 `API_BASE` 为生产域名 `https://njbkxxhpt.cn`；本轮任何脚本均未向该域名发起请求。
- 前端旧路径前缀为 `/api/mobile/*`；本地 Express 挂载 `/api/mobile/auth` 与 `/api/mobile/v1/*`。按后端既有说明“旧 `/api/mobile/*` 需由 Nginx 精确路由到 `/api/mobile/v1/*`”，测试脚本在本地对 `/api/mobile/<rest>` 重写为 `/api/mobile/v1/<rest>` 后调用，并单独探测未重写路径（用于标记缺少网关的 `BLOCKED_EXTERNAL_DEPENDENCY`）。
- 本地 Express 无 `/api/mobile/upload` 旧路由；`POST /api/mobile/v1/attachments` 可用于本地 v1 附件上传验证（mock 存储）。

## 3. 启动/停止说明与证据

- 运行期间进程为直接 PowerShell 启动的 Node 进程；`tools/run-local-express.cjs` 为启动器草稿，未作为实际运行进程（其早期因未设置 DB_PASSWORD/驱动不匹配失败）。
- 验证结束后可停止本地 Express（`Stop-Process -Id 50168`），不影响已保存日志与结果；测试库保留。实际停止状态以最终交付回执为准。
- 所有启动配置仅用于本地隔离验证，不可作为生产配置；`ATTACHMENT_STORAGE_DRIVER=mock` 不等同于真实对象存储。

## 4. 生产边界

未启动/修改生产服务，未连接生产 PostgreSQL，未修改 Nginx/TLS/域名/服务进程，未执行任何部署或发布。
