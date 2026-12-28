# WP-B：Express 统一业务入口报告

## 一、本轮代码变更

- `server/scripts/audit-miniprogram-mobile-calls.cjs` 升级：
  - 不再硬编码 5 条 v1 路由，改为解析 `server/routes/mobileV1.js` 中 `router.use(prefix, require('./...'))` 挂载关系与子路由源码，生成真实 Express v1 路由清单；
  - 新增对小程序调用的 `/api/mobile/v1/*` 路径逐项匹配 Express 路由，输出 `v1_paths_unmatched`、`v1_endpoints`；
  - 保留旧 `/api/mobile/*`（非 v1）调用阻断检查；`cutover_ready` 同时要求无旧调用且无未匹配 v1 路径；
  - 跳过 `api/client.ts` 中安全守卫的路径分类常量，避免将守卫误报为网络调用。
- 新增 `server/__tests__/sprint07-integration-mobile-call-audit.unit.test.js`：断言路由数 ≥30、包含 `/me` 与 `/hazard/submit`、小程序 0 条旧非 v1 调用、所有 v1 路径均已挂载、`cutover_ready=true`。

## 二、接口盘点结果（干净检出）

来自 `evidence/final/audit-miniprogram-mobile-calls.json`（exit 0）：

| 指标 | 结果 |
|---|---|
| 从源码解析的 Express v1 路由数 | 35 |
| 小程序调用到的不同 `/api/mobile/v1/*` 路径数 | 33 |
| 小程序旧 `/api/mobile/*` 非 v1 调用行数 | 0 |
| 未匹配到 Express 路由的 v1 路径 | 0 |
| `cutover_ready`（小程序侧静态契约） | `true` |

说明：静态覆盖只证明路径/挂载契约完整，不等于生产切流完成；生产 H5 仍走旧入口（见第四节）。

## 三、统一入口与权限/事务能力证据

- 移动端 v1 真实 PG 集成测试（`sprint04-mobile-v1.pg.integration.test.js`，干净检出）：**13/13 PASS**，覆盖：
  - 未登录 401 不泄露数据；`GET /me` 标准 data 与页面顶层 employee 契约；
  - `roster/subordinates` 按部门数据范围过滤，管理员全量、跨部门不可见；
  - 改密：原密码错误/确认不一致/弱密码拒绝，成功后新密码登录校验；
  - 巡查提交幂等、真实 PG 落库、列表/详情/附件权限与跨部门拒绝；
  - 任务派发、接收人/越权完成、幂等、inbox/dispatched/summary；
  - 隐患提交幂等、AI 未配置明确 503、列表/详情范围、候选/指派越权、整改/复核状态机；
  - 培训提交幂等与员工工号精确映射（禁止姓名猜测）、列表/详情权限、待办/汇总/审核状态机；
  - 附件上传必须登录、真实写入 `biz_attachments`、上传者可签名 URL、其他人被拒。
- 全量 Jest 155 suites/2666 tests 通过，包含权限矩阵、审计日志、异常处理、请求追踪/幂等与 Outbox 事务相关单测。
- PC 端（`安全看板vben/apps`）静态扫描：未命中 `open.feishu.cn`、`bitable/v1`、`postgres://`、`from 'pg'`、`pg_sync_outbox` 等前端直连 PG/直写飞书模式；PC 端未做真实浏览器端到端联调（保留风险）。

## 四、生产入口现状（只读盘点）

- 腾讯云 `/opt/h5-mobile/node/server.mjs` 线上将 `/api/*` 转发到旧 Worker `worker/deploy.js`，旧 `feishuAdapter.js` 仍直写飞书 Bitable；
- 线上前端 `config.js` 使用同源 `apiBase`，即当前生产流量并未统一到 Express `/api/mobile/v1/*` + PG；
- `/opt/hse-readonly` 的 `hse-readonly-api` 为旧 main 提交 `33c820a...` 下的只读代码访问服务，不是本轮候选 Express API。
- 因而 WP-B 生产门禁结论：`PRODUCTION_NOT_READY`，需 WP-D 切换授权与收口旧入口。

## 五、结论

- 代码/隔离验证：`CODE_COMPLETE` + `ISOLATED_VALIDATION_PASS`（针对小程序 v1 接口覆盖与真实 PG 行为）。
- 生产：`PRODUCTION_NOT_READY`（旧 H5 仍绕过 Express/PG；PC 端未做真实端到端）。