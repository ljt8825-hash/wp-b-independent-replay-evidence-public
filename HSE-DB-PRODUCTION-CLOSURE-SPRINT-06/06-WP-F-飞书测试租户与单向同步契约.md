# 06 · WP-F 飞书测试租户和单向同步契约验证

**最终状态：`EXTERNAL_BLOCKED`**（无飞书测试租户应用凭据；未触碰生产飞书权限；未对生产飞书写入任何测试数据；未关闭生产 Cloudflare Worker）
**分支**：`sprint06/wp-f`（HEAD=`3ba1763`，无代码改动；产出审计结果与收口计划）

## 1. 唯一正式写入路径复核

运行既有审计工具 `server/scripts/audit-feishu-write-paths.cjs`（原始输出 `evidence/wp-f/audit-feishu-write-paths.json`、`.log`）：
- 方向：`PG 正式业务保存` → 同事务写 `pg_sync_outbox` → `Outbox Worker`（`server/scripts/run-outbox-worker.cjs` + `outboxWorkerRuntime.js` + `outboxWorker.js`）→ `feishuBitableClient.js` → 飞书多维表格。
- `allowed_production_writers` = `[server/services/feishuBitableClient.js]`（唯一允许的生产写入客户端；仅被 `feishuSyncClient.js` 引用）。
- 分类计数（共 33 条 finding，`unclassified_runtime_count=0`）：`allowed_production_outbox_writer` 1；`legacy_runtime_direct_writer` 1（`grid-mobile-cloudflare/worker/storage/feishuAdapter.js`）；`legacy_worker_other` 3；`development_tool_only` 13；`test_only` 15。
- 旧直写守卫：`legacy_write_guard_present=true`，默认 `DISABLED_FAIL_CLOSED_UNLESS_ENV_EXPLICIT_TRUE`（`LEGACY_FEISHU_WRITE_ENABLED==='true'` 才写）。
- `production_ready=false`；cutover blockers 2 条：① 旧 Cloudflare Worker 未下线/隔离前 `feishuAdapter.js` 仍有直写能力；② 真实飞书测试应用未授权，限流/超时/权限失效联调未执行。

## 2. 旧写入口清单及切换前必须关闭的入口

| # | 入口 | 证据/位置 | 切换前处置 |
|---|---|---|---|
| 1 | 旧 Cloudflare Worker 直写飞书 | `grid-mobile-cloudflare/worker/storage/feishuAdapter.js`（legacy_runtime_direct_writer） | 确认 CF 环境 `LEGACY_FEISHU_WRITE_ENABLED` 为 false（或下线路由/Worker），移除其 Feishu 密钥绑定 |
| 2 | 旧 Worker 其他飞书写路径（3 条 legacy_worker_other） | `audit-feishu-write-paths.json` findings | 随旧 Worker 下线路由停用 |
| 3 | 开发/测试脚本（13 dev tool + 15 test） | findings | 仅本地/CI，不部署 |
| 4 | 旧 H5 `/api/mobile/*` 经旧 Worker 代理 | 旧 H5 31 个 `/api/mobile/*` 路径（WP-A 盘点） | 切换窗口 Nginx 仅放行 `/api/mobile/v1/*`，旧路径 404；旧 H5 下线或切新前端 |
| 5 | 浏览器直调飞书 OpenAPI | 静态：旧 H5 37 文件引用飞书均在旧 Worker 侧，无浏览器直调 app_secret | 切换前抓包复核（无 `open.feishu.cn` 直调） |

## 3. 隔离环境已证（非真实飞书租户）

- `sprint05-pg-outbox-chain.test.js`（隔离库 `test_sprint06_chain_01`，Mock 飞书）：**3/3 通过**——同事务 PG+Outbox；Mock 飞书首次 503 不破坏 PG 正式记录，Outbox 重试恢复；审核更新产生新 Outbox 版本更新同一条远端记录不新建副本。
- `r04-t0b-pkg2-outbox-runtime.test.js`（隔离库 `test_sprint06_outboxrt_01`，Mock 飞书）：**13/13 通过**——租约、重试、dead、advisoryLock try、重放闭环、`run-outbox-worker.cjs --once` 独立子进程。
- 环境探测（`evidence/wp-f/feishu-credential-probe.json`）：`FEISHU_*` 变量均未设置 → 无法做真实租户验证。

## 4. 测试租户验证清单（凭据就绪后执行）

`evidence/wp-f/feishu-test-tenant-checklist.md` 完整版：需测试租户应用 `FEISHU_APP_ID/FEISHU_APP_SECRET`（仅授测试多维表格）、`FEISHU_SYNC_ENABLED=true`、`FEISHU_SYNC_ALLOWED_TARGETS`、`FEISHU_OUTBOX_TARGET_MAP`、`FEISHU_CLIENT_MODULE`；验证矩阵覆盖：新增、更新/幂等/重复投递、限流 429/网络失败退避重试、Worker 异常退出/租约接管、字段映射/类型转换/附件映射/错误处理、飞书失败不影响 PG、旧写入口不写、日志不泄露 token/secret。解除条件：完成矩阵并留存原始日志与测试表记录。

## 5. 正式切换时的飞书权限收口计划（仅计划，未执行）

1. 新 HSE 仅以 Outbox Worker 为唯一写入者；旧 CF Worker 路由/Worker 下线或保持 `LEGACY_FEISHU_WRITE_ENABLED=false` 并移除其密钥绑定。
2. 生产专用飞书应用仅授生产多维表格最小权限；旧宽权限应用轮换密钥并降权。
3. 网关/Nginx 仅放行 `/api/mobile/v1/*` 与新前端域名，旧 `/api/mobile/*`、旧 H5 域名 404/下线。
4. 切换前 30 分钟复跑 `audit-feishu-write-paths.cjs` 确认唯一写入者与旧守卫仍生效。
5. 回滚：Worker 停用不影响 PG 业务（Outbox 仅排队可重放）；PG 为权威源，飞书不反向写 PG。

## 6. 证据

`evidence/wp-f/audit-feishu-write-paths.json` / `.log`、`evidence/wp-f/feishu-credential-probe.json`、`evidence/wp-f/feishu-test-tenant-checklist.md`、`evidence/final/pg-outbox-chain.json`、`evidence/final/pg-outbox-runtime.json`。