# WP-F · 飞书测试租户与单向同步契约 · 审计结论与切换收口计划

状态：`EXTERNAL_BLOCKED`（无飞书测试租户应用凭据；未触碰生产飞书权限，未关闭生产 Cloudflare Worker；未对生产飞书写入任何数据）

## 1. 唯一正式写入路径（审计工具结论，见 `audit-feishu-write-paths.json`，工具：`server/scripts/audit-feishu-write-paths.cjs`）

- 方向：`PG 正式业务保存` → 同事务写 `pg_sync_outbox` → `Outbox Worker` 异步同步 → `飞书多维表格`（Bitable）。
- `allowed_production_writers` = `[server/services/feishuBitableClient.js]`（唯一被允许的生产写入客户端）；`feishuBitableClient` 只被 `server/services/feishuSyncClient.js` 引用；Worker 入口 `server/scripts/run-outbox-worker.cjs` + `server/services/outboxWorkerRuntime.js` + `server/services/outboxWorker.js`。
- 分类计数（共 33 条 finding，未分类运行时 0）：
  - `allowed_production_outbox_writer`: 1
  - `legacy_runtime_direct_writer`: 1 —— `grid-mobile-cloudflare/worker/storage/feishuAdapter.js`（**仍具备直写能力**）
  - `legacy_worker_other`: 3
  - `development_tool_only`: 13
  - `test_only`: 15
  - `unclassified_runtime_count`: 0
- 旧写入口守卫：`grid-mobile-cloudflare/worker/storage/feishuAdapter.js` 存在 `legacy_write_guard_present=true`，默认 `DISABLED_FAIL_CLOSED_UNLESS_ENV_EXPLICIT_TRUE`（需 `LEGACY_FEISHU_WRITE_ENABLED==='true'` 才写）。
- `production_ready=false`，两条 cutover blocker：(1) 旧 Cloudflare Worker 未下线/隔离前 `feishuAdapter.js` 仍有直写能力；(2) 真实飞书测试应用未授权，限流/超时/权限失效联调未执行。

## 2. 旧写入口清单及切换前必须关闭的入口

| # | 入口 | 位置/证据 | 切换前处置 |
|---|---|---|---|
| 1 | 旧 Cloudflare Worker 直写飞书 | `grid-mobile-cloudflare/worker/storage/feishuAdapter.js`（legacy_runtime_direct_writer） | 生产切换前设置 `LEGACY_FEISHU_WRITE_ENABLED=false`（或删除该分支/下线 Worker 路由），并确认 CF 环境变量已不启用；切换后保留只读/404 |
| 2 | 旧 Cloudflare Worker 其他飞书写路径（3 条 legacy_worker_other） | `audit-feishu-write-paths.json` findings（worker 路由/表格写入） | 与 #1 同批随旧 Worker 下线路由停用 |
| 3 | 开发/测试脚本（dev tool 13、test 15 条） | findings 列表 | 仅本地/CI 使用，不部署；保留但确保运行时不被调用 |
| 4 | HSE Express 旧 `/api/mobile/*`（非 v1）对飞书代理 | 旧 H5 侧；`server/routes` 中旧路由对飞书表的读写 | 生产切换时 Nginx 仅放行 `/api/mobile/v1/*`，旧路径 404；需在切换窗口确认旧 H5 全量停用/切到新前端 |
| 5 | 任何直连飞书 OpenAPI 的 H5/前端调用 | 审计：H5 176 文件中 37 引用飞书均在旧 Cloudflare Worker 侧，未发现浏览器直调飞书 OpenAPI 的 app_secret | 切换前抓包复核（无 `open.feishu.cn` 浏览器直调） |

## 3. 测试租户验证设计（具备测试租户后执行）

所需凭据（受控注入）：
- 测试租户飞书自建应用：`FEISHU_APP_ID`、`FEISHU_APP_SECRET`（仅授测试多维表格 `bitable:app` 读写）；
- `FEISHU_SYNC_ENABLED=true`；`FEISHU_SYNC_ALLOWED_TARGETS=<测试租户表ID列表>`；`FEISHU_OUTBOX_TARGET_MAP=<业务表→测试表映射>`；`FEISHU_CLIENT_MODULE=<测试 client 注入模块>`（可选，Worker 支持注入）。
- 隔离库：`test_sprint06_outboxrt_01`（已由 `test_hse_t0b_pkg2_01` 模板克隆，只读验证用，勿当生产）。

验证矩阵（对应任务书 WP-F 4-7）：

| # | 场景 | 期望/契约 | 现有证据 |
|---|---|---|---|
| 1 | 新增（PG 保存→Outbox→飞书新增记录） | 同事务 Outbox 入队；Worker 写飞书成功置 done；`remote_record_id` 回填 | Sprint-05 隔离库 Outbox runtime 13/13（Mock 飞书 client）+ Sprint-06 最终 PG 链路（隔离库） |
| 2 | 更新 / 幂等 / 重复投递 | 幂等键 `event_key` 唯一；重复投递跳过/幂等更新，不产生重复行 | 同上（单测 + PG 集成） |
| 3 | 限流（429）/ 网络失败 | 退避重试（`next_retry_at`），`attempts` 累加，超限 `dead` + `[OUTBOX_CRITICAL]` | Mock 注入覆盖；**真实限流阈值与飞书错误码映射未验证** |
| 4 | Worker 异常退出 / 租约接管 | `FOR UPDATE SKIP LOCKED` 租约 `locked_at/locked_by`；过期被 reclaim，`reclaim_count++`；无重复消费 | 隔离库已验证（Sprint-05 13/13 含租约过期接管/重放） |
| 5 | 字段映射 / 类型转换 / 附件映射 / 错误处理 | `feishuOutboxMapper` 白名单字段转换（日期/枚举/人员/附件 URL）；超长文本截断；附件 URL 用短期签名 | 单测覆盖；真实测试表字段类型待验证 |
| 6 | 飞书同步失败不影响 PG 正式保存 | PG 业务事务只写 Outbox 不内联调飞书；飞书失败仅影响 Outbox 状态 | PG 集成已证；真实租户下需再证 |
| 7 | 旧写入口不产生写入 | 设置 `LEGACY_FEISHU_WRITE_ENABLED=false` 后旧 Worker 写调用 fail-closed | 静态+单测已证；生产 Cloudflare 环境变量未改（无授权） |
| 8 | 日志不泄露 token/secret | 仅记录 err.name/code/outbox id | 静态通过 |

执行命令（凭据就绪后）：
```bash
# 隔离库
DB_NAME=test_sprint06_outboxrt_01 R03_TEST_PG_DBNAME=test_sprint06_outboxrt_01 ALLOW_INTEGRATION_TESTS=true \
FEISHU_SYNC_ENABLED=true FEISHU_SYNC_ALLOWED_TARGETS=<test table ids> FEISHU_OUTBOX_TARGET_MAP='<json>' \
FEISHU_APP_ID=<test app> FEISHU_APP_SECRET=<test secret> FEISHU_CLIENT_MODULE=<test client module> \
node server/scripts/run-outbox-worker.cjs --once --timeout-ms 20000
# 真实飞书表的负向：错误 app secret(应 fetch token 失败、Outbox retry)、表权限被收回(应 retry→dead)
```

## 4. 正式切换时的飞书权限收口计划（不改动生产，仅计划）

1. 生产切换窗口前：确认生产 HSE Express/新前端只以 Outbox Worker 为唯一写入者；CF 线上 Worker 的 `LEGACY_FEISHU_WRITE_ENABLED` 保持 false（或直接下线路由/Worker），并移除其 `FEISHU_APP_SECRET` 绑定。
2. 新建生产专用飞书自建应用（或复用现有测试通过的应用），仅授生产多维表格 `bitable:app` 最小权限；启用事件订阅/回调如需；旧应用（若有宽权限）轮换密钥并降权。
3. Nginx/网关层：仅放行 `/api/mobile/v1/*` 与新版前端域名，旧 `/api/mobile/*`、旧 H5 域名 404/下线。
4. 预检脚本：切换前 30 分钟再次运行 `audit-feishu-write-paths.cjs` 确认 `allowed_production_writers` 唯一且 `legacy` guard 仍生效。
5. 回滚预案：Worker 停用后 PG 业务不受影响（Outbox 仅排队），保留 Outbox 重放；飞书侧以 PG 为权威源，不反向写 PG。

## 5. 解除条件

提供飞书测试租户应用凭据 + 测试多维表格 → 执行上述矩阵并留存原始日志与测试表记录截图/导出 → 更新为 `PASS`；当前保持 `EXTERNAL_BLOCKED`。