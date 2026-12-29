# 生产环境变量字段说明（只列字段，不含任何真实值）

参考候选仓库 `deploy/.env.production.example` 与 `deploy/PRODUCTION_READINESS_RUNBOOK.md`；生产实际配置本轮未读取、未验证。

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `NODE_ENV` | 是 | `production`，关闭内存降级与开发默认行为 |
| `PORT` | 是 | API 监听端口（PM2 默认 3000） |
| `CORS_ORIGINS` | 是 | 只允许正式域名，不写通配 |
| `TRUST_PROXY` | 是 | 反向代理层数（Nginx 一层为 1） |
| `DB_HOST` / `DB_PORT` / `DB_NAME` / `DB_USER` / `DB_PASSWORD`（或 compose 的 `POSTGRES_PASSWORD`） | 是 | 正式 PG 连接；密码由密钥管理注入；不得与示例值相同 |
| `JWT_SECRET` / `JWT_REFRESH_SECRET` | 是 | 独立强随机值 ≥32 字节 |
| `DATA_ENCRYPTION_KEY` | 是 | 生产必填，用于敏感字段与身份证哈希 |
| `FEISHU_SYNC_ENABLED` | 按切流 | 未通过真实测试/审批保持 `false`；非 `true` 时 Worker 拒绝启动 |
| `FEISHU_SYNC_ALLOWED_TARGETS` | 按切流 | 飞书同步目标表受控白名单 |
| `FEISHU_OUTBOX_TARGET_MAP` | 按切流 | Outbox 目标映射，不含测试/生产互斥表白名单越界 |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` / `FEISHU_BITABLE_APP_TOKEN` | 按切流 | 飞书应用凭据，仅由密钥管理提供；不得进入仓库/日志 |
| `OUTBOX_IN_PROCESS_WORKER_ENABLED` | 是 | 默认关闭；仅单实例受控部署才可评估开启 |
| `ATTACHMENT_STORAGE_DRIVER` | 是 | 生产禁止 `mock`；未完成 COS 验证时按批准方案保持旁路/本地 |
| `COS_SECRET_ID` / `COS_SECRET_KEY` / `COS_BUCKET` / `COS_REGION` | 使用 COS 时必填 | 独立生产桶与最小权限；不得使用测试桶或示例值 |
| `WX_MINIPROGRAM_APPID` / `WX_MINIPROGRAM_SECRET` / `WX_MINIPROGRAM_APPSECRET` | 小程序入口必填 | 缺失时登录/绑定 fail-closed 503；测试不得使用生产 AppID |
| `ALLOW_INTEGRATION_TESTS` | 是（必须禁用） | 生产必须未设置或非 `true` |
| `PYTHON_PATH` | 按功能 | 智能 Excel 解析 Python 解释器绝对路径 |
| 日志级别/路径 | 按运维 | 保证脱敏与保留，不记录令牌/密码/密钥/完整身份证 |

## 安全要求

- 不将任何真实值写入 Git、证据包、公开仓库、工单明文或截图。
- 变更环境变量前备份当前版本（密钥管理系统留痕），变更后做 `/api/health` 与核心冒烟。
- 生产配置核对完成前，门禁状态保持 `NOT_VERIFIED`。