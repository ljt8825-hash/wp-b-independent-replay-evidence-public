# 02 核心业务链路与受控 CLI 安全收口（WP-B）

## 1. CLI 安全修复（FINDING-01）

修改文件：
- `server/scripts/void-activity.cjs`
- `server/__tests__/fixup03-void-activity-cli-security.unit.test.js`（新增，8 个单测）

实现规则（全部 fail-closed）：
1. `HSE_ADMIN_ENV` 必须显式为 `local` / `test` / `production`；缺失或未知值直接退出 1。
2. `HSE_ADMIN_API_BASE` 必须显式设置，只接受 纯 origin：http/https；拒绝 URL 内 username/password、query、hash、非根 path（只允许 `/`）。
3. `local` / `test`：主机必须是 loopback（`127.0.0.1`、`localhost`、`::1`）；拒绝生产域名、子域、私网 IP、其他公网主机。
4. `production`：必须同时满足 `HSE_ADMIN_ENV=production` + HTTPS + hostname **精确命中** `HSE_ADMIN_API_ALLOWED_HOSTS` + 显式 `--confirm-production`。
5. `HSE_ADMIN_API_ALLOWED_HOSTS` 为逗号分隔主机名白名单，归一化 trim/lowercase；拒绝 `*` 通配符、CIDR/IP 段、IPv4/IPv6 字面量、协议、端口、路径、空白；任一非法条目使整个配置 fail-closed。
6. `fetch` 使用 `redirect: 'error'`，`AbortSignal.timeout(15000)`；错误信息经过 `safeErrorMessage` 脱敏，不回显密码/token/Authorization；同时识别 undici `TypeError('fetch failed').cause.message='unexpected redirect'`。
7. 输出增加脱敏 `target:{env,host}`；不输出密码、token、Authorization。

### 测试证据（区分类型）

| 测试 | 类型 | 结果 | 证据 |
| --- | --- | --- | --- |
| `fixup03-void-activity-cli-security.unit.test.js` | 静态/单测（无网络） | **8/8 PASS** | `evidence/wp-b/jest-cli-security.json/.log` |
| `tools/fixup03-wp-b-cli-e2e.cjs` | 真实本机 Express + 真实本机 PG 17 + CLI 子进程 | **9/9 PASS**（首轮 8/9 失败日志保留在 `evidence/wp-b-run1-failed/`；根因：测试脚本同步子进程阻塞同进程重定向服务器 + 未识别 undici redirect cause；已修复并重跑） | `evidence/wp-b/wp-b-cli-e2e.json`、`wp-b-cli-e2e-console.log`、`cli-*.log` |
| 核心定向 Jest 11 suites | 单测/Mock（不冒充真实第三方） | **11 suites / 143 tests PASS** | `evidence/wp-b/jest-core-targeted.json/.log` |
| 小程序 API 契约审计 | 静态审计 | `cutover_ready=true`；v1 routes 36；non-v1=0；unmatched=0；contract violations=0；migration matrix 24/24 | `evidence/wp-b/audit-miniprogram-mobile-calls.json` |

e2e 关键验证：
- `cli_local_loopback_success_pg_void_outbox_sanitized`：Express 健康检查通过；CLI local loopback 成功作废合成活动；PG `record_status=voided`、`sync_revision=2`、同事务 Outbox `void` 1 条；输出 `target:{env:'local',host:'127.0.0.1'}` 且无密码/token。
- 拒绝场景（全部 exit 1）：缺少 `HSE_ADMIN_ENV`、local 访问生产域名、production HTTP、production 缺 `--confirm-production`、allowlist 通配符、未登记 host、HTTP 302 重定向（`目标响应发生重定向，已拒绝跟随`）。

核心定向 Jest 覆盖：
`fixup03-void-activity-cli-security`、`fixup01-activity-void-route`、`fixup01-activity-void-audit`、`r04-t2-permission-matrix-contract`、`fixup01-miniprogram-env-isolation`、`r03-outbox-worker`、`r04-t0b-pkg1-outbox-tx`、`r04-legacy-feishu-write-guard`、`fix01-attachment-authz`、`fix08-wp-g-fixes`、`r04-t5-reconcile-cli`。

未重跑未受影响的全量 Jest；FIX07/FIX08 全量结果作为 FIXUP02 历史证据单独标注，不冒充本轮新跑。

## 2. 核心业务链路审查结论

链路：员工身份绑定 → 后端权限 → Express API → PostgreSQL 正式保存 → 同事务 Outbox → Worker 异步同步飞书（仅展示副本）。

| 要求 | 结论 | 依据 |
| --- | --- | --- |
| PG 是唯一正式数据底座 | 确认 | Express 路由/Service 写 PG 事务；Outbox 同事务写入 |
| 飞书不能反向修改 PG 正式数据 | 确认（代码与守卫测试） | `r04-legacy-feishu-write-guard`、历史迁移只读来源；Worker 代码不更新业务源表；真实飞书未验证 |
| 飞书同步失败不影响 PG 正式保存 | 确认（事务边界 + Mock 飞书测试） | `r03-outbox-worker`、`r04-t0b-pkg1-outbox-tx`；FIXUP02 真实 PG + Mock 飞书 12/12 |
| Outbox 幂等/重试/死信/审计有效 | 确认（单测/Mock） | 定向 Jest 通过；真实飞书重试未验证 |
| 作废记录不能被历史重放复活 | 确认（代码审查 + FIXUP02 真实 PG 7/7 合成数据） | `server/scripts/r04-legacy-migration.cjs:212-287`；`voided` 保持且不覆盖业务字段 |
| 附件不能绕过后端鉴权 | 确认（Mock 存储边界） | `fix01-attachment-authz`；真实 COS 未验证 |

**业务规则待确认**：`voided` 不复活/历史状态缺失语义/作废原因仅入 Outbox payload 与审计而未持久化独立列，仍需业务书面确认（`EXTERNAL_APPROVAL_REQUIRED`）。

## 3. 代码坐标

- FIXUP02 基线：HEAD `33374a5dd0c768e60d17ece48b5f53a35556099a`，Tree `14701d028b7df3fa120bc5f0a69e5346a5b02e1d`
- FIXUP03 候选：HEAD `f2d731e589a3f1e1308cb77c33c1532d370d4756`，Tree `a8e08ef13abae82dd69e551b54756551cf8e41ed`，Parent `33374a5dd0c768e60d17ece48b5f53a35556099a`
- Diff：`evidence/wp-b/wp-b-code.diff`