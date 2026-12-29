# 01 本机环境基线与隔离证明

- 采集时间：2026-12-29T10:56:18+08:00
- 工作根目录：`F:\HSE-FIX08-LOCAL-TEST`
- 候选 worktree：`F:\HSE-FIX08-LOCAL-TEST\worktrees\fix08`
- 专用测试库：`hse_fix08_test`（本机 PostgreSQL 17.10，`127.0.0.1:5433`，执行前不存在）

## 本机基线

| 项 | 值 |
| --- | --- |
| OS | Microsoft Windows 11 专业版 10.0.26300 |
| CPU | 12th Gen Intel(R) Core(TM) i5-12400（6 核 12 线程） |
| 内存 | 31.72 GB |
| C 盘 | 可用 0.69 GB（禁止写入大文件/数据库/交付物） |
| D 盘 | 可用 3.91 GB（仅保留原始小程序只读） |
| F 盘 | 可用 59.72 GB（全部测试工作目录、日志、数据库数据、交付包所在） |
| Node / npm | v22.23.2 / 10.9.8 |
| Git | 2.54.0.windows.1 |
| PostgreSQL 客户端/实例 | psql 17.10；服务名 `postgresql-x64-17` 显示 Stopped，但本机 127.0.0.1:5433 实例实际 accepting connections |
| Docker Desktop | 不存在（未安装） |
| WSL | 命令存在但无可用发行版（未使用/未安装） |
| 微信开发者工具 | 已安装（本轮未用生产 AppID 启动真实微信登录） |
| 端口 | 3000/3100/9000 测试前空闲；5433 仅本机 PG |

机器可读基线：`evidence/wp-a/environment-baseline.json`。

## 隔离措施

1. 测试库由 `createdb -h 127.0.0.1 -p 5433 -U postgres hse_fix08_test` 新建；执行前查询 `pg_database` 确认该名称 count=0。
2. 未读取生产 `.env`；候选 worktree `server/` 下无 `.env`，仅存在 `.env.example`（未被加载为测试配置）。
3. Express 启动使用显式进程环境变量：`DB_HOST=127.0.0.1`、`DB_PORT=5433`、`DB_NAME=hse_fix08_test`、`NODE_ENV=development`（候选 `app.js` 在 `NODE_ENV=test` 时不会自动 listen）、`WX_MINIPROGRAM_APPID=wx_fix08_local_test_appid`（非生产 AppID）、`FEISHU_SYNC_ENABLED=false`、`ATTACHMENT_STORAGE_DRIVER=mock`、`COS_BUCKET=fix08-mock-private-bucket`、`COS_MOCK_BASE_URL=http://127.0.0.1:9000`；未设置任何真实飞书/COS/微信密钥。
4. 本机 PG 中既有历史测试库（test_fix04_*、test_fix06_*、test_fix07_*、test_fixup01_*、test_sprint07_* 等）均未删除、覆盖或重置。
5. 环境隔离守卫（FIXUP01 `wp-d-fix08-env-guard.cjs --root worktree`）：exit=0，`ok=true`，14 项检查，`violations=0`。日志：`evidence/wp-a/env-isolation-guard.json`。

## 数据库初始化与迁移

- 候选迁移 `001_r03_core_tables.sql` 明确要求先存在 `public.users(id integer)` 与 `public.employee(id bigint)`（不创建生产基础表）。因此在本机隔离库先创建最小基线表（users/employee/login_attempts/token_blacklist），SQL 与日志见 `evidence/wp-a/bootstrap-base-schema.sql`、`bootstrap-base-schema.log`。
- 随后执行 `node server/db/migrations/run-migrations.cjs --up`：exit=0，迁移 001–010 全部 `applied`（见 `evidence/wp-a/migration-up.log`、`migration-status.log`）。
- 架构清单：`schema-tables-indexes.txt`（表与索引 75 项）、`schema-constraints-fks.txt`（外键 16 项及主键/唯一/检查约束）。

## 测试客户端与第三方隔离

- Mock 飞书：仅 `tools/wp-cd-outbox-void-e2e.cjs` 进程内 Mock（正常/超时/500/重复/非法结构/恢复），不发起外部网络。
- Mock 对象存储：候选 `MockAttachmentStorage` + 测试脚本内 127.0.0.1:9000 HTTP 服务模拟签名 URL 过期校验，不连接真实 COS。
- 小程序：以候选 worktree 源码为 FIX08 候选副本，D 盘 `D:\WeChatProjects\miniprogram-1` 只读哈希基线未变（157 文件/1,329,792 bytes/tree digest `4a67da66...`）。