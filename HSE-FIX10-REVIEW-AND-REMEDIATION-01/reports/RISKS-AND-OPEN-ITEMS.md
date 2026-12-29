# FIX10 风险与未完成事项清单

## 1. 阻断生产准入的开放项

| ID | 事项 | 状态 | 说明/下一步 | 责任方 |
|---|---|---|---|---|
| R-01 | B2 跨乡镇幂等冲突裁决 | BUSINESS_DECISION_REQUIRED | 三方案矩阵与裁决单已提供；当前保持安全优先 403，未改实现/断言；业务签署后另开修复任务 | 业务负责人 + 研发/测试 |
| R-02 | E-08-08 公司查处评分裁决 | BUSINESS_DECISION_REQUIRED | 1/5/配置驱动矩阵与裁决单已提供；唯一失败 `violationAdapter.unit.test.js:143` 保留；生产 `scope_config.company_score` 未授权只读核验，不得推测 | 业务负责人 + 安环/考核 |
| R-03 | 生产迁移基线未核验 | BLOCKED | 仅 001 正式迁移；生产账本/Schema 无只读回执；`file_records` 缺 CREATE；`sys_operation_log` 与运行时字段差异未核对；无生产受控迁移执行器 | DBA + 研发 + 审批人 |
| R-04 | 生产权威组织映射缺失 | BLOCKED | 候选 DDL 与模板已提供；真实员工映射数据未提供/核对/审批；测试视图/测试镇不得用于生产 | 业务负责人 + HR/安环 + DBA |
| R-05 | Docker Compose 验收 | EXTERNAL_APPROVAL_REQUIRED / NOT_TESTED | 静态验收 FAIL 11；无 worker、前后端无 healthcheck、无网络隔离/资源/日志、弱默认密码、镜像未锁定、`Dockerfile.backend` 未用 server 锁文件；动态项需批准 Docker 环境 | 运维 + 研发 + 审批人 |
| R-06 | Worker 真实飞书联调 | NOT_TESTED | 仅 Mock E2E 8/8；需测试飞书应用/表/凭据与窗口批准 | 运维 + 业务 + 外部 API 联调 |
| R-07 | 历史运维/测试脚本直连治理 | BLOCKED | `server/tests/e2e/e2e-data-fixture.js` 默认 `safety_dashboard_dev`；多个 `server/test/*.cjs` 仍引用开发库；`test/setup.js`、`config/dbPoolOptions.js` 及生产代码存在 5432 默认值；需统一门控/清理 | 研发 + 运维 |
| R-08 | 生产发布授权 | NOT_GRANTED | 本轮不发布、不推送业务代码、不合并、不改生产状态；上线需独立审批 | 发布审批人 |

## 2. 代码审查遗留差距（非直接生产阻断但需治理）

| ID | 事项 | 状态 | 说明 |
|---|---|---|---|
| G-01 | 其他附件业务类型未统一权威映射前置 | OPEN | `training_activity`（595-600）、`patrol`（690-692、708-712）、`hazard`（746-747）合法身份在映射前直接放行；未发现任意越权，但与 B4 口径不一致，需业务决定是否推广 |
| G-02 | r03Core outbox 并发生成夹具随机唯一键碰撞 | OPEN（测试稳定性） | `r03Core.integration.test.js:481` 使用随机 `900000+i+random(1000)`，首次运行失败、第二次通过；建议后续改为确定性唯一 ID/高基数范围 |
| G-03 | r03Closure 6 路并发同键偶发 503 | OPEN（需专项压测） | 首次运行出现 1 次 503、第二次通过；属于 B2 并发幂等语义范围，需在 B2 裁决后重复压测定位 |
| G-04 | 前端 Vben 实际构建未测 | NOT_TESTED | `安全看板vben` 无 `node_modules`、要求 pnpm；本轮未安装依赖，不将 server `node --check app.js` 冒充前端构建 |
| G-05 | 评分配置值未做数值合法性校验 | OPEN（WP-C 裁决后处理） | `violationAdapter.js:230-236` 对 `scope_config.company_score` 仅 `Number(...)`，非数字会产生 `NaN`；建议纳入评分修复任务 |
| G-06 | 迁移 runner 注释示例 5432 | OPEN（低） | `server/db/migrations/run-migrations.cjs:12` 注释示例仍写 `DB_PORT=5432`，代码已门控 |
| G-07 | FIX09 原证据包缺陷 | FIXED（R1） | 原 README 声称的 `evidence/remote-file-verification.json` 未入原包；FIX09-R1 已真实纳入并重算 SHA256SUMS，原包/原分支未改 |

## 3. 风险接受/声明

- 所有测试在独立隔离库 55432 执行，未使用 5432 服务、未连接生产 PostgreSQL、未读取真实密钥。
- Mock E2E 不代表真实飞书联调；测试 DRAFT SQL/测试视图不代表生产正式 Schema 或组织映射。
- 证据上传不代表代码已通过 ChatGPT 独立验收；最终生产状态保持 `NOT_READY / BLOCKED`。