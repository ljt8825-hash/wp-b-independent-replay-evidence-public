# 03｜Outbox、Worker、飞书单向副本与小程序统一入口

## 一、Outbox 与 Worker（B 线）

- 现有架构满足“业务数据与 Outbox 同事务提交、Worker 异步消费与事务外调用”的代码与测试证据（E2E 7/7、Outbox Runtime 13/13）。
- 独立 Worker 入口：`server/scripts/run-outbox-worker.cjs`，支持 `--once`、批参数夹紧、SIGTERM/SIGINT 优雅停机、fail-closed，真实子进程测试在 13/13 内覆盖。
- Worker 监控可复用：`getOutboxStats`、admin outbox 查询与 `check-outbox-reconciliation.cjs`。本轮未额外新增监控页面；运行手册需补充积压/失败事件巡检命令。
- 失败恢复：5xx/超时退避重试、4xx 参数类直接 dead、租约接管、heartbeat、CAS 防迟到覆盖、advisory lock 均已由真实 PG 套件验证。
- 隔离环境已验证“飞书同步失败不影响 PG 业务保存”的路径（Mock HTTP 失败、退避后恢复；PG 业务行保留）。

## 二、飞书单向副本（C 线）

- 服务端代码未发现飞书反向覆盖 PG 正式业务数据的写入路径；正式路径统一为 PG → Outbox → Worker → 飞书适配器。
- **存在旧入口风险**：旧 Cloudflare Worker `grid-mobile-cloudflare/worker/storage/feishuAdapter.js` 仍有 `batch_create`/`PUT`/`batch_delete` 等直接写飞书代码；`grid-mobile-cloudflare/worker/_scratch` 与 tools 目录也存在直接写飞书脚本。切换前必须完成旧 Worker/旧入口下线或写权限收口，否则不能宣称“飞书只能被 Express+Worker 单向更新”。
- 没有真实测试飞书应用/租户权限，无法执行真实限流、超时、字段变更、权限失效联调；本轮全部为 Mock/契约与隔离 PG 证据。
- **状态：`EXTERNAL_BLOCKED`**（真实飞书联调）；旧入口下线为 P0 切换前治理项。

## 三、小程序、PC 与 Express 统一入口（D 线）

- `server/routes/mobileV1.js` 仅挂载 `profile/attachments/activities`；实际 Express `mobileV1*.js` 暴露 5 个路由：
  - `GET /api/mobile/v1/me`
  - `GET /api/mobile/v1/menus`
  - 附件上传 / 下载 URL
  - `POST /api/mobile/v1/activities`
- 扫描 `miniprogram/miniprogram` 仍有 **58 行**非 v1 `/api/mobile/*` 调用，涉及 `patrol/meta`、`summary`、`patrol/submit`、`patrol/records`、`patrol/attach`、`hazard/*`、`training/*`、`org/subordinates`、`roster`、`dispatched`、`inbox`、`assign`、`assign/complete`、`me`、`auth/password`、`/api/mobile/upload`、`/api/mobile/photo` 等。
- `utils/api.ts` 仍是过渡旧封装；`utils/request.ts` 上传/照片仍指向旧路径。
- 本轮**没有**做简单批量替换 URL：这些接口请求参数、响应结构、权限边界尚未逐项在 Express v1 实现与验证，强行替换会造成功能回归。
- **状态：未完成，P0 主阻断。** 未覆盖 D 盘原始小程序项目，也未重新开发已有小程序。

## 四、端到端场景对照

| 场景 | 当前证据 | 结论 |
| --- | --- | --- |
| 1 提交→PG→Outbox→Worker→Mock 飞书 | E2E 7/7 | 隔离 Mock 通过；真实飞书待授权 |
| 2 飞书失败→PG 仍保存→重试→不重复 | E2E 7/7 + Outbox Runtime 13/13 | 通过 |
| 3 PG 不可用→明确失败不虚假成功 | E2E 事务回滚/失败路径；本轮未单独做断网 HTTP 场景脚本 | 代码与事务测试有证据，独立故障注入仍待补 |
| 4 重复请求幂等 | E2E Search-Before-Create + 幂等回归 | 通过 |
| 5 越权访问其他乡镇 | 历史 `r03Closure.integration.test.js` 有 403 越权用例；本轮未在新鲜库重跑 | 未本轮复验 |
| 6 Worker 中途退出→重启续处理 | Outbox Runtime 租约接管 + 子进程测试 | 通过 |
| 7 历史迁移中断→恢复→重跑一致 | 合成 JSONL 实测 | 工具层通过；真实数据未验证 |
| 8 版本回滚数据不丢 | 007 回滚/重应用 + PG 备份恢复 | 结构与数据层通过；应用容器回滚待 Docker |