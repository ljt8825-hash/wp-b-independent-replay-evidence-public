# 01 FIXUP02 最终候选代码独立复现与审查（WP-A）

> 复现对象：FIXUP02 + FIX09 受控候选 bundle；执行方式：从私有 Release 独立下载 → 全新 bare 导入 → 普通 clone。不是执行方自检替代独立验收；ChatGPT 独立验收状态仍为 `EXTERNAL_APPROVAL_REQUIRED`。

## 1. 结论

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| 从私有 Release 下载 bundle | PASS | `evidence/wp-a/wp-a-coordinates.json`、`replay/release-asset/` |
| Bundle 大小 / SHA256 | PASS：119,799,810 bytes；`22f39c86af45c3a2ea631da097d4c4d088d0642864b9cf2644ed0653347fc7d2`，与用户预期及 `.sha256` 一致 | `wp-a-coordinates.json` |
| 全新 bare 导入 + `git bundle verify` + 普通 clone | PASS（exit 0） | `evidence/wp-a/{init-bare,fetch,bundle-verify,clone}.log` |
| HEAD | `33374a5dd0c768e60d17ece48b5f53a35556099a` | 同上 |
| Tree | `14701d028b7df3fa120bc5f0a69e5346a5b02e1d` | 同上 |
| Parent | `cff96eaf72c390ea54f54c3c5724a1e19482e7c5` | 同上 |
| 分支 | `local/hse-production-readiness-fixup02-fix09` | 同上 |
| tracked files / 工作区状态 | 9,042 / status 0 | 同上 |

**WP-A 复现状态：PASS（独立取得私有 Release 并重建）**。未修改原 FIXUP02 bundle，原 bundle 保持字节不变。

## 2. 重点代码审查结论

| 审查范围 | 代码事实（FIXUP02 基线） | 审查结论 | 本轮处置/证据 |
| --- | --- | --- | --- |
| 受控 CLI `server/scripts/void-activity.cjs` | 仅要求显式 base、拒绝 URL 凭据、非 loopback 强制 HTTPS；缺少显式环境、纯 origin/query/hash/path 限制、production 白名单+确认、重定向拒绝和超时 | **发现真实安全缺口（FINDING-01）** | 已在 FIXUP03 WP-B 修复；见 `02-CORE-CHAIN-AND-CLI-REVIEW.md` |
| `server/scripts/r04-legacy-migration.cjs` | 事务内 `FOR UPDATE` 读取现有行；`voided` 对显式 active/缺失状态均保持 `voided`；`active -> voided` 单向；不存在的行按来源状态导入；历史迁移不覆盖业务字段 | PASS（代码审查 + FIXUP02 合成真实 PG 7/7） | 本轮未发现新的阻断 |
| 培训作废路由 `server/routes/training/main.js:59-95` | 仅 `admin/hse_manager`；校验有效员工绑定（`EMPLOYEE_NOT_BOUND`）；要求 `hse:mobile:activity:review`；调用 `voidActivityWithOutbox` | PASS | 本轮 401/403/200 真实 Express/PG CLI e2e 9/9 |
| `server/services/activityService.js:1042-1121` | 事务内 `FOR UPDATE`；已作废返回 409；`record_status='voided'`、`sync_revision+1` 与 Outbox `void` 同事务；权限与数据范围校验 | PASS | 同上 |
| Outbox / Worker / 重试 / 死信 | 业务与 Outbox 同事务写入；Worker 只处理 `pg_sync_outbox` 与映射/同步状态，不反向更新业务源表；Mock 飞书失败不阻塞 PG 业务保存 | PASS（Mock 飞书边界）/ EXTERNAL_BLOCKED（真实飞书） | 本轮 `r03-outbox-worker`、`r04-t0b-pkg1-outbox-tx` 通过；FIXUP02 真实 PG+Mock 飞书 12/12 |
| 员工身份绑定与角色权限 | 微信登录仅建立会话；未绑定有效员工/角色无权限被拒；作废路由不信任客户端身份 | PASS | 本轮 `r04-t2-permission-matrix-contract`、`fixup01-activity-void-route` 通过 |
| 附件访问授权 | 附件绑定/读取/上传均走 Express 鉴权与业务归属；Mock 存储真实 HTTP 边界已在 FIXUP02 验证 | PASS（Mock 存储）；EXTERNAL_BLOCKED（真实 COS） | 本轮 `fix01-attachment-authz` 通过 |
| 小程序 API 环境隔离 | 公共业务请求只允许 `/api/mobile/v1/*`，拒绝旧 Worker 路径、绝对 URL、路径穿越；附件上传走 Express v1 | PASS | 本轮 `fixup01-miniprogram-env-isolation` 与契约审计 `cutover_ready=true` |

## 3. 审查问题清单

| ID | 严重度 | 问题 | 状态 |
| --- | --- | --- | --- |
| FINDING-01 | 高 | `void-activity.cjs` 目标地址约束不完整：可配置非 loopback/生产域名，缺 production 白名单+显式确认，未禁止 query/hash/非根 path，未设超时/显式禁重定向 | **已修复于 FIXUP03**：见 WP-B 单测 8/8、真实 e2e 9/9 |
| FINDING-02 | 中 | 真实飞书/COS/微信测试租户与凭据缺失，第三方真实环境未验证 | 开放，`EXTERNAL_BLOCKED`，不阻断代码验收但阻断相应生产门禁 |
| FINDING-03 | 高 | 生产环境只读盘点未执行；无法确认 Node/PG/Nginx/实际部署目录/环境变量/备份链 | 开放，`PROD_ENV_READONLY_NOT_EXECUTED`；已提供最小只读命令包 `reference/prod-readonly-inventory.sh` |

## 4. 尚未验证的代码与外部依赖

- 未在本轮重跑未受影响的全量 Jest；沿用 FIXUP02 的 FIX07/FIX08 全量证据并明确标注为历史证据。
- 真实飞书多维表格租户、真实 COS 桶、真实微信 AppID/真机均未验证（不得用生产凭据替代测试凭据）。
- 生产腾讯云服务器、生产 PostgreSQL、生产 Nginx/PM2/systemd、生产环境变量与生产备份恢复演练均未接触（`PROD_ENV_READONLY_NOT_EXECUTED` / `NOT_VERIFIED`）。
- FIXUP03 新候选 bundle 仅为独立交付物，不覆盖或重打包 FIXUP02 bundle。
- ChatGPT 独立验收尚未完成；本报告只提供可复现证据。

## 5. 最终候选坐标（FIXUP03 代码）

- 分支：`local/hse-production-readiness-fixup03`
- HEAD：`f2d731e589a3f1e1308cb77c33c1532d370d4756`
- Tree：`a8e08ef13abae82dd69e551b54756551cf8e41ed`
- Parent：`33374a5dd0c768e60d17ece48b5f53a35556099a`
- 变更：`server/scripts/void-activity.cjs`（安全加固）、`server/__tests__/fixup03-void-activity-cli-security.unit.test.js`（新增 8 单测）；diff 见 `evidence/wp-b/wp-b-code.diff`。