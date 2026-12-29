# PRODUCTION-READINESS-MATRIX.md

> 状态口径：`PASS / PASS_WITH_GAPS / BLOCKED / EXTERNAL_APPROVAL_REQUIRED / EXTERNAL_BLOCKED / NOT_VERIFIED / NOT_EXECUTED`。未验证不得写成 PASS；本矩阵不代表生产准入通过，也不构成用户生产发布授权。

## 1. 最终准入矩阵（A：上线前必须完成）

| # | 门禁 | 上线要求 | 当前状态 | 证据/差距 | 最短关闭路径 |
| --- | --- | --- | --- | --- | --- |
| A1 | 正式数据保存与事务一致性（PG 唯一底座） | 必须 | **PASS**（本机真实 PG + 定向回归） | FIXUP02 真实 PG 23/23；本轮 WP-B e2e 作废写入 PG + 同事务 Outbox 9/9、`r04-t0b-pkg1-outbox-tx` 等 143 tests PASS | 保持；ChatGPT 可独立复跑 |
| A2 | 员工身份绑定与后端权限 | 必须 | **PASS**（本机真实 Express/PG + 单测） | 作废路由 401/403/200，`EMPLOYEE_NOT_BOUND`、`hse:mobile:activity:review`、`r04-t2-permission-matrix-contract`、`fix01-attachment-authz` | 保持 |
| A3 | 历史迁移状态保护（作废不复活） | 必须 | **PASS**（合成数据真实 PG） | FIXUP02 WP-B 真实 PG 7/7；`r04-legacy-migration.cjs:212-287` 审查 | 真实生产数据迁移需按 A6/B4 审批执行并核对 |
| A4 | Outbox 单向同步、幂等/重试/死信/失败处理 | 必须（真实飞书按首批范围） | **PASS_WITH_GAPS**（Mock 边界）/ 真实飞书 **EXTERNAL_BLOCKED** | 本轮 `r03-outbox-worker`、`r04-t0b-pkg1-outbox-tx`、`r04-legacy-feishu-write-guard` PASS；FIXUP02 真 PG+Mock 飞书 12/12；真实飞书未验证 | 首批如不启用飞书：`FEISHU_SYNC_ENABLED=false` 安全关闭并确认 Outbox 积压方案；如启用：完成 `EXTERNAL-DEPENDENCIES.md` 飞书最小验证 |
| A5 | 附件安全（若附件是首批功能） | 条件必须 | **EXTERNAL_BLOCKED**（真实 COS）；Mock 鉴权 PASS | `fix01-attachment-authz` PASS；真实 COS 未验证 | 首批关闭附件功能（业务确认）；或完成 COS 独立测试桶验证后再启用 |
| A6 | 备份、恢复、迁移、回滚 | 必须 | **PASS_WITH_GAPS（仅本机演练）/ NOT_VERIFIED（生产）**；生产迁移入口 **BLOCKER / DBA_DECISION_REQUIRED** | 本机 `hse_fixup02_test → hse_fixup03_restore_drill` 语义核对全一致（证据 wp-d）；生产备份恢复演练未做；现有迁移脚本仅允许测试库 | ① 完成生产备份+隔离恢复演练并签字；② DBA 确定生产受控 SQL 迁移流程或批准生产包装器并独立验收；③ 更新本矩阵 |
| A7 | 生产环境版本/配置兼容性 | 必须 | **NOT_VERIFIED / PROD_ENV_READONLY_NOT_EXECUTED** | 未访问生产；候选 Dockerfile Node24 vs 本机 Node22；需确认实际目录/版本/环境变量/连接预算 | 运维执行 `reference/prod-readonly-inventory.sh`，回填 10 项脱敏结果；有版本冲突先隔离验证 |
| A8 | 最小可用业务操作入口（PC 培训作废 CLI） | 必须（如首批包含作废操作） | **PASS**（本机真实 Express/PG/CLI 9/9） | `void-activity.cjs` 安全收口 + 单测 8/8 + e2e 9/9；CLI 输出脱敏 | 生产部署后按冒烟清单验证；小程序图形化作废可后置但需业务确认 |
| A9 | 生产冒烟测试和监控 | 必须 | **NOT_VERIFIED**（仅准备清单） | `DEPLOYMENT-RUNBOOK.md` 冒烟清单与监控项已准备；生产未执行 | 获授权部署后按清单执行并记录证据；前置监控/日志脱敏核验 |
| A10 | 候选代码独立复现 | 必须（独立验收输入） | **PASS**（WP-A 从私有 Release 独立下载/重建） | bundle SHA256/大小匹配，bare+clone HEAD/Tree/Parent 匹配（证据 wp-a） | 保持 FIXUP02 bundle 原样；FIXUP03 新 bundle 供下一轮独立验收 |
| A11 | ChatGPT 独立验收 | 必须 | **EXTERNAL_APPROVAL_REQUIRED** | 本轮未完成独立验收 | 用户将 FIXUP03 bundle + 公开证据目录提交 ChatGPT 独立执行；不得自判通过 |
| A12 | 业务规则确认 | 必须 | **EXTERNAL_APPROVAL_REQUIRED** | `voided` 不复活、历史缺失状态语义、作废原因独立列、小程序作废是否仅管理端、首批范围均需业务书面确认 | 业务负责人逐项签字确认；变更则进入新候选 |
| A13 | 生产上线窗口/冻结/回滚/发布授权 | 必须 | **EXTERNAL_APPROVAL_REQUIRED** | 未获任何生产执行授权 | 用户/业务/运维书面审批发布与回滚授权 |

## 2. B：依据首批上线范围决定

| 功能 | 当前状态 | 若首批不启用：安全关闭方案 | 重新启用条件 |
| --- | --- | --- | --- |
| 飞书实时同步 | EXTERNAL_BLOCKED（真实租户） | `FEISHU_SYNC_ENABLED=false`，不启 Worker；Outbox 记录保留待后续受控重放/对账（需业务确认积压策略） | 完成飞书测试租户最小验证并签字；生产配置仅正式受控表 |
| COS 附件 | EXTERNAL_BLOCKED（真实桶） | 首批关闭附件上传/访问入口；确认生产不以 mock 驱动对外服务 | 完成 COS 私有桶/签名 URL/越权/过期验证 |
| 微信真机/正式 AppID | EXTERNAL_BLOCKED | 首批不发布小程序，仅 PC/H5（若 H5 已批准） | 完成测试 AppID 真机登录/绑定/权限验证 |
| 历史数据全量迁移 | NOT_VERIFIED（仅合成数据） | 首批不做全量历史迁移；保留旧只读数据/人工流程（业务确认），不得假称已迁移 | 确定迁移范围、生产受控迁移方式、对账与失败处置签字后分批执行 |

## 3. C：可上线后迭代（不阻断，前提是不影响数据正确性）

- 小程序非关键页面与交互优化、非关键报表/导出、图形化作废操作界面（若业务确认 PC 入口可接受）。
- 作废原因独立持久化列/可视化（需业务确认现有审计语义可接受）。
- 生产迁移自动化包装器产品化、真实飞书重试面板/死信工具、附件体验与 GC 可观测性、监控可视化增强、CI E2E 固化。
- 完整清单见 `POST-LAUNCH-BACKLOG.md`。

## 4. 最小可上线功能范围（建议）

1. Express API + PostgreSQL 正式存储 + 同事务 Outbox（业务请求只走 Express `/api/v1`、小程序 `/api/mobile/v1/*`）。
2. 管理端认证、员工身份绑定强制校验、角色/数据权限。
3. 首批业务最小闭环（按业务确认：培训活动记录/作废受控 CLI 等已通过验证的核心操作）。
4. 如不启用真实飞书：Worker 关闭，Outbox 保留并纳入监控/积压处置；不宣称实时同步。
5. 附件、微信小程序发布、历史全量迁移按 B 表安全关闭或后置。
6. 生产备份/恢复/回滚方案、只读盘点、迁移执行方式与冒烟监控必须先关闭。

## 5. 尚需决策事项

| 决策人 | 事项 |
| --- | --- |
| 业务负责人 | 首批功能范围；小程序作废是否仅管理端；`voided` 不复活/缺失状态语义；作废原因是否需要独立列；历史缺失状态与 unknown 处置；未启用飞书时 Outbox 积压处置；附件是否首批 |
| DBA/运维 | 生产只读盘点回填；生产迁移采用受控 psql 还是新增生产包装器；备份窗口/保留期/恢复实例；生产备份恢复演练签字；连接池预算与版本兼容 |
| 云资源/飞书/微信管理员 | 独立测试租户/测试桶/测试 AppID 与最小权限凭据及验证支持 |
| 用户 | 是否接受 `NOT_READY` 及最短关闭路径；ChatGPT 独立验收安排；上线窗口、冻结、回滚与生产发布授权 |

## 6. 当前生产准入结论

**生产准入状态：NOT_READY。** 目标 `PRODUCTION_READY_PENDING_USER_APPROVAL` 尚未达到；阻断集中在：ChatGPT 独立验收未完成、生产只读盘点未执行、生产备份恢复演练未完成、生产迁移执行入口需 DBA 决策、真实外部依赖未验证（如首批启用）、业务规则/上线窗口/发布授权未确认。**前九项状态均不自动解释为用户已授权生产部署。**